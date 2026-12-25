import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * Lane scheduling contract: interactive > foreground > background ordering,
 * reserved capacity for background budgets, and statistics that explain why a
 * background job waited.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-worker-scheduling-'));
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_CONFIG_FILE = path.join(root, 'config.json');
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
process.env.HERMIT_LOG_FILE = path.join(root, 'server.jsonl');
process.env.HERMIT_INDEX_WORKERS = '2';
process.env.HERMIT_INDEX_QUEUE_LIMIT = '16';
process.env.HERMIT_COST_LANE_WORKERS = '2';
process.env.HERMIT_COST_QUEUE_LIMIT = '16';
const projectsDir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', '-tmp-scheduling');
fs.mkdirSync(projectsDir, { recursive: true });

const { boundedTailInPool, indexInPool, poolLaneStats, shutdownScanPool } = await import('./worker-pool.js');

test.after(async () => {
  await shutdownScanPool();
  fs.rmSync(root, { recursive: true, force: true });
});

function writeTranscript(id: string, extraRows = 0): string {
  const file = path.join(projectsDir, `${id}.jsonl`);
  const rows: Record<string, unknown>[] = [
    {
      type: 'user',
      sessionId: id,
      cwd: '/tmp/scheduling',
      uuid: 'u1',
      timestamp: '2026-10-31T10:00:00.000Z',
      message: { role: 'user', content: 'hello scheduling' },
    },
    {
      type: 'assistant',
      sessionId: id,
      cwd: '/tmp/scheduling',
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
      cwd: '/tmp/scheduling',
      uuid: `extra-${index}`,
      parentUuid: 'a1',
      timestamp: '2026-10-31T10:00:02.000Z',
      message: { role: 'user', content: `extra ${index}` },
    });
  }
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return file;
}

function ok(result: unknown): void {
  assert.ok(result, 'worker returned a result');
}

test('interactive > foreground > background ordering is reflected in queued tier counts', async () => {
  const files = Array.from({ length: 5 }, (_, index) => writeTranscript(`tier-order-${index}`));
  const before = poolLaneStats().tail;
  // Two interactive jobs occupy both tail workers synchronously; everything
  // submitted in the same tick queues behind them.
  const activeA = boundedTailInPool({
    file: files[0]!,
    sessionId: 'tier-order-0',
    priority: true,
    tier: 'interactive',
  });
  const activeB = boundedTailInPool({
    file: files[1]!,
    sessionId: 'tier-order-1',
    priority: true,
    tier: 'interactive',
  });
  const background = boundedTailInPool({
    file: files[2]!,
    sessionId: 'tier-order-2',
    priority: false,
    tier: 'background',
  });
  const foreground = boundedTailInPool({
    file: files[3]!,
    sessionId: 'tier-order-3',
    priority: false,
    tier: 'foreground',
  });
  const boosted = boundedTailInPool({
    file: files[4]!,
    sessionId: 'tier-order-4',
    priority: true,
    tier: 'interactive',
  });
  const waiting = poolLaneStats().tail;
  assert.equal(waiting.activeByTier.interactive, 2);
  assert.equal(waiting.queuedByTier.interactive, 1);
  assert.equal(waiting.queuedByTier.foreground, 1);
  assert.equal(waiting.queuedByTier.background, 1);
  assert.equal(waiting.queued, 3);
  assert.ok(waiting.preemptedBackground > before.preemptedBackground, 'non-background jobs preempt queued background');

  const outcomes = await Promise.all([activeA, activeB, background, foreground, boosted]);
  for (const outcome of outcomes) ok(outcome);
  assert.equal(poolLaneStats().tail.queued, 0);
});

test('background tail jobs respect the one-at-a-time budget while interactive opens use the reserved slot', async () => {
  const files = [
    writeTranscript('budget-tail-0', 20000),
    writeTranscript('budget-tail-1'),
    writeTranscript('budget-tail-2', 1000),
  ];
  const before = poolLaneStats().tail;
  const bgA = boundedTailInPool({
    file: files[0]!,
    sessionId: 'budget-tail-0',
    priority: false,
    tier: 'background',
  });
  const bgB = boundedTailInPool({
    file: files[1]!,
    sessionId: 'budget-tail-1',
    priority: false,
    tier: 'background',
  });
  const queued = poolLaneStats().tail;
  assert.equal(queued.backgroundLimit, 1);
  assert.equal(queued.activeByTier.background, 1);
  assert.equal(queued.queuedByTier.background, 1);

  const interactive = boundedTailInPool({
    file: files[2]!,
    sessionId: 'budget-tail-2',
    priority: true,
    tier: 'interactive',
  });
  const started = poolLaneStats().tail;
  assert.equal(started.activeByTier.interactive, 1, 'interactive open dispatches into the reserved worker');
  assert.equal(started.activeByTier.background, 1, 'background stays within its budget');
  assert.equal(started.queuedByTier.background, 1);
  assert.ok(started.backgroundLimit < started.configuredWorkers, 'one tail worker is reserved for interactive reads');

  const outcomes = await Promise.all([bgA, bgB, interactive]);
  for (const outcome of outcomes) ok(outcome);
  const after = poolLaneStats().tail;
  assert.ok(after.backgroundDeferred > before.backgroundDeferred, 'budget deferral is counted');
  assert.ok(after.backgroundWaitMs > before.backgroundWaitMs, 'background queue wait is measured');
  assert.equal(after.queued, 0);
});

function sessionSlot(sessionId: string, size: number): number {
  let hash = 2166136261;
  for (let index = 0; index < sessionId.length; index += 1) {
    hash ^= sessionId.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % size;
}

function sessionForSlot(prefix: string, slot: number, size: number): string {
  for (let index = 0; ; index += 1) {
    const id = `${prefix}-${index}`;
    if (sessionSlot(id, size) === slot) return id;
  }
}

test('background index jobs share one budgeted slot; an interactive job bypasses it on the reserved slot', async () => {
  const lane = poolLaneStats().index;
  const backgroundId = sessionForSlot('budget-index-bg', 0, lane.configuredWorkers);
  const interactiveId = sessionForSlot('budget-index-int', 1, lane.configuredWorkers);
  const bgFileA = writeTranscript(backgroundId);
  const bgFileB = writeTranscript(`${backgroundId}-second`);
  const interactiveFile = writeTranscript(interactiveId);
  const before = poolLaneStats().index;
  const bgA = indexInPool({ file: bgFileA, sessionId: backgroundId, collectText: true });
  const bgB = indexInPool({ file: bgFileB, sessionId: `${backgroundId}-second`, collectText: true });
  const queued = poolLaneStats().index;
  assert.equal(queued.backgroundLimit, Math.max(1, queued.configuredWorkers - 1));
  assert.equal(queued.activeByTier.background, 1);
  assert.ok(queued.queuedByTier.background >= 1, 'background job waits once the background budget is used');

  const interactive = indexInPool({
    file: interactiveFile,
    sessionId: interactiveId,
    collectText: false,
    tier: 'interactive',
  });
  const started = poolLaneStats().index;
  assert.equal(started.activeByTier.interactive, 1, 'interactive index work bypasses the background budget');
  assert.equal(started.activeByTier.background, 1);

  const outcomes = await Promise.all([bgA, bgB, interactive]);
  for (const outcome of outcomes) ok(outcome);
  const after = poolLaneStats().index;
  assert.ok(after.preemptedBackground > before.preemptedBackground);
  assert.equal(after.queued, 0);
});
