import path from 'node:path';
import { STATE_DIR } from '../config.js';
import { AsyncLineFile } from '../logging/line-file.js';

export const AUDIT_FILE = path.join(STATE_DIR, 'audit.log');
export const AUDIT_PREVIOUS = `${AUDIT_FILE}.1`;

/** One generation is kept: at most ~4MB of history. */
const MAX_BYTES = 2 * 1024 * 1024;

export interface AuditSink {
  record(event: string, detail: Record<string, unknown>): void;
  flush(): Promise<void>;
}

/**
 * One ordered asynchronous writer for the audit log. A full file is rotated
 * first (one previous generation kept); if rotation fails the event is
 * dropped — the log stays bounded and the next event retries. A security
 * decision never depends on the log, so losing lines is the safe side.
 *
 * Created lazily so a process that installs another sink (the supervised API
 * forwards to the Supervisor over IPC) never opens the file itself.
 */
function createFileAuditSink(): AuditSink {
  const writer = new AsyncLineFile({
    file: AUDIT_FILE,
    maxBytes: MAX_BYTES,
    keep: 1,
    mode: 0o600,
    maxQueueLines: 2048,
    maxQueueBytes: MAX_BYTES,
    dropOnRotateFailure: true,
  });
  return {
    record(event, detail) {
      const line = JSON.stringify({ at: new Date().toISOString(), event, ...detail });
      writer.write(line);
    },
    flush() {
      return writer.flush();
    },
  };
}

let defaultSink: AuditSink | null = null;
let sinkOverride: AuditSink | null = null;

function activeSink(): AuditSink {
  if (sinkOverride) return sinkOverride;
  if (!defaultSink) defaultSink = createFileAuditSink();
  return defaultSink;
}

/**
 * Replace the process-wide audit sink. The Supervisor leaves this unset (the
 * single file writer); the supervised API installs its IPC forwarder; tests
 * can install a recorder. Passing null restores the local file writer.
 */
export function setAuditSink(sink: AuditSink | null): void {
  sinkOverride = sink;
}

/**
 * One JSON line per security-relevant event: token rotation, a blocked source,
 * a refused capability, a remote connection coming and going. Best effort by
 * design — an audit write must never turn a clean response into a 500, and
 * callers never receive a rejected promise.
 */
export function audit(event: string, detail: Record<string, unknown> = {}): void {
  try {
    activeSink().record(event, detail);
  } catch {
    /* best effort */
  }
}

/** Resolve once every queued audit line has been handed to the filesystem. */
export function flushAudit(): Promise<void> {
  try {
    return activeSink().flush();
  } catch {
    return Promise.resolve();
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
