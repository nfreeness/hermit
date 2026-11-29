/**
 * Search primitives shared by the server index and the web client.
 *
 * They live in the protocol package because both sides must agree on what a
 * "term" is and how overlapping highlight ranges merge; duplicating them made
 * the local title matches and the server snippets drift apart.
 */

export interface SearchRange {
  start: number;
  end: number;
}

/** A pathological query must not turn into one scan per character. */
export const MAX_SEARCH_TERMS = 8;

/** Largest page the API will return in one response. */
export const MAX_SEARCH_PAGE_SIZE = 200;

/** Sort and coalesce overlapping ranges so the renderer never nests a mark. */
export function mergeRanges(ranges: readonly SearchRange[]): SearchRange[] {
  const sorted = [...ranges]
    .filter((range) => range.end > range.start)
    .sort((a, b) => a.start - b.start || b.end - a.end);
  if (sorted.length <= 1) return sorted;
  const out: SearchRange[] = [];
  for (const range of sorted) {
    const last = out[out.length - 1];
    if (last && range.start <= last.end) {
      if (range.end > last.end) last.end = range.end;
      continue;
    }
    out.push({ ...range });
  }
  return out;
}

/** Every occurrence of every term, merged into non-overlapping ranges. */
export function rangesForTerms(text: string, terms: readonly string[]): SearchRange[] {
  if (!text || terms.length === 0) return [];
  const lower = text.toLowerCase();
  const ranges: SearchRange[] = [];
  for (const term of terms) {
    if (!term) continue;
    let from = 0;
    while (from <= lower.length - term.length) {
      const at = lower.indexOf(term, from);
      if (at < 0) break;
      ranges.push({ start: at, end: at + term.length });
      from = at + Math.max(1, term.length);
    }
  }
  return mergeRanges(ranges);
}

/**
 * Whitespace-separated, case-insensitive terms. Deduplicated and capped: the
 * search is an AND, so the first few terms already narrow the corpus, and an
 * uncapped list would let a 200-character query run hundreds of full scans.
 */
export function tokenizeQuery(rawQuery: string): string[] {
  return [...new Set(rawQuery.trim().toLowerCase().split(/\s+/).filter(Boolean))].slice(0, MAX_SEARCH_TERMS);
}

/** Where one query term landed in the target text. */
interface TermHit {
  start: number;
  /** A solid substring beats letters scattered across the target. */
  contiguous: boolean;
}

/**
 * Find one term from `from`, preferring a solid match over a scattered one.
 *
 * Titles are prose, so a term may still land as scattered characters
 * (`子代理` → `子 代理`), just below any solid hit.
 */
function findTerm(term: string, text: string, from: number): TermHit | null {
  const at = text.indexOf(term, from);
  if (at >= 0) return { start: at, contiguous: true };
  let cursor = from;
  let start = -1;
  for (const char of term) {
    const found = text.indexOf(char, cursor);
    if (found < 0) return null;
    if (start < 0) start = found;
    cursor = found + 1;
  }
  return { start, contiguous: false };
}

/**
 * How well a whitespace-separated query matches one string.
 *
 * Terms are an AND and may land in any order; each scores by solidity, whether
 * it starts a word, and whether it ends the target. Returns null when any term
 * is missing.
 * @param rawQuery - what the user typed, spaces allowed.
 * @param text - candidate title or label.
 */
export function matchTextQuery(rawQuery: string, text: string): number | null {
  const terms = tokenizeQuery(rawQuery);
  if (terms.length === 0) return 0;
  const target = text.toLowerCase();
  let score = 0;
  for (const term of terms) {
    const hit = findTerm(term, target, 0);
    if (!hit) return null;
    score += hit.contiguous ? 3 : 1;
    const previous = hit.start > 0 ? target.charAt(hit.start - 1) : '';
    if (!previous || /[^\p{L}\p{N}]/u.test(previous)) score += 1;
    if (hit.start + term.length === target.length) score += 1;
  }
  return score;
}

/**
 * The directory a query browses into, when it names one instead of searching.
 *
 * A trailing `/` marks a folder listing (`web/src/`); a path containing
 * spaces only reads as one when quoted (`"my dir/"`), because unquoted spaces
 * are separate search terms. Both sides use this so the client and the server
 * agree on when `@` is browsing rather than matching.
 * @param rawQuery - what the user typed after `@`.
 * @returns the project-relative directory, or null for an ordinary search.
 */
export function parsePathListing(rawQuery: string): string | null {
  const trimmed = rawQuery.trim().replace(/^@/u, '');
  const quoted = /^"(.*)"$/u.test(trimmed);
  const target = quoted ? trimmed.slice(1, -1) : trimmed;
  if (!target.endsWith('/') || (!quoted && /\s/u.test(target))) return null;
  return target.replace(/\/+$/u, '').replace(/^\.\//u, '');
}

/**
 * The same match over a project-relative path, matched per path segment.
 *
 * A term with slashes (`web/src/in`) walks segments in order, each part a
 * prefix of one segment, so a half-typed folder still points into it. A term
 * without slashes matches any segment from the front; spaced terms
 * (`web src ind`) are an AND and may arrive in any order. Matching is a prefix
 * on purpose: a substring or a scatter of letters would drag in every path
 * that happens to contain them (`ind` → `find-bar`), and a completion list is
 * only useful when every row is a real candidate.
 * @param rawQuery - what the user typed after `@`.
 * @param path - candidate path, already relative to the project root.
 */
export function matchPathQuery(rawQuery: string, path: string): number | null {
  const terms = tokenizeQuery(rawQuery);
  if (terms.length === 0) return 0;
  const segments = path.toLowerCase().split('/').filter(Boolean);
  if (segments.length === 0) return null;
  let score = 0;
  for (const term of terms) {
    const parts = term.split('/').filter(Boolean);
    let from = 0;
    for (const part of parts) {
      let hitAt = -1;
      for (let index = from; index < segments.length; index++) {
        if ((segments[index] ?? '').startsWith(part)) {
          hitAt = index;
          break;
        }
      }
      if (hitAt < 0) return null;
      score += 4;
      // A whole name typed out is a stronger signal than a leading fragment.
      if (segments[hitAt] === part) score += 1;
      // Landing on the file name itself outranks landing on a parent folder.
      if (hitAt === segments.length - 1) score += 2;
      from = hitAt + 1;
    }
  }
  return score;
}
