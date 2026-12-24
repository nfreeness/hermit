import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { DATA_DIR, readJson, writeJsonAtomic } from '../config.js';

/**
 * Final worked time per UI turn, kept outside the runtime transcript.
 *
 * Hermit's Claude runs measure a turn on the activity clock: a run paused on
 * background work is not working, and a wake-up turn does not start the clock
 * until the first model frame. The transcript only has the CLI's own
 * `turn_duration` rows (per activity stretch, often absent) or raw row spans,
 * neither of which matches the live clock. Recording the settled value here
 * lets a reloaded or restarted reader show the same number the live view did.
 *
 * This is Hermit's own bookkeeping: it never touches `~/.claude`, and a failed
 * write (read-only directory, full disk) is silently dropped so a turn can
 * still end normally.
 */
interface StoredSession {
  /** Insertion order is recency: recording again moves a turn to the end. */
  turns: Record<string, number>;
  updatedAt: number;
}

interface StoredFile {
  version: 1;
  sessions: Record<string, StoredSession>;
}

const FILE = path.join(DATA_DIR, 'turn-durations.json');
/** Keep enough recent turns for a long session to reload, bounded per file. */
const MAX_TURNS_PER_SESSION = 200;
const MAX_SESSIONS = 500;
const MAX_AGE_MS = 180 * 24 * 60 * 60 * 1000;

function emptyFile(): StoredFile {
  return { version: 1, sessions: Object.create(null) as Record<string, StoredSession> };
}

/**
 * Guard object keys so a malformed file cannot touch the prototype chain and
 * a lookup can never resolve an inherited `Object.prototype` member (such as
 * `toString` or `constructor`) as a session or turn record.
 */
function isSafeKey(key: string): boolean {
  return key.length > 0 && key !== 'prototype' && !Object.hasOwn(Object.prototype, key);
}

/**
 * Parse and validate the raw file shape. The age filter is deliberately not
 * applied here: the read cache keeps only this parsed file, and the 180-day
 * cutoff is evaluated against the caller's current clock on every read.
 */
function parseStoredFile(raw: unknown): StoredFile {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyFile();
  const sessionsRaw = (raw as { sessions?: unknown }).sessions;
  if (!sessionsRaw || typeof sessionsRaw !== 'object' || Array.isArray(sessionsRaw)) return emptyFile();
  const result = emptyFile();
  for (const [sessionId, value] of Object.entries(sessionsRaw as Record<string, unknown>)) {
    if (!isSafeKey(sessionId) || !value || typeof value !== 'object' || Array.isArray(value)) continue;
    const updatedAt = Number((value as { updatedAt?: unknown }).updatedAt);
    if (!Number.isFinite(updatedAt)) continue;
    const turnsRaw = (value as { turns?: unknown }).turns;
    if (!turnsRaw || typeof turnsRaw !== 'object' || Array.isArray(turnsRaw)) continue;
    const turns = Object.create(null) as Record<string, number>;
    for (const [turnId, workedMs] of Object.entries(turnsRaw as Record<string, unknown>)) {
      if (!isSafeKey(turnId) || typeof workedMs !== 'number' || !Number.isFinite(workedMs) || workedMs < 0) continue;
      turns[turnId] = workedMs;
    }
    if (Object.keys(turns).length > 0) result.sessions[sessionId] = { turns, updatedAt };
  }
  return result;
}

/** Same version shape as the detail file fingerprint; absent/unreadable is its own value. */
function fileSignature(file: string): string {
  try {
    const stat = statSync(file, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch {
    return `missing:${file}`;
  }
}

/**
 * In-process cache of the parsed file keyed by its file version. Detail reads
 * hit this on every request instead of re-parsing the whole JSON each time.
 * The cached value is never mutated: callers get filtered copies, and writes
 * parse an independent copy from disk.
 */
let readCache: { signature: string; parsed: StoredFile } | null = null;
let readHookForTests: (() => void) | null = null;
const readStats = { parses: 0, hits: 0 };

/** Test hook: drop the read cache, stats and read hook without touching the file. */
export function __resetTurnDurationsCacheForTests(): void {
  readCache = null;
  readHookForTests = null;
  readStats.parses = 0;
  readStats.hits = 0;
}

/** Test hook: observe cache hits and disk parses. */
export function __turnDurationsReadStatsForTests(): { parses: number; hits: number } {
  return { ...readStats };
}

/** Test hook: run between the first stat and the read to simulate a concurrent rewrite. */
export function __setTurnDurationsReadHookForTests(hook: (() => void) | null): void {
  readHookForTests = hook;
}

function loadForRead(): StoredFile {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const before = fileSignature(FILE);
    const cached = readCache;
    if (cached && cached.signature === before) {
      readStats.hits += 1;
      return cached.parsed;
    }
    readHookForTests?.();
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(FILE, 'utf8'));
    } catch {
      // Missing, unreadable or corrupt: report empty and do not cache the
      // failure. If the file later appears or is repaired, the next read
      // stats and parses it.
      readCache = null;
      return emptyFile();
    }
    readStats.parses += 1;
    const parsed = parseStoredFile(raw);
    const after = fileSignature(FILE);
    if (before === after) {
      readCache = { signature: after, parsed };
      return parsed;
    }
    // The file changed while being read: retry so old content is never paired
    // with a newer signature. A second mismatch still returns this parse but
    // leaves the cache untouched.
    if (attempt === 1) return parsed;
  }
  return emptyFile();
}

/**
 * Independent parse straight from disk for the write path. It deliberately
 * never reads or copies the read cache: a cached parse may predate another
 * writer's atomic replacement, and using it as the base for a whole-file write
 * would erase records Hermit did not read yet.
 */
function loadForWrite(): StoredFile {
  return parseStoredFile(readJson<unknown>(FILE, null));
}

function trimSessions(file: StoredFile, now: number): void {
  for (const [sessionId, session] of Object.entries(file.sessions)) {
    if (now - session.updatedAt > MAX_AGE_MS) delete file.sessions[sessionId];
  }
  const sessions = Object.entries(file.sessions);
  if (sessions.length <= MAX_SESSIONS) return;
  sessions.sort((a, b) => a[1].updatedAt - b[1].updatedAt);
  for (const [sessionId] of sessions.slice(0, sessions.length - MAX_SESSIONS)) {
    delete file.sessions[sessionId];
  }
}

let turnDurationListener: ((sessionId: string) => void) | null = null;

/** Notified after a changed duration lands so derived projections can refresh. */
export function setTurnDurationListener(listener: ((sessionId: string) => void) | null): void {
  turnDurationListener = listener;
}

/**
 * Remember the final worked time of one UI turn. Overwriting the same turn
 * keeps the write idempotent; the newest value wins.
 */
export function recordTurnDuration(
  sessionId: string | null | undefined,
  turnId: string | null | undefined,
  workedMs: number,
): void {
  if (!sessionId || !turnId || !isSafeKey(sessionId) || !isSafeKey(turnId)) return;
  if (typeof workedMs !== 'number' || !Number.isFinite(workedMs) || workedMs < 0) return;
  // Best effort throughout: a read or write failure (malformed state, full
  // disk, permissions) must never escape into the run's turn-end handling.
  try {
    const now = Date.now();
    const file = loadForWrite();
    const stored = Object.hasOwn(file.sessions, sessionId) ? file.sessions[sessionId] : undefined;
    // The parse keeps the raw file so readers can apply the age cutoff against
    // their own clock; the write path must apply it too, or writing one new
    // turn would revive an expired session's old turns with a fresh updatedAt.
    const existing = stored && now - stored.updatedAt <= MAX_AGE_MS ? stored : undefined;
    const previous = existing?.turns[turnId];
    const rounded = Math.round(workedMs);
    const session = existing ?? { turns: Object.create(null) as Record<string, number>, updatedAt: now };
    delete session.turns[turnId];
    session.turns[turnId] = rounded;
    while (Object.keys(session.turns).length > MAX_TURNS_PER_SESSION) {
      const oldest = Object.keys(session.turns)[0];
      if (oldest === undefined) break;
      delete session.turns[oldest];
    }
    session.updatedAt = now;
    file.sessions[sessionId] = session;
    trimSessions(file, now);
    writeJsonAtomic(FILE, file);
    // The write landed; the old parse must not survive a same-tick stat match.
    readCache = null;
    if (previous !== rounded) {
      try {
        turnDurationListener?.(sessionId);
      } catch {
        /* listener failures must not break the duration write */
      }
    }
  } catch {
    // Best effort: the cache stays as it was so readers keep the last value
    // that actually reached disk, and the next read falls back to the
    // transcript's own duration.
  }
}

/** Recorded worked time by UI turn id; empty when none is stored. */
export function readTurnDurations(sessionId: string | null | undefined): Record<string, number> {
  if (!sessionId || !isSafeKey(sessionId)) return {};
  const sessions = loadForRead().sessions;
  if (!Object.hasOwn(sessions, sessionId)) return {};
  const session = sessions[sessionId];
  if (!session) return {};
  const now = Date.now();
  if (now - session.updatedAt > MAX_AGE_MS) return {};
  return { ...session.turns };
}
