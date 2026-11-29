import assert from 'node:assert/strict';
import test from 'node:test';
import { emptyRuns, runsReducer } from '../../web/src/state/runs.ts';

test('an older client ignores session_attention instead of inventing a run', () => {
  const message = {
    type: 'session_attention' as const,
    sessionId: 'external-session',
    kind: 'done' as const,
    reason: 'external-turn-end' as const,
    key: 'done:turn-1',
  };
  const next = runsReducer(emptyRuns, { type: 'event', message });
  assert.equal(next, emptyRuns);
});

test('session_attention never creates a run even when runs already exist', () => {
  const message = {
    type: 'session_attention' as const,
    sessionId: 'external-session',
    kind: 'needs-reply' as const,
    reason: 'external-waiting' as const,
    key: 'waiting:input needed:1',
    waitKind: 'input' as const,
  };
  const next = runsReducer(emptyRuns, { type: 'event', message });
  assert.deepEqual(next.runs, {});
  assert.deepEqual(next.order, []);
});
