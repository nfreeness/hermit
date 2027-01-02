/**
 * Bounded item ring kept by a `wantTail` transcript parse.
 *
 * The ring holds the newest complete source items (including internal rows)
 * within explicit row and byte budgets. It exists only for the current parse
 * and is never kept alongside a full item array in the read-model projection.
 *
 * Every eviction records what was lost (original turn ids and visible user
 * rows) in this one place. Callers only pass an optional cleanup callback for
 * their own lookup maps; evidence never depends on that callback.
 */
import type { BackgroundTaskInfo, Branch, Item, TurnInfo } from '@hermit/protocol';
import { weighValue } from '@hermit/protocol/weigh';

export const TAIL_RING_MAX_ROWS = 1500;
export const TAIL_RING_MAX_BYTES = 8 * 1024 * 1024;
/** Default (old-client / mobile) request window. */
export const TAIL_LIMIT = 80;
export const TAIL_MAX_BYTES = 128 * 1024;

export interface TailRingState {
  bytes: number;
  dropped: boolean;
  /** Original (pre-alias) turnId of every evicted item, snapshot at eviction. */
  droppedTurnIds: Set<string>;
  /** A visible user item was evicted. */
  droppedVisibleUser: boolean;
  /** A visible user item without a turnId was evicted. */
  droppedUntaggedVisibleUser: boolean;
  /** A read/parse layer dropped content that cannot be attributed to an item. */
  untrackedTruncation: boolean;
}

export interface TailParseSection {
  items: Item[];
  turns: TurnInfo[];
  branches: Branch[];
  tasks?: BackgroundTaskInfo[];
  historyTruncated?: boolean;
  /**
   * The source read was bounded (for example a size-truncated rollout) so
   * older rows exist outside this section even though the runtime did not
   * delete history. Kept internal; projects to `hasMoreBefore`/`before`.
   */
  sourceHasMoreBefore?: boolean;
  /** True when the ring evicted older source items. */
  ringTruncated: boolean;
  /** Retained visible (non-internal) rows. */
  visibleCount: number;
  lastTurnId?: string;
  /** Lineage root turn id of the active branch. */
  chainId?: string;
  /** Eviction evidence, normalised to the parser's final turn-id space. */
  droppedTurnIds: Set<string>;
  droppedVisibleUser: boolean;
  droppedUntaggedVisibleUser: boolean;
  untrackedTruncation: boolean;
}

export function createRingState(): TailRingState {
  return {
    bytes: 0,
    dropped: false,
    droppedTurnIds: new Set<string>(),
    droppedVisibleUser: false,
    droppedUntaggedVisibleUser: false,
    untrackedTruncation: false,
  };
}

export function isTailVisibleItem(item: Item): boolean {
  return item.kind !== 'internal';
}

function recordDropped(ring: TailRingState, item: Item): void {
  if (typeof item.turnId === 'string' && item.turnId) ring.droppedTurnIds.add(item.turnId);
  if (item.kind === 'user' || item.kind === 'agent_message') {
    ring.droppedVisibleUser = true;
    if (typeof item.turnId !== 'string' || !item.turnId) ring.droppedUntaggedVisibleUser = true;
  }
}

export function trimTailRing(ring: TailRingState, items: Item[], onDrop?: (item: Item) => void, slack = 32): void {
  while ((items.length > TAIL_RING_MAX_ROWS || ring.bytes > TAIL_RING_MAX_BYTES) && items.length > 1) {
    let count = 1;
    if (items.length > TAIL_RING_MAX_ROWS) {
      count = Math.min(items.length - 1, items.length - TAIL_RING_MAX_ROWS + slack);
    } else {
      count = Math.min(items.length - 1, 16);
    }
    const removed = items.splice(0, count);
    for (const item of removed) {
      ring.bytes -= weighValue(item);
      recordDropped(ring, item);
      onDrop?.(item);
    }
    ring.dropped = true;
  }
  if (ring.bytes < 0) ring.bytes = 0;
}

export function pushTailRingItem(ring: TailRingState, items: Item[], item: Item, onDrop?: (item: Item) => void): void {
  items.push(item);
  ring.bytes += weighValue(item);
  trimTailRing(ring, items, onDrop, 32);
}

export function finalizeTailRing(ring: TailRingState, items: Item[], onDrop?: (item: Item) => void): void {
  ring.bytes = 0;
  for (const item of items) ring.bytes += weighValue(item);
  trimTailRing(ring, items, onDrop, 0);
}

export function tailSection(
  items: Item[],
  turns: TurnInfo[],
  branches: Branch[],
  ring: TailRingState,
  rest: {
    tasks?: BackgroundTaskInfo[];
    historyTruncated?: boolean;
    sourceHasMoreBefore?: boolean;
    lastTurnId?: string;
    /** Map a dropped item's recorded turnId into the parser's final id space. */
    resolveTurnId?: (id: string) => string;
  } = {},
): TailParseSection {
  let visibleCount = 0;
  for (const item of items) if (isTailVisibleItem(item)) visibleCount += 1;
  const chainId = turns[0]?.id;
  const lastTurnId = rest.lastTurnId ?? turns[turns.length - 1]?.id;
  const resolve = rest.resolveTurnId ?? ((id: string) => id);
  const droppedTurnIds = new Set<string>();
  for (const id of ring.droppedTurnIds) droppedTurnIds.add(resolve(id));
  return {
    items,
    turns,
    branches,
    ...(rest.tasks ? { tasks: rest.tasks } : {}),
    ...(rest.historyTruncated ? { historyTruncated: true } : {}),
    ...(rest.sourceHasMoreBefore ? { sourceHasMoreBefore: true } : {}),
    ringTruncated: ring.dropped,
    visibleCount,
    ...(lastTurnId ? { lastTurnId } : {}),
    ...(chainId ? { chainId } : {}),
    droppedTurnIds,
    droppedVisibleUser: ring.droppedVisibleUser,
    droppedUntaggedVisibleUser: ring.droppedUntaggedVisibleUser,
    untrackedTruncation: ring.untrackedTruncation,
  };
}
