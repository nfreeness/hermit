import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import type { SourceFileRef } from '../../types.js';

const root = mkdtempSync(path.join(tmpdir(), 'hermit-codex-costs-'));
process.env.CODEX_HOME = path.join(root, 'codex');
// The summary reads config and pricing state; keep both away from the
// developer's real App state.
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_CONFIG_FILE = path.join(process.env.HERMIT_STATE_DIR, 'config.json');
mkdirSync(process.env.HERMIT_STATE_DIR, { recursive: true });
writeFileSync(process.env.HERMIT_CONFIG_FILE, JSON.stringify({ projects: [] }));
const SESSIONS = path.join(process.env.CODEX_HOME, 'sessions', '2026', '01', '05');
mkdirSync(SESSIONS, { recursive: true });

const { codexSource } = await import('./index.js');
const { buildCostSummary } = await import('../../aggregate.js');

test.after(() => {
  rmSync(root, { recursive: true, force: true });
});

const SESSION_ID = '01a22b1d-75d7-7d52-a501-cd8356ebf0d4';
const FILE = path.join(SESSIONS, `rollout-2026-01-05T10-00-00-${SESSION_ID}.jsonl`);
const REF: SourceFileRef = { path: FILE, mtimeMs: 0, size: 0, conversationId: SESSION_ID };

function row(type: string, payload: Record<string, unknown>, timestamp = '2026-01-05T10:00:00.000Z'): unknown {
  return { timestamp, type, payload };
}

const META = row('session_meta', { id: SESSION_ID, cwd: '/repo/alpha' });
const TURN = row('turn_context', { turn_id: 't1', model: 'gpt-5-codex', cwd: '/repo/alpha' });
const USER = row('response_item', {
  type: 'message',
  id: 'msg-1',
  role: 'user',
  content: [{ type: 'input_text', text: 'Fix the failing test' }],
});
const USAGE = row(
  'token_usage_record',
  {
    turn_id: 't1',
    response_id: 'resp-1',
    usage: {
      input_tokens: 1000,
      cached_input_tokens: 400,
      cache_write_input_tokens: 50,
      output_tokens: 30,
    },
  },
  '2026-01-05T10:00:05.000Z',
);

test('token rows become usage facts with the cached split and the turn model', async () => {
  writeFileSync(FILE, [META, TURN, USER, USAGE].map((value) => JSON.stringify(value)).join('\n') + '\n');
  const batch = await codexSource.parseFile(REF);
  assert.ok(batch);
  const assistant = batch.events.find((event) => event.assistant);
  assert.ok(assistant);
  assert.equal(assistant.model, 'gpt-5-codex');
  assert.deepEqual(assistant.tokens, {
    input: 600,
    output: 30,
    cacheRead: 400,
    cacheWrite: 50,
    cacheWrite1h: 0,
  });
  const user = batch.events.find((event) => event.user);
  assert.ok(user);
  // A rollout with no parent stays its own conversation.
  assert.equal(batch.conversations[0].id, SESSION_ID);
  assert.equal(batch.conversations[0].subagent, false);
  assert.equal(batch.conversations[0].title, 'Fix the failing test');
  assert.equal(batch.conversations[0].projectPath, '/repo/alpha');
});

test('a large non-user response item is skipped without changing cost rows', async () => {
  const id = '01a22b1d-75d7-7d52-a501-cd8356ebf0e1';
  const largeFile = path.join(SESSIONS, `rollout-2026-01-05T12-00-00-${id}.jsonl`);
  const largeRef: SourceFileRef = { path: largeFile, mtimeMs: 0, size: 0, conversationId: id };
  const largeOutput = {
    timestamp: '2026-01-05T10:00:09.000Z',
    ordinal: 2,
    type: 'response_item',
    payload: { type: 'custom_tool_call_output', output: 'x'.repeat(300_000) },
  };
  writeFileSync(
    largeFile,
    [
      JSON.stringify(row('session_meta', { id, cwd: '/repo/alpha' })),
      JSON.stringify(row('turn_context', { turn_id: 't1', model: 'gpt-5-codex', cwd: '/repo/alpha' })),
      JSON.stringify(
        row('response_item', {
          type: 'message',
          id: 'msg-1',
          role: 'user',
          content: [{ type: 'input_text', text: 'Fix the failing test' }],
        }),
      ),
      JSON.stringify(largeOutput),
      JSON.stringify({ ...(USAGE as Record<string, unknown>), ordinal: 3 }),
    ].join('\n') + '\n',
  );
  const batch = await codexSource.parseFile(largeRef);
  assert.ok(batch);
  assert.equal(batch.conversations[0]?.title, 'Fix the failing test');
  assert.equal(batch.conversations[0]?.firstAt, '2026-01-05T10:00:00.000Z');
  assert.equal(batch.conversations[0]?.lastAt, '2026-01-05T10:00:09.000Z');
  assert.equal(batch.events.length, 2);
  const assistant = batch.events.find((event) => event.assistant);
  assert.ok(assistant);
  assert.deepEqual(assistant.tokens, {
    input: 600,
    output: 30,
    cacheRead: 400,
    cacheWrite: 50,
    cacheWrite1h: 0,
  });
});

test('a resumed read starts at the checkpoint and keeps the same ids', async () => {
  const first = await codexSource.parseFile(REF);
  assert.ok(first);
  // Re-reading a finished file starts at the end: a checkpoint that moved
  // backwards would make the indexer reparse it on every pass.
  const again = await codexSource.parseFile(REF, {
    startOffset: first.consumedBytes,
    eventBase: first.events.length,
    expectedPrefixHash: first.prefixHash,
  });
  assert.ok(again);
  assert.equal(again.resumed, true);
  assert.equal(again.events.length, 0);
  assert.equal(again.consumedBytes, first.consumedBytes);

  appendFileSync(FILE, `${JSON.stringify(USAGE)}\n`);
  const second = await codexSource.parseFile(REF, {
    startOffset: first.consumedBytes,
    eventBase: first.events.length,
    expectedPrefixHash: first.prefixHash,
  });
  assert.ok(second);
  assert.equal(second.resumed, true);
  assert.equal(second.events.length, 1);
  assert.equal(second.events[0].id, 'resp:resp-1');
});

test('a resumed token row inherits the model recorded above the checkpoint', async () => {
  const first = await codexSource.parseFile(REF);
  assert.ok(first);
  // The appended turn has no new `turn_context`: its model only exists in the
  // bytes the resumed read skips. Without the prefix seed it is recorded with
  // an empty model and priced as $0.
  appendFileSync(
    FILE,
    `${JSON.stringify(
      row(
        'token_usage_record',
        { turn_id: 't1', response_id: 'resp-2', usage: { input_tokens: 10, output_tokens: 2 } },
        '2026-01-05T10:00:09.000Z',
      ),
    )}\n`,
  );
  const second = await codexSource.parseFile(REF, {
    startOffset: first.consumedBytes,
    eventBase: first.events.length,
    expectedPrefixHash: first.prefixHash,
  });
  assert.ok(second);
  assert.equal(second.resumed, true);
  assert.equal(second.events.length, 1);
  assert.equal(second.events[0]?.model, 'gpt-5-codex');
  // The conversation keeps its directory too, so the resumed batch does not
  // detach the ledger row from its project.
  assert.equal(second.conversations[0]?.projectPath, '/repo/alpha');
});

test('discovery lists rollout files by session id and ignores other jsonl', async () => {
  writeFileSync(path.join(SESSIONS, 'notes.jsonl'), '{}\n');
  const discovery = codexSource.discover();
  const found = discovery.files.find((file) => file.path === FILE);
  assert.ok(found);
  assert.equal(found.conversationId, SESSION_ID);
  assert.equal(
    discovery.files.some((file) => file.path.endsWith('notes.jsonl')),
    false,
  );
});

test('an archived rollout stays in the ledger instead of looking deleted', () => {
  const archivedId = '01a22b1d-75d7-7d52-a501-cd8356ebf0d5';
  const archivedDir = path.join(process.env.CODEX_HOME as string, 'archived_sessions');
  mkdirSync(archivedDir, { recursive: true });
  const archivedFile = path.join(archivedDir, `rollout-2026-01-05T11-00-00-${archivedId}.jsonl`);
  writeFileSync(archivedFile, `${JSON.stringify(row('session_meta', { id: archivedId }))}\n`);

  const discovery = codexSource.discover();
  assert.ok(discovery.files.some((file) => file.path === archivedFile));
  assert.equal(discovery.complete, true);
});

test('a compressed archive is a readable rollout, not a retained tombstone', () => {
  const archivedId = '01a22b1d-75d7-7d52-a501-cd8356ebf0d6';
  const archivedDir = path.join(process.env.CODEX_HOME as string, 'archived_sessions');
  mkdirSync(archivedDir, { recursive: true });
  const name = `rollout-2026-01-05T12-00-00-${archivedId}.jsonl`;
  const file = path.join(archivedDir, `${name}.zst`);
  writeFileSync(file, zstdCompressSync(Buffer.from('{"type":"session_meta"}\n')));

  const discovery = codexSource.discover();
  assert.equal(discovery.complete, true);
  const found = discovery.files.find((candidate) => candidate.path === file);
  assert.ok(found);
  assert.equal(found.format, 'zstd');
  assert.equal(found.conversationId, archivedId);
  assert.equal(discovery.retainedFileNames, undefined);
});

test('an unrelated .zst file is ignored', () => {
  const archivedDir = path.join(process.env.CODEX_HOME as string, 'archived_sessions');
  mkdirSync(archivedDir, { recursive: true });
  writeFileSync(path.join(archivedDir, 'backup.tar.zst'), 'compressed');

  const discovery = codexSource.discover();
  assert.equal(discovery.complete, true);
  assert.equal(
    discovery.files.some((file) => file.path.endsWith('backup.tar.zst')),
    false,
  );
  assert.equal(discovery.retainedFileNames, undefined);
});

const PARENT_ID = '01a22b1d-75d7-7d52-a501-cd8356ebf0e1';
const CHILD_ID = '01a22b1d-75d7-7d52-a501-cd8356ebf0e2';
const PERIOD = {
  kind: 'custom' as const,
  customStart: '2026-01-05',
  customEnd: '2026-01-05',
  timeZone: 'UTC',
};

function rollout(name: string, rows: unknown[]): string {
  const file = path.join(SESSIONS, name);
  writeFileSync(file, rows.map((value) => JSON.stringify(value)).join('\n') + '\n');
  return file;
}

function refOf(file: string, conversationId: string): SourceFileRef {
  return { path: file, mtimeMs: 0, size: 0, conversationId };
}

function tokenRow(responseId: string, input: number, cached: number, output: number, at: string): unknown {
  return row(
    'token_usage_record',
    { response_id: responseId, usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output } },
    at,
  );
}

/**
 * The shape a live run writes: the child's `session_meta` nests its parent
 * under `source.subagent.thread_spawn`, and its `token_usage_record` rows are
 * the only place the child's usage exists — the parent's own records add up to
 * its thread total without the child's tokens.
 */
const CHILD_META = row('session_meta', {
  id: CHILD_ID,
  cwd: '/repo/alpha',
  source: { subagent: { thread_spawn: { parent_thread_id: PARENT_ID, depth: 1 } } },
});

test('a child rollout attaches to its parent thread', async () => {
  const file = rollout(`rollout-2026-01-05T10-10-00-${CHILD_ID}.jsonl`, [
    CHILD_META,
    row('turn_context', { turn_id: 'c1', model: 'gpt-5-codex', cwd: '/repo/alpha' }),
    tokenRow('resp-child', 500, 100, 10, '2026-01-05T10:10:05.000Z'),
  ]);
  const batch = await codexSource.parseFile(refOf(file, CHILD_ID));
  assert.ok(batch);
  assert.equal(batch.conversations[0]?.id, PARENT_ID);
  assert.equal(batch.conversations[0]?.subagent, true);
  assert.equal(batch.events.length, 1);
  assert.equal(batch.events[0]?.conversationId, PARENT_ID);
  assert.equal(batch.events[0]?.subagent, true);
});

test('the top-level parent_thread_id spelling is recognized too', async () => {
  const file = rollout(`rollout-2026-01-05T10-11-00-${CHILD_ID}.jsonl`, [
    row('session_meta', { id: CHILD_ID, parent_thread_id: PARENT_ID }),
    row('turn_context', { model: 'gpt-5-codex' }),
    tokenRow('resp-child-2', 10, 0, 2, '2026-01-05T10:11:05.000Z'),
  ]);
  const batch = await codexSource.parseFile(refOf(file, CHILD_ID));
  assert.ok(batch);
  assert.equal(batch.conversations[0]?.id, PARENT_ID);
  assert.equal(batch.conversations[0]?.subagent, true);
});

test('a resumed child read keeps the parent recorded above the checkpoint', async () => {
  const file = rollout(`rollout-2026-01-05T10-12-00-${CHILD_ID}.jsonl`, [
    CHILD_META,
    row('turn_context', { model: 'gpt-5-codex' }),
    tokenRow('resp-child-3', 10, 0, 2, '2026-01-05T10:12:05.000Z'),
  ]);
  const ref = refOf(file, CHILD_ID);
  const first = await codexSource.parseFile(ref);
  assert.ok(first);
  appendFileSync(file, `${JSON.stringify(tokenRow('resp-child-4', 20, 0, 4, '2026-01-05T10:12:09.000Z'))}\n`);
  const second = await codexSource.parseFile(ref, {
    startOffset: first.consumedBytes,
    eventBase: first.events.length,
    expectedPrefixHash: first.prefixHash,
  });
  assert.ok(second);
  assert.equal(second.resumed, true);
  assert.equal(second.conversations[0]?.id, PARENT_ID);
  assert.equal(second.conversations[0]?.subagent, true);
  assert.equal(second.events[0]?.conversationId, PARENT_ID);
});

test('child usage lands in the parent session, not in a second row', async () => {
  const parentFile = rollout(`rollout-2026-01-05T10-20-00-${PARENT_ID}.jsonl`, [
    row('session_meta', { id: PARENT_ID, cwd: '/repo/alpha' }),
    row('turn_context', { turn_id: 'p1', model: 'gpt-5-codex', cwd: '/repo/alpha' }),
    row('response_item', {
      type: 'message',
      id: 'msg-parent',
      role: 'user',
      content: [{ type: 'input_text', text: 'Spawn a subagent' }],
    }),
    tokenRow('resp-parent', 1000, 400, 30, '2026-01-05T10:20:05.000Z'),
  ]);
  const childFile = rollout(`rollout-2026-01-05T10-20-10-${CHILD_ID}.jsonl`, [
    CHILD_META,
    row('turn_context', { turn_id: 'c1', model: 'gpt-5-codex', cwd: '/repo/alpha' }),
    tokenRow('resp-child', 500, 100, 10, '2026-01-05T10:20:12.000Z'),
  ]);

  const parent = await codexSource.parseFile(refOf(parentFile, PARENT_ID));
  const child = await codexSource.parseFile(refOf(childFile, CHILD_ID));
  assert.ok(parent);
  assert.ok(child);
  // File order must not matter: the main fact names the session even when the
  // child file is seen first.
  const result = buildCostSummary([child, parent], PERIOD);

  assert.equal(result.totalSessions, 1);
  assert.equal(result.sessions.length, 1);
  assert.equal(result.sessions[0]?.sessionId, PARENT_ID);
  assert.equal(result.sessions[0]?.source, 'codex');
  // Parent own rows (input 600, cache read 400, output 30) plus the child's
  // (input 400, cache read 100, output 10). The parent rollout does not carry
  // the child's usage, so the sum is the whole bill, counted once.
  assert.equal(result.sessions[0]?.inputTokens, 1_000);
  assert.equal(result.sessions[0]?.cacheReadTokens, 500);
  assert.equal(result.sessions[0]?.outputTokens, 40);
  assert.equal(result.totalSessions, 1);
  assert.equal(
    result.sessions.some((session) => session.sessionId === CHILD_ID),
    false,
  );
  assert.deepEqual(result.availableSources, ['codex']);
});

const ROOT_ID = '01a22b1d-75d7-7d52-a501-cd8356ebf0a1';
const MID_ID = '01a22b1d-75d7-7d52-a501-cd8356ebf0a2';
const LEAF_ID = '01a22b1d-75d7-7d52-a501-cd8356ebf0a3';

test('a grandchild belongs to the root thread, never to the middle one', async () => {
  const rootFile = rollout(`rollout-2026-01-05T10-30-00-${ROOT_ID}.jsonl`, [
    row('session_meta', { id: ROOT_ID, cwd: '/repo/alpha' }),
    row('turn_context', { turn_id: 'r1', model: 'gpt-5-codex', cwd: '/repo/alpha' }),
    tokenRow('resp-root', 300, 0, 0, '2026-01-05T10:30:05.000Z'),
  ]);
  const midFile = rollout(`rollout-2026-01-05T10-30-10-${MID_ID}.jsonl`, [
    row('session_meta', { id: MID_ID, cwd: '/repo/alpha', parent_thread_id: ROOT_ID }),
    row('turn_context', { turn_id: 'm1', model: 'gpt-5-codex', cwd: '/repo/alpha' }),
    tokenRow('resp-mid', 300, 0, 0, '2026-01-05T10:30:12.000Z'),
  ]);
  const leafFile = rollout(`rollout-2026-01-05T10-30-20-${LEAF_ID}.jsonl`, [
    row('session_meta', { id: LEAF_ID, cwd: '/repo/alpha', parent_thread_id: MID_ID }),
    row('turn_context', { turn_id: 'l1', model: 'gpt-5-codex', cwd: '/repo/alpha' }),
    tokenRow('resp-leaf', 300, 0, 0, '2026-01-05T10:30:22.000Z'),
  ]);

  const parsed = await Promise.all(
    [
      [rootFile, ROOT_ID],
      [midFile, MID_ID],
      [leafFile, LEAF_ID],
    ].map(([file, id]) => codexSource.parseFile(refOf(file as string, id as string))),
  );
  const batches = parsed.filter((batch): batch is Exclude<typeof batch, null> => batch !== null);
  assert.equal(batches.length, 3);
  const result = buildCostSummary(batches, PERIOD);

  // The middle thread has no conversation of its own: keying the leaf's usage
  // by it would create a ghost session and under-count the root.
  assert.equal(result.totalSessions, 1);
  assert.equal(result.sessions[0]?.sessionId, ROOT_ID);
  assert.equal(result.sessions[0]?.inputTokens, 900);
  assert.equal(
    result.sessions.some((session) => session.sessionId === MID_ID || session.sessionId === LEAF_ID),
    false,
  );
});

test('leaf-first parse resolves the grandchild root without parent parse order', async () => {
  const ROOT = '01a22b1d-75d7-7d52-a501-cd8356ebf0b1';
  const MID = '01a22b1d-75d7-7d52-a501-cd8356ebf0b2';
  const LEAF = '01a22b1d-75d7-7d52-a501-cd8356ebf0b3';
  const rootFile = rollout(`rollout-2026-01-05T10-40-00-${ROOT}.jsonl`, [
    row('session_meta', { id: ROOT, cwd: '/repo/beta' }),
    row('turn_context', { turn_id: 'r2', model: 'gpt-5-codex', cwd: '/repo/beta' }),
    tokenRow('resp-root-2', 200, 0, 0, '2026-01-05T10:40:05.000Z'),
  ]);
  const midFile = rollout(`rollout-2026-01-05T10-40-10-${MID}.jsonl`, [
    row('session_meta', { id: MID, cwd: '/repo/beta', parent_thread_id: ROOT }),
  ]);
  const leafFile = rollout(`rollout-2026-01-05T10-40-20-${LEAF}.jsonl`, [
    row('session_meta', { id: LEAF, cwd: '/repo/beta', parent_thread_id: MID }),
    row('turn_context', { turn_id: 'l2', model: 'gpt-5-codex', cwd: '/repo/beta' }),
    tokenRow('resp-leaf-2', 150, 0, 0, '2026-01-05T10:40:22.000Z'),
  ]);

  // Parsing the leaf before its ancestors catches any dependency on cache order.
  const leaf = await codexSource.parseFile(refOf(leafFile, LEAF));
  const mid = await codexSource.parseFile(refOf(midFile, MID));
  const root = await codexSource.parseFile(refOf(rootFile, ROOT));
  const batches = [leaf, mid, root].filter((batch): batch is Exclude<typeof batch, null> => batch !== null);
  const result = buildCostSummary(batches, PERIOD);
  assert.equal(result.totalSessions, 1);
  assert.equal(result.sessions[0]?.sessionId, ROOT);
  assert.equal(result.sessions[0]?.inputTokens, 350);
});

const LEGACY_ID = '01a22b1d-75d7-7d52-a501-cd8356ebf301';
const MIXED_ID = '01a22b1d-75d7-7d52-a501-cd8356ebf302';
const AGG_ID = '01a22b1d-75d7-7d52-a501-cd8356ebf303';
const PAIR_ID = '01a22b1d-75d7-7d52-a501-cd8356ebf304';
const OTHER_ID = '01a22b1d-75d7-7d52-a501-cd8356ebf305';
const ZIP_ID = '01a22b1d-75d7-7d52-a501-cd8356ebf306';

function usageRow(input: number, cached: number, output: number): Record<string, number> {
  return {
    input_tokens: input,
    cached_input_tokens: cached,
    cache_write_input_tokens: 0,
    output_tokens: output,
    reasoning_output_tokens: 0,
  };
}

function countRow(
  ordinal: number,
  last: Record<string, number>,
  total: Record<string, number> = last,
  at = '2026-01-05T10:00:05.000Z',
): unknown {
  return {
    timestamp: at,
    ordinal,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: { ...total, total_tokens: 0 },
        last_token_usage: { ...last, total_tokens: 0 },
        model_context_window: 1,
      },
    },
  };
}

test('an old rollout with only token_count rows counts each increment', async () => {
  const file = rollout(`rollout-2026-01-05T11-00-00-${LEGACY_ID}.jsonl`, [
    row('session_meta', { id: LEGACY_ID, cwd: '/repo/alpha' }),
    row('turn_context', { model: 'gpt-5-codex', cwd: '/repo/alpha' }),
    countRow(1, usageRow(100, 40, 10)),
    countRow(2, usageRow(50, 0, 5), usageRow(150, 40, 15)),
  ]);
  const batch = await codexSource.parseFile(refOf(file, LEGACY_ID));
  assert.ok(batch);
  const assistants = batch.events.filter((event) => event.assistant);
  assert.equal(assistants.length, 2);
  assert.deepEqual(assistants[0]?.tokens, {
    input: 60,
    output: 10,
    cacheRead: 40,
    cacheWrite: 0,
    cacheWrite1h: 0,
  });
  assert.equal(assistants[1]?.tokens.input, 50);
  assert.equal(assistants[0]?.model, 'gpt-5-codex');
  // The event namespace is the thread, not the ordinal alone: two threads may
  // both write ordinal 1.
  assert.equal(assistants[0]?.id, `tok:${LEGACY_ID}:1`);
});

test('a mixed rollout keeps legacy counts and drops each record duplicate', async () => {
  const file = rollout(`rollout-2026-01-05T11-10-00-${MIXED_ID}.jsonl`, [
    row('session_meta', { id: MIXED_ID, cwd: '/repo/alpha' }),
    row('turn_context', { model: 'gpt-5-codex', cwd: '/repo/alpha' }),
    countRow(1, usageRow(100, 0, 10)),
    countRow(2, usageRow(200, 0, 20), usageRow(300, 0, 30)),
    row('token_usage_record', { response_id: 'resp-a', usage: usageRow(300, 100, 30) }),
    countRow(3, usageRow(300, 100, 30)),
    row('token_usage_record', { response_id: 'resp-b', usage: usageRow(400, 200, 40) }),
    countRow(4, usageRow(400, 200, 40)),
  ]);
  const batch = await codexSource.parseFile(refOf(file, MIXED_ID));
  assert.ok(batch);
  const assistants = batch.events.filter((event) => event.assistant);
  // Two legacy counts plus two records; the two trailing counts repeat them.
  assert.equal(assistants.length, 4);
  assert.deepEqual(
    assistants.map((event) => event.id),
    [`tok:${MIXED_ID}:1`, `tok:${MIXED_ID}:2`, 'resp:resp-a', 'resp:resp-b'],
  );
  assert.equal(assistants[0]?.tokens.input, 100);
  assert.equal(assistants[2]?.tokens.input, 200);
  assert.equal(assistants[2]?.tokens.cacheRead, 100);
});

test('a count that aggregates several records is not counted twice', async () => {
  const file = rollout(`rollout-2026-01-05T11-20-00-${AGG_ID}.jsonl`, [
    row('session_meta', { id: AGG_ID, cwd: '/repo/alpha' }),
    row('turn_context', { model: 'gpt-5-codex', cwd: '/repo/alpha' }),
    row('token_usage_record', { response_id: 'resp-x', usage: usageRow(100, 0, 10) }),
    row('token_usage_record', { response_id: 'resp-y', usage: usageRow(200, 0, 20) }),
    countRow(1, usageRow(300, 0, 30)),
  ]);
  const batch = await codexSource.parseFile(refOf(file, AGG_ID));
  assert.ok(batch);
  const assistants = batch.events.filter((event) => event.assistant);
  assert.equal(assistants.length, 2);
  assert.deepEqual(assistants.map((event) => event.id).sort(), ['resp:resp-x', 'resp:resp-y']);
});

test('two independent threads can use the same ordinal without colliding', async () => {
  const first = rollout(`rollout-2026-01-05T11-30-00-${PAIR_ID}.jsonl`, [
    row('session_meta', { id: PAIR_ID, cwd: '/repo/alpha' }),
    row('turn_context', { model: 'gpt-5-codex' }),
    countRow(1, usageRow(10, 0, 1)),
  ]);
  const second = rollout(`rollout-2026-01-05T11-30-10-${OTHER_ID}.jsonl`, [
    row('session_meta', { id: OTHER_ID, cwd: '/repo/alpha' }),
    row('turn_context', { model: 'gpt-5-codex' }),
    countRow(1, usageRow(20, 0, 2)),
  ]);
  const [left, right] = await Promise.all([
    codexSource.parseFile(refOf(first, PAIR_ID)),
    codexSource.parseFile(refOf(second, OTHER_ID)),
  ]);
  assert.ok(left);
  assert.ok(right);
  const leftId = left.events.find((event) => event.assistant)?.id;
  const rightId = right.events.find((event) => event.assistant)?.id;
  assert.notEqual(leftId, rightId);
});

test('a count whose record was above the checkpoint is not billed twice', async () => {
  const file = rollout(`rollout-2026-01-05T11-40-00-${ZIP_ID}.jsonl`, [
    row('session_meta', { id: ZIP_ID, cwd: '/repo/alpha' }),
    row('turn_context', { model: 'gpt-5-codex' }),
    row('token_usage_record', { response_id: 'resp-cut', usage: usageRow(100, 0, 10) }),
  ]);
  const ref = refOf(file, ZIP_ID);
  const first = await codexSource.parseFile(ref);
  assert.ok(first);
  appendFileSync(file, `${JSON.stringify(countRow(1, usageRow(100, 0, 10)))}` + '\n');
  const second = await codexSource.parseFile(ref, {
    startOffset: first.consumedBytes,
    eventBase: first.events.length,
    expectedPrefixHash: first.prefixHash,
  });
  assert.ok(second);
  assert.equal(second.resumed, true);
  assert.equal(second.events.length, 0);
});

const WINDOW_ID = '01a22b1d-75d7-7d52-a501-cd8356ebf308';

test('an aggregate count pairs with the newest records even when an older one is out of the window', async () => {
  const file = rollout(`rollout-2026-01-05T12-00-00-${WINDOW_ID}.jsonl`, [
    row('session_meta', { id: WINDOW_ID, cwd: '/repo/alpha' }),
    row('turn_context', { model: 'gpt-5-codex' }),
    tokenRow('resp-old', 10, 0, 1, '2026-01-05T10:00:00.000Z'),
    tokenRow('resp-b', 20, 0, 2, '2026-01-05T10:02:00.000Z'),
    tokenRow('resp-c', 30, 0, 3, '2026-01-05T10:02:10.000Z'),
  ]);
  const ref = refOf(file, WINDOW_ID);
  const first = await codexSource.parseFile(ref);
  assert.ok(first);

  // The count sums the two newest records. The oldest record is outside the
  // pairing window, but it must not stop the search for a smaller window.
  appendFileSync(file, `${JSON.stringify(countRow(1, usageRow(50, 0, 5), undefined, '2026-01-05T10:02:15.000Z'))}\n`);
  const second = await codexSource.parseFile(ref, {
    startOffset: first.consumedBytes,
    eventBase: first.events.length,
    expectedPrefixHash: first.prefixHash,
  });
  assert.ok(second);
  assert.equal(second.resumed, true);
  assert.equal(second.events.length, 0);
});

test('a compressed rollout produces the same facts as its plain copy', async () => {
  const content = `${[
    row('session_meta', { id: '01a22b1d-75d7-7d52-a501-cd8356ebf307', cwd: '/repo/alpha' }),
    row('turn_context', { model: 'gpt-5-codex' }),
    row('token_usage_record', { response_id: 'resp-zip', usage: usageRow(100, 40, 10) }),
  ]
    .map((value) => JSON.stringify(value))
    .join('\n')}\n`;
  const plain = path.join(SESSIONS, 'rollout-2026-01-05T11-50-00-01a22b1d-75d7-7d52-a501-cd8356ebf307.jsonl');
  const compressed = `${plain}.zst`;
  writeFileSync(plain, content);
  writeFileSync(compressed, zstdCompressSync(Buffer.from(content)));
  const plainBatch = await codexSource.parseFile(refOf(plain, '01a22b1d-75d7-7d52-a501-cd8356ebf307'));
  const zipBatch = await codexSource.parseFile(refOf(compressed, '01a22b1d-75d7-7d52-a501-cd8356ebf307'));
  assert.ok(plainBatch);
  assert.ok(zipBatch);
  assert.equal(zipBatch.events.length, plainBatch.events.length);
  assert.deepEqual(
    zipBatch.events.map((event) => ({ id: event.id, tokens: event.tokens, model: event.model })),
    plainBatch.events.map((event) => ({ id: event.id, tokens: event.tokens, model: event.model })),
  );
  // A packed file is never resumed by byte offset.
  assert.equal(zipBatch.consumedBytes, 0);
  assert.equal(zipBatch.prefixHash, '');
});
