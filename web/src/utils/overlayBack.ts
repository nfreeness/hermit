import { useEffect, useRef, useState } from 'react';
import { MOBILE_QUERY, isPhoneLayout } from './media';

/**
 * One history guard for every phone overlay.
 *
 * A phone has a single system back gesture. While an overlay is on screen that
 * gesture must close the overlay, not navigate the page underneath it. Dialogs,
 * action sheets and the image/file previews all register here:
 *
 * - The first open pushes one history entry (marked `mobileOverlay`).
 * - Back pops it; the top-most registered overlay closes. If another overlay
 *   remains, the entry is pushed again so the next back closes that one too.
 * - Closing from the UI pops the entry as bookkeeping; the pop is consumed
 *   here so the app's navigation handler does not treat it as a page change.
 *
 * `App` calls `consumeOverlayBack` before its own popstate logic. The module
 * is inert on the desktop shell, which keeps its existing history behaviour.
 */

type Close = () => void | boolean;

const stack: Close[] = [];
/** Token of the guard entry we pushed, or null when none is current. */
let guardToken: string | null = null;
let releaseTimer: number | null = null;
/** A `history.back()` we issued ourselves; the next pop is bookkeeping. */
let expectReleasePop = false;
let tokenSeq = 0;

function overlayMarker(): string | undefined {
  return (window.history.state as { mobileOverlay?: string } | null)?.mobileOverlay;
}

function armGuard(): void {
  if (guardToken || !isPhoneLayout()) return;
  tokenSeq += 1;
  guardToken = `overlay-${tokenSeq}-${Date.now()}`;
  window.history.pushState({ ...(window.history.state ?? {}), mobileOverlay: guardToken }, '', window.location.href);
}

function releaseGuard(): void {
  releaseTimer = null;
  if (stack.length > 0 || !guardToken) return;
  const token = guardToken;
  guardToken = null;
  // A page was pushed on top of the guard: leave that navigation alone. The
  // stale entry stays in history and is swallowed by `consumeOverlayBack`.
  if (overlayMarker() !== token) return;
  expectReleasePop = true;
  window.history.back();
}

function scheduleRelease(): void {
  if (releaseTimer !== null) window.clearTimeout(releaseTimer);
  releaseTimer = window.setTimeout(releaseGuard, 0);
}

/**
 * Hand the back gesture back to navigation before the app pushes a new page.
 * A menu, sheet or preview that stayed registered would otherwise sit under
 * that push: the next back would close the overlay while the URL and the page
 * on screen had already moved on.
 *
 * The guard entry itself is kept as a duplicate of the page underneath, with
 * its marker removed. Popping it here would race the push that follows, and
 * the browser would then pop the new page instead.
 */
export function dismissPhoneOverlays(): void {
  if (!isPhoneLayout()) return;
  // Empty the stack before closing: the unmount cleanups run later and must
  // not schedule another release for entries already handled here.
  const closes = stack.splice(0, stack.length);
  for (const close of closes) close();
  if (releaseTimer !== null) {
    window.clearTimeout(releaseTimer);
    releaseTimer = null;
  }
  if (!guardToken) return;
  if (overlayMarker() === guardToken) {
    const state = { ...(window.history.state ?? {}) } as Record<string, unknown>;
    delete state.mobileOverlay;
    window.history.replaceState(state, '', window.location.href);
  }
  guardToken = null;
}

/**
 * Give an overlay the phone back gesture. Call with `open` true only while the
 * overlay is on screen; `onClose` runs when back dismisses it. Returning
 * `false` keeps the overlay registered (a dialog that is mid-request does not
 * close), and the guard entry is re-armed for the next back. The hook is a
 * no-op on the desktop shell.
 */
export function useOverlayBack(open: boolean, onClose: Close): void {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  // A window can cross the breakpoint while an overlay is open (a tablet
  // rotating, a small desktop window resizing). Guard membership follows the
  // layout, so the entry is armed or dropped with it.
  const [phone, setPhone] = useState(isPhoneLayout);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const media = window.matchMedia(MOBILE_QUERY);
    const onChange = () => setPhone(media.matches);
    onChange();
    media.addEventListener('change', onChange);
    return () => media.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    if (!open || !phone) return;
    // A pending release means the last overlay closed and a new one opened in
    // the same commit (a sheet handing over to a dialog). Reuse its entry.
    if (releaseTimer !== null) {
      window.clearTimeout(releaseTimer);
      releaseTimer = null;
    }
    const close = () => closeRef.current();
    stack.push(close);
    armGuard();
    return () => {
      const index = stack.lastIndexOf(close);
      if (index >= 0) stack.splice(index, 1);
      if (stack.length === 0) scheduleRelease();
    };
  }, [open, phone]);
}

/**
 * Whether a guarded overlay is on screen. Tab swipes consult this so a
 * dropdown or sheet keeps the page still until it is dismissed.
 */
export function isOverlayOpen(): boolean {
  return stack.length > 0;
}

/**
 * Reconcile the current popstate with the overlay stack. Returns true when the
 * pop belonged to an overlay; the caller must then skip navigation.
 */
export function consumeOverlayBack(): boolean {
  if (expectReleasePop) {
    expectReleasePop = false;
    return true;
  }
  if (stack.length === 0) {
    // Only a guard entry left over from a navigation that pushed over it.
    // Swallowing the step is right: the URL already names the page on screen.
    return overlayMarker() !== undefined;
  }
  // Do not pop before calling: the overlay may refuse to close (a dialog is
  // waiting for a request), in which case it stays registered and needs a
  // fresh guard entry or the next back would navigate the page underneath.
  const close = stack[stack.length - 1];
  const stays = close?.() === false;
  if (!stays) stack.pop();
  guardToken = null;
  // The next back must close the next overlay, so put the guard back.
  if (stack.length > 0) armGuard();
  return true;
}
