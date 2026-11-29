import { Buffer } from 'node:buffer';
import type { Item } from '@hermit/protocol';

/**
 * Transcript pagination.
 *
 * A page is measured in items, not bytes: one huge tool result can be worth
 * hundreds of rows, and the client only needs a screenful to paint. The start
 * is nudged backwards to a prompt so a page never opens in the middle of a
 * turn — unless that would cost more than `PAGE_ALIGN_BACK` extra rows, which
 * keeps one pathological turn from defeating the limit.
 *
 * The newest page and every page before it use the same rule, so a client that
 * walks upwards never gets a different shape of window.
 *
 * On a slow link a row count is the wrong knob: a phone on DERP pays for bytes,
 * and forty rows can already weigh 100 KB. An optional `maxBytes` trims the
 * window from the oldest side, keeping at least one row, and only extends back
 * to a prompt when the whole page still fits the budget.
 */
export const PAGE_LIMIT_DEFAULT = 160;
export const PAGE_LIMIT_MAX = 400;
const PAGE_ALIGN_BACK = 80;

/** Bounds for a client-supplied byte budget; see `resolvePageQuery`. */
export const PAGE_MAX_BYTES_MIN = 32 * 1024;
export const PAGE_MAX_BYTES_MAX = 4 * 1024 * 1024;

interface SessionPageOptions {
  before?: string | null;
  limit?: number | null;
  /**
   * Cap on the JSON payload of `items`, in UTF-8 bytes. `undefined` and `null`
   * both disable it — only an explicit positive number turns it on, so a client
   * that does not know about the budget keeps the row-count behaviour.
   */
  maxBytes?: number | null;
}

interface SessionPage {
  items: Item[];
  /** Older rows exist before `items[0]`. */
  hasMoreBefore: boolean;
  /** Cursor for the next older page: the id of `items[0]`. */
  before: string | null;
  /** The cursor is gone (compaction, branch switch); reload from the tail. */
  reset: boolean;
}

/** Pagination query parsed without substituting defaults. */
interface PageQuery {
  before: string | null;
  limit: number | null;
  maxBytes: number | null;
}

/**
 * Conversation rows, as opposed to the bookkeeping the CLI rewrites after
 * every request (`last-prompt`, `mode`, `queue-operation`, file snapshots).
 * The client hides those by default, so counting them as page content can
 * hand back a page that renders as blank.
 */
function isVisible(item: Item | undefined): boolean {
  return item !== undefined && item.kind !== 'internal';
}

function pageStart(items: Item[], end: number, limit: number): number {
  let start = end;
  let visible = 0;
  while (start > 0 && visible < limit) {
    start -= 1;
    if (isVisible(items[start])) visible += 1;
  }
  // A transcript with no conversation row at all keeps the row-count rule.
  if (visible === 0) start = Math.max(0, end - limit);
  if (start > 0) {
    // Open on a prompt when one is close, measured in visible rows so a long
    // bookkeeping run cannot make the alignment window meaningless.
    let index = start;
    let seen = 0;
    while (index > 0 && seen <= PAGE_ALIGN_BACK) {
      index -= 1;
      if (!isVisible(items[index])) continue;
      seen += 1;
      if (items[index]!.kind === 'user') {
        start = index;
        break;
      }
    }
  }
  return start;
}

/** Clamp a client-supplied limit into the range the server is willing to send. */
export function clampLimit(raw: number | null | undefined): number {
  if (raw === null || raw === undefined || !Number.isFinite(raw)) return PAGE_LIMIT_DEFAULT;
  return Math.min(PAGE_LIMIT_MAX, Math.max(1, Math.trunc(raw)));
}

/** Clamp a client-supplied byte budget into a range worth honouring. */
function clampMaxBytes(raw: number): number {
  return Math.min(PAGE_MAX_BYTES_MAX, Math.max(PAGE_MAX_BYTES_MIN, Math.trunc(raw)));
}

/**
 * Parse the pagination query without deciding defaults.
 *
 * - `before`: a non-empty string, else null.
 * - `limit`: a finite number string clamped by `clampLimit`, else null.
 *   `?limit=` is `Number('') = 0` → clamped to 1, matching the route's
 *   existing behaviour; `?limit=abc` is null, which keeps the no-param
 *   full-transcript path. A missing limit must stay null — substituting
 *   `PAGE_LIMIT_DEFAULT` here would turn every no-param request (full
 *   transcript, export, `loadFull`) into a 160-row page.
 * - `maxBytes`: a finite number > 0, clamped to `[PAGE_MAX_BYTES_MIN,
 *   PAGE_MAX_BYTES_MAX]`, else null. `0`, `-1`, `abc` and an absent value all
 *   yield null, so a client cannot accidentally turn the budget on.
 */
export function resolvePageQuery(query: Record<string, unknown>): PageQuery {
  const rawBefore = query.before;
  const before = typeof rawBefore === 'string' && rawBefore.length > 0 ? rawBefore : null;

  let limit: number | null = null;
  const rawLimit = query.limit;
  if (typeof rawLimit === 'string') {
    const value = Number(rawLimit);
    if (Number.isFinite(value)) limit = clampLimit(value);
  }

  let maxBytes: number | null = null;
  const rawMaxBytes = query.maxBytes;
  if (typeof rawMaxBytes === 'string') {
    const value = Number(rawMaxBytes);
    if (Number.isFinite(value) && value > 0) maxBytes = clampMaxBytes(value);
  }

  return { before, limit, maxBytes };
}

/**
 * UTF-8 bytes this row costs on the wire. `weighValue` measures retained V8
 * memory (UTF-16 strings) and can differ from the payload by ~50% on Chinese
 * text; the budget exists to bound transfer, so measure transfer.
 */
function itemBytes(item: Item): number {
  return Buffer.byteLength(JSON.stringify(item));
}

/**
 * Trim `[start, end)` from the oldest side until it fits `maxBytes`.
 * Keeps at least one row, however large: the cursor must advance, and a page
 * with no rows cannot be walked upwards.
 */
function trimToBudget(items: Item[], start: number, end: number, maxBytes: number): { start: number; bytes: number } {
  let bytes = 0;
  let next = end;
  while (next > start) {
    const size = itemBytes(items[next - 1]!);
    if (next < end && bytes + size > maxBytes) break;
    bytes += size;
    next -= 1;
  }
  // The budget can trim away every conversation row, which the client renders
  // as a blank page. Keep the nearest visible row even when it alone exceeds
  // the budget: a page with no rows cannot be walked upwards.
  let hasVisible = false;
  for (let index = next; index < end; index += 1) {
    if (isVisible(items[index])) {
      hasVisible = true;
      break;
    }
  }
  if (!hasVisible) {
    let index = next;
    while (index > 0 && !isVisible(items[index - 1])) index -= 1;
    if (index > 0) {
      next = index - 1;
      // The forced row and the bookkeeping run above it are part of the page,
      // so weigh the window again: reporting only the trimmed tail would let
      // `alignWithinBudget` extend a page far past `maxBytes`.
      bytes = 0;
      for (let row = next; row < end; row += 1) bytes += itemBytes(items[row]!);
    }
  }
  return { start: next, bytes };
}

/**
 * Extend a byte-trimmed window back to the nearest prompt, but only when the
 * whole page still fits the budget. A page may therefore start mid-turn; the
 * client merges by item id and the cursor is an arbitrary row id, so nothing
 * depends on the page boundary being a turn boundary.
 */
function alignWithinBudget(items: Item[], start: number, maxBytes: number, bytes: number): number {
  if (start <= 0) return start;
  const floor = Math.max(0, start - PAGE_ALIGN_BACK);
  for (let index = start; index >= floor; index -= 1) {
    if (items[index]?.kind !== 'user') continue;
    let extended = bytes;
    for (let row = index; row < start; row += 1) extended += itemBytes(items[row]!);
    return extended <= maxBytes ? index : start;
  }
  return start;
}

/**
 * The page that ends just before `before` (or at the newest row when it is
 * absent). `end` is exclusive.
 */
export function sessionPage(items: Item[], options: SessionPageOptions = {}): SessionPage {
  const limit = clampLimit(options.limit);
  const before = options.before ?? null;
  let end = items.length;
  if (before) {
    const index = items.findIndex((item) => item.id === before);
    if (index < 0) {
      return { items: [], hasMoreBefore: false, before: null, reset: true };
    }
    end = index;
  }
  const maxBytes =
    typeof options.maxBytes === 'number' && Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? options.maxBytes
      : null;
  let start = pageStart(items, end, limit);
  if (maxBytes !== null) {
    const trimmed = trimToBudget(items, start, end, maxBytes);
    start = alignWithinBudget(items, trimmed.start, maxBytes, trimmed.bytes);
  }
  const page = items.slice(start, end);
  return {
    items: page,
    hasMoreBefore: start > 0,
    before: page[0]?.id ?? null,
    reset: false,
  };
}
