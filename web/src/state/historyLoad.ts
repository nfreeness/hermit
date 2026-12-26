import type { Item, SessionDetail } from '@hermit/protocol';
import { RESTORE_MAX_PAGES, RESTORE_MAX_ROWS, WINDOW_ROWS } from './memoryBudget';
import { mergeOlderPage } from './transcriptPage';

export type HistoryLoadResult = 'found' | 'exhausted' | 'budget' | 'failed' | 'cancelled';
export type HistoryCancelReason = 'reader' | 'session' | 'reset' | 'superseded';

export interface HistoryLoadOutcome {
  result: HistoryLoadResult;
  /** Page requests attempted (including a page fetched but rejected by budget). */
  pages: number;
  /** Rows actually prepended by this attempt. */
  rows: number;
  budgetPages: number;
  budgetRows: number;
}

/**
 * Map a cancelled flight to the result the caller acts on. Only a `reset`
 * (a replacement proven to invalidate history: reset, truncation, branch
 * switch) turns an unfinished restore into `exhausted`; reader/session cancels
 * and supersession keep their cancelled meaning.
 */
export function applyHistoryCancelReason(
  outcome: HistoryLoadOutcome,
  reason: HistoryCancelReason | null,
): HistoryLoadOutcome {
  if (reason === 'reset' && outcome.result !== 'found') return { ...outcome, result: 'exhausted' };
  return outcome;
}

/** Whether an item row belongs to the target turn/item/message identity. */
export function itemMatchesTarget(item: Item, targetId: string): boolean {
  if (item.id === targetId) return true;
  if (item.turnId === targetId) return true;
  if ((item.kind === 'assistant' || item.kind === 'question') && item.messageId === targetId) return true;
  return false;
}

export function windowContainsTarget(detail: SessionDetail | null, targetId: string): boolean {
  return detail?.items.some((item) => itemMatchesTarget(item, targetId)) === true;
}

export interface HistoryPageRequest {
  before: string;
  limit: number;
  signal: AbortSignal;
}

export interface HistoryLoadOptions {
  sessionId: string;
  targetId: string;
  /** Rows in the window when the attempt started. */
  startRows: number;
  /** Page size for this layout (400 desktop / 80 phone). */
  pageLimit: number;
  signal: AbortSignal;
  windowRows?: number;
  maxPages?: number;
  maxRows?: number;
  /** The materialized window as it stands now; null if the session left. */
  currentWindow: () => SessionDetail | null;
  fetchPage: (request: HistoryPageRequest) => Promise<SessionDetail>;
  /** Commit a merged page; called only for pages within the row budget. */
  applyPage: (next: SessionDetail, previous: SessionDetail) => void;
}

function isPageMissingError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { status?: unknown }).status === 404;
}

/**
 * Page backwards from the current window's cursor until the target is loaded,
 * the budget is spent, the server says there is nothing older, or the attempt
 * is cancelled/fails. Pure control flow: the caller owns cancellation mapping,
 * storage writes and scrolling.
 */
export async function loadHistoryToTarget(options: HistoryLoadOptions): Promise<HistoryLoadOutcome> {
  const maxPages = Math.max(0, options.maxPages ?? RESTORE_MAX_PAGES);
  const maxRows = Math.max(0, options.maxRows ?? RESTORE_MAX_ROWS);
  const windowRows = options.windowRows ?? WINDOW_ROWS;
  const budgetRows = Math.min(maxRows, Math.max(0, windowRows - Math.max(0, options.startRows)));
  let pages = 0;
  let rows = 0;
  const outcome = (result: HistoryLoadResult): HistoryLoadOutcome => ({
    result,
    pages,
    rows,
    budgetPages: maxPages,
    budgetRows,
  });

  if (options.signal.aborted) return outcome('cancelled');
  let current = options.currentWindow();
  if (!current || current.summary.id !== options.sessionId) return outcome('cancelled');
  if (windowContainsTarget(current, options.targetId)) return outcome('found');

  while (true) {
    if (options.signal.aborted) return outcome('cancelled');
    if (pages >= maxPages || rows >= budgetRows) return outcome('budget');
    if (!current.hasMoreBefore) return outcome('exhausted');
    const cursor = current.before;
    if (!cursor) return outcome('failed');
    const remaining = budgetRows - rows;
    const limit = Math.max(1, Math.min(options.pageLimit, remaining));
    pages += 1;
    let page: SessionDetail;
    try {
      page = await options.fetchPage({ before: cursor, limit, signal: options.signal });
    } catch (error) {
      if (options.signal.aborted) return outcome('cancelled');
      if (isPageMissingError(error)) return outcome('exhausted');
      return outcome('failed');
    }
    if (options.signal.aborted) return outcome('cancelled');
    const latest = options.currentWindow();
    if (!latest || latest.summary.id !== options.sessionId) return outcome('cancelled');
    if (windowContainsTarget(latest, options.targetId)) return outcome('found');
    if (page.reset === true) return outcome('exhausted');
    if (page.items.length === 0) {
      if (!page.hasMoreBefore && latest.hasMoreBefore) {
        const next: SessionDetail = { ...latest, hasMoreBefore: false, before: latest.before ?? null };
        options.applyPage(next, latest);
        current = next;
        if (windowContainsTarget(current, options.targetId)) return outcome('found');
      }
      return page.hasMoreBefore ? outcome('failed') : outcome('exhausted');
    }
    const merged = mergeOlderPage(latest, page, cursor);
    if (!merged) {
      // A newer tail window replaced the base while this page was in flight,
      // so the page answers a cursor the window no longer carries. Refetch
      // from the current cursor instead of calling the target gone; the page
      // budget still bounds the work.
      if (!latest.hasMoreBefore) return outcome('exhausted');
      if (!latest.before) return outcome('failed');
      current = latest;
      continue;
    }
    if (!merged.prepended) {
      if (!page.hasMoreBefore) {
        options.applyPage(merged.detail, latest);
        current = merged.detail;
        if (windowContainsTarget(current, options.targetId)) return outcome('found');
        return outcome('exhausted');
      }
      return outcome('failed');
    }
    const added = merged.detail.items.length - latest.items.length;
    if (added <= 0) return outcome('failed');
    if (rows + added > budgetRows || latest.items.length + added > windowRows) return outcome('budget');
    options.applyPage(merged.detail, latest);
    rows += added;
    current = merged.detail;
    if (windowContainsTarget(current, options.targetId)) return outcome('found');
  }
}
