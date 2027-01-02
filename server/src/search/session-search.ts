import { MAX_SEARCH_PAGE_SIZE, mergeRanges, rangesForTerms, tokenizeQuery } from '@hermit/protocol/search';
import type {
  SearchRange,
  SessionSearchGroup,
  SessionSearchHit,
  SessionSearchIndexStatus,
  SessionSearchResponse,
} from '@hermit/protocol';

// Re-exported for the unit tests, which exercise the shared helpers here.
export { mergeRanges, rangesForTerms, tokenizeQuery };

/**
 * Pure matching and ranking for the conversation search index. Nothing here
 * touches the filesystem or the app state, so the rules are easy to test and
 * the index module stays responsible for parsing and persistence.
 */

export type SearchRole = 'user' | 'assistant' | 'recap' | 'agent';

export function isSearchRole(value: unknown): value is SearchRole {
  return value === 'user' || value === 'assistant' || value === 'recap' || value === 'agent';
}

export interface SearchUnit {
  /** Stable within a session: item id plus a block ordinal for assistant text. */
  id: string;
  /** The transcript row the UI can scroll to. */
  itemId: string;
  /** The opening prompt of the turn, when the transcript knows it. */
  turnId?: string;
  role: SearchRole;
  timestamp: string | null;
  text: string;
}

export interface SearchDoc {
  sessionId: string;
  projectId: string;
  projectPath: string;
  title: string;
  createdAt: string | null;
  updatedAt: string;
  units: SearchUnit[];
  searchTruncated?: boolean;
}

interface SearchOptions {
  limit?: number;
  /** Groups to skip; the palette appends pages behind "显示更多". */
  offset?: number;
  index?: SessionSearchIndexStatus;
}

const DEFAULT_LIMIT = 20;
/** One conversation keeps its three best snippets; the palette shows the first. */
const HITS_PER_SESSION = 3;
/** Snippet budget in characters, before the two ellipses. */
const SNIPPET_LENGTH = 170;
const SNIPPET_LEAD = 60;
/** A single pathological row must not dominate the snippet scan. */
const MAX_UNIT_TEXT = 50_000;

const EMPTY_INDEX: SessionSearchIndexStatus = {
  ready: true,
  building: false,
  indexed: 0,
  total: 0,
};

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

export function truncateUnit(text: string): string {
  let value = text;
  if (text.length > MAX_UNIT_TEXT) {
    let end = MAX_UNIT_TEXT;
    if (isLowSurrogate(text.charCodeAt(end))) end -= 1;
    value = text.slice(0, end);
  }
  // Copy out of any dependent slice: a search unit is kept for the life of
  // the index and must not pin the full message it came from.
  return value.length === 0 ? value : Buffer.from(value, 'utf8').toString('utf8');
}

/**
 * Markdown source is what the transcript stores, but a search result should
 * read like the rendered message. This is deliberately conservative: it drops
 * the markers that would otherwise show up in every snippet and leaves the
 * words (including code) intact.
 */
export function plainText(markdown: string): string {
  let text = markdown;
  text = text.replace(/```[^\n]*\n?/g, ' ');
  text = text.replace(/`+/g, '');
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  text = text.replace(/^[ \t]*(?:#{1,6}|>|[-*+]\s|\d+[.)]\s)[ \t]*/gm, '');
  // Table rules and cell pipes are layout, not words; a snippet should read
  // like the rendered table rather than its source.
  text = text.replace(/^[ \t]*\|?(?:[ \t]*:?-{3,}:?[ \t]*\|)+[ \t]*:?-{3,}:?[ \t]*\|?[ \t]*$/gm, ' ');
  text = text.replace(/^[ \t]*\|(.*)\|[ \t]*$/gm, (_, row: string) => ` ${row.replace(/\|/g, ' ')} `);
  text = text.replace(/^[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*$/gm, ' ');
  text = text.replace(/\*\*|__|~~/g, '');
  text = text.replace(/<[^>]+>/g, ' ');
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * A window around the first hit. The prefix/suffix ellipses are part of the
 * returned string, so the client can render it as-is and the offsets still
 * line up.
 */
export function buildSnippet(text: string, ranges: readonly SearchRange[]): { snippet: string; ranges: SearchRange[] } {
  if (ranges.length === 0) return { snippet: '', ranges: [] };
  const first = ranges[0]!;
  let start = Math.max(0, first.start - SNIPPET_LEAD);
  let end = Math.min(text.length, start + SNIPPET_LENGTH);
  if (end - start < SNIPPET_LENGTH) start = Math.max(0, end - SNIPPET_LENGTH);
  if (start > 0 && isLowSurrogate(text.charCodeAt(start))) start -= 1;
  if (end < text.length && isLowSurrogate(text.charCodeAt(end))) end += 1;

  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  const snippet = `${prefix}${text.slice(start, end)}${suffix}`;
  const shift = prefix.length;
  const kept: SearchRange[] = [];
  for (const range of ranges) {
    if (range.end <= start || range.start >= end) continue;
    kept.push({
      start: Math.max(range.start, start) - start + shift,
      end: Math.min(range.end, end) - start + shift,
    });
  }
  return { snippet, ranges: mergeRanges(kept) };
}

interface UnitMatch {
  unit: SearchUnit;
  score: number;
  occurrences: number;
  ranges: SearchRange[];
  distinct: number;
}

function titleScore(titleLower: string, queryLower: string, terms: readonly string[]): number {
  if (!titleLower) return 0;
  if (titleLower === queryLower) return 4;
  if (titleLower.startsWith(queryLower)) return 3;
  if (titleLower.includes(queryLower)) return 2;
  return terms.every((term) => titleLower.includes(term)) ? 1 : 0;
}

function roleWeight(role: SearchRole): number {
  if (role === 'user') return 1.5;
  if (role === 'recap') return 0.65;
  return 1;
}

/**
 * Rank conversations against `query`. Every whitespace-separated term must
 * appear somewhere in the title or the content (AND), but the terms do not
 * have to be adjacent. Matching is a case-insensitive substring, which is
 * what makes one- and two-character Chinese queries work without a tokenizer.
 */
export function searchDocs(
  docs: Iterable<SearchDoc>,
  rawQuery: string,
  options: SearchOptions = {},
): SessionSearchResponse {
  const started = Date.now();
  const query = rawQuery.trim();
  const queryLower = query.toLowerCase();
  const terms = tokenizeQuery(query);
  const limit = Math.max(1, Math.min(options.limit ?? DEFAULT_LIMIT, MAX_SEARCH_PAGE_SIZE));
  const offset = Math.max(0, Math.trunc(options.offset ?? 0));
  const index = options.index ?? EMPTY_INDEX;

  if (terms.length === 0) {
    return {
      query,
      terms,
      groups: [],
      totalGroups: 0,
      truncated: false,
      tookMs: Date.now() - started,
      index,
    };
  }

  interface Scored {
    group: SessionSearchGroup;
    titleScore: number;
    contentScore: number;
    updatedAt: string;
  }
  const scored: Scored[] = [];

  for (const doc of docs) {
    const titleLower = doc.title.toLowerCase();
    const found = new Set<string>();
    for (const term of terms) {
      if (titleLower.includes(term)) found.add(term);
    }

    const unitMatches: UnitMatch[] = [];
    let totalHits = 0;
    let contentScore = 0;

    for (const unit of doc.units) {
      const lower = unit.text.toLowerCase();
      const ranges: SearchRange[] = [];
      const matched = new Set<string>();
      let occurrences = 0;

      for (const term of terms) {
        let from = 0;
        let count = 0;
        while (from <= lower.length - term.length) {
          const at = lower.indexOf(term, from);
          if (at < 0) break;
          count += 1;
          // A snippet only needs a few anchors; counting stays exact below.
          if (ranges.length < 40) ranges.push({ start: at, end: at + term.length });
          from = at + Math.max(1, term.length);
        }
        if (count > 0) {
          matched.add(term);
          found.add(term);
          occurrences += count;
        }
      }

      if (occurrences === 0) continue;
      const merged = mergeRanges(ranges);
      const score = occurrences * roleWeight(unit.role) + matched.size * 2;
      totalHits += occurrences;
      contentScore += score;
      unitMatches.push({
        unit,
        score,
        occurrences,
        ranges: merged,
        distinct: matched.size,
      });
    }

    // AND: every term must be somewhere in the title or the content.
    if (found.size < terms.length) continue;

    const tScore = titleScore(titleLower, queryLower, terms);
    const titleRanges = rangesForTerms(doc.title, terms);
    unitMatches.sort(
      (a, b) =>
        b.distinct - a.distinct || b.score - a.score || (a.unit.timestamp ?? '').localeCompare(b.unit.timestamp ?? ''),
    );

    const hits: SessionSearchHit[] = [];
    for (const match of unitMatches.slice(0, HITS_PER_SESSION)) {
      const snippet = buildSnippet(match.unit.text, match.ranges);
      if (!snippet.snippet) continue;
      hits.push({
        sessionId: doc.sessionId,
        itemId: match.unit.itemId,
        ...(match.unit.turnId ? { turnId: match.unit.turnId } : {}),
        role: match.unit.role,
        timestamp: match.unit.timestamp,
        snippet: snippet.snippet,
        ranges: snippet.ranges,
      });
    }

    // A title hit with no content hit is still a valid result.
    if (tScore === 0 && hits.length === 0) continue;

    scored.push({
      group: {
        session: {
          id: doc.sessionId,
          projectId: doc.projectId,
          projectPath: doc.projectPath,
          title: doc.title,
          createdAt: doc.createdAt,
          updatedAt: doc.updatedAt,
          ...(doc.searchTruncated ? { searchTruncated: true } : {}),
        },
        titleRanges,
        hits,
        totalHits,
      },
      titleScore: tScore,
      contentScore,
      updatedAt: doc.updatedAt,
    });
  }

  scored.sort(
    (a, b) => b.titleScore - a.titleScore || b.contentScore - a.contentScore || b.updatedAt.localeCompare(a.updatedAt),
  );

  const page = scored.slice(offset, offset + limit);
  return {
    query,
    terms,
    groups: page.map((item) => item.group),
    totalGroups: scored.length,
    truncated: offset + page.length < scored.length,
    tookMs: Date.now() - started,
    index,
  };
}
