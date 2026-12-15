/**
 * A small worker pool for parsing transcripts.
 *
 * Two kinds of job share one pool and one concurrency budget:
 *
 * - `cost` scans a file for usage/cost rows through its source adapter
 *   (`costs/sources/<source>/`). If a worker cannot run it, the main thread
 *   takes over: the cost page has a budget and a slow answer beats an error.
 * - `index` parses a file for the read model (`claude/parser.ts`). It must
 *   never fall back to the main thread — that is exactly the "parse the corpus
 *   in the request path" behaviour the read model removes — so a worker
 *   failure rejects and the caller backs off.
 *
 * Workers are created lazily on the first job, only as many as there is work
 * for, and never keep the process alive (`unref`). Each worker has a V8 old
 * generation resource limit as a backstop: a single file that exceeds it
 * (content OOM) only rejects that job — it does not count as an
 * infrastructure failure, does not disable the pool and is never retried on
 * the main thread. The worker is replaced and the pool keeps serving.
 */
import os from 'node:os';
import { Worker } from 'node:worker_threads';
import type { ReadModelProfile } from '@hermit/protocol';
import type { IndexParseOutcome } from '../claude/parser.js';
import { logger } from '../logging/index.js';
import { sourceById } from './sources/index.js';
import type { ParseOptions, SourceBatch, SourceFileRef } from './types.js';

type JobKind = 'cost' | 'index';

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
}

interface IndexJob {
  kind: 'index';
  file: string;
  sessionId: string;
  collectText: boolean;
  /** The runtime's read declaration decides the parser and title source. */
  profile: ReadModelProfile;
}

type PoolJob = CostJob | IndexJob;

interface QueueEntry {
  id: number;
  job: PoolJob;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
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
  data?: SourceBatch | IndexParseOutcome | null;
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
}

export interface PoolStats {
  index: PoolJobPerformance;
  cost: PoolJobPerformance;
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

let pool: Worker[] = [];
/** A worker takes whichever job is waiting; cost scans go first. */
const idle: Worker[] = [];
const queues: Record<JobKind, QueueEntry[]> = { cost: [], index: [] };
const active = new Map<Worker, QueueEntry>();
const ready = new WeakSet<Worker>();
let nextId = 1;
let disabled = false;
let startupFailures = 0;
let runtimeFailures = 0;

function emptyPerformance(): PoolJobPerformance {
  return {
    count: 0,
    totalMs: 0,
    maxMs: 0,
    peakHeapUsedMB: 0,
    peakRssMB: 0,
    peakMaxRssMB: 0,
    contentLimitFailures: 0,
  };
}
const stats: Record<JobKind, PoolJobPerformance> = {
  index: emptyPerformance(),
  cost: emptyPerformance(),
};

function recordJobStats(kind: JobKind, jobStats: WorkerJobStats): void {
  const bucket = stats[kind];
  bucket.count += 1;
  bucket.totalMs += jobStats.ms;
  bucket.maxMs = Math.max(bucket.maxMs, jobStats.ms);
  bucket.peakHeapUsedMB = Math.max(bucket.peakHeapUsedMB, jobStats.heapUsedMB);
  bucket.peakRssMB = Math.max(bucket.peakRssMB, jobStats.rssMB);
  bucket.peakMaxRssMB = Math.max(bucket.peakMaxRssMB, jobStats.maxRssMB);
}

function workerModule(): URL {
  return new URL('./parse-worker.mjs', import.meta.url);
}

/** Cost scans are small and user-facing; never make them wait for a text pass. */
function nextEntry(): QueueEntry | undefined {
  return queues.cost.shift() ?? queues.index.shift();
}

function release(worker: Worker): void {
  if (disabled) return;
  const entry = nextEntry();
  if (entry) {
    dispatch(worker, entry);
    return;
  }
  // Parked workers must not keep `hermit` (or a test) alive.
  worker.unref();
  idle.push(worker);
}

function dispatch(worker: Worker, entry: QueueEntry): void {
  // A ref'd worker keeps the loop alive while its parse is in flight, so a
  // caller awaiting one result cannot exit with the job unsettled.
  worker.ref();
  active.set(worker, entry);
  const job = entry.job;
  if (job.kind === 'cost') {
    worker.postMessage({ id: entry.id, kind: 'cost', source: job.source, file: job.file, options: job.options });
    return;
  }
  worker.postMessage({
    id: entry.id,
    kind: 'index',
    file: job.file,
    sessionId: job.sessionId,
    collectText: job.collectText,
    // 解析器由运行时声明决定；漏传会让非 jsonl 文件按 Claude 解析。
    profile: job.profile,
  });
}

/** Cost jobs may finish on the main thread; index jobs never may. */
function fallbackOnMain(entry: QueueEntry): void {
  if (entry.job.kind === 'cost') {
    const source = sourceById(entry.job.source);
    const result = source ? source.parseFile(entry.job.file, entry.job.options) : Promise.resolve(null);
    void result.then(entry.resolve, entry.reject);
    return;
  }
  entry.reject(new Error('index worker unavailable'));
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

/**
 * Turn a worker's posted error message into the same classified error the
 * `drop` path produces. A content-limit message must not look like an
 * infrastructure failure: the job is rejected as a content limit, counted,
 * logged, and the worker stays usable.
 */
function workerJobError(kind: JobKind, message: string, context: { sessionId?: string; source?: string } = {}): Error {
  const rawError = new Error(message);
  const contentError = contentLimitError(rawError);
  if (!contentError) return rawError;
  const bucket = stats[kind];
  bucket.contentLimitFailures += 1;
  logger.warn('parse_job_content_limit', {
    kind,
    sessionId: context.sessionId,
    source: context.source,
    error: message,
  });
  return contentError;
}

/** Test hook: exercise the posted-worker-error classification path. */
export function __workerJobErrorForTests(kind: 'cost' | 'index', message: string): Error {
  return workerJobError(kind, message);
}

/**
 * Stop using workers for the rest of the process. Cost jobs queued behind the
 * failure move to the main thread; index jobs reject so the read model backs
 * off instead of parsing the corpus on the main thread.
 */
function disable(error: Error): void {
  if (disabled) return;
  disabled = true;
  const workers = pool;
  pool = [];
  idle.length = 0;
  for (const [worker, entry] of active) {
    active.delete(worker);
    entry.reject(error);
  }
  for (const kind of ['cost', 'index'] as const) {
    for (const entry of queues[kind].splice(0)) fallbackOnMain(entry);
  }
  for (const worker of workers) void worker.terminate();
}

function replaceWorker(): boolean {
  const replacement = spawn();
  if (!replacement) return false;
  pool.push(replacement);
  release(replacement);
  return true;
}

function drop(worker: Worker, rawError: Error): void {
  const pooled = pool.includes(worker);
  const contentError = contentLimitError(rawError);
  const entry = active.get(worker);
  const wasReady = ready.has(worker);
  ready.delete(worker);
  active.delete(worker);
  const idleIndex = idle.indexOf(worker);
  if (idleIndex >= 0) idle.splice(idleIndex, 1);
  pool = pool.filter((item) => item !== worker);
  if (entry) {
    if (contentError) {
      const bucket = stats[entry.job.kind];
      bucket.contentLimitFailures += 1;
      logger.warn('parse_job_content_limit', {
        kind: entry.job.kind,
        sessionId: entry.job.kind === 'index' ? entry.job.sessionId : undefined,
        source: entry.job.kind === 'cost' ? entry.job.source : undefined,
        error: rawError.message,
      });
      entry.reject(contentError);
    } else {
      entry.reject(rawError);
    }
  }
  if (disabled || !pooled) return;
  if (contentError) {
    // A content OOM is a property of the file, not of the pool: replace the
    // worker without counting an infrastructure failure or disabling the pool.
    if (!replaceWorker()) disable(rawError);
    return;
  }
  if (wasReady) {
    runtimeFailures += 1;
    if (runtimeFailures > MAX_RUNTIME_FAILURES) {
      disable(rawError);
      return;
    }
  } else {
    startupFailures += 1;
    if (startupFailures > MAX_STARTUP_FAILURES) {
      disable(rawError);
      return;
    }
  }
  if (!replaceWorker()) disable(rawError);
}

/** V8 heap bounds for every parsing thread, including the costs indexer. */
export function parseWorkerResourceLimits(): { maxOldGenerationSizeMb: number; maxYoungGenerationSizeMb: number } {
  return {
    maxOldGenerationSizeMb: MAX_OLD_GENERATION_MB,
    maxYoungGenerationSizeMb: MAX_YOUNG_GENERATION_MB,
  };
}

function spawn(): Worker | null {
  try {
    const worker = new Worker(workerModule(), {
      resourceLimits: parseWorkerResourceLimits(),
    });
    worker.on('message', (message: WorkerMessage) => {
      if (message.ready) {
        // Every spawned worker is already either dispatched or parked by its
        // caller; readiness only tells `drop` whether the module ever loaded.
        ready.add(worker);
        return;
      }
      const entry = active.get(worker);
      if (!entry || entry.id !== message.id) return;
      active.delete(worker);
      const jobStats = message.stats;
      if (jobStats) {
        recordJobStats(entry.job.kind, jobStats);
        if (entry.job.kind === 'index') {
          logger.debug('read_model_index_job', {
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
        const context = entry.job.kind === 'index' ? { sessionId: entry.job.sessionId } : { source: entry.job.source };
        entry.reject(workerJobError(entry.job.kind, message.error, context));
      } else {
        entry.resolve(message.data ?? null);
      }
      release(worker);
    });
    worker.on('error', (error) => drop(worker, error));
    // A worker that exits without an `error` event (killed, OOM) still has to
    // leave the pool, or later jobs are posted to a dead thread.
    worker.on('exit', (code) => drop(worker, new Error(`parse worker exited with ${code}`)));
    // Attaching the message listener refs the port, so unref afterwards: a
    // parked worker must not keep `hermit` alive after the server shuts down.
    worker.unref();
    return worker;
  } catch {
    return null;
  }
}

function submit<T>(job: PoolJob): Promise<T> {
  if (disabled) {
    if (job.kind === 'cost') {
      const source = sourceById(job.source);
      return (source ? source.parseFile(job.file, job.options) : Promise.resolve(null)) as Promise<T>;
    }
    return Promise.reject(new Error('index worker unavailable'));
  }
  return new Promise<T>((resolve, reject) => {
    const entry: QueueEntry = {
      id: nextId,
      job,
      resolve: resolve as (value: unknown) => void,
      reject,
    };
    nextId += 1;
    const parked = idle.pop();
    if (parked) {
      dispatch(parked, entry);
      return;
    }
    if (pool.length < SIZE) {
      // Grow on demand: a one-file corpus should not start eight threads.
      const spawned = spawn();
      if (!spawned) {
        disable(new Error('cannot start a parse worker'));
        fallbackOnMain(entry);
        return;
      }
      pool.push(spawned);
      dispatch(spawned, entry);
      return;
    }
    queues[job.kind].push(entry);
  });
}

export function scanInPool(source: string, file: SourceFileRef, options?: ParseOptions): Promise<SourceBatch | null> {
  return submit<SourceBatch | null>({ kind: 'cost', source, file, options }).catch((error: unknown) => {
    // A worker that died mid-file must not fail the whole cost page; parse
    // this one on the main thread instead. A content OOM must never do that:
    // moving the same peak to the main thread is what kills the process.
    if (isContentLimitError(error)) throw error;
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
  /** The runtime's read declaration; absent reads as Claude Code's jsonl. */
  profile?: ReadModelProfile;
}): Promise<IndexParseOutcome | null> {
  // A legacy caller that only knows the file format still gets the baseline
  // declaration rather than a mis-routed parser.
  const profile = job.profile ?? LEGACY_INDEX_PROFILE;
  return submit<IndexParseOutcome | null>({ kind: 'index', ...job, profile });
}

/** The pool's concurrency budget, for callers that want to pace submissions. */
export function poolSize(): number {
  return SIZE;
}

/** True once the pool gave up; callers can report a degraded state. */
export function poolDisabled(): boolean {
  return disabled;
}

/** Aggregate per-job worker timings and memory high-water marks. */
export function poolStats(): PoolStats {
  return {
    index: { ...stats.index },
    cost: { ...stats.cost },
  };
}

/**
 * Terminate parked workers without disabling the pool. Used after a bulk pass
 * so idle threads do not keep their heaps alive while another indexer runs;
 * later jobs spawn fresh workers on demand.
 */
export async function trimIdleScanPool(): Promise<void> {
  const workers = idle.splice(0);
  if (workers.length === 0) return;
  const trimmed = new Set(workers);
  pool = pool.filter((worker) => !trimmed.has(worker));
  await Promise.all(workers.map((worker) => worker.terminate()));
}

/** Stops every worker; later cost scans parse on the main thread. */
export async function shutdownScanPool(): Promise<void> {
  const workers = pool;
  const error = new Error('scan pool shut down');
  disabled = true;
  pool = [];
  idle.length = 0;
  for (const kind of ['cost', 'index'] as const) {
    for (const entry of queues[kind].splice(0)) entry.reject(error);
  }
  for (const [worker, entry] of active) {
    active.delete(worker);
    entry.reject(error);
  }
  await Promise.all(workers.map((worker) => worker.terminate()));
}
