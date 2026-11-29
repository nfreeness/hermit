import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * A failed start must not leave a worker behind: the next attempt would open a
 * second writer on the same ledger. A ledger path that is a directory makes
 * the worker fail before it can post `ready`, which exercises the cleanup.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-cost-start-'));
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.CLAUDE_CONFIG_DIR = path.join(process.env.HOME, '.claude');

const costsDir = path.join(process.env.HERMIT_STATE_DIR, 'costs');
const ledger = path.join(costsDir, 'ledger.sqlite');
fs.mkdirSync(ledger, { recursive: true });

const { costsStarted, ensureCostsStarted, getCostSummary, shutdownCosts } = await import('./index.js');

test.after(async () => {
  await shutdownCosts();
  fs.rmSync(root, { recursive: true, force: true });
});

test('a worker that cannot open the ledger is terminated before a retry', async () => {
  await assert.rejects(() => ensureCostsStarted());
  assert.equal(costsStarted(), false, 'the failed worker is still registered');

  fs.rmSync(ledger, { recursive: true, force: true });
  await ensureCostsStarted();
  assert.equal(costsStarted(), true);

  const summary = await getCostSummary({ kind: 'all', force: true });
  assert.equal(summary.totalSessions, 0);
  assert.equal(summary.coverage.filesComplete, true);

  await shutdownCosts();
  assert.equal(costsStarted(), false);
});
