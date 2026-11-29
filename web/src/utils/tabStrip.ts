import { useLayoutEffect } from 'react';
import type { RefObject } from 'react';

/**
 * Reveal a tab inside a horizontally scrolling strip, moving only as far as it
 * takes. Strips hide their scrollbar, so a tab created past the right edge
 * would otherwise stay clipped; scrolling here pushes the earlier tabs left
 * and brings the new one into view.
 *
 * Measured with rects rather than `scrollIntoView`: the strips sit inside panes
 * that may themselves scroll, and only the strip should move.
 */
export function revealTab(strip: HTMLElement | null, tab: HTMLElement | null): void {
  if (!strip || !tab) return;
  const box = strip.getBoundingClientRect();
  const target = tab.getBoundingClientRect();
  if (target.left < box.left) {
    strip.scrollLeft -= box.left - target.left;
  } else if (target.right > box.right) {
    strip.scrollLeft += target.right - box.right;
  }
}

/**
 * Keep the active pill in view when it changes and whenever the strip resizes.
 * The resize case matters because tabs size to their titles: widening the
 * labels (or narrowing the pane) can push the active tab out without the
 * selection itself changing.
 */
export function useRevealActiveTab<T extends HTMLElement>(
  stripRef: RefObject<T | null>,
  activeId: string | null,
  tabCount: number,
): void {
  useLayoutEffect(() => {
    const strip = stripRef.current;
    if (!strip) return;
    const reveal = () => revealTab(strip, strip.querySelector<HTMLElement>('.hm-tab.active'));
    reveal();
    // The strip's own box only changes when the pane resizes; a title that
    // grows a pill past the edge moves the strip's scrollWidth without changing
    // its box, so the pills are observed too.
    const observer = new ResizeObserver(reveal);
    observer.observe(strip);
    for (const tab of strip.querySelectorAll<HTMLElement>('.hm-tab')) observer.observe(tab);
    return () => observer.disconnect();
  }, [stripRef, activeId, tabCount]);
}
