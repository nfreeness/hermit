import { useEffect, useRef, useSyncExternalStore } from 'react';
import { isDialogOpen } from '../components/ui/Dialog';
import { readNavigationStatus, subscribeNavigation, type NavigationStatus } from './navigation';

/** Live back/forward availability for the window's trail; re-renders the caller. */
export function useNavigationStatus(): NavigationStatus {
  return useSyncExternalStore(subscribeNavigation, readNavigationStatus, readNavigationStatus);
}

export type HistoryMouseDirection = 'back' | 'forward';

/**
 * The mouse's side buttons (button 3 = back, 4 = forward).
 *
 * Chromium performs a native history navigation for these buttons as soon as
 * it sees them, so they are intercepted in the capture phase on the window and
 * handed to the caller instead: on the workspace they move the app's trail, on
 * the full-screen settings page back is the settings back control and forward
 * is a no-op. Only trusted presses count, and an open dialog keeps the buttons
 * for itself. Every enabled surface still consumes them, so a press never
 * falls through to the browser's own history.
 */
export function useHistoryMouseButtons(
  enabled: boolean,
  onSideButton: (direction: HistoryMouseDirection) => void,
): void {
  const handlerRef = useRef(onSideButton);
  handlerRef.current = onSideButton;
  useEffect(() => {
    if (!enabled) return;
    const consume = (event: MouseEvent): boolean => {
      if (event.button !== 3 && event.button !== 4) return false;
      if (!event.isTrusted) return false;
      event.preventDefault();
      event.stopPropagation();
      return true;
    };
    const press = (event: MouseEvent) => {
      consume(event);
    };
    const release = (event: MouseEvent) => {
      if (!consume(event) || isDialogOpen()) return;
      handlerRef.current(event.button === 3 ? 'back' : 'forward');
    };
    window.addEventListener('mousedown', press, true);
    window.addEventListener('mouseup', release, true);
    window.addEventListener('auxclick', press, true);
    return () => {
      window.removeEventListener('mousedown', press, true);
      window.removeEventListener('mouseup', release, true);
      window.removeEventListener('auxclick', press, true);
    };
  }, [enabled]);
}
