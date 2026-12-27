import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { SessionSummary } from '@hermit/protocol';

/**
 * Lifecycle rules that only show up with the background passes running:
 * deletion side effects must reach clients and disk even when nothing is dirty,
 * a visibility change must drop and rebuild text, an incremental reparse must
 * not claim a full build, abandoned bytes must not be retried forever, and a
 * missing projects root must not look like an empty corpus.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-read-model-'));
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
  __abandonedForTests,
  __flushReadModelPersistForTests,
  __reconcileForTests,
  __resetReadModelForTests,
  __scheduleRetryForTests,
  __setReadModelForTests,
  __setRetryBaseForTests,
  indexHeader,
  notifySessionsChanged,
  readModelStatus,
  readModelStoreDiagnostics,
  shutdownReadModel,
  startReadModel,
} = await import('./index.js');
// The read model scans through the registry; register Claude Code as boot does.
await import('../claude/backend.js');
const { getSnapshot } = await import('./model.js');
const { reloadConfigFromDisk } = await import('../config.js');
const { sessionsRootReadable } = await import('../claude/parser.js');
const { READ_MODEL_FILE, buildPersisted, readModelWriteStats, savePersisted } = await import('./persist.js');
const { READ_MODEL_DB_FILE, loadStoredReadModelSync } = await import('./store.js');
const removeStoreFiles = () => {
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${READ_MODEL_DB_FILE}${suffix}`, { force: true });
};

test.after(async () => {
  await shutdownReadModel();
  fs.rmSync(root, { recursive: true, force: true });
});

function writeConfig(hidden: string[] = []): void {
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      projects: [{ path: projectPath, name: 'A', addedAt: '2026-01-01T00:00:00.000Z' }],
      projectVisibility: 'manual',
      hiddenProjects: hidden,
    }),
  );
  reloadConfigFromDisk();
}

function summary(id: string): SessionSummary {
  return {
    id,
    projectId: 'p',
    projectPath,
    title: id,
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
      message: {
        id: 'msg_1',
        model: 'claude-sonnet-5-5',
        content: [{ type: 'text', text: 'ok' }],
      },
    },
  ];
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return file;
}

async function waitFor(predicate: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function freshCorpus(): Promise<void> {
  await shutdownReadModel();
  __resetReadModelForTests();
  fs.rmSync(READ_MODEL_FILE, { force: true });
  removeStoreFiles();
  fs.rmSync(projectsDir, { recursive: true, force: true });
  fs.mkdirSync(projectsDir, { recursive: true });
}

async function waitReady(): Promise<void> {
  await waitFor(() => {
    const status = readModelStatus();
    return status.ready && !status.building && !status.textBuilding;
  });
}

test('reconcile broadcasts and persists a deletion without a dirty file', async () => {
  await freshCorpus();
  writeConfig();
  const file = transcript('gone', 'delete me');
  const notifications: string[][] = [];
  startReadModel({ notifySessionsChanged: (ids) => notifications.push(ids) });
  await waitReady();
  assert.ok(getSnapshot().sessions.has('gone'));

  notifications.length = 0;
  fs.rmSync(file);
  await __reconcileForTests();

  await waitFor(() => notifications.some((ids) => ids.includes('gone')));
  assert.equal(getSnapshot().sessions.has('gone'), false);

  // The deletion scheduled a persist even though `dirty` was empty; shutdown
  // flushes the debounced write so the next start cannot resurrect the row.
  await shutdownReadModel();
  const loaded = loadStoredReadModelSync();
  assert.ok(loaded);
  assert.equal(loaded.sessions.has('gone'), false);
});

test('a config visibility change drops text and rebuilds it', async () => {
  await freshCorpus();
  writeConfig();
  transcript('vis', 'searchable words');
  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  await waitFor(() => Boolean(getSnapshot().sessions.get('vis')?.units));

  writeConfig([projectPath]);
  notifySessionsChanged([], { reparse: false });
  assert.equal(getSnapshot().sessions.get('vis')?.units, undefined);

  writeConfig();
  notifySessionsChanged([], { reparse: false });
  await waitFor(() => Boolean(getSnapshot().sessions.get('vis')?.units));
});

test('a metadata-only notification is a list-state signal with empty ids', async () => {
  await freshCorpus();
  writeConfig();
  transcript('meta', 'metadata title');
  const notifications: string[][] = [];
  startReadModel({ notifySessionsChanged: (ids) => notifications.push(ids) });
  await waitReady();
  await waitFor(() => notifications.length > 0);
  notifications.length = 0;

  // Pin/unread/model/effort and title overlays leave transcript bytes
  // untouched; clients refresh the list without invalidating content windows.
  notifySessionsChanged(['meta'], { reparse: false });
  await waitFor(() => notifications.length > 0);
  assert.deepEqual(notifications.at(-1), []);
});

test('reconcile without changes does not broadcast a list or content signal', async () => {
  await freshCorpus();
  writeConfig();
  transcript('quiet', 'unchanged corpus');
  const notifications: string[][] = [];
  startReadModel({ notifySessionsChanged: (ids) => notifications.push(ids) });
  await waitReady();
  await waitFor(() => Boolean(getSnapshot().sessions.get('quiet')?.units));
  // Let the startup config-watch replay (debounced) and tail backfill settle
  // before clearing, so only reconcile's own side effects are observed.
  await new Promise((resolve) => setTimeout(resolve, 500));
  notifications.length = 0;

  await __reconcileForTests();
  await new Promise((resolve) => setTimeout(resolve, 250));
  assert.deepEqual(notifications, [], 'an unchanged reconcile must stay silent');
});

test('a metadata-only notification does not dirty the projection or write the store', async () => {
  await freshCorpus();
  writeConfig();
  transcript('meta-clean', 'metadata clean');
  const notifications: string[][] = [];
  startReadModel({ notifySessionsChanged: (ids) => notifications.push(ids) });
  await waitReady();
  await waitFor(() => Boolean(getSnapshot().sessions.get('meta-clean')?.units));
  await __flushReadModelPersistForTests();
  assert.equal(readModelStoreDiagnostics().queued.sessions, 0);
  assert.equal(readModelStoreDiagnostics().queued.touch, false);
  const writesBefore = readModelWriteStats().writes;
  notifications.length = 0;

  notifySessionsChanged(['meta-clean'], { reparse: false });
  assert.equal(readModelStoreDiagnostics().queued.sessions, 0, 'metadata notify must not dirty the row');
  assert.equal(readModelStoreDiagnostics().queued.touch, false, 'metadata notify must not request a touch write');
  await waitFor(() => notifications.length > 0);
  assert.deepEqual(notifications.at(-1), []);
  await __flushReadModelPersistForTests();
  assert.equal(readModelWriteStats().writes, writesBefore, 'no projection rewrite for metadata');
});

test('a metadata-only notification probes no transcript files or directories', async () => {
  await freshCorpus();
  writeConfig();
  for (let index = 0; index < 4; index += 1) transcript(`meta-fs-${index}`, 'metadata fs probes');
  const notifications: string[][] = [];
  startReadModel({ notifySessionsChanged: (ids) => notifications.push(ids) });
  await waitReady();
  await waitFor(() => notifications.length > 0);
  await waitFor(() =>
    Array.from({ length: 4 }, (_, index) => getSnapshot().sessions.get(`meta-fs-${index}`)).every(Boolean),
  );
  notifications.length = 0;

  const { syncBuiltinESMExports } = await import('node:module');
  const mutableFs = fs as unknown as {
    statSync: typeof fs.statSync;
    readdirSync: typeof fs.readdirSync;
    existsSync: typeof fs.existsSync;
  };
  const originalStat = mutableFs.statSync;
  const originalReaddir = mutableFs.readdirSync;
  const originalExists = mutableFs.existsSync;
  let probes = 0;
  const inside = (value: unknown): boolean => typeof value === 'string' && value.startsWith(projectsDir);
  mutableFs.statSync = ((value: fs.PathLike, ...rest: unknown[]) => {
    if (inside(value)) probes += 1;
    return (originalStat as (...args: unknown[]) => unknown)(value, ...rest);
  }) as typeof fs.statSync;
  mutableFs.readdirSync = ((value: fs.PathLike, ...rest: unknown[]) => {
    if (inside(value)) probes += 1;
    return (originalReaddir as (...args: unknown[]) => unknown)(value, ...rest);
  }) as typeof fs.readdirSync;
  mutableFs.existsSync = ((value: fs.PathLike) => {
    if (inside(value)) probes += 1;
    return originalExists(value);
  }) as typeof fs.existsSync;
  syncBuiltinESMExports();
  try {
    const started = performance.now();
    for (let index = 0; index < 200; index += 1) {
      notifySessionsChanged([`meta-fs-${index % 4}`], { reparse: false });
    }
    await waitFor(() => notifications.length > 0);
    const elapsed = performance.now() - started;
    assert.equal(probes, 0, 'metadata-only notifications must not probe the filesystem');
    assert.ok(elapsed < 1000, `metadata notifications took ${elapsed}ms`);
    assert.ok(notifications.every((ids) => ids.length === 0));
  } finally {
    mutableFs.statSync = originalStat;
    mutableFs.readdirSync = originalReaddir;
    mutableFs.existsSync = originalExists;
    syncBuiltinESMExports();
  }
});

test('a background reparse removes a session whose transcript disappeared', async () => {
  await freshCorpus();
  writeConfig();
  const file = transcript('gone-file', 'will be deleted');
  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  await waitFor(() => getSnapshot().sessions.get('gone-file')?.units !== undefined);
  fs.rmSync(file);
  notifySessionsChanged(['gone-file'], { reparse: true });
  await waitFor(() => !getSnapshot().sessions.has('gone-file'));
  assert.equal(getSnapshot().sessions.has('gone-file'), false);
});

test('a disappearing transcript reported by the tail worker removes the session', async () => {
  await freshCorpus();
  writeConfig();
  const file = transcript('gone-tail', 'will be deleted before tail');
  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  await waitFor(() => getSnapshot().sessions.has('gone-tail'));
  fs.rmSync(file);
  const { ensureModelTail } = await import('./index.js');
  const outcome = await ensureModelTail('gone-tail');
  assert.equal(outcome.status, 'missing');
  await waitFor(() => !getSnapshot().sessions.has('gone-tail'));
});

test('an incremental reparse does not report a build', async () => {
  await freshCorpus();
  writeConfig();
  transcript('inc', 'incremental');
  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();

  notifySessionsChanged(['inc']);
  assert.equal(readModelStatus().building, false);
  assert.equal(readModelStatus().ready, true);
  assert.match(indexHeader(), /building=0/);
  await waitFor(() => readModelStatus().pending === 0);
  assert.equal(readModelStatus().building, false);
});

test('retries stop at the cap and resume only when the bytes change', async () => {
  await freshCorpus();
  writeConfig();
  const file = transcript('stuck', 'cannot parse yet');
  const stat = fs.statSync(file);
  const key = `${stat.mtimeMs}:${stat.size}`;

  for (let attempt = 0; attempt < 7; attempt += 1) {
    __scheduleRetryForTests('stuck', file, key);
  }
  assert.equal(__abandonedForTests('stuck'), key);
  assert.equal(readModelStatus().pending, 0);

  // Same bytes: reconcile must not requeue them every minute.
  await __reconcileForTests();
  assert.equal(getSnapshot().sessions.has('stuck'), false);
  assert.equal(readModelStatus().pending, 0);

  // New bytes clear the abandoned key and the file is indexed normally.
  fs.appendFileSync(file, '\n');
  await __reconcileForTests();
  await waitFor(() => getSnapshot().sessions.has('stuck'));
});

test('installPersisted keeps metadata but drops text for a hidden project', async () => {
  await freshCorpus();
  writeConfig([projectPath]);
  const file = transcript('hidden', 'private text');
  const stat = fs.statSync(file);
  const payload = buildPersisted({
    sessions: new Map([
      [
        'hidden',
        {
          id: 'hidden',
          backend: 'claude-code',
          parserVersion: 2,
          file,
          key: `${stat.mtimeMs}:${stat.size}`,
          summary: summary('hidden'),
          substantive: true,
          units: [
            {
              id: 'user:u1',
              itemId: 'u1',
              role: 'user' as const,
              timestamp: null,
              text: 'private text',
            },
          ],
        },
      ],
    ]),
    discoveredPaths: new Set([projectPath]),
    builtAt: null,
  });
  assert.equal(await savePersisted(payload), true);

  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  assert.equal(getSnapshot().sessions.get('hidden')?.units, undefined);

  await shutdownReadModel();
  const loaded = loadStoredReadModelSync();
  assert.ok(loaded);
  assert.equal(loaded.sessions.has('hidden'), true);
  assert.equal(loaded.units.has('hidden'), false);
});

test('a missing projects root preserves the snapshot instead of emptying it', async () => {
  await freshCorpus();
  writeConfig();
  __setReadModelForTests([
    {
      id: 'kept',
      backend: 'claude-code',
      parserVersion: 2,
      file: path.join(projectsDir, '-tmp-a', 'kept.jsonl'),
      key: '0:0',
      summary: summary('kept'),
      substantive: true,
    },
  ]);
  fs.rmSync(projectsDir, { recursive: true, force: true });

  await __reconcileForTests();
  assert.equal(getSnapshot().sessions.has('kept'), true);

  fs.mkdirSync(projectsDir, { recursive: true });
});

test('real retry timers keep their attempt count and reach the cap', async () => {
  await freshCorpus();
  writeConfig();
  __setRetryBaseForTests(5);
  const dir = path.join(projectsDir, '-tmp-bad');
  fs.mkdirSync(dir, { recursive: true });
  // A directory named like a transcript makes every parse fail.
  const file = path.join(dir, 'bad.jsonl');
  fs.mkdirSync(file);
  const stat = fs.statSync(file);
  const key = `${stat.mtimeMs}:${stat.size}`;

  __scheduleRetryForTests('bad', file, key);
  await waitFor(() => __abandonedForTests('bad') !== undefined, 10_000);

  assert.equal(__abandonedForTests('bad'), key);
  assert.equal(readModelStatus().pending, 0);
  assert.equal(readModelStatus().degraded, true);
});

test('installPersisted keeps sessions when the projects root is missing', async () => {
  await freshCorpus();
  writeConfig();
  const file = path.join(projectsDir, '-tmp-a', 'kept.jsonl');
  const payload = buildPersisted({
    sessions: new Map([
      [
        'kept',
        {
          id: 'kept',
          backend: 'claude-code',
          parserVersion: 2,
          file,
          key: '0:0',
          summary: summary('kept'),
          substantive: true,
        },
      ],
    ]),
    discoveredPaths: new Set([projectPath]),
    builtAt: null,
  });
  assert.equal(await savePersisted(payload), true);
  fs.rmSync(projectsDir, { recursive: true, force: true });

  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  assert.equal(getSnapshot().sessions.has('kept'), true);

  await shutdownReadModel();
  const loaded = loadStoredReadModelSync();
  assert.ok(loaded);
  assert.equal(loaded.sessions.has('kept'), true);
});

test('installPersisted survives an unreadable projects root', async (t) => {
  await freshCorpus();
  writeConfig();
  const file = path.join(projectsDir, '-tmp-a', 'kept.jsonl');
  const payload = buildPersisted({
    sessions: new Map([
      [
        'kept',
        {
          id: 'kept',
          backend: 'claude-code',
          parserVersion: 2,
          file,
          key: '0:0',
          summary: summary('kept'),
          substantive: true,
        },
      ],
    ]),
    discoveredPaths: new Set([projectPath]),
    builtAt: null,
  });
  assert.equal(await savePersisted(payload), true);

  fs.chmodSync(projectsDir, 0o000);
  try {
    if (sessionsRootReadable()) {
      t.skip('chmod 000 is not enforced for this user');
      return;
    }
    startReadModel({ notifySessionsChanged: () => {} });
    await waitReady();
    assert.equal(getSnapshot().sessions.has('kept'), true);
    await shutdownReadModel();
  } finally {
    fs.chmodSync(projectsDir, 0o755);
  }
});

test('installPersisted keeps sessions inside an unreadable project directory', async (t) => {
  await freshCorpus();
  writeConfig();
  const dir = path.join(projectsDir, '-tmp-locked');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'locked.jsonl');
  fs.writeFileSync(file, '{}\n');
  const payload = buildPersisted({
    sessions: new Map([
      [
        'locked',
        {
          id: 'locked',
          backend: 'claude-code',
          parserVersion: 2,
          file,
          key: '0:0',
          summary: summary('locked'),
          substantive: true,
        },
      ],
    ]),
    discoveredPaths: new Set([projectPath]),
    builtAt: null,
  });
  assert.equal(await savePersisted(payload), true);

  fs.chmodSync(dir, 0o000);
  try {
    let readable = true;
    try {
      fs.readdirSync(dir);
    } catch {
      readable = false;
    }
    if (readable) {
      t.skip('chmod 000 is not enforced for this user');
      return;
    }
    startReadModel({ notifySessionsChanged: () => {} });
    await waitReady();
    assert.equal(getSnapshot().sessions.has('locked'), true);
    await shutdownReadModel();
    assert.equal(loadStoredReadModelSync()?.sessions.has('locked'), true);
  } finally {
    fs.chmodSync(dir, 0o755);
  }
});

test('reconcile keeps sessions inside an unreadable project directory', async (t) => {
  await freshCorpus();
  writeConfig();
  const dir = path.join(projectsDir, '-tmp-locked');
  fs.mkdirSync(dir, { recursive: true });
  const file = transcript('locked', 'still here');
  const moved = path.join(dir, 'locked.jsonl');
  fs.renameSync(file, moved);
  const stat = fs.statSync(moved);
  __setReadModelForTests([
    {
      id: 'locked',
      backend: 'claude-code',
      parserVersion: 2,
      file: moved,
      key: `${stat.mtimeMs}:${stat.size}`,
      summary: summary('locked'),
      substantive: true,
    },
  ]);

  fs.chmodSync(dir, 0o000);
  try {
    let readable = true;
    try {
      fs.readdirSync(dir);
    } catch {
      readable = false;
    }
    if (readable) {
      t.skip('chmod 000 is not enforced for this user');
      return;
    }
    await __reconcileForTests();
    assert.equal(getSnapshot().sessions.has('locked'), true);
  } finally {
    fs.chmodSync(dir, 0o755);
  }
});

test('abandoned visible text does not spin the event loop', async () => {
  const spinRoot = path.join(root, 'spin');
  fs.mkdirSync(spinRoot, { recursive: true });
  const serverDir = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
  const fixture = path.join(spinRoot, 'fixture.mts');
  const claude = path.join(spinRoot, 'claude');
  const state = path.join(spinRoot, 'state');
  fs.mkdirSync(state, { recursive: true });

  fs.writeFileSync(
    fixture,
    `import fs from 'node:fs';
import path from 'node:path';
const root = process.env.SPIN_ROOT!;
const projectPath = path.join(root, 'proj');
const projects = path.join(root, 'claude', 'projects', '-tmp-spin');
fs.mkdirSync(projects, { recursive: true });
fs.mkdirSync(projectPath, { recursive: true });
const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const rows = [
  { type: 'user', sessionId: id, cwd: projectPath, uuid: 'u1', timestamp: '2026-11-08T00:00:00.000Z', message: { role: 'user', content: 'spin check' } },
  { type: 'assistant', sessionId: id, cwd: projectPath, uuid: 'a1', parentUuid: 'u1', timestamp: '2026-11-08T00:00:05.000Z', message: { id: 'm1', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'ok' }] } },
];
fs.writeFileSync(path.join(projects, id + '.jsonl'), rows.map((row) => JSON.stringify(row)).join('\\n') + '\\n');
fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ projects: [{ path: projectPath, name: 'Spin', addedAt: '2026-01-01T00:00:00.000Z' }], projectVisibility: 'manual', hiddenProjects: [] }));
const index = await import(process.env.SPIN_INDEX!);
await import(process.env.SPIN_BACKEND!);
const model = await import(process.env.SPIN_MODEL!);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
index.startReadModel({ notifySessionsChanged() {} });
for (let i = 0; i < 400; i += 1) {
  if (index.readModelStatus().ready) break;
  await sleep(25);
}
const session = model.getSnapshot().sessions.get(id);
if (!session) {
  console.error('session missing');
  process.exit(2);
}
// Simulate a visible session whose text bytes exhausted their retries.
session.units = undefined;
for (let i = 0; i < 7; i += 1) index.__scheduleRetryForTests(id, session.file, session.key);
index.notifySessionsChanged([], { reparse: false });
const start = Date.now();
await sleep(1000);
console.log('ALIVE ' + (Date.now() - start));
// Stale-key variant: the abandoned key belongs to newer bytes while the
// snapshot still carries the old key. Retries are exhausted for the new bytes;
// a visibility refresh must not requeue the id just because the keys differ.
fs.appendFileSync(session.file, '\\n');
const newer = fs.statSync(session.file);
const newerKey = newer.mtimeMs + ':' + newer.size;
for (let i = 0; i < 7; i += 1) index.__scheduleRetryForTests(id, session.file, newerKey);
if (index.__abandonedForTests(id) !== newerKey) {
  console.error('stale key not recorded');
  process.exit(3);
}
index.notifySessionsChanged([], { reparse: false });
const staleStart = Date.now();
await sleep(1000);
console.log('ALIVE_STALE ' + (Date.now() - staleStart));
process.exit(0);
`,
  );

  const result = spawnSync(process.execPath, ['--import', 'tsx', fixture], {
    cwd: serverDir,
    encoding: 'utf8',
    timeout: 20_000,
    env: {
      ...process.env,
      HOME: path.join(spinRoot, 'home'),
      HERMIT_STATE_DIR: state,
      HERMIT_CONFIG_FILE: path.join(spinRoot, 'config.json'),
      CLAUDE_CONFIG_DIR: claude,
      SPIN_ROOT: spinRoot,
      SPIN_INDEX: pathToFileURL(path.join(serverDir, 'src', 'read-model', 'index.ts')).href,
      SPIN_BACKEND: pathToFileURL(path.join(serverDir, 'src', 'claude', 'backend.ts')).href,
      SPIN_MODEL: pathToFileURL(path.join(serverDir, 'src', 'read-model', 'model.ts')).href,
    },
  });
  assert.equal(result.error, undefined, String(result.error));
  assert.equal(result.status, 0, `stdout=${result.stdout}\nstderr=${result.stderr}`);
  assert.match(result.stdout, /ALIVE /);
  assert.match(result.stdout, /ALIVE_STALE /);
});
