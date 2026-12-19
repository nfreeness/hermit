/**
 * Steady-state readiness helpers for the soak ledger.
 *
 * The soak run must start sampling after the first render, detail mount and
 * one probe list refresh have all happened and the renderer has stayed quiet
 * for a full window. This module is pure so the protocol is unit-testable
 * without a browser.
 */

/** Fields that are observability noise, not a sign the renderer is active. */
export const STEADY_IGNORED_FIELDS = ['generation', 'published.context', 'timers.added', 'heap'];

/**
 * Initial render is ready once the list has published and a detail publish
 * arrived after the run clicked its first row.
 */
export function hasInitialRender(status, beforeDetail) {
  return (
    Number.isFinite(status?.published?.sessions) &&
    status.published.sessions > 0 &&
    Number.isFinite(status?.published?.detail) &&
    status.published.detail > beforeDetail
  );
}

/**
 * The quiet-window signature: counters that can only move when the renderer
 * does sustained work. `generation` and `published.context` change on every
 * App render (including unrelated state updates) and are deliberately absent.
 */
export function quietSignature(status, sample) {
  return {
    publishedSessions: status?.published?.sessions ?? 0,
    publishedDetail: status?.published?.detail ?? 0,
    lastPublishAt: status?.lastPublishAt ?? null,
    listenersActive: status?.listenersActive ?? sample?.listeners?.active ?? 0,
    timers: {
      timeouts: status?.timers?.timeouts ?? sample?.timers?.timeouts ?? 0,
      intervals: status?.timers?.intervals ?? sample?.timers?.intervals ?? 0,
      animationFrames: status?.timers?.animationFrames ?? sample?.timers?.animationFrames ?? 0,
    },
    domNodes: status?.domNodes ?? sample?.domNodes ?? 0,
  };
}

export function signatureKey(signature) {
  const sig = signature ?? {};
  const timers = sig.timers ?? {};
  return JSON.stringify([
    sig.publishedSessions ?? 0,
    sig.publishedDetail ?? 0,
    sig.lastPublishAt ?? null,
    sig.listenersActive ?? 0,
    timers.timeouts ?? 0,
    timers.intervals ?? 0,
    timers.animationFrames ?? 0,
    sig.domNodes ?? 0,
  ]);
}

/**
 * Advance the quiet window. `prev` is the previous `{key, quietSince}` or
 * null; a changed signature restarts the window at `nowMs`.
 */
export function nextSteadyState(prev, signature, nowMs, { quietMs }) {
  const key = signatureKey(signature);
  if (!prev || prev.key !== key) {
    return { key, quietSince: nowMs, ready: quietMs <= 0 };
  }
  const quietSince = prev.quietSince;
  return { key, quietSince, ready: nowMs - quietSince >= quietMs };
}
