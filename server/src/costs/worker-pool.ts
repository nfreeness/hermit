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
import type { IndexPoolOutcome } from '../claude/parser.js';
import { createLogger } from '../logging/index.js';
import { readTurnDurations } from '../state/turn-durations.js';
import { turnDurationsDigest } from '../transcript/turn-duration-overlay.js';
import type { ParseOptions, SourceBatch, SourceFileRef } from './types.js';
import type { CostQueryRequest, CostQueryResponse } from './query-worker.js';

const logger = createLogger({}, 'costs');
const readModelLogger = createLogger({}, 'read-model');

type JobKind = 'cost' | 'index' | 'tail';

/**
 * Scheduling tiers: interactive opens jump foreground work, foreground user
 * actions jump background passes, and background work shares a per-lane
 * concurrency budget so it cannot occupy every worker.
 */
export type JobTier = 'interactive' | 'foreground' | 'background';

const TIER_RANK: Record<JobTier, number> = {
  interactive: 3,
  foreground: 2,
  background: 1,
};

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
  tier?: JobTier;
}

interface CostQueryJob {
  kind: 'costQuery';
  request: CostQueryRequest;
  /** User-visible summary query: jump queued background jobs in the lane. */
  priority?: boolean;
  tier?: JobTier;
}

interface TailJob {
  kind: 'tail';
  file: string;
  sessionId: string;
  /** The runtime's read declaration decides the parser and title source. */
  profile: ReadModelProfile;
  /** User-visible open: jump queued tail reads. */
  priority?: boolean;
  tier?: JobTier;
  /** Only capture the file metadata snapshot, not the bounded tail body. */
  metaOnly?: boolean;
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
  tier?: JobTier;
  /** Worker-side read-model task (full-tree scan/rollout parse) instead of a transcript parse. */
  task?: string;
  threadId?: string;
}

type PoolJob = CostJob | CostQueryJob | IndexJob | TailJob;

interface QueueEntry {
  id: number;
  job: PoolJob;
  tier: JobTier;
  /** Affinity slot for index jobs; 0 for the cost lane. */
  slot: number;
  enqueuedAt: number;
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
  data?: SourceBatch | IndexPoolOutcome | CostQueryResponse | null;
  error?: string;
  meta?: { key?: string } | null;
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
  activeByTier: Record<JobTier, number>;
  queuedByTier: Record<JobTier, number>;
  backgroundLimit: number;
  backgroundActive: number;
  backgroundDeferred: number;
  backgroundDeferredMs: number;
  backgroundWaitMs: number;
  preemptedBackground: number;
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
  tier: JobTier;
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

/**
 * The turn-duration snapshot lives in main-process memory; workers get the
 * digest with each job instead of reading the file themselves.
 */
function turnDurationsDigestFor(sessionId: string): string {
  try {
    return turnDurationsDigest(readTurnDurations(sessionId));
  } catch {
    return '';
  }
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

/** The lane is unavailable: callers back off instead of falling back to the main thread. */
function unavailableError(kind: JobKind | 'costQuery'): Error {
  if (kind === 'cost') return new Error('cost worker unavailable');
  if (kind === 'costQuery') return new Error('cost query worker unavailable');
  return new Error(kind === 'tail' ? 'tail worker unavailable' : 'index worker unavailable');
}

function rejectUnavailable(entry: QueueEntry, error?: Error): void {
  entry.reject(error ?? unavailableError(entry.job.kind));
}

function jobTier(job: PoolJob): JobTier {
  if (job.tier) return job.tier;
  if (job.kind === 'tail') return job.priority === true ? 'interactive' : 'background';
  if (job.kind === 'index') return job.priority === true ? 'foreground' : 'background';
  if (job.kind === 'costQuery') return job.priority === false ? 'background' : 'foreground';
  // Cost scans are background maintenance; interactive cost queries keep the
  // reserved slot on the cost lane.
  return 'background';
}

function emptyTierCounts(): Record<JobTier, number> {
  return { interactive: 0, foreground: 0, background: 0 };
}

class WorkerLane {
  readonly kind: JobKind;
  readonly size: number;
  readonly maxQueue: number;
  readonly affinity: boolean;
  readonly backgroundLimit: number;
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
  activeByTier: Record<JobTier, number> = emptyTierCounts();
  queuedByTier: Record<JobTier, number> = emptyTierCounts();
  backgroundDeferred = 0;
  backgroundDeferredMs = 0;
  backgroundWaitMs = 0;
  preemptedBackground = 0;

  constructor(kind: JobKind, size: number, maxQueue: number, affinity: boolean) {
    this.kind = kind;
    this.size = size;
    this.maxQueue = maxQueue;
    this.affinity = affinity;
    this.backgroundLimit = kind === 'tail' ? 1 : Math.max(1, size - 1);
    this.queues = Array.from({ length: affinity ? size : 1 }, () => []);
  }

  get backgroundActive(): number {
    return this.activeByTier.background;
  }

  slotFor(job: PoolJob): number {
    if (!this.affinity || job.kind !== 'index') return 0;
    return sessionSlot(job.sessionId, this.size);
  }

  private canDispatch(entry: QueueEntry): boolean {
    return entry.tier !== 'background' || this.backgroundActive < this.backgroundLimit;
  }

  submit<T>(job: PoolJob): Promise<T> {
    if (this.disabled) return Promise.reject(unavailableError(job.kind));
    const slot = this.slotFor(job);
    const tier = jobTier(job);
    return new Promise<T>((resolve, reject) => {
      const entry: QueueEntry = {
        id: nextId,
        job,
        tier,
        slot,
        enqueuedAt: Date.now(),
        resolve: resolve as (value: unknown) => void,
        reject,
      };
      nextId += 1;

      if (this.affinity) {
        const worker = this.slots.get(slot);
        if (worker) {
          if (this.idle.includes(worker) && this.canDispatch(entry)) {
            this.idle.splice(this.idle.indexOf(worker), 1);
            this.dispatch(worker, entry);
          } else if (this.enqueue(entry)) {
            this.pump();
          }
          return;
        }
        if (this.workers.length < this.size && this.queues[slot]!.length === 0 && this.canDispatch(entry)) {
          const spawned = this.spawn(slot);
          if (!spawned) {
            this.disable(new Error('cannot start a parse worker'));
            rejectUnavailable(entry);
            return;
          }
          this.dispatch(spawned, entry);
          return;
        }
        if (this.enqueue(entry)) this.pump();
        return;
      }

      const parked = this.idle.pop();
      if (parked && this.canDispatch(entry)) {
        this.dispatch(parked, entry);
        return;
      }
      if (parked) this.idle.push(parked);
      if (this.queues[0]!.length === 0 && this.workers.length < this.size && this.canDispatch(entry)) {
        const spawned = this.spawn();
        if (!spawned) {
          this.disable(new Error('cannot start a parse worker'));
          rejectUnavailable(entry);
          return;
        }
        this.dispatch(spawned, entry);
        return;
      }
      if (this.enqueue(entry)) this.pump();
    });
  }

  private enqueue(entry: QueueEntry): boolean {
    if (this.queuedCount >= this.maxQueue) {
      this.stats.queueRejected += 1;
      entry.reject(new WorkerQueueFullError(this.kind));
      return false;
    }
    const queue = this.queues[entry.slot]!;
    if (entry.tier !== 'background') {
      if (this.backgroundActive > 0 || queue.some((queued) => queued.tier === 'background')) {
        this.preemptedBackground += 1;
      }
    }
    let insertAt = queue.length;
    for (let index = 0; index < queue.length; index += 1) {
      if (TIER_RANK[queue[index]!.tier] < TIER_RANK[entry.tier]) {
        insertAt = index;
        break;
      }
    }
    queue.splice(insertAt, 0, entry);
    this.queuedCount += 1;
    this.queuedByTier[entry.tier] += 1;
    return true;
  }

  private dispatch(worker: Worker, entry: QueueEntry): void {
    // A ref'd worker keeps the loop alive while its parse is in flight, so a
    // caller awaiting one result cannot exit with the job unsettled.
    worker.ref();
    if (entry.cancelError) {
      entry.reject(entry.cancelError);
      this.release(worker);
      return;
    }
    this.active.set(worker, entry);
    this.activeByTier[entry.tier] += 1;
    if (entry.tier === 'background') {
      this.backgroundWaitMs += Math.max(0, Date.now() - entry.enqueuedAt);
    }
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
        metaOnly: job.metaOnly === true,
        turnDurationsDigest: turnDurationsDigestFor(job.sessionId),
      });
      return;
    }
    if (job.task) {
      worker.postMessage({
        id: entry.id,
        kind: 'index',
        task: job.task,
        threadId: job.threadId,
        file: job.file,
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
      turnDurationsDigest: turnDurationsDigestFor(job.sessionId),
    });
  }

  private noteActiveDone(entry: QueueEntry): void {
    this.activeByTier[entry.tier] = Math.max(0, this.activeByTier[entry.tier] - 1);
  }

  private noteBackgroundDeferred(entry: QueueEntry): void {
    this.backgroundDeferred += 1;
    this.backgroundDeferredMs += Math.max(0, Date.now() - entry.enqueuedAt);
  }

  private nextEligible(slot: number): QueueEntry | null {
    const queue = this.queues[slot]!;
    if (queue.length === 0) return null;
    const head = queue[0]!;
    if (!this.canDispatch(head)) {
      this.noteBackgroundDeferred(head);
      return null;
    }
    return head;
  }

  private takeHead(slot: number): QueueEntry | null {
    const entry = this.nextEligible(slot);
    if (!entry) return null;
    const queue = this.queues[slot]!;
    queue.shift();
    this.queuedCount -= 1;
    this.queuedByTier[entry.tier] = Math.max(0, this.queuedByTier[entry.tier] - 1);
    return entry;
  }

  /** Fill idle workers (and start missing affinity slot workers) within the budget. */
  private pump(): void {
    if (this.disabled) return;
    let progressed = true;
    while (progressed) {
      progressed = false;
      if (this.affinity) {
        for (let slot = 0; slot < this.size; slot += 1) {
          if (this.queues[slot]!.length === 0) continue;
          const head = this.queues[slot]![0]!;
          if (!this.canDispatch(head)) {
            this.noteBackgroundDeferred(head);
            continue;
          }
          const worker = this.slots.get(slot);
          if (worker) {
            const idleIndex = this.idle.indexOf(worker);
            if (idleIndex < 0) continue;
            const entry = this.takeHead(slot);
            if (!entry) continue;
            this.idle.splice(idleIndex, 1);
            this.dispatch(worker, entry);
            progressed = true;
            continue;
          }
          if (this.workers.length >= this.size) continue;
          const spawned = this.spawn(slot);
          if (!spawned) {
            this.disable(new Error('cannot start a parse worker'));
            return;
          }
          const entry = this.takeHead(slot);
          if (!entry) {
            this.idle.push(spawned);
            spawned.unref();
            continue;
          }
          this.dispatch(spawned, entry);
          progressed = true;
        }
        continue;
      }
      const head = this.queues[0]![0];
      if (!head) continue;
      if (!this.canDispatch(head)) {
        this.noteBackgroundDeferred(head);
        continue;
      }
      const worker = this.idle.pop();
      if (worker) {
        const entry = this.takeHead(0);
        if (!entry) {
          this.idle.push(worker);
          continue;
        }
        this.dispatch(worker, entry);
        progressed = true;
        continue;
      }
      if (this.workers.length >= this.size) continue;
      const spawned = this.spawn();
      if (!spawned) {
        this.disable(new Error('cannot start a parse worker'));
        return;
      }
      const entry = this.takeHead(0);
      if (!entry) {
        this.idle.push(spawned);
        spawned.unref();
        continue;
      }
      this.dispatch(spawned, entry);
      progressed = true;
    }
  }

  release(worker: Worker): void {
    if (this.disabled) return;
    const slot = workerMeta.get(worker)?.slot ?? 0;
    const entry = this.takeHead(slot);
    if (entry) {
      this.dispatch(worker, entry);
      this.pump();
      return;
    }
    // Parked workers must not keep `hermit` (or a test) alive.
    worker.unref();
    if (!this.idle.includes(worker)) this.idle.push(worker);
    this.pump();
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
    this.noteActiveDone(entry);
    this.active.delete(worker);
    const jobStats = message.stats;
    if (jobStats && !(entry.job.kind === 'index' && entry.job.task)) {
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
      const error = workerJobError(this, message.error, context);
      if (message.meta?.key) {
        (error as Error & { fileMeta?: { key: string } }).fileMeta = { key: message.meta.key };
      }
      entry.reject(error);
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
    if (entry) this.noteActiveDone(entry);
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
   * Stop using workers in this lane for the rest of the process. Every queued
   * job rejects with an unavailable error; nothing moves back to the main
   * thread. Callers observe the failure and back off.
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
      this.noteActiveDone(entry);
      entry.reject(entry.cancelError ?? unavailableError(entry.job.kind));
    }
    this.activeByTier = emptyTierCounts();
    for (const queue of this.queues) {
      for (const entry of queue.splice(0)) {
        this.queuedCount -= 1;
        this.queuedByTier[entry.tier] = Math.max(0, this.queuedByTier[entry.tier] - 1);
        rejectUnavailable(entry, error);
      }
    }
    this.queuedCount = 0;
    this.queuedByTier = emptyTierCounts();
    for (const worker of workers) void worker.terminate();
  }

  cancel(match: (info: BackgroundJobInfo) => boolean): number {
    let canceled = 0;
    const error = new WorkerJobCanceledError();
    for (const queue of this.queues) {
      for (let index = queue.length - 1; index >= 0; index -= 1) {
        const entry = queue[index]!;
        if (!match(jobInfo(entry.job, entry.tier))) continue;
        queue.splice(index, 1);
        this.queuedCount -= 1;
        this.queuedByTier[entry.tier] = Math.max(0, this.queuedByTier[entry.tier] - 1);
        this.stats.canceled += 1;
        entry.reject(error);
        canceled += 1;
      }
    }
    for (const [worker, entry] of this.active) {
      if (entry.cancelError || !match(jobInfo(entry.job, entry.tier))) continue;
      entry.cancelError = error;
      canceled += 1;
      // Terminating triggers `exit` -> `drop`, which rejects the job with the
      // cancel error and replaces the worker without counting a failure.
      void worker.terminate();
    }
    if (canceled > 0) this.pump();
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
        this.queuedByTier[entry.tier] = Math.max(0, this.queuedByTier[entry.tier] - 1);
        entry.reject(entry.cancelError ?? error);
      }
    }
    this.queuedCount = 0;
    this.queuedByTier = emptyTierCounts();
    for (const [worker, entry] of this.active) {
      this.active.delete(worker);
      this.noteActiveDone(entry);
      entry.reject(entry.cancelError ?? error);
    }
    this.activeByTier = emptyTierCounts();
    await Promise.all(workers.map((worker) => worker.terminate()));
  }
}

function jobInfo(job: PoolJob, tier: JobTier): BackgroundJobInfo {
  if (job.kind === 'index' || job.kind === 'tail') {
    return { kind: job.kind, tier, sessionId: job.sessionId, file: job.file };
  }
  if (job.kind === 'costQuery') return { kind: 'cost', tier };
  return { kind: 'cost', tier, source: job.source, file: job.file.path };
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
  tier?: JobTier;
}): Promise<CostQueryResponse> {
  return costLane.submit<CostQueryResponse>({
    kind: 'costQuery',
    request: job.request,
    priority: job.priority !== false,
    ...(job.tier ? { tier: job.tier } : {}),
  });
}

export function scanInPool(
  source: string,
  file: SourceFileRef,
  options?: ParseOptions,
  tier?: JobTier,
): Promise<SourceBatch | null> {
  return costLane.submit<SourceBatch | null>({
    kind: 'cost',
    source,
    file,
    options,
    ...(tier ? { tier } : {}),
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
  /** Compatibility boolean: true maps to foreground, false/absent background. */
  priority?: boolean;
  /** Explicit scheduling tier; takes precedence over `priority`. */
  tier?: JobTier;
}): Promise<IndexPoolOutcome | null> {
  // A legacy caller that only knows the file format still gets the baseline
  // declaration rather than a mis-routed parser.
  const profile = job.profile ?? LEGACY_INDEX_PROFILE;
  return indexLane.submit<IndexPoolOutcome | null>({
    kind: 'index',
    file: job.file,
    sessionId: job.sessionId,
    collectText: job.collectText,
    wantTail: job.wantTail,
    profile,
    ...(job.priority !== undefined ? { priority: job.priority } : {}),
    ...(job.tier ? { tier: job.tier } : {}),
  });
}

/** Run one worker-side read-model task (full-tree scan, rollout parse). */
export function runReadModelTaskInPool<T>(
  task: string,
  payload: { threadId?: string; file?: string } = {},
  tier: JobTier = 'foreground',
): Promise<T> {
  return indexLane.submit<T>({
    kind: 'index',
    file: payload.file ?? '',
    sessionId: `task:${task}:${payload.threadId ?? ''}`,
    collectText: false,
    profile: LEGACY_INDEX_PROFILE,
    task,
    threadId: payload.threadId,
    tier,
  });
}

/**
 * Bounded newest-tail read in its own two-worker lane: interactive opens jump
 * queued background tail reads; callers cancel a stale full backfill for the
 * same session first. A lane failure rejects, never falls back to main-thread
 * parsing.
 */
export function boundedTailInPool(job: {
  file: string;
  sessionId: string;
  profile?: ReadModelProfile;
  /** Interaction opens jump the tail queue; background backfill stays in order. */
  priority?: boolean;
  tier?: JobTier;
}): Promise<import('../transcript/bounded-read.js').BoundedTailResult | null> {
  const profile = job.profile ?? LEGACY_INDEX_PROFILE;
  return tailLane.submit<import('../transcript/bounded-read.js').BoundedTailResult | null>({
    kind: 'tail',
    file: job.file,
    sessionId: job.sessionId,
    profile,
    priority: job.priority !== false,
    ...(job.tier ? { tier: job.tier } : {}),
  });
}

/** Capture the current file metadata snapshot in the tail worker lane. */
export function captureTranscriptMetaInPool(job: {
  file: string;
  sessionId: string;
  profile?: ReadModelProfile;
  tier?: JobTier;
}): Promise<import('../transcript/file-meta.js').FileMetaSnapshot | null> {
  const profile = job.profile ?? LEGACY_INDEX_PROFILE;
  return tailLane.submit<import('../transcript/file-meta.js').FileMetaSnapshot | null>({
    kind: 'tail',
    file: job.file,
    sessionId: job.sessionId,
    profile,
    tier: job.tier ?? 'interactive',
    priority: true,
    metaOnly: true,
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

/** Cancel every queued or running background-tier job. */
export function cancelBackgroundPassJobs(): number {
  return cancelBackgroundJobs((info) => info.tier === 'background' && (info.kind === 'index' || info.kind === 'tail'));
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
    activeByTier: { ...lane.activeByTier },
    queuedByTier: { ...lane.queuedByTier },
    backgroundLimit: lane.backgroundLimit,
    backgroundActive: lane.backgroundActive,
    backgroundDeferred: lane.backgroundDeferred,
    backgroundDeferredMs: lane.backgroundDeferredMs,
    backgroundWaitMs: lane.backgroundWaitMs,
    preemptedBackground: lane.preemptedBackground,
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

/** Stops every worker; later jobs reject instead of parsing on the main thread. */
export async function shutdownScanPool(): Promise<void> {
  await Promise.all([indexLane.shutdown(), costLane.shutdown(), tailLane.shutdown()]);
}
