/**
 * Renderer-side diagnostics log.
 *
 * Captures uncaught errors, unhandled rejections, `console.warn/error` and
 * explicit socket/business events, buffers them in a bounded ring (100 events
 * / 50 KiB), and forwards small batches to `POST /api/diagnostics/client-log`.
 * The server validates the event table, applies the `client` module level,
 * rate-limits per device and redacts before writing `client.jsonl`.
 *
 * Content boundary: console arguments are never serialized — only the first
 * argument's short text (objects become `[object]`) and an Error's name,
 * enumerable code, message (≤200) and the first 5 stack lines. Error
 * messages and stacks may still contain application text; they stay in the
 * local state directory and are only exported by the machine's owner.
 */

import {
  CLIENT_LOG_DATA_KEYS,
  CLIENT_LOG_EVENT_LEVELS,
  MAX_CLIENT_LOG_DATA_KEYS,
  MAX_CLIENT_LOG_EVENTS,
  MAX_CLIENT_LOG_LABEL,
  MAX_CLIENT_LOG_STACK,
  MAX_CLIENT_LOG_STRING,
  type ClientLogDataValue,
  type ClientLogEvent,
  type ClientLogMsg,
  type ServerLogLevel,
  type WsClientDescriptor,
} from '@hermit/protocol';
import { clientDescriptor, clientId, getToken } from '../api';
import { serverUrl } from '../serverBase';

export const CLIENT_LOG_MAX_BUFFER_ENTRIES = 100;
export const CLIENT_LOG_MAX_BUFFER_BYTES = 50 * 1024;
export const CLIENT_LOG_FLUSH_THRESHOLD = 16;
export const CLIENT_LOG_FLUSH_INTERVAL_MS = 1000;
export const CLIENT_LOG_WS_WINDOW_MS = 60_000;
export const CLIENT_LOG_CONSOLE_DEDUP_MS = 10_000;
const MAX_BATCH = MAX_CLIENT_LOG_EVENTS;
const MAX_DEDUP_ENTRIES = 100;

const DATA_KEY_SET = new Set<string>(CLIENT_LOG_DATA_KEYS);
/** Draft lifecycle events carry identifiers only: never prompt or attachment text. */
const DRAFT_LOG_DATA_KEYS = new Set<string>(['reason', 'code', 'source', 'result', 'draft', 'restoredToComposer']);

export interface ClientLogWindow {
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
}

export interface ClientLogConsole {
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

export interface ClientLoggerOptions {
  now?: () => number;
  fetchImpl?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  getToken?: () => string;
  descriptor?: () => WsClientDescriptor;
  /** Auto-flush interval; `0` disables the timer (tests flush explicitly). */
  timerMs?: number;
}

export interface ClientLogStats {
  buffered: number;
  bufferedBytes: number;
  dropped: number;
  suppressedConsole: number;
  suppressedWs: number;
}

function clipString(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

function sanitizeData(
  raw: Record<string, ClientLogDataValue> | undefined,
  allowed: ReadonlySet<string> = DATA_KEY_SET,
): Record<string, ClientLogDataValue> {
  const data: Record<string, ClientLogDataValue> = {};
  if (!raw) return data;
  let count = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (!allowed.has(key) || count >= MAX_CLIENT_LOG_DATA_KEYS) continue;
    if (value === null) {
      data[key] = null;
      count += 1;
      continue;
    }
    if (typeof value === 'string') {
      data[key] = clipString(value, key === 'stack' ? MAX_CLIENT_LOG_STACK : MAX_CLIENT_LOG_STRING);
      count += 1;
      continue;
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) continue;
      data[key] = value;
      count += 1;
      continue;
    }
    if (typeof value === 'boolean') {
      data[key] = value;
      count += 1;
    }
  }
  return data;
}

/** First argument's short text; objects are never serialized. */
function consoleLabel(value: unknown): string {
  if (typeof value === 'string') return clipString(value, MAX_CLIENT_LOG_LABEL);
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return clipString(String(value), MAX_CLIENT_LOG_LABEL);
  }
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  return '[object]';
}

function errorFields(error: Error): Record<string, ClientLogDataValue> {
  const fields: Record<string, ClientLogDataValue> = {};
  if (typeof error.name === 'string' && error.name) fields.name = clipString(error.name, MAX_CLIENT_LOG_LABEL);
  try {
    for (const key of Object.keys(error)) {
      if (key !== 'code') continue;
      const code = (error as unknown as { code?: unknown }).code;
      if (typeof code === 'string') fields.code = clipString(code, MAX_CLIENT_LOG_LABEL);
      else if (typeof code === 'number' && Number.isFinite(code)) fields.code = code;
    }
  } catch {
    /* exotic errors may throw on property access */
  }
  if (typeof error.message === 'string' && error.message) {
    fields.message = clipString(error.message, MAX_CLIENT_LOG_LABEL);
  }
  if (typeof error.stack === 'string' && error.stack) {
    const frames = error.stack.split('\n').slice(0, 5).join('\n');
    fields.stack = clipString(frames, MAX_CLIENT_LOG_STACK);
  }
  return fields;
}

interface WsWindowState {
  windowStart: number;
  suppressed: number;
  last: ClientLogEvent;
}

/** Error fields for explicit events such as `ws_handler_failed`. */
export function clientErrorData(error: unknown, label: string): Record<string, ClientLogDataValue> {
  const data: Record<string, ClientLogDataValue> = {
    label: clipString(label, MAX_CLIENT_LOG_LABEL),
  };
  if (error instanceof Error) Object.assign(data, errorFields(error));
  return data;
}

export class ClientLogger {
  private readonly now: () => number;
  private readonly fetchImpl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  private readonly getToken: () => string;
  private readonly descriptor: () => WsClientDescriptor;
  private buffer: Array<{ event: ClientLogEvent; bytes: number }> = [];
  private bufferBytes = 0;
  private dropped = 0;
  private flushing = false;
  private pendingFlush = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly consoleDedup = new Map<string, { windowStart: number; suppressed: number }>();
  private readonly wsWindows = new Map<string, WsWindowState>();
  private connectionIds: { chat: string | null; terminal: string | null } = { chat: null, terminal: null };
  private sessionId: string | null = null;
  private installed = false;
  private installedConsole: ClientLogConsole | null = null;
  private originalWarn: ((...args: unknown[]) => void) | null = null;
  private originalError: ((...args: unknown[]) => void) | null = null;
  private readonly listeners: Array<{ target: ClientLogWindow; type: string; handler: (event: unknown) => void }> = [];

  constructor(options: ClientLoggerOptions = {}) {
    this.now = options.now ?? Date.now;
    this.fetchImpl =
      options.fetchImpl ??
      ((input, init) => {
        return globalThis.fetch(input, init);
      });
    this.getToken = options.getToken ?? (() => getToken());
    this.descriptor = options.descriptor ?? (() => clientDescriptor());
    const timerMs = options.timerMs ?? CLIENT_LOG_FLUSH_INTERVAL_MS;
    if (timerMs > 0) {
      this.timer = setInterval(() => {
        void this.flush();
      }, timerMs);
      (this.timer as unknown as { unref?: () => void }).unref?.();
    }
  }

  setConnectionId(channel: 'chat' | 'terminal', connectionId: string | null): void {
    this.connectionIds[channel] = connectionId;
  }

  setSessionId(sessionId: string | null): void {
    this.sessionId = sessionId;
  }

  stats(): ClientLogStats {
    let suppressedConsole = 0;
    for (const entry of this.consoleDedup.values()) suppressedConsole += entry.suppressed;
    let suppressedWs = 0;
    for (const entry of this.wsWindows.values()) suppressedWs += entry.suppressed;
    return {
      buffered: this.buffer.length,
      bufferedBytes: this.bufferBytes,
      dropped: this.dropped,
      suppressedConsole,
      suppressedWs,
    };
  }

  log(level: ServerLogLevel, msg: ClientLogMsg, data?: Record<string, ClientLogDataValue>): void {
    try {
      const event = this.buildEvent(level, msg, data);
      if (msg === 'ws_open' || msg === 'ws_closed') {
        this.recordWsEvent(event);
        return;
      }
      this.enqueue(event);
    } catch {
      /* diagnostics must never break the caller */
    }
  }

  private buildEvent(
    level: ServerLogLevel,
    msg: ClientLogMsg,
    data?: Record<string, ClientLogDataValue>,
  ): ClientLogEvent {
    const sanitized = sanitizeData(data, msg.startsWith('draft_') ? DRAFT_LOG_DATA_KEYS : DATA_KEY_SET);
    let channel: 'chat' | 'terminal' | null = null;
    if (msg.startsWith('ws_')) {
      channel = sanitized.channel === 'terminal' ? 'terminal' : 'chat';
      sanitized.channel = channel;
    }
    const connectionId = channel === 'terminal' ? this.connectionIds.terminal : this.connectionIds.chat;
    const fixedLevel = CLIENT_LOG_EVENT_LEVELS[msg] ?? level;
    return {
      msg,
      level: fixedLevel,
      ts: new Date(this.now()).toISOString(),
      ...(connectionId ? { connectionId } : {}),
      ...(this.sessionId ? { sessionId: this.sessionId } : {}),
      ...(Object.keys(sanitized).length > 0 ? { data: sanitized } : {}),
    };
  }

  private recordWsEvent(event: ClientLogEvent): void {
    const channel = event.data?.channel === 'terminal' ? 'terminal' : 'chat';
    const key = `${event.msg}:${channel}`;
    const now = this.now();
    const state = this.wsWindows.get(key);
    if (!state || now - state.windowStart >= CLIENT_LOG_WS_WINDOW_MS) {
      if (state && state.suppressed > 0) {
        this.enqueue({
          ...state.last,
          ts: new Date(now).toISOString(),
          data: { ...(state.last.data ?? {}), suppressed: state.suppressed },
        });
      }
      if (this.wsWindows.size >= MAX_DEDUP_ENTRIES && !this.wsWindows.has(key)) {
        const oldest = this.wsWindows.keys().next().value;
        if (oldest !== undefined) this.wsWindows.delete(oldest);
      }
      this.wsWindows.set(key, { windowStart: now, suppressed: 0, last: event });
      this.enqueue(event);
      return;
    }
    state.suppressed += 1;
    state.last = event;
  }

  private summarizeWsWindows(): void {
    const now = this.now();
    for (const state of this.wsWindows.values()) {
      if (state.suppressed <= 0) continue;
      this.enqueue({
        ...state.last,
        ts: new Date(now).toISOString(),
        data: { ...(state.last.data ?? {}), suppressed: state.suppressed },
      });
      state.suppressed = 0;
      state.windowStart = now;
    }
  }

  private enqueue(event: ClientLogEvent): void {
    let bytes: number;
    try {
      bytes = new TextEncoder().encode(JSON.stringify(event)).length;
    } catch {
      return;
    }
    this.buffer.push({ event, bytes });
    this.bufferBytes += bytes;
    while (this.buffer.length > CLIENT_LOG_MAX_BUFFER_ENTRIES || this.bufferBytes > CLIENT_LOG_MAX_BUFFER_BYTES) {
      const removed = this.buffer.shift();
      if (!removed) break;
      this.bufferBytes -= removed.bytes;
      this.dropped += 1;
    }
    if (this.buffer.length >= CLIENT_LOG_FLUSH_THRESHOLD) void this.flush();
  }

  private clearBuffer(): void {
    this.buffer = [];
    this.bufferBytes = 0;
  }

  /**
   * Send what is buffered. `keepalive` is the pagehide path: every chunk is
   * launched immediately so the browser may finish the request after unload.
   */
  async flush(options: { keepalive?: boolean } = {}): Promise<void> {
    if (options.keepalive) {
      const pending = this.buffer.splice(0);
      this.bufferBytes = 0;
      if (pending.length === 0) return;
      const token = this.getToken();
      if (!token) return;
      const client = this.descriptor();
      for (let index = 0; index < pending.length; index += MAX_BATCH) {
        const events = pending.slice(index, index + MAX_BATCH).map((entry) => entry.event);
        try {
          void this.fetchImpl(serverUrl('/api/diagnostics/client-log'), {
            method: 'POST',
            headers: this.headers(token, client),
            body: JSON.stringify({ client, events }),
            keepalive: true,
          }).catch(() => undefined);
        } catch {
          /* unload path: best effort only */
        }
      }
      return;
    }
    if (this.flushing) {
      this.pendingFlush = true;
      return;
    }
    if (this.buffer.length === 0) return;
    const token = this.getToken();
    if (!token) {
      this.clearBuffer();
      return;
    }
    const batch = this.buffer.splice(0, MAX_BATCH);
    this.bufferBytes -= batch.reduce((sum, entry) => sum + entry.bytes, 0);
    this.flushing = true;
    try {
      const client = this.descriptor();
      const response = await this.fetchImpl(serverUrl('/api/diagnostics/client-log'), {
        method: 'POST',
        headers: this.headers(token, client),
        body: JSON.stringify({ client, events: batch.map((entry) => entry.event) }),
      });
      if (response.status === 401) this.clearBuffer();
    } catch {
      /* old server (404) or network failure: drop silently, never retry */
    } finally {
      this.flushing = false;
      if (this.buffer.length > 0 && (this.pendingFlush || this.buffer.length >= CLIENT_LOG_FLUSH_THRESHOLD)) {
        this.pendingFlush = false;
        void this.flush();
      }
    }
  }

  private headers(token: string, client: WsClientDescriptor): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'X-Hermit-Client': client.clientId ?? clientId,
    };
  }

  recordConsole(msg: 'console_warn' | 'console_error', args: unknown[]): void {
    try {
      const data: Record<string, ClientLogDataValue> = {};
      if (args.length > 0) {
        const first = args[0];
        data.label = consoleLabel(first);
        if (first instanceof Error) Object.assign(data, errorFields(first));
      }
      const fingerprint = `${msg}|${String(data.label ?? '')}|${String(data.name ?? '')}|${String(data.message ?? '')}`;
      const now = this.now();
      const entry = this.consoleDedup.get(fingerprint);
      if (entry && now - entry.windowStart < CLIENT_LOG_CONSOLE_DEDUP_MS) {
        entry.suppressed += 1;
        return;
      }
      if (entry && entry.suppressed > 0) data.suppressed = entry.suppressed;
      if (this.consoleDedup.size >= MAX_DEDUP_ENTRIES && !this.consoleDedup.has(fingerprint)) {
        const oldest = this.consoleDedup.keys().next().value;
        if (oldest !== undefined) this.consoleDedup.delete(oldest);
      }
      this.consoleDedup.set(fingerprint, { windowStart: now, suppressed: 0 });
      this.log(CLIENT_LOG_EVENT_LEVELS[msg], msg, data);
    } catch {
      /* diagnostics must never break console */
    }
  }

  recordWindowError(event: {
    message?: unknown;
    filename?: unknown;
    lineno?: unknown;
    colno?: unknown;
    error?: unknown;
  }): void {
    try {
      const data: Record<string, ClientLogDataValue> = {};
      const error = event.error;
      if (error instanceof Error) Object.assign(data, errorFields(error));
      if (typeof event.message === 'string' && event.message) {
        data.label = clipString(event.message, MAX_CLIENT_LOG_LABEL);
      } else if (error instanceof Error) {
        data.label = error.name ? clipString(error.name, MAX_CLIENT_LOG_LABEL) : '[object]';
      } else if (error !== undefined) {
        data.label = consoleLabel(error);
      } else {
        data.label = '[object]';
      }
      if (typeof event.filename === 'string' && event.filename) {
        data.source = clipString(event.filename, MAX_CLIENT_LOG_LABEL);
      }
      if (typeof event.lineno === 'number' && Number.isFinite(event.lineno)) data.line = event.lineno;
      if (typeof event.colno === 'number' && Number.isFinite(event.colno)) data.col = event.colno;
      this.log('error', 'uncaught_error', data);
    } catch {
      /* diagnostics must never break the error path */
    }
  }

  recordUnhandledRejection(reason: unknown): void {
    try {
      const data: Record<string, ClientLogDataValue> = {};
      if (reason instanceof Error) {
        Object.assign(data, errorFields(reason));
        data.label = reason.name ? clipString(reason.name, MAX_CLIENT_LOG_LABEL) : '[object]';
      } else if (typeof reason === 'string') {
        data.label = clipString(reason, MAX_CLIENT_LOG_LABEL);
      } else if (reason === null) {
        data.label = 'null';
      } else if (reason === undefined) {
        data.label = 'undefined';
      } else {
        data.label = '[object]';
      }
      this.log('error', 'unhandled_rejection', data);
    } catch {
      /* diagnostics must never break the rejection path */
    }
  }

  /** Install global listeners; safe to call more than once. */
  install(options: { window?: ClientLogWindow; console?: ClientLogConsole } = {}): void {
    if (this.installed) return;
    const targetWindow =
      options.window ?? (typeof window !== 'undefined' ? (window as unknown as ClientLogWindow) : null);
    const targetConsole = options.console ?? (console as unknown as ClientLogConsole);
    if (targetConsole && typeof targetConsole.warn === 'function') {
      const self = this;
      const originalWarn = targetConsole.warn.bind(targetConsole);
      this.originalWarn = targetConsole.warn;
      targetConsole.warn = function (this: unknown, ...args: unknown[]): void {
        try {
          originalWarn(...args);
        } finally {
          self.recordConsole('console_warn', args);
        }
      };
      const originalError = targetConsole.error.bind(targetConsole);
      this.originalError = targetConsole.error;
      targetConsole.error = function (this: unknown, ...args: unknown[]): void {
        try {
          originalError(...args);
        } finally {
          self.recordConsole('console_error', args);
        }
      };
      this.installedConsole = targetConsole;
    }
    if (targetWindow) {
      const add = (type: string, handler: (event: unknown) => void) => {
        targetWindow.addEventListener(type, handler);
        this.listeners.push({ target: targetWindow, type, handler });
      };
      add('error', (event) => {
        this.recordWindowError((event ?? {}) as Parameters<ClientLogger['recordWindowError']>[0]);
      });
      add('unhandledrejection', (event) => {
        const reason = (event as { reason?: unknown } | null)?.reason;
        this.recordUnhandledRejection(reason);
      });
      add('pagehide', () => {
        this.summarizeWsWindows();
        void this.flush({ keepalive: true });
      });
    }
    this.installed = true;
  }

  uninstall(): void {
    if (!this.installed) return;
    if (this.installedConsole) {
      if (this.originalWarn) this.installedConsole.warn = this.originalWarn;
      if (this.originalError) this.installedConsole.error = this.originalError;
    }
    for (const listener of this.listeners) {
      listener.target.removeEventListener(listener.type, listener.handler);
    }
    this.listeners.length = 0;
    this.installed = false;
    this.installedConsole = null;
    this.originalWarn = null;
    this.originalError = null;
  }

  dispose(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.uninstall();
  }
}

let singleton: ClientLogger | null = null;
let singletonInstalled = false;

function sharedLogger(): ClientLogger {
  if (!singleton) singleton = new ClientLogger();
  return singleton;
}

/** Install the window listeners and console wrappers once per page. */
export function installClientLog(): void {
  if (singletonInstalled) return;
  singletonInstalled = true;
  sharedLogger().install();
}

/** Explicit event API for socket lifecycle and business diagnostics. */
export function logClientEvent(
  level: ServerLogLevel,
  msg: ClientLogMsg,
  data?: Record<string, ClientLogDataValue>,
): void {
  sharedLogger().log(level, msg, data);
}

/** Remember the socket id announced in `hello` for correlation. */
export function setClientConnectionId(channel: 'chat' | 'terminal', connectionId: string | null): void {
  sharedLogger().setConnectionId(channel, connectionId);
}

/** Remember the session currently shown (id only) for correlation. */
export function setClientSessionId(sessionId: string | null): void {
  sharedLogger().setSessionId(sessionId);
}
