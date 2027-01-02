/**
 * Long-held `runtime/.locks/gc.lock` owned by the Supervisor while a recorded
 * rollback target exists. Reuses the lock format and stale-owner rules of
 * `@hermit/runtime/gc`: a dead/recycled/unverifiable-past-30min owner is
 * reclaimed, a live or fresh-unverifiable owner is never stolen.
 *
 * Acquisition never blocks startup: a busy lock logs once and retries in the
 * background. Normal shutdown releases by nonce; crash/SIGKILL leaves the file
 * for the next Supervisor's stale reclaim.
 */
import type { HostAdapter } from '@hermit/platform';
import {
  RUNTIME_GC_LOCK_FILE,
  acquireRuntimeLock,
  releaseRuntimeLock,
  type RuntimeLockHandle,
} from '@hermit/runtime/gc';

export interface GcLockLog {
  logAlways(level: 'info' | 'warn' | 'error', message: string, data?: Record<string, unknown>): void;
}

export interface SupervisorGcLockOptions {
  /** Runtime root that holds `.locks/gc.lock` (the state dir's `runtime/`). */
  runtimeRoot: string;
  host: HostAdapter;
  log: GcLockLog;
  retryMs?: number;
  now?: () => number;
}

export class SupervisorGcLock {
  private handle: RuntimeLockHandle | null = null;
  private timer: NodeJS.Timeout | null = null;
  private retryBusy = false;
  private warnedBusy = false;
  private closed = false;

  constructor(private readonly options: SupervisorGcLockOptions) {}

  get held(): boolean {
    return this.handle !== null;
  }

  /** Nonce of the currently held gc.lock, or null when not held. */
  get nonce(): string | null {
    return this.handle?.nonce ?? null;
  }

  /** Try once; on a busy lock start background retries without blocking startup. */
  async start(): Promise<void> {
    if (this.closed) return;
    await this.tryAcquire();
    if (!this.handle && !this.closed) this.scheduleRetry();
  }

  /** Stop background acquisition (abnormal exits must not delete a held lock). */
  stopRetrying(): void {
    this.closed = true;
    this.clearTimer();
  }

  /** Release our lock by nonce (normal shutdown / failed startup cleanup). */
  async release(reason: string): Promise<boolean> {
    this.closed = true;
    this.clearTimer();
    const handle = this.handle;
    if (!handle) return false;
    this.handle = null;
    const result = releaseRuntimeLock(handle, this.options.host);
    this.options.log.logAlways(result === 'released' ? 'info' : 'warn', 'gc_lock_released', {
      pid: process.pid,
      reason,
      result,
    });
    return result === 'released';
  }

  private clearTimer(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  private scheduleRetry(): void {
    if (this.closed || this.timer) return;
    const retryMs = Math.max(50, this.options.retryMs ?? 2_000);
    this.timer = setInterval(() => {
      void this.retryTick();
    }, retryMs);
    this.timer.unref?.();
  }

  private async retryTick(): Promise<void> {
    if (this.closed || this.handle || this.retryBusy) return;
    this.retryBusy = true;
    try {
      await this.tryAcquire(true);
    } finally {
      this.retryBusy = false;
      if (this.handle) this.clearTimer();
    }
  }

  private async tryAcquire(retried = false): Promise<void> {
    if (this.closed) return;
    let handle: RuntimeLockHandle | null;
    try {
      handle = await acquireRuntimeLock(this.options.runtimeRoot, RUNTIME_GC_LOCK_FILE, this.options.host, {
        waitMs: 0,
        ...(this.options.now ? { now: this.options.now } : {}),
      });
    } catch {
      handle = null;
    }
    if (!handle) {
      if (!this.warnedBusy) {
        this.warnedBusy = true;
        this.options.log.logAlways('warn', 'gc_lock_busy', { reason: 'lock_busy', result: 'deferred' });
      }
      return;
    }
    if (this.closed) {
      releaseRuntimeLock(handle, this.options.host);
      return;
    }
    this.handle = handle;
    this.clearTimer();
    this.options.log.logAlways('info', 'gc_lock_acquired', {
      pid: process.pid,
      ...(retried || this.warnedBusy ? { retried: true } : {}),
      result: 'acquired',
    });
  }
}
