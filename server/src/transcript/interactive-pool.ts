import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import type { SessionDetail, SessionSummary } from '@hermit/protocol';
import type { DetailPipelineResponse, DetailQueryInput, ParsedDetailBase } from './detail-pipeline.js';
import type { OutlineProjection } from './outline.js';
import type { TranscriptDynamicSnapshot } from './detail-merge.js';
import type { ExportJobOptions, ExportPrepareSnapshot } from './export-job.js';
import { turnDurationsDigest, type RecordedTurnDurations } from './turn-duration-overlay.js';
import {
  DEFAULT_DETAIL_CACHE_BYTES,
  MAX_INTERACTIVE_WORKERS,
  computeInteractiveCacheBudget,
  oversizedAllowanceForWorker,
  resolveDetailCacheBytes,
} from './interactive-budget.js';

export type InteractivePoolUnavailableReason =
  | 'unavailable'
  | 'timeout'
  | 'startup_failed'
  | 'restarted'
  | 'worker_failed'
  | 'closed';

/** Pool is disabled or has no healthy worker. Retryable, never falls back to main-thread parsing. */
export class InteractivePoolUnavailableError extends Error {
  readonly code = 'transcript_pool_unavailable';
  readonly retryable = true;
  readonly reason: InteractivePoolUnavailableReason;
  constructor(
    message = 'interactive transcript pool unavailable',
    reason: InteractivePoolUnavailableReason = 'unavailable',
  ) {
    super(message);
    this.name = 'InteractivePoolUnavailableError';
    this.reason = reason;
  }
}

export class InteractiveQueueFullError extends Error {
  readonly code = 'transcript_pool_busy';
  readonly retryable = true;
  constructor() {
    super('interactive transcript queue is full');
    this.name = 'InteractiveQueueFullError';
  }
}

export type InteractiveCancelReason = 'client' | 'session';

export class InteractiveCanceledError extends Error {
  readonly code = 'transcript_job_canceled';
  readonly retryable = true;
  readonly reason: InteractiveCancelReason;
  constructor(reason: InteractiveCancelReason = 'client') {
    super('transcript job canceled');
    this.name = 'InteractiveCanceledError';
    this.reason = reason;
  }
}

export class InteractiveJobError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'InteractiveJobError';
    this.code = code;
    this.retryable = code === 'transcript_changed' || code === 'error';
  }
}

export interface InteractivePoolOptions {
  workerCount?: number;
  maxQueuePerWorker?: number;
  maxActivePerWorker?: number;
  idleMs?: number;
  /** How long an idle cache-cleared worker stays warm before termination. */
  retireMs?: number;
  /** Number of idle workers kept warm (caches cleared) at the first idle stage. */
  keepWarmWorkers?: number;
  jobTimeoutMs?: number;
  /** Deadline for a spawned worker to report ready; a hung startup is recycled. */
  startupTimeoutMs?: number;
  /** Deadline a job may wait queued before it is failed without touching the worker. */
  queueTimeoutMs?: number;
  /** Backoff floor for repeated worker startup/crash failures (exponential, capped at 30s). */
  spawnBackoffMs?: number;
  /** Deterministic routing seam; production uses a stable session hash. */
  route?: (sessionId: string) => number;
  workerModule?: URL;
  maxHeapMb?: number;
  /** Concurrent full-detail stream responses across the pool. */
  maxStreams?: number;
}

export interface InteractiveJobStats {
  count: number;
  totalMs: number;
  maxMs: number;
  canceled: number;
  failures: number;
  peakHeapUsedMB: number;
  peakRssMB: number;
  cacheEntries: number;
  cacheBytes: number;
  compactEntries: number;
  compactBytes: number;
  oversizedCompact: number;
}

export interface InteractivePoolStats {
  disabled: boolean;
  configuredWorkers: number;
  workers: number;
  active: number;
  queued: number;
  maxQueue: number;
  jobs: InteractiveJobStats;
  workerHeapMB: number[];
  /** Legal upper bound of queued jobs across all workers. */
  maxQueued: number;
  streamsActive: number;
  streamsQueued: number;
  maxStreams: number;
  streamHighWaterBytes: number;
  streamBytesTotal: number;
  streamCount: number;
  /** Worker lifecycle observability: startup latency, cold/hot requests, waits. */
  workerSpawns: number;
  workerSpawnFailures: number;
  workerSpawnBackoffs: number;
  workerCrashBackoffs: number;
  workerSpawnMsLast: number;
  workerSpawnMsMax: number;
  workerSpawnMsTotal: number;
  workerColdRequests: number;
  workerHotRequests: number;
  workerRequestWaitMsTotal: number;
  workerRequestWaitMsMax: number;
  workerTimeouts: number;
  workerStartupTimeouts: number;
  workerQueueTimeouts: number;
  workerRestarts: number;
}

interface JobRequest {
  kind: string;
  sessionId: string;
  generation: number;
  file?: string | null;
  backend?: string | null;
  query?: DetailQueryInput;
  snapshot?: TranscriptDynamicSnapshot;
  emptyBase?: ParsedDetailBase | null;
  includeSubagents?: boolean;
  turnDurations?: RecordedTurnDurations;
  displayTitle?: string;
  etag?: string;
  nativeGoalControl?: boolean;
  line?: number;
  agentId?: string;
  ownerStartedAt?: string | null;
  liveAgentIds?: string[];
  turnId?: string;
  filePath?: string | null;
  ownedAgentId?: string | null;
  upToMessageId?: string;
  turnUuid?: string;
  controlForkPlan?: {
    allowFull: boolean;
    liveTasks: Array<{ taskId: string; turnId?: string }>;
    forceFull?: boolean;
  };
  controlForkVerify?: import('../agent/control-fork.js').ControlForkVerifyExpected;
  export?: ExportJobOptions;
}

export interface DetailStreamMeta {
  etag: string;
  bytes: number;
  chars: number;
  filename?: string;
  contentType?: string;
}

export interface DetailStreamHandlers {
  /** Return `{ gzip }` to start the body, or null to skip (304). */
  onMeta: (meta: DetailStreamMeta) => Promise<{ gzip: boolean } | null>;
  onChunk: (chunk: Buffer) => Promise<void>;
}

interface JobSubscriber {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

interface PendingJob {
  id: number;
  req: JobRequest;
  key: string;
  subscribers: Set<JobSubscriber>;
  timer: NodeJS.Timeout | null;
  settled: boolean;
  enqueuedAt: number;
  startedAt?: number;
  cold: boolean;
  stream?: {
    handlers: DetailStreamHandlers;
    chain: Promise<void>;
    skip: boolean;
  };
}

interface SlotCacheStats {
  cacheEntries: number;
  cacheBytes: number;
  compactEntries: number;
  compactBytes: number;
  oversizedCompact: number;
}

const EMPTY_SLOT_CACHE: SlotCacheStats = {
  cacheEntries: 0,
  cacheBytes: 0,
  compactEntries: 0,
  compactBytes: 0,
  oversizedCompact: 0,
};

interface StreamWaiter {
  sessionId: string;
  resolve: () => void;
  reject: (error: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

interface Slot {
  index: number;
  worker: Worker | null;
  ready: boolean;
  idleTimer: NodeJS.Timeout | null;
  retireTimer: NodeJS.Timeout | null;
  backoffTimer: NodeJS.Timeout | null;
  startupTimer: NodeJS.Timeout | null;
  queue: PendingJob[];
  active: Map<number, PendingJob>;
  dedupe: Map<string, PendingJob>;
  cache: SlotCacheStats;
  peakHeapMB: number;
  peakRssMB: number;
  lastUsed: number;
  spawnStartedAt: number;
  startupFailures: number;
  crashFailures: number;
  nextSpawnAt: number;
  cooldownReason: 'crash' | 'startup' | null;
  cacheCleared: boolean;
}

interface WorkerStatsPayload {
  ms?: number;
  heapUsedMB?: number;
  rssMB?: number;
  peakHeapUsedMB?: number;
  peakRssMB?: number;
  cache?: {
    transcript?: { bytes?: number; entries?: number };
    compact?: { bytes?: number; entries?: number; oversized?: number };
    detail?: { bytes?: number; entries?: number };
  };
}

interface WorkerReply {
  type: 'ready' | 'result' | 'stats' | 'stream_meta' | 'stream_chunk' | 'stream_end';
  id?: number;
  ok?: boolean;
  data?: unknown;
  error?: string;
  code?: string;
  etag?: string;
  bytes?: number;
  chars?: number;
  filename?: string;
  contentType?: string;
  heapUsedMB?: number;
  rssMB?: number;
  peakHeapUsedMB?: number;
  peakRssMB?: number;
  cache?: WorkerStatsPayload['cache'];
  stats?: WorkerStatsPayload;
}

const MAX_STARTUP_BACKOFF_MS = 30_000;

function defaultWorkerCount(): number {
  const configured = Number(process.env.HERMIT_INTERACTIVE_WORKERS);
  if (Number.isFinite(configured) && configured > 0) {
    return Math.max(1, Math.min(MAX_INTERACTIVE_WORKERS, Math.trunc(configured)));
  }
  // Two isolates cover concurrent detail reads without keeping four full
  // parser/export heaps resident; deployments can request up to four.
  return Math.min(MAX_INTERACTIVE_WORKERS, 2);
}

function contentKey(prefix: string, value: unknown): string {
  return `${prefix}:${createHash('sha1').update(JSON.stringify(value)).digest('hex')}`;
}

function defaultRoute(sessionId: string, count: number): number {
  let hash = 2166136261;
  for (let i = 0; i < sessionId.length; i += 1) {
    hash ^= sessionId.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) % count;
}

/**
 * Interactive transcript worker pool.
 *
 * Separate from the read-model/cost worker pools and the SQLite store worker:
 * interactive detail reads get their own sessions and bounded queues. Workers
 * are spawned lazily (at most the configured count), route by session id for
 * cache affinity, reclaim after idle, and are rebuilt after a timeout/crash.
 * Cancellation is generation-based: a switched session/closed connection bumps
 * the session generation, cancels queued and in-flight jobs, and late results
 * for that generation are dropped.
 */
export class InteractivePool {
  private readonly size: number;
  private readonly maxQueue: number;
  private readonly maxActive: number;
  private readonly idleMs: number;
  private readonly retireMs: number;
  private readonly keepWarm: number;
  private readonly jobTimeoutMs: number;
  private readonly startupTimeoutMs: number;
  private readonly queueTimeoutMs: number;
  private readonly spawnBackoffMs: number;
  private readonly route: (sessionId: string) => number;
  private readonly workerModule: URL;
  private readonly slots: Slot[];
  private readonly generations = new Map<string, number>();
  private nextJobId = 1;
  private disabled = process.env.HERMIT_INTERACTIVE_POOL_DISABLED === '1';
  private closed = false;
  private readonly maxStreams: number;
  private streamsActive = 0;
  private readonly streamWaiters: StreamWaiter[] = [];
  private streamPendingBytes = 0;
  private streamHighWaterBytes = 0;
  private streamBytesTotal = 0;
  private streamCount = 0;
  private workerSpawns = 0;
  private workerSpawnFailures = 0;
  private workerSpawnBackoffs = 0;
  private workerCrashBackoffs = 0;
  private workerSpawnMsLast = 0;
  private workerSpawnMsMax = 0;
  private workerSpawnMsTotal = 0;
  private workerColdRequests = 0;
  private workerHotRequests = 0;
  private workerRequestWaitMsTotal = 0;
  private workerRequestWaitMsMax = 0;
  private workerTimeouts = 0;
  private workerStartupTimeouts = 0;
  private workerQueueTimeouts = 0;
  private workerRestarts = 0;
  private readonly stats: InteractiveJobStats = {
    count: 0,
    totalMs: 0,
    maxMs: 0,
    canceled: 0,
    failures: 0,
    peakHeapUsedMB: 0,
    peakRssMB: 0,
    cacheEntries: 0,
    cacheBytes: 0,
    compactEntries: 0,
    compactBytes: 0,
    oversizedCompact: 0,
  };

  constructor(options: InteractivePoolOptions = {}) {
    this.size = Math.max(1, Math.min(MAX_INTERACTIVE_WORKERS, options.workerCount ?? defaultWorkerCount()));
    this.maxQueue = Math.max(1, options.maxQueuePerWorker ?? 64);
    this.maxActive = Math.max(1, options.maxActivePerWorker ?? 2);
    this.idleMs = Math.max(0, options.idleMs ?? (Number(process.env.HERMIT_INTERACTIVE_IDLE_MS) || 30_000));
    this.retireMs = Math.max(
      this.idleMs,
      options.retireMs ?? (Number(process.env.HERMIT_INTERACTIVE_RETIRE_MS) || 10 * 60_000),
    );
    const envKeepWarm = process.env.HERMIT_INTERACTIVE_KEEP_WARM;
    const keepWarm = options.keepWarmWorkers ?? (envKeepWarm !== undefined ? Number(envKeepWarm) : 1);
    this.keepWarm = Number.isFinite(keepWarm) ? Math.max(0, Math.trunc(keepWarm)) : 1;
    this.jobTimeoutMs = Math.max(100, options.jobTimeoutMs ?? 60_000);
    this.startupTimeoutMs = Math.max(100, options.startupTimeoutMs ?? 15_000);
    // A queued job may legitimately wait through one active-job timeout plus
    // the replacement worker's startup before its own deadline fires.
    this.queueTimeoutMs = Math.max(100, options.queueTimeoutMs ?? this.jobTimeoutMs * 2);
    this.spawnBackoffMs = Math.max(10, options.spawnBackoffMs ?? 200);
    this.maxStreams = Math.max(1, options.maxStreams ?? (Number(process.env.HERMIT_INTERACTIVE_STREAMS) || 2));
    const injected = options.route;
    this.route = injected
      ? (sessionId) => Math.abs(Math.trunc(injected(sessionId))) % this.size
      : (sessionId) => defaultRoute(sessionId, this.size);
    this.workerModule = options.workerModule ?? new URL('./interactive-worker.mjs', import.meta.url);
    this.slots = Array.from({ length: this.size }, (_, index) => ({
      index,
      worker: null,
      ready: false,
      idleTimer: null,
      retireTimer: null,
      backoffTimer: null,
      startupTimer: null,
      queue: [],
      active: new Map(),
      dedupe: new Map(),
      cache: { ...EMPTY_SLOT_CACHE },
      peakHeapMB: 0,
      peakRssMB: 0,
      lastUsed: 0,
      spawnStartedAt: 0,
      startupFailures: 0,
      crashFailures: 0,
      nextSpawnAt: 0,
      cooldownReason: null,
      cacheCleared: false,
    }));
  }

  get configuredWorkers(): number {
    return this.size;
  }

  get poolDisabled(): boolean {
    return this.disabled;
  }

  private clearSlotTimers(slot: Slot, keepBackoff = false): void {
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer);
      slot.idleTimer = null;
    }
    if (slot.retireTimer) {
      clearTimeout(slot.retireTimer);
      slot.retireTimer = null;
    }
    if (slot.startupTimer) {
      clearTimeout(slot.startupTimer);
      slot.startupTimer = null;
    }
    if (!keepBackoff && slot.backoffTimer) {
      clearTimeout(slot.backoffTimer);
      slot.backoffTimer = null;
    }
  }

  private spawn(slot: Slot): Worker {
    if (this.disabled) throw new InteractivePoolUnavailableError();
    if (this.closed) throw new InteractivePoolUnavailableError('interactive transcript pool closed', 'closed');
    const cacheBudget = computeInteractiveCacheBudget(resolveDetailCacheBytes(), this.size);
    const worker = new Worker(this.workerModule, {
      env: {
        ...process.env,
        DETAIL_CACHE_BYTES: process.env.DETAIL_CACHE_BYTES ?? String(DEFAULT_DETAIL_CACHE_BYTES),
        HERMIT_INTERACTIVE_WORKERS: String(this.size),
        HERMIT_INTERACTIVE_CACHE_SHARE_BYTES: String(cacheBudget.normalShareBytes),
        HERMIT_INTERACTIVE_CACHE_OVERSIZED_BYTES: String(oversizedAllowanceForWorker(slot.index, cacheBudget)),
        HERMIT_INTERACTIVE_WORKER_INDEX: String(slot.index),
      },
      resourceLimits: {
        maxOldGenerationSizeMb: Number(process.env.HERMIT_PARSE_WORKER_OLD_GEN_MB) || 384,
        maxYoungGenerationSizeMb: Number(process.env.HERMIT_PARSE_WORKER_YOUNG_GEN_MB) || 8,
      },
    });
    worker.unref();
    slot.worker = worker;
    slot.ready = false;
    slot.spawnStartedAt = performance.now();
    slot.cacheCleared = false;
    if (slot.backoffTimer) {
      clearTimeout(slot.backoffTimer);
      slot.backoffTimer = null;
    }
    worker.on('message', (message: WorkerReply) => this.onMessage(slot, worker, message));
    worker.on('error', (error) => this.onWorkerFailure(slot, worker, error));
    worker.on('exit', (code) => {
      if (slot.worker !== worker) return;
      this.onWorkerFailure(slot, worker, new Error(`interactive worker exited (${code})`));
    });
    if (slot.startupTimer) clearTimeout(slot.startupTimer);
    const startupTimer = setTimeout(() => this.onStartupTimeout(slot, worker), this.startupTimeoutMs);
    startupTimer.unref?.();
    slot.startupTimer = startupTimer;
    return worker;
  }

  private onStartupTimeout(slot: Slot, worker: Worker): void {
    slot.startupTimer = null;
    if (this.closed || slot.worker !== worker || slot.ready) return;
    this.workerStartupTimeouts += 1;
    // Detach before terminating so the exit event cannot re-enter failure
    // handling; the worker never became healthy, so its slot backs off.
    slot.worker = null;
    slot.ready = false;
    slot.cache = { ...EMPTY_SLOT_CACHE };
    slot.cacheCleared = false;
    slot.spawnStartedAt = 0;
    this.clearSlotTimers(slot, true);
    try {
      void worker.terminate();
    } catch {
      /* already gone */
    }
    this.onStartupFailure(slot, new Error(`interactive worker did not become ready within ${this.startupTimeoutMs}ms`));
  }

  private ensureSpawn(slot: Slot): void {
    if (this.closed || this.disabled || slot.worker) return;
    if (Date.now() < slot.nextSpawnAt) return;
    try {
      this.spawn(slot);
    } catch (error) {
      this.onStartupFailure(slot, error instanceof Error ? error : new Error(String(error)));
    }
  }

  private onStartupFailure(slot: Slot, error: Error): void {
    this.workerSpawnFailures += 1;
    slot.startupFailures += 1;
    slot.worker = null;
    slot.ready = false;
    slot.cache = { ...EMPTY_SLOT_CACHE };
    slot.cacheCleared = false;
    slot.spawnStartedAt = 0;
    if (slot.startupTimer) {
      clearTimeout(slot.startupTimer);
      slot.startupTimer = null;
    }
    const delay = Math.min(
      MAX_STARTUP_BACKOFF_MS,
      this.spawnBackoffMs * 2 ** Math.min(10, Math.max(0, slot.startupFailures - 1)),
    );
    slot.nextSpawnAt = Date.now() + delay;
    slot.cooldownReason = 'startup';
    this.workerSpawnBackoffs += 1;
    const failure = new InteractivePoolUnavailableError(
      `interactive worker failed to start: ${error.message}`,
      'startup_failed',
    );
    const queued = slot.queue.splice(0);
    for (const job of queued) this.finishJob(job, false, failure);
    if (this.closed) return;
    this.scheduleRespawn(slot, delay);
  }

  private failActiveJobs(slot: Slot, error: Error): void {
    const jobs = [...slot.active.values()];
    slot.active.clear();
    for (const job of jobs) this.finishJob(job, false, error);
  }

  private onWorkerFailure(slot: Slot, worker: Worker, error: Error): void {
    if (slot.worker !== worker) return;
    const wasReady = slot.ready;
    slot.worker = null;
    slot.ready = false;
    slot.cache = { ...EMPTY_SLOT_CACHE };
    slot.cacheCleared = false;
    this.clearSlotTimers(slot, true);
    try {
      void worker.terminate();
    } catch {
      /* already gone */
    }
    if (!wasReady) {
      // Startup failures count into an exponential backoff; never disable the
      // pool permanently, so a cooldown probe can recover.
      this.onStartupFailure(slot, error);
      return;
    }
    this.workerRestarts += 1;
    // Ready workers that crash repeatedly get exponential respawn backoff so a
    // corrupt/poisoned worker cannot spin up in a tight loop. The counter only
    // resets after a job succeeds, never merely on `ready`.
    slot.crashFailures += 1;
    const delay = Math.min(
      MAX_STARTUP_BACKOFF_MS,
      this.spawnBackoffMs * 2 ** Math.min(10, Math.max(0, slot.crashFailures - 1)),
    );
    slot.nextSpawnAt = Date.now() + delay;
    slot.cooldownReason = 'crash';
    this.workerCrashBackoffs += 1;
    const errorToReject = new InteractivePoolUnavailableError(error.message, 'worker_failed');
    this.failActiveJobs(slot, errorToReject);
    // Queued jobs never ran; keep them queued for the delayed replacement
    // worker instead of reporting a duplicate/false failure.
    if (slot.queue.length > 0 && !this.closed) this.scheduleRespawn(slot, delay);
  }

  private scheduleRespawn(slot: Slot, delay: number): void {
    if (this.closed || this.disabled) return;
    if (slot.backoffTimer) {
      clearTimeout(slot.backoffTimer);
      slot.backoffTimer = null;
    }
    const timer = setTimeout(() => {
      slot.backoffTimer = null;
      if (this.closed || this.disabled || slot.worker) return;
      // Timers can fire a millisecond before Date.now() reaches the deadline
      // (clock granularity/rounding). Re-arm for the remaining time instead of
      // letting ensureSpawn decline and stranding queued jobs until timeout.
      const remaining = slot.nextSpawnAt - Date.now();
      if (remaining > 0) {
        this.scheduleRespawn(slot, remaining);
        return;
      }
      slot.nextSpawnAt = 0;
      this.ensureSpawn(slot);
    }, delay);
    timer.unref?.();
    slot.backoffTimer = timer;
  }

  private updateSlotStats(slot: Slot, stats: WorkerStatsPayload): void {
    const heap = stats.heapUsedMB ?? 0;
    const peakHeap = stats.peakHeapUsedMB ?? heap;
    const rss = stats.rssMB ?? 0;
    const peakRss = stats.peakRssMB ?? rss;
    slot.peakHeapMB = Math.max(slot.peakHeapMB, peakHeap);
    slot.peakRssMB = Math.max(slot.peakRssMB, peakRss);
    this.stats.peakHeapUsedMB = Math.max(this.stats.peakHeapUsedMB, peakHeap, heap);
    this.stats.peakRssMB = Math.max(this.stats.peakRssMB, peakRss, rss);
    const cache = stats.cache;
    if (cache) {
      // Transcript and compact share one budget; detail entries are aliases
      // over transcript entries and must not be counted twice.
      slot.cache = {
        cacheEntries: (cache.transcript?.entries ?? 0) + (cache.compact?.entries ?? 0),
        cacheBytes: (cache.transcript?.bytes ?? 0) + (cache.compact?.bytes ?? 0),
        compactEntries: cache.compact?.entries ?? 0,
        compactBytes: cache.compact?.bytes ?? 0,
        oversizedCompact: cache.compact?.oversized ?? 0,
      };
    }
  }

  private onMessage(slot: Slot, worker: Worker, message: WorkerReply): void {
    // Messages from a terminated or replaced worker must not mutate the slot
    // (late stats heartbeats, stale ready signals, or old job replies).
    if (slot.worker !== worker) return;
    if (message.type === 'ready') {
      slot.ready = true;
      slot.startupFailures = 0;
      slot.nextSpawnAt = 0;
      slot.cooldownReason = null;
      if (slot.startupTimer) {
        clearTimeout(slot.startupTimer);
        slot.startupTimer = null;
      }
      slot.cacheCleared = false;
      if (slot.backoffTimer) {
        clearTimeout(slot.backoffTimer);
        slot.backoffTimer = null;
      }
      if (slot.spawnStartedAt > 0) {
        const spawnMs = Math.max(0, performance.now() - slot.spawnStartedAt);
        slot.spawnStartedAt = 0;
        this.workerSpawns += 1;
        this.workerSpawnMsLast = spawnMs;
        this.workerSpawnMsMax = Math.max(this.workerSpawnMsMax, spawnMs);
        this.workerSpawnMsTotal += spawnMs;
      }
      this.pump(slot);
      if (slot.active.size === 0 && slot.queue.length === 0) this.scheduleIdle(slot);
      return;
    }
    if (message.type === 'stats') {
      this.updateSlotStats(slot, {
        heapUsedMB: message.heapUsedMB,
        rssMB: message.rssMB,
        peakHeapUsedMB: message.peakHeapUsedMB,
        peakRssMB: message.peakRssMB,
        ...(slot.cacheCleared ? {} : { cache: message.cache }),
      });
      return;
    }
    if (message.id === undefined) return;
    if (message.type === 'stream_meta' || message.type === 'stream_chunk' || message.type === 'stream_end') {
      const streamJob = slot.active.get(message.id);
      if (!streamJob?.stream) return;
      const reply = message;
      const stream = streamJob.stream;
      stream.chain = stream.chain
        .then(() => this.handleStreamMessage(slot, streamJob, reply))
        .catch((error: unknown) => {
          stream.skip = true;
          try {
            slot.worker?.postMessage({ type: 'cancel', id: streamJob.id });
          } catch {
            /* worker gone */
          }
          if (slot.active.has(streamJob.id)) slot.active.delete(streamJob.id);
          this.finishJob(streamJob, false, error instanceof Error ? error : new Error(String(error)));
          this.pump(slot);
          this.scheduleIdle(slot);
        });
      return;
    }
    if (message.type !== 'result') return;
    const job = slot.active.get(message.id);
    if (!job) return;
    const reply = message;
    if (reply.stats) {
      const ms = reply.stats.ms ?? 0;
      this.stats.count += 1;
      this.stats.totalMs += ms;
      this.stats.maxMs = Math.max(this.stats.maxMs, ms);
      this.updateSlotStats(slot, reply.stats);
    }
    if (job.settled) {
      slot.active.delete(job.id);
      this.pump(slot);
      this.scheduleIdle(slot);
      return;
    }
    if (reply.ok) {
      slot.crashFailures = 0;
      this.finishJob(job, true, reply.data);
    } else if (reply.code === 'canceled') {
      this.stats.canceled += 1;
      this.finishJob(job, false, new InteractiveCanceledError());
    } else {
      this.stats.failures += 1;
      this.finishJob(
        job,
        false,
        new InteractiveJobError(reply.code ?? 'error', reply.error ?? 'interactive job failed'),
      );
    }
    slot.active.delete(job.id);
    slot.lastUsed = Date.now();
    slot.cacheCleared = false;
    this.pump(slot);
    this.scheduleIdle(slot);
  }

  private async handleStreamMessage(slot: Slot, job: PendingJob, message: WorkerReply): Promise<void> {
    const stream = job.stream;
    if (!stream || stream.skip || job.settled) return;
    if (message.type === 'stream_end') {
      slot.crashFailures = 0;
      return;
    }
    if (message.type === 'stream_meta') {
      const decision = await stream.handlers.onMeta({
        etag: message.etag ?? '',
        bytes: message.bytes ?? 0,
        chars: message.chars ?? 0,
        ...(message.filename !== undefined ? { filename: message.filename } : {}),
        ...(message.contentType !== undefined ? { contentType: message.contentType } : {}),
      });
      if (job.settled || stream.skip) return;
      if (decision === null) {
        // A 304 needs no worker reply: release the slot immediately and let the
        // worker drop its late canceled result.
        stream.skip = true;
        try {
          slot.worker?.postMessage({ type: 'cancel', id: job.id });
        } catch {
          /* worker gone */
        }
        slot.active.delete(job.id);
        this.finishJob(job, true, null);
        this.pump(slot);
        this.scheduleIdle(slot);
        return;
      }
      slot.worker?.postMessage({ type: 'stream_begin', id: job.id, gzip: decision.gzip === true });
      return;
    }
    if (message.type === 'stream_chunk') {
      const chunk = Buffer.from(message.data as Uint8Array);
      this.streamPendingBytes += chunk.length;
      if (this.streamPendingBytes > this.streamHighWaterBytes) this.streamHighWaterBytes = this.streamPendingBytes;
      this.streamBytesTotal += chunk.length;
      try {
        await stream.handlers.onChunk(chunk);
      } finally {
        this.streamPendingBytes = Math.max(0, this.streamPendingBytes - chunk.length);
      }
      if (job.settled || stream.skip) return;
      slot.worker?.postMessage({ type: 'stream_ack', id: job.id });
    }
  }

  private finishJob(job: PendingJob, ok: boolean, value: unknown): void {
    if (job.settled) return;
    job.settled = true;
    if (job.timer) {
      clearTimeout(job.timer);
      job.timer = null;
    }
    const slot = this.slots[this.route(job.req.sessionId)];
    if (job.key && slot && slot.dedupe.get(job.key) === job) slot.dedupe.delete(job.key);
    for (const subscriber of job.subscribers) {
      if (subscriber.signal && subscriber.onAbort) {
        subscriber.signal.removeEventListener('abort', subscriber.onAbort);
        subscriber.onAbort = undefined;
      }
      if (ok) subscriber.resolve(value);
      else subscriber.reject(value as Error);
    }
    job.subscribers.clear();
  }

  private scheduleIdle(slot: Slot): void {
    if (this.closed) return;
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer);
      slot.idleTimer = null;
    }
    if (slot.retireTimer) {
      clearTimeout(slot.retireTimer);
      slot.retireTimer = null;
    }
    if (slot.active.size > 0 || slot.queue.length > 0 || !slot.worker) return;
    const due = Math.max(0, slot.lastUsed + this.idleMs - Date.now());
    const timer = setTimeout(() => {
      slot.idleTimer = null;
      if (this.closed) return;
      this.reclaimIdle();
    }, due);
    timer.unref?.();
    slot.idleTimer = timer;
  }

  private terminateIdleSlot(slot: Slot): void {
    this.clearSlotTimers(slot);
    const worker = slot.worker;
    slot.worker = null;
    slot.ready = false;
    slot.cache = { ...EMPTY_SLOT_CACHE };
    slot.cacheCleared = false;
    slot.spawnStartedAt = 0;
    if (!worker) return;
    try {
      void worker.terminate();
    } catch {
      /* already gone */
    }
  }

  private reclaimIdle(): void {
    if (this.closed) return;
    const now = Date.now();
    const idle = this.slots.filter(
      (slot) =>
        slot.worker !== null &&
        slot.ready &&
        slot.active.size === 0 &&
        slot.queue.length === 0 &&
        now - slot.lastUsed >= this.idleMs - 1,
    );
    for (const slot of this.slots) {
      if (
        slot.worker &&
        slot.ready &&
        slot.active.size === 0 &&
        slot.queue.length === 0 &&
        !slot.idleTimer &&
        !slot.retireTimer &&
        now - slot.lastUsed < this.idleMs - 1
      ) {
        this.scheduleIdle(slot);
      }
    }
    if (idle.length === 0) return;
    // Global LRU policy: keep at most `keepWarm` most recently used idle
    // workers warm (caches cleared); a kept worker retires at lastUsed +
    // retireMs, possibly earlier if a more recently used worker becomes idle
    // and evicts it from the warm set.
    idle.sort((a, b) => b.lastUsed - a.lastUsed || a.index - b.index);
    const keep = new Set(idle.slice(0, this.keepWarm));
    for (const slot of idle) {
      if (!keep.has(slot)) {
        this.terminateIdleSlot(slot);
        continue;
      }
      if (slot.idleTimer) {
        clearTimeout(slot.idleTimer);
        slot.idleTimer = null;
      }
      // First stage keeps the isolate warm but drops its parse/export caches.
      if (!slot.cacheCleared) {
        try {
          slot.worker?.postMessage({ type: 'clear_caches' });
        } catch {
          /* worker gone */
        }
        slot.cache = { ...EMPTY_SLOT_CACHE };
        slot.cacheCleared = true;
      }
      if (slot.retireTimer) continue;
      const due = Math.max(0, slot.lastUsed + this.retireMs - now);
      const timer = setTimeout(() => {
        slot.retireTimer = null;
        if (this.closed) return;
        if (slot.active.size > 0 || slot.queue.length > 0 || !slot.worker || !slot.ready) return;
        if (Date.now() - slot.lastUsed < this.retireMs) {
          this.scheduleIdle(slot);
          return;
        }
        this.terminateIdleSlot(slot);
      }, due);
      timer.unref?.();
      slot.retireTimer = timer;
    }
  }

  /** Spawn up to `count` workers ahead of traffic after server startup. */
  prewarm(count = 1): void {
    if (this.disabled || this.closed) return;
    let remaining = Math.max(0, Math.floor(count));
    for (const slot of this.slots) {
      if (remaining <= 0) break;
      if (slot.worker) continue;
      if (Date.now() < slot.nextSpawnAt) continue;
      slot.lastUsed = Date.now();
      this.ensureSpawn(slot);
      if (slot.worker) remaining -= 1;
    }
  }

  private pump(slot: Slot): void {
    if (!slot.worker || !slot.ready || this.disabled) {
      if (this.disabled) {
        const jobs = slot.queue.splice(0);
        for (const job of jobs) this.finishJob(job, false, new InteractivePoolUnavailableError());
      }
      return;
    }
    while (slot.queue.length > 0 && slot.active.size < this.maxActive) {
      const job = slot.queue.shift()!;
      if (job.settled) continue;
      slot.active.set(job.id, job);
      slot.cacheCleared = false;
      job.startedAt = performance.now();
      if (job.timer) {
        clearTimeout(job.timer);
        job.timer = null;
      }
      job.timer = setTimeout(() => this.onJobTimeout(slot, job), this.jobTimeoutMs);
      job.timer.unref?.();
      const waitMs = Math.max(0, job.startedAt - job.enqueuedAt);
      this.workerRequestWaitMsTotal += waitMs;
      this.workerRequestWaitMsMax = Math.max(this.workerRequestWaitMsMax, waitMs);
      try {
        slot.worker.postMessage({ type: 'run', id: job.id, ...job.req });
      } catch (error) {
        slot.active.delete(job.id);
        this.finishJob(
          job,
          false,
          new InteractiveJobError('transcript_worker_failed', error instanceof Error ? error.message : String(error)),
        );
      }
    }
  }

  private attachSubscriber<T>(job: PendingJob, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (job.settled) {
        reject(new InteractiveCanceledError());
        return;
      }
      if (signal?.aborted) {
        reject(new InteractiveCanceledError());
        return;
      }
      const subscriber: JobSubscriber = {
        resolve: resolve as (value: unknown) => void,
        reject,
        ...(signal ? { signal } : {}),
      };
      if (signal) {
        const onAbort = (): void => {
          if (job.settled || !job.subscribers.has(subscriber)) return;
          job.subscribers.delete(subscriber);
          signal.removeEventListener('abort', onAbort);
          subscriber.onAbort = undefined;
          reject(new InteractiveCanceledError());
          if (job.subscribers.size === 0) this.cancelUnderlying(job);
        };
        subscriber.onAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }
      job.subscribers.add(subscriber);
    });
  }

  private cancelUnderlying(job: PendingJob): void {
    if (job.settled) return;
    this.stats.canceled += 1;
    const slot = this.slots[this.route(job.req.sessionId)];
    if (slot?.active.has(job.id)) {
      slot.active.delete(job.id);
      try {
        slot.worker?.postMessage({ type: 'cancel', id: job.id });
      } catch {
        /* worker gone */
      }
    } else if (slot) {
      const at = slot.queue.indexOf(job);
      if (at >= 0) slot.queue.splice(at, 1);
    }
    this.finishJob(job, false, new InteractiveCanceledError());
    if (slot) {
      this.pump(slot);
      this.scheduleIdle(slot);
    }
  }

  private onJobTimeout(slot: Slot, job: PendingJob): void {
    if (job.settled) return;
    this.workerTimeouts += 1;
    this.stats.failures += 1;
    const timeoutError = new InteractivePoolUnavailableError('interactive job timed out', 'timeout');
    const queuedAt = slot.queue.indexOf(job);
    if (queuedAt >= 0) {
      slot.queue.splice(queuedAt, 1);
      this.workerQueueTimeouts += 1;
      this.finishJob(job, false, timeoutError);
      this.scheduleIdle(slot);
      return;
    }
    if (!slot.active.has(job.id)) {
      this.finishJob(job, false, timeoutError);
      return;
    }
    slot.active.delete(job.id);
    this.finishJob(job, false, timeoutError);
    const worker = slot.worker;
    if (!worker) {
      this.pump(slot);
      this.scheduleIdle(slot);
      return;
    }
    // A timed-out job may be stuck in CPU work: replace only this worker.
    // Sibling active jobs fail retryably; queued jobs stay queued for the
    // replacement worker instead of being dropped or double-run.
    slot.worker = null;
    slot.ready = false;
    slot.cache = { ...EMPTY_SLOT_CACHE };
    slot.cacheCleared = false;
    slot.spawnStartedAt = 0;
    this.clearSlotTimers(slot, true);
    try {
      void worker.terminate();
    } catch {
      /* already gone */
    }
    this.workerRestarts += 1;
    this.failActiveJobs(
      slot,
      new InteractivePoolUnavailableError('interactive worker restarted after job timeout', 'restarted'),
    );
    if (slot.queue.length > 0 && !this.closed) {
      slot.nextSpawnAt = 0;
      this.ensureSpawn(slot);
    }
  }

  private request<T>(
    req: Omit<JobRequest, 'generation'>,
    options: { dedupeKey?: string; signal?: AbortSignal; stream?: DetailStreamHandlers } = {},
  ): Promise<T> {
    if (this.disabled) return Promise.reject(new InteractivePoolUnavailableError());
    if (this.closed)
      return Promise.reject(new InteractivePoolUnavailableError('interactive transcript pool closed', 'closed'));
    const index = this.route(req.sessionId);
    const slot = this.slots[index]!;
    const key = options.dedupeKey ?? '';
    if (key) {
      const existing = slot.dedupe.get(key);
      if (existing && !existing.settled) return this.attachSubscriber<T>(existing, options.signal);
    }
    if (slot.queue.length >= this.maxQueue) return Promise.reject(new InteractiveQueueFullError());
    if (options.signal?.aborted) return Promise.reject(new InteractiveCanceledError());
    if (!slot.worker && Date.now() < slot.nextSpawnAt) {
      const crashCooldown = slot.cooldownReason === 'crash';
      return Promise.reject(
        new InteractivePoolUnavailableError(
          crashCooldown
            ? 'interactive worker is cooling down after a crash'
            : 'interactive worker is cooling down after a startup failure',
          crashCooldown ? 'restarted' : 'startup_failed',
        ),
      );
    }
    if (!slot.worker || !slot.ready) this.workerColdRequests += 1;
    else this.workerHotRequests += 1;
    const generation = this.generations.get(req.sessionId) ?? 0;
    const fullReq: JobRequest = { ...req, generation };
    const id = this.nextJobId++;
    const job: PendingJob = {
      id,
      req: fullReq,
      key,
      subscribers: new Set(),
      timer: null,
      settled: false,
      enqueuedAt: performance.now(),
      cold: !slot.worker || !slot.ready,
      ...(options.stream ? { stream: { handlers: options.stream, chain: Promise.resolve(), skip: false } } : {}),
    };
    if (key) slot.dedupe.set(key, job);
    const promise = this.attachSubscriber<T>(job, options.signal);
    slot.queue.push(job);
    slot.lastUsed = Date.now();
    // Every queued job carries a bounded wait deadline: a worker that never
    // becomes ready is recycled by its startup timeout, and a healthy but busy
    // worker fails only the stale queued job instead of hanging forever.
    job.timer = setTimeout(() => this.onJobTimeout(slot, job), this.queueTimeoutMs);
    job.timer.unref?.();
    if (slot.idleTimer) {
      clearTimeout(slot.idleTimer);
      slot.idleTimer = null;
    }
    if (slot.retireTimer) {
      clearTimeout(slot.retireTimer);
      slot.retireTimer = null;
    }
    if (!slot.worker) this.ensureSpawn(slot);
    this.pump(slot);
    return promise;
  }

  /**
   * Cancel queued and in-flight jobs for a session (session switch, connection
   * close) and bump its generation so late worker replies are ignored.
   */
  cancelSession(sessionId: string): void {
    const old = this.generations.get(sessionId) ?? 0;
    this.generations.set(sessionId, old + 1);
    for (let i = this.streamWaiters.length - 1; i >= 0; i -= 1) {
      const waiter = this.streamWaiters[i]!;
      if (waiter.sessionId !== sessionId) continue;
      this.streamWaiters.splice(i, 1);
      if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
      waiter.reject(new InteractiveCanceledError('session'));
    }
    for (const slot of this.slots) {
      const kept: PendingJob[] = [];
      for (const job of slot.queue) {
        if (job.req.sessionId === sessionId && job.req.generation <= old) {
          if (!job.settled) {
            this.stats.canceled += 1;
            this.finishJob(job, false, new InteractiveCanceledError('session'));
          }
        } else kept.push(job);
      }
      slot.queue = kept;
      const activeToCancel: PendingJob[] = [];
      for (const job of slot.active.values()) {
        if (job.req.sessionId === sessionId && job.req.generation <= old) activeToCancel.push(job);
      }
      for (const job of activeToCancel) {
        // Settle and detach the active job immediately so the next generation
        // can start a fresh job with the same dedupe key instead of attaching
        // to this canceled one; the late worker reply is then ignored because
        // the id is no longer in slot.active.
        slot.active.delete(job.id);
        if (job.settled) continue;
        this.stats.canceled += 1;
        try {
          slot.worker?.postMessage({ type: 'cancel', id: job.id });
        } catch {
          /* worker gone */
        }
        this.finishJob(job, false, new InteractiveCanceledError('session'));
      }
      if (slot.worker) {
        try {
          slot.worker.postMessage({ type: 'cancel', sessionId, generation: old });
        } catch {
          /* worker gone */
        }
        this.pump(slot);
        this.scheduleIdle(slot);
      }
    }
  }

  detail(input: {
    sessionId: string;
    file: string | null;
    backend?: string | null;
    snapshot: TranscriptDynamicSnapshot;
    query?: DetailQueryInput;
    emptyBase?: ParsedDetailBase | null;
    includeSubagents?: boolean;
    turnDurations?: RecordedTurnDurations;
    displayTitle?: string;
    /**
     * Request-start file/subagent evidence. Production callers capture this
     * asynchronously and pass it so the main thread never stats synchronously
     * and the pool does not stat a second time; without it the dedupe key
     * falls back to the file path alone.
     */
    versionInputs?: { fileIdentity: string; subagentsDigest?: string };
    signal?: AbortSignal;
  }): Promise<DetailPipelineResponse | null> {
    const fileIdentity = input.versionInputs ? input.versionInputs.fileIdentity : (input.file ?? '');
    const subagentsDigest =
      input.versionInputs && input.includeSubagents === true && input.file
        ? (input.versionInputs.subagentsDigest ?? '')
        : '';
    const dedupeKey = contentKey('detail', {
      sessionId: input.sessionId,
      file: input.file,
      fileIdentity,
      backend: input.backend ?? null,
      query: input.query ?? {},
      emptyBase: input.emptyBase ?? null,
      includeSubagents: input.includeSubagents === true,
      subagentsDigest,
      snapshot: input.snapshot,
      turnDurations: turnDurationsDigest(input.turnDurations),
      displayTitle: input.displayTitle ?? null,
    });
    return this.request<DetailPipelineResponse | null>(
      {
        kind: 'detail',
        sessionId: input.sessionId,
        file: input.file,
        backend: input.backend,
        query: input.query,
        snapshot: input.snapshot,
        emptyBase: input.emptyBase,
        includeSubagents: input.includeSubagents === true,
        ...(input.turnDurations ? { turnDurations: input.turnDurations } : {}),
        ...(input.displayTitle !== undefined ? { displayTitle: input.displayTitle } : {}),
      },
      { dedupeKey, signal: input.signal },
    );
  }

  outline(input: {
    sessionId: string;
    file: string | null;
    backend?: string | null;
    emptyBase?: ParsedDetailBase | null;
    nativeGoalControl?: boolean;
    /** Request-start file fingerprint for cache/single-flight keying. */
    fileIdentity?: string;
    signal?: AbortSignal;
  }): Promise<OutlineProjection | null> {
    const fileIdentity = input.fileIdentity ?? input.file ?? '';
    const dedupeKey = contentKey('outline', {
      sessionId: input.sessionId,
      file: input.file,
      fileIdentity,
      backend: input.backend ?? null,
      emptyBase: input.emptyBase ?? null,
      nativeGoalControl: input.nativeGoalControl === true,
    });
    return this.request<OutlineProjection | null>(
      {
        kind: 'outline',
        sessionId: input.sessionId,
        file: input.file,
        backend: input.backend,
        ...(input.emptyBase ? { emptyBase: input.emptyBase } : {}),
        ...(input.nativeGoalControl ? { nativeGoalControl: true } : {}),
      },
      { dedupeKey, signal: input.signal },
    );
  }

  meta(input: {
    sessionId: string;
    file: string | null;
    backend?: string | null;
    signal?: AbortSignal;
  }): Promise<{ summary: SessionSummary } | null> {
    return this.request(
      { kind: 'meta', ...input },
      {
        dedupeKey: `meta:${input.backend ?? ''}:${input.file ?? ''}:${input.sessionId}`,
        signal: input.signal,
      },
    );
  }

  line(input: {
    sessionId: string;
    file: string;
    line: number;
    signal?: AbortSignal;
  }): Promise<{ raw: string } | null> {
    return this.request({ kind: 'line', ...input }, { signal: input.signal });
  }

  subagents(input: {
    sessionId: string;
    file: string;
    ownerStartedAt: string | null;
    liveAgentIds: string[];
    signal?: AbortSignal;
  }): Promise<unknown[]> {
    return this.request({ kind: 'subagents', ...input }, { signal: input.signal });
  }

  subagent(input: {
    sessionId: string;
    file: string;
    agentId: string;
    ownerStartedAt: string | null;
    liveAgentIds: string[];
    signal?: AbortSignal;
  }): Promise<unknown | null> {
    return this.request({ kind: 'subagent', ...input }, { signal: input.signal });
  }

  turnDiff(input: {
    sessionId: string;
    file: string;
    turnId: string;
    filePath: string;
    ownedAgentId: string | null;
    signal?: AbortSignal;
  }): Promise<unknown | null> {
    return this.request({ kind: 'turnDiff', ...input }, { signal: input.signal });
  }

  reference(input: {
    sessionId: string;
    file: string;
    backend?: string | null;
    signal?: AbortSignal;
  }): Promise<SessionDetail | null> {
    return this.request({ kind: 'reference', ...input }, { signal: input.signal });
  }

  forkPoint(input: {
    sessionId: string;
    file: string | null;
    backend?: string | null;
    upToMessageId: string;
    signal?: AbortSignal;
  }): Promise<{ forkPoint?: string; turnId?: string } | null> {
    return this.request({ kind: 'forkPoint', ...input }, { signal: input.signal });
  }

  verifyCheckpoint(input: {
    sessionId: string;
    file: string;
    backend?: string | null;
    turnUuid: string;
    signal?: AbortSignal;
  }): Promise<boolean> {
    return this.request({ kind: 'verifyCheckpoint', ...input }, { signal: input.signal });
  }

  controlForkPlan(input: {
    sessionId: string;
    file: string;
    backend?: string | null;
    allowFull: boolean;
    liveTasks: Array<{ taskId: string; turnId?: string }>;
    forceFull?: boolean;
    signal?: AbortSignal;
  }): Promise<import('../agent/control-fork.js').ControlForkPlanResult> {
    return this.request(
      {
        kind: 'controlForkPlan',
        sessionId: input.sessionId,
        file: input.file,
        backend: input.backend,
        controlForkPlan: {
          allowFull: input.allowFull,
          liveTasks: input.liveTasks,
          ...(input.forceFull ? { forceFull: true } : {}),
        },
      },
      { signal: input.signal },
    );
  }

  controlForkVerify(input: {
    sessionId: string;
    file: string;
    backend?: string | null;
    expected: import('../agent/control-fork.js').ControlForkVerifyExpected;
    signal?: AbortSignal;
  }): Promise<import('../agent/control-fork.js').ControlForkVerifyResult> {
    return this.request(
      {
        kind: 'controlForkVerify',
        sessionId: input.sessionId,
        file: input.file,
        backend: input.backend,
        controlForkVerify: input.expected,
      },
      { signal: input.signal },
    );
  }

  private acquireStream(sessionId: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(new InteractiveCanceledError());
    if (this.streamsActive < this.maxStreams) {
      this.streamsActive += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: StreamWaiter = {
        sessionId,
        resolve: () => {
          // The finishing stream hands its active slot to this waiter; the
          // active count must not grow past maxStreams.
          resolve();
        },
        reject,
        signal,
      };
      if (signal) {
        const onAbort = (): void => {
          const at = this.streamWaiters.indexOf(waiter);
          if (at >= 0) this.streamWaiters.splice(at, 1);
          reject(new InteractiveCanceledError());
        };
        waiter.onAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this.streamWaiters.push(waiter);
    });
  }

  private releaseStream(): void {
    const waiter = this.streamWaiters.shift();
    if (!waiter) {
      this.streamsActive = Math.max(0, this.streamsActive - 1);
      return;
    }
    if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
    waiter.resolve();
  }

  /**
   * Legacy no-query full detail: two-pass streaming serialization inside the
   * worker. The main thread sees only ETag/length metadata and body chunks,
   * applies backpressure by awaiting each chunk, and can cancel via signal.
   */
  async detailStream(
    input: {
      sessionId: string;
      file: string | null;
      backend?: string | null;
      snapshot: TranscriptDynamicSnapshot;
      query?: DetailQueryInput;
      emptyBase?: ParsedDetailBase | null;
      includeSubagents?: boolean;
      turnDurations?: RecordedTurnDurations;
      displayTitle?: string;
      etag?: string;
      signal?: AbortSignal;
    },
    handlers: DetailStreamHandlers,
  ): Promise<void> {
    if (this.disabled) throw new InteractivePoolUnavailableError();
    await this.acquireStream(input.sessionId, input.signal);
    this.streamCount += 1;
    try {
      await this.request<void>(
        {
          kind: 'detailStream',
          sessionId: input.sessionId,
          file: input.file,
          backend: input.backend,
          query: input.query,
          snapshot: input.snapshot,
          emptyBase: input.emptyBase,
          includeSubagents: input.includeSubagents === true,
          ...(input.turnDurations ? { turnDurations: input.turnDurations } : {}),
          ...(input.displayTitle !== undefined ? { displayTitle: input.displayTitle } : {}),
          ...(input.etag !== undefined ? { etag: input.etag } : {}),
        },
        { signal: input.signal, stream: handlers },
      );
    } finally {
      this.releaseStream();
    }
  }

  /** Lightweight persisted identities for export prepare (no items cross the boundary). */
  exportPrepare(input: {
    sessionId: string;
    file: string;
    backend?: string | null;
    signal?: AbortSignal;
  }): Promise<ExportPrepareSnapshot | null> {
    return this.request<ExportPrepareSnapshot | null>(
      { kind: 'exportPrepare', sessionId: input.sessionId, file: input.file, backend: input.backend },
      { signal: input.signal },
    );
  }

  /**
   * Render an export in the worker and stream bounded chunks back with
   * backpressure. The main thread never receives the full detail or body.
   */
  async exportStream(
    input: {
      sessionId: string;
      file: string;
      backend?: string | null;
      options: ExportJobOptions;
      signal?: AbortSignal;
    },
    handlers: DetailStreamHandlers,
  ): Promise<unknown> {
    if (this.disabled) throw new InteractivePoolUnavailableError();
    await this.acquireStream(input.sessionId, input.signal);
    this.streamCount += 1;
    try {
      return await this.request<unknown>(
        {
          kind: 'exportStream',
          sessionId: input.sessionId,
          file: input.file,
          backend: input.backend,
          export: input.options,
        },
        { signal: input.signal, stream: handlers },
      );
    } finally {
      this.releaseStream();
    }
  }

  async ping(workerIndex?: number): Promise<void> {
    const sessionId = workerIndex === undefined ? 'ping' : `ping-${workerIndex}`;
    await this.request({ kind: 'ping', sessionId }, { signal: undefined });
  }

  /** Test/diagnostics hook: deterministic route index for a session. */
  routeOf(sessionId: string): number {
    return this.route(sessionId);
  }

  statsSnapshot(): InteractivePoolStats {
    let active = 0;
    let queued = 0;
    const workerHeapMB: number[] = [];
    let workers = 0;
    let cacheEntries = 0;
    let cacheBytes = 0;
    let compactEntries = 0;
    let compactBytes = 0;
    let oversizedCompact = 0;
    let peakHeap = this.stats.peakHeapUsedMB;
    let peakRss = this.stats.peakRssMB;
    for (const slot of this.slots) {
      if (slot.worker) {
        workers += 1;
        workerHeapMB.push(slot.peakHeapMB);
      }
      active += slot.active.size;
      queued += slot.queue.length;
      cacheEntries += slot.cache.cacheEntries;
      cacheBytes += slot.cache.cacheBytes;
      compactEntries += slot.cache.compactEntries;
      compactBytes += slot.cache.compactBytes;
      oversizedCompact += slot.cache.oversizedCompact;
      peakHeap = Math.max(peakHeap, slot.peakHeapMB);
      peakRss = Math.max(peakRss, slot.peakRssMB);
    }
    return {
      disabled: this.disabled,
      configuredWorkers: this.size,
      workers,
      active,
      queued,
      maxQueue: this.maxQueue,
      maxQueued: this.maxQueue * this.size,
      jobs: {
        ...this.stats,
        peakHeapUsedMB: peakHeap,
        peakRssMB: peakRss,
        cacheEntries,
        cacheBytes,
        compactEntries,
        compactBytes,
        oversizedCompact,
      },
      workerHeapMB,
      streamsActive: this.streamsActive,
      streamsQueued: this.streamWaiters.length,
      maxStreams: this.maxStreams,
      streamHighWaterBytes: this.streamHighWaterBytes,
      streamBytesTotal: this.streamBytesTotal,
      streamCount: this.streamCount,
      workerSpawns: this.workerSpawns,
      workerSpawnFailures: this.workerSpawnFailures,
      workerSpawnBackoffs: this.workerSpawnBackoffs,
      workerCrashBackoffs: this.workerCrashBackoffs,
      workerSpawnMsLast: this.workerSpawnMsLast,
      workerSpawnMsMax: this.workerSpawnMsMax,
      workerSpawnMsTotal: this.workerSpawnMsTotal,
      workerColdRequests: this.workerColdRequests,
      workerHotRequests: this.workerHotRequests,
      workerRequestWaitMsTotal: this.workerRequestWaitMsTotal,
      workerRequestWaitMsMax: this.workerRequestWaitMsMax,
      workerTimeouts: this.workerTimeouts,
      workerStartupTimeouts: this.workerStartupTimeouts,
      workerQueueTimeouts: this.workerQueueTimeouts,
      workerRestarts: this.workerRestarts,
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const waiter of this.streamWaiters.splice(0)) {
      if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
      waiter.reject(new InteractivePoolUnavailableError('pool closed', 'closed'));
    }
    const waits: Promise<unknown>[] = [];
    for (const slot of this.slots) {
      this.clearSlotTimers(slot);
      for (const job of slot.queue.splice(0))
        this.finishJob(job, false, new InteractivePoolUnavailableError('pool closed', 'closed'));
      for (const job of slot.active.values())
        this.finishJob(job, false, new InteractivePoolUnavailableError('pool closed', 'closed'));
      slot.active.clear();
      slot.dedupe.clear();
      if (slot.worker) {
        const worker = slot.worker;
        slot.worker = null;
        slot.ready = false;
        slot.cache = { ...EMPTY_SLOT_CACHE };
        waits.push(worker.terminate());
      }
    }
    await Promise.allSettled(waits);
  }
}

let shared: InteractivePool | null = null;

/** Lazily created process-wide interactive pool (composition root/tests). */
export function getInteractivePool(): InteractivePool {
  if (!shared) shared = new InteractivePool();
  return shared;
}

/** Observation-only stats for the active process pool; never spawns it. */
export function peekInteractivePoolStats(): InteractivePoolStats | null {
  return shared ? shared.statsSnapshot() : null;
}
