/**
 * Size budgets for the client's in-memory caches.
 *
 * A count alone is a poor ceiling: eight parsed transcripts or forty
 * highlighted files can be a few megabytes or a few gigabytes depending on
 * what the window happened to open. Every cache here keeps a weight per entry
 * (transcript rows, source characters) and evicts from the oldest end until
 * both the entry count and the total weight fit.
 */

/** Conversations kept parsed in memory; switching back is then a render. */
export const MEMORY_SESSIONS = 8;
/** Rows kept across those conversations; the active one is never evicted. */
export const MEMORY_ROWS = 4_000;

/** Highlighted results kept for re-renders. */
export const HIGHLIGHT_ENTRIES = 40;
/** Source characters kept across them; a token tree weighs more than its text. */
export const HIGHLIGHT_CHARS = 4_000_000;
/** A single file above this size is not worth caching. */
export const HIGHLIGHT_MAX_CHARS = 256_000;

/** Parsed Markdown subtrees kept across rows and virtualized remounts. */
export const MARKDOWN_ENTRIES = 64;
/** Source characters kept across parsed Markdown subtrees. */
export const MARKDOWN_CHARS = 2_000_000;
/** A single Markdown chunk above this size is parsed fresh each time. */
export const MARKDOWN_MAX_CHARS = 512_000;

/** Raw patches kept parsed for previews and diffs. */
export const DIFF_PARSE_ENTRIES = 32;
/** Patch source characters kept parsed. */
export const DIFF_PARSE_CHARS = 2_000_000;
/** A single patch above this size is parsed fresh each time. */
export const DIFF_PARSE_MAX_CHARS = 512_000;

/** Rows outside the viewport rendered on each side by list virtualization. */
export const VIRTUAL_OVERSCAN = 6;
/** Longest list kept mounted in full before the virtual window engages. */
export const VIRTUALIZE_AFTER_ROWS = 80;

/**
 * Rows the open transcript keeps loaded. A reader at the tail is not looking at
 * the oldest rows, so they can be dropped and paged again on the way up; a
 * window left running for days would otherwise keep every turn it ever showed.
 */
export const WINDOW_ROWS = 2_000;

/**
 * One bounded restore attempt may page this many times and prepend at most this
 * many rows while loading back to a remembered reading position. Each retry
 * starts a fresh window; total rows in the open window never exceed WINDOW_ROWS.
 */
export const RESTORE_MAX_PAGES = 6;
export const RESTORE_MAX_ROWS = 1_200;

/**
 * Whole-session outline budgets. The outline is loaded latest-first in pages
 * and automatically continues to this many newest entries; it is an
 * automatic-fill budget, not a storage cap — an explicit "load earlier" click
 * appends further pages.
 */
export const OUTLINE_AUTO_MAX_ENTRIES = 4_000;
/** Outlines kept across conversations, bounded by entries and charged bytes. */
export const OUTLINE_CACHE_ENTRIES = 16;
export const OUTLINE_CACHE_BYTES = 2 * 1024 * 1024;

interface CacheLimits {
  entries: number;
  weight: number;
}

/**
 * Keys to drop, oldest first, until both limits fit. `protectedKey` (the
 * conversation on screen) is skipped but does not stop the sweep: a cache made
 * only of the protected entry has nothing else to give.
 */
export function evictWeighted(
  order: Iterable<string>,
  weights: Map<string, number>,
  totalWeight: number,
  limits: CacheLimits,
  protectedKey?: string | null,
): string[] {
  const entries = [...order];
  const dropped: string[] = [];
  let count = entries.length;
  let weight = totalWeight;
  for (const key of entries) {
    if (count <= limits.entries && weight <= limits.weight) break;
    if (key === protectedKey) continue;
    dropped.push(key);
    count -= 1;
    weight -= weights.get(key) ?? 0;
  }
  return dropped;
}

/** Sum of the weights a cache currently holds. */
export function totalWeight(weights: Map<string, number>): number {
  let total = 0;
  for (const weight of weights.values()) total += weight;
  return total;
}
