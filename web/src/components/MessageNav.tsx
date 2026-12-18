import { useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { Item } from '@hermit/protocol';
import { t } from '@lingui/core/macro';
import type { ViewRow } from '../state/rowDesc';
import { useViewRowItems } from '../state/clientStoreHooks';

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

/** Below two user turns the rail has nowhere to jump, so it stays hidden. */
const MIN_ENTRIES = 2;

interface Entry {
  id: string;
  /** Virtualizer key of the user row, for geometry when it is unmounted. */
  rowKey: string;
  index: number;
  question: string;
  /** Assistant rows between this prompt and the next one. */
  answerRows: ViewRow[];
}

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

function buildEntries(rows: readonly ViewRow[]): Entry[] {
  const out: Entry[] = [];
  rows.forEach((row, index) => {
    if (row.desc.kind !== 'user') return;
    const answerRows: ViewRow[] = [];
    for (let cursor = index + 1; cursor < rows.length; cursor += 1) {
      const next = rows[cursor];
      if (!next) continue;
      if (next.desc.kind === 'user') break;
      if (next.desc.kind === 'assistant') answerRows.push(next);
    }
    out.push({
      id: row.desc.id,
      rowKey: row.key,
      index,
      question: (row.desc.text ?? '').trim() || (row.desc.hasImages ? t`[图片]` : ''),
      answerRows,
    });
  });
  return out;
}

/** Resolves the preview answer on hover, reading only the rows involved. */
function NavPreview({ entry, questionTools }: { entry: Entry; questionTools: ReadonlySet<string> }) {
  const items = useViewRowItems(entry.answerRows, questionTools);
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
 * linear scan it replaces, at O(log n) DOM reads per scroll frame instead of
 * one per tick. `null` (the row is not mounted) is treated as -∞: such a row
 * necessarily sits before the rendered suffix, i.e. above the viewport.
 */
function lastIndexAtOrBelow(
  count: number,
  limit: number,
  topAt: (index: number) => number | null,
  inclusive = true,
): number {
  let lo = 0;
  let hi = count - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const top = topAt(mid) ?? Number.NEGATIVE_INFINITY;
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
 * message, hover for a question/answer preview, click to jump.
 */
export function MessageNav({
  rows,
  questionTools,
  onJump,
  rowTop,
}: {
  rows: readonly ViewRow[];
  questionTools: ReadonlySet<string>;
  onJump: (itemId: string) => void;
  /** Viewport top of a row key when the row is unmounted (virtualized). */
  rowTop?: (rowKey: string) => number | null;
}) {
  const [hover, setHover] = useState<{ entry: Entry; top: number; left: number } | null>(null);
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
  // smooth scroll travels; geometry takes over once it agrees.
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [hasRoom, setHasRoom] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const pendingTimerRef = useRef<number | null>(null);

  const allEntries = useMemo(() => buildEntries(rows), [rows]);
  const entryIds = useMemo(() => allEntries.map((entry) => entry.id), [allEntries]);
  const entryRowKeys = useMemo(() => allEntries.map((entry) => entry.rowKey), [allEntries]);
  const entryIndexById = useMemo(() => {
    const map = new Map<string, number>();
    allEntries.forEach((entry, index) => {
      map.set(entry.id, index);
    });
    return map;
  }, [allEntries]);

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
      const container = scroller.getBoundingClientRect();
      const topCache = new Map<number, number | null>();
      const topAt = (index: number) => {
        const cached = topCache.get(index);
        if (cached !== undefined) return cached;
        const id = entryIds[index];
        const node = id ? scroller.querySelector(`[data-item-id="${CSS.escape(id)}"]`) : null;
        const key = entryRowKeys[index];
        const top = node ? node.getBoundingClientRect().top : key && rowTop ? rowTop(key) : null;
        topCache.set(index, top);
        return top;
      };
      const viewTop = container.top + ACTIVE_LINE_PX;
      // At the very bottom a short final answer cannot lift its prompt to the
      // line; the reader is unmistakably on the last turn, so say so.
      const atBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 4;
      let active: string | null;
      if (atBottom && scroller.scrollHeight > scroller.clientHeight + 4) {
        active = entryIds[entryIds.length - 1] ?? null;
      } else {
        const index = lastIndexAtOrBelow(entryIds.length, viewTop, topAt);
        active = index >= 0 ? entryIds[index] : (entryIds[0] ?? null);
      }
      setCurrentId(active);

      // A turn spans [top_i, top_{i+1}); the last one runs to infinity. The
      // range starts at the turn that owns the active line (so the active tick
      // is always lit) and ends at the last turn whose top is still on screen.
      const endIndex = lastIndexAtOrBelow(entryIds.length, container.bottom - VISIBLE_BOTTOM_PAD_PX, topAt, false);
      const nextRange =
        endIndex >= 0
          ? {
              startId: entryIds[Math.min(endIndex, Math.max(0, lastIndexAtOrBelow(entryIds.length, viewTop, topAt)))]!,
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
  }, [entryIds, entryRowKeys, rowTop]);

  // Geometry caught up with the click: the optimistic highlight is done.
  useEffect(() => {
    if (pendingId !== null && pendingId === currentId) setPendingId(null);
  }, [pendingId, currentId]);

  // The pending tick left the transcript (session switch, delete): drop it.
  useEffect(() => {
    if (pendingId !== null && !entryIds.includes(pendingId)) setPendingId(null);
  }, [entryIds, pendingId]);

  // Any deliberate scroll or key press hands the rail back to geometry.
  // `showRail` re-runs the effect when the early return first renders the rail.
  const showRail = allEntries.length >= MIN_ENTRIES;
  useEffect(() => {
    if (!showRail) return;
    const root = rootRef.current;
    const scroller = root?.parentElement?.querySelector<HTMLElement>('.messages');
    if (!scroller) return;
    const drop = () => setPendingId(null);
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
    if (allEntries.length <= 80) return allEntries;
    const stride = Math.ceil(allEntries.length / 80);
    return allEntries.filter(
      (entry, index) =>
        index % stride === 0 ||
        index === allEntries.length - 1 ||
        entry.id === currentId ||
        entry.id === pendingId ||
        (rangeStartIndex !== undefined &&
          rangeEndIndex !== undefined &&
          index >= rangeStartIndex &&
          index <= rangeEndIndex),
    );
  }, [allEntries, currentId, pendingId, rangeStartIndex, rangeEndIndex]);

  if (entries.length < MIN_ENTRIES) return null;

  const displayId = pendingId ?? currentId;
  const hoveredIndex = hoveredId ? entries.findIndex((entry) => entry.id === hoveredId) : -1;

  return (
    <div className={`message-nav${hasRoom ? '' : ' hidden'}`} ref={rootRef} aria-hidden={hasRoom ? undefined : 'true'}>
      <div className={`message-rail ${hoveredId ? 'interacting' : ''}`} role="navigation" aria-label={t`消息导航`}>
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
              aria-label={entry.question.slice(0, 80) || t`跳转到消息`}
              aria-current={entry.id === displayId ? 'true' : undefined}
              onPointerEnter={(event) => {
                const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
                setHoveredId(entry.id);
                setHover({
                  entry,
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
                  setPendingId(null);
                }, PENDING_SAFETY_MS);
                onJump(entry.id);
                setHover(null);
                setHoveredId(null);
              }}
            />
          );
        })}
      </div>
      {hover && (
        <div className="message-nav-preview" style={{ top: hover.top, left: hover.left }}>
          <div className="preview-question">{hover.entry.question || t`（无文本）`}</div>
          <NavPreview entry={hover.entry} questionTools={questionTools} />
        </div>
      )}
    </div>
  );
}
