import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * S1 cost summary contract: the request path serves a versioned in-memory
 * snapshot, a cold miss returns a source-preserving skeleton, and worker
 * queries follow the committed config and layout epoch.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-cost-summary-cache-'));
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_CONFIG_FILE = path.join(root, 'config.json');
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
process.env.HERMIT_LOG_FILE = path.join(root, 'server.jsonl');

const { reloadConfigFromDisk, updateConfig } = await import('../config.js');
const {
  __resetCostSummaryCacheForTests,
  __setCostSummaryCacheBudgetForTests,
  __storeSummaryForTests,
  costSummaryCacheStats,
  getCostSummary,
  notifyCostsChanged,
  shutdownCosts,
} = await import('./index.js');
const { costQueryStats } = await import('./query-stats.js');
const { getPricingFingerprint, pricingFilePath, savePricingOverrides } = await import('./pricing.js');
const { invalidateLayout } = await import('../read-model/model.js');
import type { CostSummary } from '@hermit/protocol';

fs.mkdirSync(process.env.HERMIT_STATE_DIR, { recursive: true });
fs.writeFileSync(process.env.HERMIT_CONFIG_FILE, JSON.stringify({ projects: [] }));
reloadConfigFromDisk();

test.after(async () => {
  await shutdownCosts();
  fs.rmSync(root, { recursive: true, force: true });
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitSummary(
  query: Parameters<typeof getCostSummary>[0],
  ready: (summary: Awaited<ReturnType<typeof getCostSummary>>) => boolean = () => true,
  timeoutMs = 20_000,
) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let summary: Awaited<ReturnType<typeof getCostSummary>> | null = null;
    try {
      summary = await getCostSummary(query);
    } catch (error) {
      if (Date.now() >= deadline) throw error;
    }
    if (
      summary &&
      !summary.coverage.summaryPending &&
      !summary.coverage.summaryError &&
      !summary.coverage.indexing &&
      ready(summary)
    ) {
      return summary;
    }
    if (Date.now() >= deadline) {
      assert.fail(
        `summary stayed pending: ${JSON.stringify(summary?.coverage)} sessions=${summary?.totalSessions} cost=${summary?.totalCostUsd} projects=${JSON.stringify(summary?.projects?.map((p) => p.projectPath))}`,
      );
    }
    await sleep(20);
  }
}

function writeTranscript(name: string, cwd: string, inputTokens = 1_000_000): string {
  fs.mkdirSync(cwd, { recursive: true });
  const dir = path.join(process.env.CLAUDE_CONFIG_DIR!, 'projects', `-tmp-${name}`);
  fs.mkdirSync(dir, { recursive: true });
  const timestamp = new Date().toISOString();
  const rows = [
    { type: 'user', uuid: `${name}-u`, timestamp, cwd, message: { content: 'hi' } },
    {
      type: 'assistant',
      uuid: `${name}-a`,
      timestamp,
      cwd,
      message: {
        id: `msg_${name}`,
        model: 'claude-haiku-4-5',
        usage: { input_tokens: inputTokens, output_tokens: 0 },
        content: [{ type: 'text', text: 'ok' }],
      },
    },
  ];
  const file = path.join(dir, `${name}.jsonl`);
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  const at = new Date(timestamp);
  fs.utimesSync(file, at, at);
  notifyCostsChanged();
  return file;
}

function tempDir(name: string): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  return fs.realpathSync(dir);
}

async function addProject(projectPath: string, name = path.basename(projectPath)): Promise<void> {
  await updateConfig((config) => {
    if (!config.projects.some((project) => project.path === projectPath)) {
      config.projects.push({ path: projectPath, name, addedAt: '2026-01-01T00:00:00.000Z' });
    }
  });
}

test('a cold skeleton keeps the remembered source filter', async () => {
  const skeleton = await getCostSummary({ kind: 'today', source: 'codex' });
  assert.equal(skeleton.coverage.summaryPending, true);
  assert.equal(skeleton.coverage.indexing, true);
  assert.equal(skeleton.totalSessions, 0);
  assert.ok(skeleton.availableSources.includes('codex'), `sources: ${JSON.stringify(skeleton.availableSources)}`);
  // The old web hides the filter with one source and clears a remembered
  // source not in the list; both registered sources must be known before the
  // first worker query fills in the ledger.
  assert.ok(skeleton.availableSources.length > 1);
  const settled = await waitSummary({ kind: 'today', source: 'codex' });
  assert.equal(settled.coverage.summaryPending, false);
});

test('a cache hit runs no query, while a config revision invalidates it', async () => {
  const project = tempDir('cache-project');
  writeTranscript('cache-alpha', project);
  await addProject(project, 'Cache Project');

  const first = await waitSummary({ kind: 'all' }, (summary) => summary.totalCostUsd > 0);
  assert.ok(first.totalCostUsd > 0);
  const queriesAfterFirst = costQueryStats().queries;
  const hitsBefore = costSummaryCacheStats().hits;
  const cached = await getCostSummary({ kind: 'all' });
  assert.equal(cached.coverage.summaryPending, false);
  assert.equal(cached.totalCostUsd, first.totalCostUsd);
  assert.equal(costQueryStats().queries, queriesAfterFirst);
  assert.ok(costSummaryCacheStats().hits > hitsBefore);

  const staleBefore = costSummaryCacheStats().staleHits;
  const beta = tempDir('cache-beta');
  await addProject(beta, 'Beta');
  const old = await getCostSummary({ kind: 'all' });
  assert.equal(old.coverage.summaryPending, true);
  assert.equal(old.totalCostUsd, first.totalCostUsd);
  assert.ok(costSummaryCacheStats().staleHits > staleBefore);

  const fresh = await waitSummary({ kind: 'all' }, (summary) => summary.totalCostUsd > 0);
  assert.equal(fresh.coverage.summaryPending, false);
  assert.ok(fresh.totalCostUsd > 0);

  const freshQueriesBefore = costQueryStats().queries;
  const concurrentA = getCostSummary({ kind: 'month' });
  const concurrentB = getCostSummary({ kind: 'month' });
  assert.equal(concurrentA, concurrentB);
  const month = await waitSummary({ kind: 'month' });
  assert.equal(month.coverage.summaryPending, false);
  assert.equal(costQueryStats().queries, freshQueriesBefore + 1);
});

test('summary cache honors entry and byte budgets', () => {
  __resetCostSummaryCacheForTests();
  __setCostSummaryCacheBudgetForTests({ maxEntries: 2, maxBytes: 1024 * 1024 });
  const fake = { payload: 'x' } as unknown as CostSummary;
  __storeSummaryForTests({ kind: 'all', limit: 1 }, fake);
  __storeSummaryForTests({ kind: 'all', limit: 2 }, fake);
  __storeSummaryForTests({ kind: 'all', limit: 3 }, fake);
  let stats = costSummaryCacheStats();
  assert.equal(stats.entries, 2);
  assert.ok(stats.evictions >= 1);

  __setCostSummaryCacheBudgetForTests({ maxEntries: 128, maxBytes: 10 });
  stats = costSummaryCacheStats();
  assert.equal(stats.entries, 0);
  assert.equal(stats.bytes, 0);
  __resetCostSummaryCacheForTests();
});

test('merge, hidden and linked-worktree changes reach the next summary', async () => {
  const alpha = tempDir('group-alpha');
  const beta = tempDir('group-beta');
  writeTranscript('group-alpha-file', alpha, 1_000_000);
  writeTranscript('group-beta-file', beta, 2_000_000);
  await updateConfig((config) => {
    config.projects = [
      { path: alpha, name: 'Alpha', addedAt: '2026-01-01T00:00:00.000Z' },
      { path: beta, name: 'Beta', addedAt: '2026-01-01T00:00:00.000Z' },
    ];
    config.projectMerges = [];
    config.hiddenProjects = [];
  });

  const unmerged = await waitSummary(
    { kind: 'all' },
    (summary) =>
      summary.projects.some((project) => project.projectPath === alpha) &&
      summary.projects.some((project) => project.projectPath === beta),
  );
  assert.ok(unmerged.projects.some((project) => project.projectPath === alpha));
  assert.ok(unmerged.projects.some((project) => project.projectPath === beta));

  await updateConfig((config) => {
    config.projectMerges = [{ from: beta, to: alpha }];
  });
  const merged = await waitSummary(
    { kind: 'all' },
    (summary) =>
      !summary.projects.some((project) => project.projectPath === beta) &&
      (summary.projects.find((project) => project.projectPath === alpha)?.sessionCount ?? 0) >= 2,
  );
  const mergedRow = merged.projects.find((project) => project.projectPath === alpha);
  assert.ok(mergedRow);
  assert.equal(mergedRow.canMerge, false);
  assert.equal(mergedRow.sessionCount, 2);
  assert.equal(
    merged.projects.some((project) => project.projectPath === beta),
    false,
  );

  await updateConfig((config) => {
    config.projectMerges = [];
    config.hiddenProjects = [beta];
  });
  const hidden = await waitSummary(
    { kind: 'all' },
    (summary) =>
      summary.projects.some((project) => project.projectPath === beta && !project.canMerge) &&
      summary.projects.find((project) => project.projectPath === alpha)?.canMerge === true,
  );
  const hiddenRow = hidden.projects.find((project) => project.projectPath === beta);
  assert.ok(hiddenRow);
  assert.equal(hiddenRow.canMerge, false);
  assert.equal(hidden.projects.find((project) => project.projectPath === alpha)?.canMerge, true);

  const repo = tempDir('worktree-repo');
  fs.mkdirSync(path.join(repo, '.git', 'worktrees', 'feature'), { recursive: true });
  const worktree = path.join(repo, '.claude', 'worktrees', 'feature');
  fs.mkdirSync(worktree, { recursive: true });
  writeTranscript('worktree-file', worktree, 1_000_000);
  await updateConfig((config) => {
    config.projects = [{ path: repo, name: 'Repo', addedAt: '2026-01-01T00:00:00.000Z' }];
    config.projectMerges = [];
    config.hiddenProjects = [];
  });
  const beforeWorktree = await waitSummary({ kind: 'all' }, (summary) =>
    summary.projects.some((project) => project.projectPath === fs.realpathSync(worktree)),
  );
  assert.ok(beforeWorktree.projects.some((project) => project.projectPath === fs.realpathSync(worktree)));

  fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${path.join(repo, '.git', 'worktrees', 'feature')}\n`);
  invalidateLayout('worktree');
  const afterWorktree = await waitSummary(
    { kind: 'all' },
    (summary) =>
      summary.projects.some((project) => project.projectPath === repo) &&
      !summary.projects.some((project) => project.projectPath === fs.realpathSync(worktree)),
  );
  const repoRow = afterWorktree.projects.find((project) => project.projectPath === repo);
  assert.ok(repoRow);
  assert.equal(repoRow.canMerge, true);
  assert.equal(
    afterWorktree.projects.some((project) => project.projectPath === fs.realpathSync(worktree)),
    false,
  );
});

test('an external pricing.json edit invalidates the next summary and clears pricingStale', async () => {
  const project = tempDir('pricing-project');
  writeTranscript('pricing-file', project, 1_000_000);
  await updateConfig((config) => {
    config.projects = [{ path: project, name: 'Pricing', addedAt: '2026-01-01T00:00:00.000Z' }];
    config.projectMerges = [];
    config.hiddenProjects = [];
  });
  const before = await waitSummary(
    { kind: 'all' },
    (summary) => summary.totalCostUsd > 0 && summary.coverage.pricingStale === false,
  );
  assert.ok(before.totalCostUsd > 0);
  assert.equal(before.coverage.pricingStale, false);
  const beforeFingerprint = getPricingFingerprint();

  fs.writeFileSync(
    pricingFilePath(),
    JSON.stringify({
      version: 2,
      fetchedAt: null,
      providers: {},
      extras: {},
      meta: {},
      overrides: [
        {
          model: 'claude-haiku-4-5',
          inputPerMillion: 0,
          outputPerMillion: 0,
          cacheReadPerMillion: 0,
          cacheWritePerMillion: 0,
        },
      ],
      routes: [],
    }),
  );

  const watchDeadline = Date.now() + 5_000;
  while (getPricingFingerprint() === beforeFingerprint && Date.now() < watchDeadline) await sleep(20);
  assert.notEqual(getPricingFingerprint(), beforeFingerprint, 'pricing watcher did not reload pricing.json');

  const deadline = Date.now() + 20_000;
  for (;;) {
    const summary = await getCostSummary({ kind: 'all' });
    if (!summary.coverage.summaryPending && !summary.coverage.summaryError) {
      if (summary.coverage.pricingStale === false && Math.abs(summary.totalCostUsd) < 1e-9) break;
    }
    if (Date.now() >= deadline) {
      assert.fail(
        `pricing did not settle: ${JSON.stringify({ coverage: summary.coverage, total: summary.totalCostUsd })}`,
      );
    }
    await sleep(30);
  }
  savePricingOverrides([]);
});
