import { randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import path from 'node:path';

/**
 * `server.stop.json` records an explicit stop intent for one server process.
 *
 * The server writes it on an explicit stop (local owner API, SIGTERM, SIGINT);
 * the desktop shell writes the same schema before falling back to a verified
 * signal for an older server that does not know this file. A sibling shell
 * that sees the process disappear reads the marker and must not auto-restart
 * it. It carries only process identity and time: never a token or payload.
 *
 * The next clean boot of the server removes it (after taking the instance
 * lock and committing boot), so an old marker never blocks startup.
 */
export const STOP_MARKER_VERSION = 1;

export type StopMarkerReason = 'api' | 'switch' | 'SIGTERM' | 'SIGINT';
const REASONS: readonly StopMarkerReason[] = ['api', 'switch', 'SIGTERM', 'SIGINT'];

export interface ServerStopMarker {
  version: 1;
  pid: number;
  bootId?: string;
  processStart?: string;
  startedAt?: string;
  /** ISO time the explicit stop was requested. */
  requestedAt: string;
  reason: StopMarkerReason;
}

export interface StopMarkerTarget {
  pid: number;
  bootId?: string;
  processStart?: string;
  startedAt?: string;
}

export interface StopMarkerLogger {
  logAlways(level: 'warn', message: string, data?: Record<string, unknown>): void;
}

/** `lstart` has second precision; `startedAt` is taken slightly after exec. */
const IDENTITY_START_SLACK_MS = 10_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

export function parseServerStopMarker(raw: unknown): ServerStopMarker | null {
  if (!isRecord(raw)) return null;
  if (raw.version !== STOP_MARKER_VERSION) return null;
  if (typeof raw.pid !== 'number' || !Number.isInteger(raw.pid) || raw.pid <= 0) return null;
  if (!nonEmptyString(raw.requestedAt) || Number.isNaN(Date.parse(raw.requestedAt))) return null;
  if (typeof raw.reason !== 'string' || !(REASONS as readonly string[]).includes(raw.reason)) return null;
  if (raw.bootId !== undefined && !nonEmptyString(raw.bootId)) return null;
  if (raw.processStart !== undefined && !nonEmptyString(raw.processStart)) return null;
  if (raw.startedAt !== undefined && (!nonEmptyString(raw.startedAt) || Number.isNaN(Date.parse(raw.startedAt)))) {
    return null;
  }
  return {
    version: STOP_MARKER_VERSION,
    pid: raw.pid,
    ...(typeof raw.bootId === 'string' ? { bootId: raw.bootId } : {}),
    ...(typeof raw.processStart === 'string' ? { processStart: raw.processStart } : {}),
    ...(typeof raw.startedAt === 'string' ? { startedAt: raw.startedAt } : {}),
    requestedAt: raw.requestedAt,
    reason: raw.reason as StopMarkerReason,
  };
}

/** Read the marker; missing or malformed content reads as absent. */
export function readServerStopMarker(file: string): ServerStopMarker | null {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  try {
    return parseServerStopMarker(JSON.parse(text));
  } catch {
    return null;
  }
}

/** Atomic 0600 write: a reader never observes a partial marker. */
export function writeServerStopMarker(file: string, marker: ServerStopMarker): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
  const fd = openSync(temp, 'wx', 0o600);
  try {
    writeSync(fd, `${JSON.stringify(marker)}\n`);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(temp, file);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      /* ignore */
    }
    throw error;
  }
}

/**
 * Write a marker without letting a filesystem failure block the stop. Only the
 * errno code is logged, never the error message or any payload.
 */
export function writeStopMarkerSafely(file: string, marker: ServerStopMarker, log: StopMarkerLogger): boolean {
  try {
    writeServerStopMarker(file, marker);
    return true;
  } catch (error) {
    const code =
      typeof (error as NodeJS.ErrnoException | undefined)?.code === 'string'
        ? (error as NodeJS.ErrnoException).code
        : 'unknown';
    log.logAlways('warn', 'server_stop_marker_failed', { reason: code });
    return false;
  }
}

/** Remove the marker only when `matches` accepts it (best effort). */
export function removeServerStopMarker(file: string, matches?: (marker: ServerStopMarker) => boolean): boolean {
  if (matches) {
    const current = readServerStopMarker(file);
    if (!current || !matches(current)) return false;
  }
  try {
    unlinkSync(file);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
  }
}

/**
 * Whether a stop marker names the same process as `target`.
 *
 * Identity fields that both sides carry must agree (bootId, exact lstart).
 * Older servers have no bootId, so the shell's marker may match on
 * `processStart` or, for legacy records, on `startedAt` within a small slack.
 * A marker that matches nothing is stale and must not suppress recovery.
 */
export function stopMarkerMatchesTarget(marker: ServerStopMarker, target: StopMarkerTarget): boolean {
  if (marker.pid !== target.pid) return false;
  let compared = false;
  if (marker.bootId && target.bootId) {
    if (marker.bootId !== target.bootId) return false;
    compared = true;
  }
  if (marker.processStart && target.processStart) {
    if (marker.processStart !== target.processStart) return false;
    compared = true;
  }
  if (compared) return true;
  if (marker.startedAt && target.startedAt) {
    const a = Date.parse(marker.startedAt);
    const b = Date.parse(target.startedAt);
    if (!Number.isNaN(a) && !Number.isNaN(b)) return Math.abs(a - b) <= IDENTITY_START_SLACK_MS;
  }
  return false;
}
