/**
 * Renderer crash policy.
 *
 * A window is only a viewport, so a dead renderer leaves a blank frame without
 * losing any conversation: the page can simply be loaded again. What must not
 * happen is an endless reload loop — a page that keeps dying (a long session
 * hitting the V8 heap ceiling, a broken build) gets two automatic reloads in a
 * minute and then a native dialog, where the user decides.
 */
export const CRASH_RELOAD_LIMIT = 2;
export const CRASH_WINDOW_MS = 60_000;

/** `clean-exit` is Electron retiring the renderer as part of a normal close. */
export function shouldReloadAfterCrash(reason: string): boolean {
  return reason !== 'clean-exit';
}

/** Sliding-window budget for one window's automatic reloads. */
export class CrashLoopGuard {
  private crashes: number[] = [];

  /** Records a crash at `now` and says whether another automatic reload fits. */
  record(now: number): boolean {
    this.crashes = this.crashes.filter((at) => now - at < CRASH_WINDOW_MS);
    this.crashes.push(now);
    return this.crashes.length <= CRASH_RELOAD_LIMIT;
  }

  /** A user-requested reload starts a fresh budget. */
  reset(): void {
    this.crashes = [];
  }
}

/** URLs carry the session token; the log keeps the route, not the secret. */
export function loggedUrl(raw: string): string {
  try {
    const url = new URL(raw);
    url.searchParams.delete('token');
    return url.toString();
  } catch {
    return raw;
  }
}

/**
 * Renderer memory watch.
 *
 * A heap that grows for hours is invisible until it dies, so the shell samples
 * each renderer once a minute. A line is only worth writing when the window is
 * far above what a transcript needs; the cooldown keeps a window that stays
 * large from filling the log. Sampling never kills or reloads anything.
 */
export const MEMORY_SAMPLE_INTERVAL_MS = 60_000;
/** 1.5 GiB working set: the observed trouble zone, not a healthy window. */
export const MEMORY_LOG_THRESHOLD_KB = 1_572_864;
export const MEMORY_LOG_COOLDOWN_MS = 10 * 60_000;
/**
 * A renderer that cannot answer a heap read within this deadline is hung, and
 * the verdict is the sample we wanted anyway. Without it one stuck page keeps
 * the read pending for as long as the page is hung.
 */
export const MEMORY_EXEC_TIMEOUT_MS = 5_000;

export function memoryLogDue(privateKb: number, now: number, lastLoggedAt: number | null): boolean {
  if (privateKb < MEMORY_LOG_THRESHOLD_KB) return false;
  return lastLoggedAt === null || now - lastLoggedAt >= MEMORY_LOG_COOLDOWN_MS;
}

/** The promise's value, or `undefined` once `ms` elapses without a settle. */
export function settleWithin<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(undefined);
      },
    );
  });
}
