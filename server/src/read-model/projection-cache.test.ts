import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { SessionSummary } from '@hermit/protocol';
import type { ReadModelSession } from './model.js';

/**
 * W2.1 projection caches: source versions, lazy base ordering, layout/stat
 * versioning, incremental project statistics, live exists checks and the
 * authorization hot-path probes.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-projection-'));
const home = path.join(root, 'home');
const state = path.join(root, 'state');
const data = path.join(root, 'data');
const claude = path.join(root, 'claude');
const configFile = path.join(root, 'config.json');
process.env.HOME = home;
process.env.HERMIT_STATE_DIR = state;
process.env.HERMIT_DATA_DIR = data;
process.env.HERMIT_CONFIG_FILE = configFile;
process.env.CLAUDE_CONFIG_DIR = claude;
fs.mkdirSync(state, { recursive: true });
fs.mkdirSync(data, { recursive: true });
fs.mkdirSync(path.join(claude, 'projects', '-tmp-a'), { recursive: true });

const projA = path.join(root, 'proj-a');
const projB = path.join(root, 'proj-b');
const projC = path.join(root, 'proj-c');
fs.mkdirSync(projA, { recursive: true });
fs.mkdirSync(projB, { recursive: true });

const model = await import('./model.js');
const fsutil = await import('../claude/fsutil.js');
const worktreeRoot = await import('../claude/worktree-root.js');
const { projectIdFor } = await import('../claude/project-id.js');
const { setPinned, getStateVersion } = await import('../state/app-state.js');
const { reloadConfigFromDisk } = await import('../config.js');

test.after(() => {
  model.__setLayoutTtlForTests(null);
  model.__setProjectionCacheBudgetsForTests(null);
  fs.rmSync(root, { recursive: true, force: true });
});

async function setConfig(value: unknown): Promise<void> {
  fs.writeFileSync(configFile, JSON.stringify(value));
  reloadConfigFromDisk();
  await model.ensureLayoutReady();
}

function summary(id: string, projectPath: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    projectId: projectIdFor(projectPath),
    projectPath,
    title: id,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    messageCount: 2,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 10,
    ...overrides,
  };
}

function record(item: SessionSummary, overrides: Partial<ReadModelSession> = {}): ReadModelSession {
  return {
    id: item.id,
    backend: 'claude-code',
    parserVersion: 2,
    file: path.join(claude, 'projects', '-tmp-a', `${item.id}.jsonl`),
    key: '1:10',
    summary: item,
    substantive: true,
    ...overrides,
  } as ReadModelSession;
}

async function install(records: ReturnType<typeof record>[]): Promise<void> {
  model.replaceSnapshot({
    sessions: new Map(records.map((item) => [item.id, item])),
    discoveredPaths: new Set(),
    builtAt: null,
  });
  await model.ensureLayoutReady();
}

test('source versions advance on summary changes, base order is lazy and builds once', async () => {
  await setConfig({ projects: [], projectVisibility: 'all', hiddenProjects: [] });
  const s1 = summary('s1', projA, { updatedAt: '2026-01-02T00:00:00.000Z' });
  const s2 = summary('s2', projA, { updatedAt: '2026-01-03T00:00:00.000Z' });
  await install([record(s1), record(s2)]);
  model.__resetProjectionCountersForTests();
  const startStats = model.projectionCacheStats();

  // A single-id lookup does not build the ordered base list.
  assert.equal(model.listedSessionSummary('s1')?.id, 's1');
  assert.equal(model.projectionCacheStats().builds.baseOrder, 0);

  assert.deepEqual(
    model.listSessions().map((session) => session.id),
    ['s2', 's1'],
  );
  const built = model.projectionCacheStats();
  assert.equal(built.builds.baseOrder, 1);
  assert.ok(built.baseOrder.bytes > 0);
  assert.ok(built.baseOrder.budgetBytes > 0);
  assert.equal(built.versions.transcript, startStats.versions.transcript);

  // File/parser/units-only updates do not invalidate the ordered list.
  const before = model.projectionCacheStats();
  const current = model.getSnapshot().sessions.get('s1')!;
  model.getSnapshot().sessions.set('s1', {
    ...current,
    file: `${current.file}.moved`,
    key: '2:20',
    parserVersion: 9,
    units: [{ id: 'u1', itemId: 'u1', turnId: 't1', role: 'user', text: 'text', timestamp: current.summary.updatedAt }],
  });
  const afterFile = model.projectionCacheStats();
  assert.equal(afterFile.versions.transcript, before.versions.transcript);
  model.listSessions();
  assert.equal(model.projectionCacheStats().builds.baseOrder, 1);

  // A summary change advances transcript/projection versions and rebuilds lazily.
  const updated = summary('s1', projA, { title: 'renamed', updatedAt: '2026-01-04T00:00:00.000Z' });
  model.getSnapshot().sessions.set('s1', record(updated, { key: '2:20' }));
  const afterSummary = model.projectionCacheStats();
  assert.ok(afterSummary.versions.transcript > afterFile.versions.transcript);
  assert.ok(afterSummary.versions.projection > afterFile.versions.projection);
  assert.deepEqual(
    model.listSessions().map((session) => session.id),
    ['s1', 's2'],
  );
  assert.equal(model.projectionCacheStats().builds.baseOrder, 2);

  // Non-conversation records (command-only transcripts) do not touch the list.
  const commandOnly = record(summary('cmd', projA, { messageCount: 0 }));
  model.getSnapshot().sessions.set('cmd', commandOnly);
  assert.equal(model.projectionCacheStats().versions.transcript, afterSummary.versions.transcript);
  assert.equal(model.listedSessionSummary('cmd'), null);
});

test('project statistics update incrementally without rebuilding layout or stats cache', async () => {
  await setConfig({ projects: [], projectVisibility: 'all', hiddenProjects: [] });
  await install([
    record(summary('a1', projA, { updatedAt: '2026-01-02T00:00:00.000Z' })),
    record(summary('a2', projA, { updatedAt: '2026-01-03T00:00:00.000Z' })),
    record(summary('b1', projB, { updatedAt: '2026-01-01T00:00:00.000Z' })),
  ]);
  model.__resetProjectionCountersForTests();
  const first = model.listProjects();
  assert.deepEqual(
    first.map((project) => [project.path, project.sessionCount, project.lastActiveAt]),
    [
      [projA, 2, '2026-01-03T00:00:00.000Z'],
      [projB, 1, '2026-01-01T00:00:00.000Z'],
    ],
  );
  const baseline = model.projectionCacheStats();
  assert.ok(baseline.layout.entries >= 1);
  assert.ok(baseline.stats.entries >= 2);

  // A new message/session in projA changes count/latest/order via the
  // incremental index, without rebuilding the layout or statistic maps.
  model.getSnapshot().sessions.set('a3', record(summary('a3', projA, { updatedAt: '2026-01-05T00:00:00.000Z' })));
  const mid = model.projectionCacheStats();
  assert.equal(mid.builds.layout, baseline.builds.layout);
  assert.equal(mid.builds.stats, baseline.builds.stats);
  assert.ok(mid.stats.incrementalUpdates > baseline.stats.incrementalUpdates);
  const afterAdd = model.listProjects();
  assert.ok(model.projectionCacheStats().builds.stats === baseline.builds.stats);
  assert.ok(model.projectionCacheStats().builds.layout === baseline.builds.layout);
  assert.deepEqual(
    afterAdd.map((project) => project.path),
    [projA, projB],
  );
  const a = afterAdd.find((project) => project.path === projA);
  assert.equal(a?.sessionCount, 3);
  assert.equal(a?.lastActiveAt, '2026-01-05T00:00:00.000Z');

  // Updating the newest summary moves lastActiveAt back and re-sorts.
  model.getSnapshot().sessions.set('a3', record(summary('a3', projA, { updatedAt: '2026-01-00T00:00:00.000Z' })));
  const afterUpdate = model.listProjects();
  assert.equal(model.projectionCacheStats().builds.stats, baseline.builds.stats);
  assert.equal(model.projectionCacheStats().builds.layout, baseline.builds.layout);
  assert.equal(afterUpdate.find((project) => project.path === projA)?.lastActiveAt, '2026-01-03T00:00:00.000Z');
  assert.deepEqual(
    afterUpdate.map((project) => project.path),
    [projA, projB],
  );

  // Removing a session decrements the count incrementally.
  model.getSnapshot().sessions.delete('a3');
  const afterDelete = model.listProjects();
  assert.equal(afterDelete.find((project) => project.path === projA)?.sessionCount, 2);
  assert.equal(model.projectionCacheStats().builds.stats, baseline.builds.stats);

  // Pin/unread state changes never rebuild layout, statistics or base order.
  model.__resetProjectionCountersForTests();
  model.listSessions();
  const beforeState = model.projectionCacheStats();
  const versionBefore = getStateVersion();
  await setPinned('a1', true);
  assert.ok(getStateVersion() > versionBefore);
  model.listProjects();
  model.listSessions();
  const afterState = model.projectionCacheStats();
  assert.equal(afterState.builds.layout, beforeState.builds.layout);
  assert.equal(afterState.builds.stats, beforeState.builds.stats);
  assert.equal(afterState.builds.baseOrder, beforeState.builds.baseOrder);
});

test('moving a session between projects rebuilds the layout once and refreshes stats', async () => {
  await setConfig({ projects: [], projectVisibility: 'all', hiddenProjects: [] });
  await install([record(summary('m1', projA)), record(summary('m2', projB))]);
  model.listProjects();
  const before = model.projectionCacheStats();
  model.getSnapshot().sessions.set('m2', record(summary('m2', projA, { updatedAt: '2026-01-04T00:00:00.000Z' })));
  model.listProjects();
  await model.whenLayoutRebuilt();
  const moved = model.listProjects();
  assert.ok(model.projectionCacheStats().builds.layout > before.builds.layout);
  assert.deepEqual(
    moved.map((project) => [project.path, project.sessionCount]),
    [[projA, 2]],
  );
});

test('hidden rules and config changes invalidate the layout; exists is live', async () => {
  await setConfig({
    projects: [{ path: projC, name: 'C', addedAt: '2026-01-01T00:00:00.000Z' }],
    projectVisibility: 'manual',
    hiddenProjects: [],
  });
  await install([record(summary('h1', projA)), record(summary('h2', projB))]);
  const initial = model.listProjects();
  assert.equal(initial.find((project) => project.path === projC)?.exists, false);
  const beforeConfig = model.projectionCacheStats();

  // An empty directory created/deleted after the layout build is reflected on
  // each response; neither exists nor missingPaths is cached across requests.
  fs.mkdirSync(projC, { recursive: true });
  assert.equal(model.listProjects().find((project) => project.path === projC)?.exists, true);
  assert.equal((await model.listProjectsAsync()).find((project) => project.path === projC)?.exists, true);
  fs.rmSync(projC, { recursive: true });
  assert.equal(model.listProjects().find((project) => project.path === projC)?.exists, false);
  assert.equal((await model.listProjectsAsync()).find((project) => project.path === projC)?.exists, false);
  assert.equal(model.projectionCacheStats().builds.layout, beforeConfig.builds.layout);

  // Hiding all discovered projects changes layout membership and rebuilds.
  await setConfig({
    projects: [{ path: projC, name: 'C', addedAt: '2026-01-01T00:00:00.000Z' }],
    projectVisibility: 'all',
    hiddenProjects: [projB],
  });
  model.refreshLayoutConfig();
  model.listProjects();
  await model.whenLayoutRebuilt();
  const afterConfig = model.listProjects();
  assert.ok(model.projectionCacheStats().builds.layout > beforeConfig.builds.layout);
  assert.deepEqual(afterConfig.map((project) => project.path).sort(), [projA, projC].sort());
  assert.equal(model.knownProjectPaths().has(projB), false);
});

test('worktree invalidation re-resolves candidates; auth hot path does no fs work', async () => {
  const repo = path.join(root, 'wt-repo');
  const worktree = path.join(repo, '.claude', 'worktrees', 'feature');
  const gitWorktree = path.join(repo, '.git', 'worktrees', 'feature');
  fs.mkdirSync(gitWorktree, { recursive: true });
  fs.mkdirSync(worktree, { recursive: true });
  fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${gitWorktree}\n`);
  await setConfig({
    projects: [{ path: repo, name: 'Repo', addedAt: '2026-01-01T00:00:00.000Z' }],
    projectVisibility: 'manual',
    hiddenProjects: [],
  });
  await install([record(summary('r1', repo)), record(summary('w1', worktree))]);
  const folded = model.listProjects();
  assert.equal(folded.length, 1);
  assert.equal(folded[0]?.sessionCount, 2);

  // The worktree relationship disappears on disk; an invalidation pass
  // advances worktreeEpoch and re-runs rootOfFresh on the candidates.
  fs.rmSync(path.join(worktree, '.git'));
  const epochBefore = model.getWorktreeEpoch();
  model.invalidateLayout('worktree');
  assert.ok(model.getWorktreeEpoch() > epochBefore);
  fsutil.resetFsProbeStatsForTests();
  worktreeRoot.resetWorktreeProbeStatsForTests();
  model.listProjects();
  await model.whenLayoutRebuilt();
  const split = model.listProjects();
  assert.ok(worktreeRoot.worktreeProbeStats().resolveCalls > 0);
  assert.equal(split.length, 1);
  assert.equal(split[0]?.sessionCount, 1);

  // Cached layout + knownProjectPaths authorization check: zero stat,
  // zero canonical re-resolution and zero worktree resolution.
  fsutil.resetFsProbeStatsForTests();
  worktreeRoot.resetWorktreeProbeStatsForTests();
  const paths = model.knownProjectPaths();
  assert.equal(paths.has(repo), true);
  assert.equal(fsutil.fsProbeStats().canonicalCalls, 0);
  assert.equal(fsutil.fsProbeStats().directoryExistsCalls, 0);
  assert.equal(worktreeRoot.worktreeProbeStats().resolveCalls, 0);

  // Sync project list still stats exists fresh, without re-canonicalizing.
  fsutil.resetFsProbeStatsForTests();
  worktreeRoot.resetWorktreeProbeStatsForTests();
  model.listProjects();
  assert.equal(fsutil.fsProbeStats().canonicalCalls, 0);
  assert.ok(fsutil.fsProbeStats().directoryExistsCalls > 0);
  assert.equal(worktreeRoot.worktreeProbeStats().resolveCalls, 0);
});

test('layout TTL expiry rebuild refreshes worktree grouping and statistics', async () => {
  const repo = path.join(root, 'ttl-repo');
  const worktree = path.join(repo, '.claude', 'worktrees', 'feature');
  const gitWorktree = path.join(repo, '.git', 'worktrees', 'feature');
  fs.mkdirSync(gitWorktree, { recursive: true });
  fs.mkdirSync(worktree, { recursive: true });
  fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${gitWorktree}\n`);
  await setConfig({
    projects: [
      { path: repo, name: 'Repo', addedAt: '2026-01-01T00:00:00.000Z' },
      { path: projB, name: 'B', addedAt: '2026-01-01T00:00:00.000Z' },
    ],
    projectVisibility: 'manual',
    hiddenProjects: [],
  });
  await install([
    record(summary('tr1', repo, { updatedAt: '2026-01-02T00:00:00.000Z' })),
    record(summary('tw1', worktree, { updatedAt: '2026-01-05T00:00:00.000Z' })),
    record(summary('tb1', projB, { updatedAt: '2026-01-03T00:00:00.000Z' })),
  ]);
  assert.deepEqual(
    model.listProjects().map((project) => [project.path, project.sessionCount, project.lastActiveAt]),
    [
      [repo, 2, '2026-01-05T00:00:00.000Z'],
      [projB, 1, '2026-01-03T00:00:00.000Z'],
    ],
  );

  // The worktree relationship disappears on disk and only the TTL expires: no
  // explicit invalidateLayout call. The rebuilt layout splits the sessions and
  // the statistics cache must follow the new grouping and ordering.
  const versionBefore = model.getLayoutVersion();
  fs.rmSync(path.join(worktree, '.git'));
  model.__setLayoutTtlForTests(0);
  const before = model.projectionCacheStats();
  const split = await model.listProjectsAsync();
  const after = model.projectionCacheStats();
  assert.equal(model.getLayoutVersion(), versionBefore);
  assert.equal(after.builds.layout, before.builds.layout + 1);
  assert.equal(after.builds.stats, before.builds.stats + 1);
  assert.deepEqual(
    split.map((project) => [project.path, project.sessionCount, project.lastActiveAt]),
    [
      [projB, 1, '2026-01-03T00:00:00.000Z'],
      [repo, 1, '2026-01-02T00:00:00.000Z'],
    ],
  );

  // A TTL rebuild with an unchanged grouping keeps the statistics cache.
  const settled = model.projectionCacheStats();
  model.listProjects();
  await model.whenLayoutRebuilt();
  const again = model.projectionCacheStats();
  assert.equal(again.builds.layout, settled.builds.layout + 1);
  assert.equal(again.builds.stats, settled.builds.stats);
  model.__setLayoutTtlForTests(null);
});

test('layout TTL is injectable and cache stats expose budgets', async () => {
  await setConfig({ projects: [], projectVisibility: 'all', hiddenProjects: [] });
  await install([record(summary('t1', projA))]);
  model.listProjects();
  model.__setLayoutTtlForTests(0);
  const before = model.projectionCacheStats().builds.layout;
  const [first, second] = await Promise.all([model.listProjectsAsync(), model.listProjectsAsync()]);
  assert.ok(first.length > 0 && second.length === first.length);
  assert.equal(model.projectionCacheStats().builds.layout, before + 1, 'concurrent stale reads share one rebuild');
  model.__setLayoutTtlForTests(null);
  await model.whenLayoutRebuilt();
  model.listProjects();
  await model.whenLayoutRebuilt();
  const cached = model.projectionCacheStats().builds.layout;
  model.listProjects();
  assert.equal(model.projectionCacheStats().builds.layout, cached);

  const stats = model.projectionCacheStats();
  assert.ok(stats.layout.budgetBytes > 0);
  assert.ok(stats.layout.bytes <= stats.layout.budgetBytes);
  assert.ok(stats.baseOrder.budgetBytes > 0);
  assert.equal(typeof stats.versions.layout, 'string');
});

test('removing or demoting the newest member recomputes project lastActiveAt and order', async () => {
  await setConfig({ projects: [], projectVisibility: 'all', hiddenProjects: [] });
  const b1 = record(summary('b1', projB, { updatedAt: '2026-01-01T00:00:00.000Z' }));
  const b2 = record(summary('b2', projB, { updatedAt: '2026-01-05T00:00:00.000Z' }));

  // Delete the newest member: the remaining older member decides the time.
  await install([b1, b2]);
  assert.deepEqual(
    model.listProjects().map((project) => [project.path, project.sessionCount, project.lastActiveAt]),
    [[projB, 2, '2026-01-05T00:00:00.000Z']],
  );
  model.getSnapshot().sessions.delete('b2');
  assert.deepEqual(
    model.listProjects().map((project) => [project.path, project.sessionCount, project.lastActiveAt]),
    [[projB, 1, '2026-01-01T00:00:00.000Z']],
  );

  // Move the newest member to another project: both projects' times follow.
  await install([record(summary('a1', projA, { updatedAt: '2026-01-02T00:00:00.000Z' })), b1, b2]);
  model.listProjects();
  model.getSnapshot().sessions.set('b2', record(summary('b2', projA, { updatedAt: '2026-01-05T00:00:00.000Z' })));
  const moved = model.listProjects();
  assert.deepEqual(
    moved.map((project) => [project.path, project.sessionCount, project.lastActiveAt]),
    [
      [projA, 2, '2026-01-05T00:00:00.000Z'],
      [projB, 1, '2026-01-01T00:00:00.000Z'],
    ],
  );

  // substantive=false on the newest member recomputes the remaining member's time.
  await install([
    record(summary('a1', projA, { updatedAt: '2026-01-02T00:00:00.000Z' })),
    record(summary('a2', projA, { updatedAt: '2026-01-04T00:00:00.000Z' })),
    b1,
  ]);
  model.listProjects();
  model
    .getSnapshot()
    .sessions.set(
      'a2',
      record(summary('a2', projA, { updatedAt: '2026-01-04T00:00:00.000Z' }), { substantive: false }),
    );
  const demoted = model.listProjects();
  assert.deepEqual(
    demoted.map((project) => [project.path, project.sessionCount, project.lastActiveAt]),
    [
      [projA, 1, '2026-01-02T00:00:00.000Z'],
      [projB, 1, '2026-01-01T00:00:00.000Z'],
    ],
  );

  // messageCount=0 drops the conversation the same way.
  await install([
    record(summary('a1', projA, { updatedAt: '2026-01-02T00:00:00.000Z' })),
    record(summary('a2', projA, { updatedAt: '2026-01-04T00:00:00.000Z' })),
    b1,
  ]);
  model.listProjects();
  model
    .getSnapshot()
    .sessions.set('a2', record(summary('a2', projA, { updatedAt: '2026-01-04T00:00:00.000Z', messageCount: 0 })));
  assert.deepEqual(
    model.listProjects().map((project) => [project.path, project.sessionCount, project.lastActiveAt]),
    [
      [projA, 1, '2026-01-02T00:00:00.000Z'],
      [projB, 1, '2026-01-01T00:00:00.000Z'],
    ],
  );
});

test('multiple scopes and the composite registry share cached layouts with zero probes', async () => {
  await setConfig({ projects: [], projectVisibility: 'all', hiddenProjects: [] });
  const records = [
    record(summary('sc-c', projA, { updatedAt: '2026-01-03T00:00:00.000Z' })),
    record(summary('sc-x', projB, { updatedAt: '2026-01-04T00:00:00.000Z' }), { backend: 'codex' }),
  ];
  await install(records);
  const registry = await import('../agent/registry.js');
  const fakeHarness = (backend: 'claude-code' | 'codex') =>
    ({
      backend,
      features: [],
      builtinPrompts: [{ id: 'test_none', kind: 'none' }],
      availability: () => ({ available: true }),
      startRun: () => {
        throw new Error('not used');
      },
      transcript: {
        knownProjectPaths: () => model.knownProjectPathsForBackend(backend),
      },
      scan: () => ({ files: [], unreadableDirs: new Set<string>(), readable: true }),
      rootReadable: () => true,
      hasSession: () => false,
      transcriptFile: () => null,
    }) as never;
  registry.registerHarness(fakeHarness('claude-code'));
  registry.registerHarness(fakeHarness('codex'));

  // Warm every scope once; each scope's first build probes its candidates.
  await Promise.all([
    model.ensureLayoutReady(),
    model.ensureLayoutReady('claude-code'),
    model.ensureLayoutReady('codex'),
  ]);
  const warmed = model.projectionCacheStats().builds.layout;

  fsutil.resetFsProbeStatsForTests();
  worktreeRoot.resetWorktreeProbeStatsForTests();
  for (let round = 0; round < 4; round += 1) {
    assert.equal(registry.transcripts.knownProjectPaths().has(projB), true);
    assert.equal(model.knownProjectPaths().has(projA), true);
    assert.equal(model.knownProjectPathsForBackend('claude-code').has(projA), true);
    assert.equal(model.knownProjectPathsForBackend('codex').has(projB), true);
  }
  assert.equal(model.projectionCacheStats().builds.layout, warmed);
  assert.equal(fsutil.fsProbeStats().canonicalCalls, 0);
  assert.equal(fsutil.fsProbeStats().directoryExistsCalls, 0);
  assert.equal(worktreeRoot.worktreeProbeStats().resolveCalls, 0);
});

test('layout and base-order caches evict past budget and keep recently used entries', async () => {
  await setConfig({ projects: [], projectVisibility: 'all', hiddenProjects: [] });
  const scopeA = 'scope-a' as never;
  const scopeB = 'scope-b' as never;
  const scopeC = 'scope-c' as never;
  await install([record(summary('l1', projA, { updatedAt: '2026-01-03T00:00:00.000Z' }))]);
  // Start from an empty layout cache so only the two test scopes are counted.
  model.resetSnapshot();

  // Layout: three empty scopes each cost the same base bytes, so a budget of
  // two entries exercises LRU ordering. Touching A before building C evicts B.
  await model.ensureLayoutReady(scopeA);
  await model.ensureLayoutReady(scopeB);
  const twoLayouts = model.projectionCacheStats().layout;
  assert.equal(twoLayouts.entries, 2);
  model.__setProjectionCacheBudgetsForTests({ layoutBytes: twoLayouts.bytes });
  model.knownProjectPathsForBackend(scopeA); // touch A (hit)
  const beforeLayoutBuild = model.projectionCacheStats().builds.layout;
  model.knownProjectPathsForBackend(scopeC);
  await model.ensureLayoutReady(scopeC);
  const afterLayout = model.projectionCacheStats();
  assert.equal(afterLayout.builds.layout, beforeLayoutBuild + 1);
  assert.equal(afterLayout.layout.entries, 2);
  assert.ok(afterLayout.layout.bytes <= afterLayout.layout.budgetBytes);
  const afterLayoutBuilds = afterLayout.builds.layout;
  model.knownProjectPathsForBackend(scopeA); // still cached
  assert.equal(model.projectionCacheStats().builds.layout, afterLayoutBuilds);
  model.knownProjectPathsForBackend(scopeB); // evicted, rebuilt
  await model.ensureLayoutReady(scopeB);
  assert.equal(model.projectionCacheStats().builds.layout, afterLayoutBuilds + 1);

  // Base order: one conversation per backend scope with equal-sized id lists.
  model.__setProjectionCacheBudgetsForTests(null);
  const backendA = 'backend-a' as never;
  const backendB = 'backend-b' as never;
  const backendC = 'backend-c' as never;
  await install([
    record(summary('s1', projA), { backend: backendA }),
    record(summary('s2', projA), { backend: backendB }),
    record(summary('s3', projA), { backend: backendC }),
  ]);
  model.listSessions(backendA);
  model.listSessions(backendB);
  const twoOrders = model.projectionCacheStats().baseOrder;
  assert.equal(twoOrders.entries, 2);
  model.__setProjectionCacheBudgetsForTests({ baseOrderBytes: twoOrders.bytes });
  model.listSessions(backendA); // touch A (hit)
  const beforeOrderBuild = model.projectionCacheStats().builds.baseOrder;
  model.listSessions(backendC);
  const afterOrder = model.projectionCacheStats();
  assert.equal(afterOrder.builds.baseOrder, beforeOrderBuild + 1);
  assert.equal(afterOrder.baseOrder.entries, 2);
  assert.ok(afterOrder.baseOrder.bytes <= afterOrder.baseOrder.budgetBytes);
  const afterOrderBuilds = afterOrder.builds.baseOrder;
  model.listSessions(backendA); // still cached
  assert.equal(model.projectionCacheStats().builds.baseOrder, afterOrderBuilds);
  model.listSessions(backendB); // evicted, rebuilt
  assert.equal(model.projectionCacheStats().builds.baseOrder, afterOrderBuilds + 1);
  model.__setProjectionCacheBudgetsForTests(null);
});
