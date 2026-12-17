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

function load(now: number): StoredFile {
  const raw = readJson<unknown>(FILE, null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyFile();
  const sessionsRaw = (raw as { sessions?: unknown }).sessions;
  if (!sessionsRaw || typeof sessionsRaw !== 'object' || Array.isArray(sessionsRaw)) return emptyFile();
  const result = emptyFile();
  for (const [sessionId, value] of Object.entries(sessionsRaw as Record<string, unknown>)) {
    if (!isSafeKey(sessionId) || !value || typeof value !== 'object' || Array.isArray(value)) continue;
    const updatedAt = Number((value as { updatedAt?: unknown }).updatedAt);
    if (!Number.isFinite(updatedAt) || now - updatedAt > MAX_AGE_MS) continue;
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
    const file = load(now);
    const existing = Object.hasOwn(file.sessions, sessionId) ? file.sessions[sessionId] : undefined;
    const session = existing ?? { turns: Object.create(null) as Record<string, number>, updatedAt: now };
    delete session.turns[turnId];
    session.turns[turnId] = Math.round(workedMs);
    while (Object.keys(session.turns).length > MAX_TURNS_PER_SESSION) {
      const oldest = Object.keys(session.turns)[0];
      if (oldest === undefined) break;
      delete session.turns[oldest];
    }
    session.updatedAt = now;
    file.sessions[sessionId] = session;
    trimSessions(file, now);
    writeJsonAtomic(FILE, file);
  } catch {
    /* best effort: the next read falls back to the transcript's own duration */
  }
}

/** Recorded worked time by UI turn id; empty when none is stored. */
export function readTurnDurations(sessionId: string | null | undefined): Record<string, number> {
  if (!sessionId || !isSafeKey(sessionId)) return {};
  const sessions = load(Date.now()).sessions;
  if (!Object.hasOwn(sessions, sessionId)) return {};
  const session = sessions[sessionId];
  return session ? { ...session.turns } : {};
}
