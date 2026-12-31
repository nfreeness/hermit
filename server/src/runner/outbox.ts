import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type { Logger } from '../logging/logger.js';
import { outboxFilePath, outboxMetaFilePath } from './paths.js';
import { assertCanWritePersistentState } from '../supervisor/writer-gate.js';

/**
 * Runner -> API writeback outbox.
 *
 * One JSONL line per event, appended durably; `seq` is allocated only when a
 * line is actually appended, so events merged or dropped before the append
 * never consume a sequence number. Critical events are never dropped; when
 * they exceed the generation's bound the runner pauses new run dispatch and
 * logs `runner_outbox_backpressure`. Compaction only removes the acked prefix
 * and writes `outbox.meta.json` *before* replacing `outbox.jsonl`.
 */
export const OUTBOX_VERSION = 1 as const;
export const OUTBOX_MAX_BYTES = 8 * 1024 * 1024;
export const OUTBOX_MAX_EVENTS = 10_000;
export const MAX_BEST_EFFORT_PENDING = 512;

/** Stable, path-free reason token for structured logs (errno or known code). */
export function errorReason(error: unknown, fallback = 'error'): string {
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(code)) return code;
  }
  if (error instanceof Error && /^[a-z0-9_.-]{1,64}$/i.test(error.message)) return error.message;
  return fallback;
}

/** Types that may be merged/dropped before append and are never critical. */
export const MERGEABLE_EVENT_TYPES: ReadonlySet<string> = new Set([
  'session.transcriptChanged',
  'session.activity',
  'session.stateChanged',
]);

export interface OutboxEnvelope {
  v: 1;
  eventId: string;
  generation: number;
  seq: number;
  type: string;
  runId?: string;
  sessionId?: string;
  critical: boolean;
  payload: unknown;
  createdAt: string;
}

export interface OutboxMeta {
  v: 1;
  generation: number;
  lastSeq: number;
  compactedThroughSeq: number;
  updatedAt: string;
}

export interface OutboxInput {
  type: string;
  payload: unknown;
  critical?: boolean;
  runId?: string;
  sessionId?: string;
}

export interface OutboxStorage {
  read(file: string): string | null;
  appendLine(file: string, line: string): void;
  writeAtomic(file: string, content: string): void;
}

function atomicWriteDefault(file: string, content: string): void {
  assertCanWritePersistentState();
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(temp, content, { mode: 0o600 });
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

export const defaultOutboxStorage: OutboxStorage = {
  read(file: string): string | null {
    try {
      return readFileSync(file, 'utf8');
    } catch {
      return null;
    }
  },
  appendLine(file: string, line: string): void {
    assertCanWritePersistentState();
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    appendFileSync(file, line, { encoding: 'utf8', mode: 0o600 });
  },
  writeAtomic: atomicWriteDefault,
};

interface PendingEvent {
  type: string;
  payload: unknown;
  critical: boolean;
  runId?: string;
  sessionId?: string;
  mergeKey: string;
}

export interface OutboxOptions {
  generation: number;
  dir?: string;
  outboxFile?: string;
  metaFile?: string;
  maxBytes?: number;
  maxEvents?: number;
  storage?: OutboxStorage;
  log?: Logger;
  now?: () => number;
  /** Fired when backpressure clears so queued dispatch can resume. */
  onBackpressureCleared?: () => void;
}

export interface OutboxReadResult {
  meta: OutboxMeta | null;
  events: OutboxEnvelope[];
  gaps: Array<{ fromSeq: number; toSeq: number }>;
  truncatedTail: boolean;
  reachedEof: boolean;
  lastSeqObserved: number;
  validEventCount: number;
  completeLineCount: number;
}

function defaultMeta(generation: number): OutboxMeta {
  return {
    v: OUTBOX_VERSION,
    generation,
    lastSeq: 0,
    compactedThroughSeq: 0,
    updatedAt: new Date(0).toISOString(),
  };
}

function isValidEnvelope(value: unknown): value is OutboxEnvelope {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const event = value as Partial<OutboxEnvelope>;
  return (
    event.v === 1 &&
    typeof event.eventId === 'string' &&
    typeof event.generation === 'number' &&
    typeof event.seq === 'number' &&
    Number.isInteger(event.seq) &&
    event.seq > 0 &&
    typeof event.type === 'string' &&
    typeof event.critical === 'boolean' &&
    'payload' in event &&
    typeof event.createdAt === 'string'
  );
}

function parseMetaText(text: string | null, generation: number): OutboxMeta {
  if (!text) return defaultMeta(generation);
  try {
    const raw = JSON.parse(text) as Partial<OutboxMeta>;
    if (!raw || typeof raw !== 'object' || raw.v !== 1) return defaultMeta(generation);
    const lastSeq = Number.isInteger(raw.lastSeq) && (raw.lastSeq as number) > 0 ? (raw.lastSeq as number) : 0;
    const compacted =
      Number.isInteger(raw.compactedThroughSeq) && (raw.compactedThroughSeq as number) > 0
        ? (raw.compactedThroughSeq as number)
        : 0;
    return {
      v: 1,
      generation,
      lastSeq,
      compactedThroughSeq: compacted,
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date(0).toISOString(),
    };
  } catch {
    return defaultMeta(generation);
  }
}

export function readOutboxMeta(
  file: string,
  generation: number,
  storage: OutboxStorage = defaultOutboxStorage,
): OutboxMeta {
  return parseMetaText(storage.read(file), generation);
}

/** Split complete lines from a possibly incomplete trailing line. */
function completeLines(text: string): { lines: string[]; truncatedTail: boolean } {
  if (!text) return { lines: [], truncatedTail: false };
  const lastNewline = text.lastIndexOf('\n');
  if (lastNewline < 0) return { lines: [], truncatedTail: true };
  const complete = text.slice(0, lastNewline + 1);
  const truncatedTail = lastNewline + 1 < text.length;
  const lines = complete.split('\n').filter((line) => line.length > 0);
  return { lines, truncatedTail };
}

/**
 * Parse an outbox file and compute the unexplained sequence gaps relative to
 * `max(appliedSeq, meta.compactedThroughSeq)`. A trailing partial line is
 * ignored; a corrupt complete line is skipped and shows up as a gap when the
 * next valid event (or a skipped range recorded by the consumer) follows it.
 */
export function readOutbox(options: {
  outboxFile: string;
  metaFile: string;
  generation: number;
  appliedSeq?: number;
  storage?: OutboxStorage;
}): OutboxReadResult {
  const storage = options.storage ?? defaultOutboxStorage;
  const meta = readOutboxMeta(options.metaFile, options.generation, storage);
  const text = storage.read(options.outboxFile) ?? '';
  const { lines, truncatedTail } = completeLines(text);
  const baseline = Math.max(options.appliedSeq ?? 0, meta.compactedThroughSeq);
  const valid: OutboxEnvelope[] = [];
  let lastSeqObserved = 0;
  for (const line of lines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isValidEnvelope(parsed)) continue;
    if (parsed.seq > lastSeqObserved) lastSeqObserved = parsed.seq;
    valid.push(parsed);
  }
  valid.sort((a, b) => a.seq - b.seq);
  const events: OutboxEnvelope[] = [];
  const gaps: Array<{ fromSeq: number; toSeq: number }> = [];
  let expected = baseline + 1;
  for (const event of valid) {
    if (event.seq < expected) continue;
    if (event.seq > expected) gaps.push({ fromSeq: expected, toSeq: event.seq - 1 });
    events.push(event);
    expected = event.seq + 1;
  }
  return {
    meta,
    events,
    gaps,
    truncatedTail,
    reachedEof: true,
    lastSeqObserved: Math.max(lastSeqObserved, meta.lastSeq),
    validEventCount: valid.length,
    completeLineCount: lines.length,
  };
}

export class RunnerOutbox {
  readonly generation: number;
  readonly outboxFile: string;
  readonly metaFile: string;
  private readonly storage: OutboxStorage;
  private readonly log?: Logger;
  private readonly now: () => number;
  private readonly onBackpressureCleared?: () => void;
  private readonly maxBytes: number;
  private readonly maxEvents: number;
  private meta: OutboxMeta;
  private lastSeq = 0;
  private durableEvents = 0;
  private durableCritical = 0;
  private durableBytes = 0;
  private pending: PendingEvent[] = [];
  private backpressured = false;
  /** A partial trailing line still has to be truncated before the next append. */
  private tailRepairPending = false;

  constructor(options: OutboxOptions) {
    this.generation = options.generation;
    this.outboxFile = options.outboxFile ?? outboxFilePath(options.generation);
    this.metaFile = options.metaFile ?? outboxMetaFilePath(options.generation);
    this.storage = options.storage ?? defaultOutboxStorage;
    this.log = options.log;
    this.now = options.now ?? (() => Date.now());
    this.onBackpressureCleared = options.onBackpressureCleared;
    this.maxBytes = options.maxBytes ?? OUTBOX_MAX_BYTES;
    this.maxEvents = options.maxEvents ?? OUTBOX_MAX_EVENTS;
    this.meta = readOutboxMeta(this.metaFile, this.generation, this.storage);
    this.loadDurable();
  }

  private loadDurable(): void {
    const text = this.storage.read(this.outboxFile) ?? '';
    const { lines, truncatedTail } = completeLines(text);
    let completeBytes = Buffer.byteLength(text, 'utf8');
    if (truncatedTail) {
      // A crash mid-append can leave a line without its newline. Never glue
      // the next event onto it: cut the file back to the last complete line.
      const lastNewline = text.lastIndexOf('\n');
      const completeText = lastNewline < 0 ? '' : text.slice(0, lastNewline + 1);
      completeBytes = Buffer.byteLength(completeText, 'utf8');
      this.tailRepairPending = !this.repairPartialTail(text, completeText);
    }
    this.durableBytes = completeBytes;
    let lastSeq = this.meta.lastSeq;
    let count = 0;
    let critical = 0;
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as unknown;
        if (!isValidEnvelope(parsed)) continue;
        count += 1;
        if (parsed.critical) critical += 1;
        if (parsed.seq > lastSeq) lastSeq = parsed.seq;
      } catch {
        /* corrupt lines are not events */
      }
    }
    this.lastSeq = lastSeq;
    this.durableEvents = count;
    this.durableCritical = critical;
  }

  /**
   * Truncate a partial trailing line to the last complete newline. The cut
   * byte count is logged (never the content). Returns false when the rewrite
   * failed; callers must then not append until a later repair succeeds.
   */
  private repairPartialTail(text: string, completeText?: string): boolean {
    const complete = completeText ?? (text.lastIndexOf('\n') < 0 ? '' : text.slice(0, text.lastIndexOf('\n') + 1));
    const droppedBytes = Buffer.byteLength(text.slice(complete.length), 'utf8');
    try {
      this.storage.writeAtomic(this.outboxFile, complete);
      this.logEvent('runner_outbox_tail_truncated', {
        generation: this.generation,
        droppedBytes,
        result: 'truncated',
      });
      return true;
    } catch (error) {
      this.logEvent('runner_outbox_tail_repair_failed', {
        generation: this.generation,
        reason: errorReason(error),
        result: 'failed',
      });
      return false;
    }
  }

  private ensureTailRepaired(): boolean {
    if (!this.tailRepairPending) return true;
    const text = this.storage.read(this.outboxFile);
    if (text === null) {
      // Only a missing file is safe to clear; a failed read of a file that is
      // still there must keep waiting so nothing is appended onto a partial tail.
      if (existsSync(this.outboxFile)) return false;
      this.tailRepairPending = false;
      return true;
    }
    const { truncatedTail } = completeLines(text);
    if (!truncatedTail) {
      this.tailRepairPending = false;
      return true;
    }
    this.tailRepairPending = !this.repairPartialTail(text);
    return !this.tailRepairPending;
  }

  private logEvent(event: string, fields: Record<string, unknown>): void {
    try {
      this.log?.warn(event, fields);
    } catch {
      /* logging must never break the outbox */
    }
  }

  private mergeKeyFor(type: string, sessionId?: string): string {
    if (type === 'session.transcriptChanged') return type;
    return `${type}:${sessionId ?? ''}`;
  }

  private mergePayload(existing: unknown, incoming: unknown): unknown {
    if (
      existing &&
      typeof existing === 'object' &&
      !Array.isArray(existing) &&
      incoming &&
      typeof incoming === 'object' &&
      !Array.isArray(incoming) &&
      Array.isArray((existing as { sessionIds?: unknown }).sessionIds) &&
      Array.isArray((incoming as { sessionIds?: unknown }).sessionIds)
    ) {
      const merged = new Set<string>([
        ...((existing as { sessionIds: string[] }).sessionIds ?? []),
        ...((incoming as { sessionIds: string[] }).sessionIds ?? []),
      ]);
      return { ...(incoming as Record<string, unknown>), sessionIds: [...merged] };
    }
    return incoming;
  }

  private pendingCounts(): { critical: number; bestEffort: number } {
    let critical = 0;
    let bestEffort = 0;
    for (const event of this.pending) {
      if (event.critical) critical += 1;
      else bestEffort += 1;
    }
    return { critical, bestEffort };
  }

  private updateBackpressure(): void {
    const pending = this.pendingCounts();
    const totalEvents = this.durableEvents + this.pending.length;
    const pendingBytes = this.pending.reduce(
      (sum, event) => sum + Buffer.byteLength(JSON.stringify(event.payload) ?? '', 'utf8'),
      0,
    );
    const totalBytes = this.durableBytes + pendingBytes;
    const over = totalEvents > this.maxEvents || totalBytes > this.maxBytes;
    if (over && !this.backpressured) {
      this.backpressured = true;
      this.logEvent('runner_outbox_backpressure', {
        generation: this.generation,
        pendingCritical: this.durableCritical + pending.critical,
        pendingBestEffort: this.durableEvents - this.durableCritical + pending.bestEffort,
        result: 'paused',
      });
    } else if (!over && this.backpressured) {
      this.backpressured = false;
      try {
        this.onBackpressureCleared?.();
      } catch {
        /* resuming dispatch must never break flush/compact */
      }
    }
  }

  isBackpressured(): boolean {
    return this.backpressured;
  }

  pendingCount(): number {
    return this.pending.length;
  }

  /** Critical events still buffered in memory (not yet appended to the file). */
  pendingCriticalCount(): number {
    return this.pendingCounts().critical;
  }

  /** Queue an event in memory. Merging/dropping happens before seq allocation. */
  enqueue(input: OutboxInput): { merged: boolean; dropped: boolean } {
    const critical = input.critical ?? !MERGEABLE_EVENT_TYPES.has(input.type);
    if (!critical) {
      const mergeKey = this.mergeKeyFor(input.type, input.sessionId);
      const existing = this.pending.find((event) => !event.critical && event.mergeKey === mergeKey);
      if (existing) {
        existing.payload = this.mergePayload(existing.payload, input.payload);
        return { merged: true, dropped: false };
      }
      const pending = this.pendingCounts();
      if (pending.bestEffort >= MAX_BEST_EFFORT_PENDING) {
        const index = this.pending.findIndex((event) => !event.critical);
        if (index >= 0) {
          const [dropped] = this.pending.splice(index, 1);
          this.logEvent('runner_outbox_best_effort_dropped', {
            generation: this.generation,
            type: dropped?.type ?? input.type,
            reason: 'pending_limit',
          });
        }
      }
      this.pending.push({
        type: input.type,
        payload: input.payload,
        critical: false,
        ...(input.runId ? { runId: input.runId } : {}),
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        mergeKey,
      });
      return { merged: false, dropped: false };
    }
    this.pending.push({
      type: input.type,
      payload: input.payload,
      critical: true,
      ...(input.runId ? { runId: input.runId } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      mergeKey: this.mergeKeyFor(input.type, input.sessionId),
    });
    return { merged: false, dropped: false };
  }

  /** Append every queued event durably; seq is allocated per successful append. */
  flush(): OutboxEnvelope[] {
    const appended: OutboxEnvelope[] = [];
    if (!this.ensureTailRepaired()) {
      // Key events stay pending while the tail cannot be repaired yet, so the
      // bound must still be evaluated to pause dispatch once they exceed it.
      this.updateBackpressure();
      return appended;
    }
    while (this.pending.length > 0) {
      const pending = this.pending[0]!;
      const seq = this.lastSeq + 1;
      const event: OutboxEnvelope = {
        v: OUTBOX_VERSION,
        eventId: `${this.generation}-${seq}`,
        generation: this.generation,
        seq,
        type: pending.type,
        ...(pending.runId ? { runId: pending.runId } : {}),
        ...(pending.sessionId ? { sessionId: pending.sessionId } : {}),
        critical: pending.critical,
        payload: pending.payload,
        createdAt: new Date(this.now()).toISOString(),
      };
      const line = `${JSON.stringify(event)}\n`;
      try {
        this.storage.appendLine(this.outboxFile, line);
      } catch (error) {
        // The failed append may have written a partial line; repair before
        // the next retry so a later event is never glued onto it.
        this.tailRepairPending = true;
        this.logEvent('runner_outbox_append_failed', {
          generation: this.generation,
          type: pending.type,
          reason: errorReason(error),
        });
        break;
      }
      this.pending.shift();
      this.lastSeq = seq;
      this.durableEvents += 1;
      if (pending.critical) this.durableCritical += 1;
      this.durableBytes += Buffer.byteLength(line, 'utf8');
      appended.push(event);
    }
    if (appended.length > 0) {
      this.meta = {
        v: OUTBOX_VERSION,
        generation: this.generation,
        lastSeq: this.lastSeq,
        compactedThroughSeq: this.meta.compactedThroughSeq,
        updatedAt: new Date(this.now()).toISOString(),
      };
      try {
        this.storage.writeAtomic(this.metaFile, `${JSON.stringify(this.meta, null, 2)}\n`);
      } catch (error) {
        this.logEvent('runner_outbox_meta_write_failed', {
          generation: this.generation,
          reason: errorReason(error),
        });
      }
    }
    this.updateBackpressure();
    return appended;
  }

  /** Enqueue then flush immediately (the normal single-event publish path). */
  publish(input: OutboxInput): OutboxEnvelope | null {
    this.enqueue(input);
    const appended = this.flush();
    return appended.at(-1) ?? null;
  }

  /**
   * Remove the acked prefix. Fixed write order: atomic meta first, then atomic
   * replacement of the outbox file. A crash between the two leaves the old
   * file; readers start from `max(appliedSeq, meta.compactedThroughSeq)`.
   */
  compact(appliedSeq: number): boolean {
    const baseline = Math.max(appliedSeq, this.meta.compactedThroughSeq, 0);
    if (baseline <= this.meta.compactedThroughSeq) return false;
    const text = this.storage.read(this.outboxFile) ?? '';
    const { lines, truncatedTail } = completeLines(text);
    const kept: string[] = [];
    let maxSeq = this.meta.lastSeq;
    for (const line of lines) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        kept.push(line);
        continue;
      }
      if (!isValidEnvelope(parsed)) {
        kept.push(line);
        continue;
      }
      if (parsed.seq > maxSeq) maxSeq = parsed.seq;
      if (parsed.seq > baseline) kept.push(line);
    }
    const nextMeta: OutboxMeta = {
      v: OUTBOX_VERSION,
      generation: this.generation,
      lastSeq: Math.max(this.lastSeq, maxSeq),
      compactedThroughSeq: baseline,
      updatedAt: new Date(this.now()).toISOString(),
    };
    // Order matters: meta is committed before the outbox rewrite.
    this.storage.writeAtomic(this.metaFile, `${JSON.stringify(nextMeta, null, 2)}\n`);
    this.meta = nextMeta;
    const nextText = kept.length > 0 ? `${kept.join('\n')}\n` : '';
    this.storage.writeAtomic(this.outboxFile, nextText);
    this.lastSeq = Math.max(this.lastSeq, maxSeq);
    this.durableEvents = 0;
    this.durableCritical = 0;
    for (const line of kept) {
      try {
        const parsed = JSON.parse(line) as unknown;
        if (!isValidEnvelope(parsed)) continue;
        this.durableEvents += 1;
        if (parsed.critical) this.durableCritical += 1;
      } catch {
        /* keep corrupt lines out of counts */
      }
    }
    this.durableBytes = Buffer.byteLength(nextText, 'utf8');
    this.tailRepairPending = false;
    void truncatedTail;
    this.updateBackpressure();
    return true;
  }

  read(appliedSeq?: number): OutboxReadResult {
    return readOutbox({
      outboxFile: this.outboxFile,
      metaFile: this.metaFile,
      generation: this.generation,
      ...(appliedSeq !== undefined ? { appliedSeq } : {}),
      storage: this.storage,
    });
  }

  /** Whether the outbox files exist on disk (diagnostics/tests). */
  exists(): boolean {
    return existsSync(this.outboxFile);
  }
}
