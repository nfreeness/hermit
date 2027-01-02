import { compareOrder, type Item, type SessionDetail } from '@hermit/protocol';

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

/** First row the server knows, used as the paging cursor after trimming. */
function firstServerId(items: Item[]): string | null {
  for (const item of items) {
    if (!isLocalRow(item)) return item.id;
  }
  return null;
}

/**
 * Enforce a hard window cap from the oldest end: keep the newest rows and move
 * `before` to the first remaining server row so the trimmed rows can be paged
 * back in later. Used for forward history growth and by the tail-follow path.
 */
export function trimOldestWindow(detail: SessionDetail, maxRows: number): SessionDetail {
  if (detail.items.length <= maxRows) return detail;
  const cut = detail.items.length - Math.max(0, maxRows);
  if (cut <= 0) return detail;
  const items = detail.items.slice(cut);
  return {
    ...detail,
    items,
    before: firstServerId(items) ?? detail.before ?? null,
    hasMoreBefore: true,
  };
}

export interface SlidingOlderMerge {
  detail: SessionDetail;
  prepended: boolean;
  /** First row removed from the newest end, for local forward recovery. */
  boundaryId: string | null;
  /** True when merging and trimming left the window and cursor unchanged. */
  noProgress: boolean;
}

/** Whether two loaded windows carry the same rows and paging cursor. */
export function sameLoadedWindow(current: SessionDetail, next: SessionDetail): boolean {
  if (current === next) return true;
  if (
    current.items.length !== next.items.length ||
    current.before !== next.before ||
    (current.hasMoreBefore === true) !== (next.hasMoreBefore === true)
  ) {
    return false;
  }
  for (let index = 0; index < current.items.length; index += 1) {
    if (current.items[index] !== next.items[index]) return false;
  }
  return true;
}

/**
 * Count how many trailing server items may be trimmed from the newest end
 * without touching rows the reader can see. `rowTopByItemId` holds each
 * item's row top in list-local coordinates; missing internal rows are hidden
 * and safe to trim, while any other unmapped row stops the count. `threshold`
 * is the first safe local offset (at least one viewport below the viewport).
 */
export function newestTrimLimitFor(
  items: readonly { id: string; kind: string }[],
  rowTopByItemId: ReadonlyMap<string, number | null>,
  threshold: number,
): number {
  let limit = 0;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (!item) break;
    const top = rowTopByItemId.get(item.id);
    if (top === null || top === undefined) {
      if (item.kind === 'internal') {
        limit += 1;
        continue;
      }
      break;
    }
    if (!Number.isFinite(top) || top < threshold) break;
    limit += 1;
  }
  return limit;
}

/**
 * Prepend one older page while keeping the materialized window inside the cap.
 *
 * While the reader follows the tail, older rows are not prepended. A detached
 * reader at the cap slides the window: the newest rows are dropped first so
 * the anchor stays on screen; `newestTrimLimit` lets the caller restrict that
 * trim to rows at least one viewport away, and any remaining excess is cut
 * from the oldest prepended end (still recoverable through `before`). The
 * returned `boundaryId` is client-local range metadata (not a protocol
 * cursor): scrolling down to it fetches the forward page with `around`.
 */
export function slideOlderWindow(
  current: SessionDetail,
  page: SessionDetail,
  cursor: string,
  maxRows: number,
  options: { newestTrimLimit?: number } = {},
): SlidingOlderMerge | null {
  const merged = mergeOlderPage(current, page, cursor);
  if (!merged) return null;
  if (!merged.prepended) {
    return {
      detail: merged.detail,
      prepended: false,
      boundaryId: null,
      noProgress: sameLoadedWindow(current, merged.detail),
    };
  }
  let items = merged.detail.items;
  let before = merged.detail.before;
  let hasMoreBefore = merged.detail.hasMoreBefore === true;
  let boundaryId: string | null = null;
  const excess = items.length - Math.max(0, maxRows);
  if (excess > 0) {
    const limit = Math.max(0, Math.min(excess, options.newestTrimLimit ?? excess));
    if (limit > 0) {
      const kept = items.length - limit;
      const trimmed = items.slice(kept);
      boundaryId = trimmed.find((item) => !isLocalRow(item))?.id ?? null;
      items = items.slice(0, kept);
    }
    const remaining = excess - limit;
    if (remaining > 0) {
      items = items.slice(remaining);
      before = firstServerId(items) ?? before;
      hasMoreBefore = true;
    }
  }
  const detail: SessionDetail = { ...merged.detail, items, before, hasMoreBefore };
  const noProgress = sameLoadedWindow(current, detail);
  return {
    detail,
    prepended: !noProgress,
    boundaryId: noProgress ? null : boundaryId,
    noProgress,
  };
}

export interface ForwardPageMerge {
  detail: SessionDetail;
  appended: number;
}

/**
 * Merge a forward page fetched around the local boundary into the window:
 * rows after the last overlapping row are appended, local notices are kept,
 * and the oldest end is trimmed symmetrically to stay inside the cap. Returns
 * null when the page shares no row with the current window (the window was
 * replaced and the page answers an old range).
 */
export function mergeForwardPage(
  current: SessionDetail,
  page: SessionDetail,
  maxRows: number,
): ForwardPageMerge | null {
  const known = new Set(current.items.map((item) => item.id));
  let overlap = -1;
  for (let index = page.items.length - 1; index >= 0; index -= 1) {
    const item = page.items[index];
    if (item && known.has(item.id)) {
      overlap = index;
      break;
    }
  }
  if (overlap < 0) return null;
  const appended = page.items.slice(overlap + 1).filter((item) => !known.has(item.id));
  if (appended.length === 0) return { detail: current, appended: 0 };
  const items = [...current.items, ...appended];
  const next: SessionDetail = {
    ...current,
    items,
    ...(page.branches !== undefined ? { branches: page.branches } : {}),
  };
  return { detail: trimOldestWindow(next, maxRows), appended: appended.length };
}

/** The result of folding one confirmed tail window into the active transcript. */
export interface TailWindowMerge {
  detail: SessionDetail;
  /**
   * `fresh`: there was no base window; `merged`: the incoming tail still
   * connects to the base window and keeps its older prefix; `replaced`: a base
   * existed but its prefix was invalidated (branch/reset/truncation/partial
   * metadata) and the whole window was replaced; `stale`: the incoming window
   * carries an older content version than the base and is ignored instead of
   * rewinding it.
   */
  kind: 'fresh' | 'merged' | 'replaced' | 'stale';
  /** Rows kept in front of the incoming window from the base. */
  prefixRows: number;
}

function lastTurnIdOf(detail: SessionDetail): string | undefined {
  if (typeof detail.summary.lastTurnId === 'string' && detail.summary.lastTurnId) return detail.summary.lastTurnId;
  for (let index = detail.items.length - 1; index >= 0; index -= 1) {
    const item = detail.items[index];
    if (item?.kind === 'user' || item?.kind === 'agent_message') return item.id;
  }
  return undefined;
}

function canKeepTailPrefix(current: SessionDetail, incoming: SessionDetail): boolean {
  // An explicit reset always replaces. Otherwise the overlapping `before`
  // anchor proves the incoming tail connects to the loaded window; a known
  // turn list that lacks the base's last turn proves a branch switch. Partial
  // metadata or a missing turn list is not enough to throw away an anchorable
  // prefix (the caller checks the anchor separately).
  if (incoming.reset === true) return false;
  if (!Array.isArray(incoming.turns)) return true;
  const baseLastTurn = lastTurnIdOf(current);
  if (!baseLastTurn) return true;
  return incoming.turns.some((turn) => turn.id === baseLastTurn);
}

/**
 * Choose the base a confirmed tail window merges into: the materialized
 * current transcript window wins, then the previous session snapshot kept in
 * memory, and only with neither is the incoming window fresh.
 */
export function selectTailMergeBase(
  id: string,
  currentStored: SessionDetail | null,
  remembered: SessionDetail | null,
): SessionDetail | null {
  if (currentStored?.summary.id === id) return currentStored;
  if (remembered?.summary.id === id) return remembered;
  return null;
}

/**
 * Whether `incoming` is an older content version than `current` and must not
 * replace or merge over it. Orders from another epoch or either window missing
 * a version stay comparable the legacy way.
 */
function incomingTailIsStale(current: SessionDetail, incoming: SessionDetail): boolean {
  const baseOrder = current.contentOrder;
  const nextOrder = incoming.contentOrder;
  if (!baseOrder || !nextOrder) return false;
  const cmp = compareOrder(baseOrder, nextOrder);
  if (cmp === null) return false;
  if (cmp > 0) return true;
  return (
    cmp === 0 &&
    Boolean(current.metaVersion) &&
    Boolean(incoming.metaVersion) &&
    current.metaVersion !== incoming.metaVersion
  );
}

/**
 * Merge a freshly confirmed tail window into the active transcript.
 *
 * A tail update must not throw away already loaded older history (when the
 * server cursor still anchors it), local notices, or the renderer-owned live
 * run. Branch resets / truncated history replace the window instead. An older
 * incoming version (for example a cached unconfirmed tail record painted while
 * a newer window is already in memory) never rewinds the window.
 */
export function mergeTailWindowResult(current: SessionDetail | null, incoming: SessionDetail): TailWindowMerge {
  if (!current || current.summary.id !== incoming.summary.id) {
    return { detail: incoming, kind: 'fresh', prefixRows: 0 };
  }
  if (incomingTailIsStale(current, incoming)) {
    return { detail: current, kind: 'stale', prefixRows: 0 };
  }
  const localNotices = current.items.filter(
    (item) => isLocalRow(item) && !incoming.items.some((next) => next.id === item.id),
  );
  const keepAllowed = canKeepTailPrefix(current, incoming);
  const withoutLocal = keepAllowed ? current.items.filter((item) => !isLocalRow(item)) : [];
  const cutoff = keepAllowed && incoming.before ? withoutLocal.findIndex((item) => item.id === incoming.before) : -1;
  const kept = cutoff >= 0;
  const prefix: Item[] = kept ? withoutLocal.slice(0, cutoff) : [];
  let before = incoming.before ?? null;
  let hasMoreBefore = incoming.hasMoreBefore === true;
  if (kept) {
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
  const detail: SessionDetail = {
    ...incoming,
    items,
    before,
    ...(hasMoreBefore ? { hasMoreBefore: true } : { hasMoreBefore: false }),
  };
  return { detail, kind: kept ? 'merged' : 'replaced', prefixRows: prefix.length };
}

/**
 * Whether a replaced tail window proves the old branch or history was
 * invalidated (branch switch, reset, truncation). Partial metadata or a
 * missing turn list also replaces the window because it cannot prove the
 * prefix, but it is still an ordinary newer tail: older-page work must rebase
 * on the new cursor instead of treating the reader's target as gone.
 */
export function tailReplacementInvalidatesHistory(current: SessionDetail | null, incoming: SessionDetail): boolean {
  if (!current || current.summary.id !== incoming.summary.id) return false;
  if (current.historyTruncated === true) return true;
  if (incoming.reset === true || incoming.historyTruncated === true) return true;
  if (incoming.metadataPartial === true || !Array.isArray(incoming.turns)) return false;
  const baseLastTurn = lastTurnIdOf(current);
  if (!baseLastTurn) return false;
  return !incoming.turns.some((turn) => turn.id === baseLastTurn);
}

/**
 * Classify a same-branch tail update whose `before` anchor no longer connects
 * to the loaded window. Such a window can be repaired by fetching the rows
 * after the local cursor (a delta bridge) and re-merging; it must not be
 * reported as a manual gap or immediately replace loaded history. Proven
 * resets, truncations and branch switches return null and replace normally.
 */
export function tailGapReason(
  current: SessionDetail | null,
  incoming: SessionDetail,
  merge: TailWindowMerge,
): string | null {
  if (!current || current.summary.id !== incoming.summary.id) return null;
  if (merge.kind !== 'replaced') return null;
  if (incoming.reset === true || incoming.historyTruncated === true) return null;
  if (tailReplacementInvalidatesHistory(current, incoming)) return null;
  return incoming.metadataPartial === true
    ? 'metadata-partial'
    : incoming.turns === undefined
      ? 'turns-missing'
      : 'anchor-missing';
}

/** Convenience wrapper for callers that only need the merged detail. */
export function mergeTailWindow(current: SessionDetail | null, incoming: SessionDetail): SessionDetail {
  return mergeTailWindowResult(current, incoming).detail;
}
