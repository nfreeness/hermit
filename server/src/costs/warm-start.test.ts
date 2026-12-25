import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * Warm start: the ledger must catch up without a `/costs` request. A fresh
 * state directory and one transcript keep the assertions about the ledger's
 * content, not about timing on the developer's own corpus.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-cost-warm-start-'));
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.CLAUDE_CONFIG_DIR = path.join(process.env.HOME, '.claude');

const projectDir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', '-tmp-warm-start');
fs.mkdirSync(projectDir, { recursive: true });
const now = new Date();
const rows = Array.from({ length: 3 }, (_, index) => ({
  type: 'assistant',
  uuid: `warm-start-a-${index}`,
  timestamp: now.toISOString(),
  cwd: '/tmp/warm-start',
  message: {
    id: `msg_warm_start_${index}`,
    model: 'claude-haiku-4-5',
    usage: { input_tokens: 1_000, output_tokens: 100 },
    content: [{ type: 'text', text: 'ok' }],
  },
}));
fs.writeFileSync(path.join(projectDir, 'warm-start.jsonl'), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);

const { costsStarted, notifyCostsChanged, scheduleCostsWarmStart, getCostSummary, getCostStatus, shutdownCosts } =
  await import('./index.js');

test.after(async () => {
  await shutdownCosts();
  fs.rmSync(root, { recursive: true, force: true });
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitStarted(): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!costsStarted() && Date.now() < deadline) await sleep(20);
  assert.equal(costsStarted(), true, 'indexer did not start');
}

async function waitIdle(): Promise<void> {
  const deadline = Date.now() + 30_000;
  let status = await getCostStatus();
  while (status.state !== 'idle' && status.state !== 'error' && Date.now() < deadline) {
    await sleep(20);
    status = await getCostStatus();
  }
  assert.equal(status.state, 'idle', status.lastError?.message ?? 'indexer did not finish');
}

async function waitSummary() {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const summary = await getCostSummary({ kind: 'today' });
    if (!summary.coverage.summaryPending && !summary.coverage.summaryError) return summary;
    if (Date.now() >= deadline) return summary;
    await sleep(20);
  }
}

test('a scheduled warm start brings the indexer up without a page request', async () => {
  assert.equal(costsStarted(), false);
  scheduleCostsWarmStart(0);
  await waitStarted();
  await waitIdle();

  const summary = await waitSummary();
  assert.equal(summary.totalMessages, 3);
  assert.ok(summary.totalCostUsd > 0, `cost ${summary.totalCostUsd}`);
});

test('a transcript notification starts the indexer when none is running', async () => {
  await shutdownCosts();
  assert.equal(costsStarted(), false);
  notifyCostsChanged();
  await waitStarted();
  await waitIdle();

  const summary = await waitSummary();
  assert.equal(summary.totalMessages, 3);
  assert.ok(summary.totalCostUsd > 0, `cost ${summary.totalCostUsd}`);
});

test('shutdown cancels a scheduled warm start', async () => {
  // The previous test leaves a worker running; scheduling would be a no-op.
  await shutdownCosts();
  assert.equal(costsStarted(), false);
  scheduleCostsWarmStart(10);
  await shutdownCosts();
  await sleep(100);
  assert.equal(costsStarted(), false, 'a cancelled warm start still spawned a worker');
});

test('scheduling twice keeps a single indexer', async () => {
  await shutdownCosts();
  scheduleCostsWarmStart(0);
  scheduleCostsWarmStart(0);
  await waitStarted();
  await waitIdle();

  const summary = await waitSummary();
  assert.equal(summary.totalMessages, 3);
  await shutdownCosts();
});

test('a notification during shutdown does not revive the indexer', async () => {
  scheduleCostsWarmStart(0);
  await waitStarted();
  await waitIdle();

  const closing = shutdownCosts();
  // `stopping` is set synchronously before the worker handshake begins.
  notifyCostsChanged();
  await closing;
  await sleep(400); // past the notification debounce
  assert.equal(costsStarted(), false, 'a notification during shutdown spawned a worker');
});
