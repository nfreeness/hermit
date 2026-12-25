import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import type { SessionSummary } from '@hermit/protocol';
import type { ProjectedTail } from '../transcript/tail-projection.js';
import type { ReadModelSession } from './model.js';
import type { StoredTailRecord, StoreLoadBatch } from './store.js';

// Resolve config paths before loading the store module graph.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-store-zstd-'));
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_DATA_DIR = path.join(root, 'data');
process.env.HERMIT_CONFIG_FILE = path.join(root, 'config.json');

const { READ_MODEL_VERSION } = await import('./persist.js');
const { STORE_SCHEMA_VERSION, ReadModelSqliteStore, loadStoredReadModelSync } = await import('./store.js');
const { TAIL_PROJECTION_MAX_BYTES } = await import('../transcript/tail-projection.js');
const { TAIL_PROJECTION_SCHEMA_VERSION } = await import('../transcript/detail-version.js');

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

function tmpDb(name: string): string {
  const dir = fs.mkdtempSync(path.join(root, `${name}-`));
  return path.join(dir, 'read-model.sqlite');
}

function summary(id: string, extra: Record<string, unknown> = {}): SessionSummary {
  return {
    id,
    projectId: 'p',
    projectPath: '/tmp/proj-a',
    title: `Title ${id}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    messageCount: 2,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 10,
    goal: null,
    context: null,
    ...extra,
  } as unknown as SessionSummary;
}

function session(id: string): ReadModelSession {
  return {
    id,
    backend: 'claude-code',
    file: `/tmp/${id}.jsonl`,
    key: '1:10',
    parserVersion: 2,
    summary: summary(id),
    substantive: true,
  };
}

function tail(id: string, text = 'x'): ProjectedTail {
  const value: Record<string, unknown> = {
    schemaVersion: TAIL_PROJECTION_SCHEMA_VERSION,
    summary: summary(id),
    items: [{ id: `${id}-u1`, kind: 'user', text, timestamp: null }],
    metadataComplete: false,
    metadataPartial: true,
    branches: [],
    hasMoreBefore: false,
    before: null,
    updatedItemsComplete: true,
    ringTruncated: false,
    visibleCount: 1,
    ringRows: 1,
    staticBytes: 0,
  };
  let bytes = 0;
  for (;;) {
    value.staticBytes = bytes;
    const next = Buffer.byteLength(JSON.stringify(value));
    if (next === bytes) return value as unknown as ProjectedTail;
    bytes = next;
  }
}

function record(id: string, tailValue: ProjectedTail, updatedAt = 10): StoredTailRecord {
  return {
    metaVersion: `m-${id}`,
    contentOrder: { epoch: 'E1', ms: 10, seq: 1 },
    tail: tailValue,
    updatedAt,
  };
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
`;

const LEGACY_TAIL_DDL = `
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

function seedLegacy(dbPath: string, version: number, id: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(LEGACY_DDL);
    if (version >= 3) db.exec(LEGACY_TAIL_DDL);
    db.exec(`PRAGMA user_version = ${version}`);
    const meta = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)');
    meta.run('read_model_version', String(READ_MODEL_VERSION));
    meta.run('built_at', '2026-01-01T00:00:00.000Z');
    db.prepare(
      `INSERT INTO sessions (id, backend, file, key, parser_version, summary_json, substantive, has_units, units_truncated, units_dropped)
       VALUES (?, 'claude-code', ?, '1:10', 2, ?, 1, 1, NULL, NULL)`,
    ).run(id, `/tmp/${id}.jsonl`, JSON.stringify(summary(id)));
    db.prepare(
      `INSERT INTO units (session_id, position, id, item_id, role, timestamp, turn_id, text)
       VALUES (?, 0, 'u1', 'u1', 'user', NULL, NULL, 'hello')`,
    ).run(id);
    if (version >= 3) {
      db.prepare(
        `INSERT INTO session_tails (session_id, meta_version, content_order_json, tail_json, tail_bytes, updated_at)
         VALUES (?, 'legacy', '{"epoch":"E1","ms":1,"seq":1}', ?, ?, 1)`,
      ).run(id, JSON.stringify(tail(id)), Buffer.byteLength(JSON.stringify(tail(id))));
      db.prepare(
        `INSERT INTO session_tail_meta (session_id, meta_version, chunk, data, bytes, updated_at)
         VALUES (?, 'legacy', 0, '{"turns":[]}', 12, 1)`,
      ).run(id);
    }
  } finally {
    db.close();
  }
}

test('schema 5 stores tail_data as compressed BLOB while tail_bytes stays the logical JSON budget', () => {
  const dbPath = tmpDb('zstd-roundtrip');
  const store = new ReadModelSqliteStore(dbPath);
  assert.equal(store.open().status, 'created');
  const payload = 'compressible-text-'.repeat(4000);
  const projectTail = tail('s1', payload);
  const logicalBytes = Buffer.byteLength(JSON.stringify(projectTail));
  assert.ok(logicalBytes > 50_000);
  const result = store.applyBatch({
    sessions: [{ id: 's1', record: session('s1') }],
    tails: [{ id: 's1', record: record('s1', projectTail) }],
    builtAt: '2026-02-01T00:00:00.000Z',
  });
  assert.equal(result.tailsUpserted, 1);
  assert.ok(result.bytes < logicalBytes, 'physical write accounting must use the compressed payload');
  assert.equal(store.stats().tailStoredBytes, logicalBytes);

  const raw = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = raw
      .prepare('SELECT typeof(tail_data) AS type, length(tail_data) AS blob_bytes, tail_bytes FROM session_tails')
      .get() as { type?: string; blob_bytes?: number; tail_bytes?: number };
    assert.equal(row.type, 'blob');
    assert.equal(row.tail_bytes, logicalBytes);
    assert.ok((row.blob_bytes ?? Infinity) < logicalBytes);
  } finally {
    raw.close();
  }

  const restored = store.readTailRecord('s1');
  assert.ok(restored);
  assert.equal(restored.metaVersion, 'm-s1');
  assert.deepEqual(restored.tail, projectTail);
  store.close();

  // Cold restart reads through the same decompression path.
  const reopened = new ReadModelSqliteStore(dbPath);
  assert.equal(reopened.open().status, 'existing');
  assert.deepEqual(reopened.readTailRecord('s1')?.tail, projectTail);
  reopened.close();
  fs.rmSync(path.dirname(dbPath), { recursive: true, force: true });
});

test('schema 2 keeps main tables and rebuilds empty tail tables; schema 3/4 drops old plaintext tails', () => {
  for (const version of [2, 3, 4]) {
    const dbPath = tmpDb(`migrate-${version}`);
    const id = `migrate-${version}`;
    seedLegacy(dbPath, version, id);
    const store = new ReadModelSqliteStore(dbPath);
    const opened = store.open();
    assert.equal(opened.status, 'existing');
    const stats = store.stats();
    assert.equal(stats.userVersion, STORE_SCHEMA_VERSION);
    assert.equal(stats.userVersion, 5);
    assert.equal(stats.tailStoredRows, 0, `schema ${version} must rebuild empty tail tables`);
    assert.equal(stats.tailMetaStoredRows, 0);
    const loaded = loadStoredReadModelSync(dbPath);
    assert.ok(loaded);
    assert.equal(loaded.sessions.has(id), true, 'main sessions survive migration');
    assert.deepEqual(
      loaded.units.get(id)?.map((unit) => unit.text),
      ['hello'],
    );
    const raw = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const columns = raw.prepare('PRAGMA table_info(session_tails)').all() as Array<{ name?: string }>;
      assert.equal(
        columns.some((column) => column.name === 'tail_data'),
        true,
      );
      assert.equal(
        columns.some((column) => column.name === 'tail_json'),
        false,
      );
    } finally {
      raw.close();
    }
    store.close();
    fs.rmSync(path.dirname(dbPath), { recursive: true, force: true });
  }
});

test('corrupt, length-mismatched and oversized compressed tails become stale without leaking body', async () => {
  const dbPath = tmpDb('stale');
  const store = new ReadModelSqliteStore(dbPath);
  store.open();
  const ids = ['bad-zstd', 'bad-length', 'too-big'];
  store.applyBatch({
    sessions: ids.map((id) => ({ id, record: session(id) })),
    tails: ids.map((id) => ({ id, record: record(id, tail(id)) })),
    builtAt: '2026-02-01T00:00:00.000Z',
  });

  const raw = new DatabaseSync(dbPath);
  try {
    raw.prepare('UPDATE session_tails SET tail_data = ? WHERE session_id = ?').run(Buffer.from('not-zstd'), 'bad-zstd');
    const good = raw
      .prepare('SELECT tail_data, tail_bytes FROM session_tails WHERE session_id = ?')
      .get('bad-length') as {
      tail_data: Uint8Array;
      tail_bytes: number;
    };
    raw
      .prepare('UPDATE session_tails SET tail_data = ?, tail_bytes = ? WHERE session_id = ?')
      .run(good.tail_data, good.tail_bytes + 1, 'bad-length');
    const big = JSON.stringify({
      ...tail('too-big'),
      summary: { ...summary('too-big'), title: 'SECRET-BODY '.repeat(80_000) },
    });
    const bigBytes = Buffer.byteLength(big);
    assert.ok(bigBytes > TAIL_PROJECTION_MAX_BYTES);
    raw
      .prepare('UPDATE session_tails SET tail_data = ?, tail_bytes = ? WHERE session_id = ?')
      .run(zstdCompressSync(Buffer.from(big)), 100, 'too-big');
  } finally {
    raw.close();
  }
  store.close();

  const reopened = new ReadModelSqliteStore(dbPath);
  reopened.open();
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map((value) => (typeof value === 'string' ? value : JSON.stringify(value))).join(' '));
  };
  try {
    const stale: string[] = [];
    const tails: string[] = [];
    await reopened.loadFromStore((batch: StoreLoadBatch) => {
      for (const id of batch.staleTailIds ?? []) stale.push(id);
      for (const [id] of batch.tails ?? []) tails.push(id);
    });
    assert.deepEqual([...stale].sort(), [...ids].sort());
    assert.deepEqual(tails, []);
    for (const id of ids) assert.equal(reopened.readTailRecord(id), null);
    assert.equal(warnings.length, 3);
    assert.equal(warnings.join('\n').includes('SECRET-BODY'), false, 'warnings must not log tail body');
    assert.ok(warnings.every((warning) => warning.includes('sessionId') && warning.includes('reason')));
  } finally {
    console.warn = originalWarn;
    reopened.close();
    fs.rmSync(path.dirname(dbPath), { recursive: true, force: true });
  }
});

test('schema 5 charges the logical tail bytes and keeps metadata budgets in JSON bytes', () => {
  const dbPath = tmpDb('budget');
  const store = new ReadModelSqliteStore(dbPath);
  store.open();
  // Logical payload: one tail row with staticBytes near but below 704 KiB; a
  // compressed blob smaller than the logical budget still sums by tail_bytes.
  const bigTail = tail('budget-a', 'b'.repeat(600_000));
  const logical = Buffer.byteLength(JSON.stringify(bigTail));
  store.applyBatch({
    sessions: [{ id: 'budget-a', record: session('budget-a') }],
    tails: [{ id: 'budget-a', record: record('budget-a', bigTail) }],
    builtAt: '2026-02-01T00:00:00.000Z',
  });
  assert.equal(store.stats().tailStoredBytes, logical);
  const compressed = zstdCompressSync(Buffer.from(JSON.stringify(bigTail))).byteLength;
  assert.ok(compressed < logical);
  // Meta bytes remain logical JSON bytes (unchanged table/budget).
  const meta = {
    turns: Array.from({ length: 500 }, (_, i) => ({
      id: `t${i}`,
      startedAt: null,
      endedAt: null,
      source: 'span' as const,
    })),
  };
  store.applyBatch({
    sessions: [],
    tailMetas: [{ id: 'budget-a', metaVersion: 'm-budget-a', meta }],
    builtAt: '2026-02-01T00:00:00.000Z',
  });
  assert.equal(store.stats().tailMetaStoredBytes, Buffer.byteLength(JSON.stringify(meta)));
  assert.deepEqual(store.readTailMeta('budget-a', 'm-budget-a'), meta);
  assert.deepEqual(store.readTailRecord('budget-a')?.tail, bigTail);
  store.close();
  fs.rmSync(path.dirname(dbPath), { recursive: true, force: true });
});
