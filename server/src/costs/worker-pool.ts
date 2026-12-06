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
 * for, and never keep the process alive (`unref`).
 */
import os from 'node:os';
import { Worker } from 'node:worker_threads';
import type { ReadModelProfile } from '@hermit/protocol';
import type { IndexParseResult } from '../claude/parser.js';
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

const MAX_WORKERS = 8;
const configured = Number(process.env.HERMIT_COST_WORKERS);
const SIZE = Math.max(
  1,
  Math.min(
    MAX_WORKERS,
    Number.isFinite(configured) && configured > 0 ? configured : (os.availableParallelism?.() ?? os.cpus().length ?? 4),
  ),
);
/** A broken worker module would otherwise respawn on every file, forever. */
const MAX_STARTUP_FAILURES = 3;
const MAX_RUNTIME_FAILURES = 20;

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

function drop(worker: Worker, error: Error): void {
  const pooled = pool.includes(worker);
  const entry = active.get(worker);
  const wasReady = ready.has(worker);
  ready.delete(worker);
  active.delete(worker);
  const idleIndex = idle.indexOf(worker);
  if (idleIndex >= 0) idle.splice(idleIndex, 1);
  pool = pool.filter((item) => item !== worker);
  if (entry) entry.reject(error);
  if (disabled || !pooled) return;
  if (wasReady) {
    runtimeFailures += 1;
    if (runtimeFailures > MAX_RUNTIME_FAILURES) {
      disable(error);
      return;
    }
  } else {
    startupFailures += 1;
    if (startupFailures > MAX_STARTUP_FAILURES) {
      disable(error);
      return;
    }
  }
  const replacement = spawn();
  if (!replacement) {
    disable(error);
    return;
  }
  pool.push(replacement);
  release(replacement);
}

function spawn(): Worker | null {
  try {
    const worker = new Worker(workerModule());
    worker.on(
      'message',
      (message: { ready?: boolean; id?: number; data?: SourceBatch | IndexParseResult | null; error?: string }) => {
        if (message.ready) {
          // Every spawned worker is already either dispatched or parked by its
          // caller; readiness only tells `drop` whether the module ever loaded.
          ready.add(worker);
          return;
        }
        const entry = active.get(worker);
        if (!entry || entry.id !== message.id) return;
        active.delete(worker);
        if (message.error) entry.reject(new Error(message.error));
        else entry.resolve(message.data ?? null);
        release(worker);
      },
    );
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
  return submit<SourceBatch | null>({ kind: 'cost', source, file, options }).catch(() => {
    // A worker that died mid-file must not fail the whole cost page; parse
    // this one on the main thread instead.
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
}): Promise<IndexParseResult | null> {
  // A legacy caller that only knows the file format still gets the baseline
  // declaration rather than a mis-routed parser.
  const profile = job.profile ?? LEGACY_INDEX_PROFILE;
  return submit<IndexParseResult | null>({ kind: 'index', ...job, profile });
}

/** The pool's concurrency budget, for callers that want to pace submissions. */
export function poolSize(): number {
  return SIZE;
}

/** True once the pool gave up; callers can report a degraded state. */
export function poolDisabled(): boolean {
  return disabled;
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
