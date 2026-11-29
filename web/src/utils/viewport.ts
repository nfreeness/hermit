/**
 * Phones: the on-screen keyboard shrinks the visual viewport but leaves the
 * layout viewport — and `100dvh` — at full height on iOS. The shell then keeps
 * its full-screen height underneath the keyboard, and the browser nudges the
 * visual viewport up to reveal the focused field, pushing the header (and the
 * top of the transcript) out of reach: they are above the visible area, and no
 * inner scroller can bring them back.
 *
 * Mirror the visual viewport into two custom properties so the shell shrinks to
 * what is actually visible and stays anchored at the top of it. Pinch zoom is
 * left alone: there the visual viewport shrinking is a magnifier, not a
 * keyboard, and rewriting the layout would reflow the page under the fingers.
 * iOS also auto-zooms a focused field with a font below 16px, so a zoom while a
 * field has focus still counts as the keyboard being open.
 */
export function installVisualViewportMetrics(): () => void {
  if (typeof window === 'undefined' || !window.visualViewport) return () => {};
  const root = document.documentElement;
  let frame = 0;

  const editing = () => {
    const element = document.activeElement as HTMLElement | null;
    if (!element) return false;
    return element.isContentEditable || element.tagName === 'INPUT' || element.tagName === 'TEXTAREA';
  };

  const sync = () => {
    frame = 0;
    const viewport = window.visualViewport;
    if (!viewport) return;
    if (viewport.scale > 1.01 && !editing()) {
      root.style.removeProperty('--app-height');
      root.style.removeProperty('--app-top');
      return;
    }
    root.style.setProperty('--app-height', `${Math.round(viewport.height)}px`);
    root.style.setProperty('--app-top', `${Math.round(viewport.offsetTop)}px`);
  };

  const schedule = () => {
    if (frame) return;
    frame = window.requestAnimationFrame(sync);
  };

  sync();
  const viewport = window.visualViewport;
  viewport.addEventListener('resize', schedule);
  viewport.addEventListener('scroll', schedule);
  window.addEventListener('resize', schedule);
  window.addEventListener('orientationchange', schedule);

  return () => {
    if (frame) window.cancelAnimationFrame(frame);
    viewport.removeEventListener('resize', schedule);
    viewport.removeEventListener('scroll', schedule);
    window.removeEventListener('resize', schedule);
    window.removeEventListener('orientationchange', schedule);
  };
}
