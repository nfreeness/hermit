import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-cost-pool-error-'));
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');

const { __workerJobErrorForTests, indexInPool, isContentLimitError, poolStats, shutdownScanPool } = await import(
  './worker-pool.js'
);

test.after(async () => {
  await shutdownScanPool();
  fs.rmSync(root, { recursive: true, force: true });
});

test('a posted worker content-limit error is classified, counted and keeps the pool usable', async () => {
  const before = poolStats().index.contentLimitFailures;
  const error = __workerJobErrorForTests(
    'index',
    'Worker terminated due to reaching memory limit: JavaScript heap out of memory',
  );
  assert.equal(isContentLimitError(error), true);
  assert.equal((error as NodeJS.ErrnoException).code, 'ERR_PARSE_CONTENT_LIMIT');
  assert.match(error.message, /parse worker content limit/);
  assert.equal(poolStats().index.contentLimitFailures, before + 1);

  const costBefore = poolStats().cost.contentLimitFailures;
  const costError = __workerJobErrorForTests('cost', 'Invalid string length');
  assert.equal(isContentLimitError(costError), true);
  assert.equal(poolStats().cost.contentLimitFailures, costBefore + 1);

  const tailBefore = poolStats().tail.contentLimitFailures;
  const tailError = __workerJobErrorForTests('tail', 'Invalid string length');
  assert.equal(isContentLimitError(tailError), true);
  assert.equal(poolStats().tail.contentLimitFailures, tailBefore + 1);

  const plain = __workerJobErrorForTests('index', 'something unrelated');
  assert.equal(isContentLimitError(plain), false);
  assert.equal(plain.message, 'something unrelated');
  assert.equal(poolStats().index.contentLimitFailures, before + 1);

  // The pool was not disabled by a content-limit classification.
  const dir = path.join(process.env.CLAUDE_CONFIG_DIR!, 'projects', '-tmp-demo');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'session-1.jsonl');
  fs.writeFileSync(
    file,
    `${JSON.stringify({
      type: 'user',
      uuid: 'u1',
      timestamp: '2026-10-31T10:00:00.000Z',
      message: { content: 'hello' },
    })}\n`,
  );
  const parsed = await indexInPool({ file, sessionId: 'session-1', collectText: true });
  assert.ok(parsed && !('ignored' in parsed));
});
