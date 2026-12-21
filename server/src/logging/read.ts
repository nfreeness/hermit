/**
 * Read side of the structured log, for the diagnostics endpoint.
 *
 * The active file and its rotated generations are read newest first. Each file
 * is read from its tail only, so a 10 MiB file does not have to be loaded to
 * answer "the last 200 lines". A torn final line (the writer is appending
 * right now) is simply skipped.
 */

import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { SERVER_LOG_LEVELS, type ServerLogEntry, type ServerLogLevel, type ServerLogValue } from '@hermit/protocol';
import { DEFAULT_KEEP, isLogLevel } from './logger.js';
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
  file: string;
  limit?: number;
  /** Only lines whose `bindings.runId` is exactly this. */
  runId?: string;
  /** Any identity binding (session, connection, client, device, run) equals this. */
  id?: string;
  /** Minimum severity: `warn` returns warn and error lines. */
  level?: string;
  /** Rotated generations next to the active file. */
  keep?: number;
}

/** Identity keys `?id=` matches against; the first one hit wins. */
const ID_BINDING_KEYS = ['sessionId', 'connectionId', 'clientId', 'deviceId', 'runId'] as const;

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

function parseEntry(line: string): ServerLogEntry | null {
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

/**
 * The newest `limit` lines that match, newest first. Files are visited from
 * the active one back through `.1`, `.2`, …; within a file the tail is walked
 * backwards.
 */
export function readLogs(options: ReadLogsOptions): ServerLogEntry[] {
  const limit = normalizeLogLimit(options.limit ?? DEFAULT_LOG_LIMIT);
  const keep = options.keep ?? DEFAULT_KEEP;
  const minRank = isLogLevel(options.level) ? RANK[options.level] : 0;
  const runId = options.runId;
  const id = options.id;
  const files = [options.file];
  for (let generation = 1; generation <= keep; generation += 1) files.push(`${options.file}.${generation}`);

  const entries: ServerLogEntry[] = [];
  for (const file of files) {
    const lines = readTail(file);
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const entry = parseEntry(lines[index]);
      if (!entry) continue;
      if (RANK[entry.level] < minRank) continue;
      if (runId !== undefined && entry.bindings.runId !== runId) continue;
      if (id !== undefined && !ID_BINDING_KEYS.some((key) => entry.bindings[key] === id)) continue;
      entries.push(entry);
      if (entries.length >= limit) return entries;
    }
  }
  return entries;
}

/** Exposed for the route's validation, so the same names are accepted. */
export function isServerLogLevel(value: unknown): value is ServerLogLevel {
  return typeof value === 'string' && (SERVER_LOG_LEVELS as readonly string[]).includes(value);
}
