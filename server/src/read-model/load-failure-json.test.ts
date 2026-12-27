import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';

/**
 * Forced legacy-JSON mode (`HERMIT_READ_MODEL_STORE=json`) boots directly
 * through `installLegacyPersisted`; a rejected scan there used to escape as an
 * unhandled rejection and leave the model permanently `building`.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-read-model-json-failure-'));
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
process.env.HERMIT_READ_MODEL_STORE = 'json';
for (const dir of [home, state, data, projectsDir, projectPath]) fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(
  configFile,
  JSON.stringify({
    projects: [{ path: projectPath, name: 'A', addedAt: '2026-01-01T00:00:00.000Z' }],
    projectVisibility: 'manual',
    hiddenProjects: [],
  }),
);

let scanFailure: (Error & { code?: string }) | null = null;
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

const readModel = await import('./index.js');
const model = await import('./model.js');
const {
  readModelStatus,
  readModelStoreDiagnostics,
  shutdownReadModel,
  startReadModel,
  __flushReadModelPersistForTests,
  __resetReadModelForTests,
} = readModel;
const { getSnapshot } = model;

test.after(async () => {
  model.__setLayoutBuildHookForTests(null);
  await shutdownReadModel();
  delete process.env.HERMIT_READ_MODEL_STORE;
  fs.rmSync(root, { recursive: true, force: true });
});

function transcript(id: string, text: string): void {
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

test('forced JSON startup survives a rejected scan and keeps the persisted projection', async () => {
  transcript('json-keep', 'legacy projection survives scan rejection');
  __resetReadModelForTests();
  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  const unitsDeadline = Date.now() + 10_000;
  while ((getSnapshot().sessions.get('json-keep')?.units?.length ?? 0) === 0 && Date.now() < unitsDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok((getSnapshot().sessions.get('json-keep')?.units?.length ?? 0) > 0);
  await __flushReadModelPersistForTests();
  await shutdownReadModel();

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  scanFailure = Object.assign(new Error('scan worker unavailable'), { code: 'ERR_WORKER_QUEUE_FULL' });
  scanRejections = 0;
  try {
    __resetReadModelForTests();
    startReadModel({ notifySessionsChanged: () => {} });
    await waitReady();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const status = readModelStatus();
    assert.equal(status.ready, true);
    assert.equal(status.building, false);
    assert.equal(getSnapshot().sessions.has('json-keep'), true, 'persisted projection is preserved');
    assert.equal(
      getSnapshot().sessions.get('json-keep')?.units?.[0]?.text,
      'legacy projection survives scan rejection',
    );
    assert.ok(scanRejections >= 1);
    const diagnostics = readModelStoreDiagnostics();
    assert.equal(diagnostics.mode, 'json');
    assert.equal(diagnostics.fallback, false);
    assert.equal(diagnostics.loading, false);
    await model.ensureLayoutReady();
    assert.equal(model.layoutStatus(), 'ready');
    assert.deepEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    scanFailure = null;
    await shutdownReadModel();
  }
});
