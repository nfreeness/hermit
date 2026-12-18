import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { STATE_DIR } from '../config.js';
import type { SearchUnit } from '../search/session-search.js';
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

export const STORE_SCHEMA_VERSION = 2;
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
`;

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

export interface StoreWriteBatch {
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
}

export interface StoreLoadBatch {
  sessions: ReadModelSession[];
  units: Array<[string, SearchUnit[]]>;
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
    const encoded: Array<{ record: ReadModelSession; summaryJson: string }> = [];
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
      if (batch.builtAt !== undefined) {
        writeMeta(db, 'built_at', batch.builtAt ?? '');
        bytes += bytesOf(batch.builtAt ?? '');
      }
      writeMeta(db, 'read_model_version', String(READ_MODEL_VERSION));
      writeMeta(db, 'updated_at', String(Date.now()));
      bytes += 24;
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
      dbBytes: fileBytes(this.dbPath),
      walBytes: fileBytes(`${this.dbPath}-wal`),
      shmBytes: fileBytes(`${this.dbPath}-shm`),
    };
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
    return {
      batch: { sessions: valid, units: unitsOut, ...(droppedUnitSessions.length > 0 ? { droppedUnitSessions } : {}) },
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
