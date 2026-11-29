import { useEffect } from 'react';
import { getViewId } from './viewId';
import { browserLocalStorage, writeJson } from './viewStorage';
import { isAnyWindowFocused, isSessionWatched, prunePresence, readPresence, PRESENCE_KEY } from './presenceCore';

export {
  isAnyWindowFocused,
  isSessionWatched,
  parsePresence,
  prunePresence,
  readPresence,
  STALE_MS,
  type PresenceEntry,
  type PresenceMap,
} from './presenceCore';

const HEARTBEAT_MS = 15_000;

function localVisibility(): { visible: boolean; focused: boolean } {
  if (typeof document === 'undefined') return { visible: true, focused: true };
  const visible = document.visibilityState === 'visible';
  const focused = typeof document.hasFocus === 'function' ? document.hasFocus() : true;
  return { visible, focused };
}

export function publishPresence(input: { sessionId: string | null; view: string }): void {
  const storage = browserLocalStorage();
  if (!storage) return;
  const map = prunePresence(readPresence(storage));
  map[getViewId()] = {
    sessionId: input.sessionId,
    view: input.view,
    ...localVisibility(),
    at: Date.now(),
  };
  writeJson(storage, PRESENCE_KEY, map);
}

export function clearPresence(): void {
  const storage = browserLocalStorage();
  if (!storage) return;
  const map = readPresence(storage);
  delete map[getViewId()];
  writeJson(storage, PRESENCE_KEY, map);
}

export function isSessionWatchedNow(sessionId: string): boolean {
  return isSessionWatched(readPresence(browserLocalStorage()), sessionId);
}

export function isAnyWindowFocusedNow(): boolean {
  const map = readPresence(browserLocalStorage());
  if (Object.keys(map).length === 0 && typeof document !== 'undefined') {
    return typeof document.hasFocus === 'function' ? document.hasFocus() : true;
  }
  return isAnyWindowFocused(map);
}

/**
 * Publish this window's view and keep it fresh. The entry is removed when the
 * component unmounts or the page is hidden behind a bfcache navigation.
 */
export function usePresence(sessionId: string | null, view: string): void {
  useEffect(() => {
    const publish = () => publishPresence({ sessionId, view });
    publish();
    const onVisibility = () => publish();
    const onFocus = () => publish();
    // `blur` can arrive before `document.hasFocus()` flips; let the task finish.
    const onBlur = () => window.setTimeout(publish, 0);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', onFocus);
    window.addEventListener('blur', onBlur);
    const timer = window.setInterval(publish, HEARTBEAT_MS);
    const onPageHide = () => clearPresence();
    window.addEventListener('pagehide', onPageHide);
    // A bfcache restore brings the page back without a focus or visibility
    // event on some browsers; republish so this window is watching again.
    window.addEventListener('pageshow', publish);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('blur', onBlur);
      window.clearInterval(timer);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', publish);
      clearPresence();
    };
  }, [sessionId, view]);
}
