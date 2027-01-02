/**
 * Shared structured logging for WebSocket connection lifecycles.
 *
 * The chat hub and the terminal gateway both open records in
 * `state/connections.ts`. Their `ws_connected` / `ws_closed` lines carry the
 * connection registry's identity (ticket device + optional client
 * descriptor), and are throttled per `(source, kind)` window so a reconnect
 * loop cannot flush the diagnostic window while still leaving a summary.
 *
 * `ws_action` / `ws_rejected` written by the hub deliberately bypass this
 * throttle: they carry the full connection identity on every request.
 */

import type { WsClientApp } from '@hermit/protocol';
import { LEGACY_DEVICE_ID } from '../state/devices.js';
import type { ConnectionRecord } from '../state/connections.js';
import type { Logger } from './logger.js';

export type ConnectionLifecycleEvent = 'connected' | 'closed';

export type ConnectionCloseReason =
  | 'client'
  | 'error'
  | 'timeout'
  | 'revoked'
  | 'evicted'
  | 'too_many'
  | 'shutdown'
  | 'slow_bytes'
  | 'slow_frames';

export interface ConnectionOrigin {
  connectionId: string;
  deviceId?: string;
  clientId?: string;
  app?: WsClientApp;
  appVersion?: string;
}

/** Identity bindings for connection lines; absent fields are omitted. */
export function connectionOrigin(record: ConnectionRecord): ConnectionOrigin {
  return {
    connectionId: record.id,
    ...(record.deviceId ? { deviceId: record.deviceId } : {}),
    ...(record.clientId ? { clientId: record.clientId } : {}),
    ...(record.app ? { app: record.app } : {}),
    ...(record.appVersion ? { appVersion: record.appVersion } : {}),
  };
}

export function connectionLog(log: Logger, record: ConnectionRecord): Logger {
  return log.child({ ...connectionOrigin(record), sourceKind: record.kind });
}

/**
 * Throttle bucket key: paired devices by their id, everything else (the owner
 * key, anonymous legacy sockets) by address plus the client's tab id when the
 * ticket carried one, so two local windows keep separate buckets.
 */
export function connectionSource(record: ConnectionRecord): string {
  const deviceId = record.deviceId;
  if (deviceId && deviceId !== LEGACY_DEVICE_ID) return `device:${deviceId}`;
  const address = record.address ?? 'unknown';
  return record.clientId ? `legacy:${address}:${record.clientId}` : `legacy:${address}`;
}

export function logConnectionOpened(log: Logger, record: ConnectionRecord, extra: Record<string, unknown> = {}): void {
  connectionLog(log, record).info('ws_connected', {
    kind: record.kind,
    local: record.local,
    address: record.address,
    userAgent: record.userAgent,
    ...extra,
  });
}

export interface ConnectionClosedLogOptions {
  reason: ConnectionCloseReason;
  durationMs?: number;
  closeCode?: number;
  closeReason?: string;
  viewingSessionId?: string | null;
  idleMs?: number;
  limitMs?: number;
}

export function logConnectionClosed(
  log: Logger,
  record: ConnectionRecord,
  reason: ConnectionCloseReason,
  durationMs: number,
  details: Omit<ConnectionClosedLogOptions, 'reason' | 'durationMs'> = {},
): void {
  connectionLog(log, record).info('ws_closed', {
    reason,
    durationMs: Math.max(0, durationMs),
    ...(details.closeCode !== undefined ? { closeCode: details.closeCode } : {}),
    ...(details.closeReason ? { closeReason: details.closeReason.slice(0, 200) } : {}),
    ...(details.viewingSessionId ? { viewingSessionId: details.viewingSessionId } : {}),
    ...(details.idleMs !== undefined ? { idleMs: details.idleMs } : {}),
    ...(details.limitMs !== undefined ? { limitMs: details.limitMs } : {}),
  });
}

export interface ConnectionFlutterSnapshot {
  kind: ConnectionRecord['kind'];
  windowMs: number;
  suppressed: { connected: number; closed: number };
  totalSuppressed: number;
  lastEvent: ConnectionLifecycleEvent;
  lastConnectionId: string;
  lastClientId?: string;
  lastReason?: string;
  address?: string;
}

export function logConnectionFlutter(log: Logger, record: ConnectionRecord, snapshot: ConnectionFlutterSnapshot): void {
  connectionLog(log, record).warn('ws_connection_flutter', {
    ...snapshot,
    suppressed: { ...snapshot.suppressed },
  });
}

export interface ConnectionThrottleDecision {
  /** Write the event's info line (its first occurrence in this window). */
  emit: boolean;
  /** Set only on the event that brings suppressed count to the threshold. */
  flutter?: ConnectionFlutterSnapshot;
}

interface ThrottleBucket {
  windowStart: number;
  emitted: { connected: boolean; closed: boolean };
  suppressed: { connected: number; closed: number };
  flutterEmitted: boolean;
  lastEvent: ConnectionLifecycleEvent;
  lastConnectionId: string;
  lastClientId?: string;
  lastReason?: string;
  address?: string;
}

/**
 * Per `(source, kind)` 60s windows: at most one `ws_connected` info, one
 * `ws_closed` info and one `ws_connection_flutter` warn (written once when
 * suppressed events first reach three, then frozen for the window). Buckets
 * are bounded; the oldest inserted bucket is evicted first.
 */
export class ConnectionEventThrottle {
  private readonly buckets = new Map<string, ThrottleBucket>();
  private readonly windowMs: number;
  private readonly maxBuckets: number;
  private readonly now: () => number;
  readonly flutterThreshold = 3;

  constructor(options: { windowMs?: number; maxBuckets?: number; now?: () => number } = {}) {
    this.windowMs = options.windowMs ?? 60_000;
    this.maxBuckets = options.maxBuckets ?? 500;
    this.now = options.now ?? Date.now;
  }

  admit(record: ConnectionRecord, event: ConnectionLifecycleEvent, reason?: string): ConnectionThrottleDecision {
    const now = this.now();
    const key = `${connectionSource(record)}\u0000${record.kind}`;
    let bucket = this.buckets.get(key);
    if (bucket && now - bucket.windowStart >= this.windowMs) {
      this.buckets.delete(key);
      bucket = undefined;
    }
    if (!bucket) {
      bucket = {
        windowStart: now,
        emitted: { connected: false, closed: false },
        suppressed: { connected: 0, closed: 0 },
        flutterEmitted: false,
        lastEvent: event,
        lastConnectionId: record.id,
      };
      while (this.buckets.size >= this.maxBuckets) {
        const oldest = this.buckets.keys().next().value;
        if (oldest === undefined) break;
        this.buckets.delete(oldest);
      }
      this.buckets.set(key, bucket);
    } else {
      // Touch so eviction stays "oldest write first".
      this.buckets.delete(key);
      this.buckets.set(key, bucket);
    }
    bucket.lastEvent = event;
    bucket.lastConnectionId = record.id;
    if (record.clientId) bucket.lastClientId = record.clientId;
    else delete bucket.lastClientId;
    if (reason) bucket.lastReason = reason;
    else delete bucket.lastReason;
    if (record.address) bucket.address = record.address;
    else delete bucket.address;

    if (!bucket.emitted[event]) {
      bucket.emitted[event] = true;
      return { emit: true };
    }
    bucket.suppressed[event] += 1;
    const total = bucket.suppressed.connected + bucket.suppressed.closed;
    if (!bucket.flutterEmitted && total === this.flutterThreshold) {
      bucket.flutterEmitted = true;
      return {
        emit: false,
        flutter: {
          kind: record.kind,
          windowMs: this.windowMs,
          suppressed: { ...bucket.suppressed },
          totalSuppressed: total,
          lastEvent: bucket.lastEvent,
          lastConnectionId: bucket.lastConnectionId,
          ...(bucket.lastClientId ? { lastClientId: bucket.lastClientId } : {}),
          ...(bucket.lastReason ? { lastReason: bucket.lastReason } : {}),
          ...(bucket.address ? { address: bucket.address } : {}),
        },
      };
    }
    return { emit: false };
  }
}

/** Admit one connection lifecycle event and write the lines it permits. */
export function recordConnectionEvent(
  log: Logger,
  throttle: ConnectionEventThrottle,
  record: ConnectionRecord,
  event: 'connected',
): void;
export function recordConnectionEvent(
  log: Logger,
  throttle: ConnectionEventThrottle,
  record: ConnectionRecord,
  event: 'closed',
  options: ConnectionClosedLogOptions,
): void;
export function recordConnectionEvent(
  log: Logger,
  throttle: ConnectionEventThrottle,
  record: ConnectionRecord,
  event: ConnectionLifecycleEvent,
  options?: ConnectionClosedLogOptions,
): void {
  try {
    const decision = throttle.admit(record, event, options?.reason);
    if (event === 'connected') {
      if (decision.emit) logConnectionOpened(log, record);
    } else if (decision.emit && options) {
      logConnectionClosed(
        log,
        record,
        options.reason,
        options.durationMs ?? Math.max(0, Date.now() - record.connectedAt),
        {
          ...(options.closeCode !== undefined ? { closeCode: options.closeCode } : {}),
          ...(options.closeReason ? { closeReason: options.closeReason } : {}),
          ...(options.viewingSessionId ? { viewingSessionId: options.viewingSessionId } : {}),
          ...(options.idleMs !== undefined ? { idleMs: options.idleMs } : {}),
          ...(options.limitMs !== undefined ? { limitMs: options.limitMs } : {}),
        },
      );
    }
    if (decision.flutter) logConnectionFlutter(log, record, decision.flutter);
  } catch {
    /* Diagnostics only: logging failures must never break the socket path. */
  }
}
