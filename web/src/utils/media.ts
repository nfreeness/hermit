/**
 * The one query that separates the phone shell from the desktop shell.
 * `pointer: coarse` matters: a narrow desktop window keeps the desktop
 * layout and only collapses its panels.
 */
export const MOBILE_QUERY = '(max-width: 860px) and (pointer: coarse)';

/** Whether this window is currently the phone layout. */
export function isPhoneLayout(): boolean {
  return typeof window !== 'undefined' && window.matchMedia(MOBILE_QUERY).matches;
}
