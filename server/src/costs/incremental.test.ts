import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * A fresh state directory per process: these tests append to transcripts and
 * read the checkpoint the indexer stored, so they must not share a ledger with
 * the other cost tests.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-cost-incremental-'));
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.CLAUDE_CONFIG_DIR = path.join(process.env.HOME, '.claude');

const projectDir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', '-tmp-incremental');
fs.mkdirSync(projectDir, { recursive: true });

const now = new Date().toISOString();
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function userRow(uuid: string, cwd: string, text = 'hello'): Record<string, unknown> {
  return {
    type: 'user',
    uuid,
    timestamp: now,
    cwd,
    message: { role: 'user', content: [{ type: 'text', text }] },
  };
}

function assistantRow(id: string, uuid: string, tokens: number, cwd: string): Record<string, unknown> {
  return {
    type: 'assistant',
    uuid,
    timestamp: now,
    cwd,
    message: {
      id,
      model: 'claude-haiku-4-5',
      usage: { input_tokens: tokens, output_tokens: 0 },
      content: [{ type: 'text', text: 'ok' }],
    },
  };
}

function assistantRowFor(
  model: string,
  id: string,
  uuid: string,
  tokens: number,
  cwd: string,
): Record<string, unknown> {
  const row = assistantRow(id, uuid, tokens, cwd);
  (row.message as Record<string, unknown>).model = model;
  return row;
}

function line(row: Record<string, unknown>): string {
  return `${JSON.stringify(row)}\n`;
}

function write(name: string, rows: Record<string, unknown>[]): string {
  const file = path.join(projectDir, `${name}.jsonl`);
  fs.writeFileSync(file, rows.map(line).join(''));
  return file;
}

/** A subagent transcript lives under `<main-session>/subagents/`. */
function writeSubagent(sessionId: string, name: string, rows: Record<string, unknown>[]): string {
  const dir = path.join(projectDir, sessionId, 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}.jsonl`);
  fs.writeFileSync(file, rows.map(line).join(''));
  return file;
}

function summary(cwd: string, force = true) {
  return getCostSummary({ kind: 'all', projectPath: cwd, force });
}

function closeValue(left: unknown, right: unknown): boolean {
  if (typeof left === 'number' && typeof right === 'number') {
    if (left === right) return true;
    const scale = Math.max(1, Math.abs(left), Math.abs(right));
    return Math.abs(left - right) <= 1e-9 * scale;
  }
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, index) => closeValue(item, right[index]));
  }
  if (left && right && typeof left === 'object' && typeof right === 'object') {
    const a = left as Record<string, unknown>;
    const b = right as Record<string, unknown>;
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...keys].every((key) => closeValue(a[key], b[key]));
  }
  return left === right;
}

function assertRollupsMatch(actual: unknown, rebuilt: unknown, label: string): void {
  assert.ok(closeValue(actual, rebuilt), `${label} differs after a full rebuild`);
}

const { getCostSummary, shutdownCosts } = await import('./index.js');
const { openReader } = await import('./store/schema.js');

test.after(async () => {
  await shutdownCosts();
  fs.rmSync(root, { recursive: true, force: true });
});

interface StoredFile {
  parsed_offset: number;
  event_count: number;
  covered_events: number;
  size: number;
  parser_version: number;
}

function storedFile(file: string): StoredFile {
  const db = openReader();
  try {
    return db
      .prepare(
        'SELECT parsed_offset, event_count, covered_events, size, parser_version FROM files WHERE source = ? AND path = ?',
      )
      .get('claude-code', file) as unknown as StoredFile;
  } finally {
    db.close();
  }
}

test('an appended suffix advances the checkpoint and keeps row indexes absolute', async () => {
  const cwd = '/repo/incremental-append';
  const file = write('append', [userRow('u0', cwd), assistantRow('msg_a', 'a0', 1_000_000, cwd)]);
  const before = await summary(cwd);
  const checkpoint = storedFile(file);
  assert.equal(checkpoint.event_count, 2);
  assert.equal(checkpoint.parsed_offset, fs.statSync(file).size);

  // A row without message/request/uuid falls back to its absolute row index.
  const fallback = {
    type: 'assistant',
    timestamp: now,
    cwd,
    message: {
      model: 'claude-haiku-4-5',
      usage: { input_tokens: 1_000_000, output_tokens: 0 },
      content: [{ type: 'text', text: 'fallback' }],
    },
  };
  fs.appendFileSync(file, line(fallback));
  const after = await summary(cwd);
  assert.equal(after.totalMessages, before.totalMessages + 1);
  assert.equal(storedFile(file).event_count, 3);

  // A metadata-only touch forces the full rollup path. The numbers must match
  // the incremental rollup the append just wrote.
  const touched = new Date();
  fs.utimesSync(file, touched, touched);
  const rebuilt = await summary(cwd);
  for (const key of ['totalCostUsd', 'totalMessages', 'days', 'models', 'tools', 'sessions'] as const) {
    assertRollupsMatch(after[key], rebuilt[key], key);
  }

  const db = openReader();
  try {
    const ids = db
      .prepare('SELECT event_id FROM file_events WHERE source = ? AND path = ? ORDER BY row_index')
      .all('claude-code', file) as unknown as { event_id: string }[];
    assert.deepEqual(
      ids.map((row) => row.event_id),
      ['id:u0', 'id:msg_a', `row:${file}:2`],
    );
  } finally {
    db.close();
  }
});

test('a trailing half-written row waits for the rest of the line', async () => {
  const cwd = '/repo/incremental-partial';
  const file = write('partial', [assistantRow('msg_p0', 'p0', 1_000_000, cwd)]);
  const before = await summary(cwd);
  const complete = JSON.stringify(assistantRow('msg_p1', 'p1', 1_000_000, cwd));
  const cut = Math.floor(complete.length / 2);
  fs.appendFileSync(file, complete.slice(0, cut));

  const partial = await summary(cwd);
  assert.equal(partial.totalMessages, before.totalMessages);
  assert.equal(storedFile(file).parsed_offset, fs.statSync(file).size - cut);

  fs.appendFileSync(file, `${complete.slice(cut)}\n`);
  const done = await summary(cwd);
  assert.equal(done.totalMessages, before.totalMessages + 1);
  assert.equal(storedFile(file).parsed_offset, fs.statSync(file).size);
});

test('a rewritten prefix falls back to a full scan', async () => {
  const cwd = '/repo/incremental-rewrite';
  const original = assistantRow('msg_old', 'old0', 1_000_000, cwd);
  const file = write('rewrite', [original]);
  const before = await summary(cwd);
  assert.equal(before.totalMessages, 1);

  // Same byte length, different first line: the prefix hash must reject resume.
  const replacement = assistantRow('msg_new', 'new0', 2_000_000, cwd);
  const text = line(replacement);
  assert.equal(Buffer.byteLength(text), fs.statSync(file).size);
  fs.writeFileSync(file, text);

  const after = await summary(cwd);
  assert.equal(after.totalMessages, 1);
  assert.ok(after.totalCostUsd > before.totalCostUsd, `${before.totalCostUsd} -> ${after.totalCostUsd}`);
  const checkpoint = storedFile(file);
  assert.equal(checkpoint.event_count, 1);
  assert.equal(checkpoint.parsed_offset, fs.statSync(file).size);
});

test('rewriting a file shorter than its checkpoint drops the old facts', async () => {
  const cwd = '/repo/incremental-truncate';
  const file = write('truncate', [
    userRow('t-u0', cwd),
    assistantRow('msg_t0', 't0', 1_000_000, cwd),
    assistantRow('msg_t1', 't1', 1_000_000, cwd),
  ]);
  await summary(cwd);
  assert.equal(storedFile(file).event_count, 3);

  fs.writeFileSync(file, line(assistantRow('msg_t2', 't2', 2_000_000, cwd)));
  const after = await summary(cwd);
  const checkpoint = storedFile(file);
  assert.equal(checkpoint.event_count, 1);
  assert.equal(checkpoint.parsed_offset, fs.statSync(file).size);
  assert.equal(after.totalMessages, 1);
});

test('a cost-state appended later covers stored rows and becomes authoritative', async () => {
  const cwd = '/repo/incremental-covered';
  const file = write('covered', [
    userRow('c-u0', cwd),
    assistantRow('msg_c0', 'c0', 1_000_000, cwd),
    assistantRow('msg_c1', 'c1', 1_000_000, cwd),
  ]);
  await summary(cwd);
  assert.equal(storedFile(file).covered_events, 0);

  const costState = {
    type: 'cost-state',
    startTime: Date.now() - 60_000,
    totalCostUSD: 5,
    modelUsage: {
      'claude-haiku-4-5': {
        inputTokens: 3_000_000,
        outputTokens: 0,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        cacheCreationEphemeral1hInputTokens: 0,
        costUSD: 5,
      },
    },
  };
  fs.appendFileSync(file, `${line(costState)}${line({ type: 'ai-title', aiTitle: '新标题' })}`);
  const covered = await summary(cwd);
  const checkpoint = storedFile(file);
  assert.equal(checkpoint.covered_events, 3);
  assert.equal(covered.totalCostUsd, 5);
  assert.equal(covered.sessions[0]?.title, '新标题');

  const db = openReader();
  try {
    const rows = db
      .prepare('SELECT covered FROM file_events WHERE source = ? AND path = ? ORDER BY row_index')
      .all('claude-code', file) as unknown as { covered: number }[];
    assert.deepEqual(
      rows.map((row) => row.covered),
      [1, 1, 1],
    );
  } finally {
    db.close();
  }

  // A row after the last cost-state is in flight: it adds cost but is not
  // retroactively covered until the next cost-state arrives.
  fs.appendFileSync(file, line(assistantRow('msg_c2', 'c2', 1_000_000, cwd)));
  const inFlight = await summary(cwd);
  assert.ok(inFlight.totalCostUsd > 5, `cost ${inFlight.totalCostUsd}`);
  assert.equal(storedFile(file).covered_events, 3);

  const touched = new Date();
  fs.utimesSync(file, touched, touched);
  const rebuilt = await summary(cwd);
  for (const key of ['totalCostUsd', 'totalMessages', 'days', 'models', 'tools', 'sessions'] as const) {
    assertRollupsMatch(inFlight[key], rebuilt[key], key);
  }
  await tick();
});

test('a zero cost-state keeps appended rows free', async () => {
  const cwd = '/repo/incremental-free';
  const file = write('free', [
    userRow('f-u0', cwd),
    assistantRow('msg_f0', 'f0', 1_000_000, cwd),
    {
      type: 'cost-state',
      startTime: Date.now() - 60_000,
      totalCostUSD: 0,
      modelUsage: {
        'claude-haiku-4-5': {
          inputTokens: 1_000_000,
          outputTokens: 0,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          cacheCreationEphemeral1hInputTokens: 0,
          costUSD: 0,
        },
      },
    },
  ]);
  const free = await summary(cwd);
  assert.equal(free.totalCostUsd, 0);

  fs.appendFileSync(file, line(assistantRow('msg_f1', 'f1', 1_000_000, cwd)));
  const after = await summary(cwd);
  assert.equal(after.totalCostUsd, 0);
  assert.equal(after.totalMessages, free.totalMessages + 1);

  const touched = new Date();
  fs.utimesSync(file, touched, touched);
  const rebuilt = await summary(cwd);
  for (const key of ['totalCostUsd', 'totalMessages', 'days', 'models', 'sessions'] as const) {
    assertRollupsMatch(after[key], rebuilt[key], key);
  }
});

test('an in-flight row for a zero-cost model does not add table price', async () => {
  const cwd = '/repo/incremental-mixed-free';
  const file = write('mixed-free', [
    userRow('mf-u0', cwd),
    assistantRow('msg_mf0', 'mf0', 1_000_000, cwd),
    {
      type: 'cost-state',
      startTime: Date.now() - 60_000,
      totalCostUSD: 1,
      modelUsage: {
        'claude-sonnet-4-5': {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          cacheCreationEphemeral1hInputTokens: 0,
          costUSD: 1,
        },
        'claude-haiku-4-5': {
          inputTokens: 1_000_000,
          outputTokens: 0,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          cacheCreationEphemeral1hInputTokens: 0,
          costUSD: 0,
        },
      },
    },
  ]);
  const before = await summary(cwd);
  assert.equal(before.totalCostUsd, 1);

  // The provider billed nothing for haiku in this session: an in-flight row
  // must stay free even though the session total is positive.
  fs.appendFileSync(file, line(assistantRow('msg_mf1', 'mf1', 1_000_000, cwd)));
  const after = await summary(cwd);
  assert.equal(after.totalCostUsd, 1, `cost ${after.totalCostUsd}`);

  const touched = new Date();
  fs.utimesSync(file, touched, touched);
  const rebuilt = await summary(cwd);
  for (const key of ['totalCostUsd', 'totalMessages', 'days', 'models', 'tools', 'sessions'] as const) {
    assertRollupsMatch(after[key], rebuilt[key], key);
  }
});

test('an unpriceable Anthropic model uses the cost-state blended rate', async () => {
  const cwd = '/repo/incremental-blended';
  const file = write('blended', [
    userRow('bl-u0', cwd),
    {
      type: 'cost-state',
      startTime: Date.now() - 60_000,
      totalCostUSD: 20,
      modelUsage: {
        'claude-opus-6': {
          inputTokens: 1_000_000,
          outputTokens: 0,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
          cacheCreationEphemeral1hInputTokens: 0,
          costUSD: 20,
        },
      },
    },
  ]);
  const before = await summary(cwd);
  assert.equal(before.totalCostUsd, 20);

  // The table has no `claude-opus-6` rate; the full rollup prices the
  // in-flight row from the provider's own $20/1M instead of leaving it at 0.
  fs.appendFileSync(file, line(assistantRowFor('claude-opus-6', 'msg_bl1', 'bl1', 1_000_000, cwd)));
  const after = await summary(cwd);
  assert.equal(after.totalCostUsd, 40, `cost ${after.totalCostUsd}`);

  const touched = new Date();
  fs.utimesSync(file, touched, touched);
  const rebuilt = await summary(cwd);
  for (const key of ['totalCostUsd', 'totalMessages', 'days', 'models', 'tools', 'sessions'] as const) {
    assertRollupsMatch(after[key], rebuilt[key], key);
  }
});

test('a late subagent row inside the parent cost-state is not priced as in-flight', async () => {
  const cwd = '/repo/incremental-subagent-covered';
  const sessionId = 'subagent-coverage';
  const start = '2026-02-01T10:00:00.000Z';
  const coveredUntil = '2026-02-01T10:01:00.000Z';
  const early = '2026-02-01T10:00:20.000Z';
  const late = '2026-02-01T10:00:40.000Z';
  const at = (row: Record<string, unknown>, timestamp: string): Record<string, unknown> => ({
    ...row,
    timestamp,
  });

  fs.writeFileSync(
    path.join(projectDir, `${sessionId}.jsonl`),
    [
      at(userRow('sc-u0', cwd), start),
      at(assistantRow('msg_sc0', 'sc0', 1_000_000, cwd), coveredUntil),
      {
        type: 'cost-state',
        startTime: Date.parse(start),
        totalCostUSD: 5,
        modelUsage: {
          'claude-haiku-4-5': {
            inputTokens: 3_000_000,
            outputTokens: 0,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
            cacheCreationEphemeral1hInputTokens: 0,
            costUSD: 5,
          },
        },
      },
    ]
      .map(line)
      .join(''),
  );
  const subagent = writeSubagent(sessionId, 'agent-1', [at(assistantRow('msg_sub0', 'sub0', 1_000_000, cwd), early)]);

  const before = await summary(cwd);
  assert.equal(before.totalCostUsd, 5);

  // The parent's last cost-state covers rows up to `coveredUntil`, so this
  // append is already paid for; the append path must not price it again.
  fs.appendFileSync(subagent, line(at(assistantRow('msg_sub1', 'sub1', 1_000_000, cwd), late)));
  const after = await summary(cwd);
  assert.equal(after.totalCostUsd, 5);
  assert.equal(after.totalMessages, before.totalMessages + 1);

  const touched = new Date();
  fs.utimesSync(subagent, touched, touched);
  const rebuilt = await summary(cwd);
  for (const key of ['totalCostUsd', 'totalMessages', 'days', 'models', 'tools', 'sessions'] as const) {
    assertRollupsMatch(after[key], rebuilt[key], key);
  }
});

test('a subagent append keeps the parent session title', async () => {
  const cwd = '/repo/incremental-subagent-title';
  const sessionId = 'subagent-title';
  const start = '2026-02-01T10:00:00.000Z';
  const at = (row: Record<string, unknown>, timestamp: string): Record<string, unknown> => ({
    ...row,
    timestamp,
  });

  fs.writeFileSync(
    path.join(projectDir, `${sessionId}.jsonl`),
    [
      at(userRow('st-u0', cwd, 'Main session title'), start),
      at(assistantRow('msg_st0', 'st0', 1_000_000, cwd), start),
      {
        type: 'cost-state',
        startTime: Date.parse(start),
        totalCostUSD: 5,
        modelUsage: {
          'claude-haiku-4-5': {
            inputTokens: 3_000_000,
            outputTokens: 0,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
            cacheCreationEphemeral1hInputTokens: 0,
            costUSD: 5,
          },
        },
      },
    ]
      .map(line)
      .join(''),
  );
  const subagent = writeSubagent(sessionId, 'agent-1', [
    at(userRow('st-s0', cwd, 'Subagent task prompt'), start),
    at(assistantRow('msg_st1', 'st1', 1_000_000, cwd), start),
  ]);

  const before = await summary(cwd);
  assert.equal(before.sessions[0]?.title, 'Main session title');

  // The append takes the fast rollup path. The subagent file carries its own
  // prompt as a title, but the session title must stay the main file's; a full
  // rebuild would otherwise disagree with the incremental result.
  fs.appendFileSync(subagent, line(at(assistantRow('msg_st2', 'st2', 1_000_000, cwd), '2026-02-01T10:02:00.000Z')));
  const after = await summary(cwd);
  assert.equal(after.sessions[0]?.title, 'Main session title');
  assert.equal(after.totalMessages, before.totalMessages + 1);

  const touched = new Date();
  fs.utimesSync(subagent, touched, touched);
  const rebuilt = await summary(cwd);
  assert.equal(rebuilt.sessions[0]?.title, 'Main session title');
});

test('a parser version bump reparses instead of resuming from the checkpoint', async () => {
  const cwd = '/repo/incremental-parser';
  const file = write('parser', [userRow('pv-u0', cwd), assistantRow('msg_pv0', 'pv0', 1_000_000, cwd)]);
  const before = await summary(cwd);
  const stored = storedFile(file);
  assert.ok(stored.parser_version > 0);

  // A new parser version invalidates the checkpoint: rows written by the old
  // parser cannot be trusted as the first half of the file.
  const { openWriter } = await import('./store/schema.js');
  const db = openWriter();
  try {
    db.prepare('UPDATE files SET parser_version = ? WHERE source = ? AND path = ?').run(
      stored.parser_version - 1,
      'claude-code',
      file,
    );
  } finally {
    db.close();
  }

  const after = await summary(cwd);
  const reparsed = storedFile(file);
  assert.equal(reparsed.parser_version, stored.parser_version);
  assert.equal(reparsed.event_count, stored.event_count);

  const reader = openReader();
  try {
    const rows = reader
      .prepare('SELECT COUNT(*) AS n FROM file_events WHERE source = ? AND path = ?')
      .get('claude-code', file) as unknown as { n: number };
    assert.equal(Number(rows.n), stored.event_count);
  } finally {
    reader.close();
  }
  for (const key of ['totalCostUsd', 'totalMessages', 'days', 'models', 'sessions'] as const) {
    assertRollupsMatch(after[key], before[key], key);
  }
});
