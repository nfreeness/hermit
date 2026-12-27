import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { SessionSummary } from '@hermit/protocol';
import type { ReadModelSession } from './model.js';

/**
 * Cold-start regression: a fresh process starts with the module's initial
 * snapshot and never calls `replaceSnapshot`/`resetSnapshot` when the state
 * directory has no persisted read model (first install, missing or invalid
 * file). The initial snapshot must track the same changes as the replaced one:
 * versions advance, lists/statistics/known paths follow `set`/`delete`/`clear`.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-projection-cold-'));
const home = path.join(root, 'home');
const state = path.join(root, 'state');
const data = path.join(root, 'data');
const claude = path.join(root, 'claude');
const configFile = path.join(root, 'config.json');
const projA = path.join(root, 'proj-a');
const projB = path.join(root, 'proj-b');
process.env.HOME = home;
process.env.HERMIT_STATE_DIR = state;
process.env.HERMIT_DATA_DIR = data;
process.env.HERMIT_CONFIG_FILE = configFile;
process.env.CLAUDE_CONFIG_DIR = claude;
for (const dir of [state, data, path.join(claude, 'projects', '-tmp-a'), projA, projB]) {
  fs.mkdirSync(dir, { recursive: true });
}
fs.writeFileSync(configFile, JSON.stringify({ projects: [], projectVisibility: 'all', hiddenProjects: [] }));

const model = await import('./model.js');
const { projectIdFor } = await import('../claude/project-id.js');

test.after(() => {
  model.__setLayoutTtlForTests(null);
  model.__setProjectionCacheBudgetsForTests(null);
  fs.rmSync(root, { recursive: true, force: true });
});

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
  };
}

test('a fresh snapshot tracks set/delete/clear without a replace or reset', async () => {
  // The production first-boot path: nothing has called replace/reset yet.
  const initial = model.projectionCacheStats();
  assert.equal(model.listSessions().length, 0);
  assert.equal(model.getSnapshot().sessions.size, 0);

  model.getSnapshot().sessions.set('c1', record(summary('c1', projA, { updatedAt: '2026-01-02T00:00:00.000Z' })));
  await model.ensureLayoutReady();
  const afterOne = model.projectionCacheStats();
  assert.ok(afterOne.versions.transcript > initial.versions.transcript);
  assert.ok(afterOne.versions.projection > initial.versions.projection);
  assert.ok(afterOne.versions.discovery > initial.versions.discovery);
  assert.deepEqual(
    model.listSessions().map((item) => item.id),
    ['c1'],
  );
  assert.deepEqual(
    model.listProjects().map((project) => [project.path, project.sessionCount, project.lastActiveAt]),
    [[projA, 1, '2026-01-02T00:00:00.000Z']],
  );
  assert.equal(model.knownProjectPaths().has(projA), true);

  const second = record(summary('c2', projB, { updatedAt: '2026-01-03T00:00:00.000Z' }));
  model.getSnapshot().sessions.set('c2', second);
  await model.ensureLayoutReady();
  assert.deepEqual(
    model.listSessions().map((item) => item.id),
    ['c2', 'c1'],
  );
  assert.deepEqual(
    model.listProjects().map((project) => [project.path, project.sessionCount, project.lastActiveAt]),
    [
      [projB, 1, '2026-01-03T00:00:00.000Z'],
      [projA, 1, '2026-01-02T00:00:00.000Z'],
    ],
  );
  assert.equal(model.knownProjectPaths().has(projB), true);
  assert.equal(model.listedSessionSummary('c2')?.id, 'c2');

  // Summary updates advance versions and keep the base order lazy/rebuilding.
  const beforeSummary = model.projectionCacheStats();
  model
    .getSnapshot()
    .sessions.set('c2', record(summary('c2', projB, { title: 'renamed', updatedAt: '2026-01-01T00:00:00.000Z' })));
  assert.ok(model.projectionCacheStats().versions.transcript > beforeSummary.versions.transcript);
  assert.deepEqual(
    model.listSessions().map((item) => item.id),
    ['c1', 'c2'],
  );

  // Deleting the only member of projB drops its path from discovery/known paths.
  model.getSnapshot().sessions.delete('c2');
  await model.ensureLayoutReady();
  assert.deepEqual(
    model.listSessions().map((item) => item.id),
    ['c1'],
  );
  assert.deepEqual(
    model.listProjects().map((project) => [project.path, project.sessionCount]),
    [[projA, 1]],
  );
  assert.equal(model.knownProjectPaths().has(projB), false);

  // clear() drops all membership and indexes consistently.
  const beforeClear = model.projectionCacheStats();
  model.getSnapshot().sessions.clear();
  const afterClear = model.projectionCacheStats();
  assert.ok(afterClear.versions.projection > beforeClear.versions.projection);
  assert.deepEqual(model.listSessions(), []);
  await model.ensureLayoutReady();
  assert.deepEqual(model.listProjects(), []);
  assert.equal(model.knownProjectPaths().size, 0);
});

test('replaceSnapshot and resetSnapshot keep tracking enabled like the initial snapshot', async () => {
  model.replaceSnapshot({
    sessions: new Map([['r1', record(summary('r1', projA))]]),
    discoveredPaths: new Set(),
    builtAt: null,
  });
  const beforeReplace = model.projectionCacheStats();
  model.getSnapshot().sessions.set('r2', record(summary('r2', projA)));
  const afterReplace = model.projectionCacheStats();
  assert.ok(afterReplace.versions.transcript > beforeReplace.versions.transcript);
  assert.ok(afterReplace.versions.projection > beforeReplace.versions.projection);
  assert.deepEqual(
    model.listSessions().map((item) => item.id),
    ['r1', 'r2'],
  );

  model.resetSnapshot();
  assert.deepEqual(model.listSessions(), []);
  const beforeReset = model.projectionCacheStats();
  model.getSnapshot().sessions.set('r3', record(summary('r3', projB)));
  const afterReset = model.projectionCacheStats();
  assert.ok(afterReset.versions.transcript > beforeReset.versions.transcript);
  assert.ok(afterReset.versions.discovery > beforeReset.versions.discovery);
  assert.deepEqual(
    model.listSessions().map((item) => item.id),
    ['r3'],
  );
  await model.ensureLayoutReady();
  assert.equal(model.knownProjectPaths().has(projB), true);
});
