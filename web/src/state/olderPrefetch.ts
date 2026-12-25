/**
 * One episode-based scheduler for silent older-history prefetch.
 *
 * An episode starts when a paintable, confirmed transcript is on screen and
 * the viewport asks for history; it stops on completeness, a bounded budget or
 * a failure. Programmatic scrolls feed the same evaluator but never reset a
 * stopped episode: only a real reader gesture may reopen a budget stop, and
 * only the manual entry may reopen a failure.
 */
export const OLDER_PREFETCH_MAX_PAGES = 6;
export const OLDER_PREFETCH_MAX_ROWS = 1200;
/** A transcript with at most this much room past the viewport counts as short. */
export const OLDER_SHORT_PAGE_SLACK_PX = 240;
/** Automatic near-edge prefetch needs at least this much room past the viewport. */
export const OLDER_AUTO_FLOOR_PX = 240;
/** A failed older page stays on cooldown for automatic retries. */
export const OLDER_RETRY_COOLDOWN_MS = 2000;

export type OlderPrefetchStopReason = 'complete' | 'budget' | 'failure' | null;

export interface OlderPrefetchState {
  sessionId: string | null;
  orderKey: string | null;
  stopReason: OlderPrefetchStopReason;
  pages: number;
  rowsAdded: number;
  requesting: boolean;
}

export type OlderPrefetchEvent =
  | { type: 'sync'; sessionId: string | null; orderKey: string | null }
  | { type: 'reset'; sessionId: string | null; orderKey: string | null }
  | { type: 'start'; sessionId: string; orderKey: string | null }
  | {
      type: 'result';
      sessionId: string;
      ok: boolean;
      added: number;
      empty: boolean;
      hasMoreBefore: boolean;
    }
  | { type: 'gesture'; sessionId: string }
  | { type: 'manual'; sessionId: string };

export const INITIAL_OLDER_PREFETCH: OlderPrefetchState = {
  sessionId: null,
  orderKey: null,
  stopReason: null,
  pages: 0,
  rowsAdded: 0,
  requesting: false,
};

function fresh(sessionId: string | null, orderKey: string | null): OlderPrefetchState {
  return {
    sessionId,
    orderKey,
    stopReason: null,
    pages: 0,
    rowsAdded: 0,
    requesting: false,
  };
}

export function reduceOlderPrefetch(state: OlderPrefetchState, event: OlderPrefetchEvent): OlderPrefetchState {
  if (event.type === 'sync' || event.type === 'reset') {
    if (state.sessionId !== event.sessionId || event.type === 'reset') {
      return fresh(event.sessionId, event.orderKey);
    }
    if (state.orderKey === event.orderKey) return state;
    return { ...state, orderKey: event.orderKey };
  }
  if (event.sessionId !== state.sessionId) return state;
  switch (event.type) {
    case 'start': {
      if (state.requesting || state.stopReason !== null) return state;
      if (state.pages >= OLDER_PREFETCH_MAX_PAGES || state.rowsAdded >= OLDER_PREFETCH_MAX_ROWS) {
        return { ...state, stopReason: 'budget' };
      }
      return {
        ...state,
        orderKey: event.orderKey ?? state.orderKey,
        pages: state.pages + 1,
        requesting: true,
      };
    }
    case 'result': {
      if (!state.requesting) return state;
      const rowsAdded = state.rowsAdded + Math.max(0, event.added);
      let stopReason: OlderPrefetchStopReason = null;
      if (!event.ok) stopReason = 'failure';
      else if (!event.hasMoreBefore) stopReason = 'complete';
      else if (event.empty && event.added <= 0) stopReason = 'failure';
      else if (state.pages >= OLDER_PREFETCH_MAX_PAGES || rowsAdded >= OLDER_PREFETCH_MAX_ROWS) {
        stopReason = 'budget';
      }
      return { ...state, rowsAdded, requesting: false, stopReason };
    }
    case 'gesture': {
      if (state.stopReason !== 'budget') return state;
      return { ...state, stopReason: null, pages: 0, rowsAdded: 0, requesting: false };
    }
    case 'manual': {
      if (state.stopReason !== 'budget' && state.stopReason !== 'failure') return state;
      return { ...state, stopReason: null, pages: 0, rowsAdded: 0, requesting: false };
    }
  }
}

export interface OlderPrefetchGateInput {
  state: OlderPrefetchState;
  sessionId: string | null;
  contentReady: boolean;
  hasMoreBefore: boolean;
  rows: number;
  stick: boolean;
  short: boolean;
  nearEdge: boolean;
  /** Room past the viewport (`scrollHeight - clientHeight`). */
  floor: number;
  /** A real upward reader gesture: bypasses the automatic floor threshold. */
  gesture: boolean;
}

/** Whether an older-page request may start now. */
export function shouldPrefetchOlder(input: OlderPrefetchGateInput): boolean {
  const { state } = input;
  if (!input.sessionId || state.sessionId !== input.sessionId) return false;
  if (!input.contentReady || !input.hasMoreBefore || input.rows <= 0) return false;
  if (state.requesting || state.stopReason !== null) return false;
  if (state.pages >= OLDER_PREFETCH_MAX_PAGES || state.rowsAdded >= OLDER_PREFETCH_MAX_ROWS) return false;
  if (input.stick) return input.short;
  if (!input.nearEdge) return false;
  return input.gesture || input.floor > OLDER_AUTO_FLOOR_PX;
}

/** Explicit manual retries bypass the cooldown; automatic triggers stay bound. */
export function olderRetryAllowed(retryAt: number, now: number, explicit: boolean): boolean {
  return explicit || now >= retryAt;
}

/** Key stored on the episode so a reader can see which window it belongs to. */
export function olderPrefetchOrderKey(
  sessionId: string | null,
  before: string | null | undefined,
  rows: number,
): string | null {
  if (!sessionId) return null;
  return `${sessionId}:${before ?? ''}:${rows}`;
}
