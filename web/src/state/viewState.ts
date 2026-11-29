/**
 * Where the reader was in each conversation.
 *
 * Memory only, on purpose: the position belongs to this sitting, not to the
 * conversation. Reloading or restarting the app starts every session at its
 * newest row again; switching between conversations while the app is open
 * returns to the row the reader left. Layout state (panels, tabs) is the
 * opposite — it is stored per session in `layout.ts` and survives a restart.
 *
 * The anchor, not a pixel offset, is what this stores: a transcript only loads
 * a page at a time and off-screen rows carry placeholder heights, so the same
 * `scrollTop` can point at a different message after rows fold or load.
 */
export interface SessionView {
  /** First row under the viewport top, and its offset from the scroller top. */
  anchorId: string;
  anchorOffset: number;
  /**
   * Body row under the viewport top, when that row is inside a turn. A turn
   * container starts at its digest, so restoring the container reports the
   * header's place while the reader is looking somewhere in its body.
   */
  innerId?: string;
  innerOffset?: number;
}

const views = new Map<string, SessionView>();

/**
 * The remembered reading position, or nothing when the reader is following the
 * newest row. Absence is the default: a conversation the reader has not left
 * the bottom of opens at its newest row.
 */
export function readSessionView(id: string): SessionView | undefined {
  return views.get(id);
}

export function writeSessionView(id: string, view: SessionView): void {
  views.set(id, view);
}

/** Forget a conversation's reading position; the next open starts at the bottom. */
export function clearSessionView(id: string): void {
  views.delete(id);
}

/**
 * Row identity, in the order that survives a re-render. A turn group's own id
 * is derived from its first assistant row, so loading older rows into the same
 * turn changes it; the turn id Claude Code wrote on every row does not.
 */
function rowKey(row: HTMLElement): string | null {
  if (row.dataset.turnId) return `t:${row.dataset.turnId}`;
  if (row.dataset.itemId) return `i:${row.dataset.itemId}`;
  if (row.dataset.messageId) return `m:${row.dataset.messageId}`;
  return null;
}

const ROW_SELECTOR =
  '.message-list > [data-turn-id], .message-list > [data-item-id], .message-list > [data-message-id]';

/** The row that starts at or above the viewport top, for anchor restoration. */
export function captureAnchor(scroller: HTMLElement): { id: string; offset: number } | null {
  const top = scroller.getBoundingClientRect().top;
  for (const row of scroller.querySelectorAll<HTMLElement>(ROW_SELECTOR)) {
    const rect = row.getBoundingClientRect();
    if (rect.bottom <= top) continue;
    const id = rowKey(row);
    if (!id) return null;
    return { id, offset: rect.top - top };
  }
  return null;
}

/**
 * The reading position to remember: the row under the viewport top, plus the
 * body row inside it when that row is a turn. A turn's container reports its
 * digest, which does not move when the body the reader is looking at does.
 */
export function captureView(scroller: HTMLElement): SessionView | null {
  const anchor = captureAnchor(scroller);
  if (!anchor) return null;
  const view: SessionView = { anchorId: anchor.id, anchorOffset: anchor.offset };
  const inner = timelineRowsAtTop(scroller)[0];
  const key = inner?.row.dataset.timelineKey;
  if (!inner || !key) return view;
  view.innerId = key;
  view.innerOffset = inner.row.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  return view;
}

export function findAnchor(scroller: HTMLElement, key: string): HTMLElement | null {
  const kind = key.slice(0, 1);
  const raw = key.slice(2);
  const attribute = kind === 't' ? 'data-turn-id' : kind === 'i' ? 'data-item-id' : 'data-message-id';
  return scroller.querySelector<HTMLElement>(`[${attribute}="${CSS.escape(raw)}"]`);
}

/** A row inside a turn body, keyed by its timeline node rather than its item. */
export function findTimelineRow(scroller: HTMLElement, key: string): HTMLElement | null {
  return scroller.querySelector<HTMLElement>(`[data-timeline-key="${CSS.escape(key)}"]`);
}

export interface TimelineRowAtTop {
  id: string;
  row: HTMLElement;
}

/**
 * Body rows under the scroller's top edge, nearest first.
 *
 * A turn container spans its whole body and starts at its digest; a run's root
 * spans its rows and starts at its head. Anchoring either reports the header's
 * position, which stays put while the body moves. The body row the edge falls
 * in has a member key and moves with the content the reader is looking at.
 * When that row is the turn's first node, a page prepended into the same turn
 * can merge into it and replace its key, so the first keyed row after that node
 * is returned as a fallback. No rows means the top row is not a turn with a
 * rendered body, or every row in it ended above the edge (a gap at the end).
 */
export function timelineRowsAtTop(scroller: HTMLElement): TimelineRowAtTop[] {
  const top = scroller.getBoundingClientRect().top;
  const topRow = [...scroller.querySelectorAll<HTMLElement>(ROW_SELECTOR)].find(
    (row) => row.getBoundingClientRect().bottom > top,
  );
  if (!topRow || !topRow.dataset.turnId) return [];
  const keyed = [...topRow.querySelectorAll<HTMLElement>('[data-timeline-key]')];
  const index = keyed.findIndex((row) => row.getBoundingClientRect().bottom > top);
  const under = index >= 0 ? keyed[index] : undefined;
  const underId = under?.dataset.timelineKey;
  if (!under || !underId) return [];
  const rows: TimelineRowAtTop[] = [{ id: underId, row: under }];
  // Adjacent text, thinking and runs join the turn's first node when older
  // items precede it, replacing that node's key. The first row after the node
  // keeps its key and still moves with the content above it.
  if (index === 0 && /^(?:[xhp]):/.test(underId)) {
    const next = keyed.slice(1).find((row) => !under.contains(row));
    const nextId = next?.dataset.timelineKey;
    if (next && nextId) rows.push({ id: nextId, row: next });
  }
  return rows;
}

/**
 * The first keyed row in the loaded window. The window's nominal first item
 * may be filtered out of the timeline (internal rows, a folded turn), so an
 * anchor that has to survive a prepend falls back to what is actually rendered.
 */
export function firstAnchorRow(scroller: HTMLElement): { id: string; row: HTMLElement } | null {
  const row = scroller.querySelector<HTMLElement>(ROW_SELECTOR);
  if (!row) return null;
  const id = rowKey(row);
  return id ? { id, row } : null;
}
