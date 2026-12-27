import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { zstdCompressSync } from 'node:zlib';

/**
 * A fork's `history_base.end_byte_offset` can point far into a multi-megabyte
 * source rollout. Reading the prefix must stay on a bounded head + cut-tail
 * window (plain and packed) and report the truncation, both in the index
 * worker and in the synchronous detail reader.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-codex-history-memory-'));
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_CONFIG_FILE = path.join(root, 'config.json');
process.env.CODEX_HOME = path.join(root, 'codex');
fs.mkdirSync(process.env.HERMIT_STATE_DIR, { recursive: true });

const serverRoot = path.dirname(path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url)))));
const { readRolloutRows, readRolloutRowsAsync } = await import('./io.js');
const { parseCodexForIndex } = await import('./parse.js');
const { readCodexRollout } = await import('./view.js');

test.after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const T0 = '2026-01-02T03:04:05.000Z';
const T1 = '2026-01-02T03:04:06.000Z';
const T2 = '2026-01-02T03:04:07.000Z';
const T3 = '2026-01-02T03:04:08.000Z';
const T8 = '2026-01-02T03:04:13.000Z';
const FILLER_BYTES = 30 * 1024 * 1024;

function completed(item: unknown, timestamp: string, turnId = 'turn-1'): unknown {
  return {
    timestamp,
    type: 'event_msg',
    payload: { type: 'item_completed', thread_id: 'thread-1', turn_id: turnId, item },
  };
}

function sessionMeta(id: string, historyBase: Record<string, unknown>): unknown {
  return {
    timestamp: T0,
    type: 'session_meta',
    payload: {
      id,
      cwd: '/work/app',
      timestamp: T0,
      cli_version: '0.172.0',
      originator: 'cli',
      model_provider: 'provider',
      base_instructions: { text: 'be helpful' },
      history_base: historyBase,
    },
  };
}

function turnContext(turnId = 'turn-1'): unknown {
  return {
    timestamp: T1,
    type: 'turn_context',
    payload: {
      turn_id: turnId,
      cwd: '/work/app',
      model: 'gpt-test',
      approval_policy: 'on-request',
      sandbox_policy: { mode: 'workspace-write' },
    },
  };
}

function taskStarted(turnId = 'turn-1'): unknown {
  return {
    timestamp: T1,
    type: 'event_msg',
    payload: { type: 'task_started', turn_id: turnId, started_at: 1767323046, model_context_window: 200_000 },
  };
}

function taskComplete(turnId = 'turn-1'): unknown {
  return {
    timestamp: T8,
    type: 'event_msg',
    payload: { type: 'task_complete', turn_id: turnId, last_agent_message: 'done', duration_ms: 1234 },
  };
}

function line(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

interface ForkFixture {
  forkFile: string;
  forkId: string;
  baseId: string;
}

function makeForkFixture(label: string, packed: boolean): ForkFixture {
  const day = path.join(process.env.CODEX_HOME as string, 'sessions', '2026', '01', '02');
  fs.mkdirSync(day, { recursive: true });
  const baseId = randomUUID();
  const forkId = randomUUID();
  const baseFile = path.join(day, `rollout-2026-01-02T03-04-05-${baseId}.jsonl`);
  const chunks: string[] = [
    line(sessionMeta(baseId, {})),
    line(turnContext()),
    line(taskStarted()),
    line(completed({ type: 'UserMessage', id: 'item-user', content: [{ type: 'text', text: '修复登录 bug' }] }, T2)),
  ];
  fs.writeFileSync(baseFile, chunks.join(''));
  // One huge filler row in the middle: neither end window should parse it.
  fs.appendFileSync(
    baseFile,
    '{"timestamp":"' +
      T3 +
      '","type":"response_item","payload":{"type":"function_call_output","call_id":"filler","output":"',
  );
  const megabyte = 'x'.repeat(1024 * 1024);
  for (let i = 0; i < FILLER_BYTES / megabyte.length; i += 1) {
    fs.appendFileSync(baseFile, megabyte);
  }
  fs.appendFileSync(baseFile, '"}}\n');
  fs.appendFileSync(
    baseFile,
    line(completed({ type: 'AgentMessage', id: 'item-agent', text: '好的，我先看一下。' }, T3)),
  );
  fs.appendFileSync(baseFile, line(taskComplete()));
  const endByteOffset = fs.statSync(baseFile).size;
  fs.appendFileSync(baseFile, line(completed({ type: 'AgentMessage', id: 'after-cut', text: '不该出现在分叉里' }, T8)));

  let historySource = baseFile;
  if (packed) {
    const compressed = zstdCompressSync(fs.readFileSync(baseFile));
    historySource = `${baseFile}.zst`;
    fs.writeFileSync(historySource, compressed);
    fs.rmSync(baseFile);
  }
  assert.ok(historySource);

  const forkFile = path.join(day, `rollout-2026-01-02T03-04-05-${forkId}.jsonl`);
  const fork = [
    sessionMeta(forkId, { thread_id: baseId, end_byte_offset: endByteOffset }),
    turnContext('turn-2'),
    taskStarted('turn-2'),
    completed(
      { type: 'UserMessage', id: 'fork-user', content: [{ type: 'text', text: `分叉后的新问题 ${label}` }] },
      T8,
      'turn-2',
    ),
  ];
  fs.writeFileSync(forkFile, fork.map(line).join(''));
  return { forkFile, forkId, baseId };
}

function assertTexts(rows: unknown[], label: string): void {
  const raw = JSON.stringify(rows);
  assert.ok(raw.includes('修复登录 bug'), `${label}: head user message survives`);
  assert.ok(raw.includes('好的，我先看一下。'), `${label}: tail agent message before the cut survives`);
  assert.ok(raw.includes(`分叉后的新问题 ${label}`), `${label}: fork rows survive`);
  assert.ok(!raw.includes('不该出现在分叉里'), `${label}: rows after the cut are excluded`);
  assert.ok(!raw.includes('xxxx'), `${label}: the huge middle row is not parsed`);
}

test('a plain fork cut above 8MB reports truncation in async and sync reads', async () => {
  const fixture = makeForkFixture('plain-detail', false);
  const asyncRead = await readRolloutRowsAsync(fixture.forkFile);
  assert.equal(asyncRead.truncated, true);
  assertTexts(asyncRead.rows, 'plain-detail');

  const syncRead = readRolloutRows(fixture.forkFile);
  assert.equal(syncRead.truncated, true);
  assertTexts(syncRead.rows, 'plain-detail');

  const detail = readCodexRollout(fixture.forkFile, fixture.forkId);
  assert.ok(detail);
  assert.equal(detail.truncated, true);
  assertTexts(detail.items, 'plain-detail');

  const indexed = await parseCodexForIndex(fixture.forkFile, fixture.forkId, true);
  assert.ok(indexed);
  // A bounded size read keeps older rows on disk; it is not deleted history.
  assert.equal(indexed.historyTruncated, undefined);
  assert.equal(indexed.summary.title, '修复登录 bug');

  const withTail = await parseCodexForIndex(fixture.forkFile, fixture.forkId, true, 'first-user-message', true);
  assert.ok(withTail?.tail);
  assert.equal(withTail.tail.historyTruncated, undefined);
  assert.equal(withTail.tail.sourceHasMoreBefore, true);
  assert.equal(withTail.tail.ringTruncated, true);
});

test('a packed fork cut above 8MB reports truncation without inflating the prefix', async () => {
  const fixture = makeForkFixture('packed-detail', true);
  const asyncRead = await readRolloutRowsAsync(fixture.forkFile);
  assert.equal(asyncRead.truncated, true);
  assertTexts(asyncRead.rows, 'packed-detail');

  const syncRead = readRolloutRows(fixture.forkFile);
  assert.equal(syncRead.truncated, true);
  assertTexts(syncRead.rows, 'packed-detail');

  const detail = readCodexRollout(fixture.forkFile, fixture.forkId);
  assert.ok(detail);
  assert.equal(detail.truncated, true);
  assertTexts(detail.items, 'packed-detail');
});

test('the index worker parses a >8MB plain and packed fork inside a 64MB worker heap', () => {
  const childScript = path.join(root, 'parse-worker-check.mjs');
  const poolUrl = pathToFileURL(path.join(serverRoot, 'src/costs/worker-pool.ts')).href;
  const profileUrl = pathToFileURL(path.join(serverRoot, 'src/codex/read-model-profile.ts')).href;
  fs.writeFileSync(
    childScript,
    `import { pathToFileURL } from 'node:url';
const { indexInPool, poolStats, shutdownScanPool } = await import(${JSON.stringify(poolUrl)});
const { CODEX_READ_MODEL } = await import(${JSON.stringify(profileUrl)});
const [file, sessionId] = process.argv.slice(2);
try {
  const result = await indexInPool({ file, sessionId, collectText: true, wantTail: true, profile: CODEX_READ_MODEL });
  console.log(JSON.stringify({
    ok: true,
    title: result?.summary.title ?? null,
    messageCount: result?.summary.messageCount ?? 0,
    historyTruncated: result?.historyTruncated === true,
    hasTailMore: result?.tail?.sourceHasMoreBefore === true,
    hasForkText: (result?.units ?? []).some((unit) => unit.text.includes('分叉后的新问题')),
    stats: poolStats().index,
    maxRSS: process.resourceUsage().maxRSS,
  }));
} catch (error) {
  console.log(JSON.stringify({ ok: false, code: error?.code, message: error?.message }));
  process.exitCode = 1;
}
await shutdownScanPool();
`,
  );
  for (const packed of [false, true]) {
    const fixture = makeForkFixture(packed ? 'packed-worker' : 'plain-worker', packed);
    const child = spawnSync(process.execPath, ['--import', 'tsx', childScript, fixture.forkFile, fixture.forkId], {
      cwd: serverRoot,
      env: { ...process.env, HERMIT_PARSE_WORKER_OLD_GEN_MB: '64' },
      encoding: 'utf8',
      timeout: 60_000,
    });
    assert.equal(child.status, 0, `${child.stderr || child.stdout}`.slice(-2000));
    const output = JSON.parse(child.stdout.trim().split('\n').at(-1) ?? '{}') as {
      ok: boolean;
      title: string | null;
      messageCount: number;
      historyTruncated: boolean;
      hasTailMore: boolean;
      hasForkText: boolean;
      stats: { contentLimitFailures: number };
    };
    assert.equal(output.ok, true, JSON.stringify(output));
    assert.equal(output.title, '修复登录 bug');
    assert.equal(output.historyTruncated, false);
    assert.equal(output.hasTailMore, true);
    assert.equal(output.hasForkText, true);
    assert.ok(output.messageCount >= 3);
    assert.equal(output.stats.contentLimitFailures, 0);
  }
});
