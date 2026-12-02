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
