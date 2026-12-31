/**
 * Persistent hybrid-logical clock for content/state orders.
 *
 * The clock lives in its own tiny SQLite file on the main thread so it is
 * independent of the read-model store, app-state JSON and worker caches. A
 * synchronous transaction reserves a whole block of sequence numbers before
 * any order is handed out; a crash can waste the rest of a block, but a
 * restart or wall-clock rollback can never issue an order lower than one
 * already given to a client. A corrupt/unknown-version clock is quarantined
 * and replaced with a fresh random epoch so clients can invalidate old data.
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { Order } from '@hermit/protocol';
import { STATE_DIR } from '../config.js';
import { createLogger } from '../logging/index.js';

export const DETAIL_CLOCK_FILENAME = 'detail-clock.sqlite';
export const DETAIL_CLOCK_SCHEMA_VERSION = 1;
/** Sequence numbers reserved per durable write. */
export const DETAIL_CLOCK_BLOCK_SEQ = 1024;

export interface DetailClockOptions {
  file?: string;
  now?: () => number;
  blockSize?: number;
  logger?: { warn(message: string, data?: Record<string, unknown>): void };
}

interface ClockRow {
  epoch: string;
  ms: number;
  seq: number;
}

interface DetailClockStats {
  epoch: string;
  reservedMs: number;
  reservedSeq: number;
  blocksReserved: number;
  diskWrites: number;
  issued: number;
  quarantined: number;
}

class ClockSchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClockSchemaError';
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isCorruptError(error: unknown): boolean {
  if (error instanceof ClockSchemaError) return true;
  const message = errorMessage(error);
  return /SQLITE_CORRUPT|not a database|malformed|file is encrypted|database disk image/i.test(message);
}

function numericOrder(a: { ms: number; seq: number }, b: { ms: number; seq: number }): number {
  if (a.ms !== b.ms) return a.ms < b.ms ? -1 : 1;
  if (a.seq !== b.seq) return a.seq < b.seq ? -1 : 1;
  return 0;
}

function validateRow(row: unknown): ClockRow {
  if (!row || typeof row !== 'object') throw new ClockSchemaError('missing clock state');
  const record = row as Record<string, unknown>;
  if (
    typeof record.epoch !== 'string' ||
    record.epoch.length === 0 ||
    typeof record.ms !== 'number' ||
    !Number.isSafeInteger(record.ms) ||
    record.ms < 0 ||
    typeof record.seq !== 'number' ||
    !Number.isSafeInteger(record.seq) ||
    record.seq < 0
  ) {
    throw new ClockSchemaError('invalid clock state');
  }
  return { epoch: record.epoch, ms: record.ms, seq: record.seq };
}

export class DetailClock {
  readonly file: string;
  private readonly now: () => number;
  private readonly blockSize: number;
  private readonly logger: { warn(message: string, data?: Record<string, unknown>): void };
  private db: DatabaseSync;
  private epochValue: string;
  private reserved: { ms: number; seq: number };
  private cursor: { ms: number; seq: number } | null = null;
  private statsState: DetailClockStats;

  constructor(options: DetailClockOptions = {}) {
    this.file = options.file ?? path.join(STATE_DIR, DETAIL_CLOCK_FILENAME);
    this.now = options.now ?? Date.now;
    this.blockSize = Math.max(1, Math.floor(options.blockSize ?? DETAIL_CLOCK_BLOCK_SEQ));
    this.logger = options.logger ?? createLogger({}, 'detail-clock');
    this.statsState = {
      epoch: '',
      reservedMs: 0,
      reservedSeq: 0,
      blocksReserved: 0,
      diskWrites: 0,
      issued: 0,
      quarantined: 0,
    };
    const opened = this.open();
    this.db = opened.db;
    this.epochValue = opened.row.epoch;
    this.reserved = { ms: opened.row.ms, seq: opened.row.seq };
    this.statsState.epoch = this.epochValue;
    this.statsState.reservedMs = this.reserved.ms;
    this.statsState.reservedSeq = this.reserved.seq;
  }

  get epoch(): string {
    return this.epochValue;
  }

  get reservedUntil(): Order {
    return { epoch: this.epochValue, ...this.reserved };
  }

  stats(): DetailClockStats {
    return { ...this.statsState };
  }

  /** Allocate the next strictly increasing order in this clock's epoch. */
  next(): Order {
    if (!this.cursor || numericOrder(this.cursor, this.reserved) >= 0) {
      this.reserveBlock();
    }
    // `cursor` cannot be null and is strictly below `reserved` after reserve.
    const cursor = this.cursor!;
    const next =
      cursor.ms === this.reserved.ms ? { ms: cursor.ms, seq: cursor.seq + 1 } : { ms: this.reserved.ms, seq: 1 };
    if (numericOrder(next, this.reserved) > 0) {
      this.reserveBlock();
      return this.next();
    }
    this.cursor = next;
    this.statsState.issued += 1;
    return { epoch: this.epochValue, ms: next.ms, seq: next.seq };
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* already closed */
    }
  }

  private reserveBlock(): void {
    const prev = this.reserved;
    const wall = Math.max(0, Math.floor(this.now()));
    const ms = Math.max(wall, prev.ms);
    const seq = ms === prev.ms ? prev.seq + this.blockSize : this.blockSize;
    this.persistReservation(ms, seq);
    this.reserved = { ms, seq };
    // The issued cursor starts at the old reservation so the first issued
    // order is strictly greater than everything persisted before this block.
    this.cursor = ms === prev.ms ? { ms: prev.ms, seq: prev.seq } : { ms, seq: 0 };
    this.statsState.reservedMs = ms;
    this.statsState.reservedSeq = seq;
    this.statsState.blocksReserved += 1;
  }

  private persistReservation(ms: number, seq: number): void {
    const db = this.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('UPDATE clock_state SET ms = ?, seq = ? WHERE id = 1').run(ms, seq);
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* the original failure is what matters */
      }
      throw error;
    }
    this.statsState.diskWrites += 1;
  }

  private open(): { db: DatabaseSync; row: ClockRow } {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const existedBefore = fs.existsSync(this.file);
    try {
      return this.openAtFile(existedBefore);
    } catch (error) {
      if (!isCorruptError(error)) throw error;
      this.statsState.quarantined += 1;
      const reason = errorMessage(error).slice(0, 200);
      this.quarantine();
      this.logger.warn('detail_clock_quarantined', {
        clock: 'detail',
        reason,
        action: 'new_epoch',
      });
      return this.openAtFile(false);
    }
  }

  private openAtFile(allowExisting: boolean): { db: DatabaseSync; row: ClockRow } {
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(this.file);
      db.exec('PRAGMA busy_timeout = 5000');
      db.exec('PRAGMA journal_mode = WAL');
      db.exec('PRAGMA synchronous = FULL');
      const versionRow = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
      const version = Number(versionRow?.user_version ?? 0);
      if (version === 0) {
        if (allowExisting) {
          const existing = db
            .prepare(`SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1`)
            .get() as { found?: number } | undefined;
          if (existing) throw new ClockSchemaError('versionless clock schema');
        }
        this.initializeSchema(db);
      } else if (version !== DETAIL_CLOCK_SCHEMA_VERSION) {
        throw new ClockSchemaError(`unknown clock schema version ${version}`);
      }
      const integrity = db.prepare('PRAGMA quick_check').get() as Record<string, unknown> | undefined;
      const check = integrity ? Object.values(integrity)[0] : undefined;
      if (typeof check === 'string' && check.toLowerCase() !== 'ok') {
        throw new ClockSchemaError(`clock integrity check: ${check.slice(0, 120)}`);
      }
      const row = db.prepare('SELECT epoch, ms, seq FROM clock_state WHERE id = 1').get();
      return { db, row: validateRow(row) };
    } catch (error) {
      try {
        db?.close();
      } catch {
        /* ignore */
      }
      throw error;
    }
  }

  private initializeSchema(db: DatabaseSync): void {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`
        CREATE TABLE clock_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          epoch TEXT NOT NULL,
          ms INTEGER NOT NULL,
          seq INTEGER NOT NULL
        ) STRICT;
      `);
      db.prepare('INSERT INTO clock_state (id, epoch, ms, seq) VALUES (1, ?, 0, 0)').run(randomUUID());
      db.exec(`PRAGMA user_version = ${DETAIL_CLOCK_SCHEMA_VERSION}`);
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw error;
    }
  }

  private quarantine(): void {
    const suffix = `${Date.now()}-${randomBytes(3).toString('hex')}`;
    for (const source of [this.file, `${this.file}-wal`, `${this.file}-shm`]) {
      if (!fs.existsSync(source)) continue;
      const target = `${source}.corrupt-${suffix}`;
      try {
        fs.renameSync(source, target);
      } catch {
        try {
          fs.unlinkSync(source);
        } catch {
          /* best effort */
        }
      }
    }
  }
}

let singleton: DetailClock | null = null;

/** Open (or create) the process clock before serving connections. */
export function initDetailClock(options: DetailClockOptions = {}): DetailClock {
  if (singleton) return singleton;
  singleton = new DetailClock(options);
  return singleton;
}

export function getDetailClock(): DetailClock {
  if (!singleton) throw new Error('detail clock is not initialized');
  return singleton;
}

export function hasDetailClock(): boolean {
  return singleton !== null;
}

/** Close the writer SQLite handle on drain/release and before reload. */
export function closeDetailClockForWriter(): void {
  const current = singleton;
  singleton = null;
  current?.close();
}
