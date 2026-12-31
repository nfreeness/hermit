import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR, writeJsonAtomicAsync } from '../config.js';
import { canWritePersistentState } from '../supervisor/writer-gate.js';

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
 *
 * Request paths read an in-memory snapshot and never touch the filesystem.
 * The snapshot is loaded at boot (`loadTurnDurations`), updated synchronously
 * by a record, and persisted asynchronously in call order. Each write reads
 * the file fresh so records written by another process survive; if a write
 * fails, the optimistic in-memory value is rolled back so a failed write
 * leaves no ghost record.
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

interface PendingWrite {
  sessionId: string;
  turnId: string;
  workedMs: number;
  at: number;
  /** Whether the record changed the visible value (drives listener notice). */
  changed: boolean;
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
 * applied here: the snapshot keeps the parsed file as stored, and the 180-day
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

function cloneStoredFile(file: StoredFile): StoredFile {
  const copy = emptyFile();
  for (const [sessionId, session] of Object.entries(file.sessions)) {
    const turns = Object.create(null) as Record<string, number>;
    for (const [turnId, workedMs] of Object.entries(session.turns)) turns[turnId] = workedMs;
    copy.sessions[sessionId] = { turns, updatedAt: session.updatedAt };
  }
  return copy;
}

async function fileSignature(): Promise<string> {
  try {
    const info = await stat(FILE, { bigint: true });
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch {
    return `missing:${FILE}`;
  }
}

async function loadFromDisk(): Promise<StoredFile> {
  try {
    const raw: unknown = JSON.parse(await readFile(FILE, 'utf8'));
    return parseStoredFile(raw);
  } catch {
    // Missing, unreadable or corrupt: report empty rather than keeping stale
    // data; a later successful write or reload repairs the snapshot.
    return emptyFile();
  }
}

/** Signature of the file content currently reflected in `committed`. */
let committedSignature: string | null = null;

/**
 * Read the file and commit it only when the signature stayed stable across
 * the read, so an external rewrite cannot be paired with a newer signature.
 */
async function loadCommitted(): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const before = await fileSignature();
    const file = await loadFromDisk();
    const after = await fileSignature();
    if (before === after || attempt === 1) {
      committed = file;
      committedSignature = after;
      rebuildView();
      return;
    }
  }
}

/**
 * Refresh the snapshot when another process rewrote the file. Called at
 * request entry through async fs; hot reads remain in-memory and serialized
 * with pending writes so a reload never drops optimistic records.
 */
export async function refreshTurnDurations(): Promise<void> {
  if ((await fileSignature()) === committedSignature) return;
  await serialize(async () => {
    if ((await fileSignature()) === committedSignature) return;
    await loadCommitted();
  });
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

/** Apply one record with the old read-modify-write rules (recency, caps, expiry). */
function applyCommand(file: StoredFile, command: PendingWrite): void {
  const { sessionId, turnId, workedMs, at: now } = command;
  const stored = Object.hasOwn(file.sessions, sessionId) ? file.sessions[sessionId] : undefined;
  // The snapshot keeps the raw file so readers can apply the age cutoff
  // against their own clock; the write path must apply it too, or writing one
  // new turn would revive an expired session's old turns with a fresh updatedAt.
  const existing = stored && now - stored.updatedAt <= MAX_AGE_MS ? stored : undefined;
  const session = existing ?? { turns: Object.create(null) as Record<string, number>, updatedAt: now };
  delete session.turns[turnId];
  session.turns[turnId] = workedMs;
  while (Object.keys(session.turns).length > MAX_TURNS_PER_SESSION) {
    const oldest = Object.keys(session.turns)[0];
    if (oldest === undefined) break;
    delete session.turns[oldest];
  }
  session.updatedAt = now;
  file.sessions[sessionId] = session;
  trimSessions(file, now);
}

/** Value a turn would have before applying a new record at `now`. */
function visibleTurnValue(file: StoredFile, sessionId: string, turnId: string, now: number): number | undefined {
  const stored = Object.hasOwn(file.sessions, sessionId) ? file.sessions[sessionId] : undefined;
  if (!stored || now - stored.updatedAt > MAX_AGE_MS) return undefined;
  return stored.turns[turnId];
}

/**
 * `committed` mirrors the last state known to be on disk; `view` is
 * `committed` plus every not-yet-persisted record, so synchronous reads see a
 * record immediately. Pending records are re-applied to whatever base the
 * writer last read, which also picks up records written by another process.
 */
let committed: StoredFile = emptyFile();
let view: StoredFile = emptyFile();
const pending: PendingWrite[] = [];
let flushing: Promise<void> | null = null;
let ioChain: Promise<unknown> = Promise.resolve();

function serialize<T>(fn: () => Promise<T>): Promise<T> {
  const result = ioChain.then(fn, fn);
  ioChain = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function rebuildView(): void {
  const next = cloneStoredFile(committed);
  for (const command of pending) applyCommand(next, command);
  view = next;
}

function notifyListener(sessionId: string): void {
  try {
    turnDurationListener?.(sessionId);
  } catch {
    /* listener failures must not break the duration write */
  }
}

async function drain(): Promise<void> {
  while (pending.length > 0) {
    const batchSize = pending.length;
    let batch: PendingWrite[] = [];
    let failed = false;
    await serialize(async () => {
      batch = pending.slice(0, batchSize);
      try {
        const file = await loadFromDisk();
        for (const command of batch) applyCommand(file, command);
        await writeJsonAtomicAsync(FILE, file);
        committed = file;
        committedSignature = await fileSignature();
      } catch {
        failed = true;
      }
      pending.splice(0, batch.length);
      rebuildView();
    });
    if (failed) {
      const changedSessions = new Set<string>();
      for (const command of batch) {
        if (command.changed) changedSessions.add(command.sessionId);
      }
      for (const sessionId of changedSessions) notifyListener(sessionId);
    }
  }
}

function scheduleDrain(): void {
  if (flushing) return;
  flushing = drain()
    .catch(() => undefined)
    .finally(() => {
      flushing = null;
    });
}

/**
 * Load (or reload) the snapshot from disk. Called once at boot so request
 * reads have data before the first turn settles; tests call it after rewriting
 * the file externally.
 */
export function loadTurnDurations(): Promise<void> {
  return serialize(loadCommitted);
}

/** Resolve once every record queued so far has settled (written or rolled back). */
export async function flushTurnDurations(): Promise<void> {
  if (pending.length > 0) scheduleDrain();
  while (flushing) await flushing;
}

let turnDurationListener: ((sessionId: string) => void) | null = null;

/** Notified when a recorded value changes (including rollback after a failed write). */
export function setTurnDurationListener(listener: ((sessionId: string) => void) | null): void {
  turnDurationListener = listener;
}

/**
 * Remember the final worked time of one UI turn. Overwriting the same turn
 * keeps the record idempotent; the newest value wins. The in-memory snapshot
 * updates synchronously and the file write lands asynchronously in call order.
 */
export function recordTurnDuration(
  sessionId: string | null | undefined,
  turnId: string | null | undefined,
  workedMs: number,
): void {
  if (!sessionId || !turnId || !isSafeKey(sessionId) || !isSafeKey(turnId)) return;
  if (typeof workedMs !== 'number' || !Number.isFinite(workedMs) || workedMs < 0) return;
  if (!canWritePersistentState()) return;
  try {
    const now = Date.now();
    const rounded = Math.round(workedMs);
    const previous = visibleTurnValue(view, sessionId, turnId, now);
    const command: PendingWrite = { sessionId, turnId, workedMs: rounded, at: now, changed: previous !== rounded };
    applyCommand(view, command);
    pending.push(command);
    if (command.changed) notifyListener(sessionId);
    scheduleDrain();
  } catch {
    // Best effort: a malformed state or listener failure must never escape
    // into the run's turn-end handling.
  }
}

/** Recorded worked time by UI turn id; empty when none is stored. */
export function readTurnDurations(sessionId: string | null | undefined): Record<string, number> {
  if (!sessionId || !isSafeKey(sessionId)) return {};
  const sessions = view.sessions;
  if (!Object.hasOwn(sessions, sessionId)) return {};
  const session = sessions[sessionId];
  if (!session) return {};
  const now = Date.now();
  if (now - session.updatedAt > MAX_AGE_MS) return {};
  return { ...session.turns };
}
