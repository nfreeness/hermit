import { randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import path from 'node:path';

/**
 * Desktop-side reader/writer for `<STATE_DIR>/server.stop.json`.
 *
 * Mirrors `server/src/state/stop-marker.ts` (the desktop bundle cannot import
 * server sources at runtime). The schema is identical so the server's marker
 * (API stop) and the shell's fallback marker (old server without `server_stop`)
 * can be read by either side. `tests/unit/desktopLifecycle.test.ts` checks the
 * two implementations agree. Only process identity and time are stored: never
 * a token or message payload.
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

/** `lstart` has second precision; `startedAt` is taken slightly after exec. */
export const STOP_MARKER_IDENTITY_START_SLACK_MS = 10_000;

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

/** Errno-only reason safe to log; the error message may contain paths or payloads. */
export function stopMarkerFailureCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === 'string' ? code : 'unknown';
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
 * Older servers have no bootId, so the marker may match on `processStart` or,
 * for legacy records, on `startedAt` within a small slack. A marker that
 * matches nothing is stale and must not suppress recovery.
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
    if (!Number.isNaN(a) && !Number.isNaN(b)) return Math.abs(a - b) <= STOP_MARKER_IDENTITY_START_SLACK_MS;
  }
  return false;
}
