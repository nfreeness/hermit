/**
 * Streaming, redacted diagnostics export.
 *
 * The endpoint answers an owner-initiated download with a gzip NDJSON stream:
 * a manifest line followed by log entries merged by timestamp across sources
 * and rotation generations. Memory stays bounded: each source is read twice
 * (a counting pass, then a k-way merge), and each lane holds only its current
 * line plus a small read buffer. Raw input is capped per source and in total,
 * keeping the newest bytes (the most recent lines) when a cap is reached.
 *
 * A source's files are read in append order (oldest generation to active), and
 * its lines are timestamp-ordered by construction; the merge only picks the
 * smallest current head, so it never sorts the whole export in memory.
 */

import { closeSync, createReadStream, openSync, readSync, statSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import {
  SERVER_LOG_SOURCES,
  type LogLevelBase,
  type LogLevelOverride,
  type ServerLogEntry,
  type ServerLogSource,
} from '@hermit/protocol';
import { DEFAULT_KEEP } from './logger.js';
import { parseLogLine } from './read.js';
import { redactRecord, redactText } from './redact.js';

const MAX_BYTES_PER_SOURCE = 20 * 1024 * 1024;
const MAX_TOTAL_BYTES = 60 * 1024 * 1024;
const CHUNK_BYTES = 64 * 1024;
/** One JSON line is far smaller than this; anything larger is a corrupt line. */
const MAX_LINE_CHARS = 1024 * 1024;

export interface DiagnosticsExportInstance {
  port: number;
  pid: number;
  owner: string;
  buildId: string;
  bootId: string;
  appVersion?: string;
  stateDir: string;
}

export interface DiagnosticsExportSourceSummary {
  entries: number;
  truncated: boolean;
  available: boolean;
}

export interface DiagnosticsExportManifest {
  kind: 'manifest';
  formatVersion: 1;
  generatedAt: string;
  instance: DiagnosticsExportInstance;
  logLevel: { base: LogLevelBase; override: LogLevelOverride | null };
  sources: Record<ServerLogSource, DiagnosticsExportSourceSummary>;
  notes: ['credentials redacted'];
}

export interface DiagnosticsExportOptions {
  /** Sources the caller asked for; source files are resolved from `files`. */
  sources: readonly ServerLogSource[];
  since?: string;
  until?: string;
  /** Active log file per source; tests inject a temporary directory. */
  files: Record<ServerLogSource, string>;
  /**
   * Directory holding supervised per-role logs (`api-*.jsonl`,
   * `supervisor-*.jsonl`, `runner-*.jsonl`); when set they are folded into the
   * `server` source under the same byte budget and rotation policy as its
   * legacy file.
   */
  serverRoleLogDir?: string;
  /** Rotated generations next to the active file (`.1` is the newest). */
  keep?: number;
  /** Caps for tests; production keeps the documented 20 MiB / 60 MiB limits. */
  maxBytesPerSource?: number;
  maxTotalBytes?: number;
  generatedAt: string;
  signal?: AbortSignal;
  instance: DiagnosticsExportInstance;
  logLevel: { base: LogLevelBase; override: LogLevelOverride | null };
  /** Receives the manifest line first, then one line per entry, in order. */
  write: (line: string) => Promise<void>;
}

class ExportAbortedError extends Error {
  constructor() {
    super('diagnostics export aborted');
    this.name = 'ExportAbortedError';
  }
}

interface Segment {
  file: string;
  start: number;
  end: number;
}

interface SourcePlan {
  source: ServerLogSource;
  selected: boolean;
  available: boolean;
  truncated: boolean;
  /** One segment list per base file, each in append order (oldest → newest). */
  streams: Segment[][];
  entries: number;
}

function parseTime(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : ms;
}

function withinRange(ts: string, sinceMs: number | undefined, untilMs: number | undefined): boolean {
  if (sinceMs === undefined && untilMs === undefined) return true;
  const tsMs = Date.parse(ts);
  if (Number.isNaN(tsMs)) return false;
  if (sinceMs !== undefined && tsMs < sinceMs) return false;
  if (untilMs !== undefined && tsMs > untilMs) return false;
  return true;
}

/**
 * Split one source's raw bytes into the segments that fit the budget, newest
 * first so a cap always drops the oldest data. Each base file becomes one
 * stream in append order (`.keep` → … → `.1` → active), regardless of the
 * order its files were picked for the budget.
 */
function planSource(
  source: ServerLogSource,
  activeFiles: readonly string[],
  selected: boolean,
  keep: number,
  budget: number,
): { plan: SourcePlan; used: number } {
  const plan: SourcePlan = {
    source,
    selected,
    available: false,
    truncated: false,
    streams: [],
    entries: 0,
  };
  if (!selected) return { plan, used: 0 };

  interface Candidate {
    baseIndex: number;
    generation: number;
    file: string;
    size: number;
    mtimeMs: number;
  }
  const candidates: Candidate[] = [];
  for (let baseIndex = 0; baseIndex < activeFiles.length; baseIndex += 1) {
    const activeFile = activeFiles[baseIndex]!;
    const files = [activeFile];
    for (let generation = 1; generation <= keep; generation += 1) files.push(`${activeFile}.${generation}`);
    for (let generation = 0; generation < files.length; generation += 1) {
      const file = files[generation]!;
      try {
        const stat = statSync(file);
        if (!stat.isFile()) continue;
        plan.available = true;
        if (stat.size <= 0) continue;
        candidates.push({ baseIndex, generation, file, size: stat.size, mtimeMs: stat.mtimeMs });
      } catch {
        /* absent generation */
      }
    }
  }
  // Most recently written file across all bases first, so a stale unrotated
  // file from an earlier boot never outranks the current boot's rotated
  // segments. Generation and base index only break mtime ties, which keeps
  // single-base rotation active-first.
  candidates.sort(
    (left, right) =>
      right.mtimeMs - left.mtimeMs || left.generation - right.generation || left.baseIndex - right.baseIndex,
  );

  const takenByBase: Array<Array<{ generation: number; segment: Segment }>> = activeFiles.map(() => []);
  let remaining = budget;
  for (const candidate of candidates) {
    if (remaining <= 0) {
      plan.truncated = true;
      continue;
    }
    const take = Math.min(candidate.size, remaining);
    takenByBase[candidate.baseIndex]!.push({
      generation: candidate.generation,
      segment: {
        file: candidate.file,
        start: candidate.size - take,
        end: candidate.size,
      },
    });
    remaining -= take;
    if (take < candidate.size) plan.truncated = true;
  }
  for (const taken of takenByBase) {
    if (taken.length === 0) continue;
    taken.sort((left, right) => right.generation - left.generation);
    plan.streams.push(taken.map((item) => item.segment));
  }
  return { plan, used: budget - remaining };
}

async function discoverRoleLogBases(dir: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  return names
    .filter((name) => /^(api|supervisor|runner)-.*\.jsonl$/.test(name))
    .sort()
    .map((name) => path.join(dir, name));
}

/** A read clipped mid-file begins mid-line; only skip when that is true. */
function startsOnLineBoundary(file: string, start: number): boolean {
  if (start <= 0) return true;
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch {
    return true;
  }
  try {
    const byte = Buffer.alloc(1);
    const read = readSync(fd, byte, 0, 1, start - 1);
    return read === 1 && byte[0] === 0x0a;
  } catch {
    return true;
  } finally {
    closeSync(fd);
  }
}

async function* readSegmentLines(segment: Segment, signal?: AbortSignal): AsyncGenerator<string> {
  if (segment.end <= segment.start) return;
  let skipFirst = !startsOnLineBoundary(segment.file, segment.start);
  let discarding = false;
  const stream = createReadStream(segment.file, {
    start: segment.start,
    end: segment.end - 1,
    highWaterMark: CHUNK_BYTES,
    encoding: 'utf8',
  });
  const onAbort = (): void => {
    stream.destroy(new ExportAbortedError());
  };
  if (signal) {
    if (signal.aborted) {
      stream.destroy();
      throw new ExportAbortedError();
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }
  let buffer = '';
  try {
    for await (const chunk of stream as AsyncIterable<string>) {
      if (signal?.aborted) throw new ExportAbortedError();
      buffer += chunk;
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (discarding) discarding = false;
        else if (skipFirst) skipFirst = false;
        else yield line;
        newline = buffer.indexOf('\n');
      }
      if (buffer.length > MAX_LINE_CHARS) {
        // A line longer than the cap cannot be a line the logger wrote; drop
        // it and the rest of the fragment before the next newline.
        discarding = true;
        skipFirst = false;
        buffer = '';
      }
    }
    if (!signal?.aborted && buffer.length > 0 && !discarding && !skipFirst) yield buffer;
  } catch (error) {
    if (signal?.aborted) throw new ExportAbortedError();
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    stream.destroy();
  }
}

async function countSource(
  plan: SourcePlan,
  sinceMs: number | undefined,
  untilMs: number | undefined,
  signal?: AbortSignal,
): Promise<number> {
  let entries = 0;
  for (const stream of plan.streams) {
    for (const segment of stream) {
      for await (const line of readSegmentLines(segment, signal)) {
        const entry = parseLogLine(line);
        if (!entry) continue;
        if (!withinRange(entry.ts, sinceMs, untilMs)) continue;
        entries += 1;
      }
    }
  }
  return entries;
}

interface LaneEntry {
  source: ServerLogSource;
  sourceIndex: number;
  entry: ServerLogEntry;
  tsMs: number;
  sequence: number;
}

class SourceLane {
  private segmentIndex = 0;
  private iterator: AsyncGenerator<string> | null = null;
  private sequence = 0;
  current: LaneEntry | null = null;

  constructor(
    private readonly source: ServerLogSource,
    private readonly sourceIndex: number,
    private readonly segments: Segment[],
    private readonly options: { sinceMs?: number; untilMs?: number; signal?: AbortSignal },
  ) {}

  async advance(): Promise<void> {
    this.current = null;
    for (;;) {
      if (!this.iterator) {
        const segment = this.segments[this.segmentIndex];
        this.segmentIndex += 1;
        if (!segment) return;
        this.iterator = readSegmentLines(segment, this.options.signal);
      }
      const next = await this.iterator.next();
      if (next.done) {
        this.iterator = null;
        continue;
      }
      const entry = parseLogLine(next.value);
      if (!entry) continue;
      if (!withinRange(entry.ts, this.options.sinceMs, this.options.untilMs)) continue;
      const parsed = Date.parse(entry.ts);
      const tsMs = Number.isNaN(parsed) ? Number.MAX_SAFE_INTEGER : parsed;
      this.current = {
        source: this.source,
        sourceIndex: this.sourceIndex,
        entry,
        tsMs,
        sequence: this.sequence,
      };
      this.sequence += 1;
      return;
    }
  }

  async close(): Promise<void> {
    const iterator = this.iterator;
    this.iterator = null;
    if (!iterator) return;
    try {
      await iterator.return(undefined);
    } catch {
      /* already closed or aborted */
    }
  }
}

function compareLaneEntries(left: LaneEntry, right: LaneEntry): number {
  if (left.tsMs !== right.tsMs) return left.tsMs - right.tsMs;
  if (left.sourceIndex !== right.sourceIndex) return left.sourceIndex - right.sourceIndex;
  return left.sequence - right.sequence;
}

function formatExportEntry(source: ServerLogSource, entry: ServerLogEntry): Record<string, unknown> {
  const out: Record<string, unknown> = {
    source,
    ts: entry.ts,
    level: entry.level,
    msg: redactText(entry.msg),
    bindings: redactRecord(entry.bindings),
  };
  if (entry.data) {
    const data = redactRecord(entry.data);
    if (Object.keys(data).length > 0) out.data = data;
  }
  return out;
}

/**
 * Write the manifest and every matching entry as NDJSON lines through `write`.
 * Resolves with the manifest that was written; rejects if the source cannot be
 * read or `write` fails/aborts.
 */
export async function runDiagnosticsExport(options: DiagnosticsExportOptions): Promise<DiagnosticsExportManifest> {
  const sinceMs = parseTime(options.since);
  const untilMs = parseTime(options.until);
  const keep = options.keep ?? DEFAULT_KEEP;
  const maxPerSource = options.maxBytesPerSource ?? MAX_BYTES_PER_SOURCE;
  const maxTotal = options.maxTotalBytes ?? MAX_TOTAL_BYTES;
  const selected = new Set(options.sources);
  const plans = {} as Record<ServerLogSource, SourcePlan>;
  let remainingTotal = maxTotal;
  const roleBases = options.serverRoleLogDir ? await discoverRoleLogBases(options.serverRoleLogDir) : [];
  for (const source of SERVER_LOG_SOURCES) {
    const allowance = Math.min(maxPerSource, remainingTotal);
    const activeFiles = source === 'server' ? [options.files[source], ...roleBases] : [options.files[source]];
    const { plan, used } = planSource(source, activeFiles, selected.has(source), keep, allowance);
    plans[source] = plan;
    remainingTotal -= used;
  }

  for (const source of SERVER_LOG_SOURCES) {
    const plan = plans[source];
    if (!plan.selected || !plan.available) continue;
    plan.entries = await countSource(plan, sinceMs, untilMs, options.signal);
  }

  const manifest: DiagnosticsExportManifest = {
    kind: 'manifest',
    formatVersion: 1,
    generatedAt: options.generatedAt,
    instance: options.instance,
    logLevel: options.logLevel,
    sources: {
      server: summaryOf(plans.server),
      client: summaryOf(plans.client),
      desktop: summaryOf(plans.desktop),
    },
    notes: ['credentials redacted'],
  };

  if (options.signal?.aborted) throw new ExportAbortedError();
  await options.write(`${JSON.stringify(manifest)}\n`);

  const lanes: SourceLane[] = [];
  try {
    for (const source of SERVER_LOG_SOURCES) {
      const plan = plans[source];
      if (!plan.selected || !plan.available || plan.entries === 0) continue;
      for (const stream of plan.streams) {
        const lane = new SourceLane(source, SERVER_LOG_SOURCES.indexOf(source), stream, {
          sinceMs,
          untilMs,
          signal: options.signal,
        });
        await lane.advance();
        if (lane.current) lanes.push(lane);
        else await lane.close();
      }
    }

    for (;;) {
      if (options.signal?.aborted) throw new ExportAbortedError();
      let best: SourceLane | null = null;
      for (const lane of lanes) {
        if (!lane.current) continue;
        if (best === null || compareLaneEntries(lane.current, best.current!) < 0) best = lane;
      }
      if (best === null) break;
      const current = best.current!;
      await options.write(`${JSON.stringify(formatExportEntry(current.source, current.entry))}\n`);
      await best.advance();
      if (!best.current) await best.close();
    }
  } finally {
    await Promise.all(lanes.map((lane) => lane.close()));
  }

  return manifest;
}

function summaryOf(plan: SourcePlan): DiagnosticsExportSourceSummary {
  return {
    entries: plan.entries,
    truncated: plan.truncated,
    available: plan.selected && plan.available,
  };
}
