/**
 * Explicit open state for one conversation. Every asynchronous result is
 * checked against the session it names and the phase that asked for it; a
 * late cache read or HTTP answer from an earlier selection is ignored.
 *
 * The state is pure so the combinations that used to flash loading or welcome
 * between cache reads and confirmations can be tested without React.
 */
export type SessionOpenMode = 'tail' | 'legacy';

export type SessionOpenPhase =
  | 'new-chat'
  | 'missing'
  | 'reading-cache'
  | 'waiting'
  | 'paintable'
  | 'empty-session'
  | 'failed'
  | 'offline';

/** What the reader can already see for the open session. */
export type SessionOpenContent = 'none' | 'transcript' | 'live';

/** A background refresh failed while confirmed transcript content stays on screen. */
export interface SessionOpenDegraded {
  kind: 'failed' | 'offline';
  code?: string;
  retryable: boolean;
}

export interface SessionOpenState {
  sessionId: string | null;
  mode: SessionOpenMode;
  phase: SessionOpenPhase;
  /**
   * Visible content that must stay on screen when the open request fails.
   * `transcript` is a loaded/remembered/cached transcript window; `live` is a
   * live run's rows for this session when no transcript window exists.
   */
  content: SessionOpenContent;
  /** Failed/offline refresh behind painted transcript; never changes phase. */
  degraded?: SessionOpenDegraded;
  error?: string;
  retryable: boolean;
  cacheSeq: number;
  /** Content shown before current-connection confirmation (never marks read). */
  unconfirmed?: boolean;
  /** A confirmed 404 must not let still-running live rows repaint content. */
  suppressLive?: boolean;
}

export type SessionOpenEvent =
  | {
      type: 'select';
      sessionId: string | null;
      mode: SessionOpenMode;
      remembered: boolean;
      legacyCached?: boolean;
    }
  | { type: 'connection'; sessionId: string; mode: SessionOpenMode; online: boolean }
  | { type: 'cache-hit'; sessionId: string }
  | { type: 'cache-miss'; sessionId: string }
  | { type: 'request-start'; sessionId: string }
  | {
      type: 'content';
      sessionId: string;
      source: 'memory' | 'cache' | 'ack' | 'frame' | 'http' | 'delta';
      unconfirmed?: boolean;
      emptySession?: boolean;
    }
  | { type: 'live-content'; sessionId: string }
  | { type: 'live-content-cleared'; sessionId: string }
  | {
      type: 'degraded';
      sessionId: string;
      kind: 'failed' | 'offline';
      code?: string;
      retryable?: boolean;
    }
  | { type: 'missing'; sessionId: string; clearContent?: boolean }
  | { type: 'failed'; sessionId: string; error: string; retryable?: boolean }
  | { type: 'offline'; sessionId: string }
  | { type: 'online'; sessionId: string }
  | { type: 'retry'; sessionId: string }
  | { type: 'clear-error'; sessionId: string };

export const INITIAL_SESSION_OPEN: SessionOpenState = {
  sessionId: null,
  mode: 'legacy',
  phase: 'new-chat',
  content: 'none',
  retryable: false,
  cacheSeq: 0,
};

function withPhase(
  state: SessionOpenState,
  phase: SessionOpenPhase,
  patch: Partial<Pick<SessionOpenState, 'error' | 'retryable' | 'unconfirmed' | 'content' | 'suppressLive'>> = {},
): SessionOpenState {
  const suppressLive = patch.suppressLive !== undefined ? patch.suppressLive : state.suppressLive;
  return {
    ...state,
    phase,
    degraded: undefined,
    ...(patch.error !== undefined ? { error: patch.error } : { error: undefined }),
    retryable: patch.retryable ?? false,
    ...(patch.unconfirmed !== undefined ? { unconfirmed: patch.unconfirmed } : { unconfirmed: undefined }),
    ...(patch.content !== undefined ? { content: patch.content } : {}),
    ...(suppressLive ? { suppressLive: true } : { suppressLive: undefined }),
  };
}

function isSettled(phase: SessionOpenPhase): boolean {
  return phase === 'paintable' || phase === 'empty-session';
}

export function reduceSessionOpen(state: SessionOpenState, event: SessionOpenEvent): SessionOpenState {
  if (event.type === 'select') {
    const cacheSeq = state.cacheSeq + 1;
    if (event.sessionId === null) {
      return {
        sessionId: null,
        mode: event.mode,
        phase: 'new-chat',
        content: 'none',
        retryable: false,
        cacheSeq,
      };
    }
    if (event.remembered || event.legacyCached) {
      return {
        sessionId: event.sessionId,
        mode: event.mode,
        phase: 'paintable',
        content: 'transcript',
        retryable: false,
        cacheSeq,
        unconfirmed: true,
      };
    }
    // Both transports read their cache before deciding to wait: a hit paints
    // at once, while a miss moves to waiting only when the read settles or a
    // confirmation/HTTP result arrives first.
    return {
      sessionId: event.sessionId,
      mode: event.mode,
      phase: 'reading-cache',
      content: 'none',
      retryable: false,
      cacheSeq,
    };
  }
  if (event.sessionId !== state.sessionId) return state;

  switch (event.type) {
    case 'connection': {
      const wasOffline = state.phase === 'offline' || state.degraded?.kind === 'offline';
      if (state.mode === event.mode && !(event.online && wasOffline)) return state;
      if (isSettled(state.phase) || state.phase === 'missing') {
        if (event.online && state.degraded?.kind === 'offline') {
          return { ...state, mode: event.mode, degraded: undefined };
        }
        return state.mode === event.mode ? state : { ...state, mode: event.mode };
      }
      if (event.online && state.phase === 'offline') {
        return { ...withPhase(state, 'waiting'), mode: event.mode };
      }
      return state.mode === event.mode ? state : { ...state, mode: event.mode };
    }
    case 'cache-hit': {
      if (state.phase !== 'reading-cache' && state.phase !== 'waiting') return state;
      return withPhase(state, 'paintable', {
        unconfirmed: true,
        content: state.content === 'none' ? 'transcript' : state.content,
      });
    }
    case 'cache-miss': {
      if (state.phase !== 'reading-cache') return state;
      return withPhase(state, 'waiting');
    }
    case 'request-start': {
      if (isSettled(state.phase) || state.phase === 'missing') return state;
      return withPhase(state, 'waiting');
    }
    case 'content': {
      const unconfirmed = event.unconfirmed ?? (event.source === 'cache' || event.source === 'memory');
      if (event.emptySession) {
        return withPhase(state, 'empty-session', {
          unconfirmed,
          content: state.content === 'live' ? 'live' : 'none',
          suppressLive: false,
        });
      }
      return withPhase(state, 'paintable', { unconfirmed, content: 'transcript', suppressLive: false });
    }
    case 'live-content': {
      if (state.suppressLive || state.content !== 'none') return state;
      return { ...state, content: 'live' };
    }
    case 'live-content-cleared': {
      if (state.content !== 'live') return state;
      return { ...state, content: 'none' };
    }
    case 'degraded': {
      // Settled visible content stays readable while a background refresh
      // fails; live rows in an empty session are covered the same way.
      if (!isSettled(state.phase) || state.content === 'none') return state;
      const degraded: SessionOpenDegraded = {
        kind: event.kind,
        ...(event.code !== undefined ? { code: event.code } : {}),
        retryable: event.retryable ?? true,
      };
      if (
        state.degraded?.kind === degraded.kind &&
        state.degraded.code === degraded.code &&
        state.degraded.retryable === degraded.retryable
      ) {
        return state;
      }
      return { ...state, degraded };
    }
    case 'missing': {
      if (event.clearContent) {
        return withPhase(state, 'missing', { content: 'none', suppressLive: true });
      }
      // Live rows in a settled empty session stay visible until the run ends.
      if (isSettled(state.phase) && state.content !== 'live') return state;
      return withPhase(state, 'missing');
    }
    case 'failed': {
      if ((isSettled(state.phase) && state.content !== 'live') || state.phase === 'missing') return state;
      return {
        ...withPhase(state, 'failed', { retryable: event.retryable ?? true }),
        error: event.error,
      };
    }
    case 'offline': {
      if ((isSettled(state.phase) && state.content !== 'live') || state.phase === 'missing') return state;
      return withPhase(state, 'offline');
    }
    case 'online': {
      if (state.phase === 'offline') return withPhase(state, 'waiting');
      if (state.degraded?.kind === 'offline') return { ...state, degraded: undefined };
      return state;
    }
    case 'retry': {
      if (state.degraded) return { ...state, degraded: undefined };
      if (state.phase !== 'failed' && state.phase !== 'offline' && state.phase !== 'missing') return state;
      if (state.phase === 'failed' && !state.retryable) return state;
      return withPhase(state, 'waiting');
    }
    case 'clear-error': {
      if (state.phase !== 'missing') return state;
      return withPhase(state, 'reading-cache');
    }
  }
  return state;
}

/** One bounded automatic retry while a cold open is still waiting. */
export const OPEN_AUTO_RETRY_MAX = 1;
export const OPEN_AUTO_RETRY_DELAY_MS = 2_000;

export interface OpenRetryPlan {
  retry: boolean;
  /** The automatic attempt number this plan would run (1-based). */
  attempt: number;
  delayMs: number;
}

/**
 * Decide whether a failed open request should be retried without user action.
 * Only transient failures while no content has painted qualify; a painted or
 * terminal state is never replaced, and the budget keeps a persistent stall
 * from loading forever.
 */
export function planOpenRetry(input: { transient: boolean; phase: SessionOpenPhase; attempts: number }): OpenRetryPlan {
  const eligiblePhase = input.phase === 'waiting' || input.phase === 'reading-cache';
  const retry = input.transient && eligiblePhase && input.attempts >= 0 && input.attempts < OPEN_AUTO_RETRY_MAX;
  return retry
    ? { retry: true, attempt: input.attempts + 1, delayMs: OPEN_AUTO_RETRY_DELAY_MS }
    : { retry: false, attempt: input.attempts, delayMs: 0 };
}

/** Whether the open view has server-credited content that may auto-read. */
export function canAutoReadOpen(state: SessionOpenState): boolean {
  return isSettled(state.phase) && state.unconfirmed !== true && state.content !== 'live';
}

/** Whether an open view should render the transcript rows. */
export function isPaintableOpen(state: SessionOpenState): boolean {
  return state.phase === 'paintable' || state.phase === 'empty-session';
}

/** Whether the reader already sees content that a failure must not cover. */
export function hasVisibleOpenContent(state: SessionOpenState): boolean {
  return state.content !== 'none';
}
