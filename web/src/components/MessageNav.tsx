import { useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { Item } from '@hermit/protocol';
import { t } from '@lingui/core/macro';
import type { ViewRow } from '../state/rowDesc';
import { useViewRowItems } from '../state/clientStoreHooks';
import {
  OUTLINE_MAX_DOM_TICKS,
  OUTLINE_MIN_ENTRIES,
  sampleOutlineEntries,
  windowOutlineBounds,
  type OutlineNavEntry,
} from '../state/outline';

/**
 * Where a clicked tick parks its prompt: the prompt's top edge sits this far
 * below the transcript viewport top. It must stay above `ACTIVE_LINE_PX` so
 * the target becomes the highlighted entry the moment the scroll lands —
 * otherwise the rail highlights the previous question after every jump.
 */
export const NAV_JUMP_TOP_OFFSET_PX = 12;

/**
 * The viewport line that decides which prompt is "current": the last prompt
 * whose top has crossed this line owns the reading position.
 */
const ACTIVE_LINE_PX = 40;

/** How long the optimistic highlight may outlive geometry before it gives up. */
const PENDING_SAFETY_MS = 3000;

/** A turn must poke this far into the viewport bottom before it lights up. */
const VISIBLE_BOTTOM_PAD_PX = 8;

function textOf(item: Item): string {
  if (item.kind === 'assistant') {
    return item.blocks
      .filter((block): block is Extract<typeof block, { kind: 'text' }> => block.kind === 'text')
      .map((block) => block.text)
      .join('\n')
      .trim();
  }
  if (item.kind === 'user') return item.text.trim();
  if (item.kind === 'recap') return item.text.trim();
  return '';
}

/** Resolves the preview answer on hover, reading only the rows involved. */
function NavPreview({
  entry,
  answerRows,
  questionTools,
}: {
  entry: OutlineNavEntry;
  answerRows: readonly ViewRow[] | undefined;
  questionTools: ReadonlySet<string>;
}) {
  const rows = answerRows ?? [];
  const items = useViewRowItems(rows, questionTools);
  if (!entry.loaded) return null;
  let answer = '';
  for (const item of items) {
    if (item?.kind !== 'assistant') continue;
    const text = textOf(item);
    if (text) answer = text;
  }
  if (!answer) return null;
  return <div className="preview-answer">{answer}</div>;
}

/**
 * Binary search for the last entry whose top is at or above `limit`.
 *
 * Tops are monotonic in document order, so this is the same answer as the
 * linear scan it replaces, at O(log n) geometry reads per scroll frame instead
 * of one per tick. Callers supply true geometry for loaded rows (mounted DOM
 * or virtualizer `rowTop`) and outline-relative `-∞` / `+∞` for unloaded rows
 * above/below the loaded window — never treat every unmounted row as `-∞`.
 */
function lastIndexAtOrBelow(count: number, limit: number, topAt: (index: number) => number, inclusive = true): number {
  let lo = 0;
  let hi = count - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const top = topAt(mid);
    if (inclusive ? top <= limit : top < limit) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

/**
 * Rail on the left edge of the transcript: one tick per user
 * message in the merged session outline, hover for a question/answer preview,
 * click to jump. Ticks come from the merged outline, not just the loaded window,
 * so trimming, following the tail, or switching sessions never removes them.
 */
export function MessageNav({
  entries: allEntries,
  rows,
  questionTools,
  onJump,
  rowTop,
  outlineTotal,
  outlineLoaded,
  pendingJumpId,
  outlineRemaining,
  outlineLoadingMore,
  outlineCanLoadMore,
  onLoadMoreOutline,
}: {
  /** Merged session outline entries (outline + loaded window + live local rows). */
  entries: readonly OutlineNavEntry[];
  /** Loaded window rows, used for answer previews and geometry keys. */
  rows: readonly ViewRow[];
  questionTools: ReadonlySet<string>;
  onJump: (entry: OutlineNavEntry) => void;
  /** Viewport top of a row key when the row is unmounted (virtualized). */
  rowTop?: (rowKey: string) => number | null;
  /** Data-layer total (outline total, never less than merged entries). */
  outlineTotal?: number;
  /** Data-layer loaded count (merged entries, never less than merged entries). */
  outlineLoaded?: number;
  /** Entry the app is still locating after an async jump; keeps it pending. */
  pendingJumpId?: string | null;
  /** Unloaded older outline entries still available on the server. */
  outlineRemaining?: number;
  outlineLoadingMore?: boolean;
  /** Whether an older-page cursor exists for the explicit load control. */
  outlineCanLoadMore?: boolean;
  onLoadMoreOutline?: () => void;
}) {
  const [hover, setHover] = useState<{ id: string; top: number; left: number } | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [currentId, setCurrentId] = useState<string | null>(null);
  // Turns whose content is on screen. They light up alongside the active one:
  // a short tail cannot lift its prompt to the active line, so the previous
  // turn's last rows remain visible and must read as "you are looking at this
  // too". Stored as ids so a measurement/render gap cannot shift the range.
  const [visibleRange, setVisibleRange] = useState<{
    startId: string;
    endId: string;
  } | null>(null);
  // The clicked tick lights up immediately and keeps the highlight while the
  // smooth scroll (or an async outline/around load) travels; geometry takes
  // over once it agrees.
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [hasRoom, setHasRoom] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const pendingTimerRef = useRef<number | null>(null);
  const pendingJumpRef = useRef<string | null>(pendingJumpId ?? null);

  const entryIds = useMemo(() => allEntries.map((entry) => entry.id), [allEntries]);
  const entryRowKeys = useMemo(() => allEntries.map((entry) => entry.rowKey), [allEntries]);
  const entryLoaded = useMemo(() => allEntries.map((entry) => entry.loaded), [allEntries]);
  const entryOutlineIndices = useMemo(() => allEntries.map((entry) => entry.outlineIndex), [allEntries]);
  const bounds = useMemo(() => windowOutlineBounds(allEntries), [allEntries]);
  const hasBelowWindow = useMemo(
    () =>
      bounds !== null &&
      allEntries.some((entry) => !entry.loaded && entry.outlineIndex !== undefined && entry.outlineIndex > bounds.max),
    [allEntries, bounds],
  );
  const entryIndexById = useMemo(() => {
    const map = new Map<string, number>();
    allEntries.forEach((entry, index) => {
      map.set(entry.id, index);
    });
    return map;
  }, [allEntries]);
  // Rows following each user prompt inside the loaded window; only loaded
  // entries may preview these answers.
  const answerRowsByItem = useMemo(() => {
    const map = new Map<string, ViewRow[]>();
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      if (!row || row.desc.kind !== 'user') continue;
      const answerRows: ViewRow[] = [];
      for (let cursor = index + 1; cursor < rows.length; cursor += 1) {
        const next = rows[cursor];
        if (!next) continue;
        if (next.desc.kind === 'user') break;
        if (next.desc.kind === 'assistant') answerRows.push(next);
      }
      map.set(row.desc.id, answerRows);
    }
    return map;
  }, [rows]);

  // The rail only exists when the centred content column
  // leaves at least one rail width of gutter on its left. Otherwise it would
  // sit on top of the text in narrow panes (e.g. right sidebar open).
  useEffect(() => {
    const pane = rootRef.current?.parentElement;
    if (!pane) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      const list = pane.querySelector('.message-list');
      const paneWidth = pane.getBoundingClientRect().width;
      const contentWidth = Math.min(paneWidth, list?.getBoundingClientRect().width ?? paneWidth);
      setHasRoom((paneWidth - contentWidth) / 2 >= 44);
    };
    const schedule = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(measure);
    };
    measure();
    const observer = new ResizeObserver(schedule);
    observer.observe(pane);
    let list = pane.querySelector('.message-list');
    if (list) observer.observe(list);
    // A cold transcript can mount its list after the rail, and the pane keeps
    // the same width when it appears: without noticing the new node the rail
    // would stay measured against a missing column and never show.
    const mutations = new MutationObserver(() => {
      const next = pane.querySelector('.message-list');
      if (next === list) return;
      if (list) observer.unobserve(list);
      list = next;
      if (list) observer.observe(list);
      schedule();
    });
    mutations.observe(pane, { childList: true, subtree: true });
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      observer.disconnect();
      mutations.disconnect();
    };
  }, [rows.length]);

  useEffect(() => {
    const root = rootRef.current;
    const scroller = root?.parentElement?.querySelector<HTMLElement>('.messages');
    if (!scroller) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      if (entryIds.length === 0) {
        setCurrentId(null);
        setVisibleRange(null);
        return;
      }
      const container = scroller.getBoundingClientRect();
      const cache = new Map<number, number | null>();
      const measureLoaded = (index: number): number | null => {
        if (cache.has(index)) return cache.get(index) ?? null;
        const id = entryIds[index];
        const node = id ? scroller.querySelector(`[data-item-id="${CSS.escape(id)}"]`) : null;
        let top: number | null = null;
        if (node) {
          top = node.getBoundingClientRect().top;
        } else {
          const key = entryRowKeys[index];
          if (key && rowTop) top = rowTop(key);
        }
        cache.set(index, top);
        return top;
      };
      const approxLoadedTop = (index: number): number => {
        for (let step = 1; step <= 8; step += 1) {
          const previous = index - step;
          if (previous >= 0 && entryLoaded[previous]) {
            const top = measureLoaded(previous);
            if (top !== null) return top;
          }
          const next = index + step;
          if (next < entryIds.length && entryLoaded[next]) {
            const top = measureLoaded(next);
            if (top !== null) return top - 0.01;
          }
        }
        return container.top;
      };
      const topCache = new Map<number, number>();
      const topAt = (index: number): number => {
        const cached = topCache.get(index);
        if (cached !== undefined) return cached;
        const loaded = entryLoaded[index];
        let top: number;
        if (!loaded) {
          const itemIndex = entryOutlineIndices[index];
          const zone =
            itemIndex === undefined || bounds === null
              ? 'unknown'
              : itemIndex < bounds.min
                ? 'above'
                : itemIndex > bounds.max
                  ? 'below'
                  : 'within';
          if (zone === 'above') {
            top = Number.NEGATIVE_INFINITY;
          } else if (zone === 'below') {
            top = Number.POSITIVE_INFINITY;
          } else {
            // Window-interior/unindexed unloaded rows fall back to the nearest
            // measured window row instead of collapsing into -∞.
            top = approxLoadedTop(index);
          }
        } else {
          const measured = measureLoaded(index);
          top = measured !== null ? measured : approxLoadedTop(index);
        }
        topCache.set(index, top);
        return top;
      };
      const viewTop = container.top + ACTIVE_LINE_PX;
      // At the very bottom a short final answer cannot lift its prompt to the
      // line; the reader is unmistakably on the last turn, so say so — unless
      // the outline shows newer entries below the loaded window, in which case
      // the bottom of this window is not the end of the conversation.
      const atBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 4;
      const activeLimitIndex = lastIndexAtOrBelow(entryIds.length, viewTop, topAt);
      let active: string | null;
      if (atBottom && scroller.scrollHeight > scroller.clientHeight + 4 && !hasBelowWindow) {
        active = entryIds[entryIds.length - 1] ?? null;
      } else {
        active = activeLimitIndex >= 0 ? entryIds[activeLimitIndex] : (entryIds[0] ?? null);
      }
      setCurrentId(active);

      // A turn spans [top_i, top_{i+1}); the last one runs to infinity. The
      // range starts at the turn that owns the active line (so the active tick
      // is always lit) and ends at the last turn whose top is still on screen.
      const endIndex = lastIndexAtOrBelow(entryIds.length, container.bottom - VISIBLE_BOTTOM_PAD_PX, topAt, false);
      const startIndex = Math.max(0, activeLimitIndex);
      const nextRange =
        endIndex >= 0
          ? {
              startId: entryIds[Math.min(endIndex, startIndex)]!,
              endId: entryIds[endIndex]!,
            }
          : null;
      setVisibleRange((cur) =>
        cur?.startId === nextRange?.startId && cur?.endId === nextRange?.endId ? cur : nextRange,
      );
    };
    const schedule = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(update);
    };
    update();
    scroller.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      scroller.removeEventListener('scroll', schedule);
      window.removeEventListener('resize', schedule);
    };
  }, [entryIds, entryRowKeys, entryLoaded, entryOutlineIndices, bounds, hasBelowWindow, rowTop]);

  // Geometry caught up with the click: the optimistic highlight is done.
  useEffect(() => {
    if (pendingId !== null && pendingId === currentId && pendingJumpRef.current !== pendingId) {
      setPendingId(null);
    }
  }, [pendingId, currentId]);

  // The pending tick left the transcript (session switch, delete): drop it.
  useEffect(() => {
    if (pendingId !== null && !entryIds.includes(pendingId)) setPendingId(null);
  }, [entryIds, pendingId]);

  // An app-owned async jump keeps its tick highlighted until it lands or is
  // abandoned; the timeout above must not clear it while loading continues.
  useEffect(() => {
    const previous = pendingJumpRef.current;
    const next = pendingJumpId ?? null;
    pendingJumpRef.current = next;
    if (next !== null) {
      setPendingId(next);
    } else if (previous !== null) {
      setPendingId((cur) => (cur === previous ? null : cur));
      if (pendingTimerRef.current !== null) {
        window.clearTimeout(pendingTimerRef.current);
        pendingTimerRef.current = null;
      }
    }
  }, [pendingJumpId]);

  // Any deliberate scroll or key press hands the rail back to geometry.
  // `showRail` re-runs the effect when the early return first renders the rail.
  const showRail = allEntries.length >= OUTLINE_MIN_ENTRIES;
  useEffect(() => {
    if (!showRail) return;
    const root = rootRef.current;
    const scroller = root?.parentElement?.querySelector<HTMLElement>('.messages');
    if (!scroller) return;
    const drop = () => {
      if (pendingJumpRef.current !== null) return;
      setPendingId(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      // Typing in the composer is not a navigation intent; only the keys a
      // reader uses to move the transcript hand the rail back to geometry.
      const target = event.target;
      if (target instanceof HTMLElement && target.closest('input, textarea, select, [contenteditable="true"]')) {
        return;
      }
      if (!['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) {
        return;
      }
      drop();
    };
    scroller.addEventListener('wheel', drop, { passive: true });
    scroller.addEventListener('touchstart', drop, { passive: true });
    window.addEventListener('keydown', onKeyDown);
    return () => {
      scroller.removeEventListener('wheel', drop);
      scroller.removeEventListener('touchstart', drop);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [showRail]);

  useEffect(() => {
    return () => {
      if (pendingTimerRef.current !== null) {
        window.clearTimeout(pendingTimerRef.current);
      }
    };
  }, []);

  const rangeStartIndex = visibleRange ? entryIndexById.get(visibleRange.startId) : undefined;
  const rangeEndIndex = visibleRange ? entryIndexById.get(visibleRange.endId) : undefined;
  const inVisibleRange = (index: number) =>
    rangeStartIndex !== undefined && rangeEndIndex !== undefined && index >= rangeStartIndex && index <= rangeEndIndex;

  const entries = useMemo(() => {
    const pinned = new Set<string>();
    if (currentId) pinned.add(currentId);
    if (pendingId) pinned.add(pendingId);
    if (pendingJumpId) pinned.add(pendingJumpId);
    if (rangeStartIndex !== undefined && rangeEndIndex !== undefined) {
      for (let index = rangeStartIndex; index <= rangeEndIndex; index += 1) {
        const id = entryIds[index];
        if (id) pinned.add(id);
      }
    }
    return sampleOutlineEntries(allEntries, pinned, OUTLINE_MAX_DOM_TICKS);
  }, [allEntries, entryIds, currentId, pendingId, pendingJumpId, rangeStartIndex, rangeEndIndex]);

  const renderRail = entries.length >= OUTLINE_MIN_ENTRIES;
  const remaining = outlineRemaining ?? 0;
  const showLoadMore = Boolean(onLoadMoreOutline && outlineCanLoadMore && remaining > 0);
  if (!renderRail && !showLoadMore) return null;

  const loadedCount = Math.max(outlineLoaded ?? 0, allEntries.length);
  const totalCount = Math.max(outlineTotal ?? 0, loadedCount);
  const displayId = pendingId ?? currentId;
  const hoveredEntry = hover ? (allEntries.find((entry) => entry.id === hover.id) ?? null) : null;
  const hoveredIndex = hoveredId ? entries.findIndex((entry) => entry.id === hoveredId) : -1;
  const moreLabel = t`加载更早用户消息（还有 ${remaining} 条）`;

  return (
    <div
      className={`message-nav${hasRoom ? '' : ' hidden'}`}
      ref={rootRef}
      aria-hidden={hasRoom ? undefined : 'true'}
      data-outline-total={totalCount}
      data-outline-loaded={loadedCount}
    >
      {showLoadMore && (
        <button
          type="button"
          className="outline-more"
          data-outline-more=""
          aria-label={moreLabel}
          aria-busy={outlineLoadingMore ? 'true' : undefined}
          disabled={outlineLoadingMore}
          onClick={onLoadMoreOutline}
        >
          {moreLabel}
        </button>
      )}
      {renderRail && (
        <div
          className={`message-rail ${hoveredId ? 'interacting' : ''}`}
          role="navigation"
          aria-label={t`消息导航`}
          data-outline-total={totalCount}
          data-outline-loaded={loadedCount}
        >
          {entries.map((entry, index) => {
            // Progressive rail: only the hovered tick is full width, and
            // its neighbours shrink step by step (1 / .7 / .4 / .2).
            const distance = hoveredIndex >= 0 ? Math.abs(index - hoveredIndex) : 4;
            const progress = [1, 0.7, 0.4, 0.2][distance] ?? 0;
            const fullIndex = entryIndexById.get(entry.id);
            const inView = fullIndex !== undefined && inVisibleRange(fullIndex);
            return (
              <button
                key={entry.id}
                className={`message-tick ${entry.id === displayId ? 'active' : ''} ${
                  inView ? 'in-view' : ''
                } ${entry.id === hoveredId ? 'hovered' : ''}`}
                style={{ '--tick-scale': 0.2308 + 0.7692 * progress } as CSSProperties}
                aria-label={entry.preview.slice(0, 80) || t`跳转到消息`}
                aria-current={entry.id === displayId ? 'true' : undefined}
                onPointerEnter={(event) => {
                  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
                  setHoveredId(entry.id);
                  setHover({
                    id: entry.id,
                    top: Math.max(10, Math.min(rect.top - 10, window.innerHeight - 240)),
                    left: rect.right + 10,
                  });
                }}
                onPointerLeave={() => {
                  setHoveredId(null);
                  setHover(null);
                }}
                onClick={() => {
                  setPendingId(entry.id);
                  if (pendingTimerRef.current !== null) {
                    window.clearTimeout(pendingTimerRef.current);
                  }
                  pendingTimerRef.current = window.setTimeout(() => {
                    pendingTimerRef.current = null;
                    if (pendingJumpRef.current === entry.id) return;
                    setPendingId((cur) => (cur === entry.id ? null : cur));
                  }, PENDING_SAFETY_MS);
                  onJump(entry);
                  setHover(null);
                  setHoveredId(null);
                }}
              />
            );
          })}
        </div>
      )}
      {hover && hoveredEntry && (
        <div className="message-nav-preview" style={{ top: hover.top, left: hover.left }}>
          <div className="preview-question">{hoveredEntry.preview || t`（无文本）`}</div>
          <NavPreview
            entry={hoveredEntry}
            answerRows={hoveredEntry.loaded ? answerRowsByItem.get(hoveredEntry.itemId ?? hoveredEntry.id) : undefined}
            questionTools={questionTools}
          />
        </div>
      )}
    </div>
  );
}
