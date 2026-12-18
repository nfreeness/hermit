import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * Background worker lanes: bounded queue, cancellation with worker rebuild,
 * session affinity, and isolation between read-model/cost/interactive lanes.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-worker-lane-'));
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_CONFIG_FILE = path.join(root, 'config.json');
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
process.env.HERMIT_INDEX_WORKERS = '2';
process.env.HERMIT_COST_LANE_WORKERS = '1';
process.env.HERMIT_INDEX_QUEUE_LIMIT = '2';
process.env.HERMIT_COST_QUEUE_LIMIT = '2';
const projectsDir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', '-tmp-lane');
fs.mkdirSync(projectsDir, { recursive: true });

const { claudeCodeSource } = await import('./sources/claude-code/index.js');
const {
  cancelBackgroundJobs,
  cancelIndexSession,
  indexInPool,
  isCanceledError,
  isQueueFullError,
  poolLaneStats,
  scanInPool,
  shutdownScanPool,
  trimIdleScanPool,
} = await import('./worker-pool.js');
const { InteractivePool } = await import('../transcript/interactive-pool.js');

test.after(async () => {
  await shutdownScanPool();
  fs.rmSync(root, { recursive: true, force: true });
});

function writeTranscript(id: string, text = 'hello', extraRows = 0): string {
  const file = path.join(projectsDir, `${id}.jsonl`);
  const rows: Record<string, unknown>[] = [
    {
      type: 'user',
      sessionId: id,
      cwd: '/tmp/lane',
      uuid: 'u1',
      timestamp: '2026-10-31T10:00:00.000Z',
      message: { role: 'user', content: text },
    },
    {
      type: 'assistant',
      sessionId: id,
      cwd: '/tmp/lane',
      uuid: 'a1',
      parentUuid: 'u1',
      timestamp: '2026-10-31T10:00:01.000Z',
      message: { id: 'm1', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'ok' }] },
    },
  ];
  for (let index = 0; index < extraRows; index += 1) {
    rows.push({
      type: 'user',
      sessionId: id,
      cwd: '/tmp/lane',
      uuid: `extra-${index}`,
      parentUuid: 'a1',
      timestamp: '2026-10-31T10:00:02.000Z',
      message: { role: 'user', content: `extra ${index} ${text}` },
    });
  }
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return file;
}

function largeTranscript(id: string, bytes: number): string {
  const file = path.join(projectsDir, `${id}.jsonl`);
  const chunk = 'x'.repeat(2000);
  const lines: string[] = [];
  let size = 0;
  let index = 0;
  while (size < bytes) {
    const line = JSON.stringify({
      type: 'user',
      sessionId: id,
      cwd: '/tmp/lane',
      uuid: `u-${index}`,
      timestamp: '2026-10-31T10:00:00.000Z',
      message: { role: 'user', content: `${index} ${chunk}` },
    });
    lines.push(line);
    size += line.length + 1;
    index += 1;
  }
  fs.writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

function costRef(file: string) {
  const found = claudeCodeSource.discover().files.find((entry) => entry.path === file);
  assert.ok(found, 'transcript discovered');
  return found;
}

test('the index queue is bounded and cancellation rebuilds the worker', async () => {
  const file = writeTranscript('queue-limit', 'hello', 2000);
  const active = indexInPool({ file, sessionId: 'queue-limit', collectText: true });
  const queuedA = indexInPool({ file, sessionId: 'queue-limit', collectText: true });
  const queuedB = indexInPool({ file, sessionId: 'queue-limit', collectText: true });
  const rejected = indexInPool({ file, sessionId: 'queue-limit', collectText: true });
  const settled = Promise.allSettled([active, queuedA, queuedB, rejected]);
  cancelIndexSession('queue-limit');
  cancelBackgroundJobs((info) => info.kind === 'index');
  const outcomes = await settled;
  assert.equal(outcomes[3]!.status, 'rejected');
  assert.ok(
    outcomes[3]!.status === 'rejected' && isQueueFullError(outcomes[3]!.reason),
    'fourth job is rejected by the queue bound',
  );
  assert.equal(poolLaneStats().index.maxQueue, 2);
  for (const outcome of outcomes.slice(0, 3)) {
    assert.equal(outcome.status, 'rejected');
    assert.ok(isCanceledError(outcome.reason));
  }

  // The replacement worker still serves the next job.
  const next = await indexInPool({ file, sessionId: 'after-cancel', collectText: true });
  assert.ok(next && !('ignored' in next));
  assert.equal(poolLaneStats().index.queued, 0);
});

test('an active index job cancellation rejects with a cancel error and rebuilds', async () => {
  const big = largeTranscript('active-cancel', 24 * 1024 * 1024);
  const running = indexInPool({ file: big, sessionId: 'active-cancel', collectText: true });
  const canceled = running.then(
    () => null,
    (error: unknown) => error,
  );
  assert.equal(cancelIndexSession('active-cancel'), 1);
  const error = await canceled;
  assert.ok(isCanceledError(error), `expected cancel error, got ${String(error)}`);
  const next = await indexInPool({
    file: writeTranscript('after-active-cancel', 'ok'),
    sessionId: 'after-active-cancel',
    collectText: true,
  });
  assert.ok(next && !('ignored' in next));
});

test('same-session index jobs share one worker slot; different sessions can use another', async () => {
  await trimIdleScanPool();
  const file = writeTranscript('affinity-a', 'affinity');
  const other = writeTranscript('affinity-b', 'affinity');
  await Promise.all([
    indexInPool({ file, sessionId: 'affinity-a', collectText: false }),
    indexInPool({ file, sessionId: 'affinity-a', collectText: false }),
  ]);
  assert.equal(poolLaneStats().index.workers, 1);
  await Promise.all([
    indexInPool({ file, sessionId: 'affinity-a', collectText: false }),
    indexInPool({ file: other, sessionId: 'affinity-b', collectText: false }),
  ]);
  // The second session may hash to the same slot (1/2 chance); either way the
  // lane never exceeds its configured worker quota.
  assert.ok(poolLaneStats().index.workers <= 2);
});

test('a saturated index lane does not block the cost lane or the interactive pool', async () => {
  await trimIdleScanPool();
  const big = largeTranscript('busy-index', 20 * 1024 * 1024);
  const busy = indexInPool({ file: big, sessionId: 'busy-index', collectText: true });
  const busySettled = busy.then(
    () => 'done',
    (error: unknown) => (isCanceledError(error) ? 'canceled' : 'error'),
  );
  const queued = [
    indexInPool({ file: big, sessionId: 'busy-index', collectText: true }).then(
      () => 'done',
      () => 'rejected',
    ),
    indexInPool({ file: big, sessionId: 'busy-index', collectText: true }).then(
      () => 'done',
      () => 'rejected',
    ),
  ];
  assert.equal(poolLaneStats().index.queued, 2);

  const costFile = writeTranscript('cost-small', 'hello cost');
  const cost = await scanInPool('claude-code', costRef(costFile));
  assert.equal(cost?.events.length, 2);

  const detailFile = writeTranscript('interactive-small', 'hello interactive');
  const pool = new InteractivePool({ workerCount: 1, idleMs: 1000 });
  try {
    const detail = await pool.detail({
      sessionId: 'interactive-small',
      file: detailFile,
      backend: 'claude-code',
      snapshot: {
        state: {},
        external: null,
        run: { isWorking: false, isRunning: false, runStartedAt: null, sessionActivity: null, taskSnapshot: null },
        promptBinding: null,
        liveActivity: null,
        taskInventory: null,
        projectionListed: true,
        originSummary: null,
        live: false,
        ownerStartedAt: null,
        recordedBackend: null,
        backgroundOwned: false,
      },
      query: { limit: '2' },
    });
    assert.ok(detail && 'items' in detail);
  } finally {
    await pool.close();
  }

  cancelIndexSession('busy-index');
  const results = await Promise.all([busySettled, ...queued]);
  assert.ok(results[0] === 'canceled' || results[0] === 'done');
});

test('cost queue is bounded without falling back to the main thread', async () => {
  const costFile = writeTranscript('cost-queue', 'hello cost', 100);
  const ref = costRef(costFile);
  // Fill the single cost worker and its queue synchronously.
  const first = scanInPool('claude-code', ref);
  const second = scanInPool('claude-code', ref);
  const third = scanInPool('claude-code', ref);
  const fourth = scanInPool('claude-code', ref);
  const results = await Promise.allSettled([first, second, third, fourth]);
  const full = results[3]!;
  assert.equal(full.status, 'rejected');
  assert.ok(isQueueFullError(full.reason), `expected queue full, got ${String(full.reason)}`);
  cancelBackgroundJobs((info) => info.kind === 'cost');
  await Promise.allSettled(
    results.slice(0, 3).map((result) => (result.status === 'rejected' ? result.reason : result)),
  );
});
