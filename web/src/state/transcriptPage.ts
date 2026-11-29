import type { Item, SessionDetail } from '@hermit/protocol';

/**
 * Replace rows that changed in place (the open turn's plan card is rewritten on
 * every `update_plan`). Unlike a delta's `items`, these must never be appended:
 * the row keeps its id, and one that has scrolled out of the window would land
 * as an orphan card at the bottom of the transcript.
 *
 * Kept apart from the hook so the merge rules can be tested without React.
 */
export function applyUpdatedItems(items: Item[], updated: Item[] | undefined): Item[] {
  if (!updated || updated.length === 0) return items;
  const revised = new Map(updated.map((item) => [item.id, item]));
  return items.map((item) => revised.get(item.id) ?? item);
}

export interface OlderPageMerge {
  detail: SessionDetail;
  /** The page contributed rows in front of the window. */
  prepended: boolean;
}

/**
 * Merge one older page in front of the loaded window.
 *
 * Returns null when the cursor row is gone: a tail reload or branch switch
 * replaced the window while the page was in flight, and prepending would leave
 * a hole. An empty page (every row already known) keeps `current.before`:
 * adopting `page.before` would move the cursor past rows the reader has not
 * loaded yet. Only an exhausted page may clear `hasMoreBefore`.
 */
export function mergeOlderPage(current: SessionDetail, page: SessionDetail, cursor: string): OlderPageMerge | null {
  if (!current.items.some((item) => item.id === cursor)) return null;
  const known = new Set(current.items.map((item) => item.id));
  const older = page.items.filter((item) => !known.has(item.id));
  if (older.length === 0) {
    if (page.hasMoreBefore || !current.hasMoreBefore) {
      return { detail: current, prepended: false };
    }
    return {
      detail: { ...current, hasMoreBefore: false, before: current.before ?? null },
      prepended: false,
    };
  }
  return {
    detail: {
      ...current,
      items: [...older, ...current.items],
      // Branch metadata is not paged; a page read is the freshest copy.
      ...(page.branches !== undefined ? { branches: page.branches } : {}),
      hasMoreBefore: page.hasMoreBefore === true,
      before: page.before ?? older[0]?.id ?? null,
    },
    prepended: true,
  };
}
