import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { SessionSummary } from '@hermit/protocol';
import type { SearchUnit } from '../search/session-search.js';
import type { ReadModelSession, ReadModelSnapshot } from './model.js';
import {
  READ_MODEL_VERSION,
  buildPersisted,
  isUnit,
  parsePersistedPayload,
  parsePersistedText,
  type PersistedIgnored,
} from './persist.js';
import {
  READ_MODEL_DB_FILE,
  STORE_CACHE_SIZE_KIB,
  STORE_MMAP_SIZE_BYTES,
  STORE_SCHEMA_VERSION,
  STORE_WAL_AUTOCHECKPOINT_PAGES,
  STORE_WAL_CHECKPOINT_THRESHOLD_BYTES,
  ReadModelSqliteStore,
  StoreLoadCanceledError,
  loadStoredReadModelSync,
  storeFileSizes,
} from './store.js';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-rm-store-'));
}

function summary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    projectId: 'p',
    projectPath: '/tmp/proj-a',
    title: `Title ${id}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    messageCount: 2,
    model: 'model-x',
    permissionMode: null,
    costUsd: null,
    size: 10,
    goal: null,
    context: null,
    ...overrides,
  };
}

function unit(id: string, text: string): SearchUnit {
  return {
    id: `user:${id}`,
    itemId: id,
    role: 'user',
    timestamp: '2026-01-01T00:00:01.000Z',
    turnId: 'turn-1',
    text,
  };
}

function session(
  id: string,
  options: {
    projectPath?: string;
    parserVersion?: number;
    units?: SearchUnit[];
    unitsTruncated?: boolean;
    unitsDropped?: number;
    backend?: 'claude-code' | 'codex';
    substantive?: boolean;
    key?: string;
    file?: string;
  } = {},
): ReadModelSession {
  const projectPath = options.projectPath ?? '/tmp/proj-a';
  return {
    id,
    backend: options.backend ?? 'claude-code',
    file: options.file ?? `/tmp/${id}.jsonl`,
    key: options.key ?? '1:10',
    parserVersion: options.parserVersion ?? 2,
    summary: summary(id, { projectPath }),
    substantive: options.substantive ?? true,
    ...(options.units !== undefined ? { units: options.units } : {}),
    ...(options.unitsTruncated ? { unitsTruncated: true } : {}),
    ...(options.unitsDropped !== undefined ? { unitsDropped: options.unitsDropped } : {}),
  };
}

test('a fresh store uses WAL, incremental vacuum, small cache/mmap caps and private permissions', () => {
  const root = tmpDir();
  const dbPath = path.join(root, 'state', 'read-model.sqlite');
  const store = new ReadModelSqliteStore(dbPath);
  const opened = store.open();
  assert.equal(opened.status, 'created');
  assert.equal(opened.hasProjection, false);
  const stats = store.stats();
  assert.equal(stats.userVersion, STORE_SCHEMA_VERSION);
  assert.equal(stats.journalMode, 'wal');
  assert.equal(stats.autoVacuum, 2);
  assert.equal(Math.abs(stats.cacheSizeKib), STORE_CACHE_SIZE_KIB);
  assert.equal(stats.mmapSizeBytes, STORE_MMAP_SIZE_BYTES);
  assert.equal(stats.walAutocheckpointPages, STORE_WAL_AUTOCHECKPOINT_PAGES);
  assert.equal(stats.pageSize > 0, true);
  assert.ok(stats.dbBytes > 0);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.dirname(dbPath)).mode & 0o777, 0o700);
    assert.equal(fs.statSync(dbPath).mode & 0o777, 0o600);
  }
  store.applyBatch({
    sessions: [{ id: 's1', record: session('s1', { units: [unit('u1', 'hello')] }) }],
    discoveredPaths: ['/tmp/proj-a'],
    builtAt: '2026-01-01T00:00:00.000Z',
  });
  if (process.platform !== 'win32') {
    for (const suffix of ['', '-wal', '-shm']) {
      const file = `${dbPath}${suffix}`;
      if (fs.existsSync(file)) assert.equal(fs.statSync(file).mode & 0o777, 0o600, suffix || 'db');
    }
  }
  store.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('batches round-trip sessions, units, flags, ignored rows and strip live activity', () => {
  const root = tmpDir();
  const dbPath = path.join(root, 'read-model.sqlite');
  const store = new ReadModelSqliteStore(dbPath);
  store.open();
  const liveSummary = {
    ...summary('live'),
    activity: { kind: 'tool', label: 'Running' },
  } as unknown as SessionSummary;
  const live: ReadModelSession = {
    ...session('live', { units: [unit('u1', 'one'), unit('u2', 'two')], unitsTruncated: true, unitsDropped: 3 }),
    summary: liveSummary,
  };
  const emptyUnits = session('empty-units', { units: [] });
  const plain = session('plain', { projectPath: '/tmp/proj-b' });
  const ignored: PersistedIgnored = {
    key: '9:9',
    file: '/tmp/child.jsonl',
    backend: 'codex',
    parserVersion: 3,
  };
  const first = store.applyBatch({
    sessions: [
      { id: 'live', record: live },
      { id: 'empty-units', record: emptyUnits },
      { id: 'plain', record: plain },
    ],
    ignored: [{ id: 'child', record: ignored }],
    discoveredPaths: ['/tmp/proj-a', '/tmp/proj-b'],
    builtAt: '2026-02-01T00:00:00.000Z',
  });
  assert.equal(first.writes, 1);
  assert.equal(first.sessionsUpserted, 3);
  assert.equal(first.ignoredUpserted, 1);
  assert.ok(first.bytes > 0);
  // Same-size rewrite still counts as a write.
  const second = store.applyBatch({
    sessions: [{ id: 'live', record: live }],
    builtAt: '2026-02-02T00:00:00.000Z',
  });
  assert.equal(second.writes, 1);
  assert.ok(second.bytes > 0);
  store.close();

  const loaded = loadStoredReadModelSync(dbPath);
  assert.ok(loaded);
  assert.equal(loaded.version, READ_MODEL_VERSION);
  assert.equal(loaded.builtAt, '2026-02-02T00:00:00.000Z');
  const liveLoaded = loaded.sessions.get('live');
  assert.ok(liveLoaded);
  assert.equal('activity' in liveLoaded.summary, false);
  assert.equal(liveLoaded.parserVersion, 2);
  assert.equal(liveLoaded.unitsTruncated, true);
  assert.equal(liveLoaded.unitsDropped, 3);
  assert.deepEqual(liveLoaded.units, undefined);
  assert.deepEqual(
    loaded.units.get('live')?.map((item) => item.text),
    ['one', 'two'],
  );
  assert.deepEqual(loaded.units.get('empty-units'), []);
  assert.equal(loaded.units.has('plain'), false);
  assert.deepEqual(loaded.ignored.get('child'), ignored);
  assert.deepEqual([...loaded.discoveredPaths].sort(), ['/tmp/proj-a', '/tmp/proj-b']);

  const reopened = new ReadModelSqliteStore(dbPath);
  assert.equal(reopened.open().status, 'existing');
  const deleted = reopened.applyBatch({
    sessions: [
      { id: 'plain', record: null },
      { id: 'live', record: null },
    ],
    ignored: [{ id: 'child', record: null }],
    discoveredPaths: ['/tmp/proj-a'],
    builtAt: '2026-02-03T00:00:00.000Z',
  });
  assert.equal(deleted.sessionsDeleted, 2);
  assert.equal(deleted.ignoredDeleted, 1);
  reopened.close();
  const afterDelete = loadStoredReadModelSync(dbPath);
  assert.ok(afterDelete);
  assert.equal(afterDelete.sessions.has('plain'), false);
  assert.equal(afterDelete.sessions.has('live'), false);
  assert.equal(afterDelete.units.has('live'), false);
  assert.equal(afterDelete.ignored.has('child'), false);
  assert.equal(afterDelete.sessions.has('empty-units'), true);
  assert.deepEqual([...afterDelete.discoveredPaths], ['/tmp/proj-a']);
  fs.rmSync(root, { recursive: true, force: true });
});

test('agent-role search units survive SQLite and legacy JSON validation', () => {
  const root = tmpDir();
  const dbPath = path.join(root, 'read-model.sqlite');
  const units: SearchUnit[] = [
    unit('u1', 'reader prompt'),
    {
      id: 'agent:p1',
      itemId: 'p1',
      turnId: 'p1',
      role: 'agent',
      timestamp: '2026-01-01T00:00:02.000Z',
      text: 'peer report',
    },
  ];
  assert.equal(isUnit(units[1]), true);
  const record = session('s1', { parserVersion: 5, units });
  const store = new ReadModelSqliteStore(dbPath);
  store.open();
  store.applyBatch({
    sessions: [{ id: 's1', record }],
    discoveredPaths: ['/tmp/proj-a'],
    builtAt: '2026-03-01T00:00:00.000Z',
  });
  store.close();
  const loaded = loadStoredReadModelSync(dbPath);
  assert.deepEqual(loaded?.units.get('s1'), units);

  const payload = buildPersisted({
    sessions: new Map([['s1', record]]),
    discoveredPaths: new Set(['/tmp/proj-a']),
    builtAt: null,
  });
  const parsed = parsePersistedPayload(JSON.parse(JSON.stringify(payload)));
  assert.deepEqual(parsed?.units.get('s1'), units);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a failing row inside a transaction rolls back the whole batch', () => {
  const root = tmpDir();
  const dbPath = path.join(root, 'read-model.sqlite');
  const store = new ReadModelSqliteStore(dbPath);
  store.open();
  store.applyBatch({ sessions: [{ id: 'base', record: session('base') }], builtAt: '2026-03-01T00:00:00.000Z' });
  const raw = new DatabaseSync(dbPath);
  raw.exec(
    `CREATE TRIGGER fail_bad BEFORE INSERT ON sessions WHEN NEW.id = 'bad' BEGIN SELECT RAISE(ABORT, 'boom'); END`,
  );
  raw.close();
  const writesBefore = store.stats().writes;
  assert.throws(() =>
    store.applyBatch({
      sessions: [
        { id: 'good', record: session('good', { units: [unit('u1', 'text')] }) },
        { id: 'bad', record: session('bad') },
      ],
      ignored: [{ id: 'ign', record: { key: '1:1', file: '/tmp/i', backend: 'claude-code', parserVersion: 2 } }],
      builtAt: '2026-03-02T00:00:00.000Z',
    }),
  );
  assert.equal(store.stats().writes, writesBefore);
  // Invalid records are rejected before SQL too.
  assert.throws(() =>
    store.applyBatch({
      sessions: [{ id: 'bad-shape', record: { ...session('bad-shape'), substantive: 'yes' as unknown as boolean } }],
    }),
  );

  const raw2 = new DatabaseSync(dbPath);
  raw2.exec('DROP TRIGGER fail_bad');
  raw2.close();
  store.applyBatch({
    sessions: [
      { id: 'good', record: session('good', { units: [unit('u1', 'text')] }) },
      { id: 'bad', record: session('bad') },
    ],
    builtAt: '2026-03-03T00:00:00.000Z',
  });
  store.close();
  const loaded = loadStoredReadModelSync(dbPath);
  assert.ok(loaded);
  assert.equal(loaded.sessions.has('base'), true);
  assert.equal(loaded.sessions.has('good'), true);
  assert.equal(loaded.sessions.has('bad'), true);
  assert.equal(loaded.units.get('good')?.length, 1);
  assert.equal(loaded.ignored.size, 0);
  assert.equal(loaded.builtAt, '2026-03-03T00:00:00.000Z');
  fs.rmSync(root, { recursive: true, force: true });
});

test('legacy v11 JSON imports losslessly and normalizes stale v7/v9/v10 shapes', async () => {
  const root = tmpDir();
  const snapshot: ReadModelSnapshot = {
    sessions: new Map([
      [
        's1',
        session('s1', {
          parserVersion: 2,
          units: [unit('u1', 'searchable text')],
          unitsTruncated: true,
          unitsDropped: 2,
          projectPath: '/tmp/proj-a',
        }),
      ],
      ['s2', session('s2', { parserVersion: 3, backend: 'codex', projectPath: '/tmp/proj-b' })],
    ]),
    discoveredPaths: new Set(['/tmp/proj-a', '/tmp/proj-b']),
    builtAt: null,
  };
  const ignored = new Map<string, PersistedIgnored>([
    ['child', { key: '2:2', file: '/tmp/child.jsonl', backend: 'claude-code', parserVersion: 2 }],
  ]);
  const payload = buildPersisted(snapshot, ignored);
  const legacyText = JSON.stringify(payload);
  const expected = parsePersistedText(legacyText);
  assert.ok(expected);

  const dbPath = path.join(root, 'v11.sqlite');
  const store = new ReadModelSqliteStore(dbPath);
  store.open();
  const batches: Array<{ sessions: number; units: number }> = [];
  const imported = await store.importLegacyJson(
    legacyText,
    (batch) => {
      batches.push({ sessions: batch.sessions.length, units: batch.units.length });
    },
    { batchSize: 1 },
  );
  assert.equal(imported.canceled, false);
  assert.equal(imported.canceled === false && imported.imported, true);
  assert.deepEqual(batches, [
    { sessions: 1, units: 1 },
    { sessions: 1, units: 0 },
  ]);
  store.close();
  const loaded = loadStoredReadModelSync(dbPath);
  assert.ok(loaded);
  assert.equal(loaded.version, READ_MODEL_VERSION);
  assert.equal(loaded.builtAt, payload.builtAt);
  assert.deepEqual([...loaded.discoveredPaths].sort(), [...expected.discoveredPaths].sort());
  assert.deepEqual([...loaded.ignored.entries()], [...expected.ignored.entries()]);
  for (const id of ['s1', 's2']) {
    assert.deepEqual(loaded.sessions.get(id), expected.sessions.get(id));
  }
  assert.deepEqual(loaded.units.get('s1'), expected.units.get('s1'));
  assert.equal(loaded.sessions.get('s1')?.unitsTruncated, true);
  assert.equal(loaded.sessions.get('s1')?.unitsDropped, 2);
  assert.equal(loaded.sessions.get('s1')?.parserVersion, 2);
  assert.equal(loaded.sessions.get('s2')?.parserVersion, 3);

  for (const version of [7, 9, 10]) {
    const staleDb = path.join(root, `v${version}.sqlite`);
    const staleStore = new ReadModelSqliteStore(staleDb);
    staleStore.open();
    const stale = await staleStore.importLegacyJson(JSON.stringify({ ...payload, version }), () => {});
    assert.equal(stale.canceled === false && stale.imported, true);
    staleStore.close();
    const staleLoaded = loadStoredReadModelSync(staleDb);
    assert.ok(staleLoaded);
    // Storage shape is v11; rows stay stale with parserVersion 0 and no flags.
    assert.equal(staleLoaded.version, READ_MODEL_VERSION);
    assert.equal(staleLoaded.sessions.get('s1')?.parserVersion, 0);
    assert.equal(staleLoaded.sessions.get('s1')?.unitsTruncated, undefined);
    assert.equal(staleLoaded.sessions.get('s1')?.unitsDropped, undefined);
    assert.equal(staleLoaded.units.get('s1')?.length, 1);
    assert.equal(staleLoaded.ignored.size, 0);
  }

  // Unknown/corrupt payloads are rejected without changing the store.
  const badDb = path.join(root, 'bad.sqlite');
  const badStore = new ReadModelSqliteStore(badDb);
  badStore.open();
  for (const text of ['{"version":8,"sessions":{},"units":{}}', '{broken']) {
    const result = await badStore.importLegacyJson(text, () => {});
    assert.equal(result.canceled, false);
    assert.equal(result.canceled === false && result.invalid, true);
  }
  badStore.close();
  assert.equal(loadStoredReadModelSync(badDb), null);
  fs.rmSync(root, { recursive: true, force: true });
});

test('canceling an import or replace-import rolls back and keeps the previous projection', async () => {
  const root = tmpDir();
  const dbPath = path.join(root, 'cancel.sqlite');
  const store = new ReadModelSqliteStore(dbPath);
  store.open();
  store.applyBatch({
    sessions: [{ id: 'old', record: session('old') }],
    discoveredPaths: ['/tmp/proj-a'],
    builtAt: '2026-04-01T00:00:00.000Z',
  });
  const payload = buildPersisted({
    sessions: new Map([
      ['new1', session('new1')],
      ['new2', session('new2')],
    ]),
    discoveredPaths: new Set(['/tmp/proj-a']),
    builtAt: null,
  });
  const text = JSON.stringify(payload);
  let seen = 0;
  const canceled = await store.importLegacyJson(
    text,
    () => {
      seen += 1;
    },
    { batchSize: 1, replaceExisting: true, isCanceled: () => seen >= 1 },
  );
  assert.equal(canceled.canceled, true);
  store.close();
  const stillOld = loadStoredReadModelSync(dbPath);
  assert.ok(stillOld);
  assert.equal(stillOld.sessions.has('old'), true);
  assert.equal(stillOld.sessions.has('new1'), false);
  assert.equal(stillOld.builtAt, '2026-04-01T00:00:00.000Z');

  const reopened = new ReadModelSqliteStore(dbPath);
  reopened.open();
  const replaced = await reopened.importLegacyJson(text, () => {}, { replaceExisting: true });
  assert.equal(replaced.canceled === false && replaced.imported, true);
  reopened.close();
  const after = loadStoredReadModelSync(dbPath);
  assert.ok(after);
  assert.equal(after.sessions.has('old'), false);
  assert.equal(after.sessions.has('new1'), true);
  assert.equal(after.sessions.has('new2'), true);
  fs.rmSync(root, { recursive: true, force: true });
});

test('corrupt, unknown-schema and unknown-projection stores are quarantined and rebuilt', () => {
  const root = tmpDir();
  const corrupt = path.join(root, 'corrupt.sqlite');
  fs.writeFileSync(corrupt, 'this is not a sqlite database');
  const store = new ReadModelSqliteStore(corrupt);
  const opened = store.open();
  assert.equal(opened.status, 'rebuilt');
  assert.ok(opened.backupFiles.some((file) => file.includes('.bak-')));
  assert.equal(
    fs.readFileSync(opened.backupFiles.find((file) => !file.endsWith('-wal') && !file.endsWith('-shm'))!, 'utf8'),
    'this is not a sqlite database',
  );
  assert.equal(store.stats().userVersion, STORE_SCHEMA_VERSION);
  store.close();

  const unknownSchema = path.join(root, 'schema.sqlite');
  const raw = new DatabaseSync(unknownSchema);
  raw.exec('PRAGMA user_version = 99');
  raw.exec('CREATE TABLE legacy (id TEXT PRIMARY KEY)');
  raw.close();
  const store2 = new ReadModelSqliteStore(unknownSchema);
  const opened2 = store2.open();
  assert.equal(opened2.status, 'rebuilt');
  assert.ok(opened2.backupFiles.length >= 1);
  assert.equal(store2.stats().userVersion, STORE_SCHEMA_VERSION);
  store2.close();

  const versionMismatch = path.join(root, 'version.sqlite');
  const first = new ReadModelSqliteStore(versionMismatch);
  first.open();
  first.applyBatch({ sessions: [{ id: 's1', record: session('s1') }], builtAt: '2026-05-01T00:00:00.000Z' });
  first.close();
  const raw2 = new DatabaseSync(versionMismatch);
  raw2.prepare('UPDATE meta SET value = ? WHERE key = ?').run('10', 'read_model_version');
  raw2.close();
  const second = new ReadModelSqliteStore(versionMismatch);
  const opened3 = second.open();
  assert.equal(opened3.status, 'rebuilt');
  assert.equal(opened3.hasProjection, false);
  assert.ok(opened3.backupFiles.some((file) => file.includes('.bak-')));
  second.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('WAL converges via truncating checkpoint and incremental vacuum reclaims deleted pages', () => {
  const root = tmpDir();
  const dbPath = path.join(root, 'wal.sqlite');
  const store = new ReadModelSqliteStore(dbPath);
  store.open();
  const first = store.applyBatch({
    sessions: [{ id: 's1', record: session('s1', { units: [unit('u1', 'x'.repeat(8_000))] }) }],
    builtAt: '2026-06-01T00:00:00.000Z',
  });
  assert.ok(first.walBytes > 0);
  assert.equal(store.stats().checkpointTruncates, 0);
  const checkpoint = store.checkpoint('TRUNCATE');
  assert.equal(checkpoint.busy, 0);
  assert.equal(checkpoint.walBytes, 0);
  assert.equal(store.stats().checkpointTruncates, 1);

  // Crossing the WAL threshold triggers a truncating checkpoint in applyBatch.
  const big = 'y'.repeat(1_100_000);
  const large = store.applyBatch({
    sessions: Array.from({ length: 5 }, (_, index) => ({
      id: `big-${index}`,
      record: session(`big-${index}`, { units: [unit('u1', big)] }),
    })),
    builtAt: '2026-06-02T00:00:00.000Z',
  });
  assert.ok(store.stats().checkpoints >= 2);
  assert.ok(large.walBytes <= STORE_WAL_CHECKPOINT_THRESHOLD_BYTES);

  const beforeDelete = store.stats();
  const deleted = store.applyBatch({
    sessions: Array.from({ length: 5 }, (_, index) => ({ id: `big-${index}`, record: null as null })),
    builtAt: '2026-06-03T00:00:00.000Z',
  });
  assert.equal(deleted.sessionsDeleted, 5);
  store.drainFreelist(64);
  const afterDelete = store.stats();
  assert.ok(afterDelete.freelistCount < beforeDelete.freelistCount || afterDelete.vacuumPagesFreed > 0);
  assert.equal(afterDelete.freelistCount, 0);
  store.checkpoint('TRUNCATE');
  const afterCheckpoint = store.stats();
  // WAL keeps the truncated pages in the log until the checkpoint truncates it.
  assert.ok(afterCheckpoint.dbBytes < beforeDelete.dbBytes);
  store.close();

  const reopened = new ReadModelSqliteStore(dbPath);
  assert.equal(reopened.open().status, 'existing');
  const batches: number[] = [];
  const loaded: Awaited<ReturnType<ReadModelSqliteStore['loadFromStore']>> | null = null;
  // loadFromStore is async; use the sync helper for the persisted shape here.
  const sync = loadStoredReadModelSync(dbPath);
  assert.ok(sync);
  assert.deepEqual([...sync.sessions.keys()], ['s1']);
  assert.equal(sync.units.get('s1')?.length, 1);
  void batches;
  void loaded;
  reopened.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('uncommitted transactions from a crashed process are rolled back on reopen', () => {
  const root = tmpDir();
  const dbPath = path.join(root, 'crash.sqlite');
  const store = new ReadModelSqliteStore(dbPath);
  store.open();
  store.applyBatch({
    sessions: [{ id: 'committed', record: session('committed', { units: [unit('u1', 'kept')] }) }],
    discoveredPaths: ['/tmp/proj-a'],
    builtAt: '2026-07-01T00:00:00.000Z',
  });
  store.close();

  const script = `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv[1]);
    db.exec('BEGIN IMMEDIATE');
    db.exec("DELETE FROM sessions");
    db.exec("DELETE FROM discovered_paths");
    process.exit(23);
  `;
  const crashed = spawnSync(process.execPath, ['--input-type=module', '-e', script, dbPath], { encoding: 'utf8' });
  assert.equal(crashed.status, 23, crashed.stderr);

  const reopened = new ReadModelSqliteStore(dbPath);
  assert.equal(reopened.open().status, 'existing');
  const loaded = loadStoredReadModelSync(dbPath);
  assert.ok(loaded);
  assert.equal(loaded.sessions.has('committed'), true);
  assert.deepEqual([...loaded.discoveredPaths], ['/tmp/proj-a']);
  reopened.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('loading streams bounded batches and can be canceled between batches', async () => {
  const root = tmpDir();
  const dbPath = path.join(root, 'load.sqlite');
  const store = new ReadModelSqliteStore(dbPath);
  store.open();
  const sessions = Array.from({ length: 5 }, (_, index) =>
    session(`s${index}`, { units: [unit('u1', `text-${index}`)] }),
  );
  store.applyBatch({
    sessions: sessions.map((record) => ({ id: record.id, record })),
    ignored: [{ id: 'ign', record: { key: '1:1', file: '/tmp/ign.jsonl', backend: 'claude-code', parserVersion: 2 } }],
    discoveredPaths: ['/tmp/proj-a'],
    builtAt: '2026-08-01T00:00:00.000Z',
  });
  store.close();

  const reader = new ReadModelSqliteStore(dbPath);
  reader.open();
  const sizes: number[] = [];
  const result = await reader.loadFromStore(
    (batch) => {
      sizes.push(batch.sessions.length);
    },
    { batchSize: 2 },
  );
  assert.deepEqual(sizes, [2, 2, 1]);
  assert.equal(result.version, READ_MODEL_VERSION);
  assert.equal(result.builtAt, '2026-08-01T00:00:00.000Z');
  assert.deepEqual(result.discoveredPaths, ['/tmp/proj-a']);
  assert.deepEqual(
    result.ignored.map(([id]) => id),
    ['ign'],
  );
  assert.equal(result.stats.dbBytes > 0, true);

  let seen = 0;
  await assert.rejects(
    () =>
      reader.loadFromStore(
        () => {
          seen += 1;
        },
        { batchSize: 2, isCanceled: () => seen >= 1 },
      ),
    StoreLoadCanceledError,
  );
  assert.equal(seen, 1);
  reader.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('store file helpers cover db, wal and shm as a set', () => {
  assert.equal(READ_MODEL_DB_FILE.endsWith('read-model.sqlite'), true);
  const sizes = storeFileSizes('/nonexistent/hermit.sqlite');
  assert.deepEqual(sizes, { dbBytes: 0, walBytes: 0, shmBytes: 0 });
});

test('a consistent backup is the db plus wal/shm set and restores committed rows', () => {
  const root = tmpDir();
  const dbPath = path.join(root, 'live.sqlite');
  const store = new ReadModelSqliteStore(dbPath);
  store.open();
  store.applyBatch({
    sessions: [{ id: 'one', record: session('one', { units: [unit('u1', 'first')] }) }],
    builtAt: '2026-08-01T00:00:00.000Z',
  });
  store.applyBatch({
    sessions: [{ id: 'two', record: session('two', { units: [unit('u2', 'second')] }) }],
    builtAt: '2026-08-02T00:00:00.000Z',
  });
  assert.ok(fs.existsSync(`${dbPath}-wal`));
  assert.ok(storeFileSizes(dbPath).walBytes > 0, 'expected committed frames still in the WAL');

  const fullDir = path.join(root, 'full-backup');
  fs.mkdirSync(fullDir);
  for (const suffix of ['', '-wal', '-shm']) {
    if (fs.existsSync(`${dbPath}${suffix}`)) {
      fs.copyFileSync(`${dbPath}${suffix}`, path.join(fullDir, `live.sqlite${suffix}`));
    }
  }
  const restored = loadStoredReadModelSync(path.join(fullDir, 'live.sqlite'));
  assert.ok(restored, 'full backup with wal/shm should open');
  assert.deepEqual([...restored.sessions.keys()].sort(), ['one', 'two']);
  assert.equal(restored.units.get('two')?.[0]?.text, 'second');

  const dbOnlyDir = path.join(root, 'db-only');
  fs.mkdirSync(dbOnlyDir);
  fs.copyFileSync(dbPath, path.join(dbOnlyDir, 'live.sqlite'));
  const incomplete = loadStoredReadModelSync(path.join(dbOnlyDir, 'live.sqlite'));
  assert.equal(incomplete?.sessions.has('two') ?? false, false, 'db without wal loses uncheckpointed commits');

  store.close();
  // After a clean close/checkpoint the db alone is complete.
  const closedDir = path.join(root, 'closed-backup');
  fs.mkdirSync(closedDir);
  fs.copyFileSync(dbPath, path.join(closedDir, 'live.sqlite'));
  const closed = loadStoredReadModelSync(path.join(closedDir, 'live.sqlite'));
  assert.ok(closed);
  assert.equal(closed.sessions.size, 2);
  fs.rmSync(root, { recursive: true, force: true });
});

test('quarantine keeps only recent backups and orphan sidecars do not poison a fresh store', () => {
  const root = tmpDir();
  const dbPath = path.join(root, 'read-model.sqlite');
  for (const stamp of ['2020-01-01T00-00-00-000Z', '2020-01-02T00-00-00-000Z', '2020-01-03T00-00-00-000Z']) {
    fs.writeFileSync(`${dbPath}.bak-${stamp}`, 'old');
    fs.writeFileSync(`${dbPath}.bak-${stamp}-wal`, 'old');
  }
  fs.writeFileSync(dbPath, 'not a sqlite database');
  const store = new ReadModelSqliteStore(dbPath);
  const opened = store.open();
  assert.equal(opened.status, 'rebuilt');
  assert.equal(opened.backupFiles.length, 1);
  const backups = fs
    .readdirSync(root)
    .filter((name) => name.startsWith('read-model.sqlite.bak-') && !name.endsWith('-wal') && !name.endsWith('-shm'));
  assert.equal(backups.length, 3, `expected 3 retained backups, got ${backups.join(', ')}`);
  assert.equal(fs.existsSync(`${dbPath}.bak-2020-01-01T00-00-00-000Z`), false);
  assert.equal(fs.existsSync(`${dbPath}.bak-2020-01-01T00-00-00-000Z-wal`), false);
  store.applyBatch({
    sessions: [{ id: 'kept', record: session('kept', { units: [unit('u1', 'ok')] }) }],
    builtAt: '2026-09-01T00:00:00.000Z',
  });
  store.close();
  assert.equal(loadStoredReadModelSync(dbPath)?.sessions.has('kept'), true);

  // Orphan sidecars next to a missing DB are discarded instead of attached.
  fs.rmSync(dbPath, { force: true });
  fs.rmSync(`${dbPath}-wal`, { force: true });
  fs.rmSync(`${dbPath}-shm`, { force: true });
  fs.writeFileSync(`${dbPath}-wal`, 'garbage-wal');
  fs.writeFileSync(`${dbPath}-shm`, 'garbage-shm');
  const fresh = new ReadModelSqliteStore(dbPath);
  assert.equal(fresh.open().status, 'created');
  fresh.applyBatch({
    sessions: [{ id: 'fresh', record: session('fresh', { units: [unit('u1', 'new')] }) }],
    builtAt: '2026-09-02T00:00:00.000Z',
  });
  fresh.close();
  assert.equal(loadStoredReadModelSync(dbPath)?.sessions.has('fresh'), true);
  fs.rmSync(root, { recursive: true, force: true });
});
