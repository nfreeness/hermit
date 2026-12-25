/**
 * Client-reported renderer events (`POST /api/diagnostics/client-log`).
 *
 * The browser is an untrusted input boundary: every event is checked against
 * a fixed event/level table, flat scalar data keys, per-event and per-batch
 * size limits, then filtered by the effective `client` module level and
 * finally rate-limited per device. Accepted lines go to their own file
 * (`client.jsonl`) with the server's receive time, boot id and device id, and
 * are redacted by the shared logger before serialization.
 */

import {
  CLIENT_LOG_DATA_KEYS,
  CLIENT_LOG_EVENT_LEVELS,
  MAX_CLIENT_LOG_BATCH_BYTES,
  MAX_CLIENT_LOG_DATA_KEYS,
  MAX_CLIENT_LOG_EVENT_BYTES,
  MAX_CLIENT_LOG_EVENTS,
  MAX_CLIENT_LOG_STACK,
  MAX_CLIENT_LOG_STRING,
  type ClientLogDataValue,
  type ClientLogMsg,
  type ServerLogLevel,
  type WsClientDescriptor,
} from '@hermit/protocol';
import { CLIENT_LOG_FILE } from '../config.js';
import { sanitizeWsClient } from '../state/ws-tickets.js';
import { Logger } from './logger.js';

const RUNNING_TESTS = process.env.NODE_TEST_CONTEXT !== undefined;

/** The client log file used outside tests; tests inject a temporary path. */
export function defaultClientLogFile(): string | null {
  return RUNNING_TESTS ? null : CLIENT_LOG_FILE;
}

const DATA_KEY_SET = new Set<string>(CLIENT_LOG_DATA_KEYS);
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export interface ValidatedClientLogEvent {
  msg: ClientLogMsg;
  level: ServerLogLevel;
  data: Record<string, ClientLogDataValue>;
  connectionId?: string;
  sessionId?: string;
}

function normalizeId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (!value || value.length > 200 || CONTROL_CHARS.test(value)) return undefined;
  return value;
}

function validateData(raw: unknown): { ok: true; data: Record<string, ClientLogDataValue> } | { ok: false } {
  if (raw === undefined) return { ok: true, data: {} };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false };
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > MAX_CLIENT_LOG_DATA_KEYS) return { ok: false };
  const data: Record<string, ClientLogDataValue> = {};
  for (const [key, value] of entries) {
    if (!DATA_KEY_SET.has(key)) return { ok: false };
    if (value === null) {
      data[key] = null;
      continue;
    }
    const type = typeof value;
    if (type === 'string') {
      const max = key === 'stack' ? MAX_CLIENT_LOG_STACK : MAX_CLIENT_LOG_STRING;
      if ((value as string).length > max) return { ok: false };
      data[key] = value as string;
      continue;
    }
    if (type === 'number') {
      if (!Number.isFinite(value as number)) return { ok: false };
      data[key] = value as number;
      continue;
    }
    if (type === 'boolean') {
      data[key] = value as boolean;
      continue;
    }
    return { ok: false };
  }
  return { ok: true, data };
}

/** Validate one client event; invalid events are dropped, never stored. */
export function validateClientLogEvent(raw: unknown): ValidatedClientLogEvent | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.msg !== 'string') return null;
  if (!Object.prototype.hasOwnProperty.call(CLIENT_LOG_EVENT_LEVELS, record.msg)) return null;
  const msg = record.msg as ClientLogMsg;
  const level = CLIENT_LOG_EVENT_LEVELS[msg];
  if (record.level !== undefined && record.level !== level) return null;
  const parsed = validateData(record.data);
  if (!parsed.ok) return null;
  const data = { ...parsed.data };
  if (record.ts !== undefined) {
    if (typeof record.ts !== 'string' || record.ts.length > 64 || Number.isNaN(Date.parse(record.ts))) return null;
    data.clientTs = record.ts;
  }
  try {
    if (Buffer.byteLength(JSON.stringify(record)) > MAX_CLIENT_LOG_EVENT_BYTES) return null;
  } catch {
    return null;
  }
  const connectionId = normalizeId(record.connectionId);
  const sessionId = normalizeId(record.sessionId);
  return {
    msg,
    level,
    data,
    ...(connectionId ? { connectionId } : {}),
    ...(sessionId ? { sessionId } : {}),
  };
}

export interface ValidatedClientLogRequest {
  client: WsClientDescriptor;
  events: unknown[];
}

/** Validate the whole batch envelope; a malformed envelope is a 400. */
export function validateClientLogRequest(
  body: unknown,
): { ok: true; request: ValidatedClientLogRequest } | { ok: false; error: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: '请求体必须是 JSON 对象' };
  }
  try {
    if (Buffer.byteLength(JSON.stringify(body)) > MAX_CLIENT_LOG_BATCH_BYTES) {
      return { ok: false, error: '日志批次超过 64 KiB' };
    }
  } catch {
    return { ok: false, error: '请求体无法序列化' };
  }
  const record = body as Record<string, unknown>;
  if (!record.client || typeof record.client !== 'object' || Array.isArray(record.client)) {
    return { ok: false, error: 'client 必须是对象' };
  }
  const client = sanitizeWsClient(record.client);
  if (!client?.clientId) return { ok: false, error: 'client.clientId 非法' };
  if (!Array.isArray(record.events)) return { ok: false, error: 'events 必须是数组' };
  if (record.events.length > MAX_CLIENT_LOG_EVENTS) {
    return { ok: false, error: `单批最多 ${MAX_CLIENT_LOG_EVENTS} 条事件` };
  }
  return { ok: true, request: { client, events: record.events } };
}

/**
 * Per-device token bucket: 60 events per minute, refilled continuously at one
 * event per second. Each accepted event costs one token; rejected events and
 * below-threshold events cost nothing.
 */
export class ClientLogRateLimiter {
  private readonly buckets = new Map<string, { tokens: number; updatedAt: number }>();
  private readonly auditedAt = new Map<string, number>();
  private readonly capacity: number;
  private readonly refillPerSecond: number;
  private readonly auditIntervalMs: number;
  private readonly now: () => number;
  private readonly maxDevices: number;

  constructor(
    options: {
      capacity?: number;
      refillPerSecond?: number;
      auditIntervalMs?: number;
      now?: () => number;
      maxDevices?: number;
    } = {},
  ) {
    this.capacity = options.capacity ?? 60;
    this.refillPerSecond = options.refillPerSecond ?? 1;
    this.auditIntervalMs = options.auditIntervalMs ?? 60_000;
    this.now = options.now ?? Date.now;
    this.maxDevices = options.maxDevices ?? 1000;
  }

  /** Consume one token for this device; false means the bucket is empty. */
  consume(deviceId: string): boolean {
    const now = this.now();
    let bucket = this.buckets.get(deviceId);
    if (!bucket) {
      bucket = { tokens: this.capacity, updatedAt: now };
      this.buckets.set(deviceId, bucket);
      this.prune(this.buckets);
    } else {
      const elapsed = Math.max(0, now - bucket.updatedAt);
      bucket.tokens = Math.min(this.capacity, bucket.tokens + (elapsed / 1000) * this.refillPerSecond);
      bucket.updatedAt = now;
    }
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }

  /** True at most once per audit interval for each device. */
  shouldAudit(deviceId: string): boolean {
    const now = this.now();
    const last = this.auditedAt.get(deviceId);
    if (last !== undefined && now - last < this.auditIntervalMs) return false;
    this.auditedAt.set(deviceId, now);
    this.prune(this.auditedAt);
    return true;
  }

  private prune(map: Map<string, unknown>): void {
    while (map.size > this.maxDevices) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
}

export interface ClientLogWriterOptions {
  file: string | null;
  bootId: string;
  now?: () => number;
  maxBytes?: number;
  keep?: number;
  maxAgeDays?: number;
}

/** Writes accepted client events to `client.jsonl` through the shared Logger. */
export class ClientLogWriter {
  private readonly logger: Logger;

  constructor(options: ClientLogWriterOptions) {
    this.logger = new Logger(
      {
        file: options.file,
        scope: 'client',
        now: options.now,
        maxBytes: options.maxBytes,
        keep: options.keep,
        maxAgeDays: options.maxAgeDays,
      },
      { bootId: options.bootId },
    );
  }

  write(deviceId: string, client: WsClientDescriptor, event: ValidatedClientLogEvent): void {
    const bindings: Record<string, unknown> = { deviceId };
    if (client.clientId) bindings.clientId = client.clientId;
    if (client.app) bindings.app = client.app;
    if (client.appVersion) bindings.appVersion = client.appVersion;
    if (event.connectionId) bindings.connectionId = event.connectionId;
    if (event.sessionId) bindings.sessionId = event.sessionId;
    this.logger.child(bindings, 'client').logAlways(event.level, event.msg, event.data);
  }

  /** Resolve once every event written so far has landed in `client.jsonl`. */
  flush(): Promise<void> {
    return this.logger.flush();
  }
}
