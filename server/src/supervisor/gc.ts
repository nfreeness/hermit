/**
 * Supervisor-side runtime GC scheduling (F4a only). One delayed startup pass
 * and a daily periodic pass call the shared `runRuntimeGc` on the same
 * `host`/`paths` as the Supervisor; passes never overlap, never block public
 * forwarding, and a self-held Supervisor `gc.lock` is passed by nonce so the
 * GC neither re-acquires nor releases it.
 */
import type { HostAdapter } from '@hermit/platform';
import { runRuntimeGc, runtimeGcGraceMs, type RuntimeGcOptions, type RuntimeGcSummary } from '@hermit/runtime/gc';
import type { HostPaths } from '@hermit/runtime/paths';

export const SUPERVISOR_GC_STARTUP_DELAY_MS = 60_000;
export const SUPERVISOR_GC_INTERVAL_MS = 24 * 60 * 60 * 1000;

export type SupervisorGcLogLevel = 'info' | 'warn' | 'error';

export interface SupervisorRuntimeGcOptions {
  paths: HostPaths;
  host: HostAdapter;
  log: (level: SupervisorGcLogLevel, msg: string, data?: Record<string, unknown>) => void;
  /** Current nonce of the Supervisor's self-held gc.lock, if any. */
  heldGcLockNonce?: () => string | null | undefined;
  startupDelayMs?: number;
  intervalMs?: number;
  now?: () => number;
  graceMs?: () => number;
  /** Test seam: defaults to `runRuntimeGc`. */
  run?: (options: RuntimeGcOptions) => Promise<RuntimeGcSummary>;
}

export class SupervisorRuntimeGc {
  private startupTimer: NodeJS.Timeout | null = null;
  private intervalTimer: NodeJS.Timeout | null = null;
  private inFlight: Promise<unknown> | null = null;
  private started = false;
  private stopped = false;

  constructor(private readonly options: SupervisorRuntimeGcOptions) {}

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    const startupDelay = Math.max(0, this.options.startupDelayMs ?? SUPERVISOR_GC_STARTUP_DELAY_MS);
    const interval = Math.max(1, this.options.intervalMs ?? SUPERVISOR_GC_INTERVAL_MS);
    this.startupTimer = setTimeout(() => {
      this.startupTimer = null;
      void this.trigger('supervisor_startup');
    }, startupDelay);
    this.startupTimer.unref?.();
    this.intervalTimer = setInterval(() => {
      void this.trigger('supervisor_periodic');
    }, interval);
    this.intervalTimer.unref?.();
  }

  async stop(timeoutMs = 5_000): Promise<void> {
    this.stopped = true;
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
    const pending = this.inFlight;
    if (!pending) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, Math.max(0, timeoutMs));
      timer.unref?.();
      pending.then(
        () => {
          clearTimeout(timer);
          resolve();
        },
        () => {
          clearTimeout(timer);
          resolve();
        },
      );
    });
  }

  private async trigger(trigger: 'supervisor_startup' | 'supervisor_periodic'): Promise<void> {
    if (this.stopped || this.inFlight) return;
    const nonce = this.options.heldGcLockNonce?.();
    const run = this.options.run ?? runRuntimeGc;
    const task = (async () => {
      try {
        await run({
          paths: this.options.paths,
          host: this.options.host,
          trigger,
          roleLayout: true,
          graceMs: this.options.graceMs ? this.options.graceMs() : runtimeGcGraceMs(process.env),
          ...(this.options.now ? { now: this.options.now } : {}),
          ...(nonce ? { heldGcLockNonce: nonce } : {}),
          log: (msg, data) => {
            this.options.log('info', msg, data);
          },
        });
      } catch (error) {
        this.options.log('warn', 'runtime_gc_failed', {
          trigger,
          reason: error instanceof Error ? error.message.slice(0, 200) : 'unknown',
        });
      }
    })();
    this.inFlight = task;
    try {
      await task;
    } finally {
      if (this.inFlight === task) this.inFlight = null;
    }
  }
}
