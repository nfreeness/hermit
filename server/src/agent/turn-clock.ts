/**
 * Activity accounting for one UI turn.
 *
 * The clock a turn shows is the model's working time, matching the CLI's own
 * `turn_duration`: a run paused on background work is not working, so that
 * stretch must not grow the number. Time is accumulated per activity segment
 * instead of subtracting timestamps, because a turn can pause and resume any
 * number of times before it ends.
 */
export interface TurnClock {
  /** When this turn began; the UI clock's origin. */
  turnStartedAt: string;
  /** Activity completed before the current segment, in milliseconds. */
  activeMs: number;
  /** Start of the current activity segment; null while the turn is paused. */
  activeSince: number | null;
}

/** A turn that starts working at `now`. */
export function startTurnClock(now: number): TurnClock {
  return { turnStartedAt: new Date(now).toISOString(), activeMs: 0, activeSince: now };
}

/** Close the current activity segment and bank its time. Idempotent. */
export function settleTurnClock(clock: TurnClock, now: number): void {
  if (clock.activeSince === null) return;
  clock.activeMs += Math.max(0, now - clock.activeSince);
  clock.activeSince = null;
}

/** Open a new activity segment after a pause. Idempotent. */
export function resumeTurnClock(clock: TurnClock, now: number): void {
  if (clock.activeSince !== null) return;
  clock.activeSince = now;
}

/**
 * Begin another turn in the same run: a message sent after the previous turn
 * ended opens its own turn, so the clock restarts at this moment.
 */
export function beginTurnClock(clock: TurnClock, now: number): void {
  clock.turnStartedAt = new Date(now).toISOString();
  clock.activeMs = 0;
  clock.activeSince = now;
}

/** Activity up to `now`, including the open segment. */
export function activeMsAt(clock: TurnClock, now: number): number {
  if (clock.activeSince === null) return clock.activeMs;
  return clock.activeMs + Math.max(0, now - clock.activeSince);
}
