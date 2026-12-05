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

/**
 * Rows the open transcript keeps loaded. A reader at the tail is not looking at
 * the oldest rows, so they can be dropped and paged again on the way up; a
 * window left running for days would otherwise keep every turn it ever showed.
 */
export const WINDOW_ROWS = 2_000;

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
