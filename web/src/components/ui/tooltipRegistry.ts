/**
 * Only one tooltip may be visible at a time, no matter which primitive owns
 * it (`Tip` or `TipGroup`). Every tooltip claims this slot when it opens;
 * claiming hides whatever was showing. Without it, sweeping the pointer over
 * a column of buttons lets each row's bubble pop on its own and stack up.
 */
type Hider = () => void;

const holders = new Map<object, Hider>();

/** Claim the slot for `token`, hiding every other visible tooltip first. */
export function claimTooltip(token: object, hide: Hider): void {
  // Snapshot: a hider releases itself while we iterate.
  for (const [other, otherHide] of [...holders]) {
    if (other !== token) otherHide();
  }
  holders.set(token, hide);
}

/** Give the slot back; called whenever a tooltip hides or unmounts. */
export function releaseTooltip(token: object): void {
  holders.delete(token);
}

/**
 * A click dismisses the tip that was showing. The button under the pointer is
 * often replaced by the click itself (a rail destination swaps the whole
 * shell), and the browser re-sends `pointerenter` to the new element — which
 * would pop the same tip straight back up. The trigger's identity cannot
 * survive that remount, so the rule is positional: while the pointer stays
 * where the click landed, no tip opens; as soon as it moves, hover works
 * again. Suppression is module-level because the new trigger is a different
 * element.
 */
const SUPPRESS_RADIUS = 4;
let suppressedUntil = 0;
let suppressedPoint: { x: number; y: number } | null = null;

export function suppressTooltips(point?: { x: number; y: number }, ms = 500): void {
  suppressedUntil = Date.now() + ms;
  suppressedPoint = point ?? null;
}

export function tooltipsSuppressed(point?: { x: number; y: number }): boolean {
  if (Date.now() >= suppressedUntil) return false;
  // A caller without coordinates (window blur) has nothing to compare, so the
  // slot stays muted for the brief window instead of guessing.
  if (!suppressedPoint || !point) return true;
  const dx = point.x - suppressedPoint.x;
  const dy = point.y - suppressedPoint.y;
  return dx * dx + dy * dy <= SUPPRESS_RADIUS * SUPPRESS_RADIUS;
}
