import { useEffect, useLayoutEffect, useReducer, useRef, type ReactNode, type RefObject } from 'react';
import { VIRTUAL_OVERSCAN, VIRTUALIZE_AFTER_ROWS } from '../../state/memoryBudget';
import { KeyedRowMetrics } from '../../utils/virtualRows';

export interface VirtualListProps<T> {
  items: readonly T[];
  renderItem: (item: T, index: number) => ReactNode;
  itemKey: (item: T, index: number) => string;
  /** The element that actually scrolls; rows are positioned relative to it. */
  scrollerRef: RefObject<HTMLElement | null>;
  className?: string;
  estimateHeight?: number;
  /** Flex gap between rendered rows (and spacers) in the list container. */
  gap?: number;
  overscan?: number;
  /** Lists at or below this length render in full, preserving simple DOM order. */
  threshold?: number;
  /** Optional aria label for the list container. */
  ariaLabel?: string;
  /** Scroll the row with this key into view once per nonce (e.g. after moving a session). */
  reveal?: { key: string; nonce: number } | null;
}

interface Viewport {
  scrollTop: number;
  height: number;
  listTop: number;
}

/**
 * A vertical list that mounts only the viewport rows plus `overscan` on each
 * side once it grows past `threshold`. Measurements are keyed by item key, so
 * pinned sections, drag reorders and list insertions keep surviving rows'
 * heights instead of applying them to whatever now sits at the old index.
 *
 * The component is deliberately layout-agnostic: callers pass the scroll
 * container ref, so it works inside the desktop sidebar, the phone drawer and
 * any other scroll pane without a second scrollbar. Because several lists can
 * share one scroller, the list's offset is re-read on layout changes of its
 * ancestors and siblings, not only when the list itself resizes.
 */
export function VirtualList<T>({
  items,
  renderItem,
  itemKey,
  scrollerRef,
  className,
  estimateHeight = 56,
  gap = 0,
  overscan = VIRTUAL_OVERSCAN,
  threshold = VIRTUALIZE_AFTER_ROWS,
  ariaLabel,
  reveal,
}: VirtualListProps<T>) {
  const revealHandledRef = useRef<number | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const metricsRef = useRef<KeyedRowMetrics | null>(null);
  if (metricsRef.current === null) metricsRef.current = new KeyedRowMetrics(estimateHeight, gap);
  const metrics = metricsRef.current;
  metrics.setGap(gap);
  const keys = items.map((item, index) => itemKey(item, index));
  metrics.setKeys(keys);
  const [, forceRender] = useReducer((value: number) => value + 1, 0);
  const viewportRef = useRef<Viewport>({ scrollTop: 0, height: 0, listTop: 0 });
  const readRef = useRef<(() => void) | null>(null);

  const virtualized = items.length > threshold;

  useEffect(() => {
    if (!virtualized) {
      readRef.current = null;
      return;
    }
    const scroller = scrollerRef.current;
    const list = listRef.current;
    if (!scroller || !list) return;
    let frame = 0;
    const read = () => {
      frame = 0;
      const scrollerRect = scroller.getBoundingClientRect();
      const listRect = list.getBoundingClientRect();
      const paddingTop = Number.parseFloat(window.getComputedStyle(list).paddingTop) || 0;
      const next: Viewport = {
        scrollTop: scroller.scrollTop,
        height: scroller.clientHeight,
        // The list's content origin in the scroller's content coordinates.
        listTop: listRect.top - scrollerRect.top + scroller.scrollTop + paddingTop,
      };
      const previous = viewportRef.current;
      if (
        Math.abs(previous.scrollTop - next.scrollTop) < 0.5 &&
        previous.height === next.height &&
        Math.abs(previous.listTop - next.listTop) < 0.5
      ) {
        return;
      }
      viewportRef.current = next;
      forceRender();
    };
    const schedule = () => {
      if (frame === 0) frame = window.requestAnimationFrame(read);
    };
    readRef.current = read;
    read();
    scroller.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(schedule);
    const observed = new Set<Element>();
    const observe = (element: Element | null) => {
      if (!observer || !element || observed.has(element)) return;
      observed.add(element);
      observer.observe(element);
    };
    const observeLayout = () => {
      observe(scroller);
      observe(list);
      let node: Element | null = list.parentElement;
      while (node && node !== scroller.parentElement) {
        observe(node);
        node = node.parentElement;
      }
      for (const child of scroller.children) observe(child);
    };
    observeLayout();
    const mutationObserver =
      typeof MutationObserver === 'undefined'
        ? null
        : new MutationObserver(() => {
            observeLayout();
            schedule();
          });
    mutationObserver?.observe(scroller, { childList: true });
    return () => {
      if (frame !== 0) window.cancelAnimationFrame(frame);
      readRef.current = null;
      scroller.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
      observer?.disconnect();
      mutationObserver?.disconnect();
    };
  }, [virtualized, scrollerRef]);

  // Re-read geometry after every commit: a sibling expanding above this list
  // can move it without resizing the list or firing a scroll event.
  useLayoutEffect(() => {
    readRef.current?.();
  });

  const top = viewportRef.current.scrollTop - viewportRef.current.listTop;
  const range = virtualized
    ? metrics.range(top, viewportRef.current.height, overscan)
    : { start: 0, end: items.length, before: 0, after: 0, totalHeight: metrics.totalHeight };
  const before = virtualized && range.start > 0 ? Math.max(0, metrics.offsetOfIndex(range.start) - gap) : 0;
  const after =
    virtualized && range.end < items.length ? Math.max(0, metrics.totalHeight - metrics.offsetOfIndex(range.end)) : 0;

  useLayoutEffect(() => {
    if (!virtualized) return;
    const list = listRef.current;
    if (!list) return;
    let changed = false;
    for (const element of list.querySelectorAll<HTMLElement>('[data-virtual-key]')) {
      const key = element.dataset.virtualKey;
      if (key === undefined) continue;
      const height = element.getBoundingClientRect().height;
      if (metrics.measure(key, height)) changed = true;
    }
    if (changed) forceRender();
  });

  // When the list shrinks back below the threshold, stale measurements would
  // only misplace the full render; drop them so a later virtualization starts
  // from fresh estimates.
  useEffect(() => {
    if (!virtualized) metrics.clearMeasurements();
  }, [virtualized, metrics]);

  // Bring a requested row into view after a move or other cross-container
  // jump. Runs after every render because an expanding Collapse, a virtualized
  // range change, or newly patched session data can make the row available on
  // a later pass; once it is visible the nonce is marked handled.
  useEffect(() => {
    if (!reveal || revealHandledRef.current === reveal.nonce) return;
    const scroller = scrollerRef.current;
    const list = listRef.current;
    if (!scroller || !list) return;
    if (metrics.indexOfKey(reveal.key) < 0) return;
    if (scroller.clientHeight <= 0 || list.getClientRects().length === 0) return;
    const listStyle = window.getComputedStyle(list);
    if (listStyle.display === 'none' || listStyle.visibility === 'hidden') return;
    const scrollerRect = scroller.getBoundingClientRect();
    const paddingTop = Number.parseFloat(listStyle.paddingTop) || 0;
    const margin = 12;
    const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    let row: HTMLElement | null = null;
    for (const element of list.querySelectorAll<HTMLElement>('[data-virtual-key]')) {
      if (element.dataset.virtualKey === reveal.key) {
        row = element;
        break;
      }
    }
    if (row) {
      const rowRect = row.getBoundingClientRect();
      if (rowRect.height <= 0) return;
      const above = rowRect.top - scrollerRect.top;
      const below = rowRect.bottom - scrollerRect.bottom;
      if (above >= 0 && below <= 0) {
        revealHandledRef.current = reveal.nonce;
        return;
      }
      const centered = Math.max(margin, (scroller.clientHeight - rowRect.height) / 2);
      const next = Math.max(0, Math.min(maxScroll, scroller.scrollTop + above - centered));
      if (Math.abs(next - scroller.scrollTop) > 0.5) {
        scroller.scrollTop = next;
        readRef.current?.();
      }
      const settled = row.getBoundingClientRect();
      if (settled.top - scrollerRect.top >= 0 && settled.bottom - scrollerRect.bottom <= 0) {
        revealHandledRef.current = reveal.nonce;
      }
      return;
    }
    if (!virtualized) return;
    const offset = metrics.offsetOfKey(reveal.key);
    if (offset === null) return;
    const listTop = list.getBoundingClientRect().top - scrollerRect.top + scroller.scrollTop + paddingTop;
    const rowHeight = metrics.heightOfKey(reveal.key);
    const centered = Math.max(margin, (scroller.clientHeight - rowHeight) / 2);
    const next = Math.max(0, Math.min(maxScroll, listTop + offset - centered));
    if (Math.abs(next - scroller.scrollTop) > 0.5) {
      scroller.scrollTop = next;
      readRef.current?.();
    } else {
      readRef.current?.();
    }
  });

  const visible: ReactNode[] = [];
  for (let index = range.start; index < range.end; index += 1) {
    const item = items[index] as T;
    const key = keys[index] as string;
    visible.push(
      <div key={key} data-virtual-row={index} data-virtual-key={key}>
        {renderItem(item, index)}
      </div>,
    );
  }

  return (
    <div className={className} ref={listRef} aria-label={ariaLabel}>
      {before > 0 && <div aria-hidden style={{ height: before, flex: 'none' }} />}
      {visible}
      {after > 0 && <div aria-hidden style={{ height: after, flex: 'none' }} />}
    </div>
  );
}
