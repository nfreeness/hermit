import { useCallback, useEffect, useRef } from 'react';

/**
 * Focus the first enabled row once a popover is actually placed. The panel is
 * `visibility: hidden` until floating-ui measures it, so a mount-time focus
 * call is ignored; `onPlaced` retries after placement resolves.
 */
export function useMenuFocus(enabled = true) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const moved = useRef(false);

  const focusFirst = useCallback(() => {
    if (moved.current) return;
    const button = panelRef.current?.querySelector<HTMLButtonElement>('button:not(:disabled)');
    if (!button || getComputedStyle(button).visibility === 'hidden') return;
    moved.current = true;
    button.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (enabled) focusFirst();
  }, [enabled, focusFirst]);

  return { panelRef, focusFirst };
}
