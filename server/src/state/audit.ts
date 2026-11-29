import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import path from 'node:path';
import { STATE_DIR } from '../config.js';

export const AUDIT_FILE = path.join(STATE_DIR, 'audit.log');
export const AUDIT_PREVIOUS = `${AUDIT_FILE}.1`;

/** One generation is kept: at most ~4MB of history. */
const MAX_BYTES = 2 * 1024 * 1024;

/**
 * Whether this event may be appended. A full file is rotated first; if that
 * fails (a read-only directory, a rename held open), the write is dropped —
 * the log stays bounded and the next event retries the rotation. A security
 * decision never depends on the log, so losing lines is the safe side.
 */
function mayAppend(): boolean {
  try {
    if (statSync(AUDIT_FILE).size < MAX_BYTES) return true;
  } catch {
    return true; // no file yet
  }
  try {
    // Overwrites the previous generation; rename is atomic on the same volume.
    renameSync(AUDIT_FILE, AUDIT_PREVIOUS);
    return true;
  } catch {
    return false;
  }
}

/**
 * One JSON line per security-relevant event: token rotation, a blocked source,
 * a refused capability, a remote connection coming and going. Best effort by
 * design — an audit write must never turn a clean response into a 500.
 */
export function audit(event: string, detail: Record<string, unknown> = {}): void {
  try {
    mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
    if (!mayAppend()) return;
    const line = JSON.stringify({ at: new Date().toISOString(), event, ...detail });
    appendFileSync(AUDIT_FILE, line + '\n', { mode: 0o600 });
  } catch {
    /* best effort */
  }
}

/**
 * A per-source audit throttle: at most one line per window per address.
 *
 * Memory is bounded by evicting a single entry, never by `clear()`: a caller
 * that can vary the address it presents (a local process setting
 * `X-Forwarded-For`, a wide allow-list range) would otherwise reset every
 * throttle at once and refill the log in one burst.
 *
 * One implementation for every caller — pairing failures, blocked sources,
 * refused owner keys — so the three cannot drift apart.
 */
export function createSourceThrottle(
  event: string,
  windowMs: number,
  maxKeys = 200,
): (source: string | null | undefined, detail?: Record<string, unknown>) => void {
  const last = new Map<string, number>();
  return (source, detail = {}) => {
    const key = source ?? 'unknown';
    const now = Date.now();
    if (now - (last.get(key) ?? 0) < windowMs) return;
    if (last.size >= maxKeys && !last.has(key)) {
      const oldest = last.keys().next().value;
      if (oldest !== undefined) last.delete(oldest);
    }
    // Re-inserting moves the key to the end, so eviction order stays "oldest
    // write first".
    last.delete(key);
    last.set(key, now);
    audit(event, { address: key, ...detail });
  };
}
