/**
 * Background worker lanes for transcript parsing.
 *
 * Three isolated lanes share this module, each with its own workers, bounded
 * queue, concurrency quota and failure budget:
 *
 * - `index` is the read-model background lane (`claude/parser.ts`). Jobs are
 *   routed by sessionId to a stable slot, so one session always sees the same
 *   worker affinity. It must never fall back to the main thread — that is
 *   exactly the "parse the corpus in the request path" behaviour the read
 *   model removes — so a worker failure rejects and the caller backs off.
 * - `tail` is the bounded newest-tail lane. Two dedicated workers serve
 *   priority opens and background backfill without queueing behind full index
 *   passes; failures reject instead of parsing on the main thread.
 * - `cost` is the usage/cost scan lane (`costs/sources/<source>/`). If a
 *   worker cannot run a job, the main thread takes over: the cost page has a
 *   budget and a slow answer beats an error.
 *
 * Interactive detail parsing has its own pool (`transcript/interactive-pool`),
 * so a large background index pass cannot occupy the interactive lane.
 *
 * Workers are created lazily on the first job, only as many as there is work
 * for, and never keep the process alive (`unref`). Each worker has a V8 old
 * generation resource limit as a backstop: a single file that exceeds it
 * (content OOM) only rejects that job — it does not count as an
 * infrastructure failure, does not disable the lane and is never retried on
 * the main thread. The worker is replaced and the lane keeps serving.
 */
import os from 'node:os';
import { Worker } from 'node:worker_threads';
import type { ReadModelProfile } from '@hermit/protocol';
import type { IndexParseOutcome } from '../claude/parser.js';
import { createLogger } from '../logging/index.js';
import { sourceById } from './sources/index.js';
import type { ParseOptions, SourceBatch, SourceFileRef } from './types.js';
import type { CostQueryRequest, CostQueryResponse } from './query-worker.js';

const logger = createLogger({}, 'costs');
const readModelLogger = createLogger({}, 'read-model');

type JobKind = 'cost' | 'index' | 'tail';

/** Absent declarations read as Claude Code, the compatibility default. */
const LEGACY_INDEX_PROFILE: ReadModelProfile = {
  transcript: 'native-jsonl',
  history: 'native',
  title: { source: 'appended-line', lineTypes: ['custom-title', 'ai-title'] },
  externalSessions: true,
  resume: 'native',
};

interface CostJob {
  kind: 'cost';
  source: string;
  file: SourceFileRef;
  options?: ParseOptions;
  /** User-visible summary query: jump queued cost scans. */
  priority?: boolean;
}

interface CostQueryJob {
  kind: 'costQuery';
  request: CostQueryRequest;
  /** User-visible summary query: jump queued background jobs in the lane. */
  priority?: boolean;
}

interface TailJob {
  kind: 'tail';
  file: string;
  sessionId: string;
  /** The runtime's read declaration decides the parser and title source. */
  profile: ReadModelProfile;
  /** User-visible open: jump queued tail reads. */
  priority?: boolean;
}

interface IndexJob {
  kind: 'index';
  file: string;
  sessionId: string;
  collectText: boolean;
  /** The runtime's read declaration decides the parser and title source. */
  profile: ReadModelProfile;
  /** Read-model projection wants a bounded tail ring from the same parse. */
  wantTail?: boolean;
  /** Bounded newest-tail read instead of a full transcript parse. */
  boundedTail?: boolean;
  /** User-visible open: jump queued background jobs in the same slot. */
  priority?: boolean;
}

type PoolJob = CostJob | CostQueryJob | IndexJob | TailJob;

interface QueueEntry {
  id: number;
  job: PoolJob;
  /** Affinity slot for index jobs; 0 for the cost lane. */
  slot: number;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  cancelError?: Error;
}

interface WorkerJobStats {
  ms: number;
  heapUsedMB: number;
  rssMB: number;
  maxRssMB: number;
}

interface WorkerMessage {
  ready?: boolean;
  id?: number;
  data?: SourceBatch | IndexParseOutcome | CostQueryResponse | null;
  error?: string;
  stats?: WorkerJobStats;
}

export interface PoolJobPerformance {
  count: number;
  totalMs: number;
  maxMs: number;
  peakHeapUsedMB: number;
  peakRssMB: number;
  peakMaxRssMB: number;
  contentLimitFailures: number;
  canceled: number;
  queueRejected: number;
}

export interface PoolStats {
  index: PoolJobPerformance;
  cost: PoolJobPerformance;
  tail: PoolJobPerformance;
}

export interface WorkerLaneStats {
  kind: JobKind;
  configuredWorkers: number;
  workers: number;
  active: number;
  queued: number;
  maxQueue: number;
  disabled: boolean;
}

/** A background job was canceled (caller disconnected or no longer wants it). */
export class WorkerJobCanceledError extends Error {
  readonly code = 'ERR_WORKER_JOB_CANCELED';
  constructor(message = 'background worker job canceled') {
    super(message);
    this.name = 'WorkerJobCanceledError';
  }
}

/** The lane's bounded queue is full; callers should back off instead of piling up. */
export class WorkerQueueFullError extends Error {
  readonly code = 'ERR_WORKER_QUEUE_FULL';
  constructor(kind: JobKind) {
    super(`${kind} worker queue is full`);
    this.name = 'WorkerQueueFullError';
  }
}

export interface BackgroundJobInfo {
  kind: JobKind;
  sessionId?: string;
  source?: string;
  file?: string;
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

const MAX_WORKERS = 8;
const configured = Number(process.env.HERMIT_COST_WORKERS);
const SIZE = Math.max(
  1,
  Math.min(
    MAX_WORKERS,
    Number.isFinite(configured) && configured > 0 ? configured : (os.availableParallelism?.() ?? os.cpus().length ?? 4),
  ),
);
/** Read-model lane keeps the historical pool quota. */
const INDEX_LANE_SIZE = Math.max(1, Math.min(MAX_WORKERS, positiveInt(process.env.HERMIT_INDEX_WORKERS, SIZE)));
/**
 * Cost scans are small and user-facing. Give them a small dedicated quota so
 * they never queue behind a large read-model pass, without letting them take
 * over the machine.
 */
const COST_LANE_SIZE = Math.max(
  1,
  Math.min(MAX_WORKERS, positiveInt(process.env.HERMIT_COST_LANE_WORKERS, Math.min(2, SIZE))),
);
const DEFAULT_QUEUE_LIMIT = positiveInt(process.env.HERMIT_WORKER_QUEUE_LIMIT, 256);
const INDEX_QUEUE_LIMIT = positiveInt(process.env.HERMIT_INDEX_QUEUE_LIMIT, DEFAULT_QUEUE_LIMIT);
const COST_QUEUE_LIMIT = positiveInt(process.env.HERMIT_COST_QUEUE_LIMIT, Math.min(64, DEFAULT_QUEUE_LIMIT));
/** Backstop only: the streaming parser stays far below this on normal files. */
const DEFAULT_MAX_OLD_GENERATION_MB = 384;
function oldGenerationLimitMb(): number {
  const configuredMb = Number(process.env.HERMIT_PARSE_WORKER_OLD_GEN_MB);
  if (Number.isFinite(configuredMb) && configuredMb >= 16) return Math.floor(configuredMb);
  return DEFAULT_MAX_OLD_GENERATION_MB;
}
const MAX_OLD_GENERATION_MB = oldGenerationLimitMb();
/**
 * A small young generation keeps each worker's transient line/JSON buffers
 * bounded while parsing many rows; the default V8 young space is much larger
 * and multiplies across eight workers.
 */
const DEFAULT_MAX_YOUNG_GENERATION_MB = 8;
function youngGenerationLimitMb(): number {
  const configuredMb = Number(process.env.HERMIT_PARSE_WORKER_YOUNG_GEN_MB);
  if (Number.isFinite(configuredMb) && configuredMb >= 2) return Math.floor(configuredMb);
  return DEFAULT_MAX_YOUNG_GENERATION_MB;
}
const MAX_YOUNG_GENERATION_MB = youngGenerationLimitMb();
/** A broken worker module would otherwise respawn on every file, forever. */
const MAX_STARTUP_FAILURES = 3;
const MAX_RUNTIME_FAILURES = 20;
const CONTENT_LIMIT_CODE = 'ERR_PARSE_CONTENT_LIMIT';

let nextId = 1;
const ready = new WeakSet<Worker>();
const workerMeta = new WeakMap<Worker, { lane: WorkerLane; slot: number }>();

function emptyPerformance(): PoolJobPerformance {
  return {
    count: 0,
    totalMs: 0,
    maxMs: 0,
    peakHeapUsedMB: 0,
    peakRssMB: 0,
    peakMaxRssMB: 0,
    contentLimitFailures: 0,
    canceled: 0,
    queueRejected: 0,
  };
}

function workerModule(): URL {
  return new URL('./parse-worker.mjs', import.meta.url);
}

/** Stable session -> worker slot mapping (FNV-1a), so same-session jobs agree. */
function sessionSlot(sessionId: string, size: number): number {
  let hash = 2166136261;
  for (let index = 0; index < sessionId.length; index += 1) {
    hash ^= sessionId.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % size;
}

/** Mark an error raised by a worker hitting its memory/resource limit. */
function contentLimitError(error: Error): Error | null {
  const code = (error as NodeJS.ErrnoException).code;
  const message = error.message ?? '';
  const limited =
    code === 'ERR_WORKER_OUT_OF_MEMORY' ||
    /heap out of memory|reached heap limit|allocation failed|out of memory|invalid string length/i.test(message);
  if (!limited) return null;
  const wrapped = new Error(`parse worker content limit: ${message}`, { cause: error });
  (wrapped as NodeJS.ErrnoException).code = CONTENT_LIMIT_CODE;
  return wrapped;
}

/** True when a job failed because its own content exceeded the worker limit. */
export function isContentLimitError(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === CONTENT_LIMIT_CODE;
}

/** True when a job was rejected because the lane queue was full. */
export function isQueueFullError(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === 'ERR_WORKER_QUEUE_FULL';
}

/** True when a job was canceled while queued or running. */
export function isCanceledError(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === 'ERR_WORKER_JOB_CANCELED';
}

/**
 * Turn a worker's posted error message into the same classified error the
 * `drop` path produces. A content-limit message must not look like an
 * infrastructure failure: the job is rejected as a content limit, counted,
 * logged, and the worker stays usable.
 */
function workerJobError(
  lane: WorkerLane,
  message: string,
  context: { sessionId?: string; source?: string } = {},
): Error {
  const rawError = new Error(message);
  const contentError = contentLimitError(rawError);
  if (!contentError) return rawError;
  lane.stats.contentLimitFailures += 1;
  logger.warn('parse_job_content_limit', {
    kind: lane.kind,
    sessionId: context.sessionId,
    source: context.source,
    error: message,
  });
  return contentError;
}

/** Test hook: exercise the posted-worker-error classification path. */
export function __workerJobErrorForTests(kind: 'cost' | 'index' | 'tail', message: string): Error {
  const lane = kind === 'index' ? indexLane : kind === 'tail' ? tailLane : costLane;
  return workerJobError(lane, message);
}

/** Cost scan jobs may finish on the main thread; summary queries and other jobs never may. */
function fallbackOnMain(entry: QueueEntry): void {
  if (entry.job.kind === 'cost') {
    const source = sourceById(entry.job.source);
    const result = source ? source.parseFile(entry.job.file, entry.job.options) : Promise.resolve(null);
    void result.then(entry.resolve, entry.reject);
    return;
  }
  if (entry.job.kind === 'costQuery') {
    entry.reject(new Error('cost query worker unavailable'));
    return;
  }
  entry.reject(new Error(entry.job.kind === 'tail' ? 'tail worker unavailable' : 'index worker unavailable'));
}

function jobPriority(job: PoolJob): boolean {
  return job.priority === true;
}

class WorkerLane {
  readonly kind: JobKind;
  readonly size: number;
  readonly maxQueue: number;
  readonly affinity: boolean;
  readonly stats: PoolJobPerformance = emptyPerformance();
  readonly active = new Map<Worker, QueueEntry>();
  workers: Worker[] = [];
  idle: Worker[] = [];
  /** Affinity lanes keep one worker per slot and one queue per slot. */
  readonly slots = new Map<number, Worker>();
  readonly queues: QueueEntry[][];
  queuedCount = 0;
  disabled = false;
  startupFailures = 0;
  runtimeFailures = 0;

  constructor(kind: JobKind, size: number, maxQueue: number, affinity: boolean) {
    this.kind = kind;
    this.size = size;
    this.maxQueue = maxQueue;
    this.affinity = affinity;
    this.queues = Array.from({ length: affinity ? size : 1 }, () => []);
  }

  slotFor(job: PoolJob): number {
    if (!this.affinity || job.kind !== 'index') return 0;
    return sessionSlot(job.sessionId, this.size);
  }

  submit<T>(job: PoolJob): Promise<T> {
    if (this.disabled) {
      if (job.kind === 'cost') {
        const source = sourceById(job.source);
        return (source ? source.parseFile(job.file, job.options) : Promise.resolve(null)) as Promise<T>;
      }
      if (job.kind === 'costQuery') return Promise.reject(new Error('cost query worker unavailable'));
      return Promise.reject(new Error(job.kind === 'tail' ? 'tail worker unavailable' : 'index worker unavailable'));
    }
    const slot = this.slotFor(job);
    return new Promise<T>((resolve, reject) => {
      const entry: QueueEntry = {
        id: nextId,
        job,
        slot,
        resolve: resolve as (value: unknown) => void,
        reject,
      };
      nextId += 1;

      if (this.affinity) {
        const worker = this.slots.get(slot);
        if (worker) {
          if (this.idle.includes(worker)) {
            this.idle.splice(this.idle.indexOf(worker), 1);
            this.dispatch(worker, entry);
          } else {
            this.enqueue(entry);
          }
          return;
        }
        if (this.workers.length < this.size) {
          const spawned = this.spawn(slot);
          if (!spawned) {
            this.disable(new Error('cannot start a parse worker'));
            fallbackOnMain(entry);
            return;
          }
          this.dispatch(spawned, entry);
          return;
        }
        // Every slot has a worker but this slot's worker was just dropped; it
        // is about to be replaced. Queue until the replacement releases.
        this.enqueue(entry);
        return;
      }

      const parked = this.idle.pop();
      if (parked) {
        this.dispatch(parked, entry);
        return;
      }
      if (this.workers.length < this.size) {
        const spawned = this.spawn();
        if (!spawned) {
          this.disable(new Error('cannot start a parse worker'));
          fallbackOnMain(entry);
          return;
        }
        this.dispatch(spawned, entry);
        return;
      }
      this.enqueue(entry);
    });
  }

  private enqueue(entry: QueueEntry): void {
    if (this.queuedCount >= this.maxQueue) {
      this.stats.queueRejected += 1;
      entry.reject(new WorkerQueueFullError(this.kind));
      return;
    }
    const queue = this.queues[entry.slot]!;
    if (jobPriority(entry.job)) {
      const firstNormal = queue.findIndex((queued) => !jobPriority(queued.job));
      if (firstNormal < 0) queue.push(entry);
      else queue.splice(firstNormal, 0, entry);
    } else {
      queue.push(entry);
    }
    this.queuedCount += 1;
  }

  private dispatch(worker: Worker, entry: QueueEntry): void {
    // A ref'd worker keeps the loop alive while its parse is in flight, so a
    // caller awaiting one result cannot exit with the job unsettled.
    worker.ref();
    this.active.set(worker, entry);
    const job = entry.job;
    if (job.kind === 'cost') {
      worker.postMessage({ id: entry.id, kind: 'cost', source: job.source, file: job.file, options: job.options });
      return;
    }
    if (job.kind === 'costQuery') {
      worker.postMessage({ id: entry.id, kind: 'costQuery', request: job.request });
      return;
    }
    if (job.kind === 'tail') {
      worker.postMessage({
        id: entry.id,
        kind: 'tail',
        file: job.file,
        sessionId: job.sessionId,
        profile: job.profile,
      });
      return;
    }
    worker.postMessage({
      id: entry.id,
      kind: 'index',
      file: job.file,
      sessionId: job.sessionId,
      collectText: job.collectText,
      wantTail: job.wantTail === true,
      boundedTail: job.boundedTail === true,
      // 解析器由运行时声明决定；漏传会让非 jsonl 文件按 Claude 解析。
      profile: job.profile,
    });
  }

  release(worker: Worker): void {
    if (this.disabled) return;
    const slot = workerMeta.get(worker)?.slot ?? 0;
    const queue = this.queues[slot]!;
    const entry = queue.shift();
    if (entry) {
      this.queuedCount -= 1;
      this.dispatch(worker, entry);
      return;
    }
    // Parked workers must not keep `hermit` (or a test) alive.
    worker.unref();
    if (!this.idle.includes(worker)) this.idle.push(worker);
  }

  private spawn(slot = 0): Worker | null {
    try {
      const worker = new Worker(workerModule(), {
        resourceLimits: parseWorkerResourceLimits(),
      });
      workerMeta.set(worker, { lane: this, slot });
      if (this.affinity) this.slots.set(slot, worker);
      this.workers.push(worker);
      worker.on('message', (message: WorkerMessage) => this.onMessage(worker, message));
      worker.on('error', (error) => this.drop(worker, error));
      // A worker that exits without an `error` event (killed, OOM) still has to
      // leave the lane, or later jobs are posted to a dead thread.
      worker.on('exit', (code) => this.drop(worker, new Error(`parse worker exited with ${code}`)));
      // Attaching the message listener refs the port, so unref afterwards: a
      // parked worker must not keep `hermit` alive after the server shuts down.
      worker.unref();
      return worker;
    } catch {
      return null;
    }
  }

  private onMessage(worker: Worker, message: WorkerMessage): void {
    if (message.ready) {
      // Every spawned worker is already either dispatched or parked by its
      // caller; readiness only tells `drop` whether the module ever loaded.
      ready.add(worker);
      return;
    }
    const entry = this.active.get(worker);
    if (!entry || entry.id !== message.id) return;
    if (entry.cancelError) {
      this.drop(worker, entry.cancelError);
      return;
    }
    this.active.delete(worker);
    const jobStats = message.stats;
    if (jobStats) {
      // Bounded tail reads have their own projection metrics; `index.count`
      // tracks full summary/text parse jobs only (background-parse-baseline).
      if (!(entry.job.kind === 'index' && entry.job.boundedTail === true)) {
        this.recordJobStats(jobStats);
      }
      if (entry.job.kind === 'index') {
        readModelLogger.debug('read_model_index_job', {
          sessionId: entry.job.sessionId,
          ms: jobStats.ms,
          heapUsedMB: jobStats.heapUsedMB,
          rssMB: jobStats.rssMB,
          maxRssMB: jobStats.maxRssMB,
          error: message.error ?? null,
        });
      }
    }
    if (message.error) {
      const context =
        entry.job.kind === 'index' || entry.job.kind === 'tail'
          ? { sessionId: entry.job.sessionId }
          : entry.job.kind === 'cost'
            ? { source: entry.job.source }
            : {};
      entry.reject(workerJobError(this, message.error, context));
    } else {
      entry.resolve(message.data ?? null);
    }
    this.release(worker);
  }

  recordJobStats(jobStats: WorkerJobStats): void {
    this.stats.count += 1;
    this.stats.totalMs += jobStats.ms;
    this.stats.maxMs = Math.max(this.stats.maxMs, jobStats.ms);
    this.stats.peakHeapUsedMB = Math.max(this.stats.peakHeapUsedMB, jobStats.heapUsedMB);
    this.stats.peakRssMB = Math.max(this.stats.peakRssMB, jobStats.rssMB);
    this.stats.peakMaxRssMB = Math.max(this.stats.peakMaxRssMB, jobStats.maxRssMB);
  }

  private replace(slot: number): boolean {
    const replacement = this.spawn(this.affinity ? slot : 0);
    if (!replacement) return false;
    this.release(replacement);
    return true;
  }

  drop(worker: Worker, rawError: Error): void {
    if (!this.workers.includes(worker)) return;
    const slot = workerMeta.get(worker)?.slot ?? 0;
    const entry = this.active.get(worker);
    const wasReady = ready.has(worker);
    ready.delete(worker);
    this.active.delete(worker);
    const idleIndex = this.idle.indexOf(worker);
    if (idleIndex >= 0) this.idle.splice(idleIndex, 1);
    this.workers = this.workers.filter((item) => item !== worker);
    if (this.affinity && this.slots.get(slot) === worker) this.slots.delete(slot);

    const cancelError = entry?.cancelError;
    let contentError: Error | null = null;
    if (entry) {
      if (cancelError) {
        this.stats.canceled += 1;
        entry.reject(cancelError);
      } else {
        contentError = contentLimitError(rawError);
        if (contentError) {
          this.stats.contentLimitFailures += 1;
          logger.warn('parse_job_content_limit', {
            kind: this.kind,
            sessionId: entry.job.kind === 'index' || entry.job.kind === 'tail' ? entry.job.sessionId : undefined,
            source: entry.job.kind === 'cost' ? entry.job.source : undefined,
            error: rawError.message,
          });
          entry.reject(contentError);
        } else {
          entry.reject(rawError);
        }
      }
    }
    if (cancelError) void worker.terminate();
    if (this.disabled) return;
    if (cancelError) {
      if (!this.replace(slot)) this.disable(rawError);
      return;
    }
    if (contentError) {
      // A content OOM is a property of the file, not of the pool: replace the
      // worker without counting an infrastructure failure or disabling the lane.
      if (!this.replace(slot)) this.disable(rawError);
      return;
    }
    if (wasReady) {
      this.runtimeFailures += 1;
      if (this.runtimeFailures > MAX_RUNTIME_FAILURES) {
        this.disable(rawError);
        return;
      }
    } else {
      this.startupFailures += 1;
      if (this.startupFailures > MAX_STARTUP_FAILURES) {
        this.disable(rawError);
        return;
      }
    }
    if (!this.replace(slot)) this.disable(rawError);
  }

  /**
   * Stop using workers in this lane for the rest of the process. Cost jobs
   * queued behind the failure move to the main thread; index jobs reject so
   * the read model backs off instead of parsing the corpus on the main thread.
   */
  disable(error: Error): void {
    if (this.disabled) return;
    this.disabled = true;
    const workers = this.workers;
    this.workers = [];
    this.idle.length = 0;
    this.slots.clear();
    for (const [worker, entry] of this.active) {
      this.active.delete(worker);
      entry.reject(entry.cancelError ?? error);
    }
    for (const queue of this.queues) {
      for (const entry of queue.splice(0)) {
        this.queuedCount -= 1;
        fallbackOnMain(entry);
      }
    }
    this.queuedCount = 0;
    for (const worker of workers) void worker.terminate();
  }

  cancel(match: (info: BackgroundJobInfo) => boolean): number {
    let canceled = 0;
    const error = new WorkerJobCanceledError();
    for (const queue of this.queues) {
      for (let index = queue.length - 1; index >= 0; index -= 1) {
        const entry = queue[index]!;
        if (!match(jobInfo(entry.job))) continue;
        queue.splice(index, 1);
        this.queuedCount -= 1;
        this.stats.canceled += 1;
        entry.reject(error);
        canceled += 1;
      }
    }
    for (const [worker, entry] of this.active) {
      if (entry.cancelError || !match(jobInfo(entry.job))) continue;
      entry.cancelError = error;
      canceled += 1;
      // Terminating triggers `exit` -> `drop`, which rejects the job with the
      // cancel error and replaces the worker without counting a failure.
      void worker.terminate();
    }
    return canceled;
  }

  async trimIdle(): Promise<void> {
    const workers = this.idle.splice(0);
    if (workers.length === 0) return;
    const trimmed = new Set(workers);
    this.workers = this.workers.filter((worker) => !trimmed.has(worker));
    for (const [slot, worker] of this.slots) {
      if (trimmed.has(worker)) this.slots.delete(slot);
    }
    await Promise.all(workers.map((worker) => worker.terminate()));
  }

  async shutdown(): Promise<void> {
    const workers = this.workers;
    const error = new Error('scan pool shut down');
    this.disabled = true;
    this.workers = [];
    this.idle.length = 0;
    this.slots.clear();
    for (const queue of this.queues) {
      for (const entry of queue.splice(0)) {
        this.queuedCount -= 1;
        entry.reject(entry.cancelError ?? error);
      }
    }
    this.queuedCount = 0;
    for (const [worker, entry] of this.active) {
      this.active.delete(worker);
      entry.reject(entry.cancelError ?? error);
    }
    await Promise.all(workers.map((worker) => worker.terminate()));
  }
}

function jobInfo(job: PoolJob): BackgroundJobInfo {
  if (job.kind === 'index' || job.kind === 'tail') return { kind: job.kind, sessionId: job.sessionId, file: job.file };
  if (job.kind === 'costQuery') return { kind: 'cost' };
  return { kind: 'cost', source: job.source, file: job.file.path };
}

const indexLane = new WorkerLane('index', INDEX_LANE_SIZE, INDEX_QUEUE_LIMIT, true);
const costLane = new WorkerLane('cost', COST_LANE_SIZE, COST_QUEUE_LIMIT, false);
/** Bounded tail reads have their own small lane so they never queue behind full index passes. */
const TAIL_LANE_SIZE = 2;
const TAIL_QUEUE_LIMIT = 64;
const tailLane = new WorkerLane('tail', TAIL_LANE_SIZE, TAIL_QUEUE_LIMIT, false);

/** V8 heap bounds for every parsing thread, including the costs indexer. */
export function parseWorkerResourceLimits(): { maxOldGenerationSizeMb: number; maxYoungGenerationSizeMb: number } {
  return {
    maxOldGenerationSizeMb: MAX_OLD_GENERATION_MB,
    maxYoungGenerationSizeMb: MAX_YOUNG_GENERATION_MB,
  };
}

/**
 * Run one cost summary query in the cost lane. It never falls back to the main
 * thread: the caller serves a cached snapshot or reports the summary unavailable.
 */
export function queryCostSummaryInPool(job: {
  request: CostQueryRequest;
  priority?: boolean;
}): Promise<CostQueryResponse> {
  return costLane.submit<CostQueryResponse>({
    kind: 'costQuery',
    request: job.request,
    priority: job.priority !== false,
  });
}

export function scanInPool(source: string, file: SourceFileRef, options?: ParseOptions): Promise<SourceBatch | null> {
  return costLane.submit<SourceBatch | null>({ kind: 'cost', source, file, options }).catch((error: unknown) => {
    // A worker that died mid-file must not fail the whole cost page; parse
    // this one on the main thread instead. Content OOM, cancellation and queue
    // backpressure must never move work to the main thread.
    if (isContentLimitError(error) || isQueueFullError(error) || isCanceledError(error)) throw error;
    return sourceById(source)?.parseFile(file, options) ?? Promise.resolve(null);
  });
}

/**
 * Parse one transcript for the read model. Rejects when no worker can run it;
 * the caller backs off and retries rather than parsing on the main thread.
 */
export function indexInPool(job: {
  file: string;
  sessionId: string;
  collectText: boolean;
  /** Read-model projection asks for the bounded tail ring in the same parse. */
  wantTail?: boolean;
  /** The runtime's read declaration; absent reads as Claude Code's jsonl. */
  profile?: ReadModelProfile;
}): Promise<IndexParseOutcome | null> {
  // A legacy caller that only knows the file format still gets the baseline
  // declaration rather than a mis-routed parser.
  const profile = job.profile ?? LEGACY_INDEX_PROFILE;
  return indexLane.submit<IndexParseOutcome | null>({ kind: 'index', ...job, profile });
}

/**
 * Bounded newest-tail read in its own two-worker lane: priority lets an
 * interactive open jump queued background tail reads; callers cancel a stale
 * full backfill for the same session first. A lane failure rejects, never
 * falls back to main-thread parsing.
 */
export function boundedTailInPool(job: {
  file: string;
  sessionId: string;
  profile?: ReadModelProfile;
  /** Interaction opens jump the tail queue; background backfill stays in order. */
  priority?: boolean;
}): Promise<import('../transcript/bounded-read.js').BoundedTailResult | null> {
  const profile = job.profile ?? LEGACY_INDEX_PROFILE;
  return tailLane.submit<import('../transcript/bounded-read.js').BoundedTailResult | null>({
    kind: 'tail',
    file: job.file,
    sessionId: job.sessionId,
    profile,
    priority: job.priority !== false,
  });
}

/**
 * Cancel queued and in-flight background jobs matching `match`. Queued jobs
 * reject immediately; in-flight jobs terminate their worker and are replaced,
 * without counting as an infrastructure failure. Returns how many jobs were
 * matched. Interactive jobs live in their own pool and are not affected.
 */
export function cancelBackgroundJobs(match: (info: BackgroundJobInfo) => boolean): number {
  return indexLane.cancel(match) + costLane.cancel(match) + tailLane.cancel(match);
}

/** Cancel every queued or running read-model job for one session. */
export function cancelIndexSession(sessionId: string): number {
  return indexLane.cancel((info) => info.kind === 'index' && info.sessionId === sessionId);
}

/** Cancel every queued or running bounded tail read for one session. */
export function cancelTailSession(sessionId: string): number {
  return tailLane.cancel((info) => info.kind === 'tail' && info.sessionId === sessionId);
}

/** The read-model lane's concurrency budget, for callers that pace submissions. */
export function poolSize(): number {
  return INDEX_LANE_SIZE;
}

/** True once the read-model lane gave up; callers can report a degraded state. */
export function poolDisabled(): boolean {
  return indexLane.disabled;
}

/** Aggregate per-job worker timings and memory high-water marks. */
export function poolStats(): PoolStats {
  return {
    index: { ...indexLane.stats },
    cost: { ...costLane.stats },
    tail: { ...tailLane.stats },
  };
}

/** Lane occupancy and quota snapshot for diagnostics/perf ledgers. */
export function poolLaneStats(): { index: WorkerLaneStats; cost: WorkerLaneStats; tail: WorkerLaneStats } {
  return {
    index: laneStats(indexLane),
    cost: laneStats(costLane),
    tail: laneStats(tailLane),
  };
}

function laneStats(lane: WorkerLane): WorkerLaneStats {
  return {
    kind: lane.kind,
    configuredWorkers: lane.size,
    workers: lane.workers.length,
    active: lane.active.size,
    queued: lane.queuedCount,
    maxQueue: lane.maxQueue,
    disabled: lane.disabled,
  };
}

/**
 * Terminate parked workers without disabling either lane. Used after a bulk
 * pass so idle threads do not keep their heaps alive while another indexer
 * runs; later jobs spawn fresh workers on demand.
 */
export async function trimIdleScanPool(): Promise<void> {
  await Promise.all([indexLane.trimIdle(), costLane.trimIdle(), tailLane.trimIdle()]);
}

/** Stops every worker; later cost scans parse on the main thread. */
export async function shutdownScanPool(): Promise<void> {
  await Promise.all([indexLane.shutdown(), costLane.shutdown(), tailLane.shutdown()]);
}
