import assert from 'node:assert/strict';
import test from 'node:test';
import {
  INITIAL_SESSION_OPEN,
  OPEN_AUTO_RETRY_DELAY_MS,
  OPEN_AUTO_RETRY_MAX,
  planOpenRetry,
  reduceSessionOpen,
  type SessionOpenState,
} from '../../web/src/state/sessionOpen.ts';

function waitingOpen(): SessionOpenState {
  const selected = reduceSessionOpen(INITIAL_SESSION_OPEN, {
    type: 'select',
    sessionId: 's1',
    mode: 'tail',
    remembered: false,
  });
  return reduceSessionOpen(selected, { type: 'cache-miss', sessionId: 's1' });
}

test('a transient open failure stays in waiting and schedules one bounded retry', () => {
  const waiting = waitingOpen();
  assert.equal(waiting.phase, 'waiting');
  const first = planOpenRetry({ transient: true, phase: waiting.phase, attempts: 0 });
  assert.equal(first.retry, true);
  assert.equal(first.attempt, 1);
  assert.equal(first.delayMs, OPEN_AUTO_RETRY_DELAY_MS);

  // The retry attempt keeps the same waiting state, so the view never flashes
  // a terminal error or the welcome screen between attempts.
  const retried = reduceSessionOpen(waiting, { type: 'request-start', sessionId: 's1' });
  assert.equal(retried.phase, 'waiting');

  // One automatic retry is bounded; a persistent stall becomes the explicit
  // retryable failure instead of loading forever.
  const exhausted = planOpenRetry({ transient: true, phase: retried.phase, attempts: OPEN_AUTO_RETRY_MAX });
  assert.equal(exhausted.retry, false);
  const failed = reduceSessionOpen(retried, { type: 'failed', sessionId: 's1', error: 'timeout' });
  assert.equal(failed.phase, 'failed');
  assert.equal(failed.retryable, true);

  // Once content is on screen, a failed background refresh must not schedule
  // an automatic reload or clear the painted window.
  const painted = reduceSessionOpen(waiting, { type: 'content', sessionId: 's1', source: 'http', unconfirmed: false });
  assert.equal(planOpenRetry({ transient: true, phase: painted.phase, attempts: 0 }).retry, false);
});

test('non-transient and terminal open states never schedule automatic retries', () => {
  assert.equal(planOpenRetry({ transient: false, phase: 'waiting', attempts: 0 }).retry, false);
  for (const phase of ['paintable', 'empty-session', 'missing', 'offline'] as const) {
    assert.equal(planOpenRetry({ transient: true, phase, attempts: 0 }).retry, false, `${phase} is terminal`);
  }
});
