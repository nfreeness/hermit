import { parseSessionReferences } from '@hermit/protocol/session-reference';
import type { SessionReferenceContextOptions, SessionReferenceContextResult } from './session-reference.js';

/** Best-effort deadline for preparing referenced-session context. */
export const DEFAULT_REFERENCE_CONTEXT_TIMEOUT_MS = 3000;

export type ReferenceContextPreparation = (
  text: string,
  sessionId: string | null,
  options?: SessionReferenceContextOptions,
) => Promise<SessionReferenceContextResult | null>;

export interface ReferenceContextRequest {
  text: string;
  sessionId: string | null;
  prepare?: ReferenceContextPreparation;
  /** Cancelled when this message's turn generation ends or the run stops. */
  stopSignal: AbortSignal;
  /** True once the run is in a terminal stopped state. */
  isStopped: () => boolean;
  /** Override for tests; production uses the default deadline. */
  timeoutMs?: number;
}

export type ReferenceContextOutcome =
  | { kind: 'none' }
  | { kind: 'cancelled' }
  | { kind: 'failed'; reason: 'timeout' | 'error'; durationMs: number }
  | {
      kind: 'attached';
      text: string;
      summary: SessionReferenceContextResult['summary'];
      durationMs: number;
    };

/** Synchronous gate: only canonical mentions with a configured reader need async work. */
export function needsReferenceContext(text: string, prepare: ReferenceContextPreparation | undefined): boolean {
  return prepare !== undefined && parseSessionReferences(text).length > 0;
}

function elapsedSince(startedAt: number): number {
  return Math.max(0, Date.now() - startedAt);
}

/**
 * Prepare a bounded snapshot for one prompt when it names other conversations.
 *
 * The canonical mention check is synchronous, so messages without references
 * never touch the reader. With references, the read runs under a per-message
 * deadline and can be discarded immediately on stop without waiting for a
 * pending read; a timeout still lets the caller send the user's original text.
 */
export async function resolveReferenceContext(request: ReferenceContextRequest): Promise<ReferenceContextOutcome> {
  const { text, sessionId, prepare, stopSignal, isStopped } = request;
  if (!prepare || parseSessionReferences(text).length === 0) return { kind: 'none' };
  if (isStopped() || stopSignal.aborted) return { kind: 'cancelled' };

  const startedAt = Date.now();
  const timeoutMs = request.timeoutMs ?? DEFAULT_REFERENCE_CONTEXT_TIMEOUT_MS;
  const controller = new AbortController();
  const combinedSignal = AbortSignal.any([stopSignal, controller.signal]);
  let timedOut = false;
  let wake: (() => void) | undefined;
  const interrupted = new Promise<void>((resolve) => {
    wake = resolve;
  });

  const onStop = () => {
    controller.abort(stopSignal.reason);
    wake?.();
  };
  stopSignal.addEventListener('abort', onStop, { once: true });
  const timer = setTimeout(
    () => {
      timedOut = true;
      controller.abort(new Error('reference context timeout'));
      wake?.();
    },
    Math.max(0, timeoutMs),
  );
  timer.unref?.();

  const pending = Promise.resolve()
    .then(() => prepare(text, sessionId, { signal: combinedSignal }))
    .then(
      (result) => ({ outcome: 'result' as const, result }),
      () => ({ outcome: 'rejected' as const }),
    );
  const first = await Promise.race([
    pending.then((settled) => ({ settled })),
    interrupted.then(() => ({ interrupted: true as const })),
  ]);

  clearTimeout(timer);
  stopSignal.removeEventListener('abort', onStop);

  if (isStopped() || stopSignal.aborted) return { kind: 'cancelled' };
  if (timedOut) return { kind: 'failed', reason: 'timeout', durationMs: elapsedSince(startedAt) };
  if ('interrupted' in first) {
    // An interrupted read that was neither timed out nor stopped cannot happen
    // yet; treat it as a failed callback rather than ever attaching a snapshot.
    return { kind: 'failed', reason: 'error', durationMs: elapsedSince(startedAt) };
  }
  const settled = first.settled;
  if (settled.outcome === 'rejected') {
    return { kind: 'failed', reason: 'error', durationMs: elapsedSince(startedAt) };
  }
  if (settled.result === null) return { kind: 'none' };
  return {
    kind: 'attached',
    text: settled.result.text,
    summary: settled.result.summary,
    durationMs: elapsedSince(startedAt),
  };
}
