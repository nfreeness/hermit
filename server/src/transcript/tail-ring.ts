/**
 * Bounded item ring kept by a `wantTail` transcript parse.
 *
 * The ring holds the newest complete source items (including internal rows)
 * within explicit row and byte budgets. It exists only for the current parse
 * and is never kept alongside a full item array in the read-model projection.
 */
import type { BackgroundTaskInfo, Branch, Item, TurnInfo } from '@hermit/protocol';
import { weighValue } from '@hermit/protocol/weigh';

export const TAIL_RING_MAX_ROWS = 1500;
export const TAIL_RING_MAX_BYTES = 8 * 1024 * 1024;
export const TAIL_LIMIT = 80;
export const TAIL_MAX_BYTES = 128 * 1024;
export const TAIL_ALIGN_BACK = 80;
/** Visible rows needed to prove a standard tail window and its alignment margin. */
export const TAIL_RING_HORIZON_VISIBLE = TAIL_LIMIT + 2 * TAIL_ALIGN_BACK + 4;

export interface TailRingState {
  bytes: number;
  dropped: boolean;
}

export interface TailParseSection {
  items: Item[];
  turns: TurnInfo[];
  branches: Branch[];
  tasks?: BackgroundTaskInfo[];
  historyTruncated?: boolean;
  /** True when the ring evicted older source items. */
  ringTruncated: boolean;
  /** Retained visible (non-internal) rows. */
  visibleCount: number;
  lastTurnId?: string;
  /** Lineage root turn id of the active branch. */
  chainId?: string;
}

export function createRingState(): TailRingState {
  return { bytes: 0, dropped: false };
}

export function isTailVisibleItem(item: Item): boolean {
  return item.kind !== 'internal';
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
    lastTurnId?: string;
  } = {},
): TailParseSection {
  let visibleCount = 0;
  for (const item of items) if (isTailVisibleItem(item)) visibleCount += 1;
  const chainId = turns[0]?.id;
  const lastTurnId = rest.lastTurnId ?? turns[turns.length - 1]?.id;
  return {
    items,
    turns,
    branches,
    ...(rest.tasks ? { tasks: rest.tasks } : {}),
    ...(rest.historyTruncated ? { historyTruncated: true } : {}),
    ringTruncated: ring.dropped,
    visibleCount,
    ...(lastTurnId ? { lastTurnId } : {}),
    ...(chainId ? { chainId } : {}),
  };
}
