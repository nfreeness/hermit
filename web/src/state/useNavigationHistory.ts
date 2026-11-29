import { useEffect, useRef, useSyncExternalStore } from 'react';
import { isDialogOpen } from '../components/ui/Dialog';
import {
  moveNavigation,
  readNavigationStatus,
  subscribeNavigation,
  type NavigationStatus,
  type NavigationTabId,
} from './navigation';

/** Live back/forward availability for a tab; re-renders the caller. */
export function useNavigationStatus(tab: NavigationTabId): NavigationStatus {
  return useSyncExternalStore(
    subscribeNavigation,
    () => readNavigationStatus(tab),
    () => readNavigationStatus(tab),
  );
}

/**
 * The mouse's side buttons (button 3 = back, 4 = forward) for one tab.
 *
 * Chromium performs a native history navigation for these buttons as soon as
 * it sees them, so they are intercepted in the capture phase on the window and
 * handled here instead: the browser timeline is one line for the whole window,
 * while back/forward belongs to the tab. Only trusted presses count, and an
 * open dialog keeps the buttons for itself. A surface that hides the trail
 * (the maximized workbench) still consumes them, so a press never falls
 * through to the browser's own history.
 */
export function useHistoryMouseButtons(tab: NavigationTabId, enabled: boolean, allowMove = true): void {
  const allowMoveRef = useRef(allowMove);
  allowMoveRef.current = allowMove;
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
      if (!consume(event) || isDialogOpen() || !allowMoveRef.current) return;
      moveNavigation(tab, event.button === 3 ? 'back' : 'forward');
    };
    window.addEventListener('mousedown', press, true);
    window.addEventListener('mouseup', release, true);
    window.addEventListener('auxclick', press, true);
    return () => {
      window.removeEventListener('mousedown', press, true);
      window.removeEventListener('mouseup', release, true);
      window.removeEventListener('auxclick', press, true);
    };
  }, [tab, enabled]);
}
