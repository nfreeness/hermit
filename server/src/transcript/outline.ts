import { createHash } from 'node:crypto';
import type { Item, OutlineItem, SessionOutlinePage } from '@hermit/protocol';

/**
 * Whole-session outline projection.
 *
 * The outline is a read-only summary of the visible user messages on the
 * active branch. Its version is a digest of those entries only, so streaming
 * assistant output, tool rows and `contentOrder` never invalidate it. Pages are
 * packed from newest to oldest into a hard 64 KiB JSON budget and keep a
 * contiguous suffix of entries.
 */

export const OUTLINE_PAGE_LIMIT_DEFAULT = 200;
export const OUTLINE_PAGE_LIMIT_MAX = 400;
export const OUTLINE_PAGE_MAX_BYTES = 64 * 1024;
export const OUTLINE_PREVIEW_MAX_CODE_POINTS = 120;
export const OUTLINE_PREVIEW_MAX_BYTES = 280;
export const OUTLINE_CACHE_MAX_BYTES = 1024 * 1024;
export const OUTLINE_CACHE_MAX_SESSIONS = 64;
export const OUTLINE_CURSOR_MAX_LENGTH = 1024;

export interface OutlineProjection {
  outlineVersion: string;
  total: number;
  items: OutlineItem[];
}

export interface OutlinePageInput {
  sessionId: string;
  projection: OutlineProjection;
  limit?: number;
  cursor?: string | null;
  ifNoneMatch?: string | null;
}

export interface OutlinePageResult {
  status: 200 | 304;
  body?: SessionOutlinePage;
}

/**
 * Plain-text preview clipped without splitting a Unicode code point: at most
 * 120 code points and 280 UTF-8 bytes. A clipped preview ends with `…` within
 * both limits.
 */
export function clipOutlinePreview(text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  const points = Array.from(normalized);
  const fits = (limitPoints: number, limitBytes: number): { value: string; clipped: boolean } => {
    let value = '';
    let bytes = 0;
    let count = 0;
    for (const point of points) {
      if (count >= limitPoints) return { value, clipped: true };
      const pointBytes = Buffer.byteLength(point, 'utf8');
      if (bytes + pointBytes > limitBytes) return { value, clipped: true };
      value += point;
      bytes += pointBytes;
      count += 1;
    }
    return { value, clipped: false };
  };
  const full = fits(OUTLINE_PREVIEW_MAX_CODE_POINTS, OUTLINE_PREVIEW_MAX_BYTES);
  if (!full.clipped) return full.value;
  // Reserve room for the ellipsis (1 code point, 3 UTF-8 bytes).
  const head = fits(OUTLINE_PREVIEW_MAX_CODE_POINTS - 1, OUTLINE_PREVIEW_MAX_BYTES - 3);
  return `${head.value}…`;
}

function isNativeGoalControlText(text: string): boolean {
  return /^\/goal\s+(?:resume|clear|continue)\s*$/i.test(text.trim());
}

function userOutlineItems(items: readonly Item[], nativeGoalControl: boolean): OutlineItem[] {
  const out: OutlineItem[] = [];
  for (const item of items) {
    if (item.kind !== 'user' || item.local === true) continue;
    if (nativeGoalControl && isNativeGoalControlText(item.text)) continue;
    out.push({
      index: out.length,
      itemId: item.id,
      ...(item.turnId ? { turnId: item.turnId } : {}),
      preview: clipOutlinePreview(item.text),
      ...(item.images && item.images.length > 0 ? { hasImages: true } : {}),
    });
  }
  return out;
}

/** Digest of the active branch's visible user entries, independent of contentOrder. */
export function outlineVersionFor(backend: string, items: readonly OutlineItem[]): string {
  const canonical = items.map((item) => [
    item.index,
    item.itemId,
    item.turnId ?? null,
    item.preview,
    item.hasImages === true,
  ]);
  return createHash('sha256')
    .update(JSON.stringify([backend, canonical]))
    .digest('base64url');
}

export function buildOutlineProjection(
  backend: string,
  items: readonly Item[],
  options: { nativeGoalControl?: boolean } = {},
): OutlineProjection {
  const visible = userOutlineItems(items, options.nativeGoalControl === true);
  return {
    outlineVersion: outlineVersionFor(backend, visible),
    total: visible.length,
    items: visible,
  };
}

export function emptyOutlineProjection(backend: string): OutlineProjection {
  return {
    outlineVersion: outlineVersionFor(backend, []),
    total: 0,
    items: [],
  };
}

/** Pack the outline from one user item projection (used by compact-index reads). */
export function appendOutlineUserItem(
  entries: OutlineItem[],
  item: { id: string; text: string; turnId?: string; images?: unknown[]; local?: true },
  nativeGoalControl: boolean,
): void {
  if (item.local === true) return;
  if (nativeGoalControl && isNativeGoalControlText(item.text)) return;
  entries.push({
    index: entries.length,
    itemId: item.id,
    ...(item.turnId ? { turnId: item.turnId } : {}),
    preview: clipOutlinePreview(item.text),
    ...(item.images && item.images.length > 0 ? { hasImages: true } : {}),
  });
}

export function projectionFromOutlineItems(backend: string, items: OutlineItem[]): OutlineProjection {
  return {
    outlineVersion: outlineVersionFor(backend, items),
    total: items.length,
    items,
  };
}

export function encodeOutlineCursor(outlineVersion: string, beforeIndex: number): string {
  return Buffer.from(JSON.stringify({ v: outlineVersion, b: beforeIndex }), 'utf8').toString('base64url');
}

export function decodeOutlineCursor(cursor: string): { outlineVersion: string; beforeIndex: number } | null {
  if (!cursor || cursor.length > OUTLINE_CURSOR_MAX_LENGTH) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const version = record.v;
  const beforeIndex = record.b;
  if (typeof version !== 'string' || !version) return null;
  if (typeof beforeIndex !== 'number' || !Number.isInteger(beforeIndex)) return null;
  return { outlineVersion: version, beforeIndex };
}

export function outlineEtag(outlineVersion: string): string {
  return `"${outlineVersion}"`;
}

function normalizeEtagValue(value: string): string {
  const trimmed = value.trim();
  const withoutWeak = trimmed.startsWith('W/') || trimmed.startsWith('w/') ? trimmed.slice(2).trim() : trimmed;
  if (withoutWeak === '*') return '*';
  if (withoutWeak.startsWith('"') && withoutWeak.endsWith('"') && withoutWeak.length >= 2) {
    return withoutWeak.slice(1, -1);
  }
  return withoutWeak;
}

export function outlineIfNoneMatchMatches(ifNoneMatch: string | null | undefined, outlineVersion: string): boolean {
  if (!ifNoneMatch) return false;
  for (const part of ifNoneMatch.split(',')) {
    const value = normalizeEtagValue(part);
    if (value === '*' || value === outlineVersion) return true;
  }
  return false;
}

export function normalizeOutlineLimit(value: number | null | undefined): number {
  if (value === null || value === undefined) return OUTLINE_PAGE_LIMIT_DEFAULT;
  if (!Number.isFinite(value)) return OUTLINE_PAGE_LIMIT_DEFAULT;
  const limit = Math.trunc(value);
  if (limit <= 0) return OUTLINE_PAGE_LIMIT_DEFAULT;
  return Math.min(OUTLINE_PAGE_LIMIT_MAX, limit);
}

function pageOverheadBytes(
  sessionId: string,
  outlineVersion: string,
  total: number,
  olderCursor: string | null,
  reset: boolean,
): number {
  const empty = JSON.stringify({
    sessionId,
    outlineVersion,
    total,
    items: [],
    olderCursor,
    ...(reset ? { reset: true as const } : {}),
  });
  // The empty array is two bytes; with items the brackets stay and commas
  // between entries are counted by the caller.
  return Buffer.byteLength(empty, 'utf8');
}

function fitOutlineItemForPage(
  sessionId: string,
  outlineVersion: string,
  total: number,
  item: OutlineItem,
  start: number,
  reset: boolean,
): { item: OutlineItem; jsonBytes: number } {
  const olderCursor = start > 0 ? encodeOutlineCursor(outlineVersion, start) : null;
  const overhead = pageOverheadBytes(sessionId, outlineVersion, total, olderCursor, reset);
  const fits = (candidate: OutlineItem): { item: OutlineItem; jsonBytes: number } | null => {
    const jsonBytes = Buffer.byteLength(JSON.stringify(candidate), 'utf8');
    if (overhead + jsonBytes > OUTLINE_PAGE_MAX_BYTES) return null;
    return { item: candidate, jsonBytes };
  };
  return (
    fits({ ...item, preview: item.preview }) ??
    fits({ ...item, preview: '' }) ??
    (() => {
      throw new RangeError('outline entry exceeds page byte budget');
    })()
  );
}

/**
 * Build one outline page. The response always fits {@link OUTLINE_PAGE_MAX_BYTES}
 * and holds at least one entry when the session is non-empty. A cursor from
 * another version or an invalid cursor yields the latest page with `reset`.
 */
export function buildOutlinePage(input: OutlinePageInput): OutlinePageResult {
  const { sessionId, projection } = input;
  const limit = normalizeOutlineLimit(input.limit);
  const outlineVersion = projection.outlineVersion;
  const total = projection.total;

  if (!input.cursor && outlineIfNoneMatchMatches(input.ifNoneMatch, outlineVersion)) {
    return { status: 304 };
  }

  let reset = false;
  let rangeEnd = total;
  if (input.cursor) {
    const decoded = decodeOutlineCursor(input.cursor);
    if (
      !decoded ||
      decoded.outlineVersion !== outlineVersion ||
      decoded.beforeIndex <= 0 ||
      decoded.beforeIndex >= total
    ) {
      reset = true;
      rangeEnd = total;
    } else {
      rangeEnd = decoded.beforeIndex;
    }
  }

  if (total === 0 || rangeEnd <= 0) {
    return {
      status: 200,
      body: {
        sessionId,
        outlineVersion,
        total,
        items: [],
        olderCursor: null,
        ...(reset ? { reset: true as const } : {}),
      },
    };
  }

  // Pack the contiguous suffix ending at rangeEnd, newest to oldest.
  let start = rangeEnd;
  const chosen: OutlineItem[] = [];
  let chosenJsonBytes = 0;
  const lowest = Math.max(0, rangeEnd - limit);
  for (let index = rangeEnd - 1; index >= lowest; index -= 1) {
    const item = projection.items[index];
    if (!item) break;
    const jsonBytes = Buffer.byteLength(JSON.stringify(item), 'utf8');
    const candidateStart = index;
    const cursor = candidateStart > 0 ? encodeOutlineCursor(outlineVersion, candidateStart) : null;
    const overhead = pageOverheadBytes(sessionId, outlineVersion, total, cursor, reset);
    const count = chosen.length + 1;
    const totalBytes = overhead + chosenJsonBytes + jsonBytes + (count - 1);
    if (totalBytes > OUTLINE_PAGE_MAX_BYTES) break;
    chosen.push(item);
    chosenJsonBytes += jsonBytes;
    start = candidateStart;
  }
  chosen.reverse();

  if (chosen.length === 0) {
    const item = projection.items[rangeEnd - 1];
    if (!item) throw new RangeError('outline page range is empty');
    const fitted = fitOutlineItemForPage(sessionId, outlineVersion, total, item, rangeEnd - 1, reset);
    start = rangeEnd - 1;
    chosen.push(fitted.item);
  }

  const olderCursor = start > 0 ? encodeOutlineCursor(outlineVersion, start) : null;
  const body: SessionOutlinePage = {
    sessionId,
    outlineVersion,
    total,
    items: chosen,
    olderCursor,
    ...(reset ? { reset: true as const } : {}),
  };
  const serialized = JSON.stringify(body);
  if (Buffer.byteLength(serialized, 'utf8') > OUTLINE_PAGE_MAX_BYTES) {
    // Defensive: should be unreachable because every candidate was measured.
    throw new RangeError('outline page exceeds byte budget');
  }
  return { status: 200, body };
}

export function outlineProjectionBytes(projection: OutlineProjection): number {
  return Buffer.byteLength(JSON.stringify(projection.items), 'utf8');
}

interface OutlineCacheEntry {
  projection: OutlineProjection;
  storageKey: string;
  bytes: number;
  usedAt: number;
}

/**
 * Per-session LRU cache for the latest successful outline projection. Only one
 * version is kept per session; total accounted bytes stay within
 * {@link OUTLINE_CACHE_MAX_BYTES} and entries within
 * {@link OUTLINE_CACHE_MAX_SESSIONS}. Same-version page and 304 requests hit
 * this cache without dispatching a worker parse.
 */
export class OutlineProjectionCache {
  private readonly entries = new Map<string, OutlineCacheEntry>();
  private totalBytes = 0;
  private clock = 0;

  constructor(
    private readonly maxBytes = OUTLINE_CACHE_MAX_BYTES,
    private readonly maxSessions = OUTLINE_CACHE_MAX_SESSIONS,
  ) {}

  get(sessionId: string, storageKey: string): OutlineProjection | null {
    const entry = this.entries.get(sessionId);
    if (!entry) return null;
    if (entry.storageKey !== storageKey) return null;
    entry.usedAt = ++this.clock;
    this.entries.delete(sessionId);
    this.entries.set(sessionId, entry);
    return entry.projection;
  }

  set(sessionId: string, storageKey: string, projection: OutlineProjection): void {
    const bytes = outlineProjectionBytes(projection);
    const previous = this.entries.get(sessionId);
    if (previous) {
      this.totalBytes -= previous.bytes;
      this.entries.delete(sessionId);
    }
    if (bytes > this.maxBytes || this.maxBytes <= 0) return;
    while (
      this.entries.size > 0 &&
      (this.totalBytes + bytes > this.maxBytes || this.entries.size >= this.maxSessions)
    ) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      const evicted = this.entries.get(oldest);
      if (evicted) this.totalBytes -= evicted.bytes;
      this.entries.delete(oldest);
    }
    this.entries.set(sessionId, { projection, storageKey, bytes, usedAt: ++this.clock });
    this.totalBytes += bytes;
  }

  delete(sessionId: string): void {
    const entry = this.entries.get(sessionId);
    if (!entry) return;
    this.totalBytes -= entry.bytes;
    this.entries.delete(sessionId);
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }

  get size(): number {
    return this.entries.size;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  peek(sessionId: string): OutlineProjection | null {
    return this.entries.get(sessionId)?.projection ?? null;
  }
}
