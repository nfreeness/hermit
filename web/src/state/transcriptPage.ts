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

/**
 * Apply a delta's rows: existing ids are replaced in place (transcript row
 * identities), new ids are appended in order. Pure reference used to verify the
 * entity store's incremental delta matches the array merge.
 */
export function mergeDeltaItems(base: Item[], incoming: Item[]): Item[] {
  if (incoming.length === 0) return base;
  const revised = new Map(incoming.map((item) => [item.id, item]));
  const used = new Set<string>();
  const merged = base.map((item) => {
    const replacement = revised.get(item.id);
    if (!replacement) return item;
    used.add(item.id);
    return replacement;
  });
  for (const item of incoming) {
    if (!used.has(item.id)) merged.push(item);
  }
  return merged;
}

interface OlderPageMerge {
  detail: SessionDetail;
  /** The page contributed rows in front of the window. */
  prepended: boolean;
}

/**
 * Bound the window from the newest end. Only applied while the reader follows
 * the tail: the trimmed rows are far above the viewport, and `before` moves to
 * the new first row so the next scroll up pages them back in.
 *
 * `pinned` rows (the open run's items) are never dropped. The renderer merges
 * the live run into the window by appending rows the window lacks, so a row the
 * run still owns would come back at the bottom instead of its real position;
 * the window may therefore grow past `maxRows` until that run is dropped.
 */
export function trimTailWindow(
  detail: SessionDetail,
  maxRows: number,
  pinned?: ReadonlySet<string> | null,
): SessionDetail {
  if (detail.items.length <= maxRows) return detail;
  let cut = detail.items.length - maxRows;
  if (pinned && pinned.size > 0) {
    for (let index = 0; index < cut; index += 1) {
      const item = detail.items[index];
      if (item && pinned.has(item.id)) {
        cut = index;
        break;
      }
    }
  }
  if (cut <= 0) return detail;
  const items = detail.items.slice(cut);
  // The cursor must name a row the server knows; a folded notice at the cut
  // would make the next page request reset the whole window.
  const first = items.find((item) => !isLocalRow(item));
  return {
    ...detail,
    items,
    before: first?.id ?? detail.before ?? null,
    hasMoreBefore: true,
  };
}

/** A row the server never writes; the window keeps it across run drops. */
export function isLocalRow(item: Item): item is Extract<Item, { kind: 'notice' }> {
  return item.kind === 'notice' && item.local === true;
}

/**
 * The last row a delta cursor can name: the server does not know local rows.
 * When the current turn is known, late rows carrying another turn id are
 * skipped so an old turn's residue cannot keep the run from being released;
 * rows without a turn id (state notices) are still candidates — the protocol
 * gives them no turn, an existing limitation.
 */
export function lastServerRow(items: Item[], currentTurnId?: string): Item | undefined {
  for (let at = items.length - 1; at >= 0; at -= 1) {
    const item = items[at];
    if (!item || isLocalRow(item)) continue;
    if (currentTurnId && item.turnId != null && item.turnId !== currentTurnId) continue;
    return item;
  }
  return undefined;
}

/**
 * Fold client-only notices from the finishing run into the transcript before
 * the run is dropped. Only `local` notices qualify: the server never writes
 * their ids, so without this they vanish with the run, while a notice the
 * parser also writes would otherwise show twice under two different ids.
 *
 * Each notice lands after the last run row the window has, or before the next
 * one when the page starts mid-turn, so a paged window keeps it inside its
 * turn instead of at the very top.
 */
export function foldLocalNotices(items: Item[], runItems: Item[]): Item[] {
  const index = new Map(items.map((item, at) => [item.id, at]));
  const positions = runItems.map((item) => index.get(item.id) ?? -1);
  // Nearest loaded row after each run position: a notice before the page's
  // first loaded row belongs in front of that row, not before older turns.
  const nextKnown: number[] = new Array(runItems.length).fill(-1);
  let next = -1;
  for (let at = runItems.length - 1; at >= 0; at -= 1) {
    const position = positions[at];
    if (position !== undefined && position >= 0) next = position;
    nextKnown[at] = next;
  }
  const inserts: { at: number; item: Item }[] = [];
  let after = -1;
  for (let at = 0; at < runItems.length; at += 1) {
    const item = runItems[at];
    const position = positions[at];
    if (!item || position === undefined) continue;
    if (position >= 0) {
      after = position;
      continue;
    }
    if (!isLocalRow(item)) continue;
    const following = nextKnown[at] ?? -1;
    const target = after >= 0 ? after + 1 : following >= 0 ? following : items.length;
    inserts.push({ at: target, item });
  }
  if (inserts.length === 0) return items;
  const merged = [...items];
  // Insert from the last notice back: the targets are original indexes and an
  // earlier splice would shift every index after it.
  for (let at = inserts.length - 1; at >= 0; at -= 1) {
    const insert = inserts[at];
    if (!insert) continue;
    merged.splice(insert.at, 0, insert.item);
  }
  return merged;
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

/**
 * Merge a freshly confirmed tail window into the active transcript.
 *
 * A tail update must not throw away already loaded older history (when the
 * server cursor still anchors it), local notices, or the renderer-owned live
 * run. Branch resets / truncated history replace the window instead.
 */
export function mergeTailWindow(current: SessionDetail | null, incoming: SessionDetail): SessionDetail {
  if (!current || current.summary.id !== incoming.summary.id) return incoming;
  const localNotices = current.items.filter(
    (item) => isLocalRow(item) && !incoming.items.some((next) => next.id === item.id),
  );
  const withoutLocal = current.historyTruncated === true ? [] : current.items.filter((item) => !isLocalRow(item));
  let prefix: Item[] = [];
  let before = incoming.before ?? null;
  let hasMoreBefore = incoming.hasMoreBefore === true;
  if (!incoming.historyTruncated && incoming.before && withoutLocal.some((item) => item.id === incoming.before)) {
    const at = withoutLocal.findIndex((item) => item.id === incoming.before);
    prefix = withoutLocal.slice(0, at);
    hasMoreBefore = current.hasMoreBefore === true;
    before = current.before ?? prefix[0]?.id ?? null;
  }
  const incomingIds = new Set(incoming.items.map((item) => item.id));
  const items = [...prefix.filter((item) => !incomingIds.has(item.id)), ...incoming.items];
  if (localNotices.length > 0) {
    const positions = new Map(items.map((item, index) => [item.id, index]));
    for (const notice of localNotices) {
      const oldIndex = current.items.findIndex((item) => item.id === notice.id);
      let anchor = -1;
      for (let i = oldIndex - 1; i >= 0; i -= 1) {
        const previous = current.items[i];
        const found = previous ? positions.get(previous.id) : undefined;
        if (found !== undefined) {
          anchor = found;
          break;
        }
      }
      const insertAt = anchor + 1 > 0 && anchor + 1 <= items.length ? anchor + 1 : items.length;
      items.splice(insertAt, 0, notice);
      positions.clear();
      for (let index = 0; index < items.length; index += 1) {
        const item = items[index];
        if (item) positions.set(item.id, index);
      }
    }
  }
  return {
    ...incoming,
    items,
    before,
    ...(hasMoreBefore ? { hasMoreBefore: true } : { hasMoreBefore: false }),
  };
}
