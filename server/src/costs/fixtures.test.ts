/**
 * Phase 0 baseline: a frozen models.dev-shaped snapshot and a synthetic
 * transcript whose rows take all three pricing paths —
 *
 *   1. a provider-prefixed row      (`workbuddy-ai/vendor-flash-sg`)
 *   2. a bare row                   (`vendor-flash`)
 *   3. a cost-state repriced row    (Claude Code reports $35 at its fallback
 *                                    rate; the real tariff must ignore it)
 *
 * No network and no real pricing.json: the totals are fixed by the fixture.
 */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const root = mkdtempSync(path.join(tmpdir(), 'hermit-cost-fixture-'));
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_CONFIG_FILE = path.join(process.env.HERMIT_STATE_DIR, 'config.json');
process.env.CLAUDE_CONFIG_DIR = path.join(process.env.HOME, '.claude');

const { claudeCodeSource } = await import('./sources/claude-code/index.js');
const { buildCostSummary } = await import('./aggregate.js');
const { __setPricingSnapshotForTests } = await import('./tariffs/index.js');

test.after(() => {
  rmSync(root, { recursive: true, force: true });
});

const PROJECT_DIR = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', '-repo-fixture');
mkdirSync(PROJECT_DIR, { recursive: true });

const transcript = readFileSync(new URL('./testdata/opencode-go-session.jsonl', import.meta.url), 'utf8');
const sessionFile = path.join(PROJECT_DIR, 'fixture-session.jsonl');
writeFileSync(sessionFile, transcript);

const snapshot = JSON.parse(
  readFileSync(new URL('./testdata/pricing-snapshot.json', import.meta.url), 'utf8'),
) as Parameters<typeof __setPricingSnapshotForTests>[0];

const PERIOD = {
  kind: 'custom' as const,
  customStart: '2026-01-05',
  customEnd: '2026-01-05',
  timeZone: 'UTC',
};

async function summaryWithRoute(provider: string) {
  __setPricingSnapshotForTests({
    ...snapshot,
    routes: [{ pattern: 'deepseek-v4-pro*', provider }],
  });
  const scanned = await claudeCodeSource.parseFile({
    path: sessionFile,
    mtimeMs: 0,
    size: 0,
  });
  assert.ok(scanned, 'fixture transcript scans');
  return buildCostSummary([scanned], PERIOD);
}

test('OpenCode Go off-peak/peak rows total the provider price, not the flat table', async () => {
  const summary = await summaryWithRoute('opencode-go');

  // 1M off-peak input × 0.66 = 0.66
  // 1M peak input × 0.66 × 2 = 1.32
  // 10M peak cache reads × 0.022 × 2 = 0.44
  assert.ok(Math.abs(summary.totalCostUsd - 2.42) < 1e-9, `total ${summary.totalCostUsd}`);
  assert.notEqual(Math.round(summary.totalCostUsd * 100), 3500, 'cost-state fallback is not trusted');
  assert.equal(summary.totalMessages, 3);
  assert.equal(summary.models.length, 1);
  assert.equal(summary.models[0].model, 'deepseek-v4-pro');
  assert.equal(summary.models[0].provider, 'opencode-go');
  assert.equal(summary.models[0].source, 'cost-state');
});

test('routing the same bytes to OpenCode Zen uses its flat rate without a second multiplier', async () => {
  const summary = await summaryWithRoute('opencode');

  // 1M × 1.74 + 1M × 1.74 + 10M × 0.145 = 4.93. A peak rule applied
  // here would be 6.67; applying it to a peak-based snapshot would be 4×.
  assert.ok(Math.abs(summary.totalCostUsd - 4.93) < 1e-9, `total ${summary.totalCostUsd}`);
  assert.equal(summary.models[0].provider, 'opencode');
});
