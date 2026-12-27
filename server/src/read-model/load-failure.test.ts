import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import type { StoreLoadHandlers, StoreLoadOutcome } from './store-client.js';

/**
 * Startup/fallback must survive a rejected transcript scan (worker lane
 * disabled, queue full, worker failure). It must not leave unhandled
 * rejections, clear the loaded projection, or stay permanently not ready.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-read-model-load-failure-'));
const home = path.join(root, 'home');
const state = path.join(root, 'state');
const data = path.join(root, 'data');
const configDir = path.join(root, 'claude');
const projectsDir = path.join(configDir, 'projects', '-tmp-a');
const projectPath = path.join(root, 'proj-a');
const configFile = path.join(root, 'config.json');
process.env.HOME = home;
process.env.HERMIT_STATE_DIR = state;
process.env.HERMIT_DATA_DIR = data;
process.env.HERMIT_CONFIG_FILE = configFile;
process.env.CLAUDE_CONFIG_DIR = configDir;
process.env.CODEX_HOME = path.join(root, 'codex');
delete process.env.HERMIT_READ_MODEL_STORE;
for (const dir of [home, state, data, projectsDir, projectPath]) fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(
  configFile,
  JSON.stringify({
    projects: [{ path: projectPath, name: 'A', addedAt: '2026-01-01T00:00:00.000Z' }],
    projectVisibility: 'manual',
    hiddenProjects: [],
  }),
);

type ScanError = Error & { code?: string };
let scanFailure: ScanError | null = null;
let scanRejections = 0;
const realPool = await import('../costs/worker-pool.js');
mock.module('../costs/worker-pool.js', {
  namedExports: {
    ...realPool,
    runReadModelTaskInPool: <T>(
      task: string,
      payload: { threadId?: string; file?: string } = {},
      tier: 'interactive' | 'foreground' | 'background' = 'foreground',
    ): Promise<T> => {
      if (scanFailure) {
        scanRejections += 1;
        return Promise.reject(Object.assign(new Error(scanFailure.message), { code: scanFailure.code }));
      }
      return realPool.runReadModelTaskInPool<T>(task, payload, tier);
    },
  },
});

const realStoreClient = await import('./store-client.js');
let failStoreLoad = false;
class TestStoreClient extends realStoreClient.ReadModelStoreClient {
  override load(handlers: StoreLoadHandlers): Promise<StoreLoadOutcome> {
    if (failStoreLoad) {
      return Promise.reject(Object.assign(new Error('simulated store load failure'), { code: 'EIO' }));
    }
    return super.load(handlers);
  }
}
mock.module('./store-client.js', {
  namedExports: { ...realStoreClient, ReadModelStoreClient: TestStoreClient },
});

const readModel = await import('./index.js');
const model = await import('./model.js');
const persist = await import('./persist.js');
const {
  loadedReadModelVersion,
  readModelStatus,
  readModelStoreDiagnostics,
  shutdownReadModel,
  startReadModel,
  __flushReadModelPersistForTests,
  __resetReadModelForTests,
} = readModel;
const { getSnapshot } = model;

function transcript(id: string, text: string): string {
  const file = path.join(projectsDir, `${id}.jsonl`);
  const rows = [
    {
      type: 'user',
      sessionId: id,
      cwd: projectPath,
      uuid: 'u1',
      timestamp: '2026-10-31T10:00:00.000Z',
      message: { role: 'user', content: text },
    },
    {
      type: 'assistant',
      sessionId: id,
      cwd: projectPath,
      uuid: 'a1',
      parentUuid: 'u1',
      timestamp: '2026-10-31T10:00:05.000Z',
      message: { id: 'msg_1', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'ok' }] },
    },
  ];
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return file;
}

async function waitReady(): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const status = readModelStatus();
    if (status.ready && !status.building && !status.textBuilding) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('read model not ready');
}

test.after(async () => {
  model.__setLayoutBuildHookForTests(null);
  await shutdownReadModel();
  fs.rmSync(root, { recursive: true, force: true });
});

test('a rejected scan during SQLite cold start preserves the projection and stays serviceable', async () => {
  transcript('sql-keep', 'sqlite projection survives scan rejection');
  __resetReadModelForTests();
  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  assert.equal(getSnapshot().sessions.has('sql-keep'), true);
  await __flushReadModelPersistForTests();
  await shutdownReadModel();
  assert.equal(await persist.savePersisted(persist.buildPersisted(getSnapshot())), true);
  const savedLegacy = persist.loadPersisted();
  assert.equal(savedLegacy?.sessions.has('sql-keep'), true, 'legacy JSON contains the session');

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  scanFailure = Object.assign(new Error('scan worker unavailable'), { code: 'ERR_WORKER_QUEUE_FULL' });
  scanRejections = 0;
  model.__setLayoutBuildHookForTests(() => {
    throw Object.assign(new Error('EIO'), { code: 'EIO' });
  });
  try {
    __resetReadModelForTests();
    startReadModel({ notifySessionsChanged: () => {} });
    await waitReady();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const status = readModelStatus();
    assert.equal(status.ready, true);
    assert.equal(status.building, false);
    assert.equal(getSnapshot().sessions.has('sql-keep'), true, 'loaded SQLite projection is preserved');
    assert.equal(getSnapshot().sessions.get('sql-keep')?.units?.[0]?.text, 'sqlite projection survives scan rejection');
    assert.ok(scanRejections >= 1);
    const diagnostics = readModelStoreDiagnostics();
    assert.equal(diagnostics.mode, 'sqlite');
    assert.equal(diagnostics.fallback, false);
    assert.equal(diagnostics.loading, false);
    // External authorization stays fail-closed while the layout is not ready.
    assert.equal(model.layoutStatus(), 'not_ready');
    assert.equal(model.knownProjectPaths().size, 0);
    assert.equal(model.classifyProjectPath(projectPath), 'pending');
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    model.__setLayoutBuildHookForTests(null);
    await shutdownReadModel();
    scanFailure = null;
  }
});

test('a failed SQLite boot falls back to legacy JSON when the scan also rejects', async () => {
  transcript('legacy-keep', 'legacy projection survives scan rejection');
  __resetReadModelForTests();
  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  const unitsDeadline = Date.now() + 10_000;
  while ((getSnapshot().sessions.get('legacy-keep')?.units?.length ?? 0) === 0 && Date.now() < unitsDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok((getSnapshot().sessions.get('legacy-keep')?.units?.length ?? 0) > 0);
  await shutdownReadModel();
  assert.equal(await persist.savePersisted(persist.buildPersisted(getSnapshot())), true);
  assert.equal(persist.loadPersisted()?.sessions.has('legacy-keep'), true, 'legacy file is present before fallback');

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  failStoreLoad = true;
  scanFailure = Object.assign(new Error('scan worker unavailable'), { code: 'ERR_WORKER_QUEUE_FULL' });
  scanRejections = 0;
  try {
    __resetReadModelForTests();
    startReadModel({ notifySessionsChanged: () => {} });
    await waitReady();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(getSnapshot().sessions.has('legacy-keep'), true, 'legacy fallback projection is preserved');
    assert.equal(
      getSnapshot().sessions.get('legacy-keep')?.units?.[0]?.text,
      'legacy projection survives scan rejection',
    );
    assert.ok(scanRejections >= 2, 'load scan and pass1 both rejected');
    const diagnostics = readModelStoreDiagnostics();
    assert.equal(diagnostics.mode, 'json');
    assert.equal(diagnostics.fallback, true);
    assert.equal(diagnostics.fallbackReason, 'boot-failed');
    assert.equal(diagnostics.loading, false);
    assert.equal(readModelStatus().ready, true);
    assert.equal(readModelStatus().building, false);
    assert.equal(loadedReadModelVersion(), persist.READ_MODEL_VERSION);
    model.__setLayoutBuildHookForTests(null);
    await model.ensureLayoutReady();
    assert.equal(model.layoutStatus(), 'ready');
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    failStoreLoad = false;
    scanFailure = null;
    await shutdownReadModel();
  }
});
