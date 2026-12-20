import type { RunSnapshot } from '@hermit/protocol';
import { RUN_RESYNC_MAX_CONCURRENT_PER_CONNECTION } from '@hermit/protocol';

/**
 * Pure scheduler for client-initiated `run_resync` requests.
 *
 * The server accepts at most `RUN_RESYNC_MAX_CONCURRENT_PER_CONNECTION`
 * concurrent resyncs per connection (and a small global pool), so a burst of
 * active runs must be queued instead of sent all at once and rejected with
 * `resync_busy`. The queue deduplicates per run, starts up to the connection
 * limit, prioritizes the session the window is viewing, and retries
 * `resync_busy` only a bounded number of times.
 */
export const RUN_RESYNC_BUSY_MAX_RETRIES = 2;
/** First retry delay; each following busy retry doubles the wait. */
export const RUN_RESYNC_BUSY_RETRY_MS = 250;

export interface RunResyncQueueOptions {
  maxConcurrent?: number;
  maxBusyRetries?: number;
  busyRetryMs?: number;
  /** Injected timer for tests; returns a cancel function. */
  schedule?: (fn: () => void, ms: number) => () => void;
}

export interface RunResyncQueueHost {
  /**
   * Start an in-flight request for one run. Return `false` when it could not
   * be sent; the queue then releases the slot and starts the next queued run.
   */
  start(runId: string): boolean;
}

interface RetryState {
  cancel: () => void;
  priority: boolean;
}

const defaultSchedule = (fn: () => void, ms: number): (() => void) => {
  const timer = setTimeout(fn, ms);
  return () => clearTimeout(timer);
};

export class RunResyncQueue {
  private readonly host: RunResyncQueueHost;
  private readonly maxConcurrent: number;
  private readonly maxBusyRetries: number;
  private readonly busyRetryMs: number;
  private readonly schedule: (fn: () => void, ms: number) => () => void;
  private readonly active = new Set<string>();
  private readonly priority = new Set<string>();
  private readonly busyAttempts = new Map<string, number>();
  private readonly retries = new Map<string, RetryState>();
  private pending: string[] = [];

  constructor(host: RunResyncQueueHost, options: RunResyncQueueOptions = {}) {
    this.host = host;
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? RUN_RESYNC_MAX_CONCURRENT_PER_CONNECTION);
    this.maxBusyRetries = Math.max(0, options.maxBusyRetries ?? RUN_RESYNC_BUSY_MAX_RETRIES);
    this.busyRetryMs = Math.max(0, options.busyRetryMs ?? RUN_RESYNC_BUSY_RETRY_MS);
    this.schedule = options.schedule ?? defaultSchedule;
  }

  /** Request a resync for `runId`; no-op if it is already active, queued or retrying. */
  request(runId: string, options: { priority?: boolean } = {}): void {
    const priority = options.priority === true;
    if (priority) this.priority.add(runId);
    if (this.active.has(runId)) return;
    const retry = this.retries.get(runId);
    if (retry) {
      if (priority) retry.priority = true;
      return;
    }
    const queued = this.pending.indexOf(runId);
    if (queued >= 0) {
      if (priority && queued > 0) {
        this.pending.splice(queued, 1);
        this.pending.unshift(runId);
      }
      return;
    }
    if (this.active.size < this.maxConcurrent) {
      this.start(runId);
      return;
    }
    if (priority) this.pending.unshift(runId);
    else this.pending.push(runId);
  }

  /** Release the slot held by `runId` (commit, error, timeout, cancel, send failure). */
  done(runId: string): void {
    const wasActive = this.active.delete(runId);
    this.priority.delete(runId);
    this.busyAttempts.delete(runId);
    const queued = this.pending.indexOf(runId);
    if (queued >= 0) this.pending.splice(queued, 1);
    const retry = this.retries.get(runId);
    if (retry) {
      retry.cancel();
      this.retries.delete(runId);
    }
    if (wasActive) this.pump();
  }

  /**
   * The server rejected `runId` with `resync_busy`: release its slot and retry
   * a bounded number of times with backoff. Other errors use `done`.
   */
  busy(runId: string): void {
    if (!this.active.delete(runId)) return;
    const attempts = (this.busyAttempts.get(runId) ?? 0) + 1;
    if (attempts > this.maxBusyRetries) {
      this.busyAttempts.delete(runId);
      this.priority.delete(runId);
      this.pump();
      return;
    }
    this.busyAttempts.set(runId, attempts);
    const priority = this.priority.has(runId);
    const delay = this.busyRetryMs * 2 ** (attempts - 1);
    const state: RetryState = { cancel: () => {}, priority };
    const cancel = this.schedule(() => {
      if (this.retries.get(runId) !== state) return;
      this.retries.delete(runId);
      this.request(runId, { priority: state.priority });
    }, delay);
    state.cancel = cancel;
    this.retries.set(runId, state);
    this.pump();
  }

  /** Drop all active, queued and retrying work without starting anything else (new connection). */
  clear(): void {
    for (const retry of this.retries.values()) retry.cancel();
    this.retries.clear();
    this.pending = [];
    this.active.clear();
    this.priority.clear();
    this.busyAttempts.clear();
  }

  private start(runId: string): void {
    this.active.add(runId);
    if (this.host.start(runId)) return;
    this.active.delete(runId);
    this.priority.delete(runId);
    this.busyAttempts.delete(runId);
    this.pump();
  }

  private pump(): void {
    while (this.active.size < this.maxConcurrent && this.pending.length > 0) {
      const next = this.pending.shift()!;
      this.start(next);
    }
  }
}

export type RunSnapshotSummary = Pick<RunSnapshot, 'runId' | 'sessionId' | 'status'>;

export interface RunResyncTarget {
  runId: string;
  priority: boolean;
}

/**
 * Runs a `hello` should resync: non-idle runs of the viewed session (high
 * priority) and non-idle runs this window owns as local drafts (lower
 * priority). An unknown active session matches no session — a `sessionId:
 * null` draft from another window must not pass the session check. Priority
 * targets come first so they claim the connection slots before local runs.
 */
export function helloRunResyncTargets(
  runs: ReadonlyArray<RunSnapshotSummary>,
  activeSessionId: string | null,
  isLocalRun: (runId: string) => boolean,
): RunResyncTarget[] {
  const priority: RunResyncTarget[] = [];
  const local: RunResyncTarget[] = [];
  for (const run of runs) {
    if (run.status === 'idle') continue;
    if (activeSessionId !== null && run.sessionId === activeSessionId) {
      priority.push({ runId: run.runId, priority: true });
    } else if (isLocalRun(run.runId)) {
      local.push({ runId: run.runId, priority: false });
    }
  }
  return [...priority, ...local];
}

/** Every non-idle run in a `run_snapshot` is being viewed now; all are high priority. */
export function snapshotRunResyncTargets(runs: ReadonlyArray<RunSnapshotSummary>): RunResyncTarget[] {
  const targets: RunResyncTarget[] = [];
  for (const run of runs) {
    if (run.status !== 'idle') targets.push({ runId: run.runId, priority: true });
  }
  return targets;
}
