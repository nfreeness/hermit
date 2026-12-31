/**
 * Read side of the structured logs, for the diagnostics endpoint.
 *
 * Three sources share one line format: `server` (the server process),
 * `client` (renderer events forwarded by the server) and `desktop` (the
 * desktop shell). `server` is an aggregate over the per-role files
 * (`logs/api-*.jsonl`, `logs/supervisor-*.jsonl`, `logs/runner-*.jsonl`) plus
 * the legacy `logs/server.jsonl` and `logs/supervisor.jsonl` (read-only), with
 * each source's rotated generations. Entries are merged newest first by
 * `(ts, role, pid, seq)` with an opaque cursor for paging and a hard read
 * budget; a single explicit file or the client/desktop sources keep the
 * original single-file tail scan.
 *
 * Each file is read from its tail only, so a 10 MiB file does not have to be
 * loaded to answer "the last 200 lines". A torn final line (the writer is
 * appending right now) is simply skipped, and non-JSON lines in
 * `desktop.log` (a pre-JSONL file) are ignored the same way.
 */

import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { open as openAsync, readdir as readdirAsync, stat as statAsync } from 'node:fs/promises';
import path from 'node:path';
import {
  SERVER_LOG_LEVELS,
  SERVER_LOG_SOURCES,
  type ServerLogEntry,
  type ServerLogLevel,
  type ServerLogSource,
  type ServerLogValue,
} from '@hermit/protocol';
import { DEFAULT_KEEP, isLogLevel } from './logger.js';
import { CLIENT_LOG_FILE, DESKTOP_LOG_FILE, LOGS_DIR, SERVER_LOG_FILE } from '../config.js';
import { asObject } from '../json-guards.js';

export const DEFAULT_LOG_LIMIT = 200;
export const MAX_LOG_LIMIT = 1000;
/** Enough for a few thousand lines; older lines stay on disk for grep. */
const TAIL_BYTES = 2 * 1024 * 1024;
/** Aggregate `source=server` read budget. */
const MAX_AGGREGATE_FILES = 64;
const MAX_AGGREGATE_BYTES = 64 * 1024 * 1024;

const RANK: Record<ServerLogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/** Default 200, capped at 1000; a missing or non-numeric value gets the default. */
export function normalizeLogLimit(raw: unknown): number {
  const value = typeof raw === 'string' ? Number(raw) : typeof raw === 'number' ? raw : Number.NaN;
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_LOG_LIMIT;
  return Math.min(MAX_LOG_LIMIT, Math.floor(value));
}

/** Stable paging key `(ts, role, pid, seq)`, newest-first. */
export interface LogCursor {
  ts: string;
  role: string;
  pid: number;
  seq: number;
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
  /** Exact match on the effective role (`api`/`supervisor`/`runner`). */
  role?: string;
  /** Exact match on `bindings.generation` (stringified). */
  generation?: string;
  /** Only entries strictly older than this cursor (no duplicates across pages). */
  cursor?: LogCursor;
  /** Rotated generations next to the active file. */
  keep?: number;
}

interface ReadLogsResult {
  entries: ServerLogEntry[];
  truncated: boolean;
  nextCursor?: string;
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

interface TailResult {
  lines: string[];
  size: number;
}

function readTailDetailed(file: string): TailResult {
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch {
    return { lines: [], size: 0 };
  }
  try {
    const size = statSync(file).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const buffer = Buffer.alloc(size - start);
    if (buffer.length === 0) return { lines: [], size };
    readSync(fd, buffer, 0, buffer.length, start);
    const text = buffer.toString('utf8');
    const lines = text.split('\n');
    // A read that started mid-file begins mid-line; that fragment is not a row.
    if (start > 0) lines.shift();
    return { lines, size };
  } catch {
    return { lines: [], size: 0 };
  } finally {
    closeSync(fd);
  }
}

function readTail(file: string): string[] {
  return readTailDetailed(file).lines;
}

async function readTailDetailedAsync(file: string): Promise<TailResult> {
  let handle;
  try {
    handle = await openAsync(file, 'r');
  } catch {
    return { lines: [], size: 0 };
  }
  try {
    const size = (await handle.stat()).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const length = size - start;
    if (length <= 0) return { lines: [], size };
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, start);
    const text = buffer.toString('utf8');
    const lines = text.split('\n');
    // A read that started mid-file begins mid-line; that fragment is not a row.
    if (start > 0) lines.shift();
    return { lines, size };
  } catch {
    return { lines: [], size: 0 };
  } finally {
    await handle.close().catch(() => undefined);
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

interface EntryMeta {
  entry: ServerLogEntry;
  tsMs: number;
  role: string;
  pid: number;
  seq: number;
}

function entryMeta(entry: ServerLogEntry, roleHint?: string): EntryMeta {
  const bindings = entry.bindings;
  const role = typeof bindings.role === 'string' ? bindings.role : (roleHint ?? '');
  const pid = typeof bindings.pid === 'number' && Number.isFinite(bindings.pid) ? bindings.pid : 0;
  const seq = typeof bindings.seq === 'number' && Number.isFinite(bindings.seq) ? bindings.seq : 0;
  return { entry, tsMs: parseTime(entry.ts) ?? 0, role, pid, seq };
}

function compareTuple(
  a: { tsMs: number; role: string; pid: number; seq: number },
  b: { tsMs: number; role: string; pid: number; seq: number },
): number {
  if (a.tsMs !== b.tsMs) return a.tsMs - b.tsMs;
  if (a.role !== b.role) return a.role < b.role ? -1 : 1;
  if (a.pid !== b.pid) return a.pid - b.pid;
  return a.seq - b.seq;
}

/** Newest first: larger `(ts, role, pid, seq)` comes first. */
function compareDesc(a: EntryMeta, b: EntryMeta): number {
  return compareTuple(b, a);
}

function metaCursor(meta: EntryMeta): LogCursor {
  return { ts: meta.entry.ts, role: meta.role, pid: meta.pid, seq: meta.seq };
}

function encodeLogCursor(cursor: LogCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

export function parseLogCursor(raw: string): LogCursor | null {
  if (!raw || raw.length > 1024) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as unknown;
    const record = asObject(parsed);
    if (!record) return null;
    if (typeof record.ts !== 'string' || parseTime(record.ts) === undefined) return null;
    if (typeof record.role !== 'string' || record.role.length > 64) return null;
    if (typeof record.pid !== 'number' || !Number.isInteger(record.pid) || record.pid < 0) return null;
    if (typeof record.seq !== 'number' || !Number.isInteger(record.seq) || record.seq < 0) return null;
    return { ts: record.ts, role: record.role, pid: record.pid, seq: record.seq };
  } catch {
    return null;
  }
}

function passesFilters(
  meta: EntryMeta,
  options: ReadLogsOptions,
  minRank: number,
  sinceMs: number | undefined,
  untilMs: number | undefined,
  cursor: (LogCursor & { tsMs: number }) | null,
): boolean {
  const entry = meta.entry;
  if (RANK[entry.level] < minRank) return false;
  if (options.runId !== undefined && entry.bindings.runId !== options.runId) return false;
  if (options.id !== undefined && !ID_BINDING_KEYS.some((key) => entry.bindings[key] === options.id)) return false;
  if (options.sessionId !== undefined && entry.bindings.sessionId !== options.sessionId) return false;
  if (options.connectionId !== undefined && entry.bindings.connectionId !== options.connectionId) return false;
  if (options.clientId !== undefined && entry.bindings.clientId !== options.clientId) return false;
  if (options.deviceId !== undefined && entry.bindings.deviceId !== options.deviceId) return false;
  if (options.msg !== undefined && entry.msg !== options.msg) return false;
  if (options.role !== undefined && meta.role !== options.role) return false;
  if (options.generation !== undefined && String(entry.bindings.generation ?? '') !== options.generation) return false;
  if (sinceMs !== undefined && (parseTime(entry.ts) === undefined || (parseTime(entry.ts) as number) < sinceMs)) {
    return false;
  }
  if (untilMs !== undefined && (parseTime(entry.ts) === undefined || (parseTime(entry.ts) as number) > untilMs)) {
    return false;
  }
  if (cursor) {
    // Only entries strictly older than the cursor belong to the next page.
    if (compareTuple({ ...metaCursor(meta), tsMs: meta.tsMs }, cursor) >= 0) return false;
  }
  return true;
}

interface DiscoveredFile {
  file: string;
  roleHint: string;
}

async function discoverServerLogFiles(keep: number): Promise<{ files: DiscoveredFile[]; truncated: boolean }> {
  const candidates: Array<DiscoveredFile & { mtimeMs: number }> = [];
  const pushGroup = async (base: string, roleHint: string): Promise<void> => {
    const files = [base];
    for (let generation = 1; generation <= keep; generation += 1) files.push(`${base}.${generation}`);
    for (const file of files) {
      try {
        const stat = await statAsync(file);
        if (!stat.isFile()) continue;
        candidates.push({ file, roleHint, mtimeMs: stat.mtimeMs });
      } catch {
        /* absent generation */
      }
    }
  };
  // Legacy files stay readable with their historical role attribution.
  await pushGroup(SERVER_LOG_FILE, 'api');
  await pushGroup(path.join(LOGS_DIR, 'supervisor.jsonl'), 'supervisor');
  let names: string[] = [];
  try {
    names = await readdirAsync(LOGS_DIR);
  } catch {
    names = [];
  }
  names.sort();
  for (const name of names) {
    let roleHint: string;
    if (/^api-.*\.jsonl$/.test(name)) roleHint = 'api';
    else if (/^supervisor-.*\.jsonl$/.test(name)) roleHint = 'supervisor';
    else if (/^runner-.*\.jsonl$/.test(name)) roleHint = 'runner';
    else continue;
    await pushGroup(path.join(LOGS_DIR, name), roleHint);
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.file < b.file ? 1 : a.file > b.file ? -1 : 0));
  const truncated = candidates.length > MAX_AGGREGATE_FILES;
  return { files: candidates.slice(0, MAX_AGGREGATE_FILES), truncated };
}

function readSingleFile(
  file: string,
  source: ServerLogSource,
  options: ReadLogsOptions,
  limit: number,
  minRank: number,
  sinceMs: number | undefined,
  untilMs: number | undefined,
  cursor: (LogCursor & { tsMs: number }) | null,
): ReadLogsResult {
  const keep = options.keep ?? DEFAULT_KEEP;
  const files = [file];
  for (let generation = 1; generation <= keep; generation += 1) files.push(`${file}.${generation}`);
  const entries: ServerLogEntry[] = [];
  let last: EntryMeta | null = null;
  for (const current of files) {
    const lines = readTail(current);
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const entry = parseLogLine(lines[index]);
      if (!entry) continue;
      const meta = entryMeta(entry);
      if (!passesFilters(meta, options, minRank, sinceMs, untilMs, cursor)) continue;
      entries.push({ ...entry, source });
      last = meta;
      if (entries.length >= limit) {
        return {
          entries,
          truncated: false,
          ...(last ? { nextCursor: encodeLogCursor(metaCursor(last)) } : {}),
        };
      }
    }
  }
  return { entries, truncated: false };
}

async function readServerAggregate(
  options: ReadLogsOptions,
  limit: number,
  minRank: number,
  sinceMs: number | undefined,
  untilMs: number | undefined,
  cursor: (LogCursor & { tsMs: number }) | null,
): Promise<ReadLogsResult> {
  const keep = options.keep ?? DEFAULT_KEEP;
  const discovered = await discoverServerLogFiles(keep);
  let truncated = discovered.truncated;
  let budget = MAX_AGGREGATE_BYTES;
  const lists: EntryMeta[][] = [];
  for (const { file, roleHint } of discovered.files) {
    let size: number;
    try {
      size = (await statAsync(file)).size;
    } catch {
      continue;
    }
    const tailBytes = Math.min(size, TAIL_BYTES);
    if (tailBytes > budget) {
      truncated = true;
      break;
    }
    budget -= tailBytes;
    const tail = await readTailDetailedAsync(file);
    if (tail.size > TAIL_BYTES) truncated = true;
    const list: EntryMeta[] = [];
    for (let index = tail.lines.length - 1; index >= 0; index -= 1) {
      const entry = parseLogLine(tail.lines[index]);
      if (!entry) continue;
      const meta = entryMeta(entry, roleHint);
      if (!passesFilters(meta, options, minRank, sinceMs, untilMs, cursor)) continue;
      list.push(meta);
    }
    list.sort(compareDesc);
    if (list.length > 0) lists.push(list);
  }
  const pointers = lists.map(() => 0);
  const selected: EntryMeta[] = [];
  while (selected.length < limit) {
    let best = -1;
    for (let index = 0; index < lists.length; index += 1) {
      const pointer = pointers[index] ?? 0;
      const candidate = lists[index]?.[pointer];
      if (!candidate) continue;
      if (best < 0) {
        best = index;
        continue;
      }
      const bestPointer = pointers[best] ?? 0;
      const bestCandidate = lists[best]?.[bestPointer];
      if (bestCandidate && compareDesc(candidate, bestCandidate) < 0) best = index;
    }
    if (best < 0) break;
    const list = lists[best];
    const pointer = pointers[best] ?? 0;
    const chosen = list?.[pointer];
    if (!chosen) break;
    selected.push(chosen);
    pointers[best] = pointer + 1;
  }
  const entries = selected.map((meta) => ({ ...meta.entry, source: 'server' as const }));
  const last = selected[selected.length - 1];
  return {
    entries,
    truncated,
    ...(entries.length >= limit && last ? { nextCursor: encodeLogCursor(metaCursor(last)) } : {}),
  };
}

/**
 * Full read result: entries, truncation flag and opaque next-page cursor.
 * `source=server` without an explicit file aggregates the per-role log files
 * asynchronously so the diagnostics request path never does synchronous IO.
 */
export async function readLogsWithMeta(options: ReadLogsOptions): Promise<ReadLogsResult> {
  const limit = normalizeLogLimit(options.limit ?? DEFAULT_LOG_LIMIT);
  const source = options.source ?? 'server';
  const minRank = isLogLevel(options.level) ? RANK[options.level] : 0;
  const sinceMs = parseTime(options.since);
  const untilMs = parseTime(options.until);
  const cursor =
    options.cursor && parseTime(options.cursor.ts) !== undefined
      ? { ...options.cursor, tsMs: parseTime(options.cursor.ts) as number }
      : null;
  if (options.file !== undefined) {
    return readSingleFile(options.file, source, options, limit, minRank, sinceMs, untilMs, cursor);
  }
  if (source !== 'server') {
    return readSingleFile(logFileForSource(source), source, options, limit, minRank, sinceMs, untilMs, cursor);
  }
  return readServerAggregate(options, limit, minRank, sinceMs, untilMs, cursor);
}

/**
 * Synchronous single-file read (legacy `server.jsonl`, client and desktop
 * sources, or an explicit file). The aggregated `source=server` read lives in
 * `readLogsWithMeta`.
 */
export function readLogs(options: ReadLogsOptions): ServerLogEntry[] {
  const limit = normalizeLogLimit(options.limit ?? DEFAULT_LOG_LIMIT);
  const source = options.source ?? 'server';
  const minRank = isLogLevel(options.level) ? RANK[options.level] : 0;
  const sinceMs = parseTime(options.since);
  const untilMs = parseTime(options.until);
  const cursor =
    options.cursor && parseTime(options.cursor.ts) !== undefined
      ? { ...options.cursor, tsMs: parseTime(options.cursor.ts) as number }
      : null;
  const file = options.file ?? logFileForSource(source);
  return readSingleFile(file, source, options, limit, minRank, sinceMs, untilMs, cursor).entries;
}

/** Exposed for the route's validation, so the same names are accepted. */
export function isServerLogLevel(value: unknown): value is ServerLogLevel {
  return typeof value === 'string' && (SERVER_LOG_LEVELS as readonly string[]).includes(value);
}
