import assert from 'node:assert/strict';
import test from 'node:test';
import {
  INITIAL_SESSION_OPEN,
  canAutoReadOpen,
  isPaintableOpen,
  reduceSessionOpen,
  type SessionOpenEvent,
  type SessionOpenState,
} from '../../web/src/state/sessionOpen.ts';

function run(events: SessionOpenEvent[], initial = INITIAL_SESSION_OPEN): SessionOpenState {
  return events.reduce(reduceSessionOpen, initial);
}

function open(sessionId: string, mode: 'tail' | 'legacy' = 'tail'): SessionOpenState {
  return run([{ type: 'select', sessionId, mode, remembered: false }]);
}

test('T18: a delayed cache hit never enters waiting or welcome; confirmed content later reconciles', () => {
  const selected = open('s1');
  assert.equal(selected.phase, 'reading-cache');
  assert.equal(selected.cacheSeq, 1);

  // The cache read is still pending: the open stays in the empty container.
  assert.equal(selected.phase, 'reading-cache');
  const fromCache = reduceSessionOpen(selected, { type: 'cache-hit', sessionId: 's1' });
  assert.equal(fromCache.phase, 'paintable');
  assert.equal(fromCache.unconfirmed, true);
  assert.equal(isPaintableOpen(fromCache), true);
  assert.equal(canAutoReadOpen(fromCache), false, 'unconfirmed cache must not clear unread');

  const confirmed = reduceSessionOpen(fromCache, {
    type: 'content',
    sessionId: 's1',
    source: 'frame',
    unconfirmed: false,
  });
  assert.equal(confirmed.phase, 'paintable');
  assert.equal(confirmed.unconfirmed, false);
  assert.equal(canAutoReadOpen(confirmed), true);

  const empty = reduceSessionOpen(selected, {
    type: 'content',
    sessionId: 's1',
    source: 'ack',
    unconfirmed: false,
    emptySession: true,
  });
  assert.equal(empty.phase, 'empty-session');
});

test('T19: cache miss waits, timeout fallback waits, failures keep terminal states and retry recovers', () => {
  const selected = open('s1');
  const miss = reduceSessionOpen(selected, { type: 'cache-miss', sessionId: 's1' });
  assert.equal(miss.phase, 'waiting');

  const fallback = reduceSessionOpen(selected, { type: 'request-start', sessionId: 's1' });
  assert.equal(fallback.phase, 'waiting');

  const failed = reduceSessionOpen(miss, { type: 'failed', sessionId: 's1', error: 'http_500' });
  assert.equal(failed.phase, 'failed');
  assert.equal(failed.retryable, true);
  assert.equal(failed.error, 'http_500');
  assert.equal(reduceSessionOpen(failed, { type: 'failed', sessionId: 's1', error: 'http_500' }).phase, 'failed');
  // A failed final state does not paint a late cache result over the error.
  assert.equal(reduceSessionOpen(failed, { type: 'cache-hit', sessionId: 's1' }).phase, 'failed');

  const offline = reduceSessionOpen(miss, { type: 'offline', sessionId: 's1' });
  assert.equal(offline.phase, 'offline');
  assert.equal(reduceSessionOpen(offline, { type: 'online', sessionId: 's1' }).phase, 'waiting');

  const retried = reduceSessionOpen(failed, { type: 'retry', sessionId: 's1' });
  assert.equal(retried.phase, 'waiting');
  assert.equal(retried.error, undefined);
  assert.equal(retried.retryable, false);
  assert.equal(canAutoReadOpen(retried), false);

  // A cache read that never settles is advanced only by confirm timeout / HTTP.
  const hung = reduceSessionOpen(selected, { type: 'request-start', sessionId: 's1' });
  assert.equal(hung.phase, 'waiting');
  assert.equal(canAutoReadOpen(hung), false);
});

test('T20: switching from content or failure starts in reading-cache and ignores old-session results', () => {
  const content = reduceSessionOpen(open('s1'), { type: 'cache-hit', sessionId: 's1' });
  const switched = reduceSessionOpen(content, {
    type: 'select',
    sessionId: 's2',
    mode: 'tail',
    remembered: false,
  });
  assert.equal(switched.phase, 'reading-cache');
  assert.equal(switched.sessionId, 's2');
  assert.equal(switched.cacheSeq, content.cacheSeq + 1);

  // Results from the old session (including failures) cannot change the new open.
  const staleEvents: SessionOpenEvent[] = [
    { type: 'cache-hit', sessionId: 's1' },
    { type: 'missing', sessionId: 's1' },
    { type: 'failed', sessionId: 's1', error: 'http_500' },
    { type: 'offline', sessionId: 's1' },
  ];
  const stale = staleEvents.reduce(reduceSessionOpen, switched);
  assert.equal(stale, switched);

  // A remembered switch paints immediately; without memory the next id waits
  // for its own cache instead of showing the previous loading/welcome.
  const remembered = reduceSessionOpen(open('s1'), {
    type: 'select',
    sessionId: 's2',
    mode: 'tail',
    remembered: true,
  });
  assert.equal(remembered.phase, 'paintable');
  assert.equal(remembered.unconfirmed, true);

  // Late cache miss after a hit is ignored; an earlier hit remains on screen.
  const hit = reduceSessionOpen(switched, { type: 'cache-hit', sessionId: 's2' });
  assert.equal(reduceSessionOpen(hit, { type: 'cache-miss', sessionId: 's2' }), hit);
  assert.equal(reduceSessionOpen(hit, { type: 'failed', sessionId: 's2', error: 'http_500' }), hit);
});

test('T19/T20: legacy open and missing/failure/offline terminal states', () => {
  const legacy = open('s1', 'legacy');
  assert.equal(legacy.phase, 'reading-cache');
  const cached = reduceSessionOpen(legacy, { type: 'cache-hit', sessionId: 's1' });
  assert.equal(cached.phase, 'paintable');
  assert.equal(canAutoReadOpen(cached), false, 'legacy cache hit waits for revalidation');
  const revalidated = reduceSessionOpen(cached, {
    type: 'content',
    sessionId: 's1',
    source: 'http',
    unconfirmed: false,
  });
  assert.equal(canAutoReadOpen(revalidated), true);

  const missing = reduceSessionOpen(legacy, { type: 'missing', sessionId: 's1' });
  assert.equal(missing.phase, 'missing');
  assert.equal(reduceSessionOpen(missing, { type: 'content', sessionId: 's1', source: 'http' }).phase, 'paintable');
  assert.equal(reduceSessionOpen(missing, { type: 'retry', sessionId: 's1' }).phase, 'waiting');

  const noContentFailure = reduceSessionOpen(missing, { type: 'failed', sessionId: 's1', error: 'x' });
  assert.equal(noContentFailure, missing, 'missing is terminal until retry/back');

  const emptyLegacy = reduceSessionOpen(legacy, {
    type: 'content',
    sessionId: 's1',
    source: 'http',
    unconfirmed: false,
    emptySession: true,
  });
  assert.equal(emptyLegacy.phase, 'empty-session');
  assert.equal(canAutoReadOpen(emptyLegacy), true);

  const newChat = reduceSessionOpen(legacy, {
    type: 'select',
    sessionId: null,
    mode: 'legacy',
    remembered: false,
  });
  assert.equal(newChat.phase, 'new-chat');
  assert.equal(newChat.retryable, false);
});

test('unconfirmed cache stays paintable while background refresh fails; online restores waiting', () => {
  const cache = reduceSessionOpen(open('s1'), { type: 'cache-hit', sessionId: 's1' });
  assert.equal(
    reduceSessionOpen(cache, { type: 'failed', sessionId: 's1', error: 'http_503' }),
    cache,
    'a failed revalidation never replaces painted content',
  );
  const offline = reduceSessionOpen(open('s1'), { type: 'offline', sessionId: 's1' });
  assert.equal(offline.phase, 'offline');
  assert.equal(
    reduceSessionOpen(offline, { type: 'connection', sessionId: 's1', mode: 'legacy', online: true }).phase,
    'waiting',
  );
});
