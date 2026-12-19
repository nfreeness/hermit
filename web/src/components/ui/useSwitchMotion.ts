import { useEffect, useState } from 'react';

/** A little past the 120ms track/thumb transition in `styles/controls.css`. */
const SWITCH_MOTION_MS = 160;

/**
 * Switches animate only when the user asked for the change. A click records
 * the value it wants; while `checked` catches up to it, the switch carries
 * `is-motion`. Values that arrive on their own (initial load, a refresh or a
 * push from another window) have no pending click and snap to their state.
 */
export function useSwitchMotion(checked: boolean) {
  const [pending, setPending] = useState<boolean | null>(null);
  const animating = pending !== null && checked === pending;

  useEffect(() => {
    if (!animating) return;
    const timer = window.setTimeout(() => setPending(null), SWITCH_MOTION_MS);
    return () => window.clearTimeout(timer);
  }, [animating]);

  return {
    animating,
    toggle: (onChange: (next: boolean) => void) => {
      const next = !checked;
      setPending(next);
      onChange(next);
    },
  };
}
