/**
 * The cost ledger schema and connections.
 *
 * Facts are per file; winners and rollups are derived. The transcript corpus is
 * the only source of truth, so a schema change replaces the database instead of
 * migrating it: the file is a cache that can be rebuilt.
 *
 * One writer (the indexer worker) and many snapshot readers (the HTTP thread)
 * share the WAL database. A reader never parses a transcript and never scans
 * the event tables; it reads the materialized rollups.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { STATE_DIR } from '../../config.js';
import { prepared } from './statements.js';

// v5 makes the event window index cover `source` too, so the recent-window
// query reads only the index; v4 gave `session_hour` its token columns; v3
// made the window index covering. The ledger is a cache, so an older ledger is
// backed up and rebuilt rather than migrated in place.
export const SCHEMA_VERSION = 5;

const COSTS_DIR = path.join(STATE_DIR, 'costs');
export const DB_PATH = path.join(COSTS_DIR, 'ledger.sqlite');

/** Bounded SQLite page cache / mmap / WAL settings for the cost ledger. */
export const COST_WRITER_CACHE_KIB = 262144;
export const COST_READER_CACHE_KIB = 16384;
export const COST_MMAP_SIZE_BYTES = 2147483648;
export const COST_WAL_AUTOCHECKPOINT_PAGES = 1000;
export const COST_JOURNAL_SIZE_LIMIT_BYTES = 67108864;

const DDL = `
CREATE TABLE files (
  source TEXT NOT NULL,
  path TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  mtime_ms INTEGER NOT NULL,
  ctime_ms INTEGER NOT NULL,
  ino TEXT NOT NULL,
  size INTEGER NOT NULL,
  subagent INTEGER NOT NULL,
  title TEXT NOT NULL,
  project_path TEXT,
  project_dir TEXT NOT NULL,
  first_at TEXT,
  last_at TEXT,
  covered_until TEXT,
  has_cost_state INTEGER NOT NULL,
  parser_version INTEGER NOT NULL,
  parsed_offset INTEGER NOT NULL,
  prefix_hash TEXT NOT NULL,
  event_count INTEGER NOT NULL,
  covered_events INTEGER NOT NULL,
  indexed_at TEXT NOT NULL,
  PRIMARY KEY (source, path)
) STRICT, WITHOUT ROWID;

CREATE INDEX files_conversation ON files (source, conversation_id, mtime_ms, path);
CREATE INDEX files_mtime ON files (source, mtime_ms);

CREATE TABLE file_events (
  source TEXT NOT NULL,
  path TEXT NOT NULL,
  row_index INTEGER NOT NULL,
  event_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  occurred_at TEXT,
  occurred_ms INTEGER,
  is_user INTEGER NOT NULL,
  is_assistant INTEGER NOT NULL,
  model TEXT,
  input INTEGER NOT NULL,
  output INTEGER NOT NULL,
  cache_read INTEGER NOT NULL,
  cache_write INTEGER NOT NULL,
  cache_write_1h INTEGER NOT NULL,
  tokens_total INTEGER NOT NULL,
  tools_json TEXT NOT NULL,
  covered INTEGER NOT NULL,
  subagent INTEGER NOT NULL,
  PRIMARY KEY (source, path, row_index)
) STRICT, WITHOUT ROWID;

CREATE INDEX file_events_event ON file_events (source, event_id);

CREATE TABLE file_cost_states (
  source TEXT NOT NULL,
  path TEXT NOT NULL,
  start_time INTEGER NOT NULL,
  total_usd REAL NOT NULL,
  models_json TEXT NOT NULL,
  PRIMARY KEY (source, path, start_time)
) STRICT, WITHOUT ROWID;

CREATE INDEX file_cost_states_start ON file_cost_states (source, start_time);

CREATE TABLE event_winners (
  source TEXT NOT NULL,
  event_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  path TEXT NOT NULL,
  row_index INTEGER NOT NULL,
  PRIMARY KEY (source, event_id)
) STRICT, WITHOUT ROWID;

CREATE INDEX event_winners_conversation ON event_winners (source, conversation_id);

CREATE TABLE cost_state_winners (
  source TEXT NOT NULL,
  start_time INTEGER NOT NULL,
  conversation_id TEXT NOT NULL,
  path TEXT NOT NULL,
  total_usd REAL NOT NULL,
  models_json TEXT NOT NULL,
  PRIMARY KEY (source, start_time)
) STRICT, WITHOUT ROWID;

CREATE INDEX cost_state_winners_conversation ON cost_state_winners (source, conversation_id);

CREATE TABLE sessions (
  source TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  project_key TEXT NOT NULL,
  title TEXT NOT NULL,
  item_first_ms INTEGER,
  item_last_ms INTEGER,
  pricing_version TEXT NOT NULL,
  rollup_version INTEGER NOT NULL,
  computed_at TEXT NOT NULL,
  PRIMARY KEY (source, conversation_id)
) STRICT, WITHOUT ROWID;

CREATE INDEX sessions_project ON sessions (project_key, source, conversation_id);

CREATE TABLE session_day (
  zone TEXT NOT NULL,
  day TEXT NOT NULL,
  source TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  cost_usd REAL NOT NULL,
  input INTEGER NOT NULL,
  output INTEGER NOT NULL,
  cache_read INTEGER NOT NULL,
  cache_write INTEGER NOT NULL,
  cache_write_1h INTEGER NOT NULL,
  item_input INTEGER NOT NULL,
  item_output INTEGER NOT NULL,
  item_cache_read INTEGER NOT NULL,
  item_cache_write INTEGER NOT NULL,
  item_cache_write_1h INTEGER NOT NULL,
  user_messages INTEGER NOT NULL,
  assistant_messages INTEGER NOT NULL,
  non_user_messages INTEGER NOT NULL,
  tool_calls INTEGER NOT NULL,
  first_at TEXT,
  last_at TEXT,
  first_ms INTEGER,
  last_ms INTEGER,
  has_unknown INTEGER NOT NULL,
  PRIMARY KEY (zone, day, source, conversation_id)
) STRICT, WITHOUT ROWID;

CREATE INDEX session_day_by_session ON session_day (source, conversation_id, zone, day);

CREATE TABLE session_day_model (
  zone TEXT NOT NULL,
  day TEXT NOT NULL,
  source TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  model TEXT NOT NULL,
  provider TEXT NOT NULL,
  input INTEGER NOT NULL,
  output INTEGER NOT NULL,
  cache_read INTEGER NOT NULL,
  cache_write INTEGER NOT NULL,
  cache_write_1h INTEGER NOT NULL,
  cost_usd REAL NOT NULL,
  message_count INTEGER NOT NULL,
  priced INTEGER NOT NULL,
  source_kind TEXT NOT NULL,
  PRIMARY KEY (zone, day, source, conversation_id, model)
) STRICT, WITHOUT ROWID;

CREATE INDEX session_day_model_by_session ON session_day_model (source, conversation_id, zone, day);

CREATE TABLE session_day_tool (
  zone TEXT NOT NULL,
  day TEXT NOT NULL,
  source TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  calls INTEGER NOT NULL,
  PRIMARY KEY (zone, day, source, conversation_id, tool)
) STRICT, WITHOUT ROWID;

CREATE INDEX session_day_tool_by_session ON session_day_tool (source, conversation_id, zone, day);

CREATE TABLE session_hour (
  zone TEXT NOT NULL,
  day TEXT NOT NULL,
  hour INTEGER NOT NULL,
  source TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  cost_usd REAL NOT NULL,
  input INTEGER NOT NULL,
  output INTEGER NOT NULL,
  cache_read INTEGER NOT NULL,
  cache_write INTEGER NOT NULL,
  PRIMARY KEY (zone, day, hour, source, conversation_id)
) STRICT, WITHOUT ROWID;

CREATE INDEX session_hour_by_session ON session_hour (source, conversation_id, zone, day);

CREATE TABLE session_events (
  source TEXT NOT NULL,
  event_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  at_ms INTEGER,
  cost_usd REAL NOT NULL,
  PRIMARY KEY (source, event_id)
) STRICT, WITHOUT ROWID;

-- Covers the window query (time/source/conversation/cost) so a large recent
-- event set reads only the index without one table lookup per row.
CREATE INDEX session_events_at ON session_events (at_ms, source, conversation_id, cost_usd);
CREATE INDEX session_events_conversation ON session_events (source, conversation_id);

CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT, WITHOUT ROWID;

CREATE TABLE dirty_sessions (
  source TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  reasons TEXT NOT NULL,
  version INTEGER NOT NULL,
  enqueued_at TEXT NOT NULL,
  PRIMARY KEY (source, conversation_id)
) STRICT, WITHOUT ROWID;
`;

function backup(dbPath: string): void {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const target = `${dbPath}.bak-${stamp}`;
  for (const suffix of ['', '-wal', '-shm']) {
    const from = `${dbPath}${suffix}`;
    if (!fs.existsSync(from)) continue;
    try {
      fs.renameSync(from, `${target}${suffix}`);
    } catch {
      /* a read-only or vanished file is not worth failing startup over */
    }
  }
}

function configure(db: DatabaseSync, readOnly: boolean): void {
  db.exec(`PRAGMA busy_timeout = 5000`);
  db.exec(`PRAGMA temp_store = MEMORY`);
  // Winner and event inserts land on random B-tree leaves. Once the ledger is
  // larger than the page cache, every insert waits for a leaf read; mapping the
  // file lets the OS page cache serve those reads without a second copy.
  if (readOnly) {
    db.exec(`PRAGMA cache_size = -${COST_READER_CACHE_KIB}`);
    db.exec(`PRAGMA mmap_size = ${COST_MMAP_SIZE_BYTES}`);
    return;
  }
  db.exec(`PRAGMA journal_mode = WAL`);
  db.exec(`PRAGMA synchronous = NORMAL`);
  // 256MB keeps the inner levels and a good share of leaves resident; 512MB
  // improved a 20GB cold build by ~5% and cost ~180MB RSS, so it is not worth
  // the default.
  db.exec(`PRAGMA cache_size = -${COST_WRITER_CACHE_KIB}`);
  db.exec(`PRAGMA mmap_size = ${COST_MMAP_SIZE_BYTES}`);
  db.exec(`PRAGMA wal_autocheckpoint = ${COST_WAL_AUTOCHECKPOINT_PAGES}`);
  db.exec(`PRAGMA journal_size_limit = ${COST_JOURNAL_SIZE_LIMIT_BYTES}`);
}

export function ensureCostsDir(): void {
  fs.mkdirSync(COSTS_DIR, { recursive: true, mode: 0o700 });
}

/** Main-thread variant; the writer worker keeps the synchronous one. */
export async function ensureCostsDirAsync(): Promise<void> {
  await fs.promises.mkdir(COSTS_DIR, { recursive: true, mode: 0o700 });
}

/** Open the single writer connection, creating or replacing the schema. */
export function openWriter(): DatabaseSync {
  ensureCostsDir();
  let db = new DatabaseSync(DB_PATH);
  configure(db, false);
  let version = Number((db.prepare('PRAGMA user_version').get() as { user_version?: number })?.user_version ?? 0);
  if (version !== SCHEMA_VERSION) {
    // A zero version normally means a fresh file, but a crash between the DDL
    // and `PRAGMA user_version` leaves complete tables with version 0. Treat
    // any existing user table as a partial build and replace it exactly like
    // an old schema: otherwise `CREATE TABLE` fails on every later start and
    // the ledger can never be rebuilt.
    const existing = db
      .prepare(`SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1`)
      .get() as { found?: number } | undefined;
    if (version !== 0 || existing) {
      db.close();
      backup(DB_PATH);
      db = new DatabaseSync(DB_PATH);
      configure(db, false);
      version = 0;
    }
  }
  if (version !== SCHEMA_VERSION) {
    // The DDL and the version stamp must commit together: a half-created
    // schema with a version stamp would skip the rebuild above, while tables
    // without the stamp used to make `CREATE TABLE` fail forever.
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(DDL);
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* the original error is the useful one */
      }
      throw error;
    }
  }
  const meta = db.prepare(`SELECT value FROM meta WHERE key = 'schema_version'`).get() as
    | { value?: string }
    | undefined;
  if (!meta) db.prepare(`INSERT INTO meta (key, value) VALUES ('schema_version', ?)`).run(String(SCHEMA_VERSION));
  return db;
}

/** Open a read-only connection against an already initialized ledger. */
export function openReader(): DatabaseSync {
  const db = new DatabaseSync(DB_PATH, { readOnly: true, timeout: 5000 });
  configure(db, true);
  return db;
}

export function getMeta(db: DatabaseSync, key: string): string | null {
  const row = prepared(db, 'SELECT value FROM meta WHERE key = ?').get(key) as { value?: string } | undefined;
  return row?.value ?? null;
}

export function setMeta(db: DatabaseSync, key: string, value: string): void {
  prepared(db, 'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
    key,
    value,
  );
}

export function bumpRollupSeq(db: DatabaseSync): number {
  const current = Number(getMeta(db, 'rollup_seq') ?? 0);
  const next = current + 1;
  setMeta(db, 'rollup_seq', String(next));
  return next;
}

export interface DbFileRow {
  source: string;
  path: string;
  conversation_id: string;
  mtime_ms: number;
  ctime_ms: number;
  ino: string;
  size: number;
  subagent: number;
  title: string;
  project_path: string | null;
  project_dir: string;
  first_at: string | null;
  last_at: string | null;
  covered_until: string | null;
  has_cost_state: number;
  parser_version: number;
  parsed_offset: number;
  prefix_hash: string;
  event_count: number;
  covered_events: number;
  indexed_at: string;
}

export function fileRow(db: DatabaseSync, source: string, filePath: string): DbFileRow | undefined {
  return prepared(db, 'SELECT * FROM files WHERE source = ? AND path = ?').get(source, filePath) as
    | DbFileRow
    | undefined;
}

export function allFiles(db: DatabaseSync): DbFileRow[] {
  return prepared(db, 'SELECT * FROM files').all() as unknown as DbFileRow[];
}
