import type { SessionSummary } from '@hermit/protocol';
import type { MutationRequestContext } from './optimisticSessionMutations';

/**
 * Timestamp an automatic "mark read" acknowledges. Normally the authoritative
 * server row at send time is known; after a cold start painted from the list
 * cache (before the first list response or a 304) `serverRows` is still empty,
 * so fall back to the unread mark the row had when the intent was enqueued.
 * The server matches it with `clearUnreadIfMatches`, protecting a newer turn
 * that lands while the clear is in flight.
 */
export function unreadClearTimestamp(
  context: MutationRequestContext,
  summary: Pick<SessionSummary, 'unreadAt'> | null,
): string | undefined {
  return context.getAuthoritative()?.unreadAt ?? summary?.unreadAt;
}
