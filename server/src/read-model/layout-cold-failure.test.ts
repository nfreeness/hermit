import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-layout-cold-fail-'));
const home = path.join(root, 'home');
const state = path.join(root, 'state');
const configFile = path.join(root, 'config.json');
const projA = path.join(root, 'proj-a');
process.env.HOME = home;
process.env.HERMIT_STATE_DIR = state;
process.env.HERMIT_CONFIG_FILE = configFile;
for (const dir of [state, projA]) fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(
  configFile,
  JSON.stringify({
    projects: [{ path: projA, name: 'A', addedAt: '2026-01-01T00:00:00.000Z' }],
    projectVisibility: 'manual',
    hiddenProjects: [],
  }),
);

const model = await import('./model.js');
model.__setLayoutTtlForTests(Number.POSITIVE_INFINITY);
test.after(() => {
  model.__setLayoutBuildHookForTests(null);
  model.__setLayoutTtlForTests(null);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a failed first layout build stays not_ready and fails closed until retry succeeds', async () => {
  let failure: Error | null = Object.assign(new Error('EIO'), { code: 'EIO' });
  model.__setLayoutBuildHookForTests(() => {
    if (failure) throw failure;
  });
  assert.equal(model.layoutStatus(), 'not_ready');
  await model.ensureLayoutReady();
  assert.equal(model.projectionCacheStats().builds.layoutRebuildFailures > 0, true);
  assert.equal(model.layoutStatus(), 'not_ready');
  assert.equal(model.classifyProjectPath(projA), 'pending');
  assert.equal(model.knownProjectPaths().size, 0);
  assert.equal(model.knownProjectPathsForBackend('claude-code').size, 0);

  failure = null;
  await model.ensureLayoutReady();
  assert.equal(model.layoutStatus(), 'ready');
  assert.equal(model.classifyProjectPath(projA), 'visible');
  assert.equal(model.knownProjectPaths().has(projA), true);
});
