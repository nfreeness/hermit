import type { OutlineItem, SessionOutlinePage } from '@hermit/protocol';
import { OUTLINE_AUTO_MAX_ENTRIES } from './memoryBudget';

/** Rows requested per outline page; the server defaults to 200. */
export const OUTLINE_PAGE_LIMIT = 200;
/** A conversation with at least two questions gets a navigation rail. */
export const OUTLINE_MIN_ENTRIES = 2;
/** DOM ticks rendered at most, regardless of how many outline entries exist. */
export const OUTLINE_MAX_DOM_TICKS = 80;

export type OutlineStatus = 'idle' | 'loading' | 'error';

export interface OutlineClientState {
  sessionId: string | null;
  outlineVersion: string | null;
  total: number;
  /** Loaded entries ascending by `index` (a contiguous suffix of the session). */
  items: OutlineItem[];
  olderCursor: string | null;
  loadedCount: number;
  complete: boolean;
  status: OutlineStatus;
  failureKind?: string;
  /** An explicit older-page request is in flight. */
  loadingMore: boolean;
  /**
   * Automatic filling stopped early (for example repeated server resets)
   * while the auto budget was still unmet; the explicit "load earlier" control
   * owns any further pages instead of being hidden with no loop behind it.
   */
  autoPaused: boolean;
}

export function emptyOutlineState(sessionId: string | null = null): OutlineClientState {
  return {
    sessionId,
    outlineVersion: null,
    total: 0,
    items: [],
    olderCursor: null,
    loadedCount: 0,
    complete: false,
    status: 'idle',
    loadingMore: false,
    autoPaused: false,
  };
}

/** Charged size of a cached outline state (UTF-16 JSON bytes approximation). */
export function outlineStateBytes(state: OutlineClientState): number {
  if (!state.sessionId) return 0;
  return (
    JSON.stringify({
      s: state.sessionId,
      v: state.outlineVersion,
      t: state.total,
      c: state.olderCursor,
      i: state.items.map((item) => [item.index, item.itemId, item.turnId ?? '', item.preview, item.hasImages ? 1 : 0]),
    }).length * 2
  );
}

function normalizeItems(items: readonly OutlineItem[]): OutlineItem[] {
  const byIndex = new Map<number, OutlineItem>();
  for (const item of items) {
    if (!Number.isInteger(item.index) || item.index < 0) continue;
    byIndex.set(item.index, item);
  }
  return [...byIndex.values()].sort((a, b) => a.index - b.index);
}

function completeFor(total: number, items: readonly OutlineItem[], olderCursor: string | null): boolean {
  if (total === 0) return true;
  if (!olderCursor) return true;
  return items.length >= total;
}

/** Replace the outline from a latest-page response (optionally a server reset). */
export function applyOutlineLatestPage(state: OutlineClientState, page: SessionOutlinePage): OutlineClientState {
  const items = normalizeItems(page.items);
  return {
    ...state,
    sessionId: page.sessionId,
    outlineVersion: page.outlineVersion,
    total: page.total,
    items,
    olderCursor: page.olderCursor,
    loadedCount: items.length,
    complete: completeFor(page.total, items, page.olderCursor),
    status: 'idle',
    failureKind: undefined,
    loadingMore: false,
    autoPaused: false,
  };
}

/**
 * Prepend one older page. Returns null when the page belongs to a different
 * version or the caller must restart from the latest page (`reset`).
 */
export function appendOutlineOlderPage(state: OutlineClientState, page: SessionOutlinePage): OutlineClientState | null {
  if (page.reset) return null;
  if (state.outlineVersion !== null && page.outlineVersion !== state.outlineVersion) return null;
  if (state.outlineVersion === null) return null;
  const items = normalizeItems([...page.items, ...state.items]);
  return {
    ...state,
    total: page.total,
    items,
    olderCursor: page.olderCursor,
    loadedCount: items.length,
    complete: completeFor(page.total, items, page.olderCursor),
    status: 'idle',
    failureKind: undefined,
    loadingMore: false,
    autoPaused: state.autoPaused,
  };
}

/** Whether automatic filling should request another older page. */
export function outlineAutoShouldContinue(state: OutlineClientState): boolean {
  if (state.status !== 'idle') return false;
  if (state.autoPaused) return false;
  if (!state.outlineVersion || !state.olderCursor || state.complete) return false;
  const budget = Math.min(state.total, OUTLINE_AUTO_MAX_ENTRIES);
  return state.loadedCount < budget;
}

/**
 * Settle an auto-fill pass. If the loop stopped while it still wanted older
 * pages (for example after repeated server resets), pause automatic filling so
 * the explicit "load earlier" control stays visible instead of leaving a
 * partial outline with no loop and no button.
 */
export function finalizeOutlineFill(state: OutlineClientState): OutlineClientState {
  const settled: OutlineClientState = { ...state, status: 'idle', failureKind: undefined, loadingMore: false };
  if (outlineAutoShouldContinue(settled)) settled.autoPaused = true;
  return settled;
}

/**
 * Settle one explicit older-page load. When the appended state still wants
 * automatic filling (for example the user recovered from a partial auto-fill
 * failure by loading one page), hand back to the fill loop so the control is
 * not hidden with no loop behind it; otherwise finalize normally.
 */
export function settleExplicitOutlinePage(state: OutlineClientState): {
  state: OutlineClientState;
  resume: boolean;
} {
  if (outlineAutoShouldContinue(state)) return { state, resume: true };
  return { state: finalizeOutlineFill(state), resume: false };
}

/** Remaining entries not yet loaded (for the explicit "load earlier" control). */
export function outlineRemainingCount(state: OutlineClientState): number {
  return Math.max(0, state.total - state.loadedCount);
}

/* ------------------------------ merged view ------------------------------ */

export interface OutlineWindowRowInput {
  /** Row key in the loaded window (geometry), when the row comes from the window. */
  rowKey?: string;
  /** Transcript/run item id (dedupe key). */
  itemId: string;
  /** Plain preview text for the rail/hover. */
  preview: string;
  turnId?: string;
}

export interface OutlineNavEntry {
  /** Stable rail identity; equals the target item id passed back to `onJump`. */
  id: string;
  /** Server item id for outline lookups; undefined/Local may still match row. */
  itemId?: string;
  turnId?: string;
  preview: string;
  /** True when the entry has rendered/window rows (answers preview available). */
  loaded: boolean;
  /** Window row key when the entry is in the loaded window. */
  rowKey?: string;
  /** 0-based outline index when the entry comes from (or matched) the outline. */
  outlineIndex?: number;
}

function cleanPreview(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Merge the loaded outline, the loaded window's user rows and live local user
 * rows into rail entries. Outline-only entries stay `loaded: false`; window/live
 * rows supply preview and geometry and are deduplicated by item id.
 */
export function mergeOutlineNavEntries(
  outline: OutlineClientState,
  windowRows: readonly OutlineWindowRowInput[],
  liveRows: readonly OutlineWindowRowInput[],
): OutlineNavEntry[] {
  const base: OutlineNavEntry[] = [];
  const byId = new Map<string, OutlineNavEntry>();
  for (const item of outline.items) {
    if (byId.has(item.itemId)) continue;
    const entry: OutlineNavEntry = {
      id: item.itemId,
      itemId: item.itemId,
      ...(item.turnId ? { turnId: item.turnId } : {}),
      preview: item.preview,
      loaded: false,
      outlineIndex: item.index,
    };
    base.push(entry);
    byId.set(entry.id, entry);
  }

  const resolveWindowRow = (row: OutlineWindowRowInput): OutlineNavEntry => {
    const existing = byId.get(row.itemId);
    if (!existing) {
      const created: OutlineNavEntry = {
        id: row.itemId,
        itemId: row.itemId,
        preview: cleanPreview(row.preview),
        loaded: true,
        ...(row.rowKey ? { rowKey: row.rowKey } : {}),
        ...(row.turnId ? { turnId: row.turnId } : {}),
      };
      return created;
    }
    const preview = cleanPreview(row.preview);
    existing.loaded = true;
    if (preview) existing.preview = preview;
    if (row.rowKey) existing.rowKey = row.rowKey;
    if (row.turnId) existing.turnId = row.turnId;
    return existing;
  };

  // Apply window rows in order, inserting rows missing from the outline next
  // to their window neighbours.
  for (let index = 0; index < windowRows.length; index += 1) {
    const row = windowRows[index];
    if (!row) continue;
    if (byId.has(row.itemId)) {
      resolveWindowRow(row);
      continue;
    }
    // A contiguous run of window rows absent from the outline.
    const run: OutlineWindowRowInput[] = [];
    let cursor = index;
    while (cursor < windowRows.length) {
      const candidate = windowRows[cursor];
      if (!candidate || byId.has(candidate.itemId)) break;
      if (!run.some((entry) => entry.itemId === candidate.itemId)) run.push(candidate);
      cursor += 1;
    }
    const inserted: OutlineNavEntry[] = [];
    for (const item of run) {
      if (byId.has(item.itemId)) continue;
      const entry: OutlineNavEntry = {
        id: item.itemId,
        itemId: item.itemId,
        preview: cleanPreview(item.preview),
        loaded: true,
        ...(item.rowKey ? { rowKey: item.rowKey } : {}),
        ...(item.turnId ? { turnId: item.turnId } : {}),
      };
      inserted.push(entry);
    }
    if (inserted.length > 0) {
      let nextPos = -1;
      for (let next = cursor; next < windowRows.length; next += 1) {
        const nextRow = windowRows[next];
        if (!nextRow) continue;
        const pos = base.findIndex((entry) => entry.id === nextRow.itemId);
        if (pos >= 0) {
          nextPos = pos;
          break;
        }
      }
      if (nextPos >= 0) {
        base.splice(nextPos, 0, ...inserted);
      } else {
        let prevPos = -1;
        for (let prev = index - 1; prev >= 0; prev -= 1) {
          const prevRow = windowRows[prev];
          if (!prevRow) continue;
          const pos = base.findIndex((entry) => entry.id === prevRow.itemId);
          if (pos >= 0) {
            prevPos = pos;
            break;
          }
        }
        if (prevPos >= 0) base.splice(prevPos + 1, 0, ...inserted);
        else base.push(...inserted);
      }
      for (const entry of inserted) {
        if (!byId.has(entry.id)) {
          byId.set(entry.id, entry);
        }
      }
    }
    index = cursor - 1;
  }

  // Live rows: update matched entries in place or append new local prompts.
  for (const row of liveRows) {
    const existing = byId.get(row.itemId);
    const preview = cleanPreview(row.preview);
    if (existing) {
      existing.loaded = true;
      if (preview) existing.preview = preview;
      if (row.turnId) existing.turnId = row.turnId;
      if (row.rowKey) existing.rowKey = row.rowKey;
      continue;
    }
    // Local live prompt not in the outline/window yet: append immediately.
    if (row.itemId && (row.preview.length > 0 || row.turnId || row.rowKey)) {
      const entry: OutlineNavEntry = {
        id: row.itemId,
        itemId: row.itemId,
        preview,
        loaded: true,
        ...(row.turnId ? { turnId: row.turnId } : {}),
        ...(row.rowKey ? { rowKey: row.rowKey } : {}),
      };
      base.push(entry);
      byId.set(entry.id, entry);
    }
  }
  return base;
}

/* ---------------------------- sampling/geometry -------------------------- */

/**
 * Deterministically pick at most `max` entries using the rail's stride sample
 * (`index % stride === 0` plus the last entry), always keeping `pinned` ids
 * (current, pending, visible) and capping pinned overflow at `max`. The result
 * keeps ascending order so indices remain monotonic for geometry.
 */
export function sampleOutlineEntries<T extends { id: string }>(
  entries: readonly T[],
  pinnedIds: ReadonlySet<string>,
  max = OUTLINE_MAX_DOM_TICKS,
): T[] {
  if (entries.length <= max) return entries.slice();
  if (max <= 0) return [];
  const selected = new Set<number>();
  for (let index = 0; index < entries.length && selected.size < max; index += 1) {
    const entry = entries[index];
    if (entry && pinnedIds.has(entry.id)) selected.add(index);
  }
  const remainingSlots = max - selected.size;
  if (remainingSlots > 0) {
    const stride = Math.ceil(entries.length / max);
    const anchors: number[] = [];
    for (let index = 0; index < entries.length; index += 1) {
      if (selected.has(index)) continue;
      if (index % stride === 0 || index === entries.length - 1) anchors.push(index);
    }
    if (anchors.length <= remainingSlots) {
      for (const index of anchors) selected.add(index);
    } else if (remainingSlots === 1) {
      const last = anchors[anchors.length - 1];
      if (last !== undefined) selected.add(last);
    } else {
      let previous = -1;
      for (let slot = 0; slot < remainingSlots; slot += 1) {
        const at = Math.round((slot * (anchors.length - 1)) / (remainingSlots - 1));
        const anchor = anchors[Math.min(anchors.length - 1, Math.max(previous + 1, at))];
        if (anchor !== undefined) selected.add(anchor);
        previous = Math.max(previous + 1, at);
      }
    }
  }
  return entries.filter((_, index) => selected.has(index));
}

/** Outline index bounds of entries currently present in the loaded window. */
export function windowOutlineBounds(entries: readonly OutlineNavEntry[]): { min: number; max: number } | null {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const entry of entries) {
    if (!entry.loaded) continue;
    if (entry.outlineIndex === undefined) continue;
    if (entry.outlineIndex < min) min = entry.outlineIndex;
    if (entry.outlineIndex > max) max = entry.outlineIndex;
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) return null;
  return { min, max };
}

/**
 * Where an entry sits relative to the loaded window. Unloaded entries above
 * the window's first user entry are -∞ (above), below the last are +∞. Window
 * entries (loaded) must be measured with row geometry instead.
 */
export function outlineEntryZone(
  entry: OutlineNavEntry,
  bounds: { min: number; max: number } | null,
): 'loaded' | 'above' | 'below' | 'within' | 'unknown' {
  if (entry.loaded) return 'loaded';
  if (entry.outlineIndex === undefined || !bounds) return 'unknown';
  if (entry.outlineIndex < bounds.min) return 'above';
  if (entry.outlineIndex > bounds.max) return 'below';
  return 'within';
}
