import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { STATE_DIR } from '../config.js';
import type { SearchUnit } from '../search/session-search.js';
import type { ContentOrder } from '@hermit/protocol';
import {
  TAIL_METADATA_MAX_BYTES,
  TAIL_PROJECTION_MAX_BYTES,
  type ProjectedTail,
} from '../transcript/tail-projection.js';
import { TAIL_PROJECTION_SCHEMA_VERSION } from '../transcript/detail-version.js';
import { STORE_SCHEMA_VERSION } from './store-schema.js';
export { STORE_SCHEMA_VERSION } from './store-schema.js';
import type { ReadModelSession } from './model.js';
import {
  READ_MODEL_FILE,
  READ_MODEL_VERSION,
  STALE_LOADABLE_VERSIONS,
  isParserVersion,
  isPersistedIgnored,
  isSummary,
  isUnit,
  parsePersistedText,
  type LoadedReadModel,
  type PersistedIgnored,
} from './persist.js';

/**
 * SQLite persistence for the read-model projection.
 *
 * The JSON projection (`READ_MODEL_VERSION=11`) is the legacy input format:
 * on boot a v11 JSON file is imported losslessly into this store in the store
 * worker without reparsing any transcript. `STORE_SCHEMA_VERSION` is a
 * separate version for the SQLite shape itself; one writer connection (the
 * store worker) owns the file, writes only the dirty sessions in one
 * transaction per batch, and keeps the WAL bounded with autocheckpoint,
 * truncating checkpoints and incremental vacuum. The database remains a
 * disposable cache: a corrupt or incompatible store is quarantined next to
 * the original (`*.bak-<stamp>`) and rebuilt.
 */

export const STORE_TAIL_BUDGET_BYTES = 64 * 1024 * 1024;
export const STORE_TAIL_META_BUDGET_BYTES = 16 * 1024 * 1024;
export const READ_MODEL_DB_FILE = path.join(STATE_DIR, 'read-model.sqlite');
export const READ_MODEL_LEGACY_FILE = READ_MODEL_FILE;

/** Small fixed page cache/mmap caps, accounted in the performance snapshot. */
export const STORE_CACHE_SIZE_KIB = 2048;
export const STORE_MMAP_SIZE_BYTES = 1024 * 1024;
export const STORE_WAL_AUTOCHECKPOINT_PAGES = 256;
export const STORE_JOURNAL_SIZE_LIMIT_BYTES = 8 * 1024 * 1024;
export const STORE_WAL_CHECKPOINT_THRESHOLD_BYTES = 4 * 1024 * 1024;
export const STORE_CHECKPOINT_IDLE_MS = 1500;
const INCREMENTAL_VACUUM_PAGES = 256;
const DEFAULT_LOAD_BATCH_SIZE = 64;

const DDL = `
CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT, WITHOUT ROWID;

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  backend TEXT NOT NULL,
  file TEXT NOT NULL,
  key TEXT NOT NULL,
  parser_version INTEGER NOT NULL,
  summary_json TEXT NOT NULL,
  substantive INTEGER NOT NULL,
  has_units INTEGER NOT NULL,
  units_truncated INTEGER,
  units_dropped INTEGER
) STRICT, WITHOUT ROWID;

-- Schema 2 keeps unit rows in an ordinary rowid table: WITHOUT ROWID index
-- pages cap local payload near 1 KiB, which spilled every ~1.8 KiB unit onto
-- its own mostly-empty overflow page. The composite primary key still indexes
-- (session_id, position); the table payload packs two rows per page.
CREATE TABLE units (
  session_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  role TEXT NOT NULL,
  timestamp TEXT,
  turn_id TEXT,
  text TEXT NOT NULL,
  PRIMARY KEY (session_id, position),
  FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
) STRICT;

CREATE TABLE ignored (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL,
  file TEXT NOT NULL,
  backend TEXT NOT NULL,
  parser_version INTEGER NOT NULL
) STRICT, WITHOUT ROWID;

CREATE TABLE discovered_paths (
  path TEXT PRIMARY KEY
) STRICT, WITHOUT ROWID;

-- Schema 3: bounded tail projections and full metadata are separate from the
-- list summary so they can be budgeted and evicted independently. Schema 5
-- stores the projection as zstd-compressed tail_data; tail_bytes remains
-- the logical JSON UTF-8 byte length used by the 64 MiB budget.
CREATE TABLE session_tails (
  session_id TEXT PRIMARY KEY,
  meta_version TEXT NOT NULL,
  content_order_json TEXT NOT NULL,
  tail_data BLOB NOT NULL,
  tail_bytes INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT, WITHOUT ROWID;

CREATE TABLE session_tail_meta (
  session_id TEXT NOT NULL,
  meta_version TEXT NOT NULL,
  chunk INTEGER NOT NULL,
  data TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, meta_version, chunk)
) STRICT, WITHOUT ROWID;

CREATE INDEX idx_session_tails_updated ON session_tails(updated_at);
CREATE INDEX idx_session_tail_meta_updated ON session_tail_meta(updated_at);
`;

/** Schema additions applied in place when opening a legacy store. */
const TAIL_SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS session_tails (
  session_id TEXT PRIMARY KEY,
  meta_version TEXT NOT NULL,
  content_order_json TEXT NOT NULL,
  tail_data BLOB NOT NULL,
  tail_bytes INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT, WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS session_tail_meta (
  session_id TEXT NOT NULL,
  meta_version TEXT NOT NULL,
  chunk INTEGER NOT NULL,
  data TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, meta_version, chunk)
) STRICT, WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_session_tails_updated ON session_tails(updated_at);
CREATE INDEX IF NOT EXISTS idx_session_tail_meta_updated ON session_tail_meta(updated_at);
`;

/** One versioned tail projection row. */
export interface StoredTailRecord {
  metaVersion: string;
  contentOrder: ContentOrder;
  tail: ProjectedTail;
  /** Persisted LRU stamp restored as `tailUsedAt` on boot. */
  updatedAt: number;
}

export interface StoreTailWrite {
  id: string;
  /** `null` deletes the projection row. */
  record: StoredTailRecord | null;
}

export interface TailMetaData {
  turns?: unknown[];
  branches?: unknown[];
  tasks?: unknown[];
}

export interface StoreTailMetaWrite {
  id: string;
  metaVersion: string;
  /** `null` deletes every stored metadata version for this session. */
  meta: TailMetaData | null;
}

export interface StoreWriteBatchExtras {
  tails?: StoreTailWrite[];
  tailMetas?: StoreTailMetaWrite[];
}

export interface StoreSessionWrite {
  id: string;
  /** `null` deletes the row. */
  record: ReadModelSession | null;
}

export interface StoreIgnoredWrite {
  id: string;
  /** `null` deletes the row. */
  record: PersistedIgnored | null;
}

export interface StoreWriteBatch extends StoreWriteBatchExtras {
  sessions: StoreSessionWrite[];
  ignored?: StoreIgnoredWrite[];
  /** Full replacement when present (a small set of project roots). */
  discoveredPaths?: string[];
  builtAt?: string | null;
}

export interface StoreWriteResult {
  writes: number;
  bytes: number;
  sessionsUpserted: number;
  sessionsDeleted: number;
  ignoredUpserted: number;
  ignoredDeleted: number;
  tailsUpserted?: number;
  tailsDeleted?: number;
  tailMetasUpserted?: number;
  tailMetasDeleted?: number;
  evictedTailIds?: string[];
  evictedTailMetaKeys?: string[];
  dbBytes: number;
  walBytes: number;
  shmBytes: number;
}

export interface StoreCheckpointResult {
  mode: string;
  busy: number;
  log: number;
  checkpointed: number;
  dbBytes: number;
  walBytes: number;
  shmBytes: number;
}

export interface StoreVacuumResult {
  freedPages: number;
  freelistCount: number;
  dbBytes: number;
  walBytes: number;
  shmBytes: number;
}

export interface StoreStats {
  dbBytes: number;
  walBytes: number;
  shmBytes: number;
  cacheSizeKib: number;
  mmapSizeBytes: number;
  walAutocheckpointPages: number;
  journalMode: string;
  autoVacuum: number;
  pageCount: number;
  pageSize: number;
  freelistCount: number;
  userVersion: number;
  writes: number;
  writeBytes: number;
  checkpoints: number;
  checkpointTruncates: number;
  vacuumPagesFreed: number;
  /** Persisted tail projections and complete metadata payload bytes. */
  tailStoredRows: number;
  tailStoredBytes: number;
  tailMetaStoredRows: number;
  tailMetaStoredBytes: number;
}

export interface StoreLoadBatch {
  sessions: ReadModelSession[];
  units: Array<[string, SearchUnit[]]>;
  /** Versioned tail projections attached to sessions in this batch. */
  tails?: Array<[string, StoredTailRecord]>;
  /** Persisted tail rows that were corrupt, invalid or over budget; clear both tables on boot. */
  staleTailIds?: string[];
  /** Sessions whose stored units were invalid and were dropped during load. */
  droppedUnitSessions?: string[];
}

export interface StoreLoadResult {
  version: number | null;
  builtAt: string | null;
  discoveredPaths: string[];
  ignored: Array<[string, PersistedIgnored]>;
  source: 'sqlite' | 'imported' | 'fresh' | 'rebuilt';
  reason?: string;
  droppedSessions: number;
  droppedUnits: number;
  writes: number;
  writeBytes: number;
  backupFiles: string[];
  stats: StoreStats;
}

export class StoreLoadCanceledError extends Error {
  constructor() {
    super('read-model store load canceled');
    this.name = 'StoreLoadCanceledError';
  }
}

export interface StoreOpenState {
  status: 'existing' | 'created' | 'rebuilt';
  hasProjection: boolean;
  reason?: string;
  backupFiles: string[];
}

function fileBytes(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

function stampNow(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function ensureStoreDir(dbPath: string): void {
  const dir = path.dirname(dbPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    /* the state directory may be managed by an outer sandbox */
  }
}

function secureStoreFiles(dbPath: string): void {
  for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      if (fs.existsSync(file)) fs.chmodSync(file, 0o600);
    } catch {
      /* best-effort on filesystems without POSIX modes */
    }
  }
}

function quarantineFiles(dbPath: string, stamp: string): string[] {
  const moved: string[] = [];
  for (const suffix of ['', '-wal', '-shm']) {
    const from = `${dbPath}${suffix}`;
    if (!fs.existsSync(from)) continue;
    const target = `${dbPath}.bak-${stamp}${suffix}`;
    try {
      fs.renameSync(from, target);
      moved.push(target);
    } catch {
      /* a vanished/locked file is reported by the caller when the db still exists */
    }
  }
  pruneQuarantineBackups(dbPath);
  return moved;
}

function quarantineLegacyJson(file: string, stamp: string): string | null {
  if (!fs.existsSync(file)) return null;
  const target = `${file}.bak-${stamp}`;
  try {
    fs.renameSync(file, target);
    pruneQuarantineBackups(file);
    return target;
  } catch {
    return null;
  }
}

/** Keep the most recent quarantined backups; older ones are plain discardable copies. */
const QUARANTINE_BACKUPS_KEEP = 3;

function pruneQuarantineBackups(basePath: string): void {
  const dir = path.dirname(basePath);
  const prefix = `${path.basename(basePath)}.bak-`;
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return;
  }
  const stamps = new Set<string>();
  for (const name of entries) {
    if (!name.startsWith(prefix)) continue;
    let stamp = name.slice(prefix.length);
    if (stamp.endsWith('-wal') || stamp.endsWith('-shm')) stamp = stamp.slice(0, -4);
    stamps.add(stamp);
  }
  const ordered = [...stamps].sort().reverse();
  for (const stamp of ordered.slice(QUARANTINE_BACKUPS_KEEP)) {
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        fs.rmSync(path.join(dir, `${path.basename(basePath)}.bak-${stamp}${suffix}`), { force: true });
      } catch {
        /* best-effort cleanup */
      }
    }
  }
}

function pragmaNumber(db: DatabaseSync, name: string): number {
  const row = db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown> | undefined;
  const value = row ? Object.values(row)[0] : undefined;
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function pragmaString(db: DatabaseSync, name: string): string {
  const row = db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown> | undefined;
  const value = row ? Object.values(row)[0] : undefined;
  return typeof value === 'string' ? value : '';
}

function quickCheckOk(db: DatabaseSync): boolean {
  try {
    const row = db.prepare('PRAGMA quick_check').get() as Record<string, unknown> | undefined;
    const value = row ? Object.values(row)[0] : undefined;
    return value === 'ok';
  } catch {
    return false;
  }
}

function hasAnyTable(db: DatabaseSync): boolean {
  const row = db
    .prepare(`SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1`)
    .get() as { found?: number } | undefined;
  return row?.found === 1;
}

function tableExists(db: DatabaseSync, name: string): boolean {
  const row = db.prepare(`SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1`).get(name) as
    | { found?: number }
    | undefined;
  return row?.found === 1;
}

function readMeta(db: DatabaseSync, key: string): string | null {
  if (!tableExists(db, 'meta')) return null;
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value?: string } | undefined;
  return typeof row?.value === 'string' ? row.value : null;
}

function writeMeta(db: DatabaseSync, key: string, value: string): void {
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
    key,
    value,
  );
}

function configureConnection(db: DatabaseSync, fresh: boolean): void {
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA temp_store = MEMORY');
  db.exec(`PRAGMA cache_size = -${STORE_CACHE_SIZE_KIB}`);
  db.exec(`PRAGMA mmap_size = ${STORE_MMAP_SIZE_BYTES}`);
  db.exec('PRAGMA foreign_keys = ON');
  if (fresh) {
    // Must be set before the first table is created.
    db.exec('PRAGMA auto_vacuum = INCREMENTAL');
  }
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec(`PRAGMA wal_autocheckpoint = ${STORE_WAL_AUTOCHECKPOINT_PAGES}`);
  db.exec(`PRAGMA journal_size_limit = ${STORE_JOURNAL_SIZE_LIMIT_BYTES}`);
}

function encodeSummary(record: ReadModelSession): string {
  // `activity` names a live step of an open turn; it must not survive a
  // restart (same transformation as the legacy JSON projection).
  const { activity: _activity, ...summary } = record.summary;
  return JSON.stringify(summary);
}

function assertSessionRecord(record: ReadModelSession): string {
  if (
    !record ||
    typeof record.id !== 'string' ||
    typeof record.file !== 'string' ||
    typeof record.key !== 'string' ||
    (record.backend !== 'claude-code' && record.backend !== 'codex') ||
    typeof record.substantive !== 'boolean' ||
    !isParserVersion(record.parserVersion) ||
    !isSummary(record.summary) ||
    record.summary.id !== record.id
  ) {
    throw new Error(`invalid read-model session record: ${String((record as { id?: unknown } | null)?.id)}`);
  }
  if (record.units !== undefined) {
    if (!Array.isArray(record.units) || !record.units.every(isUnit)) {
      throw new Error(`invalid read-model units for session ${record.id}`);
    }
    if (record.unitsTruncated !== undefined && typeof record.unitsTruncated !== 'boolean') {
      throw new Error(`invalid unitsTruncated for session ${record.id}`);
    }
    if (
      record.unitsDropped !== undefined &&
      (typeof record.unitsDropped !== 'number' || !Number.isInteger(record.unitsDropped) || record.unitsDropped < 0)
    ) {
      throw new Error(`invalid unitsDropped for session ${record.id}`);
    }
  }
  return encodeSummary(record);
}

interface DecodedSessionRow {
  id?: string;
  backend?: string;
  file?: string;
  key?: string;
  parser_version?: number;
  summary_json?: string;
  substantive?: number;
  has_units?: number;
  units_truncated?: number | null;
  units_dropped?: number | null;
}

function decodeSessionRow(row: DecodedSessionRow): ReadModelSession | null {
  if (typeof row.id !== 'string' || typeof row.file !== 'string' || typeof row.key !== 'string') return null;
  if (row.backend !== 'claude-code' && row.backend !== 'codex') return null;
  if (!isParserVersion(row.parser_version)) return null;
  if (row.substantive !== 0 && row.substantive !== 1) return null;
  if (row.has_units !== 0 && row.has_units !== 1) return null;
  if (typeof row.summary_json !== 'string') return null;
  let summary: unknown;
  try {
    summary = JSON.parse(row.summary_json);
  } catch {
    return null;
  }
  if (!isSummary(summary)) return null;
  return {
    id: row.id,
    backend: row.backend,
    file: row.file,
    key: row.key,
    parserVersion: row.parser_version,
    summary,
    substantive: row.substantive === 1,
  };
}

function decompressTailData(data: unknown, expectedBytes: unknown): string | null {
  if (!(data instanceof Uint8Array)) return null;
  if (
    typeof expectedBytes !== 'number' ||
    !Number.isInteger(expectedBytes) ||
    expectedBytes < 0 ||
    expectedBytes > TAIL_PROJECTION_MAX_BYTES
  ) {
    return null;
  }
  try {
    const out = zstdDecompressSync(data, { maxOutputLength: TAIL_PROJECTION_MAX_BYTES });
    const buffer = Buffer.isBuffer(out) ? out : Buffer.from(out);
    if (buffer.byteLength !== expectedBytes) return null;
    const json = buffer.toString('utf8');
    if (Buffer.byteLength(json) !== expectedBytes) return null;
    return json;
  } catch {
    return null;
  }
}

function decodeTailRecord(
  metaVersion: string,
  contentOrderJson: unknown,
  tailJson: string,
  updatedAt: number = Date.now(),
): StoredTailRecord | null {
  try {
    const contentOrder = JSON.parse(String(contentOrderJson)) as ContentOrder;
    const order = contentOrder as { epoch?: unknown; ms?: unknown; seq?: unknown };
    if (
      typeof order.epoch !== 'string' ||
      typeof order.ms !== 'number' ||
      typeof order.seq !== 'number' ||
      !Number.isFinite(order.ms) ||
      !Number.isFinite(order.seq)
    ) {
      return null;
    }
    const tail = JSON.parse(tailJson) as ProjectedTail;
    if (!tail || typeof tail !== 'object' || !Array.isArray(tail.items)) return null;
    if (!tail.summary || typeof tail.summary !== 'object') return null;
    if (tail.schemaVersion !== TAIL_PROJECTION_SCHEMA_VERSION) return null;
    if (typeof tail.staticBytes !== 'number' || !Number.isFinite(tail.staticBytes)) return null;
    const actualBytes = Buffer.byteLength(tailJson);
    if (tail.staticBytes !== actualBytes || actualBytes > TAIL_PROJECTION_MAX_BYTES) return null;
    const metadata = {
      ...(tail.turns ? { turns: tail.turns } : {}),
      ...(tail.branches ? { branches: tail.branches } : {}),
      ...(tail.tasks ? { tasks: tail.tasks } : {}),
      ...(tail.metadataOmitted ? { metadataOmitted: tail.metadataOmitted } : {}),
    };
    if (Buffer.byteLength(JSON.stringify(metadata)) > TAIL_METADATA_MAX_BYTES) return null;
    return {
      metaVersion,
      contentOrder,
      tail,
      updatedAt: typeof updatedAt === 'number' && Number.isFinite(updatedAt) ? updatedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

interface DecodedUnitRow {
  id?: string;
  item_id?: string;
  role?: string;
  timestamp?: string | null;
  turn_id?: string | null;
  text?: string;
}

function decodeUnitRow(row: DecodedUnitRow): SearchUnit | null {
  if (typeof row.id !== 'string' || typeof row.item_id !== 'string' || typeof row.text !== 'string') return null;
  if (row.role !== 'user' && row.role !== 'assistant' && row.role !== 'recap') return null;
  if (row.timestamp !== null && typeof row.timestamp !== 'string') return null;
  if (row.turn_id !== undefined && row.turn_id !== null && typeof row.turn_id !== 'string') return null;
  return {
    id: row.id,
    itemId: row.item_id,
    role: row.role,
    timestamp: row.timestamp ?? null,
    ...(typeof row.turn_id === 'string' ? { turnId: row.turn_id } : {}),
    text: row.text,
  };
}

function bytesOf(value: string | null | undefined): number {
  return typeof value === 'string' ? Buffer.byteLength(value) : 0;
}

export class ReadModelSqliteStore {
  readonly dbPath: string;
  private db: DatabaseSync | null = null;
  private openState: StoreOpenState = { status: 'created', hasProjection: false, backupFiles: [] };
  private insertSessionStmt: ReturnType<DatabaseSync['prepare']> | null = null;
  private deleteSessionStmt: ReturnType<DatabaseSync['prepare']> | null = null;
  private deleteUnitsStmt: ReturnType<DatabaseSync['prepare']> | null = null;
  private insertUnitStmt: ReturnType<DatabaseSync['prepare']> | null = null;
  private insertIgnoredStmt: ReturnType<DatabaseSync['prepare']> | null = null;
  private deleteIgnoredStmt: ReturnType<DatabaseSync['prepare']> | null = null;
  private insertPathStmt: ReturnType<DatabaseSync['prepare']> | null = null;
  private deletePathsStmt: ReturnType<DatabaseSync['prepare']> | null = null;
  private upsertTailStmt: ReturnType<DatabaseSync['prepare']> | null = null;
  private deleteTailStmt: ReturnType<DatabaseSync['prepare']> | null = null;
  private selectTailStmt: ReturnType<DatabaseSync['prepare']> | null = null;
  private deleteTailMetaStmt: ReturnType<DatabaseSync['prepare']> | null = null;
  private deleteTailMetaVersionStmt: ReturnType<DatabaseSync['prepare']> | null = null;
  private insertTailMetaStmt: ReturnType<DatabaseSync['prepare']> | null = null;
  private selectTailMetaStmt: ReturnType<DatabaseSync['prepare']> | null = null;
  private writes = 0;
  private writeBytes = 0;
  private checkpoints = 0;
  private checkpointTruncates = 0;
  private vacuumPagesFreed = 0;

  constructor(dbPath: string = READ_MODEL_DB_FILE) {
    this.dbPath = dbPath;
  }

  open(): StoreOpenState {
    if (this.db) throw new Error('read-model store already open');
    ensureStoreDir(this.dbPath);
    const existed = fs.existsSync(this.dbPath);
    let state: StoreOpenState = { status: 'created', hasProjection: false, backupFiles: [] };
    let db: DatabaseSync | null = null;
    try {
      if (existed) {
        db = new DatabaseSync(this.dbPath);
        const version = pragmaNumber(db, 'user_version');
        const tables = hasAnyTable(db);
        const ok = quickCheckOk(db);
        if (!ok) {
          throw new Error('quick_check failed');
        }
        if (version === 2) {
          // Schema 2 -> 5 in place keeps summary/units/ignored/paths and the
          // read-model version intact; no transcript is reparsed. The new
          // compressed tail tables start empty so no legacy tail rows survive.
          const metaVersion = readMeta(db, 'read_model_version');
          if (metaVersion !== String(READ_MODEL_VERSION)) {
            throw new Error(`unsupported projection version ${String(metaVersion)}`);
          }
          db.exec('BEGIN IMMEDIATE');
          try {
            db.exec(TAIL_SCHEMA_DDL);
            db.exec(`PRAGMA user_version = ${STORE_SCHEMA_VERSION}`);
            db.exec('COMMIT');
          } catch (error) {
            try {
              db.exec('ROLLBACK');
            } catch {
              /* keep original error */
            }
            throw error;
          }
          configureConnection(db, false);
          this.db = db;
          this.openState = { status: 'existing', hasProjection: true, backupFiles: [] };
          secureStoreFiles(this.dbPath);
          return this.openState;
        }
        if (version === 3 || version === 4) {
          // Schema 3 stored pre-redesign projections and schema 4 stored
          // plaintext tail_json. Drop both tail tables in the same transaction
          // and recreate the schema 5 compressed tables, keeping
          // sessions/units/ignored/paths intact.
          const metaVersion = readMeta(db, 'read_model_version');
          if (metaVersion !== String(READ_MODEL_VERSION)) {
            throw new Error(`unsupported projection version ${String(metaVersion)}`);
          }
          db.exec('BEGIN IMMEDIATE');
          try {
            db.exec('DROP TABLE IF EXISTS session_tails; DROP TABLE IF EXISTS session_tail_meta;');
            db.exec(TAIL_SCHEMA_DDL);
            db.exec(`PRAGMA user_version = ${STORE_SCHEMA_VERSION}`);
            db.exec('COMMIT');
          } catch (error) {
            try {
              db.exec('ROLLBACK');
            } catch {
              /* keep original error */
            }
            throw error;
          }
          configureConnection(db, false);
          this.db = db;
          this.openState = { status: 'existing', hasProjection: true, backupFiles: [] };
          secureStoreFiles(this.dbPath);
          return this.openState;
        }
        if (version === STORE_SCHEMA_VERSION) {
          const metaVersion = readMeta(db, 'read_model_version');
          if (metaVersion === String(READ_MODEL_VERSION)) {
            configureConnection(db, false);
            this.db = db;
            this.openState = { status: 'existing', hasProjection: true, backupFiles: [] };
            secureStoreFiles(this.dbPath);
            return this.openState;
          }
          if (metaVersion === null) {
            const sessionCount = Number(
              (db.prepare('SELECT count(*) AS count FROM sessions').get() as { count?: number } | undefined)?.count ??
                0,
            );
            if (sessionCount === 0) {
              // Previously initialized but never wrote a projection: reuse it.
              configureConnection(db, false);
              this.db = db;
              this.openState = { status: 'existing', hasProjection: false, backupFiles: [] };
              secureStoreFiles(this.dbPath);
              return this.openState;
            }
          }
          throw new Error(`unsupported projection version ${String(metaVersion)}`);
        }
        if (version === 0 && !tables) {
          // Empty file (for example created by an interrupted first boot).
          configureConnection(db, true);
          this.createSchema(db);
          this.db = db;
          this.openState = { status: 'created', hasProjection: false, backupFiles: [] };
          secureStoreFiles(this.dbPath);
          return this.openState;
        }
        throw new Error(`unsupported store schema version ${version}`);
      }
    } catch (error) {
      try {
        db?.close();
      } catch {
        /* already closed */
      }
      db = null;
      const stamp = stampNow();
      const moved = quarantineFiles(this.dbPath, stamp);
      state = {
        status: 'rebuilt',
        hasProjection: false,
        reason: error instanceof Error ? error.message : String(error),
        backupFiles: moved,
      };
      if (fs.existsSync(this.dbPath)) {
        throw new Error(`failed to quarantine corrupt read-model store: ${state.reason}`);
      }
    }
    // Fresh database: either didn't exist or the old one was quarantined.
    if (!existed) {
      // Orphan sidecars without a DB cannot be attached to a newly created
      // store and may contain stale pages; remove them before creating.
      for (const suffix of ['-wal', '-shm']) {
        try {
          fs.rmSync(`${this.dbPath}${suffix}`, { force: true });
        } catch {
          /* ignore */
        }
      }
    }
    db = new DatabaseSync(this.dbPath);
    configureConnection(db, true);
    this.createSchema(db);
    this.db = db;
    this.openState = existed ? state : { status: 'created', hasProjection: false, backupFiles: [] };
    secureStoreFiles(this.dbPath);
    return this.openState;
  }

  private createSchema(db: DatabaseSync): void {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(DDL);
      db.exec(`PRAGMA user_version = ${STORE_SCHEMA_VERSION}`);
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* keep the original error */
      }
      throw error;
    }
  }

  private requireDb(): DatabaseSync {
    if (!this.db) throw new Error('read-model store is not open');
    return this.db;
  }

  private prepareStatements(): void {
    const db = this.requireDb();
    this.insertSessionStmt ??= db.prepare(`
      INSERT INTO sessions (id, backend, file, key, parser_version, summary_json, substantive, has_units, units_truncated, units_dropped)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        backend = excluded.backend,
        file = excluded.file,
        key = excluded.key,
        parser_version = excluded.parser_version,
        summary_json = excluded.summary_json,
        substantive = excluded.substantive,
        has_units = excluded.has_units,
        units_truncated = excluded.units_truncated,
        units_dropped = excluded.units_dropped
    `);
    this.deleteSessionStmt ??= db.prepare('DELETE FROM sessions WHERE id = ?');
    this.deleteUnitsStmt ??= db.prepare('DELETE FROM units WHERE session_id = ?');
    this.insertUnitStmt ??= db.prepare(`
      INSERT INTO units (session_id, position, id, item_id, role, timestamp, turn_id, text)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.insertIgnoredStmt ??= db.prepare(`
      INSERT INTO ignored (id, key, file, backend, parser_version)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        key = excluded.key,
        file = excluded.file,
        backend = excluded.backend,
        parser_version = excluded.parser_version
    `);
    this.deleteIgnoredStmt ??= db.prepare('DELETE FROM ignored WHERE id = ?');
    this.insertPathStmt ??= db.prepare('INSERT OR IGNORE INTO discovered_paths (path) VALUES (?)');
    this.deletePathsStmt ??= db.prepare('DELETE FROM discovered_paths');
    this.upsertTailStmt ??= db.prepare(`
      INSERT INTO session_tails (session_id, meta_version, content_order_json, tail_data, tail_bytes, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        meta_version = excluded.meta_version,
        content_order_json = excluded.content_order_json,
        tail_data = excluded.tail_data,
        tail_bytes = excluded.tail_bytes,
        updated_at = excluded.updated_at
    `);
    this.deleteTailStmt ??= db.prepare('DELETE FROM session_tails WHERE session_id = ?');
    this.selectTailStmt ??= db.prepare(
      'SELECT session_id, meta_version, content_order_json, tail_data, tail_bytes, updated_at FROM session_tails WHERE session_id = ?',
    );
    this.deleteTailMetaStmt ??= db.prepare('DELETE FROM session_tail_meta WHERE session_id = ?');
    this.deleteTailMetaVersionStmt ??= db.prepare(
      'DELETE FROM session_tail_meta WHERE session_id = ? AND meta_version = ?',
    );
    this.insertTailMetaStmt ??= db.prepare(`
      INSERT INTO session_tail_meta (session_id, meta_version, chunk, data, bytes, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    this.selectTailMetaStmt ??= db.prepare(
      'SELECT chunk, data FROM session_tail_meta WHERE session_id = ? AND meta_version = ? ORDER BY chunk',
    );
  }

  private insertSessionRecord(record: ReadModelSession, summaryJson: string): number {
    this.prepareStatements();
    const hasUnits = record.units !== undefined;
    const truncated = record.units && record.unitsTruncated === true ? 1 : null;
    const dropped =
      record.units && typeof record.unitsDropped === 'number' && record.unitsDropped > 0 ? record.unitsDropped : null;
    this.insertSessionStmt!.run(
      record.id,
      record.backend,
      record.file,
      record.key,
      record.parserVersion,
      summaryJson,
      record.substantive ? 1 : 0,
      hasUnits ? 1 : 0,
      truncated,
      dropped,
    );
    this.deleteUnitsStmt!.run(record.id);
    let bytes =
      bytesOf(record.id) + bytesOf(record.backend) + bytesOf(record.file) + bytesOf(record.key) + bytesOf(summaryJson);
    if (record.units) {
      for (let position = 0; position < record.units.length; position += 1) {
        const unit = record.units[position]!;
        this.insertUnitStmt!.run(
          record.id,
          position,
          unit.id,
          unit.itemId,
          unit.role,
          unit.timestamp,
          unit.turnId ?? null,
          unit.text,
        );
        bytes +=
          bytesOf(unit.id) +
          bytesOf(unit.itemId) +
          bytesOf(unit.role) +
          bytesOf(unit.timestamp) +
          bytesOf(unit.turnId) +
          bytesOf(unit.text);
      }
    }
    return bytes;
  }

  /** Apply one dirty batch atomically; any thrown encoding/SQL error rolls back. */
  applyBatch(batch: StoreWriteBatch): StoreWriteResult {
    const db = this.requireDb();
    this.prepareStatements();
    let bytes = 0;
    let sessionsUpserted = 0;
    let sessionsDeleted = 0;
    let ignoredUpserted = 0;
    let ignoredDeleted = 0;
    let tailsUpserted = 0;
    let tailsDeleted = 0;
    let tailMetasUpserted = 0;
    let tailMetasDeleted = 0;
    const encoded: Array<{ record: ReadModelSession; summaryJson: string }> = [];
    let evicted: { tailIds: string[]; metaKeys: string[] } = { tailIds: [], metaKeys: [] };
    // Encode and validate before opening the transaction so a malformed record
    // cannot leave a half-written batch even before rollback.
    for (const write of batch.sessions) {
      if (write.record === null) continue;
      if (write.record.id !== write.id) throw new Error(`session batch id mismatch: ${write.id}`);
      const summaryJson = assertSessionRecord(write.record);
      encoded.push({ record: write.record, summaryJson });
    }
    for (const write of batch.ignored ?? []) {
      if (write.record === null) continue;
      if (!isPersistedIgnored(write.record)) throw new Error(`invalid ignored record: ${write.id}`);
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const write of batch.sessions) {
        if (write.record === null) {
          this.deleteUnitsStmt!.run(write.id);
          const result = this.deleteSessionStmt!.run(write.id) as { changes?: number };
          if ((result.changes ?? 0) > 0) sessionsDeleted += 1;
          this.deleteTailStmt!.run(write.id);
          this.deleteTailMetaStmt!.run(write.id);
          bytes += bytesOf(write.id);
          continue;
        }
      }
      for (const item of encoded) {
        bytes += this.insertSessionRecord(item.record, item.summaryJson);
        sessionsUpserted += 1;
      }
      for (const write of batch.ignored ?? []) {
        if (write.record === null) {
          const result = this.deleteIgnoredStmt!.run(write.id) as { changes?: number };
          if ((result.changes ?? 0) > 0) ignoredDeleted += 1;
          bytes += bytesOf(write.id);
          continue;
        }
        const record = write.record;
        this.insertIgnoredStmt!.run(write.id, record.key, record.file, record.backend, record.parserVersion);
        bytes += bytesOf(write.id) + bytesOf(record.key) + bytesOf(record.file) + bytesOf(record.backend);
        ignoredUpserted += 1;
      }
      if (batch.discoveredPaths !== undefined) {
        this.deletePathsStmt!.run();
        for (const candidate of batch.discoveredPaths) {
          if (typeof candidate !== 'string' || !candidate) continue;
          this.insertPathStmt!.run(candidate);
          bytes += bytesOf(candidate);
        }
      }
      for (const write of batch.tails ?? []) {
        if (write.record === null) {
          const result = this.deleteTailStmt!.run(write.id) as { changes?: number };
          if ((result.changes ?? 0) > 0) tailsDeleted += 1;
          bytes += bytesOf(write.id);
          continue;
        }
        const record = write.record;
        const tailJson = JSON.stringify(record.tail);
        const tailBytes = Buffer.byteLength(tailJson);
        const tailBlob = zstdCompressSync(Buffer.from(tailJson, 'utf8'));
        this.upsertTailStmt!.run(
          write.id,
          record.metaVersion,
          JSON.stringify(record.contentOrder),
          tailBlob,
          tailBytes,
          typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt) ? record.updatedAt : Date.now(),
        );
        bytes += bytesOf(write.id) + tailBlob.byteLength;
        tailsUpserted += 1;
      }
      for (const write of batch.tailMetas ?? []) {
        if (write.meta === null) {
          const result = this.deleteTailMetaStmt!.run(write.id) as { changes?: number };
          if ((result.changes ?? 0) > 0) tailMetasDeleted += 1;
          bytes += bytesOf(write.id);
          continue;
        }
        const metaJson = JSON.stringify(write.meta);
        const metaBytes = Buffer.byteLength(metaJson);
        this.deleteTailMetaVersionStmt!.run(write.id, write.metaVersion);
        if (metaBytes <= 1024 * 1024) {
          const chunkChars = 128 * 1024;
          const now = Date.now();
          let chunk = 0;
          let offset = 0;
          while (offset < metaJson.length) {
            let end = Math.min(offset + chunkChars, metaJson.length);
            // SQLite TEXT stores UTF-8: never split a surrogate pair across
            // chunks, or each half becomes U+FFFD once persisted.
            if (end < metaJson.length && end > offset + 1) {
              const code = metaJson.charCodeAt(end - 1);
              if (code >= 0xd800 && code <= 0xdbff) end -= 1;
            }
            const data = metaJson.slice(offset, end);
            this.insertTailMetaStmt!.run(write.id, write.metaVersion, chunk, data, Buffer.byteLength(data), now);
            chunk += 1;
            offset = end;
          }
          bytes += metaBytes + bytesOf(write.id);
          tailMetasUpserted += 1;
        } else {
          tailMetasDeleted += 1;
        }
      }
      if (batch.builtAt !== undefined) {
        writeMeta(db, 'built_at', batch.builtAt ?? '');
        bytes += bytesOf(batch.builtAt ?? '');
      }
      writeMeta(db, 'read_model_version', String(READ_MODEL_VERSION));
      writeMeta(db, 'updated_at', String(Date.now()));
      bytes += 24;
      evicted = this.enforceTailBudgets(db);
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* the original error is the useful one */
      }
      throw error;
    }
    this.writes += 1;
    this.writeBytes += bytes;
    secureStoreFiles(this.dbPath);
    if (sessionsDeleted > 0) {
      // Reclaim a bounded chunk now; the idle worker drains the rest.
      this.incrementalVacuum(INCREMENTAL_VACUUM_PAGES);
    }
    const walBytes = fileBytes(`${this.dbPath}-wal`);
    if (walBytes >= STORE_WAL_CHECKPOINT_THRESHOLD_BYTES) {
      this.checkpoint('TRUNCATE');
    }
    return {
      writes: 1,
      bytes,
      sessionsUpserted,
      sessionsDeleted,
      ignoredUpserted,
      ignoredDeleted,
      tailsUpserted,
      tailsDeleted,
      tailMetasUpserted,
      tailMetasDeleted,
      ...(evicted.tailIds.length > 0 ? { evictedTailIds: evicted.tailIds } : {}),
      ...(evicted.metaKeys.length > 0 ? { evictedTailMetaKeys: evicted.metaKeys } : {}),
      dbBytes: fileBytes(this.dbPath),
      walBytes: fileBytes(`${this.dbPath}-wal`),
      shmBytes: fileBytes(`${this.dbPath}-shm`),
    };
  }

  /**
   * Enforce the two independent SQLite budgets. Only the oldest rows on disk
   * are dropped (callers evict the matching memory entries from the returned
   * ids); a projection never disappears from disk just because memory is full.
   */
  private enforceTailBudgets(db: DatabaseSync): { tailIds: string[]; metaKeys: string[] } {
    const tailIds: string[] = [];
    const metaKeys: string[] = [];
    const tailBudget = STORE_TAIL_BUDGET_BYTES;
    let tailBytes = Number(
      (db.prepare('SELECT COALESCE(SUM(tail_bytes), 0) AS total FROM session_tails').get() as { total?: number })
        ?.total ?? 0,
    );
    if (tailBytes > tailBudget) {
      const rows = db
        .prepare('SELECT session_id, tail_bytes FROM session_tails ORDER BY updated_at ASC, session_id ASC')
        .all() as Array<{ session_id?: string; tail_bytes?: number }>;
      const del = db.prepare('DELETE FROM session_tails WHERE session_id = ?');
      for (const row of rows) {
        if (tailBytes <= tailBudget || typeof row.session_id !== 'string') break;
        del.run(row.session_id);
        tailBytes -= Number(row.tail_bytes ?? 0);
        tailIds.push(row.session_id);
      }
    }
    const metaBudget = STORE_TAIL_META_BUDGET_BYTES;
    let metaBytes = Number(
      (db.prepare('SELECT COALESCE(SUM(bytes), 0) AS total FROM session_tail_meta').get() as { total?: number })
        ?.total ?? 0,
    );
    if (metaBytes > metaBudget) {
      const groups = db
        .prepare(
          `SELECT session_id, meta_version, SUM(bytes) AS bytes, MAX(updated_at) AS updated_at
           FROM session_tail_meta GROUP BY session_id, meta_version ORDER BY updated_at ASC`,
        )
        .all() as Array<{ session_id?: string; meta_version?: string; bytes?: number }>;
      const del = db.prepare('DELETE FROM session_tail_meta WHERE session_id = ? AND meta_version = ?');
      for (const group of groups) {
        if (metaBytes <= metaBudget || typeof group.session_id !== 'string' || typeof group.meta_version !== 'string') {
          break;
        }
        del.run(group.session_id, group.meta_version);
        metaBytes -= Number(group.bytes ?? 0);
        metaKeys.push(`${group.session_id}\u0000${group.meta_version}`);
      }
    }
    return { tailIds, metaKeys };
  }

  /** Read one complete metadata version's reassembled JSON. */
  readTailMeta(sessionId: string, metaVersion: string): TailMetaData | null {
    this.requireDb();
    this.prepareStatements();
    const rows = this.selectTailMetaStmt!.all(sessionId, metaVersion) as Array<{ chunk?: number; data?: string }>;
    if (rows.length === 0) return null;
    try {
      return JSON.parse(rows.map((row) => row.data ?? '').join('')) as TailMetaData;
    } catch {
      return null;
    }
  }

  /** Read one stored tail projection row. */
  readTailRecord(sessionId: string): StoredTailRecord | null {
    this.requireDb();
    this.prepareStatements();
    const row = this.selectTailStmt!.get(sessionId) as
      | {
          session_id?: string;
          meta_version?: string;
          content_order_json?: string;
          tail_data?: Uint8Array;
          tail_bytes?: number;
          updated_at?: number;
        }
      | undefined;
    if (!row || typeof row.meta_version !== 'string') return null;
    const tailJson = decompressTailData(row.tail_data, row.tail_bytes);
    if (tailJson === null) return null;
    return decodeTailRecord(
      row.meta_version,
      row.content_order_json,
      tailJson,
      typeof row.updated_at === 'number' ? row.updated_at : Date.now(),
    );
  }

  checkpoint(mode: 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE' = 'TRUNCATE'): StoreCheckpointResult {
    const db = this.requireDb();
    const pragma = mode === 'TRUNCATE' ? 'TRUNCATE' : mode;
    const row = db.prepare(`PRAGMA wal_checkpoint(${pragma})`).get() as Record<string, unknown> | undefined;
    const values = row ? Object.values(row) : [];
    const busy = typeof values[0] === 'number' ? (values[0] as number) : 0;
    const log = typeof values[1] === 'number' ? (values[1] as number) : 0;
    const checkpointed = typeof values[2] === 'number' ? (values[2] as number) : 0;
    this.checkpoints += 1;
    if (mode === 'TRUNCATE' && busy === 0) this.checkpointTruncates += 1;
    secureStoreFiles(this.dbPath);
    return {
      mode,
      busy,
      log,
      checkpointed,
      dbBytes: fileBytes(this.dbPath),
      walBytes: fileBytes(`${this.dbPath}-wal`),
      shmBytes: fileBytes(`${this.dbPath}-shm`),
    };
  }

  incrementalVacuum(pages: number = INCREMENTAL_VACUUM_PAGES): StoreVacuumResult {
    const db = this.requireDb();
    const before = pragmaNumber(db, 'freelist_count');
    if (before > 0) {
      db.exec(`PRAGMA incremental_vacuum(${Math.max(0, Math.floor(pages))})`);
    }
    const freelistCount = pragmaNumber(db, 'freelist_count');
    const freedPages = Math.max(0, before - freelistCount);
    this.vacuumPagesFreed += freedPages;
    if (freedPages > 0) secureStoreFiles(this.dbPath);
    return {
      freedPages,
      freelistCount,
      dbBytes: fileBytes(this.dbPath),
      walBytes: fileBytes(`${this.dbPath}-wal`),
      shmBytes: fileBytes(`${this.dbPath}-shm`),
    };
  }

  /** Drain up to `steps` bounded chunks of the freelist (idle maintenance). */
  drainFreelist(steps = 8): StoreVacuumResult {
    let totalFreed = 0;
    let freelistCount = 0;
    let result: StoreVacuumResult | null = null;
    for (let step = 0; step < steps; step += 1) {
      const before = pragmaNumber(this.requireDb(), 'freelist_count');
      if (before === 0) break;
      result = this.incrementalVacuum(INCREMENTAL_VACUUM_PAGES);
      totalFreed += result.freedPages;
      freelistCount = result.freelistCount;
      if (result.freedPages === 0) break;
    }
    if (!result) {
      freelistCount = pragmaNumber(this.requireDb(), 'freelist_count');
      result = {
        freedPages: 0,
        freelistCount,
        dbBytes: fileBytes(this.dbPath),
        walBytes: fileBytes(`${this.dbPath}-wal`),
        shmBytes: fileBytes(`${this.dbPath}-shm`),
      };
    }
    return { ...result, freedPages: totalFreed, freelistCount };
  }

  stats(): StoreStats {
    const db = this.requireDb();
    const tailRow = db
      .prepare('SELECT COUNT(*) AS rows, COALESCE(SUM(tail_bytes), 0) AS bytes FROM session_tails')
      .get() as { rows?: number; bytes?: number } | undefined;
    const metaRow = db
      .prepare(
        'SELECT COUNT(DISTINCT session_id || char(0) || meta_version) AS rows, COALESCE(SUM(bytes), 0) AS bytes FROM session_tail_meta',
      )
      .get() as { rows?: number; bytes?: number } | undefined;
    return {
      dbBytes: fileBytes(this.dbPath),
      walBytes: fileBytes(`${this.dbPath}-wal`),
      shmBytes: fileBytes(`${this.dbPath}-shm`),
      cacheSizeKib: pragmaNumber(db, 'cache_size'),
      mmapSizeBytes: pragmaNumber(db, 'mmap_size'),
      walAutocheckpointPages: pragmaNumber(db, 'wal_autocheckpoint'),
      journalMode: pragmaString(db, 'journal_mode'),
      autoVacuum: pragmaNumber(db, 'auto_vacuum'),
      pageCount: pragmaNumber(db, 'page_count'),
      pageSize: pragmaNumber(db, 'page_size'),
      freelistCount: pragmaNumber(db, 'freelist_count'),
      userVersion: pragmaNumber(db, 'user_version'),
      writes: this.writes,
      writeBytes: this.writeBytes,
      checkpoints: this.checkpoints,
      checkpointTruncates: this.checkpointTruncates,
      vacuumPagesFreed: this.vacuumPagesFreed,
      tailStoredRows: tailRow?.rows ?? 0,
      tailStoredBytes: tailRow?.bytes ?? 0,
      tailMetaStoredRows: metaRow?.rows ?? 0,
      tailMetaStoredBytes: metaRow?.bytes ?? 0,
    };
  }

  private loadBatchFromRows(rows: DecodedSessionRow[]): {
    batch: StoreLoadBatch;
    droppedSessions: number;
    droppedUnits: number;
  } {
    const db = this.requireDb();
    const valid: ReadModelSession[] = [];
    const rowById = new Map<string, DecodedSessionRow>();
    let droppedSessions = 0;
    let droppedUnits = 0;
    const droppedUnitSessions: string[] = [];
    for (const row of rows) {
      const record = decodeSessionRow(row);
      if (!record) {
        droppedSessions += 1;
        continue;
      }
      valid.push(record);
      rowById.set(record.id, row);
    }
    // `has_units` tells apart "no search units" from "an empty unit list".
    const units = new Map<string, { list: SearchUnit[]; invalid: boolean }>();
    for (const record of valid) {
      if (rowById.get(record.id)?.has_units === 1) units.set(record.id, { list: [], invalid: false });
    }
    if (valid.length > 0) {
      const ids = valid.map((record) => record.id);
      const placeholders = ids.map(() => '?').join(',');
      const unitRows = db
        .prepare(
          `SELECT session_id, id, item_id, role, timestamp, turn_id, text FROM units WHERE session_id IN (${placeholders}) ORDER BY session_id, position`,
        )
        .all(...ids) as Array<DecodedUnitRow & { session_id?: string }>;
      for (const row of unitRows) {
        const sessionId = row.session_id;
        if (typeof sessionId !== 'string') continue;
        const entry = units.get(sessionId);
        if (!entry) continue;
        const unit = decodeUnitRow(row);
        if (!unit) {
          if (!entry.invalid) droppedUnitSessions.push(sessionId);
          entry.invalid = true;
          droppedUnits += 1;
          continue;
        }
        entry.list.push(unit);
      }
    }
    const unitsOut: Array<[string, SearchUnit[]]> = [];
    for (const record of valid) {
      const entry = units.get(record.id);
      const row = rowById.get(record.id);
      if (entry && !entry.invalid) {
        unitsOut.push([record.id, entry.list]);
        if (row?.units_truncated === 1) record.unitsTruncated = true;
        if (typeof row?.units_dropped === 'number' && Number.isInteger(row.units_dropped) && row.units_dropped > 0) {
          record.unitsDropped = row.units_dropped;
        }
      }
    }
    const tailsOut: Array<[string, StoredTailRecord]> = [];
    const staleTailIds: string[] = [];
    if (valid.length > 0) {
      const ids = valid.map((record) => record.id);
      const placeholders = ids.map(() => '?').join(',');
      const tailRows = db
        .prepare(
          `SELECT session_id, meta_version, content_order_json, tail_data, tail_bytes, updated_at FROM session_tails WHERE session_id IN (${placeholders})`,
        )
        .all(...ids) as Array<{
        session_id?: string;
        meta_version?: string;
        content_order_json?: string;
        tail_data?: Uint8Array;
        tail_bytes?: number;
        updated_at?: number;
      }>;
      for (const row of tailRows) {
        if (typeof row.session_id !== 'string') continue;
        const stale = (reason: string): void => {
          staleTailIds.push(row.session_id!);
          console.warn('[read-model] tail row 无法解码，已标记清理', { sessionId: row.session_id, reason });
        };
        if (typeof row.meta_version !== 'string') {
          stale('meta-version-type');
          continue;
        }
        const tailJson = decompressTailData(row.tail_data, row.tail_bytes);
        if (tailJson === null) {
          stale(row.tail_data instanceof Uint8Array ? 'decompress-or-length' : 'tail-data-type');
          continue;
        }
        const record = decodeTailRecord(
          row.meta_version,
          row.content_order_json,
          tailJson,
          typeof row.updated_at === 'number' ? row.updated_at : Date.now(),
        );
        if (record) tailsOut.push([row.session_id, record]);
        else stale('decode-tail');
      }
    }
    return {
      batch: {
        sessions: valid,
        units: unitsOut,
        ...(tailsOut.length > 0 ? { tails: tailsOut } : {}),
        ...(staleTailIds.length > 0 ? { staleTailIds } : {}),
        ...(droppedUnitSessions.length > 0 ? { droppedUnitSessions } : {}),
      },
      droppedSessions,
      droppedUnits,
    };
  }

  async loadFromStore(
    onBatch: (batch: StoreLoadBatch) => Promise<void> | void,
    options: { batchSize?: number; isCanceled?: () => boolean } = {},
  ): Promise<Omit<StoreLoadResult, 'source' | 'reason' | 'backupFiles'> & { canceled: boolean }> {
    const db = this.requireDb();
    const batchSize = Math.max(1, Math.floor(options.batchSize ?? DEFAULT_LOAD_BATCH_SIZE));
    const sessionStmt = db.prepare(
      `SELECT id, backend, file, key, parser_version, summary_json, substantive, has_units, units_truncated, units_dropped
       FROM sessions WHERE id > ? ORDER BY id LIMIT ?`,
    );
    let lastId = '';
    let droppedSessions = 0;
    let droppedUnits = 0;
    for (;;) {
      if (options.isCanceled?.()) throw new StoreLoadCanceledError();
      const rows = sessionStmt.all(lastId, batchSize) as unknown as DecodedSessionRow[];
      if (rows.length === 0) break;
      lastId = typeof rows[rows.length - 1]!.id === 'string' ? (rows[rows.length - 1]!.id as string) : lastId;
      const decoded = this.loadBatchFromRows(rows);
      droppedSessions += decoded.droppedSessions;
      droppedUnits += decoded.droppedUnits;
      await onBatch(decoded.batch);
      await new Promise((resolve) => setImmediate(resolve));
    }
    if (options.isCanceled?.()) throw new StoreLoadCanceledError();
    const discoveredPaths = (
      db.prepare('SELECT path FROM discovered_paths ORDER BY path').all() as Array<{ path?: string }>
    )
      .map((row) => row.path)
      .filter((value): value is string => typeof value === 'string' && value.length > 0);
    const sessionIds = new Set(
      (db.prepare('SELECT id FROM sessions').all() as Array<{ id?: string }>)
        .map((row) => row.id)
        .filter((value): value is string => typeof value === 'string'),
    );
    const ignored: Array<[string, PersistedIgnored]> = [];
    const ignoredRows = db
      .prepare('SELECT id, key, file, backend, parser_version FROM ignored ORDER BY id')
      .all() as Array<{
      id?: string;
      key?: string;
      file?: string;
      backend?: string;
      parser_version?: number;
    }>;
    for (const row of ignoredRows) {
      if (typeof row.id !== 'string' || sessionIds.has(row.id)) continue;
      const record: unknown = {
        key: row.key,
        file: row.file,
        backend: row.backend,
        parserVersion: row.parser_version,
      };
      if (!isPersistedIgnored(record)) continue;
      ignored.push([row.id, record]);
    }
    const versionText = readMeta(db, 'read_model_version');
    const version = versionText !== null && Number.isInteger(Number(versionText)) ? Number(versionText) : null;
    const builtAtText = readMeta(db, 'built_at');
    return {
      version,
      builtAt: builtAtText !== null && builtAtText !== '' ? builtAtText : null,
      discoveredPaths,
      ignored,
      droppedSessions,
      droppedUnits,
      writes: this.writes,
      writeBytes: this.writeBytes,
      canceled: false,
      stats: this.stats(),
    };
  }

  /**
   * Import a legacy JSON projection into this (empty or rebuilt) store. The
   * caller must ensure the store does not already hold a projection. Rows are
   * written in one transaction (so a crash/cancel leaves the legacy file as
   * the source of truth) while batches stream to the main thread.
   */
  async importLegacyJson(
    jsonText: string,
    onBatch: (batch: StoreLoadBatch) => Promise<void> | void,
    options: {
      batchSize?: number;
      isCanceled?: () => boolean;
      replaceExisting?: boolean;
      parsed?: LoadedReadModel;
    } = {},
  ): Promise<
    | { canceled: true }
    | {
        canceled: false;
        imported: boolean;
        invalid: boolean;
        result: Omit<StoreLoadResult, 'source' | 'reason' | 'backupFiles'> & { importedVersion: number | null };
      }
  > {
    const payload = options.parsed ?? parseSafe(jsonText);
    if (!payload) {
      return { canceled: false, imported: false, invalid: true, result: this.emptyImportResult() };
    }
    if (payload.version !== READ_MODEL_VERSION && !STALE_LOADABLE_VERSIONS.has(payload.version)) {
      return { canceled: false, imported: false, invalid: true, result: this.emptyImportResult() };
    }
    const db = this.requireDb();
    const batchSize = Math.max(1, Math.floor(options.batchSize ?? DEFAULT_LOAD_BATCH_SIZE));
    const entries = [...payload.sessions.values()];
    let writesBytes = 0;
    let droppedUnits = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (options.replaceExisting) {
        db.exec('DELETE FROM units');
        db.exec('DELETE FROM sessions');
        db.exec('DELETE FROM ignored');
        db.exec('DELETE FROM discovered_paths');
      }
      // Meta is stamped only at commit; a crash/cancel before that leaves the
      // previous store (or an empty one) and re-imports from the legacy file.
      for (let offset = 0; offset < entries.length; offset += batchSize) {
        if (options.isCanceled?.()) {
          db.exec('ROLLBACK');
          return { canceled: true };
        }
        const chunk = entries.slice(offset, offset + batchSize);
        const sessionsOut: ReadModelSession[] = [];
        const unitsOut: Array<[string, SearchUnit[]]> = [];
        for (const entry of chunk) {
          const list = payload.units.get(entry.id);
          // A stale legacy projection keeps units but drops truncation flags
          // and parser versions; the JSON parser already normalized those.
          const record: ReadModelSession = {
            id: entry.id,
            backend: entry.backend,
            file: entry.file,
            key: entry.key,
            parserVersion: entry.parserVersion,
            summary: entry.summary,
            substantive: entry.substantive,
            ...(list
              ? {
                  units: list,
                  ...(entry.unitsTruncated ? { unitsTruncated: true } : {}),
                  ...(entry.unitsDropped ? { unitsDropped: entry.unitsDropped } : {}),
                }
              : {}),
          };
          const summaryJson = assertSessionRecord(record);
          if (!list) {
            // Flags without units are not a valid loaded shape.
            delete record.unitsTruncated;
            delete record.unitsDropped;
          }
          writesBytes += this.insertSessionRecord(record, summaryJson);
          sessionsOut.push({
            id: entry.id,
            backend: record.backend,
            file: record.file,
            key: record.key,
            parserVersion: record.parserVersion,
            summary: record.summary,
            substantive: record.substantive,
          });
          if (list) unitsOut.push([entry.id, list]);
        }
        await onBatch({ sessions: sessionsOut, units: unitsOut });
        await new Promise((resolve) => setImmediate(resolve));
      }
      if (options.isCanceled?.()) {
        db.exec('ROLLBACK');
        return { canceled: true };
      }
      for (const [id, record] of payload.ignored) {
        if (payload.sessions.has(id)) continue;
        this.insertIgnoredStmt!.run(id, record.key, record.file, record.backend, record.parserVersion);
        writesBytes += bytesOf(id) + bytesOf(record.key) + bytesOf(record.file) + bytesOf(record.backend);
      }
      this.deletePathsStmt!.run();
      for (const candidate of payload.discoveredPaths) {
        this.insertPathStmt!.run(candidate);
        writesBytes += bytesOf(candidate);
      }
      writeMeta(db, 'built_at', payload.builtAt ?? '');
      writeMeta(db, 'read_model_version', String(READ_MODEL_VERSION));
      writeMeta(db, 'updated_at', String(Date.now()));
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* the original error is useful */
      }
      throw error;
    }
    this.writes += 1;
    this.writeBytes += writesBytes;
    secureStoreFiles(this.dbPath);
    return {
      canceled: false,
      imported: true,
      invalid: false,
      result: {
        version: payload.version,
        builtAt: payload.builtAt,
        discoveredPaths: [...payload.discoveredPaths],
        ignored: [...payload.ignored.entries()],
        droppedSessions: 0,
        droppedUnits,
        writes: this.writes,
        writeBytes: writesBytes,
        importedVersion: payload.version,
        stats: this.stats(),
      },
    };
  }

  private emptyImportResult(): Omit<StoreLoadResult, 'source' | 'reason' | 'backupFiles'> & {
    importedVersion: number | null;
  } {
    return {
      version: null,
      builtAt: null,
      discoveredPaths: [],
      ignored: [],
      droppedSessions: 0,
      droppedUnits: 0,
      writes: 0,
      writeBytes: 0,
      importedVersion: null,
      stats: this.stats(),
    };
  }

  projectionMeta(): { version: number | null; builtAt: string | null; updatedAt: number } {
    const db = this.requireDb();
    const versionText = readMeta(db, 'read_model_version');
    const version = versionText !== null && Number.isInteger(Number(versionText)) ? Number(versionText) : null;
    const builtAtText = readMeta(db, 'built_at');
    const updatedText = readMeta(db, 'updated_at');
    const updatedAt = updatedText !== null && Number.isFinite(Number(updatedText)) ? Number(updatedText) : 0;
    return { version, builtAt: builtAtText !== null && builtAtText !== '' ? builtAtText : null, updatedAt };
  }

  /** Close the connection after a best-effort truncating checkpoint. */
  close(): void {
    const db = this.db;
    if (!db) return;
    try {
      db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    } catch {
      /* a checkpoint failure must not prevent closing */
    }
    try {
      db.close();
    } catch {
      /* already closed */
    }
    this.db = null;
    secureStoreFiles(this.dbPath);
  }
}

function parseSafe(text: string): LoadedReadModel | null {
  return parsePersistedText(text);
}

/** Convenience for tests/legacy tooling: read-only synchronous snapshot of the SQLite store. */
export function loadStoredReadModelSync(dbPath: string = READ_MODEL_DB_FILE): LoadedReadModel | null {
  if (!fs.existsSync(dbPath)) return null;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    if (pragmaNumber(db, 'user_version') !== STORE_SCHEMA_VERSION) return null;
    if (!quickCheckOk(db)) return null;
    const versionText = readMeta(db, 'read_model_version');
    if (versionText !== String(READ_MODEL_VERSION)) return null;
    const sessions = new Map<string, ReadModelSession>();
    const rows = db
      .prepare(
        `SELECT id, backend, file, key, parser_version, summary_json, substantive, has_units, units_truncated, units_dropped
         FROM sessions ORDER BY id`,
      )
      .all() as unknown as DecodedSessionRow[];
    for (const row of rows) {
      const record = decodeSessionRow(row);
      if (record) sessions.set(record.id, record);
    }
    const units = new Map<string, SearchUnit[]>();
    for (const record of sessions.values()) {
      const row = rows.find((candidate) => candidate.id === record.id);
      if (!row || row.has_units !== 1) continue;
      const unitRows = db
        .prepare('SELECT id, item_id, role, timestamp, turn_id, text FROM units WHERE session_id = ? ORDER BY position')
        .all(record.id) as unknown as DecodedUnitRow[];
      let valid = true;
      const list: SearchUnit[] = [];
      for (const unitRow of unitRows) {
        const unit = decodeUnitRow(unitRow);
        if (!unit) {
          valid = false;
          break;
        }
        list.push(unit);
      }
      if (!valid) continue;
      units.set(record.id, list);
      if (row.units_truncated === 1) record.unitsTruncated = true;
      if (typeof row.units_dropped === 'number' && row.units_dropped > 0) record.unitsDropped = row.units_dropped;
    }
    const discoveredPaths = new Set(
      (db.prepare('SELECT path FROM discovered_paths ORDER BY path').all() as Array<{ path?: string }>)
        .map((row) => row.path)
        .filter((value): value is string => typeof value === 'string' && value.length > 0),
    );
    const ignored = new Map<string, PersistedIgnored>();
    const ignoredRows = db
      .prepare('SELECT id, key, file, backend, parser_version FROM ignored ORDER BY id')
      .all() as Array<{
      id?: string;
      key?: string;
      file?: string;
      backend?: string;
      parser_version?: number;
    }>;
    for (const row of ignoredRows) {
      if (typeof row.id !== 'string' || sessions.has(row.id)) continue;
      const record: unknown = {
        key: row.key,
        file: row.file,
        backend: row.backend,
        parserVersion: row.parser_version,
      };
      if (!isPersistedIgnored(record)) continue;
      ignored.set(row.id, record);
    }
    const builtAtText = readMeta(db, 'built_at');
    return {
      version: Number(versionText),
      sessions,
      discoveredPaths,
      builtAt: builtAtText !== null && builtAtText !== '' ? builtAtText : null,
      units,
      ignored,
    };
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
}

/** A store with a synthetic in-memory URL is not used; tests use temp files. */
export function storeFileSizes(dbPath: string = READ_MODEL_DB_FILE): {
  dbBytes: number;
  walBytes: number;
  shmBytes: number;
} {
  return {
    dbBytes: fileBytes(dbPath),
    walBytes: fileBytes(`${dbPath}-wal`),
    shmBytes: fileBytes(`${dbPath}-shm`),
  };
}

export function quarantineLegacyFile(file: string = READ_MODEL_LEGACY_FILE): string | null {
  return quarantineLegacyJson(file, stampNow());
}

export function projectionFileMtimeMs(dbPath: string = READ_MODEL_DB_FILE): number {
  let newest = 0;
  for (const file of [dbPath, `${dbPath}-wal`]) {
    try {
      newest = Math.max(newest, fs.statSync(file).mtimeMs);
    } catch {
      /* absent */
    }
  }
  return newest;
}
