import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  INITIAL_OLDER_PREFETCH,
  OLDER_AUTO_FLOOR_PX,
  OLDER_RETRY_COOLDOWN_MS,
  olderRetryAllowed,
  reduceOlderPrefetch,
  shouldPrefetchOlder,
  type OlderPrefetchEvent,
  type OlderPrefetchGateInput,
  type OlderPrefetchState,
} from '../../web/src/state/olderPrefetch.ts';

function sync(sessionId: string, orderKey = 'k0'): OlderPrefetchState {
  return reduceOlderPrefetch(INITIAL_OLDER_PREFETCH, { type: 'sync', sessionId, orderKey });
}

function request(sessionId: string) {
  return { type: 'start', sessionId, orderKey: 'k0' } as const;
}

function result(
  sessionId: string,
  patch: Partial<{
    ok: boolean;
    added: number;
    empty: boolean;
    hasMoreBefore: boolean;
  }> = {},
): OlderPrefetchEvent {
  return {
    type: 'result',
    sessionId,
    ok: true,
    added: 10,
    empty: false,
    hasMoreBefore: true,
    ...patch,
  };
}

function gate(state: OlderPrefetchState, patch: Partial<OlderPrefetchGateInput> = {}): boolean {
  return shouldPrefetchOlder({
    state,
    sessionId: 's1',
    contentReady: true,
    hasMoreBefore: true,
    rows: 20,
    stick: false,
    short: false,
    nearEdge: true,
    floor: OLDER_AUTO_FLOOR_PX + 100,
    gesture: false,
    ...patch,
  });
}

test('T22: short pinned windows fill automatically until scrollable or budget', () => {
  let state = sync('s1');
  assert.equal(gate(state, { stick: true, short: true, nearEdge: false }), true);
  assert.equal(gate(state, { stick: true, short: false, nearEdge: false }), false);
  assert.equal(gate(state, { stick: false, short: true, nearEdge: false }), false);
  assert.equal(
    gate(state, { contentReady: false, stick: true, short: true }),
    false,
    'unconfirmed cache does not prefetch',
  );
  assert.equal(gate(state, { rows: 0, stick: true, short: true }), false);
  assert.equal(gate(state, { hasMoreBefore: false, stick: true, short: true }), false);

  // Each result with more history and rows below the cap stays open for the next commit.
  state = reduceOlderPrefetch(state, request('s1'));
  assert.equal(state.requesting, true);
  assert.equal(gate(state, { stick: true, short: true }), false, 'one request at a time');
  state = reduceOlderPrefetch(state, result('s1', { added: 120 }));
  assert.equal(state.stopReason, null);
  assert.equal(state.pages, 1);
  assert.equal(state.rowsAdded, 120);
  assert.equal(gate(state, { stick: true, short: true }), true);
});

test('T22: position-driven prefetch has no fixed page or row budget', () => {
  let state = sync('s1');
  for (let page = 1; page <= 20; page += 1) {
    state = reduceOlderPrefetch(state, request('s1'));
    state = reduceOlderPrefetch(state, result('s1', { added: 1 }));
    assert.equal(state.stopReason, null, `page ${page} stays open while the reader remains near the top`);
  }
  assert.equal(state.pages, 20);
  assert.equal(gate(state, { stick: true, short: true }), true);
  assert.equal(gate(state), true);
  // Leaving the near-edge threshold is what stops the automatic prefetch;
  // the episode itself stays open until completeness or failure.
  assert.equal(gate(state, { nearEdge: false }), false);

  // Completeness is the natural stop; gestures do not reopen it.
  state = reduceOlderPrefetch(state, request('s1'));
  state = reduceOlderPrefetch(state, result('s1', { hasMoreBefore: false }));
  assert.equal(state.stopReason, 'complete');
  assert.equal(gate(state), false);
});

test('T22: a manual redo opens a failed episode once; success resumes automatic filling', () => {
  let byRows = sync('s1');
  byRows = reduceOlderPrefetch(byRows, request('s1'));
  byRows = reduceOlderPrefetch(byRows, result('s1', { ok: false }));
  assert.equal(byRows.stopReason, 'failure');
  assert.equal(gate(byRows), false);
  byRows = reduceOlderPrefetch(byRows, { type: 'manual', sessionId: 's1' });
  assert.equal(byRows.stopReason, null);
  assert.equal(byRows.pages, 0);
  assert.equal(byRows.rowsAdded, 0);
  assert.equal(gate(byRows), true);
  byRows = reduceOlderPrefetch(byRows, request('s1'));
  byRows = reduceOlderPrefetch(byRows, result('s1', { added: 400 }));
  assert.equal(byRows.stopReason, null);
  assert.equal(gate(byRows), true, 'success stays position-driven and can fetch another page');
});

test('T22: request failure, empty no-progress and conflict stop without automatic retries', () => {
  for (const failure of [
    result('s1', { ok: false }),
    result('s1', { empty: true, added: 0, hasMoreBefore: true }),
    result('s1', { ok: false, added: 0 }),
  ]) {
    let state = sync('s1');
    state = reduceOlderPrefetch(state, request('s1'));
    state = reduceOlderPrefetch(state, failure);
    assert.equal(state.stopReason, 'failure');
    assert.equal(state.requesting, false);
    assert.equal(gate(state), false, 'failure never retries automatically');
    // Programmatic syncs and reader gestures do not clear failure.
    state = reduceOlderPrefetch(state, { type: 'sync', sessionId: 's1', orderKey: 'next' });
    state = reduceOlderPrefetch(state, { type: 'gesture', sessionId: 's1' });
    assert.equal(state.stopReason, 'failure');
    assert.equal(gate(state), false);
    // The manual entry clears it once; another failure stops again.
    state = reduceOlderPrefetch(state, { type: 'manual', sessionId: 's1' });
    assert.equal(state.stopReason, null);
    state = reduceOlderPrefetch(state, request('s1'));
    assert.equal(state.requesting, true);
    state = reduceOlderPrefetch(state, result('s1', { ok: false }));
    assert.equal(state.stopReason, 'failure');
  }
});

test('T22: a consumed page with no net progress stops the episode as a retryable failure', () => {
  let state = sync('s1');
  state = reduceOlderPrefetch(state, request('s1'));
  state = reduceOlderPrefetch(state, result('s1', { added: 400, hasMoreBefore: true }));
  assert.equal(state.stopReason, null);
  assert.equal(gate(state, { stick: false, nearEdge: true }), true);
  state = reduceOlderPrefetch(state, { type: 'stalled', sessionId: 's1' });
  assert.equal(state.stopReason, 'failure');
  assert.equal(state.requesting, false);
  assert.equal(gate(state, { stick: false, nearEdge: true }), false);
  // Automatic syncs/gestures keep it stopped; only manual retry reopens.
  state = reduceOlderPrefetch(state, { type: 'gesture', sessionId: 's1' });
  assert.equal(state.stopReason, 'failure');
  state = reduceOlderPrefetch(state, { type: 'manual', sessionId: 's1' });
  assert.equal(state.stopReason, null);
  assert.equal(state.pages, 0);
  assert.equal(gate(state, { stick: false, nearEdge: true }), true);
  // A stalled event for another session is ignored.
  const other = reduceOlderPrefetch(sync('s1'), { type: 'stalled', sessionId: 's2' });
  assert.equal(other.stopReason, null);
});

test('T22: completeness is terminal without an entry; empty window also completes', () => {
  let state = sync('s1');
  state = reduceOlderPrefetch(state, request('s1'));
  state = reduceOlderPrefetch(state, result('s1', { hasMoreBefore: false, added: 3 }));
  assert.equal(state.stopReason, 'complete');
  assert.equal(gate(state), false);
  assert.equal(reduceOlderPrefetch(state, { type: 'gesture', sessionId: 's1' }).stopReason, 'complete');
  assert.equal(reduceOlderPrefetch(state, { type: 'manual', sessionId: 's1' }).stopReason, 'complete');

  let empty = sync('s1');
  empty = reduceOlderPrefetch(empty, request('s1'));
  empty = reduceOlderPrefetch(empty, result('s1', { empty: true, added: 0, hasMoreBefore: false }));
  assert.equal(empty.stopReason, 'complete');
});

test('T22: session switches, resets and stale results discard the old episode', () => {
  let state = sync('s1');
  state = reduceOlderPrefetch(state, request('s1'));
  // A late result from another session cannot touch the active episode.
  assert.deepEqual(reduceOlderPrefetch(state, result('s2', { ok: false })), state);
  state = reduceOlderPrefetch(state, { type: 'sync', sessionId: 's2', orderKey: 'k2' });
  assert.equal(state.sessionId, 's2');
  assert.equal(state.requesting, false);
  assert.equal(state.pages, 0);
  assert.equal(gate(state, { sessionId: 's2', stick: true, short: true }), true, 'new session starts fresh');
  // A stale result for the session we left is ignored even before a sync.
  assert.deepEqual(reduceOlderPrefetch(state, result('s1')), state);

  let reset = sync('s1');
  reset = reduceOlderPrefetch(reset, request('s1'));
  reset = reduceOlderPrefetch(reset, result('s1', { added: 50 }));
  reset = reduceOlderPrefetch(reset, { type: 'reset', sessionId: 's1', orderKey: 'same' });
  assert.deepEqual(reset, { ...INITIAL_OLDER_PREFETCH, sessionId: 's1', orderKey: 'same' });

  // Same-session orderKey sync only records the new window shape.
  const synced = reduceOlderPrefetch(reset, { type: 'sync', sessionId: 's1', orderKey: 'next' });
  assert.equal(synced.orderKey, 'next');
  assert.equal(synced.pages, 0);
});

test('T22: an upward gesture reaches near-edge history even in a short room window', () => {
  const state = sync('s1');
  // Automatic prefetch keeps its floor threshold so short windows are filled
  // by the pinned-short path, not by every scroll near the edge.
  assert.equal(gate(state, { nearEdge: true, floor: OLDER_AUTO_FLOOR_PX }), false);
  assert.equal(gate(state, { nearEdge: true, floor: OLDER_AUTO_FLOOR_PX + 1 }), true);
  assert.equal(gate(state, { nearEdge: false, floor: 10 }), false);
  // A reader gesture bypasses the automatic floor but still needs near-edge;
  // a reader still following the tail is owned by the short-page fill.
  assert.equal(gate(state, { nearEdge: true, floor: 200, gesture: true }), true);
  assert.equal(gate(state, { nearEdge: false, floor: 10, gesture: true }), false);
  assert.equal(gate(state, { stick: true, short: false, nearEdge: true, floor: 900, gesture: true }), false);
  assert.equal(gate(state, { stick: true, short: true, nearEdge: false, floor: 10, gesture: true }), true);
  // A gesture never reopens a completed or failed episode; only the manual
  // entry does.
  let failure = sync('s1');
  failure = reduceOlderPrefetch(failure, request('s1'));
  failure = reduceOlderPrefetch(failure, result('s1', { ok: false }));
  failure = reduceOlderPrefetch(failure, { type: 'gesture', sessionId: 's1' });
  assert.equal(failure.stopReason, 'failure');
  assert.equal(gate(failure, { floor: 200, gesture: true }), false);
  failure = reduceOlderPrefetch(failure, { type: 'manual', sessionId: 's1' });
  assert.equal(gate(failure, { floor: 200, gesture: true }), true);
});

test('T23: manual retry bypasses the failure cooldown, automatic retry stays bound', () => {
  const failedAt = 1_000;
  const retryAt = failedAt + OLDER_RETRY_COOLDOWN_MS;
  assert.equal(olderRetryAllowed(retryAt, failedAt + 1, false), false);
  assert.equal(olderRetryAllowed(retryAt, retryAt - 1, false), false);
  assert.equal(olderRetryAllowed(retryAt, retryAt, false), true);
  assert.equal(olderRetryAllowed(retryAt, failedAt + 1, true), true);
});

test('T23: manual entry copy, loading and start feedback are wired', () => {
  const app = readFileSync(new URL('../../web/src/App.tsx', import.meta.url), 'utf8');
  const css = readFileSync(new URL('../../web/src/styles/workspace.css', import.meta.url), 'utf8');
  assert.match(app, /className="older-entry"/);
  assert.match(app, /aria-label=\{t`加载失败，重试`\}/);
  assert.match(app, /onClick=\{retryOlder\}/);
  assert.match(app, /beginOlderFetch\(id, 'reader', true\)/);
  assert.match(app, /type="button"/);
  assert.match(app, /data-older-state="loading"/);
  assert.match(app, /data-older-state="failure"/);
  assert.match(app, /data-older-state="start"/);
  assert.match(app, /正在加载更早消息/);
  assert.match(app, /已到最早消息/);
  assert.doesNotMatch(app, /older-loading/);
  assert.match(css, /\.older-entry\s*\{[^}]*position:\s*absolute;[^}]*pointer-events:\s*none;/s);
  assert.match(css, /\.older-entry button\s*\{[^}]*pointer-events:\s*auto;/s);
  assert.match(css, /\.older-entry \.older-status\s*\{/);
  assert.doesNotMatch(css, /older-loading/);
  for (const locale of ['zh-CN', 'en', 'zh-TW']) {
    const po = readFileSync(new URL(`../../web/src/locales/${locale}.po`, import.meta.url), 'utf8');
    assert.match(po, /msgid "加载失败，重试"/);
    assert.match(po, /msgid "正在加载更早消息…"/);
    assert.match(po, /msgid "已到最早消息"/);
  }
});
