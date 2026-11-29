/**
 * Supervision budget for a server that exited without being asked to.
 *
 * `MAX_RESTART_ATTEMPTS` bounds a crash loop; `STABLE_AFTER_MS` is how long a
 * fresh server must stay up before the next crash starts from the shortest
 * delay again. One-off crashes come back in about a second; a permanently
 * broken server backs off, then stops and lets the shell say so.
 */
export const MAX_RESTART_ATTEMPTS = 6;
export const STABLE_AFTER_MS = 30_000;

const RESTART_DELAY_BASE_MS = 1_000;
const RESTART_DELAY_MAX_MS = 30_000;

/** Delay before restart attempt `attempt` (1-based): 1s, 2s, 4s … capped. */
export function restartDelay(attempt: number): number {
  const step = Math.max(1, Math.trunc(attempt));
  return Math.min(RESTART_DELAY_MAX_MS, RESTART_DELAY_BASE_MS * 2 ** (step - 1));
}
