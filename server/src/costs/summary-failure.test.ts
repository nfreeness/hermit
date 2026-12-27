import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * Failure semantics: the cost lane never falls back to the main thread. With
 * an older snapshot the request answers it with summaryError; without one it
 * rejects as costs_summary_unavailable.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-cost-summary-failure-'));
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_CONFIG_FILE = path.join(root, 'config.json');
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
process.env.HERMIT_LOG_FILE = path.join(root, 'server.jsonl');

const { reloadConfigFromDisk } = await import('../config.js');
const { CostSummaryUnavailableError, __resetCostSummaryCacheForTests, getCostSummary, shutdownCosts } = await import(
  './index.js'
);
const { shutdownScanPool } = await import('./worker-pool.js');
const { savePricingOverrides } = await import('./pricing.js');

fs.mkdirSync(process.env.HERMIT_STATE_DIR, { recursive: true });
fs.writeFileSync(process.env.HERMIT_CONFIG_FILE, JSON.stringify({ projects: [] }));
reloadConfigFromDisk();

test.after(async () => {
  await shutdownCosts();
  fs.rmSync(root, { recursive: true, force: true });
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitSummary(query: Parameters<typeof getCostSummary>[0], timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const summary = await getCostSummary(query);
    // The first query can settle before discovery has indexed the fixture;
    // wait until the summary actually covers complete files.
    if (!summary.coverage.summaryPending && !summary.coverage.summaryError && summary.coverage.filesComplete) {
      return summary;
    }
    if (Date.now() >= deadline) assert.fail(`summary stayed pending: ${JSON.stringify(summary.coverage)}`);
    await sleep(20);
  }
}

test('a failed query serves the old snapshot with summaryError or rejects unavailable', async () => {
  const cwd = path.join(root, 'project');
  fs.mkdirSync(cwd, { recursive: true });
  const dir = path.join(process.env.CLAUDE_CONFIG_DIR!, 'projects', '-tmp-failure');
  fs.mkdirSync(dir, { recursive: true });
  const timestamp = new Date().toISOString();
  const rows = [
    { type: 'user', uuid: 'f-u', timestamp, cwd, message: { content: 'hi' } },
    {
      type: 'assistant',
      uuid: 'f-a',
      timestamp,
      cwd,
      message: {
        id: 'msg_failure',
        model: 'claude-haiku-4-5',
        usage: { input_tokens: 1_000_000, output_tokens: 0 },
        content: [{ type: 'text', text: 'ok' }],
      },
    },
  ];
  const file = path.join(dir, 'failure.jsonl');
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  const at = new Date(timestamp);
  fs.utimesSync(file, at, at);

  const good = await waitSummary({ kind: 'all' });
  assert.ok(good.totalCostUsd > 0);

  await shutdownScanPool();

  // Change the pricing fingerprint so the old snapshot is no longer current.
  savePricingOverrides([
    {
      model: 'claude-haiku-4-5',
      inputPerMillion: 1,
      outputPerMillion: 0,
      cacheReadPerMillion: 0,
      cacheWritePerMillion: 0,
    },
  ]);
  const pending = await getCostSummary({ kind: 'all' });
  assert.equal(pending.coverage.summaryPending, true);
  assert.equal(pending.totalCostUsd, good.totalCostUsd);
  const failedDeadline = Date.now() + 5_000;
  let failed = await getCostSummary({ kind: 'all' });
  while (!failed.coverage.summaryError && Date.now() < failedDeadline) {
    await sleep(20);
    failed = await getCostSummary({ kind: 'all' });
  }
  assert.equal(failed.coverage.summaryError, true);
  assert.equal(failed.coverage.summaryPending, false);
  assert.equal(failed.totalCostUsd, good.totalCostUsd);

  __resetCostSummaryCacheForTests();
  const cold = await getCostSummary({ kind: 'week' });
  assert.equal(cold.coverage.summaryPending, true);
  const coldDeadline = Date.now() + 5_000;
  let rejected: unknown = null;
  while (Date.now() < coldDeadline) {
    try {
      await getCostSummary({ kind: 'week' });
    } catch (error) {
      rejected = error;
      break;
    }
    await sleep(20);
  }
  assert.ok(
    rejected instanceof CostSummaryUnavailableError && rejected.code === 'costs_summary_unavailable',
    `expected unavailable error, got ${String(rejected)}`,
  );
});
