/**
 * Bounded detail projection for sessions whose tail window cannot be served
 * (newest turn over the projection budget, oversized single rows, parse
 * failures). It keeps the newest turn, truncates oversized items in place with
 * a middle omission marker, and trims the oldest items to fit the frame cap.
 * Pure helpers so the projection can be unit-tested without HTTP or a socket.
 */
import type { BoundedTruncatedItem, Item } from '@hermit/protocol';
import { TOOL_RESULT_OMISSION_MARKER } from '@hermit/protocol';
import { TAIL_FRAME_MAX_BYTES, TAIL_SINGLE_ROW_MAX_BYTES } from './tail-window.js';

export interface BoundedItemResult {
  item: Item;
  originalBytes: number;
  previewBytes: number;
  truncated: boolean;
}

function isTruncationField(key: string): boolean {
  return key === 'truncated' || key === 'originalBytes' || key === 'previewBytes';
}

interface StringLeaf {
  parent: Record<string, unknown> | unknown[];
  key: string | number;
  value: string;
  bytes: number;
}

function longestStringLeaf(value: unknown, best: StringLeaf | null = null): StringLeaf | null {
  if (typeof value === 'string') return best;
  if (!value || typeof value !== 'object') return best;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const child = value[i];
      if (typeof child === 'string') {
        const bytes = Buffer.byteLength(child);
        if (!best || bytes > best.bytes) best = { parent: value, key: i, value: child, bytes };
      } else {
        best = longestStringLeaf(child, best);
      }
    }
    return best;
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (isTruncationField(key)) continue;
    const child = record[key];
    if (typeof child === 'string') {
      const bytes = Buffer.byteLength(child);
      if (!best || bytes > best.bytes) best = { parent: record, key, value: child, bytes };
    } else {
      best = longestStringLeaf(child, best);
    }
  }
  return best;
}

/** Keep the head and tail of a string within `budget` UTF-8 bytes. */
export function cutMiddleBytes(text: string, budget: number): string {
  if (Buffer.byteLength(text) <= budget) return text;
  const markerBytes = Buffer.byteLength(TOOL_RESULT_OMISSION_MARKER);
  if (budget <= markerBytes * 2 + 8) return TOOL_RESULT_OMISSION_MARKER.slice(0, Math.max(0, budget));
  const remaining = budget - markerBytes;
  const headBudget = Math.floor(remaining * 0.6);
  const tailBudget = remaining - headBudget;
  let head = '';
  let headUsed = 0;
  for (const ch of text) {
    const bytes = Buffer.byteLength(ch);
    if (headUsed + bytes > headBudget) break;
    head += ch;
    headUsed += bytes;
  }
  let tail = '';
  let tailUsed = 0;
  const chars = [...text];
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const ch = chars[i]!;
    const bytes = Buffer.byteLength(ch);
    if (tailUsed + bytes > tailBudget) break;
    tail = ch + tail;
    tailUsed += bytes;
  }
  return `${head}${TOOL_RESULT_OMISSION_MARKER}${tail}`;
}

/**
 * Bound one item's serialized size by middle-truncating its longest string
 * fields (text, thinking, tool inputs/results, plan text…). The item keeps its
 * kind/id/turn identity and gains `truncated`/`originalBytes`/`previewBytes`.
 */
export function truncateBoundedItem(item: Item, maxBytes = TAIL_SINGLE_ROW_MAX_BYTES): BoundedItemResult | null {
  const originalBytes = Buffer.byteLength(JSON.stringify(item));
  if (originalBytes <= maxBytes) {
    return { item, originalBytes, previewBytes: originalBytes, truncated: false };
  }
  const clone = structuredClone(item) as unknown as Record<string, unknown>;
  delete clone.truncated;
  delete clone.originalBytes;
  delete clone.previewBytes;
  const target = Math.max(1024, maxBytes - 128);
  for (let guard = 0; guard < 128; guard += 1) {
    const current = Buffer.byteLength(JSON.stringify(clone));
    if (current <= target) break;
    const leaf = longestStringLeaf(clone);
    if (!leaf || leaf.bytes <= 64) return null;
    const excess = current - target;
    const nextBudget = Math.max(64, leaf.bytes - excess - 32);
    if (nextBudget >= leaf.bytes) return null;
    const truncated = cutMiddleBytes(leaf.value, nextBudget);
    if (truncated === leaf.value) return null;
    leaf.parent[leaf.key as never] = truncated as never;
  }
  let previewBytes = Buffer.byteLength(JSON.stringify(clone));
  if (previewBytes > maxBytes) return null;
  clone.truncated = true;
  clone.originalBytes = originalBytes;
  clone.previewBytes = 0;
  for (let pass = 0; pass < 4; pass += 1) {
    previewBytes = Buffer.byteLength(JSON.stringify(clone));
    if (clone.previewBytes === previewBytes) break;
    clone.previewBytes = previewBytes;
  }
  const finalItem = clone as unknown as Item;
  previewBytes = Buffer.byteLength(JSON.stringify(finalItem));
  if (previewBytes > maxBytes) return null;
  return { item: finalItem, originalBytes, previewBytes, truncated: true };
}

/**
 * Pick the newest turn's rows: all trailing rows carrying the same turnId,
 * or (for rows without turn ids) the suffix opened by the newest visible user
 * row. Always keeps at least the newest row.
 */
export function latestTurnItems<T extends Item>(items: readonly T[]): { items: T[]; partial: boolean } {
  if (items.length === 0) return { items: [], partial: false };
  let turnId: string | undefined;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const candidate = (items[i] as { turnId?: unknown }).turnId;
    if (typeof candidate === 'string' && candidate) {
      turnId = candidate;
      break;
    }
  }
  let start = items.length - 1;
  if (turnId) {
    while (start > 0) {
      const item = items[start - 1] as { turnId?: unknown };
      if (item.turnId === turnId) start -= 1;
      else if (item.turnId === undefined && (item as { kind?: string }).kind === 'notice') start -= 1;
      else break;
    }
  } else {
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const kind = (items[i] as { kind?: string }).kind;
      if (kind !== 'internal' && kind !== 'assistant') {
        start = i;
        break;
      }
    }
  }
  const picked = items.slice(start);
  return { items: picked, partial: start > 0 };
}

export interface BoundedSelection<T extends Item = Item> {
  items: T[];
  truncatedItems: BoundedTruncatedItem[];
  partialTurn: boolean;
  hasMoreBefore: boolean;
  before: string | null;
}

/**
 * Build the candidate bounded window before frame measurement: newest turn
 * only, oversized rows truncated, truncation metadata collected.
 */
export function selectBoundedItems<T extends Item>(
  items: readonly T[],
  tail: { hasMoreBefore?: boolean; before?: string | null },
  maxItemBytes = TAIL_SINGLE_ROW_MAX_BYTES,
): BoundedSelection<T> | null {
  const latest = latestTurnItems(items);
  if (latest.items.length === 0) return null;
  const out: T[] = [];
  const truncatedItems: BoundedTruncatedItem[] = [];
  for (const item of latest.items) {
    const bounded = truncateBoundedItem(item, maxItemBytes);
    if (!bounded) return null;
    out.push(bounded.item as T);
    if (bounded.truncated) {
      truncatedItems.push({
        itemId: item.id,
        originalBytes: bounded.originalBytes,
        previewBytes: bounded.previewBytes,
      });
    }
  }
  const partialTurn = latest.partial;
  const hasMoreBefore = tail.hasMoreBefore === true || latest.partial;
  const before = out.length > 0 ? out[0]!.id : (tail.before ?? null);
  return { items: out, truncatedItems, partialTurn, hasMoreBefore, before };
}

/**
 * Trim the oldest items until the measured payload fits the frame cap. Always
 * keeps the newest item; dropping any row of the newest turn marks
 * `partialTurn` and advances the `before` cursor.
 */
export function fitBoundedSelection<T extends Item>(
  selection: BoundedSelection<T>,
  measure: (items: T[]) => number,
  maxFrameBytes = TAIL_FRAME_MAX_BYTES,
): BoundedSelection<T> | null {
  let items = [...selection.items];
  let partialTurn = selection.partialTurn;
  let hasMoreBefore = selection.hasMoreBefore;
  while (items.length > 1 && measure(items) > maxFrameBytes) {
    items = items.slice(1);
    partialTurn = true;
    hasMoreBefore = true;
  }
  if (items.length === 0) return null;
  if (measure(items) > maxFrameBytes) return null;
  return {
    items,
    truncatedItems: selection.truncatedItems.filter((entry) => items.some((item) => item.id === entry.itemId)),
    partialTurn,
    hasMoreBefore,
    before: items[0]!.id,
  };
}

/** Middle-truncate one item further to fit a per-response byte budget. */
export function boundSelectedItem<T extends Item>(
  item: T,
  maxBytes: number,
): { item: T; truncated?: BoundedTruncatedItem } | null {
  if (Buffer.byteLength(JSON.stringify(item)) <= maxBytes) return { item };
  const bounded = truncateBoundedItem(item, maxBytes);
  if (!bounded) return null;
  return {
    item: bounded.item as T,
    ...(bounded.truncated
      ? {
          truncated: {
            itemId: item.id,
            originalBytes: bounded.originalBytes,
            previewBytes: bounded.previewBytes,
          },
        }
      : {}),
  };
}
