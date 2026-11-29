/** Composer `@` detection and session-candidate ranking (no editor or React). */

import type { SessionSummary } from '@hermit/protocol';
import { matchPathQuery, matchTextQuery } from '@hermit/protocol/search';

const EMAIL_LOCAL = /[\w.%+-]/u;

/**
 * The `@query` token that ends at the caret.
 *
 * The whole draft is not considered: only text before the caret matters, and
 * an `@` inside an email-like word (`me@example.com`) is not a trigger. Spaces
 * belong to the query (`@web src ind`), so the panel is closed by picking a
 * candidate or Escape rather than by the first space; a leading space (`@ x`)
 * is prose, not a query.
 * @param before - text before the caret in its current text node.
 * @returns where the `@` starts, or null when no mention is active.
 */
export function activeMentionQuery(before: string): { start: number; query: string } | null {
  const at = before.lastIndexOf('@');
  if (at < 0) return null;
  const query = before.slice(at + 1);
  if (/^[\s@]/u.test(query)) return null;
  const previous = at > 0 ? before.charAt(at - 1) : '';
  if (previous && EMAIL_LOCAL.test(previous)) return null;
  return { start: at, query };
}

interface SessionMentionOptions {
  /** The conversation being written; it cannot reference itself. */
  currentSessionId: string | null;
  /** Conversations in this project sort first. */
  currentProjectPath: string | null;
  limit?: number;
}

/**
 * Sessions offered under `@`, ranked by project affinity, then match quality,
 * then recency. The cap matches the recent list in the command palette, so
 * both surfaces show the same eight conversations.
 * @param sessions - the client's session list.
 * @param query - text after `@`.
 * @param options - current conversation and result cap.
 * @returns matching sessions in display order.
 */
export function matchSessionsForMention(
  sessions: SessionSummary[],
  query: string,
  options: SessionMentionOptions,
): SessionSummary[] {
  const scored: { session: SessionSummary; score: number }[] = [];
  for (const session of sessions) {
    if (session.id === options.currentSessionId || session.archivedAt) continue;
    // A title hit outranks a project-path or id hit; all accept spaced queries.
    const titleScore = matchTextQuery(query, session.title);
    if (titleScore !== null) {
      scored.push({ session, score: titleScore + 4 });
      continue;
    }
    const fallback = matchPathQuery(query, session.projectPath) ?? matchTextQuery(query, session.id);
    if (fallback !== null) scored.push({ session, score: fallback });
  }
  scored.sort((left, right) => {
    const leftLocal = left.session.projectPath === options.currentProjectPath ? 0 : 1;
    const rightLocal = right.session.projectPath === options.currentProjectPath ? 0 : 1;
    if (leftLocal !== rightLocal) return leftLocal - rightLocal;
    if (left.score !== right.score) return right.score - left.score;
    return (Date.parse(right.session.updatedAt) || 0) - (Date.parse(left.session.updatedAt) || 0);
  });
  return scored.slice(0, options.limit ?? 8).map((entry) => entry.session);
}

/** A session's project directory name, for the candidate row's location text. */
export function projectLabel(projectPath: string): string {
  const parts = projectPath.split(/[\\/]/u).filter(Boolean);
  return parts[parts.length - 1] ?? projectPath;
}
