import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import test from 'node:test';
import express from 'express';
import type { Item, SessionSummary, TurnInfo } from '@hermit/protocol';
import type { StoreWriteBatch } from './store.js';

/**
 * Tail projection lifecycle: persisted SQLite rows survive memory eviction,
 * stale rows are dropped and rebuilt through the bounded tail read (never a
 * full index parse), and an uncertified bounded suffix falls back to a full
 * parse only when the bounded read cannot certify the window.
 *
 * Storage boundaries: `session_tails` keeps only fitted partial metadata and
 * its exact serialized bytes; complete metadata is backfilled into
 * `session_tail_meta`; old schema rows and corrupt/oversized current rows are
 * removed on boot; startup restores within the 16 MiB memory budget.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-tail-fallback-'));
const projectsDir = path.join(root, 'claude', 'projects');
const projectPath = path.join(root, 'proj-a');
const hiddenPath = path.join(root, 'proj-hidden');
const configFile = path.join(root, 'config.json');
const stateDir = path.join(root, 'state');
const dataDir = path.join(root, 'data');
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_DATA_DIR = dataDir;
process.env.HERMIT_CONFIG_FILE = configFile;
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
process.env.HERMIT_TOKEN = 'tail--fawozemv-jvg';
fs.mkdirSync(projectsDir, { recursive: true });
fs.mkdirSync(projectPath, { recursive: true });
fs.mkdirSync(hiddenPath, { recursive: true });
fs.mkdirSync(stateDir, { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });

const readModel = await import('./index.js');
await import('../claude/backend.js');
const model = await import('./model.js');
const { getSnapshot } = model;
const { READ_MODEL_FILE, READ_MODEL_VERSION } = await import('./persist.js');
const { READ_MODEL_DB_FILE, STORE_SCHEMA_VERSION, ReadModelSqliteStore } = await import('./store.js');
const { fetchSessionTail } = await import('../transcript/tail-service.js');
const { TAIL_METADATA_MAX_BYTES } = await import('../transcript/tail-projection.js');
const { projectIdFor } = await import('../claude/project-id.js');
const { apiRouter } = await import('../http/api.js');
const { PromptStore } = await import('../agent/system-prompts.js');
const { getDetailVersions, transcriptVersionInputs, versionIdentityFor, TAIL_PROJECTION_SCHEMA_VERSION } = await import(
  '../transcript/detail-version.js'
);
const {
  __flushReadModelPersistForTests,
  __resetReadModelForTests,
  __setReadModelForTests,
  __setTailMetaLoadGateForTests,
  __setTailPassPausedForTests,
  clearModelTail,
  ensureModelTail,
  loadModelTail,
  modelTailVersion,
  notifySessionsChanged,
  promoteModelTail,
  readModelStatus,
  readModelStoreDiagnostics,
  readModelTail,
  readModelTailDiagnostics,
  readModelTailMeta,
  shutdownReadModel,
  startReadModel,
  storeModelTailMeta,
} = readModel;
const { boundedTailInPool, cancelTailSession, shutdownScanPool } = await import('../costs/worker-pool.js');

function removeStoreFiles(): void {
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${READ_MODEL_DB_FILE}${suffix}`, { force: true });
}

test.after(async () => {
  model.__setLayoutBuildHookForTests(null);
  await shutdownReadModel();
  fs.rmSync(root, { recursive: true, force: true });
});

function writeConfig(hidden = false): void {
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      projects: [
        { path: projectPath, name: 'A', addedAt: '2026-01-01T00:00:00.000Z' },
        ...(hidden ? [{ path: hiddenPath, name: 'Hidden', addedAt: '2026-01-01T00:00:00.000Z' }] : []),
      ],
      projectVisibility: 'manual',
      hiddenProjects: hidden ? [hiddenPath] : [],
    }),
  );
}

function summary(id: string, pathValue = projectPath): SessionSummary {
  return {
    id,
    projectId: projectIdFor(pathValue),
    projectPath: pathValue,
    title: id,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    messageCount: 4,
    model: 'claude-sonnet-5-5',
    permissionMode: null,
    costUsd: null,
    size: 1024,
  };
}

function transcript(id: string, turns: number, options: { lastPrompt?: boolean; projectPath?: string } = {}): string {
  const projectValue = options.projectPath ?? projectPath;
  const dir = path.join(projectsDir, `-tmp-${path.basename(projectValue)}`);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  const rows: unknown[] = [];
  let parent: string | null = null;
  for (let i = 0; i < turns; i += 1) {
    const u = `${id.slice(0, 8)}-${String(i).padStart(4, '0')}-${'a'.repeat(24)}`;
    const a = `assistant-${i}`;
    const pad = options.lastPrompt === false ? 'q'.repeat(2048) : '';
    rows.push({
      type: 'user',
      sessionId: id,
      cwd: projectValue,
      uuid: u,
      ...(parent ? { parentUuid: parent } : {}),
      timestamp: `2026-01-01T00:${String(Math.floor(i / 60) % 60).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
      message: { role: 'user', content: `question ${i} ${pad}` },
    });
    rows.push({
      type: 'assistant',
      sessionId: id,
      cwd: projectValue,
      uuid: a,
      parentUuid: u,
      timestamp: `2026-01-01T01:${String(Math.floor(i / 60) % 60).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
      message: {
        id: `m${i}`,
        role: 'assistant',
        model: 'claude-sonnet-5-5',
        content: [{ type: 'text', text: `answer ${i} ${options.lastPrompt === false ? 'r'.repeat(6144) : ''}` }],
      },
    });
    if (options.lastPrompt !== false) {
      rows.push({ type: 'last-prompt', sessionId: id, lastPrompt: 'x', leafUuid: a });
    }
    parent = a;
  }
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return file;
}

async function waitFor(predicate: () => boolean, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function freshCorpus(hidden = false): Promise<void> {
  await shutdownReadModel();
  __resetReadModelForTests();
  fs.rmSync(READ_MODEL_FILE, { force: true });
  removeStoreFiles();
  fs.rmSync(projectsDir, { recursive: true, force: true });
  fs.mkdirSync(projectsDir, { recursive: true });
  writeConfig(hidden);
}

async function waitReady(): Promise<void> {
  await waitFor(() => {
    const status = readModelStatus();
    return status.ready && !status.building && !status.textBuilding;
  });
}

async function waitTail(id: string): Promise<void> {
  await waitFor(() => Boolean(getSnapshot().sessions.get(id)?.tail));
}

function queryRows<T>(sql: string, ...params: Array<string | number>): T[] {
  const db = new DatabaseSync(READ_MODEL_DB_FILE, { readOnly: true });
  try {
    return db.prepare(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

const LEGACY_DDL = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT, WITHOUT ROWID;
CREATE TABLE sessions (
  id TEXT PRIMARY KEY, backend TEXT NOT NULL, file TEXT NOT NULL, key TEXT NOT NULL,
  parser_version INTEGER NOT NULL, summary_json TEXT NOT NULL, substantive INTEGER NOT NULL,
  has_units INTEGER NOT NULL, units_truncated INTEGER, units_dropped INTEGER
) STRICT, WITHOUT ROWID;
CREATE TABLE units (
  session_id TEXT NOT NULL, position INTEGER NOT NULL, id TEXT NOT NULL, item_id TEXT NOT NULL,
  role TEXT NOT NULL, timestamp TEXT, turn_id TEXT, text TEXT NOT NULL,
  PRIMARY KEY (session_id, position), FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
) STRICT;
CREATE TABLE ignored (
  id TEXT PRIMARY KEY, key TEXT NOT NULL, file TEXT NOT NULL, backend TEXT NOT NULL, parser_version INTEGER NOT NULL
) STRICT, WITHOUT ROWID;
CREATE TABLE discovered_paths (path TEXT PRIMARY KEY) STRICT, WITHOUT ROWID;
CREATE TABLE session_tails (
  session_id TEXT PRIMARY KEY, meta_version TEXT NOT NULL, content_order_json TEXT NOT NULL,
  tail_json TEXT NOT NULL, tail_bytes INTEGER NOT NULL, updated_at INTEGER NOT NULL
) STRICT, WITHOUT ROWID;
CREATE TABLE session_tail_meta (
  session_id TEXT NOT NULL, meta_version TEXT NOT NULL, chunk INTEGER NOT NULL, data TEXT NOT NULL,
  bytes INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (session_id, meta_version, chunk)
) STRICT, WITHOUT ROWID;
CREATE INDEX idx_session_tails_updated ON session_tails(updated_at);
CREATE INDEX idx_session_tail_meta_updated ON session_tail_meta(updated_at);
`;

function seedDatabase(
  version: number,
  rows: {
    sessions: Array<{ id: string; file: string; summary: SessionSummary; parserVersion?: number }>;
    tails: Array<{
      id: string;
      metaVersion: string;
      order: unknown;
      tailJson: string;
      tailBytes?: number;
      updatedAt?: number;
      meta?: string;
    }>;
  },
): void {
  removeStoreFiles();
  const db = new DatabaseSync(READ_MODEL_DB_FILE);
  try {
    if (version === STORE_SCHEMA_VERSION) {
      db.exec(`
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT, WITHOUT ROWID;
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY, backend TEXT NOT NULL, file TEXT NOT NULL, key TEXT NOT NULL,
          parser_version INTEGER NOT NULL, summary_json TEXT NOT NULL, substantive INTEGER NOT NULL,
          has_units INTEGER NOT NULL, units_truncated INTEGER, units_dropped INTEGER
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE units (
          session_id TEXT NOT NULL, position INTEGER NOT NULL, id TEXT NOT NULL, item_id TEXT NOT NULL,
          role TEXT NOT NULL, timestamp TEXT, turn_id TEXT, text TEXT NOT NULL,
          PRIMARY KEY (session_id, position), FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
        ) STRICT;
        CREATE TABLE ignored (
          id TEXT PRIMARY KEY, key TEXT NOT NULL, file TEXT NOT NULL, backend TEXT NOT NULL, parser_version INTEGER NOT NULL
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE discovered_paths (path TEXT PRIMARY KEY) STRICT, WITHOUT ROWID;
        CREATE TABLE session_tails (
          session_id TEXT PRIMARY KEY, meta_version TEXT NOT NULL, content_order_json TEXT NOT NULL,
          tail_data BLOB NOT NULL, tail_bytes INTEGER NOT NULL, updated_at INTEGER NOT NULL
        ) STRICT, WITHOUT ROWID;
        CREATE TABLE session_tail_meta (
          session_id TEXT NOT NULL, meta_version TEXT NOT NULL, chunk INTEGER NOT NULL, data TEXT NOT NULL,
          bytes INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (session_id, meta_version, chunk)
        ) STRICT, WITHOUT ROWID;
        CREATE INDEX idx_session_tails_updated ON session_tails(updated_at);
        CREATE INDEX idx_session_tail_meta_updated ON session_tail_meta(updated_at);
      `);
    } else {
      db.exec(LEGACY_DDL);
    }
    db.exec(`PRAGMA user_version = ${version}`);
    const insertMeta = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)');
    insertMeta.run('read_model_version', String(READ_MODEL_VERSION));
    insertMeta.run('built_at', '2026-01-01T00:00:00.000Z');
    const insertSession = db.prepare(`
      INSERT INTO sessions (id, backend, file, key, parser_version, summary_json, substantive, has_units, units_truncated, units_dropped)
      VALUES (?, 'claude-code', ?, ?, ?, ?, 1, 1, NULL, NULL)
    `);
    for (const session of rows.sessions) {
      const stat = fs.statSync(session.file);
      insertSession.run(
        session.id,
        session.file,
        `${stat.mtimeMs}:${stat.size}`,
        session.parserVersion ?? 6,
        JSON.stringify(session.summary),
      );
    }
    const currentSchema = version === STORE_SCHEMA_VERSION;
    const insertTail = db.prepare(
      currentSchema
        ? `INSERT INTO session_tails (session_id, meta_version, content_order_json, tail_data, tail_bytes, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        : `INSERT INTO session_tails (session_id, meta_version, content_order_json, tail_json, tail_bytes, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const tail of rows.tails) {
      const stored = currentSchema
        ? tail.tailJson.startsWith('{broken')
          ? Buffer.from(tail.tailJson, 'utf8')
          : zstdCompressSync(Buffer.from(tail.tailJson, 'utf8'))
        : tail.tailJson;
      insertTail.run(
        tail.id,
        tail.metaVersion,
        JSON.stringify(tail.order),
        stored,
        tail.tailBytes ?? Buffer.byteLength(tail.tailJson),
        tail.updatedAt ?? 1,
      );
      if (tail.meta !== undefined) {
        db.prepare(
          'INSERT INTO session_tail_meta (session_id, meta_version, chunk, data, bytes, updated_at) VALUES (?, ?, 0, ?, ?, ?)',
        ).run(tail.id, tail.metaVersion, tail.meta, Buffer.byteLength(tail.meta), tail.updatedAt ?? 1);
      }
    }
  } finally {
    db.close();
  }
}

function staticBytesOf(tail: Record<string, unknown>): number {
  tail.staticBytes = 0;
  let bytes = Buffer.byteLength(JSON.stringify({ ...tail, staticBytes: 0 }));
  for (;;) {
    tail.staticBytes = bytes;
    const next = Buffer.byteLength(JSON.stringify(tail));
    if (next === bytes) return bytes;
    bytes = next;
  }
}

test('an evicted projection reloads from SQLite without a full parse', async () => {
  await freshCorpus();
  writeConfig();
  transcript('tail-reload', 4);
  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  await waitTail('tail-reload');
  await __flushReadModelPersistForTests();
  const stored = readModelStoreDiagnostics().stats;
  assert.ok((stored?.tailStoredRows ?? 0) >= 1);
  assert.ok((stored?.tailStoredBytes ?? 0) > 0);

  const before = readModelTailDiagnostics().metrics;
  const session = getSnapshot().sessions.get('tail-reload');
  assert.ok(session?.tail);
  delete session.tail;
  delete session.tailUsedAt;

  const loaded = await loadModelTail('tail-reload');
  assert.ok(loaded);
  const after = readModelTailDiagnostics().metrics;
  assert.equal(after.sqliteTailLoads, before.sqliteTailLoads + 1);
  assert.equal(after.fullIndexParses, before.fullIndexParses);
});

test('a missing projection is rebuilt by the bounded tail read without full parse', async () => {
  await freshCorpus();
  writeConfig();
  transcript('tail-missing', 4);
  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  await waitTail('tail-missing');
  await __flushReadModelPersistForTests();
  clearModelTail('tail-missing');
  await __flushReadModelPersistForTests();
  assert.equal(getSnapshot().sessions.get('tail-missing')?.tail, undefined);

  const before = readModelTailDiagnostics().metrics;
  const outcome = await ensureModelTail('tail-missing');
  assert.deepEqual(outcome, { status: 'ready' });
  const after = readModelTailDiagnostics().metrics;
  assert.ok(after.boundedReads >= before.boundedReads + 1);
  assert.ok(after.boundedOk >= before.boundedOk + 1);
  assert.equal(after.fullIndexParses, before.fullIndexParses);
  assert.ok(getSnapshot().sessions.get('tail-missing')?.tail);
});

test('a stale persisted projection is dropped and rebuilt from the bounded suffix', async () => {
  await freshCorpus();
  writeConfig();
  const file = transcript('tail-stale', 3);
  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  await waitTail('tail-stale');
  await __flushReadModelPersistForTests();

  const session = getSnapshot().sessions.get('tail-stale');
  assert.ok(session?.tail);
  delete session.tail;
  delete session.tailUsedAt;
  fs.appendFileSync(
    file,
    `${JSON.stringify({
      type: 'user',
      sessionId: 'tail-stale',
      cwd: projectPath,
      uuid: 'u-new',
      parentUuid: 'assistant-2',
      timestamp: '2026-01-02T00:00:00.000Z',
      message: { role: 'user', content: 'newer question' },
    })}\n`,
  );

  const before = readModelTailDiagnostics().metrics;
  const stale = await loadModelTail('tail-stale');
  assert.equal(stale, null);
  const afterDrop = readModelTailDiagnostics().metrics;
  assert.equal(afterDrop.staleTailDrops, before.staleTailDrops + 1);
  assert.equal(getSnapshot().sessions.get('tail-stale')?.tail, undefined);

  const outcome = await ensureModelTail('tail-stale');
  assert.deepEqual(outcome, { status: 'ready' });
  const after = readModelTailDiagnostics().metrics;
  assert.ok(after.boundedReads >= before.boundedReads + 1);
  assert.equal(after.fullIndexParses, before.fullIndexParses);
  assert.ok(getSnapshot().sessions.get('tail-stale')?.tail);
});

test('an uncertified bounded suffix falls back to a full parse and still publishes the tail', async () => {
  await freshCorpus();
  writeConfig();
  const file = transcript('tail-uncertified', 500, { lastPrompt: false });
  assert.ok(fs.statSync(file).size > 4 * 1024 * 1024);
  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  await waitTail('tail-uncertified');
  await __flushReadModelPersistForTests();
  clearModelTail('tail-uncertified');
  await __flushReadModelPersistForTests();
  assert.equal(getSnapshot().sessions.get('tail-uncertified')?.tail, undefined);

  const before = readModelTailDiagnostics().metrics;
  const outcome = await ensureModelTail('tail-uncertified', { background: true });
  assert.deepEqual(outcome, { status: 'ready' });
  const after = readModelTailDiagnostics().metrics;
  assert.ok(after.boundedReads >= before.boundedReads + 1);
  assert.ok(after.boundedUncertified >= before.boundedUncertified + 1);
  assert.ok(after.boundedFallbacks >= before.boundedFallbacks + 1);
  assert.ok(after.fullIndexParses >= before.fullIndexParses + 1);
  assert.ok(getSnapshot().sessions.get('tail-uncertified')?.tail);
});

test('tail frames overlay dynamic summary fields and stale task status without re-parsing', async () => {
  await freshCorpus();
  writeConfig();
  transcript('tail-dynamic', 3);
  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  await waitTail('tail-dynamic');
  const session = getSnapshot().sessions.get('tail-dynamic');
  assert.ok(session);
  const before = readModelTailDiagnostics().metrics;
  const result = await fetchSessionTail('tail-dynamic', {
    acceptMetadataPartial: true,
    snapshot: {
      state: { permissionMode: 'plan', planBaseMode: 'default', bypassAvailable: true },
      external: null,
      run: {
        isWorking: false,
        isRunning: false,
        runStartedAt: null,
        sessionActivity: null,
        taskSnapshot: null,
      },
      promptBinding: null,
      liveActivity: null,
      taskInventory: {
        updatedAt: '2026-01-01T00:00:00.000Z',
        tasks: [
          {
            taskId: 'bg-1',
            taskType: 'local_agent',
            description: 'background',
            status: 'running',
            startedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      },
      projectionListed: true,
      originSummary: null,
      live: false,
      ownerStartedAt: null,
      recordedBackend: 'claude-code',
    },
  });
  assert.equal(result.kind, 'tail');
  if (result.kind !== 'tail') return;
  assert.equal(result.frame.tail.summary?.permissionMode, 'plan');
  assert.equal(result.frame.tail.summary?.planBaseMode, 'default');
  assert.equal(result.frame.tail.summary?.bypassAvailable, true);
  assert.equal(result.frame.tail.tasksStale, true);
  assert.equal(result.frame.tail.tasks?.[0]?.status, 'unknown');
  const after = readModelTailDiagnostics().metrics;
  assert.equal(after.fullIndexParses, before.fullIndexParses);
});

test('P1-1: stored tail keeps fitted partial metadata and exact bytes until metadata=complete fills session_tail_meta', async () => {
  await freshCorpus();
  const id = 'tail-store-partial';
  const file = transcript(id, 500);
  assert.ok(file);
  startReadModel({ notifySessionsChanged: () => {} });
  try {
    await waitReady();
    await waitFor(() => Boolean(readModelTail(id)));
    await __flushReadModelPersistForTests();

    const view = readModelTail(id);
    assert.ok(view);
    const tail = view.tail as unknown as Record<string, unknown>;
    assert.equal('turnIds' in tail, false);
    assert.equal(tail.metadataPartial, true);
    assert.equal(tail.metadataComplete, false);
    const omittedTurns = (tail.metadataOmitted as { turns?: number } | undefined)?.turns;
    assert.ok(omittedTurns !== undefined && omittedTurns > 0);
    assert.equal(typeof tail.turnIdDigests, 'string');
    assert.equal(tail.turnIdsComplete, true);
    assert.equal(tail.staticBytes, Buffer.byteLength(JSON.stringify(tail)));
    assert.ok((tail.staticBytes as number) <= 704 * 1024);
    const fittedTurns = tail.turns as TurnInfo[] | undefined;
    assert.ok(fittedTurns && fittedTurns.length > 0 && fittedTurns.length < 500);

    const rows = queryRows<{ tail_data: Uint8Array; tail_bytes: number }>(
      'SELECT tail_data, tail_bytes FROM session_tails WHERE session_id = ?',
      id,
    );
    assert.equal(rows.length, 1);
    assert.ok(rows[0]!.tail_data instanceof Uint8Array);
    assert.ok(rows[0]!.tail_data.byteLength < rows[0]!.tail_bytes, 'tail_data stores compressed bytes');
    const storedJson = zstdDecompressSync(rows[0]!.tail_data).toString('utf8');
    const stored = JSON.parse(storedJson) as Record<string, unknown>;
    assert.equal(rows[0]!.tail_bytes, stored.staticBytes);
    assert.equal(rows[0]!.tail_bytes, Buffer.byteLength(storedJson));
    assert.equal(stored.staticBytes, tail.staticBytes);
    assert.equal('turnIds' in stored, false);
    const storedTurns = (stored.turns as TurnInfo[] | undefined)?.length;
    assert.ok(storedTurns !== undefined && storedTurns < 500);
    assert.equal(
      queryRows<{ count: number }>('SELECT COUNT(*) AS count FROM session_tail_meta WHERE session_id = ?', id)[0]!
        .count,
      0,
    );
    assert.equal(readModelStoreDiagnostics().stats?.tailMetaStoredRows ?? 0, 0);

    const fullTurns: TurnInfo[] = Array.from({ length: 500 }, (_, i) => ({
      id: `full-${String(i).padStart(4, '0')}-${'z'.repeat(36)}`,
      startedAt: null,
      endedAt: null,
      source: 'span',
    }));
    const fakePool = {
      detail: async (input: { sessionId: string }) => ({
        summary: model.listedSessionSummary(input.sessionId) ?? summary(input.sessionId),
        items: view.tail.items as Item[],
        turns: fullTurns,
        branches: [],
      }),
    };
    const transcriptSource = {
      listSessions: () => model.listSessions(),
      listedSummary: (sessionId: string) => model.listedSessionSummary(sessionId),
      getSession: () => {
        throw new Error('main-thread parse must not run on the metadata completion path');
      },
      hasSession: (sessionId: string) => model.hasSession(sessionId),
      transcriptFile: (sessionId: string) => model.sessionFilePath(sessionId),
      sessionsForProject: (pathValue: string) =>
        model.listSessions().filter((session) => session.projectPath === pathValue),
      projectIdFor,
      projectPathFromId: () => null,
      listProjects: () => [],
      knownProjectPaths: () => new Set([projectPath]),
    };
    const deps = {
      runManager: {
        isWorking: () => false,
        isRunning: () => false,
        sessionActivity: () => null,
        taskSnapshot: () => null,
        runStartedAt: () => null,
        refreshTasks: async () => null,
      },
      transcript: transcriptSource,
      prompts: new PromptStore(),
      broadcast: () => {},
      notifySessionsChanged: () => {},
      runtime: {},
      rotateAccessToken: async () => ({ token: '' }),
      revokeDevice: () => null,
      refreshPublicMode: async () => {},
      interactivePool: fakePool,
    };
    const app = express();
    app.use(express.json());
    app.use('/api', apiRouter(deps as unknown as Parameters<typeof apiRouter>[0]));
    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    try {
      const res = await fetch(
        `${base}/sessions/${id}?metadata=complete&version=${encodeURIComponent(view.metaVersion)}`,
      );
      assert.equal(res.status, 200);
      const body = (await res.json()) as {
        metaVersion: string;
        metadataComplete: boolean;
        turns?: TurnInfo[];
      };
      assert.equal(body.metaVersion, view.metaVersion);
      assert.equal(body.metadataComplete, true);
      assert.equal(body.turns?.length, 500);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    await __flushReadModelPersistForTests();
    const metaRows = queryRows<{ chunk: number; data: string }>(
      'SELECT chunk, data FROM session_tail_meta WHERE session_id = ? ORDER BY chunk',
      id,
    );
    assert.ok(metaRows.length > 0);
    const fullMeta = JSON.parse(metaRows.map((row) => row.data).join('')) as { turns?: TurnInfo[] };
    assert.equal(fullMeta.turns?.length, 500);
    const afterRows = queryRows<{ tail_data: Uint8Array }>(
      'SELECT tail_data FROM session_tails WHERE session_id = ?',
      id,
    );
    assert.equal(afterRows.length, 1);
    const afterTail = JSON.parse(zstdDecompressSync(afterRows[0]!.tail_data).toString('utf8')) as {
      turns?: TurnInfo[];
    };
    assert.ok((afterTail.turns?.length ?? 0) < 500, 'session_tails must stay partial after completion');

    const frame = await fetchSessionTail(id, { acceptMetadataPartial: true });
    assert.equal(frame.kind, 'tail');
    if (frame.kind !== 'tail') return;
    assert.equal(frame.frame.metadataComplete, true);
    assert.equal(frame.frame.metadataPartial, undefined);
    assert.equal(frame.frame.tail.turns?.length, 500);
    assert.ok(JSON.stringify(frame.frame).includes('turnIdsComplete') === false);
    assert.ok(JSON.stringify(frame.frame).includes('turnIdDigests') === false);
  } finally {
    await shutdownReadModel();
  }
});

test('P1-1: session_tail_meta chunks keep surrogate pairs intact across the 128 KiB boundary', () => {
  const dbPath = path.join(root, 'tail-meta-surrogate.sqlite');
  const id = 'tail-meta-surrogate';
  const metaVersion = 'meta-surrogate-v1';
  const chunkChars = 128 * 1024;
  const prefix = '{"branches":[{"preview":"';
  const emojiIndex = chunkChars - 1;
  const preview = `${'a'.repeat(emojiIndex - prefix.length)}😀${'b'.repeat(200)}`;
  const meta = { branches: [{ preview }] };
  const metaJson = JSON.stringify(meta);
  assert.equal(metaJson.charCodeAt(emojiIndex), 0xd83d, 'fixture must place a high surrogate at the chunk boundary');
  assert.ok(metaJson.length > chunkChars);
  assert.ok(Buffer.byteLength(metaJson) <= 1024 * 1024);

  const store = new ReadModelSqliteStore(dbPath);
  store.open();
  try {
    store.applyBatch({
      sessions: [],
      tailMetas: [{ id, metaVersion, meta }],
    });
  } finally {
    store.close();
  }

  const raw = new DatabaseSync(dbPath);
  try {
    const rows = raw
      .prepare(
        'SELECT chunk, data, bytes FROM session_tail_meta WHERE session_id = ? AND meta_version = ? ORDER BY chunk',
      )
      .all(id, metaVersion) as Array<{ chunk: number; data: string; bytes: number }>;
    assert.ok(rows.length >= 2);
    for (const row of rows) {
      assert.ok(row.data.length <= chunkChars, 'each chunk stays within the 128 KiB code-unit bound');
      assert.equal(row.bytes, Buffer.byteLength(row.data), 'chunk byte count matches stored data');
    }
    assert.equal(rows.map((row) => row.data).join(''), metaJson, 'stored chunks reassemble the exact JSON');
  } finally {
    raw.close();
  }

  const reopened = new ReadModelSqliteStore(dbPath);
  reopened.open();
  try {
    const read = reopened.readTailMeta(id, metaVersion);
    assert.ok(read, 'reopened store must read the persisted metadata');
    assert.equal((read.branches?.[0] as { preview?: string } | undefined)?.preview, preview);
    assert.deepEqual(read, meta);
  } finally {
    reopened.close();
  }
});

test('P1-1: old schema tail/meta rows, including hidden and orphan rows, are cleared on open while sessions remain', async () => {
  await freshCorpus(true);
  const id = 'legacy-hidden';
  const file = transcript(id, 4, { projectPath: hiddenPath });
  const legacyTail = {
    schemaVersion: 1,
    summary: summary(id, hiddenPath),
    items: [{ id: 'item-1', kind: 'user', text: 'old', timestamp: null }],
    turns: [],
    branches: [],
    turnIds: ['t1'],
    hasMoreBefore: false,
    before: null,
    updatedItemsComplete: true,
    ringTruncated: false,
    visibleCount: 1,
    staticBytes: 100,
    ringRows: 1,
  };
  seedDatabase(3, {
    sessions: [{ id, file, summary: summary(id, hiddenPath) }],
    tails: [
      {
        id,
        metaVersion: 'legacy-meta',
        order: { epoch: 'legacy-epoch', ms: 1, seq: 1 },
        tailJson: JSON.stringify(legacyTail),
        meta: JSON.stringify({ turns: [{ id: 't1' }] }),
      },
      {
        id: 'orphan-session',
        metaVersion: 'orphan-meta',
        order: { epoch: 'legacy-epoch', ms: 1, seq: 2 },
        tailJson: JSON.stringify(legacyTail),
        meta: JSON.stringify({ turns: [] }),
      },
    ],
  });

  startReadModel({ notifySessionsChanged: () => {} });
  try {
    await waitReady();
    await __flushReadModelPersistForTests();
    assert.equal(
      queryRows<{ count: number }>('SELECT COUNT(*) AS count FROM session_tails')[0]!.count,
      0,
      'legacy tail rows must be removed by the schema migration',
    );
    assert.equal(
      queryRows<{ count: number }>('SELECT COUNT(*) AS count FROM session_tail_meta')[0]!.count,
      0,
      'legacy metadata rows must be removed by the schema migration',
    );
    assert.equal(
      queryRows<{ count: number }>('SELECT COUNT(*) AS count FROM sessions WHERE id = ?', id)[0]!.count,
      1,
      'migration keeps the session projection',
    );
  } finally {
    await shutdownReadModel();
  }
});

test('P1-1: current-schema corrupt and oversized tail rows with metadata are removed on boot', async () => {
  await freshCorpus(false);
  const ids = ['corrupt-json', 'corrupt-meta', 'corrupt-bytes'];
  const files = ids.map((id) => transcript(id, 2, { projectPath }));
  const versions = ids.map((id, index) => ({
    metaVersion: versionIdentityFor(
      transcriptVersionInputs({ file: files[index]!, sessionId: id, parserVersion: 6, turnDurations: {} }),
    ).metaVersion,
    order: getDetailVersions().nextStateOrder(),
  }));
  const bigTurns = Array.from({ length: 500 }, (_, i) => ({
    id: `meta-${i}-${'m'.repeat(120)}`,
    startedAt: null,
    endedAt: null,
    source: 'span',
  }));
  const makeTail = (id: string, overrides: Record<string, unknown> = {}) => {
    const tail: Record<string, unknown> = {
      schemaVersion: TAIL_PROJECTION_SCHEMA_VERSION,
      summary: summary(id, hiddenPath),
      items: [],
      metadataComplete: false,
      metadataPartial: true,
      branches: [],
      hasMoreBefore: false,
      before: null,
      updatedItemsComplete: true,
      turnIdDigests: '',
      turnIdsComplete: true,
      ringTruncated: false,
      visibleCount: 0,
      ringRows: 0,
      staticBytes: 0,
      ...overrides,
    };
    staticBytesOf(tail);
    return tail;
  };
  const metaTail = makeTail('corrupt-meta', { turns: bigTurns, metadataOmitted: { turns: 0 } });
  const bytesTail = makeTail('corrupt-bytes');
  bytesTail.staticBytes = (bytesTail.staticBytes as number) - 1;
  seedDatabase(STORE_SCHEMA_VERSION, {
    sessions: ids.map((id, index) => ({ id, file: files[index]!, summary: summary(id, projectPath) })),
    tails: [
      {
        id: 'corrupt-json',
        metaVersion: versions[0]!.metaVersion,
        order: versions[0]!.order,
        tailJson: '{broken',
        tailBytes: 7,
        meta: JSON.stringify({ turns: [] }),
      },
      {
        id: 'corrupt-meta',
        metaVersion: versions[1]!.metaVersion,
        order: versions[1]!.order,
        tailJson: JSON.stringify(metaTail),
        meta: JSON.stringify({ turns: [] }),
      },
      {
        id: 'corrupt-bytes',
        metaVersion: versions[2]!.metaVersion,
        order: versions[2]!.order,
        tailJson: JSON.stringify(bytesTail),
        meta: JSON.stringify({ turns: [] }),
      },
    ],
  });

  startReadModel({ notifySessionsChanged: () => {} });
  try {
    await waitReady();
    await __flushReadModelPersistForTests();
    const remaining = queryRows<{ session_id: string; tail_data: Uint8Array; tail_bytes: number }>(
      `SELECT session_id, tail_data, tail_bytes FROM session_tails WHERE session_id IN (${ids.map(() => '?').join(',')})`,
      ...ids,
    );
    for (const row of remaining) {
      const storedJson = zstdDecompressSync(row.tail_data).toString('utf8');
      assert.equal(Buffer.byteLength(storedJson), row.tail_bytes, `${row.session_id} row bytes must match`);
      const stored = JSON.parse(storedJson) as {
        schemaVersion?: number;
        staticBytes?: number;
        items?: unknown;
        turns?: unknown;
        branches?: unknown;
        tasks?: unknown;
        metadataOmitted?: unknown;
      };
      assert.equal(stored.schemaVersion, TAIL_PROJECTION_SCHEMA_VERSION);
      assert.equal(stored.staticBytes, row.tail_bytes);
      assert.ok(Array.isArray(stored.items));
      const metadata = {
        ...(stored.turns ? { turns: stored.turns } : {}),
        ...(stored.branches ? { branches: stored.branches } : {}),
        ...(stored.tasks ? { tasks: stored.tasks } : {}),
        ...(stored.metadataOmitted ? { metadataOmitted: stored.metadataOmitted } : {}),
      };
      assert.ok(
        Buffer.byteLength(JSON.stringify(metadata)) <= TAIL_METADATA_MAX_BYTES,
        `${row.session_id} regenerated row must keep metadata within budget`,
      );
    }
    assert.equal(
      queryRows<{ count: number }>(
        `SELECT COUNT(*) AS count FROM session_tail_meta WHERE session_id IN (${ids.map(() => '?').join(',')})`,
        ...ids,
      )[0]!.count,
      0,
      'metadata for stale tail rows must be deleted with them',
    );
  } finally {
    await shutdownReadModel();
  }
});

test('P1-2: startup restores over-budget current projections within the memory budget and reloads evicted rows from SQLite', async () => {
  await freshCorpus(false);
  const count = 30;
  const baseUpdatedAt = 1_700_000_000_000;
  const sessions: StoreWriteBatch['sessions'] = [];
  const tails: NonNullable<StoreWriteBatch['tails']> = [];
  let seededBytes = 0;
  const fileDir = path.join(projectsDir, '-tmp-proj-a');
  fs.mkdirSync(fileDir, { recursive: true });

  for (let i = 0; i < count; i += 1) {
    const id = `startup-budget-${String(i).padStart(3, '0')}`;
    const file = path.join(fileDir, `${id}.jsonl`);
    fs.writeFileSync(
      file,
      `${JSON.stringify({
        type: 'user',
        sessionId: id,
        cwd: projectPath,
        uuid: `u-${i}`,
        message: { role: 'user', content: `hi ${i}` },
      })}\n`,
    );
    const stat = fs.statSync(file);
    const sessionSummary = summary(id);
    const order = getDetailVersions().nextStateOrder();
    const metaVersion = versionIdentityFor(
      transcriptVersionInputs({ file, sessionId: id, parserVersion: 6, turnDurations: {} }),
    ).metaVersion;
    const item: Item = {
      id: `item-${i}`,
      kind: 'assistant',
      timestamp: null,
      blocks: [{ kind: 'text', text: `${'x'.repeat(600 * 1024)}` }],
    } as unknown as Item;
    const tail: Record<string, unknown> = {
      schemaVersion: TAIL_PROJECTION_SCHEMA_VERSION,
      summary: sessionSummary,
      items: [item],
      metadataComplete: true,
      metadataPartial: false,
      metadataOmitted: undefined,
      branches: [],
      hasMoreBefore: false,
      before: null,
      updatedItemsComplete: true,
      turnIdDigests: '',
      turnIdsComplete: true,
      ringTruncated: false,
      visibleCount: 1,
      ringRows: 1,
      staticBytes: 0,
    };
    const bytes = staticBytesOf(tail);
    seededBytes += bytes;
    // Oldest updated_at is at the end of the insertion order so a boot that
    // stamps restored rows with Date.now() evicts the wrong sessions.
    const updatedAt = baseUpdatedAt + (count - 1 - i) * 1_000;
    sessions.push({
      id,
      record: {
        id,
        backend: 'claude-code',
        file,
        key: `${stat.mtimeMs}:${stat.size}`,
        parserVersion: 6,
        summary: sessionSummary,
        substantive: true,
        units: [],
        tail: tail as never,
        tailMetaVersion: metaVersion,
        tailContentOrder: order,
      },
    });
    tails.push({
      id,
      record: { metaVersion, contentOrder: order, tail: tail as never, updatedAt },
    });
  }
  assert.ok(seededBytes > 16 * 1024 * 1024, 'fixture must exceed the in-memory tail budget');
  assert.ok(seededBytes < 64 * 1024 * 1024, 'fixture must stay within the SQLite tail budget');

  const store = new ReadModelSqliteStore(READ_MODEL_DB_FILE);
  store.open();
  try {
    store.applyBatch({
      sessions,
      tails,
      discoveredPaths: [projectPath],
      builtAt: '2026-01-01T00:00:00.000Z',
    });
  } finally {
    store.close();
  }

  // Keep the background backfill from replacing evicted fixtures with cheap
  // regenerated tails before the restored-state assertions below.
  __setTailPassPausedForTests(true);
  startReadModel({ notifySessionsChanged: () => {} });
  try {
    await waitReady();
    assert.equal(readModelStatus().ready, true);

    const diagnostics = readModelTailDiagnostics();
    assert.ok(
      diagnostics.memoryBytes <= diagnostics.budgets.memoryBytes,
      `memory bytes ${diagnostics.memoryBytes} must fit ${diagnostics.budgets.memoryBytes}`,
    );
    assert.ok(diagnostics.metrics.tailMemoryEvictions >= 1, 'boot must evict over-budget tails from memory');
    assert.ok(diagnostics.memorySessions < count, 'not every persisted projection can remain in memory');

    // Newest updated_at is index 0; oldest is the last inserted row.
    const newest = readModelTail('startup-budget-000');
    assert.ok(newest, 'newest restored projection stays in memory');
    const oldest = readModelTail(`startup-budget-${String(count - 1).padStart(3, '0')}`);
    assert.equal(oldest, null, 'oldest updated_at projection was evicted from memory');

    const beforeLoad = readModelStoreDiagnostics().stats;
    assert.ok(beforeLoad);
    assert.equal(beforeLoad.tailStoredRows, count, 'memory eviction must not delete persisted tails');

    const loadId = `startup-budget-${String(count - 1).padStart(3, '0')}`;
    const loaded = await loadModelTail(loadId);
    assert.ok(loaded, 'evicted projection can be loaded back from SQLite');
    assert.equal(loaded.id, loadId);
    assert.ok(loaded.tail.staticBytes > 500 * 1024);

    const after = readModelTailDiagnostics();
    assert.ok(after.metrics.sqliteTailLoads >= 1, 'SQLite tail load is accounted');
    assert.ok(after.memoryBytes <= after.budgets.memoryBytes, 'reload keeps memory within budget');
    assert.ok(readModelTail(loadId), 'reloaded projection is back in memory');
    const afterLoadStats = readModelStoreDiagnostics().stats;
    assert.ok(afterLoadStats);
    assert.equal(afterLoadStats.tailStoredRows, count, 'reloading and memory eviction keep SQLite rows');
  } finally {
    __setTailPassPausedForTests(false);
    await shutdownReadModel();
  }
});

test('a persisted projection is not served as current after the file changed on disk', async () => {
  await freshCorpus();
  writeConfig();
  const file = transcript('tail-inmemory', 4);
  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  await waitTail('tail-inmemory');
  const session = getSnapshot().sessions.get('tail-inmemory');
  assert.ok(session?.tail);
  const storedMeta = session.tailMetaVersion;
  fs.appendFileSync(
    file,
    `${JSON.stringify({
      type: 'user',
      sessionId: 'tail-inmemory',
      cwd: projectPath,
      uuid: 'u-late',
      parentUuid: 'assistant-3',
      timestamp: '2026-01-02T00:00:00.000Z',
      message: { role: 'user', content: 'newer question' },
    })}\n`,
  );
  // The file identity moved before the watcher reparsed: an interactive open
  // validates the stored metadata snapshot in the tail worker lane and must not
  // serve the stale projection as current.
  const first = await fetchSessionTail('tail-inmemory', { acceptMetadataPartial: true });
  assert.equal(first.kind, 'tail');
  if (first.kind !== 'tail') return;
  assert.notEqual(first.frame.metaVersion, storedMeta);
  assert.notEqual(modelTailVersion('tail-inmemory'), storedMeta);
});

test('a persisted projection that fell behind while stopped is not served first after restart', async () => {
  await freshCorpus();
  writeConfig();
  const file = transcript('tail-restart', 600);
  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  await waitTail('tail-restart');
  const session = getSnapshot().sessions.get('tail-restart');
  assert.ok(session?.tail);
  const storedMeta = session.tailMetaVersion;
  assert.ok(storedMeta);
  await __flushReadModelPersistForTests();
  await shutdownReadModel();

  const rows = [
    {
      type: 'user',
      sessionId: 'tail-restart',
      cwd: projectPath,
      uuid: 'u-restart',
      parentUuid: 'assistant-599',
      timestamp: '2026-01-02T00:00:00.000Z',
      message: { role: 'user', content: 'question after restart' },
    },
    {
      type: 'assistant',
      sessionId: 'tail-restart',
      cwd: projectPath,
      uuid: 'a-restart',
      parentUuid: 'u-restart',
      timestamp: '2026-01-02T00:00:01.000Z',
      message: {
        id: 'm-restart',
        role: 'assistant',
        model: 'claude-sonnet-5-5',
        content: [{ type: 'text', text: 'BRAND-NEW reply after restart' }],
      },
    },
    { type: 'last-prompt', sessionId: 'tail-restart', lastPrompt: 'x', leafUuid: 'a-restart' },
  ];
  fs.appendFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);

  startReadModel({ notifySessionsChanged: () => {} });
  await waitFor(() => Boolean(getSnapshot().sessions.get('tail-restart')), 10_000);
  // Tail reads stay fail-closed while the cold-start layout is pending; wait
  // for the authoritative layout before testing the restored tail version.
  await model.ensureLayoutReady();
  const immediate = readModelTail('tail-restart');
  assert.ok(
    immediate === null || immediate.metaVersion !== storedMeta,
    'the first current tail after boot must not be the stale persisted projection',
  );
  const first = await fetchSessionTail('tail-restart', { acceptMetadataPartial: true });
  assert.equal(first.kind, 'tail');
  if (first.kind !== 'tail') return;
  assert.notEqual(first.frame.metaVersion, storedMeta);
  assert.ok(JSON.stringify(first.frame.tail.items).includes('BRAND-NEW'));
  // Let the boot finish before the next test shuts the model down; cancelling
  // mid-load would leave the stale-row deletion queued for a non-ready store.
  await waitReady();
});

test('a persisted projection matching the current file is restored after restart', async () => {
  await freshCorpus();
  writeConfig();
  transcript('tail-restored', 4);
  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  await waitTail('tail-restored');
  const storedMeta = getSnapshot().sessions.get('tail-restored')?.tailMetaVersion;
  await __flushReadModelPersistForTests();
  await shutdownReadModel();

  startReadModel({ notifySessionsChanged: () => {} });
  await waitFor(() => Boolean(getSnapshot().sessions.get('tail-restored')), 10_000);
  await model.ensureLayoutReady();
  const restored = readModelTail('tail-restored');
  assert.ok(restored);
  assert.equal(restored?.metaVersion, storedMeta);
});

test('T17: active open waits at most 150ms for full metadata, paints partial, then uses cached complete metadata', async () => {
  await freshCorpus();
  writeConfig();
  const id = 'tail-meta-grace';
  transcript(id, 500);
  startReadModel({ notifySessionsChanged: () => {} });
  try {
    await waitReady();
    await waitFor(() => Boolean(readModelTail(id)));
    const view = readModelTail(id);
    assert.ok(view);
    assert.equal(view.tail.metadataPartial, true);
    const metaVersion = view.metaVersion;
    const fullMeta = {
      turns: [{ id: 'full-meta-marker', startedAt: null, endedAt: null, source: 'span' as const }],
      branches: [],
    };
    assert.equal(storeModelTailMeta(id, metaVersion, fullMeta, true), true);
    await __flushReadModelPersistForTests();
    await shutdownReadModel();
    // Drop all in-memory caches while keeping the persisted SQLite row, so the
    // next active frame must resolve metadata from the store.
    __resetReadModelForTests();
    startReadModel({ notifySessionsChanged: () => {} });
    await waitReady();
    await waitFor(() => Boolean(readModelTail(id)), 10_000);
    assert.equal(readModelTailMeta(id, metaVersion), null, 'metadata must start cold in memory');

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    __setTailMetaLoadGateForTests(() => gate);
    try {
      const started = Date.now();
      const pending = fetchSessionTail(id, { acceptMetadataPartial: true, priority: true });
      const outcome = await Promise.race([
        pending,
        new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 1_500)),
      ]);
      const elapsed = Date.now() - started;
      assert.notEqual(outcome, 'timeout', 'active fetch must not hang on metadata');
      if (outcome === 'timeout') return;
      assert.ok(elapsed >= 110, `active fetch should use the grace window, waited ${elapsed}ms`);
      assert.ok(elapsed < 1_000, `active fetch overran the grace bound (${elapsed}ms)`);
      assert.equal(outcome.kind, 'tail');
      if (outcome.kind !== 'tail') return;
      assert.equal(outcome.frame.metadataComplete, false);
      assert.equal(outcome.frame.metadataPartial, true);
      assert.notEqual(outcome.frame.tail.turns?.[0]?.id, 'full-meta-marker');
    } finally {
      release();
      __setTailMetaLoadGateForTests(null);
    }
    await waitFor(() => readModelTailMeta(id, metaVersion) !== null, 5_000);
    const complete = await fetchSessionTail(id, { acceptMetadataPartial: true, priority: true });
    assert.equal(complete.kind, 'tail');
    if (complete.kind !== 'tail') return;
    assert.equal(complete.frame.metadataComplete, true);
    assert.equal(complete.frame.metadataPartial, undefined);
    assert.equal(complete.frame.tail.turns?.[0]?.id, 'full-meta-marker');
  } finally {
    __setTailMetaLoadGateForTests(null);
    await shutdownReadModel();
  }
});

test('T13: a full tail lane yields busy without fallback or failure counters, and retries cleanly', async () => {
  await freshCorpus();
  __setTailPassPausedForTests(true);
  writeConfig();
  const fillFile = transcript('tail-busy-fill', 2);
  const target = 'tail-busy-target';
  transcript(target, 4);
  startReadModel({ notifySessionsChanged: () => {} });
  try {
    await waitReady();
    await waitTail(target);
    clearModelTail(target);
    const fill = Array.from({ length: 66 }, () =>
      boundedTailInPool({ file: fillFile, sessionId: 'tail-busy-fill', priority: true }),
    );
    const before = readModelTailDiagnostics().metrics;
    const outcome = await ensureModelTail(target);
    assert.deepEqual(outcome, { status: 'busy' });
    const after = readModelTailDiagnostics().metrics;
    assert.equal(after.boundedBusy, before.boundedBusy + 1);
    assert.equal(after.boundedFailed, before.boundedFailed);
    assert.equal(after.boundedFallbacks, before.boundedFallbacks);
    assert.equal(after.fullIndexParses, before.fullIndexParses);
    assert.equal(getSnapshot().sessions.get(target)?.tail, undefined);

    cancelTailSession('tail-busy-fill');
    await Promise.allSettled(fill);
    const retry = await ensureModelTail(target);
    assert.deepEqual(retry, { status: 'ready' });
    assert.ok(getSnapshot().sessions.get(target)?.tail);
    const afterRetry = readModelTailDiagnostics().metrics;
    assert.equal(afterRetry.fullIndexParses, before.fullIndexParses);
    assert.equal(afterRetry.boundedFallbacks, before.boundedFallbacks);
    assert.ok(afterRetry.boundedReads >= before.boundedReads + 1);
  } finally {
    __setTailPassPausedForTests(false);
    await shutdownReadModel();
  }
});

test('T14: promoting background tail work replaces the run, cancels its job and preserves the priority entry', async () => {
  await freshCorpus();
  __setTailPassPausedForTests(true);
  writeConfig();
  const id = 'tail-promote';
  transcript(id, 4);
  startReadModel({ notifySessionsChanged: () => {} });
  try {
    await waitReady();
    await waitTail(id);
    clearModelTail(id);
    const before = readModelTailDiagnostics().metrics;
    const background = ensureModelTail(id, { background: true });
    assert.equal(promoteModelTail(id), true, 'a background run is replaced synchronously');
    assert.equal(promoteModelTail(id), false, 'the promoted priority run is already current');
    const joined = ensureModelTail(id);
    const joinedBackground = ensureModelTail(id, { background: true });
    const [backgroundOutcome, readyOutcome, joinedOutcome] = await Promise.all([background, joined, joinedBackground]);
    assert.deepEqual(backgroundOutcome, { status: 'superseded' });
    assert.deepEqual(readyOutcome, { status: 'ready' });
    assert.deepEqual(joinedOutcome, { status: 'ready' });
    assert.ok(getSnapshot().sessions.get(id)?.tail);
    const after = readModelTailDiagnostics().metrics;
    assert.ok(after.boundedCanceled >= before.boundedCanceled + 1, 'the superseded job was canceled');
    assert.equal(after.boundedFailed, before.boundedFailed);
    assert.equal(after.boundedFallbacks, before.boundedFallbacks);
    assert.equal(after.fullIndexParses, before.fullIndexParses);
    assert.equal(after.boundedUncertified, before.boundedUncertified);
    assert.ok(after.boundedReads >= before.boundedReads + 1);

    // After cancellation completes, reopening the same id starts a fresh run.
    clearModelTail(id);
    const reopened = await ensureModelTail(id);
    assert.deepEqual(reopened, { status: 'ready' });
    assert.ok(getSnapshot().sessions.get(id)?.tail);
    assert.ok(readModelTailDiagnostics().metrics.boundedReads >= after.boundedReads + 1);
  } finally {
    __setTailPassPausedForTests(false);
    await shutdownReadModel();
  }
});

test('T13: active priority uncertified suffix skips directly without touching the index lane', async () => {
  await freshCorpus();
  __setTailPassPausedForTests(true);
  writeConfig();
  const id = 'tail-priority-uncertified';
  const file = transcript(id, 500, { lastPrompt: false });
  assert.ok(fs.statSync(file).size > 4 * 1024 * 1024);
  startReadModel({ notifySessionsChanged: () => {} });
  try {
    await waitReady();
    await waitTail(id);
    clearModelTail(id);
    const before = readModelTailDiagnostics().metrics;
    const outcome = await ensureModelTail(id);
    assert.equal(outcome.status, 'unavailable');
    if (outcome.status !== 'unavailable') return;
    assert.equal(outcome.reason, 'uncertified');
    assert.equal(getSnapshot().sessions.get(id)?.tail, undefined);
    const after = readModelTailDiagnostics().metrics;
    assert.equal(after.boundedUncertified, before.boundedUncertified + 1);
    assert.equal(after.boundedUnavailable, before.boundedUnavailable + 1);
    assert.equal(after.boundedFallbacks, before.boundedFallbacks);
    assert.equal(after.fullIndexParses, before.fullIndexParses);
  } finally {
    __setTailPassPausedForTests(false);
    await shutdownReadModel();
  }
});

test('T14: a stale fetch returns the budget skip before starting a tail read', async () => {
  await freshCorpus();
  __setTailPassPausedForTests(true);
  writeConfig();
  const id = 'tail-stale-skip';
  transcript(id, 4);
  startReadModel({ notifySessionsChanged: () => {} });
  try {
    await waitReady();
    await waitTail(id);
    clearModelTail(id);
    const before = readModelTailDiagnostics().metrics;
    const result = await fetchSessionTail(id, {
      acceptMetadataPartial: true,
      priority: true,
      stale: () => true,
    });
    assert.equal(result.kind, 'skip');
    if (result.kind !== 'skip') return;
    assert.equal(result.reason, 'budget');
    assert.equal(result.detail, 'stale');
    const after = readModelTailDiagnostics().metrics;
    assert.equal(after.boundedReads, before.boundedReads);
    assert.equal(after.fullIndexParses, before.fullIndexParses);
  } finally {
    __setTailPassPausedForTests(false);
    await shutdownReadModel();
  }
});

test('T26: tail diagnostics expose the hard budgets and new counters', () => {
  const diagnostics = readModelTailDiagnostics();
  assert.equal(diagnostics.budgets.memoryBytes, 16 * 1024 * 1024);
  assert.equal(diagnostics.budgets.sqliteTailBytes, 64 * 1024 * 1024);
  assert.equal(diagnostics.budgets.projectionBytes, 704 * 1024);
  assert.equal(diagnostics.budgets.frameBytes, 768 * 1024);
  assert.equal(diagnostics.budgets.singleRowBytes, 512 * 1024);
  assert.equal(diagnostics.budgets.metadataBytes, 48 * 1024);
  assert.equal(diagnostics.budgets.desktopWindowLimit, 400);
  assert.equal(diagnostics.budgets.desktopWindowBytes, 384 * 1024);
  assert.equal(diagnostics.budgets.defaultWindowLimit, 80);
  assert.equal(diagnostics.budgets.defaultWindowBytes, 128 * 1024);
  assert.equal(diagnostics.budgets.tailLaneWorkers, 2);
  assert.equal(diagnostics.budgets.tailLaneQueue, 64);
  assert.equal(diagnostics.budgets.watchActiveSlots, 1);
  assert.equal(diagnostics.budgets.watchBackgroundSlots, 2);
  assert.equal(diagnostics.budgets.watchInflightPerConnection, 3);
  assert.equal(diagnostics.budgets.clientSingleSegmentBytes, 12 * 1024 * 1024);
  assert.equal(diagnostics.budgets.clientTotalBytes, 16 * 1024 * 1024);
  assert.equal(diagnostics.budgets.clientMaxSessions, 80);
  for (const key of [
    'boundedCanceled',
    'boundedBusy',
    'boundedUnavailable',
    'windowTrims',
    'windowOversizedLatest',
    'updatedDropped',
  ] as const) {
    assert.equal(typeof diagnostics.metrics[key], 'number', `${key} is exposed`);
  }
});

test('a bounded projection failure does not trigger a full-parse fallback', async () => {
  await freshCorpus();
  // A recent config write is replayed by the macOS watcher after the watch
  // starts; keep any visibility refresh from queuing background passes that
  // would parse the file behind this measurement.
  __setTailPassPausedForTests(true);
  writeConfig();
  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  try {
    const id = 'tail-projection-incomplete';
    const dir = path.join(projectsDir, `-tmp-${path.basename(projectPath)}`);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${id}.jsonl`);
    const rows: unknown[] = [
      {
        type: 'user',
        sessionId: id,
        cwd: projectPath,
        uuid: 'filler-u0',
        timestamp: '2026-01-01T00:00:00.000Z',
        message: { role: 'user', content: 'filler question' },
      },
      {
        type: 'assistant',
        sessionId: id,
        cwd: projectPath,
        uuid: 'filler-a0',
        parentUuid: 'filler-u0',
        timestamp: '2026-01-01T00:00:01.000Z',
        message: {
          id: 'filler-m0',
          role: 'assistant',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'text', text: 'x'.repeat(4_300_000) }],
        },
      },
      {
        type: 'user',
        sessionId: id,
        cwd: projectPath,
        uuid: 'latest-u0',
        timestamp: '2026-01-01T00:01:00.000Z',
        message: { role: 'user', content: 'latest question' },
      },
    ];
    let parent = 'latest-u0';
    for (let i = 0; i < 1600; i += 1) {
      const uuid = `latest-a${i}`;
      rows.push({
        type: 'assistant',
        sessionId: id,
        cwd: projectPath,
        uuid,
        parentUuid: parent,
        timestamp: `2026-01-01T00:${String(Math.floor(i / 60) % 60).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
        message: {
          id: `latest-m${i}`,
          role: 'assistant',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'text', text: `answer ${i}` }],
        },
      });
      parent = uuid;
    }
    rows.push({ type: 'last-prompt', sessionId: id, lastPrompt: 'x', leafUuid: parent });
    fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
    const stat = fs.statSync(file);
    const { parserVersionFor } = await import('../agent/registry.js');
    __setReadModelForTests([
      {
        id,
        backend: 'claude-code',
        file,
        key: `${stat.mtimeMs}:${stat.size}`,
        parserVersion: parserVersionFor('claude-code'),
        summary: summary(id),
        substantive: true,
        // Fresh units keep a replayed config refresh from queuing a text pass.
        units: [],
      },
    ]);
    await model.ensureLayoutReady();
    const before = readModelTailDiagnostics().metrics;
    const outcome = await ensureModelTail(id, { background: true });
    assert.equal(outcome.status, 'unavailable');
    if (outcome.status === 'unavailable') assert.equal(outcome.reason, 'incomplete');
    const after = readModelTailDiagnostics().metrics;
    assert.ok(after.boundedOk >= before.boundedOk + 1, 'the bounded read itself succeeded');
    assert.equal(after.fullIndexParses, before.fullIndexParses, 'a projection failure must not reparse the whole file');
    assert.equal(after.boundedFallbacks, before.boundedFallbacks);
    assert.equal(getSnapshot().sessions.get(id)?.tail, undefined);
  } finally {
    __setTailPassPausedForTests(false);
    await shutdownReadModel();
  }
});

test('tail backfill freshness checks stay O(1) per session without filesystem probes across every session', async () => {
  await freshCorpus();
  writeConfig();
  const count = 16;
  const ids = Array.from({ length: count }, (_, index) => `tail-backfill-${index}`);
  for (const id of ids) transcript(id, 2);
  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  await waitFor(() => ids.every((id) => Boolean(getSnapshot().sessions.get(id)?.tail)));
  for (const id of ids) clearModelTail(id);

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
  mutableFs.statSync = ((pathValue: fs.PathLike, ...rest: unknown[]) => {
    if (inside(pathValue)) probes += 1;
    return (originalStat as (...args: unknown[]) => unknown)(pathValue, ...rest);
  }) as typeof fs.statSync;
  mutableFs.readdirSync = ((pathValue: fs.PathLike, ...rest: unknown[]) => {
    if (inside(pathValue)) probes += 1;
    return (originalReaddir as (...args: unknown[]) => unknown)(pathValue, ...rest);
  }) as typeof fs.readdirSync;
  mutableFs.existsSync = ((pathValue: fs.PathLike) => {
    if (inside(pathValue)) probes += 1;
    return originalExists(pathValue);
  }) as typeof fs.existsSync;
  syncBuiltinESMExports();
  try {
    notifySessionsChanged([], { reparse: false });
    probes = 0;
    await waitFor(() => ids.every((id) => Boolean(getSnapshot().sessions.get(id)?.tail)), 30_000);
    assert.ok(probes <= count * 16, `tail pass issued ${probes} main-thread filesystem probes for ${count} sessions`);
  } finally {
    mutableFs.statSync = originalStat;
    mutableFs.readdirSync = originalReaddir;
    mutableFs.existsSync = originalExists;
    syncBuiltinESMExports();
  }
});

test('transcript file lookup uses the read-model snapshot without rescanning project directories', async () => {
  await freshCorpus();
  writeConfig();
  const id = 'tail-file-snapshot';
  const file = transcript(id, 2);
  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  await waitTail(id);
  const { transcripts } = await import('../agent/registry.js');
  const { syncBuiltinESMExports } = await import('node:module');
  const mutableFs = fs as unknown as { readdirSync: typeof fs.readdirSync };
  const originalReaddir = mutableFs.readdirSync;
  let readdirs = 0;
  mutableFs.readdirSync = ((pathValue: fs.PathLike, ...rest: unknown[]) => {
    if (typeof pathValue === 'string' && pathValue.startsWith(projectsDir)) readdirs += 1;
    return (originalReaddir as (...args: unknown[]) => unknown)(pathValue, ...rest);
  }) as typeof fs.readdirSync;
  syncBuiltinESMExports();
  try {
    assert.ok(transcripts.transcriptFile);
    assert.equal(transcripts.transcriptFile(id), file);
    assert.equal(readdirs, 0, 'a known session must not rescan transcript directories per request');
  } finally {
    mutableFs.readdirSync = originalReaddir;
    syncBuiltinESMExports();
  }
});

test('cold start keeps persisted units and tails fail-closed until the first layout resolves', async () => {
  await freshCorpus();
  writeConfig();
  const id = 'tail-layout-gate';
  transcript(id, 4);
  startReadModel({ notifySessionsChanged: () => {} });
  await waitReady();
  await waitTail(id);
  await __flushReadModelPersistForTests();
  const unitsBefore = getSnapshot().sessions.get(id)?.units?.length ?? 0;
  const tailBefore = getSnapshot().sessions.get(id)?.tail?.staticBytes ?? 0;
  assert.ok(unitsBefore > 0);
  assert.ok(tailBefore > 0);
  await shutdownReadModel();

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  model.__setLayoutBuildHookForTests(() => gate);
  startReadModel({ notifySessionsChanged: () => {} });
  await waitFor(() => Boolean(getSnapshot().sessions.get(id)), 10_000);
  // Before the first layout is authoritative external authorization is
  // fail-closed and loaded search/tail data stays untouched.
  assert.equal(model.layoutStatus(), 'not_ready');
  assert.equal(model.knownProjectPaths().size, 0);
  const during = getSnapshot().sessions.get(id);
  assert.equal(during?.units?.length, unitsBefore);
  assert.equal(during?.tail?.staticBytes, tailBefore);
  assert.equal(
    [...model.searchableSessions()].some((session) => session.id === id),
    true,
  );

  release();
  model.__setLayoutBuildHookForTests(null);
  await waitReady();
  assert.equal(model.layoutStatus(), 'ready');
  assert.equal(model.knownProjectPaths().has(projectPath), true);
  const after = getSnapshot().sessions.get(id);
  assert.equal(after?.units?.length, unitsBefore);
  assert.equal(after?.tail?.staticBytes, tailBefore);
  await shutdownReadModel();
});

test('T13: an active priority worker failure skips without index fallback', async () => {
  await freshCorpus();
  __setTailPassPausedForTests(true);
  writeConfig();
  const id = 'tail-priority-worker-failed';
  transcript(id, 4);
  startReadModel({ notifySessionsChanged: () => {} });
  try {
    await waitReady();
    await waitTail(id);
    clearModelTail(id);
    await shutdownScanPool();
    const before = readModelTailDiagnostics().metrics;
    const outcome = await ensureModelTail(id);
    assert.deepEqual(outcome, { status: 'unavailable', reason: 'parse-failed', detail: 'bounded-worker-failed' });
    assert.equal(getSnapshot().sessions.get(id)?.tail, undefined);
    const after = readModelTailDiagnostics().metrics;
    assert.equal(after.boundedFailed, before.boundedFailed + 1);
    assert.equal(after.boundedUnavailable, before.boundedUnavailable + 1);
    assert.equal(after.boundedFallbacks, before.boundedFallbacks);
    assert.equal(after.fullIndexParses, before.fullIndexParses);
  } finally {
    __setTailPassPausedForTests(false);
    await shutdownReadModel();
  }
});
