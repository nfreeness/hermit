/**
 * Read side of the structured logs, for the diagnostics endpoint.
 *
 * Three files share one line format: `server.jsonl` (server process),
 * `client.jsonl` (renderer events forwarded by the server) and `desktop.log`
 * (the desktop shell). Each source's active file and its rotated generations
 * are read newest first. Each file is read from its tail only, so a 10 MiB
 * file does not have to be loaded to answer "the last 200 lines". A torn
 * final line (the writer is appending right now) is simply skipped, and
 * non-JSON lines in `desktop.log` (a pre-JSONL file) are ignored the same way.
 */

import { closeSync, openSync, readSync, statSync } from 'node:fs';
import {
  SERVER_LOG_LEVELS,
  SERVER_LOG_SOURCES,
  type ServerLogEntry,
  type ServerLogLevel,
  type ServerLogSource,
  type ServerLogValue,
} from '@hermit/protocol';
import { DEFAULT_KEEP, isLogLevel } from './logger.js';
import { CLIENT_LOG_FILE, DESKTOP_LOG_FILE, SERVER_LOG_FILE } from '../config.js';
import { asObject } from '../json-guards.js';

export const DEFAULT_LOG_LIMIT = 200;
export const MAX_LOG_LIMIT = 1000;
/** Enough for a few thousand lines; older lines stay on disk for grep. */
const TAIL_BYTES = 2 * 1024 * 1024;

const RANK: Record<ServerLogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/** Default 200, capped at 1000; a missing or non-numeric value gets the default. */
export function normalizeLogLimit(raw: unknown): number {
  const value = typeof raw === 'string' ? Number(raw) : typeof raw === 'number' ? raw : Number.NaN;
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_LOG_LIMIT;
  return Math.min(MAX_LOG_LIMIT, Math.floor(value));
}

export interface ReadLogsOptions {
  /** Explicit file override (tests and export); otherwise resolved from `source`. */
  file?: string;
  /** Which log source to read; default `server`. */
  source?: ServerLogSource;
  limit?: number;
  /** Only lines whose `bindings.runId` is exactly this. */
  runId?: string;
  /** Any identity binding (session, connection, client, device, run) equals this. */
  id?: string;
  /** Exact match on `bindings.sessionId`. */
  sessionId?: string;
  /** Exact match on `bindings.connectionId`. */
  connectionId?: string;
  /** Exact match on `bindings.clientId`. */
  clientId?: string;
  /** Exact match on `bindings.deviceId`. */
  deviceId?: string;
  /** Exact match on `msg`. */
  msg?: string;
  /** Closed lower bound on `ts` (ISO 8601). */
  since?: string;
  /** Closed upper bound on `ts` (ISO 8601). */
  until?: string;
  /** Minimum severity: `warn` returns warn and error lines. */
  level?: string;
  /** Rotated generations next to the active file. */
  keep?: number;
}

/** Identity keys `?id=` matches against; the first one hit wins. */
const ID_BINDING_KEYS = ['sessionId', 'connectionId', 'clientId', 'deviceId', 'runId'] as const;

export function isServerLogSource(value: unknown): value is ServerLogSource {
  return typeof value === 'string' && (SERVER_LOG_SOURCES as readonly string[]).includes(value);
}

/** The active log file for one source. */
export function logFileForSource(source: ServerLogSource): string {
  if (source === 'client') return CLIENT_LOG_FILE;
  if (source === 'desktop') return DESKTOP_LOG_FILE;
  return SERVER_LOG_FILE;
}

function readTail(file: string): string[] {
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch {
    return [];
  }
  try {
    const size = statSync(file).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const buffer = Buffer.alloc(size - start);
    if (buffer.length === 0) return [];
    readSync(fd, buffer, 0, buffer.length, start);
    const text = buffer.toString('utf8');
    const lines = text.split('\n');
    // A read that started mid-file begins mid-line; that fragment is not a row.
    if (start > 0) lines.shift();
    return lines;
  } catch {
    return [];
  } finally {
    closeSync(fd);
  }
}

/**
 * Parse one JSON-lines log entry. Returns null for anything that is not a
 * complete `ts`/`level`/`msg` object, so callers can skip non-JSON lines.
 */
export function parseLogLine(line: string): ServerLogEntry | null {
  if (!line.trim()) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  const record = asObject(raw);
  if (!record) return null;
  if (typeof record.ts !== 'string' || typeof record.msg !== 'string' || !isLogLevel(record.level)) return null;
  const bindings = asObject(record.bindings);
  const data = asObject(record.data);
  return {
    ts: record.ts,
    level: record.level,
    msg: record.msg,
    bindings: (bindings ?? {}) as Record<string, ServerLogValue>,
    ...(data ? { data: data as Record<string, ServerLogValue> } : {}),
  };
}

function parseTime(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : ms;
}

/**
 * The newest `limit` lines that match, newest first. Files are visited from
 * the active one back through `.1`, `.2`, …; within a file the tail is walked
 * backwards. Every filter is ANDed together.
 */
export function readLogs(options: ReadLogsOptions): ServerLogEntry[] {
  const limit = normalizeLogLimit(options.limit ?? DEFAULT_LOG_LIMIT);
  const keep = options.keep ?? DEFAULT_KEEP;
  const source = options.source ?? 'server';
  const file = options.file ?? logFileForSource(source);
  const minRank = isLogLevel(options.level) ? RANK[options.level] : 0;
  const sinceMs = parseTime(options.since);
  const untilMs = parseTime(options.until);
  const files = [file];
  for (let generation = 1; generation <= keep; generation += 1) files.push(`${file}.${generation}`);

  const entries: ServerLogEntry[] = [];
  for (const current of files) {
    const lines = readTail(current);
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const entry = parseLogLine(lines[index]);
      if (!entry) continue;
      if (RANK[entry.level] < minRank) continue;
      if (options.runId !== undefined && entry.bindings.runId !== options.runId) continue;
      if (options.id !== undefined && !ID_BINDING_KEYS.some((key) => entry.bindings[key] === options.id)) continue;
      if (options.sessionId !== undefined && entry.bindings.sessionId !== options.sessionId) continue;
      if (options.connectionId !== undefined && entry.bindings.connectionId !== options.connectionId) continue;
      if (options.clientId !== undefined && entry.bindings.clientId !== options.clientId) continue;
      if (options.deviceId !== undefined && entry.bindings.deviceId !== options.deviceId) continue;
      if (options.msg !== undefined && entry.msg !== options.msg) continue;
      const tsMs = parseTime(entry.ts);
      if (sinceMs !== undefined && (tsMs === undefined || tsMs < sinceMs)) continue;
      if (untilMs !== undefined && (tsMs === undefined || tsMs > untilMs)) continue;
      entries.push({ ...entry, source });
      if (entries.length >= limit) return entries;
    }
  }
  return entries;
}

/** Exposed for the route's validation, so the same names are accepted. */
export function isServerLogLevel(value: unknown): value is ServerLogLevel {
  return typeof value === 'string' && (SERVER_LOG_LEVELS as readonly string[]).includes(value);
}
