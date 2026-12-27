import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-layout-ready-'));
const home = path.join(root, 'home');
const state = path.join(root, 'state');
const configFile = path.join(root, 'config.json');
const projA = path.join(root, 'proj-a');
const projB = path.join(root, 'proj-b');
const projC = path.join(root, 'proj-c');
process.env.HOME = home;
process.env.HERMIT_STATE_DIR = state;
process.env.HERMIT_CONFIG_FILE = configFile;
for (const dir of [state, projA, projB, projC]) fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(
  configFile,
  JSON.stringify({
    projects: [{ path: projA, name: 'A', addedAt: '2026-01-01T00:00:00.000Z' }],
    projectVisibility: 'manual',
    hiddenProjects: [],
  }),
);

const model = await import('./model.js');
const { reloadConfigFromDisk } = await import('../config.js');

model.__setLayoutTtlForTests(Number.POSITIVE_INFINITY);
test.after(() => {
  model.__setLayoutBuildHookForTests(null);
  model.__setLayoutTtlForTests(null);
  fs.rmSync(root, { recursive: true, force: true });
});

function writeConfig(value: unknown): void {
  fs.writeFileSync(configFile, JSON.stringify(value));
  reloadConfigFromDisk();
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test('cold start fails closed until the first authoritative layout is built', async () => {
  assert.equal(model.layoutStatus(), 'not_ready');
  assert.equal(model.classifyProjectPath(projA), 'pending');
  assert.equal(model.knownProjectPaths().size, 0);
  assert.equal(model.knownProjectPathsForBackend('claude-code').size, 0);

  const gate = deferred();
  model.__setLayoutBuildHookForTests(() => gate.promise);
  const ready = model.ensureLayoutReady();
  // The build is running, but without a usable snapshot authorization stays
  // fail-closed rather than publishing an empty successful layout.
  assert.equal(model.layoutStatus(), 'not_ready');
  assert.equal(model.knownProjectPaths().size, 0);
  assert.equal(model.classifyProjectPath(projA), 'pending');
  gate.resolve();
  await ready;
  assert.equal(model.layoutStatus(), 'ready');
  assert.equal(model.classifyProjectPath(projA), 'visible');
  assert.equal(model.knownProjectPaths().has(projA), true);
  model.__setLayoutBuildHookForTests(null);
});

test('a failed config rebuild keeps the previous snapshot and never authorizes an unresolved path', async () => {
  const failuresBefore = model.projectionCacheStats().builds.layoutRebuildFailures;
  model.__setLayoutBuildHookForTests(() => {
    throw Object.assign(new Error('EIO'), { code: 'EIO' });
  });
  writeConfig({
    projects: [
      { path: projA, name: 'A', addedAt: '2026-01-01T00:00:00.000Z' },
      { path: projB, name: 'B', addedAt: '2026-01-01T00:00:00.000Z' },
    ],
    projectVisibility: 'manual',
    hiddenProjects: [],
  });
  model.refreshLayoutConfig();
  await model.ensureLayoutReady();
  const failuresAfter = model.projectionCacheStats().builds.layoutRebuildFailures;
  assert.ok(failuresAfter > failuresBefore);
  // The previous mapping stays authoritative; the new unresolved path is
  // pending and is never part of the authorization set.
  assert.equal(model.knownProjectPaths().has(projA), true);
  assert.equal(model.knownProjectPaths().has(projB), false);
  assert.equal(model.classifyProjectPath(projB), 'pending');
  model.__setLayoutBuildHookForTests(null);
  await model.ensureLayoutReady();
  assert.equal(model.layoutStatus(), 'ready');
  assert.equal(model.classifyProjectPath(projB), 'visible');
  assert.equal(model.knownProjectPaths().has(projB), true);
});

test('explicit config changes apply immediately while the async rebuild is still running', async () => {
  const gate = deferred();
  model.__setLayoutBuildHookForTests(() => gate.promise);
  writeConfig({
    projects: [
      { path: projA, name: 'A', addedAt: '2026-01-01T00:00:00.000Z' },
      { path: projB, name: 'B', addedAt: '2026-01-01T00:00:00.000Z' },
      { path: projC, name: 'C', addedAt: '2026-01-01T00:00:00.000Z' },
    ],
    projectVisibility: 'manual',
    hiddenProjects: [],
  });
  model.refreshLayoutConfig();
  assert.equal(model.layoutStatus(), 'rebuilding');
  assert.equal(model.classifyProjectPath(projA), 'visible');
  assert.equal(model.classifyProjectPath(projB), 'visible');
  // A new path not yet canonicalized in the provisional snapshot stays pending
  // and is rejected by external authorization reads.
  assert.equal(model.classifyProjectPath(projC), 'pending');
  assert.equal(model.knownProjectPaths().has(projC), false);
  assert.equal(model.knownProjectPathsForBackend('claude-code').has(projC), false);

  // Hiding is applied immediately to already-known projects.
  writeConfig({
    projects: [
      { path: projA, name: 'A', addedAt: '2026-01-01T00:00:00.000Z' },
      { path: projB, name: 'B', addedAt: '2026-01-01T00:00:00.000Z' },
      { path: projC, name: 'C', addedAt: '2026-01-01T00:00:00.000Z' },
    ],
    projectVisibility: 'manual',
    hiddenProjects: [projB],
  });
  model.refreshLayoutConfig();
  assert.equal(model.classifyProjectPath(projB), 'hidden');
  assert.equal(model.knownProjectPaths().has(projB), false);

  gate.resolve();
  await model.ensureLayoutReady();
  assert.equal(model.layoutStatus(), 'ready');
  assert.equal(model.classifyProjectPath(projA), 'visible');
  assert.equal(model.classifyProjectPath(projB), 'hidden');
  assert.equal(model.classifyProjectPath(projC), 'visible');
  assert.equal(model.knownProjectPaths().has(projA), true);
  assert.equal(model.knownProjectPaths().has(projB), false);
  assert.equal(model.knownProjectPaths().has(projC), true);
  model.__setLayoutBuildHookForTests(null);
});

test('ensureLayoutReady follows a rebuild restarted by an intervening config change', async () => {
  const projD = path.join(root, 'proj-d');
  const projE = path.join(root, 'proj-e');
  fs.mkdirSync(projD, { recursive: true });
  fs.mkdirSync(projE, { recursive: true });
  const project = (value: string, name: string) => ({
    path: value,
    name,
    addedAt: '2026-01-01T00:00:00.000Z',
  });
  const config = (projects: { path: string; name: string; addedAt: string }[]) => ({
    projects,
    projectVisibility: 'manual',
    hiddenProjects: [],
  });
  writeConfig(config([project(projA, 'A')]));
  await model.ensureLayoutReady();

  const gate = deferred();
  let hold = true;
  model.__setLayoutBuildHookForTests(async () => {
    if (!hold) return;
    hold = false;
    await gate.promise;
  });
  try {
    // An earlier rebuild is still running against this config when the config
    // changes again; it will be discarded and retried off the awaiting call.
    writeConfig(config([project(projA, 'A'), project(projD, 'D')]));
    model.refreshLayoutConfig();
    writeConfig(config([project(projA, 'A'), project(projD, 'D'), project(projE, 'E')]));
    const ready = model.ensureLayoutReady();
    gate.resolve();
    await ready;
    assert.equal(model.layoutStatus(), 'ready');
    assert.equal(model.classifyProjectPath(projD), 'visible');
    assert.equal(model.classifyProjectPath(projE), 'visible');
    assert.equal(model.knownProjectPaths().has(projE), true);
  } finally {
    gate.resolve();
    model.__setLayoutBuildHookForTests(null);
  }
});
