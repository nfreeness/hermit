import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * With a very small worker heap limit, a single oversized transcript makes the
 * worker hit its resource limit. That is a content failure: it rejects only
 * that job, never disables the pool, never falls back to the main thread, and
 * the replacement worker serves the next files normally.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-pool-limit-'));
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_CONFIG_FILE = path.join(root, 'config.json');
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
// 24MB keeps headroom for the worker's module compilation under parallel test
// load; the oversized transcript and 60k-row cost file still exceed the limit.
process.env.HERMIT_PARSE_WORKER_OLD_GEN_MB = '24';
const projectsDir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', '-tmp-limit');
fs.mkdirSync(projectsDir, { recursive: true });

const { claudeCodeSource } = await import('./sources/claude-code/index.js');
const { indexInPool, isContentLimitError, scanInPool, poolDisabled, poolStats, shutdownScanPool, trimIdleScanPool } =
  await import('./worker-pool.js');

test.after(async () => {
  await shutdownScanPool();
  fs.rmSync(root, { recursive: true, force: true });
});

function writeTranscript(id: string, text: string): string {
  const file = path.join(projectsDir, `${id}.jsonl`);
  const rows = [
    {
      type: 'user',
      sessionId: id,
      cwd: '/tmp/limit',
      uuid: 'u1',
      timestamp: '2026-10-31T10:00:00.000Z',
      message: { role: 'user', content: text },
    },
    {
      type: 'assistant',
      sessionId: id,
      cwd: '/tmp/limit',
      uuid: 'a1',
      parentUuid: 'u1',
      timestamp: '2026-10-31T10:00:01.000Z',
      message: { id: 'm1', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'ok' }] },
    },
  ];
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return file;
}

test('a content OOM rejects only its job and the pool keeps serving', async () => {
  const big = writeTranscript('big', 'x'.repeat(15 * 1024 * 1024));
  const small = writeTranscript('small', 'hello');

  const failure = await indexInPool({ file: big, sessionId: 'big', collectText: true }).then(
    () => null,
    (error: unknown) => error,
  );
  assert.ok(isContentLimitError(failure), `expected a content limit error, got ${String(failure)}`);
  assert.equal(poolDisabled(), false);
  assert.equal(poolStats().index.contentLimitFailures, 1);

  const next = await indexInPool({ file: small, sessionId: 'small', collectText: true });
  assert.ok(next && !('ignored' in next) && !('missing' in next));
  assert.equal(next.summary.messageCount, 2);
  assert.equal(poolDisabled(), false);
});

function writeHeavyCostTranscript(id: string, rows = 60_000): string {
  const file = path.join(projectsDir, `${id}.jsonl`);
  const lines: string[] = [];
  for (let index = 0; index < rows; index += 1) {
    lines.push(
      JSON.stringify({
        type: 'user',
        sessionId: id,
        cwd: '/tmp/limit',
        uuid: `u${index}`,
        timestamp: '2026-10-31T10:00:00.000Z',
        message: { role: 'user', content: `message ${index}` },
      }),
    );
  }
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

test('a cost job hitting the worker limit rejects instead of parsing on the main thread', async () => {
  const big = writeHeavyCostTranscript('big-cost');
  const small = writeTranscript('small-cost', 'hello cost');
  const ref = claudeCodeSource.discover().files.find((entry) => entry.path === big);
  assert.ok(ref, 'the big transcript is discovered');

  const failure = await scanInPool('claude-code', ref).then(
    () => null,
    (error: unknown) => error,
  );
  assert.ok(isContentLimitError(failure), `expected a content limit error, got ${String(failure)}`);
  assert.equal(poolDisabled(), false);
  assert.ok(poolStats().cost.contentLimitFailures >= 1);

  const smallRef = claudeCodeSource.discover().files.find((entry) => entry.path === small);
  assert.ok(smallRef);
  const parsed = await scanInPool('claude-code', smallRef);
  assert.equal(parsed?.events.length, 2);
  assert.equal(poolDisabled(), false);
});

test('trimming idle workers frees them without disabling the pool', async () => {
  await trimIdleScanPool();
  assert.equal(poolDisabled(), false);
  const small = writeTranscript('small-after-trim', 'hello after trim');
  const parsed = await indexInPool({ file: small, sessionId: 'small-after-trim', collectText: true });
  assert.ok(parsed && !('ignored' in parsed) && !('missing' in parsed));
  assert.equal(parsed.summary.messageCount, 2);
  assert.equal(poolDisabled(), false);
});
