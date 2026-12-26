import assert from 'node:assert/strict';
import test from 'node:test';
import {
  INITIAL_SESSION_OPEN,
  canAutoReadOpen,
  hasVisibleOpenContent,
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
  assert.equal(cache.content, 'transcript');
  assert.equal(hasVisibleOpenContent(cache), true);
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

test('remembered opens and content events mark transcript content; live rows become visible only without transcript', () => {
  const remembered = reduceSessionOpen(INITIAL_SESSION_OPEN, {
    type: 'select',
    sessionId: 's1',
    mode: 'tail',
    remembered: true,
  });
  assert.equal(remembered.phase, 'paintable');
  assert.equal(remembered.content, 'transcript');
  assert.equal(remembered.unconfirmed, true);
  assert.equal(hasVisibleOpenContent(remembered), true);

  const waiting = open('s1');
  assert.equal(waiting.content, 'none');
  assert.equal(hasVisibleOpenContent(waiting), false);
  const live = reduceSessionOpen(waiting, { type: 'live-content', sessionId: 's1' });
  assert.equal(live.phase, 'reading-cache');
  assert.equal(live.content, 'live');
  assert.equal(hasVisibleOpenContent(live), true);

  const transcript = reduceSessionOpen(live, {
    type: 'content',
    sessionId: 's1',
    source: 'http',
    unconfirmed: false,
  });
  assert.equal(transcript.phase, 'paintable');
  assert.equal(transcript.content, 'transcript');
  // A later live-row notification must not overwrite transcript content.
  assert.equal(reduceSessionOpen(transcript, { type: 'live-content', sessionId: 's1' }), transcript);
  // Clearing live rows only clears live content, never a transcript window.
  assert.equal(reduceSessionOpen(transcript, { type: 'live-content-cleared', sessionId: 's1' }), transcript);
  const cleared = reduceSessionOpen(live, { type: 'live-content-cleared', sessionId: 's1' });
  assert.equal(cleared.content, 'none');
  assert.equal(cleared.phase, 'reading-cache');
});

test('background failure behind transcript becomes degraded without changing phase or clearing unread gates', () => {
  const painted = run([
    { type: 'select', sessionId: 's1', mode: 'tail', remembered: true },
    { type: 'content', sessionId: 's1', source: 'http', unconfirmed: true },
  ]);
  const degraded = reduceSessionOpen(painted, {
    type: 'degraded',
    sessionId: 's1',
    kind: 'failed',
    code: 'timeout',
    retryable: true,
  });
  assert.equal(degraded.phase, 'paintable');
  assert.equal(degraded.content, 'transcript');
  assert.deepEqual(degraded.degraded, { kind: 'failed', code: 'timeout', retryable: true });
  assert.equal(degraded.unconfirmed, true);
  assert.equal(canAutoReadOpen(degraded), false);
  // Same degradation is a no-op rather than a new render.
  assert.equal(
    reduceSessionOpen(degraded, {
      type: 'degraded',
      sessionId: 's1',
      kind: 'failed',
      code: 'timeout',
      retryable: true,
    }),
    degraded,
  );

  const retried = reduceSessionOpen(degraded, { type: 'retry', sessionId: 's1' });
  assert.equal(retried.phase, 'paintable');
  assert.equal(retried.degraded, undefined);
  assert.equal(retried.unconfirmed, true);

  const recovered = reduceSessionOpen(degraded, {
    type: 'content',
    sessionId: 's1',
    source: 'http',
    unconfirmed: false,
  });
  assert.equal(recovered.degraded, undefined);
  assert.equal(recovered.unconfirmed, false);
  assert.equal(canAutoReadOpen(recovered), true);

  // A direct failed event still cannot replace settled transcript content.
  assert.equal(reduceSessionOpen(painted, { type: 'failed', sessionId: 's1', error: 'timeout' }), painted);
});

test('offline keeps transcript or live content and clears the offline status on reconnect', () => {
  const painted = run([
    { type: 'select', sessionId: 's1', mode: 'tail', remembered: true },
    { type: 'content', sessionId: 's1', source: 'http', unconfirmed: false },
  ]);
  const offline = reduceSessionOpen(painted, { type: 'degraded', sessionId: 's1', kind: 'offline' });
  assert.equal(offline.phase, 'paintable');
  assert.deepEqual(offline.degraded, { kind: 'offline', retryable: true });
  const online = reduceSessionOpen(offline, { type: 'online', sessionId: 's1' });
  assert.equal(online.phase, 'paintable');
  assert.equal(online.degraded, undefined);
  const viaConnection = reduceSessionOpen(offline, {
    type: 'connection',
    sessionId: 's1',
    mode: 'tail',
    online: true,
  });
  assert.equal(viaConnection.degraded, undefined);

  const live = reduceSessionOpen(open('s1'), { type: 'live-content', sessionId: 's1' });
  const liveOffline = reduceSessionOpen(live, { type: 'offline', sessionId: 's1' });
  assert.equal(liveOffline.phase, 'offline');
  assert.equal(liveOffline.content, 'live');
  assert.equal(reduceSessionOpen(liveOffline, { type: 'online', sessionId: 's1' }).phase, 'waiting');
});

test('404 clears persisted transcript content but keeps live-only content until it disappears', () => {
  const painted = run([
    { type: 'select', sessionId: 's1', mode: 'tail', remembered: true },
    { type: 'content', sessionId: 's1', source: 'http', unconfirmed: false },
  ]);
  const deleted = reduceSessionOpen(painted, { type: 'missing', sessionId: 's1', clearContent: true });
  assert.equal(deleted.phase, 'missing');
  assert.equal(deleted.content, 'none');
  assert.equal(deleted.suppressLive, true);
  assert.equal(hasVisibleOpenContent(deleted), false);
  // Still-running live rows must not repaint a confirmed deletion.
  assert.equal(reduceSessionOpen(deleted, { type: 'live-content', sessionId: 's1' }), deleted);

  const live = reduceSessionOpen(open('s1'), { type: 'live-content', sessionId: 's1' });
  const liveMissing = reduceSessionOpen(live, { type: 'missing', sessionId: 's1' });
  assert.equal(liveMissing.phase, 'missing');
  assert.equal(liveMissing.content, 'live');
  assert.equal(hasVisibleOpenContent(liveMissing), true);
  assert.equal(liveMissing.suppressLive, undefined);

  // Retry keeps live content while waiting; once live rows disappear the full
  // missing panel applies.
  const retried = reduceSessionOpen(liveMissing, { type: 'retry', sessionId: 's1' });
  assert.equal(retried.phase, 'waiting');
  assert.equal(retried.content, 'live');
  const gone = reduceSessionOpen(liveMissing, { type: 'live-content-cleared', sessionId: 's1' });
  assert.equal(gone.phase, 'missing');
  assert.equal(gone.content, 'none');
});

test('live rows in a settled empty session never auto-read and keep failure channels', () => {
  const live = reduceSessionOpen(open('s1'), { type: 'live-content', sessionId: 's1' });
  const empty = reduceSessionOpen(live, {
    type: 'content',
    sessionId: 's1',
    source: 'http',
    unconfirmed: false,
    emptySession: true,
  });
  assert.equal(empty.phase, 'empty-session');
  assert.equal(empty.content, 'live');
  assert.equal(canAutoReadOpen(empty), false, 'live content is never server-credited');

  // Background failure becomes a non-blocking degradation over live rows.
  const degraded = reduceSessionOpen(empty, {
    type: 'degraded',
    sessionId: 's1',
    kind: 'failed',
    code: 'timeout',
  });
  assert.equal(degraded.phase, 'empty-session');
  assert.equal(degraded.content, 'live');
  assert.deepEqual(degraded.degraded, { kind: 'failed', code: 'timeout', retryable: true });
  const offline = reduceSessionOpen(empty, { type: 'degraded', sessionId: 's1', kind: 'offline' });
  assert.deepEqual(offline.degraded, { kind: 'offline', retryable: true });
  const retried = reduceSessionOpen(offline, { type: 'retry', sessionId: 's1' });
  assert.equal(retried.phase, 'empty-session');
  assert.equal(retried.content, 'live');
  assert.equal(retried.degraded, undefined);

  // Direct terminal events are also allowed while live rows are visible.
  const failed = reduceSessionOpen(empty, { type: 'failed', sessionId: 's1', error: 'network' });
  assert.equal(failed.phase, 'failed');
  assert.equal(failed.content, 'live');
  assert.equal(hasVisibleOpenContent(failed), true);
  assert.equal(canAutoReadOpen(failed), false);
  const missing = reduceSessionOpen(empty, { type: 'missing', sessionId: 's1' });
  assert.equal(missing.phase, 'missing');
  assert.equal(missing.content, 'live');
  const gone = reduceSessionOpen(missing, { type: 'live-content-cleared', sessionId: 's1' });
  assert.equal(gone.phase, 'missing');
  assert.equal(gone.content, 'none');

  // An unconfirmed empty-session stays unconfirmed after live rows clear.
  const unconfirmed = reduceSessionOpen(open('s2'), {
    type: 'content',
    sessionId: 's2',
    source: 'frame',
    unconfirmed: true,
    emptySession: true,
  });
  assert.equal(unconfirmed.unconfirmed, true);
  assert.equal(canAutoReadOpen(unconfirmed), false);
});

test('persisted 404 keeps suppressLive until a confirmed content recovery', () => {
  const painted = run([
    { type: 'select', sessionId: 's1', mode: 'tail', remembered: true },
    { type: 'content', sessionId: 's1', source: 'http', unconfirmed: false },
  ]);
  const deleted = reduceSessionOpen(painted, { type: 'missing', sessionId: 's1', clearContent: true });
  assert.equal(deleted.suppressLive, true);
  const retried = reduceSessionOpen(deleted, { type: 'retry', sessionId: 's1' });
  assert.equal(retried.phase, 'waiting');
  assert.equal(retried.suppressLive, true);
  // Non-clear missing during catch-up retry must not drop the suppression.
  const stillMissing = reduceSessionOpen(deleted, { type: 'missing', sessionId: 's1' });
  assert.equal(stillMissing.suppressLive, true);
  const liveAttempt = reduceSessionOpen(retried, { type: 'live-content', sessionId: 's1' });
  assert.equal(liveAttempt, retried);

  const recovered = reduceSessionOpen(retried, {
    type: 'content',
    sessionId: 's1',
    source: 'http',
    unconfirmed: false,
  });
  assert.equal(recovered.phase, 'paintable');
  assert.equal(recovered.suppressLive, undefined);
  const afterClear = reduceSessionOpen(recovered, { type: 'live-content-cleared', sessionId: 's1' });
  assert.equal(afterClear.content, 'transcript');
});
