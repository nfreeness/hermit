import assert from 'node:assert/strict';
import test from 'node:test';
import { liveFeedFor, stepLiveEnter } from '../../web/src/utils/liveEnter.ts';
import type { LiveEnterGroup, LiveEnterState } from '../../web/src/utils/liveEnter.ts';

const group = (key: string, rows: string[]): LiveEnterGroup => ({ key, rows });

test('liveFeed requires an active, unfrozen turn with a live update source', () => {
  assert.equal(liveFeedFor({ active: true, streaming: true }), true);
  assert.equal(liveFeedFor({ active: true, externalBusy: true }), true);
  assert.equal(liveFeedFor({ active: true, streaming: false, externalBusy: true }), true);
  assert.equal(liveFeedFor({ active: true, frozen: true, streaming: true }), false);
  assert.equal(liveFeedFor({ active: true, frozen: true, externalBusy: true }), false);
  assert.equal(liveFeedFor({ active: false, streaming: true, externalBusy: true }), false);
  assert.equal(liveFeedFor({ active: true }), false);
});

test('the first live observation seeds every existing key without entering', () => {
  const groups = [group('p:t:1', ['t:1', 't:2'])];
  const first = stepLiveEnter(null, { sessionId: 's1', live: true, groups });
  assert.equal(first.reset, true);
  assert.deepEqual(first.enter, []);
  assert.deepEqual([...first.state.seen].sort(), ['b:1', 'b:2', 'p:b:1']);
});

test('a new group during a live turn enters only its container', () => {
  const first = stepLiveEnter(null, {
    sessionId: 's1',
    live: true,
    groups: [group('p:t:1', ['t:1'])],
  });
  const next = stepLiveEnter(first.state, {
    sessionId: 's1',
    live: true,
    groups: [group('p:t:1', ['t:1']), group('p:t:3', ['t:3'])],
  });
  assert.equal(next.reset, false);
  assert.deepEqual(next.enter, ['p:t:3']);
});

test('a new row inside an existing group enters by its row key', () => {
  const first = stepLiveEnter(null, {
    sessionId: 's1',
    live: true,
    groups: [group('p:t:1', ['t:1'])],
  });
  const next = stepLiveEnter(first.state, {
    sessionId: 's1',
    live: true,
    groups: [group('p:t:1', ['t:1', 't:2'])],
  });
  assert.deepEqual(next.enter, ['t:2']);
});

test('a prepended row above the first seen row and a prepended group do not enter', () => {
  const first = stepLiveEnter(null, {
    sessionId: 's1',
    live: true,
    groups: [group('p:t:2', ['t:2'])],
  });
  const rowPrepend = stepLiveEnter(first.state, {
    sessionId: 's1',
    live: true,
    groups: [group('p:t:2', ['t:1', 't:2'])],
  });
  assert.deepEqual(rowPrepend.enter, []);
  const groupPrepend = stepLiveEnter(first.state, {
    sessionId: 's1',
    live: true,
    groups: [group('p:t:1', ['t:1']), group('p:t:2', ['t:2'])],
  });
  assert.deepEqual(groupPrepend.enter, []);
});

test('a new group key carrying a seen row is an identity change, not an entrance', () => {
  const first = stepLiveEnter(null, {
    sessionId: 's1',
    live: true,
    groups: [group('p:t:2', ['t:2'])],
  });
  const next = stepLiveEnter(first.state, {
    sessionId: 's1',
    live: true,
    groups: [group('p:t:1', ['t:1', 't:2'])],
  });
  assert.deepEqual(next.enter, []);
});

test('tool and activity keys normalize to the same call identity', () => {
  const first = stepLiveEnter(null, {
    sessionId: 's1',
    live: true,
    groups: [group('p:t:1', ['t:1'])],
  });
  const next = stepLiveEnter(first.state, {
    sessionId: 's1',
    live: true,
    groups: [group('p:a:1', ['a:1'])],
  });
  // The call 1 is the same row under its activity key, so it does not replay.
  assert.deepEqual(next.enter, []);
  assert.equal(next.reset, false);
  const withMeta = stepLiveEnter(next.state, {
    sessionId: 's1',
    live: true,
    groups: [group('p:a:1', ['a:1', 'a:2'])],
  });
  assert.deepEqual(withMeta.enter, ['a:2']);
  const added = stepLiveEnter(withMeta.state, {
    sessionId: 's1',
    live: true,
    groups: [group('p:a:1', ['a:1', 'a:2', 't:3'])],
  });
  assert.deepEqual(added.enter, ['t:3']);
});

test('unchanged keys when opening a group or changing detail level do not enter', () => {
  const first = stepLiveEnter(null, {
    sessionId: 's1',
    live: true,
    groups: [group('p:t:1', ['t:1', 't:2'])],
  });
  const next = stepLiveEnter(first.state, {
    sessionId: 's1',
    live: true,
    groups: [group('p:t:1', ['t:1', 't:2'])],
  });
  assert.deepEqual(next.enter, []);
});

test('a session switch or any non-live frame reseeds and suppresses the next live arrival', () => {
  const first = stepLiveEnter(null, {
    sessionId: 's1',
    live: true,
    groups: [group('p:t:1', ['t:1'])],
  });
  const switched = stepLiveEnter(first.state, {
    sessionId: 's2',
    live: true,
    groups: [group('p:t:1', ['t:1'])],
  });
  assert.equal(switched.reset, true);
  assert.deepEqual(switched.enter, []);

  const leftLive = stepLiveEnter(first.state, {
    sessionId: 's1',
    live: false,
    groups: [group('p:t:1', ['t:1'])],
  });
  assert.equal(leftLive.reset, true);
  const backLive = stepLiveEnter(leftLive.state, {
    sessionId: 's1',
    live: true,
    groups: [group('p:t:1', ['t:1', 't:2'])],
  });
  assert.equal(backLive.reset, true);
  assert.deepEqual(backLive.enter, []);
});

test('a wholesale timeline replacement reseeds instead of entering every group', () => {
  const first = stepLiveEnter(null, {
    sessionId: 's1',
    live: true,
    groups: [group('p:t:1', ['t:1'])],
  });
  const replaced = stepLiveEnter(first.state, {
    sessionId: 's1',
    live: true,
    groups: [group('p:t:9', ['t:9'])],
  });
  assert.equal(replaced.reset, true);
  assert.deepEqual(replaced.enter, []);
});

test('repeating the same step (StrictMode double invoke) is idempotent', () => {
  const first = stepLiveEnter(null, {
    sessionId: 's1',
    live: true,
    groups: [group('p:t:1', ['t:1'])],
  });
  const step = { sessionId: 's1', live: true, groups: [group('p:t:1', ['t:1', 't:2'])] };
  const once = stepLiveEnter(first.state, step);
  const twice = stepLiveEnter(once.state, step);
  assert.deepEqual(once.enter, ['t:2']);
  assert.deepEqual(twice.enter, []);
  assert.equal(twice.reset, false);
});

test('a live turn that starts with no rows enters its first later group', () => {
  const first = stepLiveEnter(null, { sessionId: 's1', live: true, groups: [] });
  const next = stepLiveEnter(first.state, {
    sessionId: 's1',
    live: true,
    groups: [group('p:t:1', ['t:1'])],
  });
  assert.deepEqual(next.enter, ['p:t:1']);
});

test('internal groups treat a newly appended line as a new row', () => {
  const first = stepLiveEnter(null, {
    sessionId: 's1',
    live: true,
    groups: [group('i:item1', ['item1:0'])],
  });
  const next = stepLiveEnter(first.state, {
    sessionId: 's1',
    live: true,
    groups: [group('i:item1', ['item1:0', 'item1:1'])],
  });
  assert.deepEqual(next.enter, ['item1:1']);
  const state: LiveEnterState | undefined = next.state;
  assert.ok(state);
});
