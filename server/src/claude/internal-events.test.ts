import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * Internal events are the transcript rows Hermit has no product surface for.
 * The contract matters in both directions: a bookkeeping row must be kept as
 * one `internal` item with its raw JSON, and telemetry that would bloat every
 * session payload must stay out.
 *
 * `store.ts` reads CLAUDE_CONFIG_DIR at import time, so the env has to be set
 * before the module graph loads.
 */
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-internal-test-'));
const configDir = path.join(stateDir, 'claude');
const projectDir = path.join(configDir, 'projects', '-private-tmp-hermit-internal');
fs.mkdirSync(projectDir, { recursive: true });
process.env.HERMIT_STATE_DIR = stateDir;
process.env.CLAUDE_CONFIG_DIR = configDir;

const { parseSessionFile } = await import('./store.js');

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

const SESSION = 'internal-fixture-0001';

function row(value: Record<string, unknown>): string {
  return JSON.stringify({
    sessionId: SESSION,
    cwd: '/private/tmp/hermit-internal',
    isSidechain: false,
    isMeta: false,
    ...value,
  });
}

function user(uuid: string, promptId: string, text: string, timestamp: string): string {
  return row({
    type: 'user',
    uuid,
    promptId,
    parentUuid: 'root',
    timestamp,
    message: { role: 'user', content: text },
  });
}

function assistant(uuid: string, id: string, text: string, timestamp: string): string {
  return row({
    type: 'assistant',
    uuid,
    parentUuid: 'u1',
    timestamp,
    message: {
      id,
      model: 'claude-sonnet-5-5',
      content: [{ type: 'text', text }],
    },
  });
}

const file = path.join(projectDir, `${SESSION}.jsonl`);
fs.writeFileSync(
  file,
  [
    user('u1', 'prompt-1', 'hello', '2026-01-01T10:00:00.000Z'),
    // Transport telemetry: whole request bodies, never an internal event.
    // Bookkeeping rows carry no uuid, so they sit outside the branch chain —
    // exactly how the CLI writes them.
    row({
      type: 'api-request',
      timestamp: '2026-01-01T10:00:01.000Z',
      params: { model: 'claude-sonnet-5-5', messages: [{ content: 'x'.repeat(4000) }] },
    }),
    row({
      type: 'api-request-blob',
      timestamp: '2026-01-01T10:00:02.000Z',
      message: { content: 'y'.repeat(4000) },
    }),
    // Written after every tool result; empty means nothing happened.
    row({ type: 'atis-latch', atis: '', timestamp: '2026-01-01T10:00:03.000Z' }),
    row({
      type: 'queue-operation',
      operation: 'enqueue',
      timestamp: '2026-01-01T10:00:04.000Z',
    }),
    row({ type: 'mode', mode: 'normal', timestamp: '2026-01-01T10:00:05.000Z' }),
    // The CLI rewrites the same state on later turns; only a change is an event.
    row({ type: 'mode', mode: 'normal', timestamp: '2026-01-01T10:00:05.100Z' }),
    row({ type: 'mode', mode: 'plan', timestamp: '2026-01-01T10:00:05.200Z' }),
    // A DAG checkpoint, not an event: the prompt is already in the transcript.
    row({
      type: 'last-prompt',
      lastPrompt: 'hello\nworld',
      timestamp: '2026-01-01T10:00:06.000Z',
    }),
    // Rewritten after every request; never a second copy of the prompt.
    row({
      type: 'last-prompt',
      lastPrompt: 'hello\nworld',
      timestamp: '2026-01-01T10:00:06.500Z',
    }),
    assistant('a1', 'msg_1', 'hi', '2026-01-01T10:00:07.000Z'),
    row({
      type: 'system',
      subtype: 'stop_hook_summary',
      uuid: 'hook-1',
      parentUuid: 'a1',
      timestamp: '2026-01-01T10:00:08.000Z',
      content: 'hook ran',
    }),
    row({
      type: 'attachment',
      uuid: 'att-1',
      parentUuid: 'a1',
      timestamp: '2026-01-01T10:00:09.000Z',
      attachment: {
        type: 'environment',
        snapshot: { workingDirectory: '/private/tmp', extra: 'z'.repeat(2000) },
      },
    }),
    row({
      type: 'attachment',
      uuid: 'att-ctx',
      parentUuid: 'a1',
      timestamp: '2026-01-01T10:00:09.500Z',
      attachment: { type: 'session_context', context: {} },
    }),
    row({ type: 'atis-latch', atis: 'focused', timestamp: '2026-01-01T10:00:10.000Z' }),
    // Context injection: the CLI rewrites these lists constantly and they
    // would drown out the events a reader cares about.
    row({
      type: 'attachment',
      uuid: 'att-list',
      parentUuid: 'a1',
      timestamp: '2026-01-01T10:00:10.500Z',
      attachment: { type: 'deferred_tools_record', tools: [{ name: 'Bash' }] },
    }),
    row({
      type: 'system',
      subtype: 'hook_success',
      uuid: 'hook-ok',
      parentUuid: 'a1',
      timestamp: '2026-01-01T10:00:10.600Z',
      content: 'ok',
    }),
    row({
      type: 'file-history-delta',
      trackingPath: 'web/src/x.ts',
      timestamp: '2026-01-01T10:00:11.000Z',
    }),
    row({
      type: 'tools-used',
      tools: ['Bash', 'Read'],
      timestamp: '2026-01-01T10:00:12.000Z',
    }),
    row({
      type: 'worktree-state',
      worktreeSession: { worktreeName: 'demo', worktreeBranch: 'feat/demo' },
      timestamp: '2026-01-01T10:00:13.000Z',
    }),
    // A type Hermit has never heard of still lands as one line, not dropped.
    row({ type: 'agent-name', agentName: 'reviewer', timestamp: '2026-01-01T10:00:14.000Z' }),
    // A recognized goal attachment becomes the goal state, not an internal row.
    row({
      type: 'attachment',
      uuid: 'att-2',
      parentUuid: 'a1',
      timestamp: '2026-01-01T10:00:15.000Z',
      attachment: {
        type: 'goal_status',
        condition: 'all tests pass',
        sentinel: true,
        met: false,
      },
    }),
  ].join('\n') + '\n',
);

const parsed = parseSessionFile(file, SESSION, true);
const internal = parsed.items.filter(
  (item): item is Extract<(typeof parsed.items)[number], { kind: 'internal' }> => item.kind === 'internal',
);

test('bookkeeping rows become internal items in transcript order', () => {
  assert.deepEqual(
    internal.map((item) => item.type),
    [
      'queue-operation',
      'mode',
      'mode',
      'system:stop_hook_summary',
      'attachment:environment',
      'atis-latch',
      'file-history-delta',
      'worktree-state',
    ],
  );
});

test('a recognized goal attachment is the goal, not an internal event', () => {
  assert.equal(
    internal.some((item) => item.type === 'attachment:goal_status'),
    false,
  );
  assert.equal(parsed.goal?.condition, 'all tests pass');
});

test('internal events do not change the message count', () => {
  // One user prompt and one assistant reply, however many bookkeeping rows.
  assert.equal(parsed.summary.messageCount, 2);
});

test('an internal event keeps a readable line, its row number and its raw row', () => {
  const queue = internal.find((item) => item.type === 'queue-operation');
  assert.ok(queue);
  // The type chip already says `queue-operation`; the text is the row's own
  // value, not a Chinese translation of the type.
  assert.equal(queue.text, 'enqueue');
  assert.ok(queue.raw?.includes('"operation": "enqueue"'));
  // The raw view reads this row again instead of shipping it with the detail.
  assert.equal(typeof queue.line, 'number');
  let previous = -1;
  for (const item of internal) {
    assert.equal(typeof item.line, 'number');
    assert.ok(item.line! > previous);
    previous = item.line!;
  }
});

test('internal events do not belong to a turn and do not extend it', () => {
  for (const item of internal) assert.equal(item.turnId, undefined);
  const turn = parsed.turns[0];
  assert.equal(turn.id, 'u1');
  // The last assistant row is at 10:00:07; the hook and attachment rows come
  // after it but are bookkeeping, not conversation.
  assert.equal(turn.endedAt, '2026-01-01T10:00:07.000Z');
});

test('rows already represented in the conversation are not internal events', () => {
  // The prompt, the tool list and the subagent name all have a first-class row.
  assert.equal(
    internal.some((item) => item.type === 'last-prompt'),
    false,
  );
  assert.equal(
    internal.some((item) => item.type === 'tools-used'),
    false,
  );
  assert.equal(
    internal.some((item) => item.type === 'agent-name'),
    false,
  );
});

test('telemetry, context injection and empty latches are not internal events', () => {
  assert.equal(
    internal.some((item) => item.type.startsWith('api-request')),
    false,
  );
  assert.equal(
    internal.some((item) => item.type === 'attachment:deferred_tools_record'),
    false,
  );
  assert.equal(
    internal.some((item) => item.type === 'system:hook_success'),
    false,
  );
  // The empty latch written after every tool result is noise; a latch that
  // carries a value is a real row.
  const latches = internal.filter((item) => item.type === 'atis-latch');
  assert.equal(latches.length, 1);
  assert.equal(latches[0]?.text, 'focused');
});

test('a state row is emitted on its first value and each change only', () => {
  // normal, normal, plan: the repeat says nothing, the change does.
  const modes = internal.filter((item) => item.type === 'mode').map((item) => item.text);
  assert.deepEqual(modes, ['normal', 'plan']);
});

test('an attachment with no value left after dropping the translation is not shown', () => {
  // `session_context` only carries a context blob the CLI re-injects; the row
  // would read `session_context  session_context`, so it stays out.
  assert.equal(
    internal.some((item) => item.type === 'attachment:session_context'),
    false,
  );
  // A kind with a real payload keeps that payload as the text.
  const environment = internal.find((item) => item.type === 'attachment:environment');
  assert.ok(environment);
  assert.equal(environment.text, '/private/tmp');
});

test('the parser keeps a bounded raw copy for transcripts read whole', () => {
  // Main-session responses drop it and read the row on demand; a subagent
  // transcript is read whole, so its parsed copy stays bounded.
  const attachment = internal.find((item) => item.type === 'attachment:environment');
  assert.ok(attachment?.raw);
  assert.ok(attachment.raw.length <= 801);
});
