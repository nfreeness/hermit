import { useEffect, useState } from 'react';

/**
 * The one query that separates the phone shell from the desktop shell.
 * `pointer: coarse` matters: a narrow desktop window keeps the desktop
 * layout and only collapses its panels.
 */
export const MOBILE_QUERY = '(max-width: 860px) and (pointer: coarse)';

/** Subscribe to a media query; the value updates when the window crosses it. */
export function useMediaQuery(query: string): boolean {
  const [matches, setMatches] = useState(() =>
    typeof window === 'undefined' ? false : window.matchMedia(query).matches,
  );
  useEffect(() => {
    const media = window.matchMedia(query);
    const onChange = () => setMatches(media.matches);
    media.addEventListener('change', onChange);
    setMatches(media.matches);
    return () => media.removeEventListener('change', onChange);
  }, [query]);
  return matches;
}

/** Whether the current window is the phone shell. */
export function usePhoneLayout(): boolean {
  return useMediaQuery(MOBILE_QUERY);
}

/** Whether this window is currently the phone layout. */
export function isPhoneLayout(): boolean {
  return typeof window !== 'undefined' && window.matchMedia(MOBILE_QUERY).matches;
}

/**
 * A touch-first pointer means a field that takes focus opens a software
 * keyboard over the page. It is deliberately wider than `MOBILE_QUERY`: an
 * iPad in landscape keeps the desktop layout at 1024px but still has only a
 * touch screen, so the two questions are not the same one.
 */
export const TOUCH_QUERY = '(pointer: coarse)';
