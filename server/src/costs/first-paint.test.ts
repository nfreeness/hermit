import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * A fresh state directory and transcript. `config.ts` reads the environment at
 * import time, so the sandbox is installed before the cost module loads.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-cost-first-paint-'));
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.CLAUDE_CONFIG_DIR = path.join(process.env.HOME, '.claude');

const projectDir = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', '-tmp-first-paint');
fs.mkdirSync(projectDir, { recursive: true });
const now = new Date();
const rows = Array.from({ length: 200 }, (_, index) => ({
  type: 'assistant',
  uuid: `first-paint-a-${index}`,
  timestamp: now.toISOString(),
  cwd: '/tmp/first-paint',
  message: {
    id: `msg_first_paint_${index}`,
    model: 'claude-haiku-4-5',
    usage: { input_tokens: 1_000, output_tokens: 0 },
    content: [{ type: 'text', text: 'ok' }],
  },
}));
const transcript = path.join(projectDir, 'first-paint.jsonl');
fs.writeFileSync(transcript, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
fs.utimesSync(transcript, now, now);

const { getCostSummary, getCostStatus, shutdownCosts } = await import('./index.js');

test.after(async () => {
  await shutdownCosts();
  fs.rmSync(root, { recursive: true, force: true });
});

async function waitSummary() {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const summary = await getCostSummary({ kind: 'today' });
    if (!summary.coverage.summaryPending && !summary.coverage.summaryError) return summary;
    if (Date.now() >= deadline) return summary;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test('the first request reads the snapshot before the indexer goes idle', async () => {
  const summary = await getCostSummary({ kind: 'today' });
  // The old first request waited up to five seconds for global idle. The
  // answer now carries the coverage the page needs to keep polling.
  assert.equal(summary.coverage.indexing, true);
  assert.equal(summary.coverage.filesComplete, false);
  assert.equal(summary.coverage.summaryPending, true);

  const deadline = Date.now() + 30_000;
  let status = await getCostStatus();
  while (status.state !== 'idle' && status.state !== 'error' && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    status = await getCostStatus();
  }
  assert.equal(status.state, 'idle');

  const complete = await waitSummary();
  assert.equal(complete.coverage.summaryPending, false);
  assert.equal(complete.coverage.indexing, false);
  assert.equal(complete.coverage.filesComplete, true);
  assert.equal(complete.totalMessages, 200);
  assert.ok(complete.totalCostUsd > 0, `cost ${complete.totalCostUsd}`);
});
