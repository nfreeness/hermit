import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-layout-ttl-retry-'));
const home = path.join(root, 'home');
const state = path.join(root, 'state');
const configFile = path.join(root, 'config.json');
const projA = path.join(root, 'proj-a');
const projB = path.join(root, 'proj-b');
process.env.HOME = home;
process.env.HERMIT_STATE_DIR = state;
process.env.HERMIT_CONFIG_FILE = configFile;
for (const dir of [state, projA, projB]) fs.mkdirSync(dir, { recursive: true });
function writeConfig(projects: string[]): void {
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      projects: projects.map((projectPath, index) => ({
        path: projectPath,
        name: `P${index}`,
        addedAt: '2026-01-01T00:00:00.000Z',
      })),
      projectVisibility: 'manual',
      hiddenProjects: [],
    }),
  );
}
writeConfig([projA]);

const model = await import('./model.js');
const { reloadConfigFromDisk } = await import('../config.js');

model.__setLayoutTtlForTests(Number.POSITIVE_INFINITY);
await model.ensureLayoutReady();

const originalSetTimeout = globalThis.setTimeout;
let zeroDelayTimers = 0;
function countZeroTimers(): void {
  globalThis.setTimeout = ((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
    if (delay === 0 || delay === undefined) zeroDelayTimers += 1;
    return originalSetTimeout(handler, delay, ...args);
  }) as typeof setTimeout;
}
function restoreTimers(): void {
  globalThis.setTimeout = originalSetTimeout;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('condition timed out');
    await new Promise((resolve) => originalSetTimeout(resolve, 10));
  }
}

test.after(() => {
  model.__setLayoutBuildHookForTests(null);
  model.__setLayoutTtlForTests(null);
  restoreTimers();
  fs.rmSync(root, { recursive: true, force: true });
});

test('a TTL rebuild in flight does not schedule zero-delay timers or repeat', async () => {
  model.__setLayoutTtlForTests(Number.POSITIVE_INFINITY);
  await model.ensureLayoutReady();
  const gate = deferred();
  let hooks = 0;
  model.__setLayoutBuildHookForTests(async () => {
    hooks += 1;
    await gate.promise;
  });
  const buildsBefore = model.projectionCacheStats().builds.layout;
  countZeroTimers();
  try {
    model.__setLayoutTtlForTests(50);
    await waitFor(() => hooks >= 1);
    zeroDelayTimers = 0;
    await new Promise((resolve) => originalSetTimeout(resolve, 150));
    assert.equal(zeroDelayTimers, 0, 'no 0ms TTL timers while a rebuild is in flight');
    assert.equal(hooks, 1, 'the in-flight rebuild is not started again');
    assert.equal(model.projectionCacheStats().builds.layout, buildsBefore);
    gate.resolve();
    await model.whenLayoutRebuilt();
    model.__setLayoutTtlForTests(Number.POSITIVE_INFINITY);
    assert.equal(model.projectionCacheStats().builds.layout, buildsBefore + 1);
    assert.equal(model.classifyProjectPath(projA), 'visible');
    assert.equal(model.layoutStatus(), 'ready');
  } finally {
    gate.resolve();
    model.__setLayoutBuildHookForTests(null);
    restoreTimers();
  }
});

test('a failed TTL rebuild keeps the snapshot, backs off instead of spinning, and retries', async () => {
  model.__setLayoutTtlForTests(Number.POSITIVE_INFINITY);
  await model.ensureLayoutReady();
  const failuresBefore = model.projectionCacheStats().builds.layoutRebuildFailures;
  const buildsBefore = model.projectionCacheStats().builds.layout;
  model.__setLayoutBuildHookForTests(() => {
    throw Object.assign(new Error('EIO'), { code: 'EIO' });
  });
  countZeroTimers();
  try {
    model.__setLayoutTtlForTests(50);
    await waitFor(() => model.projectionCacheStats().builds.layoutRebuildFailures > failuresBefore);
    zeroDelayTimers = 0;
    await new Promise((resolve) => originalSetTimeout(resolve, 200));
    const afterFailure = model.projectionCacheStats();
    assert.equal(
      afterFailure.builds.layoutRebuildFailures,
      failuresBefore + 1,
      'failure backoff prevents immediate retry loops',
    );
    assert.equal(zeroDelayTimers, 0, 'failed expired snapshot is not rescheduled at 0ms');
    // The previous complete snapshot remains authoritative while retrying.
    assert.equal(model.classifyProjectPath(projA), 'visible');
    assert.equal(model.knownProjectPaths().has(projA), true);
    assert.equal(model.knownProjectPaths().has(projB), false);

    // Once the failure clears, the backoff retry rebuilds successfully.
    model.__setLayoutBuildHookForTests(null);
    await waitFor(() => model.projectionCacheStats().builds.layout > buildsBefore, 3_000);
    model.__setLayoutTtlForTests(Number.POSITIVE_INFINITY);
    assert.equal(model.projectionCacheStats().builds.layoutRebuildFailures, failuresBefore + 1);
    assert.equal(model.layoutStatus(), 'ready');
  } finally {
    model.__setLayoutBuildHookForTests(null);
    restoreTimers();
  }
});

test('an explicit config change triggers a rebuild immediately during failure backoff', async () => {
  model.__setLayoutTtlForTests(Number.POSITIVE_INFINITY);
  await model.ensureLayoutReady();
  const failuresBefore = model.projectionCacheStats().builds.layoutRebuildFailures;
  model.__setLayoutBuildHookForTests(() => {
    throw Object.assign(new Error('EIO'), { code: 'EIO' });
  });
  model.__setLayoutTtlForTests(50);
  await waitFor(() => model.projectionCacheStats().builds.layoutRebuildFailures > failuresBefore);
  // The scope is now backing off for at least one second.
  model.__setLayoutBuildHookForTests(null);
  writeConfig([projA, projB]);
  reloadConfigFromDisk();
  model.refreshLayoutConfig();
  await waitFor(() => model.knownProjectPaths().has(projB), 400);
  assert.equal(model.classifyProjectPath(projB), 'visible');
  model.__setLayoutTtlForTests(Number.POSITIVE_INFINITY);
  await model.ensureLayoutReady();
  assert.equal(model.layoutStatus(), 'ready');
});
