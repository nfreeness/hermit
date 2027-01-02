import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * The documented emergency switch HERMIT_READ_MODEL_STORE=json keeps the old
 * JSON projection format: no SQLite files are created and nothing is reported
 * as degraded fallback.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-read-model-json-store-'));
const projectsDir = path.join(root, 'claude', 'projects');
const projectPath = path.join(root, 'proj-a');
const configFile = path.join(root, 'config.json');
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_CONFIG_FILE = configFile;
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
process.env.HERMIT_READ_MODEL_STORE = 'json';
fs.mkdirSync(projectsDir, { recursive: true });
fs.mkdirSync(projectPath, { recursive: true });
fs.mkdirSync(path.join(root, 'state'), { recursive: true });
fs.writeFileSync(
  configFile,
  JSON.stringify({
    projects: [{ path: projectPath, name: 'A', addedAt: '2026-01-01T00:00:00.000Z' }],
    projectVisibility: 'manual',
    hiddenProjects: [],
  }),
);

const {
  loadedReadModelVersion,
  readModelStatus,
  readModelStoreDiagnostics,
  shutdownReadModel,
  startReadModel,
  __flushReadModelPersistForTests,
  __resetReadModelForTests,
} = await import('./index.js');
await import('../claude/backend.js');
const model = await import('./model.js');
const { getSnapshot } = model;
const { READ_MODEL_FILE, loadPersisted } = await import('./persist.js');
const { READ_MODEL_DB_FILE, storeFileSizes } = await import('./store.js');

test.after(async () => {
  model.__setLayoutBuildHookForTests(null);
  await shutdownReadModel();
  delete process.env.HERMIT_READ_MODEL_STORE;
  fs.rmSync(root, { recursive: true, force: true });
});

function transcript(id: string, text: string): string {
  const dir = path.join(projectsDir, '-tmp-a');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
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

test('forced JSON mode uses the legacy file and never creates a SQLite store', async () => {
  transcript('json-1', 'legacy mode text');
  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  const diagnostics = readModelStoreDiagnostics();
  assert.equal(diagnostics.mode, 'json');
  assert.equal(diagnostics.fallback, false);
  assert.equal(diagnostics.available, false);
  assert.equal(diagnostics.loading, false);
  assert.equal(readModelStatus().degraded, false);
  assert.equal(storeFileSizes().dbBytes, 0);
  assert.equal(fs.existsSync(READ_MODEL_DB_FILE), false);

  const session = getSnapshot().sessions.get('json-1');
  assert.ok(session);
  assert.equal(session.parserVersion, 5);
  await __flushReadModelPersistForTests();
  assert.equal(fs.existsSync(READ_MODEL_FILE), true);
  const loaded = loadPersisted();
  assert.ok(loaded);
  assert.equal(loaded.version, 11);
  assert.ok(loaded.sessions.has('json-1'));
  assert.equal(loaded.units.get('json-1')?.[0]?.text, 'legacy mode text');
  await shutdownReadModel();
  assert.equal(loadedReadModelVersion(), null);
  assert.equal(fs.existsSync(READ_MODEL_DB_FILE), false);
});

test('legacy JSON cold start keeps projection and fails closed until layout is ready', async () => {
  __resetReadModelForTests();
  transcript('json-gate', 'legacy projection survives layout wait');
  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  const unitsDeadline = Date.now() + 10_000;
  while ((getSnapshot().sessions.get('json-gate')?.units?.length ?? 0) === 0 && Date.now() < unitsDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await __flushReadModelPersistForTests();
  const unitsBefore = getSnapshot().sessions.get('json-gate')?.units?.length ?? 0;
  assert.ok(unitsBefore > 0);
  await shutdownReadModel();
  __resetReadModelForTests();

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  model.__setLayoutBuildHookForTests(() => gate);
  startReadModel({ notifySessionsChanged: () => {} });
  const deadline = Date.now() + 10_000;
  while (!getSnapshot().sessions.has('json-gate') && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(getSnapshot().sessions.has('json-gate'), true);
  assert.equal(model.layoutStatus(), 'not_ready');
  assert.equal(model.knownProjectPaths().size, 0);
  // The persisted text waits in the loaded projection map until the layout
  // resolves; nothing is rewritten or dropped during the wait.
  assert.equal(fs.existsSync(READ_MODEL_FILE), true);

  release();
  model.__setLayoutBuildHookForTests(null);
  await waitReady();
  assert.equal(model.layoutStatus(), 'ready');
  assert.equal(model.knownProjectPaths().has(projectPath), true);
  assert.equal(getSnapshot().sessions.get('json-gate')?.units?.length, unitsBefore);
  assert.equal(
    [...model.searchableSessions()].some((session) => session.id === 'json-gate'),
    true,
  );
  await shutdownReadModel();
});
