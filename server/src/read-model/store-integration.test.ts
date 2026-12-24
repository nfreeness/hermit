import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { SessionSummary } from '@hermit/protocol';
import type { SearchUnit } from '../search/session-search.js';
import type { ReadModelSession } from './model.js';

/**
 * End-to-end read-model <-> SQLite store contracts: chunked cold load with
 * partial visibility and no event-loop blocking, cancellation/shutdown during
 * load, lossless legacy JSON import without reparsing, incremental dirty
 * writes (including changes landing mid-commit and failed-write retries), and
 * runtime fallback to legacy JSON followed by re-import on the next boot.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-read-model-store-'));
const projectsDir = path.join(root, 'claude', 'projects');
const projectPath = path.join(root, 'proj-a');
const configFile = path.join(root, 'config.json');
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_CONFIG_FILE = configFile;
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
fs.mkdirSync(projectsDir, { recursive: true });
fs.mkdirSync(projectPath, { recursive: true });
fs.mkdirSync(path.join(root, 'state'), { recursive: true });

const {
  __flushReadModelPersistForTests,
  __markSessionDirtyForTests,
  __resetReadModelForTests,
  __simulateStoreUnavailableForTests,
  __terminateStoreWorkerForTests,
  loadedReadModelVersion,
  readModelStatus,
  readModelStoreDiagnostics,
  shutdownReadModel,
  startReadModel,
} = await import('./index.js');
await import('../claude/backend.js');
const { getSnapshot } = await import('./model.js');
const { poolStats } = await import('../costs/worker-pool.js');
const { createPerfObserver } = await import('../observability/perf.js');
const { READ_MODEL_FILE, buildPersisted, readModelWriteStats } = await import('./persist.js');
const { READ_MODEL_DB_FILE, ReadModelSqliteStore, loadStoredReadModelSync, storeFileSizes } = await import(
  './store.js'
);

const removeStoreFiles = (): void => {
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${READ_MODEL_DB_FILE}${suffix}`, { force: true });
};

test.after(async () => {
  delete process.env.HERMIT_READ_MODEL_LOAD_BATCH;
  await shutdownReadModel();
  fs.rmSync(root, { recursive: true, force: true });
});

function writeConfig(): void {
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      projects: [{ path: projectPath, name: 'A', addedAt: '2026-01-01T00:00:00.000Z' }],
      projectVisibility: 'manual',
      hiddenProjects: [],
    }),
  );
}

function summary(id: string, title = id): SessionSummary {
  return {
    id,
    projectId: 'p',
    projectPath,
    title,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    messageCount: 2,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 10,
    goal: null,
    context: null,
  };
}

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

function unit(id: string, text: string): SearchUnit {
  return { id: `user:${id}`, itemId: id, role: 'user', timestamp: null, text };
}

function session(
  id: string,
  file: string,
  options: { title?: string; text?: string; parserVersion?: number } = {},
): ReadModelSession {
  return {
    id,
    backend: 'claude-code',
    file,
    key: '1:1',
    parserVersion: options.parserVersion ?? 2,
    summary: summary(id, options.title ?? id),
    substantive: true,
    ...(options.text !== undefined ? { units: [unit(id, options.text)] } : {}),
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function waitReady(): Promise<void> {
  await waitFor(() => {
    const status = readModelStatus();
    return status.ready && !status.building && !status.textBuilding;
  });
}

async function freshCorpus(): Promise<void> {
  await shutdownReadModel();
  __resetReadModelForTests();
  delete process.env.HERMIT_READ_MODEL_LOAD_BATCH;
  fs.rmSync(READ_MODEL_FILE, { force: true });
  for (const entry of fs.readdirSync(path.join(root, 'state'))) {
    if (entry.startsWith('read-model.json') || entry.startsWith('read-model.sqlite')) {
      fs.rmSync(path.join(root, 'state', entry), { force: true });
    }
  }
  removeStoreFiles();
  fs.rmSync(projectsDir, { recursive: true, force: true });
  fs.mkdirSync(projectsDir, { recursive: true });
  writeConfig();
}

function seedStore(count: number, dummyFile: string): void {
  const store = new ReadModelSqliteStore(READ_MODEL_DB_FILE);
  store.open();
  store.applyBatch({
    sessions: Array.from({ length: count }, (_, index) => {
      const id = `seed-${String(index).padStart(4, '0')}`;
      return { id, record: session(id, dummyFile, { text: `text ${id}` }) };
    }),
    discoveredPaths: [projectPath],
    builtAt: '2026-09-01T00:00:00.000Z',
  });
  store.close();
}

test('cold load streams partial batches without blocking the loop and reports building/partial', async () => {
  await freshCorpus();
  const dummyFile = path.join(root, 'dummy.jsonl');
  fs.writeFileSync(dummyFile, 'x');
  const total = 600;
  seedStore(total, dummyFile);
  process.env.HERMIT_READ_MODEL_LOAD_BATCH = '1';

  let ticks = 0;
  const timer = setInterval(() => {
    ticks += 1;
  }, 1);
  try {
    startReadModel({ notifySessionsChanged: () => {} });
    const startStatus = readModelStatus();
    assert.equal(startStatus.ready, false);
    assert.equal(startStatus.building, true);
    assert.equal(readModelStoreDiagnostics().loading, true);

    let sawPartial = false;
    let partialSize = 0;
    let partialBuilding = false;
    let partialReady = false;
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const status = readModelStatus();
      const size = getSnapshot().sessions.size;
      if (size > 0 && size < total && !status.ready) {
        sawPartial = true;
        partialSize = Math.max(partialSize, size);
        partialBuilding = status.building;
        partialReady = status.ready;
      }
      if (status.ready) break;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    assert.equal(sawPartial, true, 'expected partial snapshot while loading');
    assert.ok(partialSize > 0 && partialSize < total, `unexpected partial size ${partialSize}`);
    assert.equal(partialBuilding, true);
    assert.equal(partialReady, false);
    assert.ok(ticks > 0, 'expected timers to run during chunked cold load');
  } finally {
    clearInterval(timer);
    await shutdownReadModel();
    delete process.env.HERMIT_READ_MODEL_LOAD_BATCH;
  }
});

test('shutdown during a large load cancels cleanly and leaves the stored projection intact', async () => {
  await freshCorpus();
  const dummyFile = path.join(root, 'dummy.jsonl');
  fs.writeFileSync(dummyFile, 'x');
  seedStore(300, dummyFile);
  process.env.HERMIT_READ_MODEL_LOAD_BATCH = '1';
  startReadModel({ notifySessionsChanged: () => {} });
  await waitFor(() => getSnapshot().sessions.size > 0 && readModelStatus().ready === false);
  assert.equal(readModelStoreDiagnostics().loading, true);
  const started = Date.now();
  await shutdownReadModel();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 5_000, `shutdown took ${elapsed}ms`);
  assert.equal(getSnapshot().sessions.size, 0);
  const status = readModelStatus();
  assert.equal(status.ready, false);
  assert.equal(status.building, false);
  const diagnostics = readModelStoreDiagnostics();
  assert.equal(diagnostics.loading, false);
  assert.equal(diagnostics.available, false);
  delete process.env.HERMIT_READ_MODEL_LOAD_BATCH;
  const stored = loadStoredReadModelSync();
  assert.equal(stored?.sessions.size, 300);
  assert.ok(storeFileSizes().dbBytes > 0);
});

test('legacy v11 JSON imports losslessly once without reparsing and warm restart reuses SQLite', async () => {
  await freshCorpus();
  const file = transcript('legacy-1', 'old text');
  const stat = fs.statSync(file);
  const seeded = session('legacy-1', file, {
    title: 'legacy title stays',
    text: 'legacy searchable text',
    parserVersion: 2,
  });
  seeded.key = `${stat.mtimeMs}:${stat.size}`;
  const payload = buildPersisted({
    sessions: new Map([['legacy-1', seeded]]),
    discoveredPaths: new Set([projectPath]),
    builtAt: null,
  });
  fs.writeFileSync(READ_MODEL_FILE, JSON.stringify(payload));

  const jobsBefore = poolStats().index.count;
  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  assert.equal(poolStats().index.count, jobsBefore, 'fresh parserVersion import must not reparse');
  assert.equal(loadedReadModelVersion(), 11);
  const loaded = getSnapshot().sessions.get('legacy-1');
  assert.ok(loaded);
  assert.equal(loaded.summary.title, 'legacy title stays');
  assert.equal(loaded.units?.[0]?.text, 'legacy searchable text');
  assert.equal(fs.existsSync(READ_MODEL_FILE), false, 'legacy JSON removed after import');
  assert.equal(loadStoredReadModelSync()?.sessions.get('legacy-1')?.parserVersion, 2);

  await shutdownReadModel();
  __resetReadModelForTests();
  const jobsBeforeWarm = poolStats().index.count;
  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  assert.equal(poolStats().index.count, jobsBeforeWarm, 'warm SQLite restart must not reparse');
  assert.equal(loadedReadModelVersion(), 11);
  assert.equal(getSnapshot().sessions.get('legacy-1')?.summary.title, 'legacy title stays');
  assert.equal(getSnapshot().sessions.get('legacy-1')?.units?.[0]?.text, 'legacy searchable text');
  await shutdownReadModel();
});

test('incremental writes only dirty sessions, keep changes made during commit and retry failed writes', async () => {
  await freshCorpus();
  transcript('big', 'B'.repeat(120_000));
  transcript('small', 'small one');
  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  await waitFor(() => Boolean(getSnapshot().sessions.get('big')?.units && getSnapshot().sessions.get('small')?.units));
  await __flushReadModelPersistForTests();
  const before = readModelWriteStats();
  const initial = loadStoredReadModelSync();
  assert.equal(initial?.sessions.size, 2);
  assert.equal(initial?.units.get('big')?.[0]?.text.length, 50_000);

  // Change while a write is in flight: the second write must not be lost.
  const big = getSnapshot().sessions.get('big');
  const small = getSnapshot().sessions.get('small');
  assert.ok(big && small);
  small.summary.title = 'mid-commit';
  __markSessionDirtyForTests('small');
  const firstFlush = __flushReadModelPersistForTests();
  small.summary.title = 'changed-during-commit';
  __markSessionDirtyForTests('small');
  assert.equal(readModelStoreDiagnostics().queued.sessions, 1);
  await firstFlush;
  assert.equal(readModelStoreDiagnostics().queued.sessions, 1);
  await __flushReadModelPersistForTests();

  const afterIncremental = readModelWriteStats();
  assert.equal(afterIncremental.writes, before.writes + 2);
  const delta = afterIncremental.bytes - before.bytes;
  assert.ok(delta < 25_000, `incremental write should not rewrite the large corpus (wrote ${delta} bytes)`);

  // A failed commit keeps the dirty row queued so a later retry succeeds.
  small.id = 'wrong-id';
  small.summary.title = 'retry-title';
  __markSessionDirtyForTests('small');
  await __flushReadModelPersistForTests();
  assert.equal(readModelStoreDiagnostics().queued.sessions, 1);
  assert.equal(loadStoredReadModelSync()?.sessions.get('small')?.summary.title, 'changed-during-commit');
  small.id = 'small';
  await __flushReadModelPersistForTests();
  assert.equal(readModelStoreDiagnostics().queued.sessions, 0);
  assert.equal(loadStoredReadModelSync()?.sessions.get('small')?.summary.title, 'retry-title');

  // Rolling/retry writes preserved the big session's text and parser version.
  await shutdownReadModel();
  const stored = loadStoredReadModelSync();
  assert.equal(stored?.units.get('big')?.[0]?.text.length, 50_000);
  assert.equal(stored?.sessions.get('big')?.parserVersion, 2);
  assert.equal(stored?.sessions.get('small')?.summary.title, 'retry-title');
  assert.equal(stored?.sessions.size, 2);
});

test('runtime store failure falls back to JSON writes and the next SQLite boot re-imports them', async () => {
  await freshCorpus();
  transcript('fb-1', 'fallback text');
  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  await __flushReadModelPersistForTests();
  const storedBefore = loadStoredReadModelSync();
  assert.equal(storedBefore?.sessions.get('fb-1')?.summary.title, 'fallback text');

  const sessionRef = getSnapshot().sessions.get('fb-1');
  assert.ok(sessionRef);
  sessionRef.summary.title = 'fallback title';
  __markSessionDirtyForTests('fb-1');
  await new Promise((resolve) => setTimeout(resolve, 10));
  await __simulateStoreUnavailableForTests('worker-unavailable');
  const diagnostics = readModelStoreDiagnostics();
  assert.equal(diagnostics.mode, 'json');
  assert.equal(diagnostics.fallback, true);
  assert.equal(diagnostics.fallbackReason, 'worker-unavailable');
  await __flushReadModelPersistForTests();
  assert.equal(readModelStatus().degraded, true);
  assert.equal(fs.existsSync(READ_MODEL_FILE), true);
  const json = JSON.parse(fs.readFileSync(READ_MODEL_FILE, 'utf8')) as {
    sessions: Record<string, { summary: { title: string } }>;
  };
  assert.equal(json.sessions['fb-1']?.summary.title, 'fallback title');
  assert.equal(loadStoredReadModelSync()?.sessions.get('fb-1')?.summary.title, 'fallback text');
  await shutdownReadModel();

  // Default SQLite boot sees the newer fallback JSON and replaces the store.
  __resetReadModelForTests();
  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  assert.equal(getSnapshot().sessions.get('fb-1')?.summary.title, 'fallback title');
  assert.equal(loadedReadModelVersion(), 11);
  assert.equal(readModelStoreDiagnostics().mode, 'sqlite');
  assert.equal(readModelStoreDiagnostics().fallback, false);
  assert.equal(fs.existsSync(READ_MODEL_FILE), false);
  assert.equal(loadStoredReadModelSync()?.sessions.get('fb-1')?.summary.title, 'fallback title');
  await shutdownReadModel();
});

test('worker exit during runtime falls back to JSON with diagnostics, degraded status and perf signal', async () => {
  await freshCorpus();
  transcript('crash-1', 'crash text');
  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  await waitFor(() => Boolean(getSnapshot().sessions.get('crash-1')?.units));
  await __flushReadModelPersistForTests();

  const sessionRef = getSnapshot().sessions.get('crash-1');
  assert.ok(sessionRef);
  sessionRef.summary.title = 'changed-after-crash';
  __markSessionDirtyForTests('crash-1');
  await new Promise((resolve) => setTimeout(resolve, 10));
  await __terminateStoreWorkerForTests();
  await waitFor(() => !readModelStoreDiagnostics().available);
  const crashed = readModelStoreDiagnostics();
  assert.equal(crashed.mode, 'sqlite');
  assert.equal(crashed.available, false);
  assert.equal(crashed.fallback, false, 'fallback is only reported once persistence actually switches');

  const writesBefore = readModelWriteStats();
  await __flushReadModelPersistForTests();
  const diagnostics = readModelStoreDiagnostics();
  assert.equal(diagnostics.mode, 'json');
  assert.equal(diagnostics.available, false);
  assert.equal(diagnostics.fallback, true);
  assert.equal(diagnostics.fallbackReason, 'worker-exited');
  assert.equal(diagnostics.queued.sessions, 0);
  assert.equal(readModelStatus().degraded, true);
  assert.ok(readModelWriteStats().writes > writesBefore.writes, 'fallback JSON write must be counted');
  assert.equal(fs.existsSync(READ_MODEL_FILE), true);
  const json = JSON.parse(fs.readFileSync(READ_MODEL_FILE, 'utf8')) as {
    sessions: Record<string, { summary: { title: string } }>;
  };
  assert.equal(json.sessions['crash-1']?.summary.title, 'changed-after-crash');

  // The perf snapshot feeds server.readModelStoreFallback / readModelStoreMode.
  const observer = createPerfObserver({
    runManager: { openRunCount: () => 0, drainableRunCount: () => 0, activeTaskCount: () => 0 },
    hub: {
      stats: () => ({
        clients: 0,
        viewingOnlyClients: 0,
        pendingActivity: 0,
        bufferedAmountBytes: 0,
        maxBufferedAmountBytes: 0,
      }),
      tailStats: () => ({
        framesSent: 0,
        frameBytes: 0,
        skipsSent: 0,
        controlFrames: 0,
        controlBytes: 0,
        controlMerged: 0,
        controlDropped: 0,
        controlPendingBytes: 0,
        controlOutstandingBytes: 0,
        maxControlOutstandingBytes: 0,
        pendingRefs: 0,
        pendingBytes: 0,
        maxPendingRefs: 0,
        watchers: 0,
        watchedSessions: 0,
      }),
    },
  } as unknown as Parameters<typeof createPerfObserver>[0]);
  try {
    const snapshot = observer.snapshot();
    assert.equal(snapshot.readModelStore.mode, 'json');
    assert.equal(snapshot.readModelStore.fallback, true);
    assert.equal(snapshot.readModelStore.fallbackReason, 'worker-exited');
    assert.equal(snapshot.readModel.degraded, true);
  } finally {
    observer.stop();
  }
  await shutdownReadModel();

  // The next SQLite boot imports the newer fallback JSON and restores the title.
  __resetReadModelForTests();
  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  assert.equal(getSnapshot().sessions.get('crash-1')?.summary.title, 'changed-after-crash');
  assert.equal(readModelStoreDiagnostics().mode, 'sqlite');
  assert.equal(readModelStoreDiagnostics().fallback, false);
  assert.equal(fs.existsSync(READ_MODEL_FILE), false);
  assert.equal(loadStoredReadModelSync()?.sessions.get('crash-1')?.summary.title, 'changed-after-crash');
  await shutdownReadModel();
});

test('repeated SQLite write failures fall back to JSON after the threshold and recover on next boot', async () => {
  await freshCorpus();
  transcript('retry-1', 'retry text');
  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  await waitFor(() => Boolean(getSnapshot().sessions.get('retry-1')?.units));
  await __flushReadModelPersistForTests();

  const sessionRef = getSnapshot().sessions.get('retry-1');
  assert.ok(sessionRef);
  // A record id mismatch makes applyBatch reject every attempt while the worker stays alive.
  sessionRef.id = 'wrong-id';
  sessionRef.summary.title = 'made-in-json';
  __markSessionDirtyForTests('retry-1');
  await new Promise((resolve) => setTimeout(resolve, 10));
  for (let attempt = 1; attempt < 3; attempt += 1) {
    await __flushReadModelPersistForTests();
    const diagnostics = readModelStoreDiagnostics();
    assert.equal(diagnostics.mode, 'sqlite');
    assert.equal(diagnostics.fallback, false);
    assert.equal(diagnostics.queued.sessions, 1, 'failed batch must keep dirty rows for retry');
  }
  await __flushReadModelPersistForTests();
  const diagnostics = readModelStoreDiagnostics();
  assert.equal(diagnostics.mode, 'json');
  assert.equal(diagnostics.fallback, true);
  assert.equal(diagnostics.fallbackReason, 'write-failed');
  assert.equal(diagnostics.queued.sessions, 0);
  assert.equal(readModelStatus().degraded, true);
  assert.equal(fs.existsSync(READ_MODEL_FILE), true);

  // Fix the record and flush again in JSON mode so the recovered data is durable.
  sessionRef.id = 'retry-1';
  sessionRef.summary.title = 'recovered-title';
  __markSessionDirtyForTests('retry-1');
  await __flushReadModelPersistForTests();
  const json = JSON.parse(fs.readFileSync(READ_MODEL_FILE, 'utf8')) as {
    sessions: Record<string, { summary: { id: string; title: string } }>;
  };
  assert.equal(json.sessions['retry-1']?.summary.title, 'recovered-title');
  assert.equal(json.sessions['retry-1']?.summary.id, 'retry-1');
  await shutdownReadModel();

  __resetReadModelForTests();
  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  assert.equal(getSnapshot().sessions.get('retry-1')?.summary.title, 'recovered-title');
  assert.equal(readModelStoreDiagnostics().mode, 'sqlite');
  assert.equal(readModelStoreDiagnostics().fallback, false);
  assert.equal(fs.existsSync(READ_MODEL_FILE), false);
  assert.equal(loadStoredReadModelSync()?.sessions.get('retry-1')?.summary.title, 'recovered-title');
  await shutdownReadModel();
});
