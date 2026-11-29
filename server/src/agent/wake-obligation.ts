/**
 * The wake a settled background task owes this run.
 *
 * A task's completion notification is queued inside the CLI, but the CLI may
 * do real work before its wake-up turn produces a frame — auto-compaction of a
 * large transcript is one, measured at tens of seconds to minutes. The run must
 * stay open until that turn starts or the process is gone. A clock is only the
 * leak guard; it is never the close condition.
 *
 * `enter` records the debt when a background notification settles.
 * `beginWaiting` re-anchors the guard when the last live task leaves and the
 * run actually starts waiting. `progress` keeps a working CLI from being
 * mistaken for a stuck one. `clear` is the debt being answered.
 */
export const WAKE_HARD_LIMIT_MS = 15 * 60_000;

export class WakeObligation {
  private owed = false;
  private lastProgressAt = 0;

  /** A background task settled; its wake-up turn is now owed. */
  enter(now: number): void {
    this.owed = true;
    this.lastProgressAt = now;
  }

  /**
   * The last live task left and the run is waiting for the wake-up turn.
   * Anchoring here — not at `enter` — keeps a long task from spending the guard
   * before the wait even begins.
   */
  beginWaiting(now: number): void {
    if (!this.owed) return;
    this.lastProgressAt = now;
  }

  /** Any frame that proves the CLI is still working. */
  progress(now: number): void {
    if (!this.owed) return;
    this.lastProgressAt = now;
  }

  /** A real turn started, or the process is gone. */
  clear(): void {
    this.owed = false;
    this.lastProgressAt = 0;
  }

  pending(): boolean {
    return this.owed;
  }

  /** Time left before the guard fires; 0 when nothing is owed. */
  remainingMs(now: number): number {
    if (!this.owed) return 0;
    return Math.max(0, WAKE_HARD_LIMIT_MS - (now - this.lastProgressAt));
  }

  /**
   * The guard expired with no progress. The caller must still recheck
   * `pending()` and live tasks before releasing: a frame can land between the
   * timer firing and the close.
   */
  expired(now: number): boolean {
    return this.owed && now - this.lastProgressAt >= WAKE_HARD_LIMIT_MS;
  }
}
