import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import type {
  Item,
  RunResyncChunkMsg,
  RunResyncCommitMsg,
  RunResyncErrorCode,
  RunResyncErrorMsg,
  RunResyncStartMsg,
  RunSnapshot,
  ServerMsg,
} from '@hermit/protocol';
import { RUN_RESYNC_CHUNK_BYTES, RUN_RESYNC_TIMEOUT_MS } from '@hermit/protocol';
import { STATE_DIR } from '../config.js';
import { canWritePersistentState } from '../supervisor/writer-gate.js';
import type { PendingQuestionState } from './run-transition.js';

/**
 * Frozen run memory/spool ceilings. All three limits include bytes queued in
 * the async spool write queue, not just bytes already on disk.
 */
export const RUN_SPOOL_MEMORY_LIMIT_BYTES = 8 * 1024 * 1024;
export const RUN_SPOOL_RUN_LIMIT_BYTES = 32 * 1024 * 1024;
export const RUN_SPOOL_GLOBAL_LIMIT_BYTES = 128 * 1024 * 1024;
export const RUN_SPOOL_SOFT_WATERMARK_BYTES = 16 * 1024 * 1024;
export const RUN_SPOOL_WRITE_CHUNK_BYTES = 256 * 1024;
export const RUN_SPOOL_DIR_NAME = 'run-spool';

export interface RunSpoolLimits {
  memoryLimitBytes: number;
  runLimitBytes: number;
  globalLimitBytes: number;
  softWatermarkBytes: number;
  writeChunkBytes: number;
}

export const DEFAULT_RUN_SPOOL_LIMITS: RunSpoolLimits = {
  memoryLimitBytes: RUN_SPOOL_MEMORY_LIMIT_BYTES,
  runLimitBytes: RUN_SPOOL_RUN_LIMIT_BYTES,
  globalLimitBytes: RUN_SPOOL_GLOBAL_LIMIT_BYTES,
  softWatermarkBytes: RUN_SPOOL_SOFT_WATERMARK_BYTES,
  writeChunkBytes: RUN_SPOOL_WRITE_CHUNK_BYTES,
};

export type RunSpoolFailure = 'spool_limit' | 'spool_global_limit' | 'spool_write_failed';

export interface RunSpoolOptions {
  /** Base state directory; the spool lives in `<stateDir>/run-spool`. */
  stateDir?: string;
  limits?: Partial<RunSpoolLimits>;
  workerModule?: URL;
  /** Resync timeout; tests shorten it. */
  resyncTimeoutMs?: number;
  /**
   * Fault injection for tests: fail writes with ENOSPC once a run's spool
   * crosses this byte count.
   */
  failWritesAfterBytes?: number;
  onFailure?: (runId: string, reason: RunSpoolFailure) => void;
  onLog?: (event: string, fields: Record<string, unknown>) => void;
}

export interface RunResyncSink {
  onStart(message: RunResyncStartMsg): void;
  onChunk(message: RunResyncChunkMsg): void;
  onCommit(message: RunResyncCommitMsg): void;
  onError(message: RunResyncErrorMsg): void;
}

export interface RunResyncRequest {
  resyncId: string;
  runId: string;
  runState: RunSnapshot;
  boundarySeq: number;
  /** Inline item snapshot for runs that still fit in main memory. */
  items?: Item[];
  chunkBytes?: number;
  /** Wait for `ackResync` instead of acking as soon as the sink callback returns. */
  flowControl?: boolean;
}

export interface RunSpoolStats {
  runs: number;
  spoolBytes: number;
  pendingBytes: number;
  globalBytes: number;
  limitPerRunBytes: number;
  globalLimitBytes: number;
  softWatermarkBytes: number;
  memoryLimitBytes: number;
  compactions: number;
  hardTerminations: number;
  writeFailures: number;
  resyncActive: number;
  resyncStarted: number;
  resyncCompleted: number;
  resyncFailed: number;
}

/* ----------------------------- worker messages ---------------------------- */

export type SpoolToWorker =
  | {
      type: 'open';
      runId: string;
      file: string;
      items: Item[];
      questions: Array<[string, PendingQuestionState]>;
      seq: number;
      softWatermarkBytes: number;
      runLimitBytes: number;
      writeChunkBytes: number;
      failWritesAfterBytes?: number;
    }
  | {
      type: 'reopen';
      runId: string;
      file: string;
      softWatermarkBytes: number;
      runLimitBytes: number;
      writeChunkBytes: number;
      failWritesAfterBytes?: number;
    }
  | { type: 'append'; runId: string; seq: number; message: ServerMsg }
  | { type: 'close'; runId: string }
  | {
      type: 'resync';
      resyncId: string;
      runId: string;
      mode: 'spool' | 'inline';
      runState: RunSnapshot;
      boundarySeq: number;
      chunkBytes: number;
      items?: Item[];
    }
  | { type: 'resync-ack'; resyncId: string; index: number }
  | { type: 'resync-cancel'; resyncId: string };

export type WorkerToSpool =
  | { type: 'ready' }
  | { type: 'open-ack'; runId: string; seq: number; fileBytes: number }
  | { type: 'append-ack'; runId: string; seq: number; bytes: number; fileBytes: number }
  | { type: 'compacted'; runId: string; fileBytes: number; removedBytes: number }
  | { type: 'closed'; runId: string }
  | {
      type: 'spool-error';
      runId: string;
      code: RunSpoolFailure;
      detail?: string;
    }
  | {
      type: 'resync-start';
      resyncId: string;
      runId: string;
      sessionId: string | null;
      seq: number;
      totalBytes: number;
      totalChunks: number;
      sha256: string;
      chunkBytes: number;
    }
  | { type: 'resync-chunk'; resyncId: string; runId: string; index: number; data: string }
  | {
      type: 'resync-commit';
      resyncId: string;
      runId: string;
      seq: number;
      totalBytes: number;
      totalChunks: number;
      sha256: string;
    }
  | { type: 'resync-error'; resyncId: string; runId: string; code: RunResyncErrorCode; message?: string };

/* -------------------------------- helpers --------------------------------- */

function spoolDirFor(stateDir: string): string {
  return path.join(stateDir, RUN_SPOOL_DIR_NAME);
}

function fileFor(spoolDir: string, runId: string): string {
  const name = createHash('sha256').update(runId).digest('hex').slice(0, 40);
  return path.join(spoolDir, `${name}.spool`);
}

/**
 * Remove leftover spools from a previous process. `keep` lists entries that
 * still belong to a live run (or an in-flight delete) and must be preserved.
 */
export function cleanupOrphanRunSpools(stateDir: string = STATE_DIR, keep?: ReadonlySet<string>): number {
  const dir = spoolDirFor(stateDir);
  let removed = 0;
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (keep?.has(entry)) continue;
    try {
      fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
      removed += 1;
    } catch {
      /* best effort */
    }
  }
  return removed;
}

const MAX_MESSAGE_ESTIMATE_BYTES = 64 * 1024 * 1024;
const JSON_SPECIAL_CHARS = /["\\\u0000-\u001f\ud800-\udfff]/;

/** Exact UTF-8 byte length of `JSON.stringify(text)` without building the string. */
function stringJsonBytes(text: string): number {
  if (!JSON_SPECIAL_CHARS.test(text)) return Buffer.byteLength(text, 'utf8') + 2;
  let bytes = 2;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (
      code === 0x22 ||
      code === 0x5c ||
      code === 0x08 ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0c ||
      code === 0x0d
    ) {
      bytes += 2;
    } else if (code < 0x20) {
      bytes += 6;
    } else if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes += 6;
    } else {
      bytes += 3;
    }
    if (bytes >= MAX_MESSAGE_ESTIMATE_BYTES) return MAX_MESSAGE_ESTIMATE_BYTES;
  }
  return bytes;
}

/**
 * Cheap UTF-8/JSON byte estimate for arbitrary JSON-like values. Avoids
 * `JSON.stringify` on the append hot path (large tool inputs) while counting
 * multi-byte UTF-8 characters and JSON escapes accurately. Iterative so legal
 * deeply nested values are not mistaken for oversized payloads; cyclic or
 * unserializable values keep the old small bounded fallback.
 */
function jsonByteLength(root: unknown): number {
  type Frame =
    | { kind: 'value'; value: unknown }
    | { kind: 'exit'; object: object }
    | { kind: 'raw'; bytes: number }
    | { kind: 'array'; object: unknown[]; index: number }
    | { kind: 'object'; object: Record<string, unknown>; keys: string[]; index: number; first: boolean };
  let total = 0;
  const add = (bytes: number): boolean => {
    total += bytes;
    return total < MAX_MESSAGE_ESTIMATE_BYTES;
  };
  const ancestors = new Set<object>();
  const stack: Frame[] = [{ kind: 'value', value: root }];
  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.kind === 'exit') {
      ancestors.delete(frame.object);
      continue;
    }
    if (frame.kind === 'raw') {
      if (!add(frame.bytes)) return MAX_MESSAGE_ESTIMATE_BYTES;
      continue;
    }
    if (frame.kind === 'array') {
      if (frame.index >= frame.object.length) continue;
      const index = frame.index;
      frame.index += 1;
      if (index > 0 && !add(1)) return MAX_MESSAGE_ESTIMATE_BYTES;
      stack.push(frame);
      const item = frame.object[index];
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') {
        if (!add(4)) return MAX_MESSAGE_ESTIMATE_BYTES;
      } else {
        stack.push({ kind: 'value', value: item });
      }
      continue;
    }
    if (frame.kind === 'object') {
      while (frame.index < frame.keys.length) {
        const key = frame.keys[frame.index++]!;
        const item = frame.object[key];
        if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue;
        if (!frame.first && !add(1)) return MAX_MESSAGE_ESTIMATE_BYTES;
        frame.first = false;
        if (!add(stringJsonBytes(key) + 1)) return MAX_MESSAGE_ESTIMATE_BYTES;
        stack.push(frame);
        stack.push({ kind: 'value', value: item });
        break;
      }
      continue;
    }
    const value = frame.value;
    if (value === null) {
      if (!add(4)) return MAX_MESSAGE_ESTIMATE_BYTES;
      continue;
    }
    switch (typeof value) {
      case 'string':
        if (!add(stringJsonBytes(value))) return MAX_MESSAGE_ESTIMATE_BYTES;
        continue;
      case 'number':
        if (!add(Number.isFinite(value) ? String(value).length : 4)) return MAX_MESSAGE_ESTIMATE_BYTES;
        continue;
      case 'boolean':
        if (!add(value ? 4 : 5)) return MAX_MESSAGE_ESTIMATE_BYTES;
        continue;
      case 'undefined':
      case 'function':
      case 'symbol':
        continue;
      case 'bigint':
        if (!add(1024)) return MAX_MESSAGE_ESTIMATE_BYTES;
        continue;
      default:
        break;
    }
    const object = value as object;
    if (object instanceof Date) {
      const time = object.getTime();
      if (!add(Number.isFinite(time) ? stringJsonBytes(object.toISOString()) : 4)) {
        return MAX_MESSAGE_ESTIMATE_BYTES;
      }
      continue;
    }
    if (ancestors.has(object)) {
      if (!add(1024)) return MAX_MESSAGE_ESTIMATE_BYTES;
      continue;
    }
    ancestors.add(object);
    stack.push({ kind: 'exit', object });
    if (!add(2)) return MAX_MESSAGE_ESTIMATE_BYTES;
    if (Array.isArray(object)) {
      stack.push({ kind: 'array', object, index: 0 });
    } else {
      stack.push({
        kind: 'object',
        object: object as Record<string, unknown>,
        keys: Object.keys(object),
        index: 0,
        first: true,
      });
    }
  }
  return total;
}

/** Test hook: exact JSON byte estimate for a JSON-like value. */
export function __jsonByteLengthForTests(value: unknown): number {
  return jsonByteLength(value);
}

function boundedEstimate(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 256;
  return Math.min(Math.ceil(bytes), MAX_MESSAGE_ESTIMATE_BYTES);
}

/** Upper-bound estimate of a record's serialized bytes, used for queue accounting. */
function estimateMessageBytes(message: ServerMsg): number {
  switch (message.type) {
    case 'block_delta':
      return boundedEstimate(192 + stringJsonBytes(message.text));
    case 'user_item':
      return boundedEstimate(192 + stringJsonBytes(message.item.text));
    case 'notice':
      return boundedEstimate(192 + stringJsonBytes(message.item.text));
    case 'block_started':
      return boundedEstimate(
        256 +
          (message.block.kind === 'text' || message.block.kind === 'thinking'
            ? stringJsonBytes(message.block.text)
            : 512),
      );
    case 'assistant_started':
      return 192;
    case 'tool_input':
      return boundedEstimate(256 + jsonByteLength(message.input));
    case 'tool_result':
      return boundedEstimate(
        256 +
          stringJsonBytes(message.result) +
          (message.images && message.images.length > 0 ? jsonByteLength(message.images) : 0),
      );
    default:
      return 256;
  }
}

interface PendingOpen {
  kind: 'open';
  estimate: number;
  items: Item[];
  questions: Array<[string, PendingQuestionState]>;
  seq: number;
}

interface PendingAppend {
  kind: 'append';
  estimate: number;
  seq: number;
  message: ServerMsg;
}

type PendingWrite = PendingOpen | PendingAppend;

interface SpooledRun {
  runId: string;
  file: string;
  spoolBytes: number;
  pendingBytes: number;
  /** Writes posted but not yet acknowledged, in post order (bounded by the limits). */
  pending: PendingWrite[];
  /** The worker has the initial snapshot on disk. */
  opened: boolean;
}

/** A worker that survived this long is considered healthy again. */
const WORKER_HEALTHY_MS = 30_000;
const MAX_WORKER_RESTARTS = 5;
const WORKER_COOLDOWN_MS = 5_000;
const WORKER_BASE_RETRY_MS = 25;
const WORKER_MAX_RETRY_MS = 1_000;

interface ActiveResync {
  resyncId: string;
  runId: string;
  sink: RunResyncSink;
  timer: NodeJS.Timeout;
  flowControl: boolean;
}

/**
 * Owns the private per-run spool files and the single spool worker.
 *
 * Main-thread state is bounded: byte counters, paths, active resync handles
 * and a bounded queue of unacknowledged writes (initial snapshot / pending
 * appends, released on ack) live here; item bodies live in the worker
 * (writes/compaction) or on disk, and resync payloads are reconstructed and
 * chunked in the worker.
 */
export class RunSpoolManager {
  private readonly limits: RunSpoolLimits;
  private readonly spoolDir: string;
  private readonly workerModule: URL;
  private readonly resyncTimeoutMs: number;
  private readonly failWritesAfterBytes?: number;
  private readonly onFailure?: (runId: string, reason: RunSpoolFailure) => void;
  private readonly onLog?: (event: string, fields: Record<string, unknown>) => void;
  private worker: Worker | null = null;
  private workerStartedAt = 0;
  private workerRestartFailures = 0;
  private workerRestartTimer: NodeJS.Timeout | null = null;
  private workerRetryAt = 0;
  private readonly runs = new Map<string, SpooledRun>();
  private readonly resyncs = new Map<string, ActiveResync>();
  /** In-flight main-thread deletions keyed by spool file; a reused path waits for its cleanup. */
  private readonly pendingDeletes = new Map<string, Promise<void>>();
  private globalSpoolBytes = 0;
  private globalPendingBytes = 0;
  private statsCounters = {
    compactions: 0,
    hardTerminations: 0,
    writeFailures: 0,
    resyncStarted: 0,
    resyncCompleted: 0,
    resyncFailed: 0,
  };
  private closed = false;

  constructor(options: RunSpoolOptions = {}) {
    this.limits = { ...DEFAULT_RUN_SPOOL_LIMITS, ...options.limits };
    this.spoolDir = spoolDirFor(options.stateDir ?? STATE_DIR);
    this.workerModule = options.workerModule ?? new URL('./run-spool-worker.mjs', import.meta.url);
    this.resyncTimeoutMs = options.resyncTimeoutMs ?? RUN_RESYNC_TIMEOUT_MS;
    this.failWritesAfterBytes = options.failWritesAfterBytes;
    this.onFailure = options.onFailure;
    this.onLog = options.onLog;
    // Legacy processes own their state at construction; supervised read-only
    // processes (trial / not yet granted) must keep any existing spool files
    // until writer activation explicitly runs the cleanup.
    if (canWritePersistentState()) cleanupOrphanRunSpools(options.stateDir ?? STATE_DIR);
  }

  /**
   * Entries owned by live/open-pending runs (including their compaction temp
   * files) or already being deleted by a serialized main-thread delete.
   */
  private protectedSpoolEntries(): Set<string> {
    const entries = new Set<string>();
    for (const run of this.runs.values()) {
      const base = path.basename(run.file);
      entries.add(base);
      entries.add(`${base}.tmp`);
    }
    for (const file of this.pendingDeletes.keys()) {
      const base = path.basename(file);
      entries.add(base);
      entries.add(`${base}.tmp`);
    }
    return entries;
  }

  /**
   * Writer activation cleanup: remove only spool files that belong to no run
   * of this process (or an in-flight serialized delete). Active runs, runs
   * still waiting for open-ack and their compaction temp files are kept; only
   * a process holding write ownership may clean.
   */
  cleanupOrphanSpools(): number {
    if (this.closed) return 0;
    if (!canWritePersistentState()) return 0;
    return cleanupOrphanRunSpools(path.dirname(this.spoolDir), this.protectedSpoolEntries());
  }

  get memoryLimitBytes(): number {
    return this.limits.memoryLimitBytes;
  }

  get limitsConfig(): RunSpoolLimits {
    return { ...this.limits };
  }

  private ensureDir(): void {
    fs.mkdirSync(this.spoolDir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(this.spoolDir, 0o700);
    } catch {
      /* best effort */
    }
  }

  private ensureWorker(): Worker | null {
    if (this.closed) return null;
    if (this.worker) return this.worker;
    if (this.workerRestartTimer || Date.now() < this.workerRetryAt) return null;
    try {
      const worker = new Worker(this.workerModule);
      worker.unref();
      worker.on('message', (message: WorkerToSpool) => {
        if (this.worker === worker) this.onWorkerMessage(message);
      });
      worker.on('error', (error) => {
        if (this.worker === worker) this.onWorkerFailure(worker, error);
      });
      worker.on('exit', (code) => {
        // Any exit while this worker is still the current one (including a 0
        // exit before listeners settled) leaves a dead worker reference behind.
        if (this.worker === worker && !this.closed) {
          this.onWorkerFailure(worker, new Error(`spool worker exited (${code})`));
        }
      });
      this.worker = worker;
      this.workerStartedAt = Date.now();
      this.recoverRuns();
      return worker;
    } catch (error) {
      this.onLog?.('spool_worker_spawn_failed', { error: error instanceof Error ? error.message : String(error) });
      this.scheduleWorkerRestart(error);
      return null;
    }
  }

  /**
   * A fresh worker has no run state. Runs whose snapshot was already on disk
   * are reopened from their spool file and their unacknowledged writes are
   * replayed; runs still waiting for their first open get the retained
   * snapshot posted again. The worker deduplicates replayed appends by seq.
   */
  private recoverRuns(): void {
    // Any file the new worker does not know about belongs to a run that was
    // closed/failed while the previous worker was unavailable.
    void this.cleanupStaleSpoolFiles();
    if (this.runs.size === 0) return;
    this.onLog?.('spool_worker_recovering', { runs: this.runs.size });
    for (const run of this.runs.values()) {
      // A newly opened run reusing a path waits for its pending cleanup; its
      // deferred open replays the pending queue once the delete finishes.
      if (this.pendingDeletes.has(run.file)) continue;
      if (run.opened) {
        this.post({
          type: 'reopen',
          runId: run.runId,
          file: run.file,
          softWatermarkBytes: this.limits.softWatermarkBytes,
          runLimitBytes: this.limits.runLimitBytes,
          writeChunkBytes: this.limits.writeChunkBytes,
          ...(this.failWritesAfterBytes !== undefined ? { failWritesAfterBytes: this.failWritesAfterBytes } : {}),
        });
      } else {
        const open = run.pending.find((entry): entry is PendingOpen => entry.kind === 'open');
        if (open) {
          this.post({
            type: 'open',
            runId: run.runId,
            file: run.file,
            items: open.items,
            questions: open.questions,
            seq: open.seq,
            softWatermarkBytes: this.limits.softWatermarkBytes,
            runLimitBytes: this.limits.runLimitBytes,
            writeChunkBytes: this.limits.writeChunkBytes,
            ...(this.failWritesAfterBytes !== undefined ? { failWritesAfterBytes: this.failWritesAfterBytes } : {}),
          });
        }
      }
      for (const pending of run.pending) {
        if (pending.kind === 'append') {
          this.post({ type: 'append', runId: run.runId, seq: pending.seq, message: pending.message });
        }
      }
    }
  }

  /**
   * Delete a spool file (and any compaction temp file) from the main thread.
   * Used when the worker is unavailable, gave up, or may have missed a close;
   * runs serialized per path so a reused run id never races a stale delete.
   */
  private deleteSpoolFiles(file: string): Promise<void> {
    const existing = this.pendingDeletes.get(file);
    if (existing) return existing;
    let task: Promise<void>;
    task = (async () => {
      for (const target of [file, `${file}.tmp`]) {
        for (let attempt = 1; attempt <= 4; attempt += 1) {
          try {
            await fs.promises.rm(target, { force: true });
            break;
          } catch (error) {
            if (attempt === 4) {
              this.onLog?.('spool_delete_failed', {
                file: target,
                error: error instanceof Error ? error.message : String(error),
              });
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 25 * 2 ** (attempt - 1)));
          }
        }
      }
    })().finally(() => {
      if (this.pendingDeletes.get(file) === task) this.pendingDeletes.delete(file);
    });
    this.pendingDeletes.set(file, task);
    return task;
  }

  /** Remove spool files (and temp files) that no live run owns. */
  private async cleanupStaleSpoolFiles(): Promise<void> {
    let entries: string[];
    try {
      entries = await fs.promises.readdir(this.spoolDir);
    } catch {
      return;
    }
    const active = this.protectedSpoolEntries();
    for (const entry of entries) {
      if (active.has(entry)) continue;
      void this.deleteSpoolFiles(path.join(this.spoolDir, entry));
    }
  }

  private post(message: SpoolToWorker): boolean {
    const worker = this.ensureWorker();
    if (!worker) return false;
    try {
      worker.postMessage(message);
      return true;
    } catch (error) {
      this.onLog?.('spool_post_failed', { error: error instanceof Error ? error.message : String(error) });
      return false;
    }
  }

  /** Whether a missing worker is expected to come back, so writes can wait in the pending queue. */
  private workerRecoverable(): boolean {
    return !this.closed && Date.now() >= this.workerRetryAt;
  }

  private scheduleWorkerRestart(error?: unknown): void {
    if (this.closed) return;
    this.workerRestartFailures += 1;
    if (this.workerRestartFailures > MAX_WORKER_RESTARTS) {
      this.onLog?.('spool_worker_restart_give_up', { attempts: this.workerRestartFailures });
      this.workerRestartFailures = 0;
      this.workerRetryAt = Date.now() + WORKER_COOLDOWN_MS;
      for (const runId of [...this.runs.keys()]) this.failRun(runId, 'spool_write_failed', 'worker_unavailable');
      return;
    }
    const delay = Math.min(WORKER_MAX_RETRY_MS, WORKER_BASE_RETRY_MS * 2 ** (this.workerRestartFailures - 1));
    this.onLog?.('spool_worker_restart_scheduled', {
      attempt: this.workerRestartFailures,
      delay,
      ...(error instanceof Error ? { error: error.message } : error !== undefined ? { error: String(error) } : {}),
    });
    if (this.workerRestartTimer) return;
    this.workerRestartTimer = setTimeout(() => {
      this.workerRestartTimer = null;
      if (!this.closed) this.ensureWorker();
    }, delay);
    this.workerRestartTimer.unref?.();
  }

  private onWorkerFailure(worker: Worker, error: Error): void {
    if (this.closed || this.worker !== worker) return;
    this.onLog?.('spool_worker_failed', { error: error.message });
    this.worker = null;
    try {
      void worker.terminate();
    } catch {
      /* already gone */
    }
    // Resyncs were being serialized in the dead worker; the client retries.
    for (const resync of this.resyncs.values()) {
      clearTimeout(resync.timer);
      this.statsCounters.resyncFailed += 1;
      resync.sink.onError({
        type: 'run_resync_error',
        resyncId: resync.resyncId,
        runId: resync.runId,
        code: 'resync_unavailable',
      });
    }
    this.resyncs.clear();
    if (Date.now() - this.workerStartedAt > WORKER_HEALTHY_MS) this.workerRestartFailures = 0;
    this.scheduleWorkerRestart(error);
  }

  private onWorkerMessage(message: WorkerToSpool): void {
    switch (message.type) {
      case 'ready':
        return;
      case 'open-ack': {
        const run = this.runs.get(message.runId);
        if (!run) return;
        const head = run.pending[0];
        if (head?.kind === 'open') {
          // The snapshot is on disk now: release its estimated bytes so it is
          // not counted twice alongside the file bytes reported below.
          run.pending.shift();
          run.pendingBytes = Math.max(0, run.pendingBytes - head.estimate);
          this.globalPendingBytes = Math.max(0, this.globalPendingBytes - head.estimate);
        }
        // A reopened file already contains appends that were still
        // unacknowledged when the previous worker died: release them together
        // with the file bytes so spool + pending never double-counts.
        this.releasePendingThrough(run, message.seq);
        run.opened = true;
        this.updateRunBytes(run, message.fileBytes);
        return;
      }
      case 'append-ack': {
        const run = this.runs.get(message.runId);
        if (!run) return;
        this.releasePendingThrough(run, message.seq);
        this.updateRunBytes(run, message.fileBytes);
        return;
      }
      case 'compacted': {
        const run = this.runs.get(message.runId);
        if (!run) return;
        this.statsCounters.compactions += 1;
        this.updateRunBytes(run, message.fileBytes);
        this.onLog?.('spool_compacted', { runId: run.runId, removedBytes: message.removedBytes });
        return;
      }
      case 'closed': {
        return;
      }
      case 'spool-error': {
        this.failRun(message.runId, message.code, message.detail);
        return;
      }
      case 'resync-start': {
        const resync = this.resyncs.get(message.resyncId);
        if (!resync) return;
        resync.sink.onStart({
          type: 'run_resync_start',
          resyncId: message.resyncId,
          runId: message.runId,
          sessionId: message.sessionId,
          seq: message.seq,
          totalBytes: message.totalBytes,
          totalChunks: message.totalChunks,
          sha256: message.sha256,
          chunkBytes: message.chunkBytes,
        });
        if (!resync.flowControl) this.post({ type: 'resync-ack', resyncId: message.resyncId, index: -1 });
        return;
      }
      case 'resync-chunk': {
        const resync = this.resyncs.get(message.resyncId);
        if (!resync) return;
        resync.sink.onChunk({
          type: 'run_resync_chunk',
          resyncId: message.resyncId,
          runId: message.runId,
          index: message.index,
          data: message.data,
        });
        if (!resync.flowControl) this.post({ type: 'resync-ack', resyncId: message.resyncId, index: message.index });
        return;
      }
      case 'resync-commit': {
        const resync = this.resyncs.get(message.resyncId);
        if (!resync) return;
        clearTimeout(resync.timer);
        this.resyncs.delete(message.resyncId);
        this.statsCounters.resyncCompleted += 1;
        resync.sink.onCommit({
          type: 'run_resync_commit',
          resyncId: message.resyncId,
          runId: message.runId,
          seq: message.seq,
          totalBytes: message.totalBytes,
          totalChunks: message.totalChunks,
          sha256: message.sha256,
        });
        return;
      }
      case 'resync-error': {
        const resync = this.resyncs.get(message.resyncId);
        if (!resync) return;
        clearTimeout(resync.timer);
        this.resyncs.delete(message.resyncId);
        this.statsCounters.resyncFailed += 1;
        resync.sink.onError({
          type: 'run_resync_error',
          resyncId: message.resyncId,
          runId: message.runId,
          code: message.code,
          ...(message.message ? { message: message.message } : {}),
        });
        return;
      }
    }
  }

  /** Drop pending appends the worker has already persisted (up to `seq`). */
  private releasePendingThrough(run: SpooledRun, seq: number): void {
    while (run.pending.length > 0) {
      const head = run.pending[0]!;
      if (head.kind !== 'append' || head.seq > seq) break;
      run.pending.shift();
      run.pendingBytes = Math.max(0, run.pendingBytes - head.estimate);
      this.globalPendingBytes = Math.max(0, this.globalPendingBytes - head.estimate);
    }
  }

  private updateRunBytes(run: SpooledRun, fileBytes: number): void {
    const next = Math.max(0, fileBytes);
    this.globalSpoolBytes += next - run.spoolBytes;
    run.spoolBytes = next;
  }

  private removeRunState(run: SpooledRun): void {
    this.globalSpoolBytes = Math.max(0, this.globalSpoolBytes - run.spoolBytes);
    this.globalPendingBytes = Math.max(0, this.globalPendingBytes - run.pendingBytes);
    this.runs.delete(run.runId);
  }

  private failRun(runId: string, reason: RunSpoolFailure, detail?: string): void {
    const run = this.runs.get(runId);
    if (!run) return;
    if (reason === 'spool_write_failed') this.statsCounters.writeFailures += 1;
    this.statsCounters.hardTerminations += 1;
    this.onLog?.('spool_failure', { runId, reason, ...(detail ? { detail } : {}) });
    // Cancel resyncs for this run and drop its spool before stopping it.
    for (const resync of [...this.resyncs.values()]) {
      if (resync.runId !== runId) continue;
      clearTimeout(resync.timer);
      this.resyncs.delete(resync.resyncId);
      this.statsCounters.resyncFailed += 1;
      resync.sink.onError({
        type: 'run_resync_error',
        resyncId: resync.resyncId,
        runId: resync.runId,
        code: 'resync_unavailable',
      });
    }
    this.removeRunState(run);
    this.post({ type: 'close', runId });
    // Even if the worker is mid-restart, cooling down or misses the close
    // before crashing, the file must go away with the run's accounting.
    void this.deleteSpoolFiles(run.file);
    // Defer so a synchronous limit hit during `RunManager.emit` finishes that
    // broadcast before the controlled stop emits its own error/end frames.
    const onFailure = this.onFailure;
    if (onFailure) queueMicrotask(() => onFailure(runId, reason));
  }

  /** Open a spool for a run that outgrew the in-memory materializer. */
  openRun(
    runId: string,
    snapshot: { items: Item[]; questions: Array<[string, PendingQuestionState]>; seq: number },
    bytesHint: number,
  ): boolean {
    if (this.closed) return false;
    if (this.runs.has(runId)) return true;
    if (
      bytesHint > this.limits.runLimitBytes ||
      this.globalSpoolBytes + this.globalPendingBytes + bytesHint > this.limits.globalLimitBytes
    ) {
      this.statsCounters.hardTerminations += 1;
      const reason: RunSpoolFailure = bytesHint > this.limits.runLimitBytes ? 'spool_limit' : 'spool_global_limit';
      const onFailure = this.onFailure;
      if (onFailure) queueMicrotask(() => onFailure(runId, reason));
      return false;
    }
    this.ensureDir();
    // Spawn (and recover earlier runs) before this run enters the map, so its
    // open message is posted exactly once instead of being replayed as well.
    this.ensureWorker();
    const file = fileFor(this.spoolDir, runId);
    const run: SpooledRun = {
      runId,
      file,
      spoolBytes: 0,
      pendingBytes: bytesHint,
      pending: [
        {
          kind: 'open',
          estimate: bytesHint,
          items: snapshot.items,
          questions: snapshot.questions,
          seq: snapshot.seq,
        },
      ],
      opened: false,
    };
    this.runs.set(runId, run);
    this.globalPendingBytes += bytesHint;
    const postOpen = (): boolean => {
      const posted = this.post({
        type: 'open',
        runId,
        file,
        items: snapshot.items,
        questions: snapshot.questions,
        seq: snapshot.seq,
        softWatermarkBytes: this.limits.softWatermarkBytes,
        runLimitBytes: this.limits.runLimitBytes,
        writeChunkBytes: this.limits.writeChunkBytes,
        ...(this.failWritesAfterBytes !== undefined ? { failWritesAfterBytes: this.failWritesAfterBytes } : {}),
      });
      if (!posted && !this.workerRecoverable()) {
        this.failRun(runId, 'spool_write_failed', 'worker_unavailable');
        return false;
      }
      return true;
    };
    const cleanup = this.pendingDeletes.get(file);
    if (cleanup) {
      // A previous run with the same id may still have a deletion in flight;
      // wait for it before opening the path so it cannot remove the new file.
      void cleanup.then(() => {
        if (this.closed || this.runs.get(runId) !== run) return;
        if (!postOpen()) return;
        for (const pending of run.pending) {
          if (pending.kind === 'append') {
            this.post({ type: 'append', runId, seq: pending.seq, message: pending.message });
          }
        }
      });
      return true;
    }
    return postOpen();
  }

  /** Append one item-affecting event after the spool snapshot. */
  append(runId: string, seq: number, message: ServerMsg): boolean {
    const run = this.runs.get(runId);
    if (!run) return false;
    const estimate = estimateMessageBytes(message);
    const nextRun = run.spoolBytes + run.pendingBytes + estimate;
    if (nextRun > this.limits.runLimitBytes) {
      this.failRun(runId, 'spool_limit');
      return false;
    }
    if (this.globalSpoolBytes + this.globalPendingBytes + estimate > this.limits.globalLimitBytes) {
      this.failRun(runId, 'spool_global_limit');
      return false;
    }
    this.ensureWorker();
    run.pending.push({ kind: 'append', estimate, seq, message });
    run.pendingBytes += estimate;
    this.globalPendingBytes += estimate;
    const posted = this.post({ type: 'append', runId, seq, message });
    if (!posted && !this.workerRecoverable()) {
      this.failRun(runId, 'spool_write_failed', 'worker_unavailable');
      return false;
    }
    return true;
  }

  hasRun(runId: string): boolean {
    return this.runs.has(runId);
  }

  /** Delete a finished/canceled run's spool. */
  closeRun(runId: string): void {
    const run = this.runs.get(runId);
    if (!run) return;
    for (const resync of [...this.resyncs.values()]) {
      if (resync.runId !== runId) continue;
      clearTimeout(resync.timer);
      this.resyncs.delete(resync.resyncId);
      this.statsCounters.resyncFailed += 1;
      this.post({ type: 'resync-cancel', resyncId: resync.resyncId });
      resync.sink.onError({
        type: 'run_resync_error',
        resyncId: resync.resyncId,
        runId: resync.runId,
        code: 'resync_canceled',
      });
    }
    this.removeRunState(run);
    this.post({ type: 'close', runId });
    void this.deleteSpoolFiles(run.file);
  }

  startResync(request: RunResyncRequest, sink: RunResyncSink): RunResyncErrorCode | null {
    if (this.closed) return 'resync_unavailable';
    if (this.resyncs.has(request.resyncId)) return 'resync_busy';
    if (this.resyncs.size >= 8) return 'resync_busy';
    const mode = request.items ? 'inline' : 'spool';
    if (mode === 'spool' && !this.runs.has(request.runId)) return 'resync_unavailable';
    if (
      !this.post({
        type: 'resync',
        resyncId: request.resyncId,
        runId: request.runId,
        mode,
        runState: { ...request.runState, events: [] },
        boundarySeq: request.boundarySeq,
        chunkBytes: request.chunkBytes ?? RUN_RESYNC_CHUNK_BYTES,
        ...(request.items ? { items: request.items } : {}),
      })
    ) {
      return 'resync_unavailable';
    }
    const timer = setTimeout(() => {
      const active = this.resyncs.get(request.resyncId);
      if (!active) return;
      this.resyncs.delete(request.resyncId);
      this.statsCounters.resyncFailed += 1;
      this.post({ type: 'resync-cancel', resyncId: request.resyncId });
      active.sink.onError({
        type: 'run_resync_error',
        resyncId: active.resyncId,
        runId: active.runId,
        code: 'resync_timeout',
      });
    }, this.resyncTimeoutMs);
    timer.unref?.();
    this.resyncs.set(request.resyncId, {
      resyncId: request.resyncId,
      runId: request.runId,
      sink,
      timer,
      flowControl: request.flowControl === true,
    });
    this.statsCounters.resyncStarted += 1;
    return null;
  }

  /** Tell the worker a flow-controlled resync frame has left the outbound queue. */
  ackResync(resyncId: string, index: number): void {
    if (!this.resyncs.has(resyncId)) return;
    this.post({ type: 'resync-ack', resyncId, index });
  }

  cancelResync(resyncId: string, code: RunResyncErrorCode = 'resync_canceled'): boolean {
    const resync = this.resyncs.get(resyncId);
    if (!resync) return false;
    clearTimeout(resync.timer);
    this.resyncs.delete(resyncId);
    this.post({ type: 'resync-cancel', resyncId });
    resync.sink.onError({
      type: 'run_resync_error',
      resyncId: resync.resyncId,
      runId: resync.runId,
      code,
    });
    return true;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.workerRestartTimer) {
      clearTimeout(this.workerRestartTimer);
      this.workerRestartTimer = null;
    }
    for (const resync of this.resyncs.values()) {
      clearTimeout(resync.timer);
      resync.sink.onError({
        type: 'run_resync_error',
        resyncId: resync.resyncId,
        runId: resync.runId,
        code: 'resync_unavailable',
      });
    }
    this.resyncs.clear();
    for (const run of this.runs.values()) {
      this.post({ type: 'close', runId: run.runId });
    }
    this.runs.clear();
    this.globalSpoolBytes = 0;
    this.globalPendingBytes = 0;
    const worker = this.worker;
    this.worker = null;
    if (worker) {
      try {
        void worker.terminate();
      } catch {
        /* already gone */
      }
    }
    // Best-effort cleanup of any leftover files (normal shutdown removes runs
    // via closeRun first). Read-only/trial processes never delete spool files
    // owned by a live writer.
    if (canWritePersistentState()) cleanupOrphanRunSpools(path.dirname(this.spoolDir));
  }

  stats(): RunSpoolStats {
    return {
      runs: this.runs.size,
      spoolBytes: this.globalSpoolBytes,
      pendingBytes: this.globalPendingBytes,
      globalBytes: this.globalSpoolBytes + this.globalPendingBytes,
      limitPerRunBytes: this.limits.runLimitBytes,
      globalLimitBytes: this.limits.globalLimitBytes,
      softWatermarkBytes: this.limits.softWatermarkBytes,
      memoryLimitBytes: this.limits.memoryLimitBytes,
      compactions: this.statsCounters.compactions,
      hardTerminations: this.statsCounters.hardTerminations,
      writeFailures: this.statsCounters.writeFailures,
      resyncActive: this.resyncs.size,
      resyncStarted: this.statsCounters.resyncStarted,
      resyncCompleted: this.statsCounters.resyncCompleted,
      resyncFailed: this.statsCounters.resyncFailed,
    };
  }
}
