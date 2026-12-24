import assert from 'node:assert/strict';
import test from 'node:test';
import { stepTaskSettle } from '../../web/src/utils/taskSettle.ts';

const item = (id: string, status: string) => ({ id, status });

test('first observation seeds running ids and never settles terminal rows', () => {
  const first = stepTaskSettle(null, {
    sessionId: 's1',
    items: [item('a', 'running'), item('b', 'completed'), item('c', 'failed')],
  });
  assert.equal(first.reset, true);
  assert.deepEqual(first.settle, []);
  assert.deepEqual([...first.state.runningIds], ['a']);
});

test('a previously running task settles once when it reaches a terminal status', () => {
  const first = stepTaskSettle(null, {
    sessionId: 's1',
    items: [item('a', 'running'), item('b', 'running')],
  });
  const next = stepTaskSettle(first.state, {
    sessionId: 's1',
    items: [item('a', 'failed'), item('b', 'running')],
  });
  assert.equal(next.reset, false);
  assert.deepEqual(next.settle, ['a']);
  assert.deepEqual([...next.state.runningIds], ['b']);
});

test('a task that is already terminal does not settle again on later updates', () => {
  const first = stepTaskSettle(null, { sessionId: 's1', items: [item('a', 'running')] });
  const settled = stepTaskSettle(first.state, { sessionId: 's1', items: [item('a', 'completed')] });
  assert.deepEqual(settled.settle, ['a']);
  const later = stepTaskSettle(settled.state, {
    sessionId: 's1',
    items: [item('a', 'completed'), item('b', 'running')],
  });
  assert.deepEqual(later.settle, []);
  const again = stepTaskSettle(later.state, {
    sessionId: 's1',
    items: [item('a', 'failed'), item('b', 'running')],
  });
  assert.deepEqual(again.settle, []);
});

test('a task removed while running does not settle', () => {
  const first = stepTaskSettle(null, { sessionId: 's1', items: [item('a', 'running')] });
  const next = stepTaskSettle(first.state, { sessionId: 's1', items: [] });
  assert.deepEqual(next.settle, []);
  assert.equal(next.state.runningIds.size, 0);
});

test('switching sessions reseeds and suppresses already terminal rows', () => {
  const first = stepTaskSettle(null, { sessionId: 's1', items: [item('a', 'running')] });
  const switched = stepTaskSettle(first.state, {
    sessionId: 's2',
    items: [item('a', 'completed'), item('b', 'running')],
  });
  assert.equal(switched.reset, true);
  assert.deepEqual(switched.settle, []);
  assert.deepEqual([...switched.state.runningIds], ['b']);
});

test('a task that restarts and finishes again settles on the second finish', () => {
  const first = stepTaskSettle(null, { sessionId: 's1', items: [item('a', 'running')] });
  const finished = stepTaskSettle(first.state, { sessionId: 's1', items: [item('a', 'completed')] });
  const restarted = stepTaskSettle(finished.state, { sessionId: 's1', items: [item('a', 'running')] });
  const finishedAgain = stepTaskSettle(restarted.state, { sessionId: 's1', items: [item('a', 'failed')] });
  assert.deepEqual(finished.settle, ['a']);
  assert.deepEqual(restarted.settle, []);
  assert.deepEqual(finishedAgain.settle, ['a']);
});

test('repeating the same transition (StrictMode double invoke) is idempotent', () => {
  const first = stepTaskSettle(null, { sessionId: 's1', items: [item('a', 'running')] });
  const step = { sessionId: 's1', items: [item('a', 'stopped')] };
  const once = stepTaskSettle(first.state, step);
  const twice = stepTaskSettle(once.state, step);
  assert.deepEqual(once.settle, ['a']);
  assert.deepEqual(twice.settle, []);
});
