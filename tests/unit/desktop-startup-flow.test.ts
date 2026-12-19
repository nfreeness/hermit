import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFERRED_LOAD_MAX_RETRIES,
  DeferredLoads,
  deferredRetryDelay,
  replacesDocument,
} from '../../desktop/electron/startupFlow.ts';

test('a hidden login-item window stays pending at server-ready until first shown', () => {
  const loads = new DeferredLoads();
  loads.add(1, { createdVisible: false });
  // Server ready: the hidden window must not load the full app.
  assert.equal(loads.planServerReady(1), 'stay-pending');
  assert.equal(loads.has(1), true);
  assert.equal(loads.get(1)?.loading, false);

  // The first real show request loads it and brings it in front.
  loads.requestShow(1);
  assert.equal(loads.planServerReady(1), 'load-and-show');
  const plan = loads.begin(1, { show: true });
  assert.deepEqual(plan, { sessionId: null, fresh: false, focused: false, show: true });
  assert.equal(loads.planServerReady(1), 'stay-pending', 'an in-flight load is not planned twice');
  assert.equal(loads.begin(1, { show: true }), null, 'single flight');
  loads.complete(1);
  assert.equal(loads.has(1), false);
});

test('a visible window closed by the user before server-ready loads without popping back', () => {
  const loads = new DeferredLoads();
  loads.add(1, { createdVisible: true });
  loads.markHiddenByUser(1);

  // Server ready loads the real page in the background, but does not show it.
  assert.equal(loads.planServerReady(1), 'load-only');
  const plan = loads.begin(1, { show: false });
  assert.equal(plan?.show, false);
  // Even a stray show flag cannot resurrect a window the user hid.
  loads.fail(1);
  const second = loads.begin(1, { show: true });
  assert.equal(second?.show, false, 'hiddenByUser suppresses show');
  loads.complete(1);

  // An explicit show request (tray/activate/menu) clears the hide.
  loads.add(2, { createdVisible: true });
  loads.markHiddenByUser(2);
  loads.requestShow(2);
  assert.equal(loads.planServerReady(2), 'load-and-show');
  assert.equal(loads.begin(2, { show: true })?.show, true);
});

test('a visible window still showing the skeleton loads at server-ready without a show', () => {
  const loads = new DeferredLoads();
  loads.add(1, { createdVisible: true });
  assert.equal(loads.planServerReady(1), 'load-only');
  assert.equal(loads.begin(1, { show: false })?.show, false);
});

test('menu commands before server-ready record show intent and never load early', () => {
  const loads = new DeferredLoads();
  loads.add(1, { createdVisible: false });
  // sendCommand before ready only calls requestShow; no begin happens until
  // the server-ready pass.
  loads.requestShow(1);
  assert.equal(loads.has(1), true);
  assert.equal(loads.planServerReady(1), 'load-and-show');
  const plan = loads.begin(1, { show: true });
  assert.equal(plan?.show, true);
  assert.equal(loads.has(1), true, 'pending stays until the load succeeds');
});

test('a failed load restores pending and schedules bounded retries', () => {
  const loads = new DeferredLoads();
  loads.add(1, { createdVisible: false });
  loads.requestShow(1);
  assert.ok(loads.begin(1, { show: true }));
  for (let attempt = 1; attempt <= DEFERRED_LOAD_MAX_RETRIES; attempt += 1) {
    const result = loads.fail(1);
    assert.equal(result.attempts, attempt);
    assert.equal(result.retryDelayMs, deferredRetryDelay(attempt));
    assert.equal(loads.has(1), true, 'still pending after a failure');
    assert.ok(loads.begin(1, { show: true }), `attempt ${attempt + 1} can retry`);
  }
  const exhausted = loads.fail(1);
  assert.equal(exhausted.attempts, DEFERRED_LOAD_MAX_RETRIES + 1);
  assert.equal(exhausted.retryDelayMs, null);
  assert.equal(loads.has(1), true, 'an explicit show can still retry later');
  assert.ok(loads.begin(1, { show: true }));
});

test('a failed load is driven again after server recovery even when retries are exhausted', () => {
  const loads = new DeferredLoads();
  loads.add(1, { createdVisible: true });
  assert.ok(loads.begin(1, { show: false }));
  for (let attempt = 1; attempt <= DEFERRED_LOAD_MAX_RETRIES + 1; attempt += 1) {
    assert.ok(loads.fail(1).attempts === attempt);
  }
  assert.equal(loads.fail(1).attempts, DEFERRED_LOAD_MAX_RETRIES + 2);
  assert.equal(loads.get(1)?.attempts, DEFERRED_LOAD_MAX_RETRIES + 2);

  // The server comes back after the retry budget ran out: the visible window
  // is driven again with a fresh budget and loads without popping up.
  const recovery = loads.planRecovery(1, { loadFailed: true });
  assert.deepEqual(recovery, { show: false });
  assert.equal(loads.get(1)?.attempts, 0, 'recovery resets the bounded retry budget');
  assert.ok(loads.begin(1, { show: false }));
  loads.complete(1);
  assert.equal(loads.has(1), false, 'a successful recovery load clears pending');

  // A window the user explicitly asked to see comes back with show=true.
  loads.add(2, { createdVisible: false });
  loads.requestShow(2);
  loads.begin(2, { show: true });
  loads.fail(2);
  assert.deepEqual(loads.planRecovery(2, { loadFailed: true }), { show: true });
});

test('a hidden window stays pending across server recovery', () => {
  const loads = new DeferredLoads();
  // Hidden login-item window that never attempted a load.
  loads.add(1, { createdVisible: false });
  assert.equal(loads.planRecovery(1, { loadFailed: false }), null);
  assert.equal(loads.has(1), true);

  // A visible window the user hid after its load failed stays pending too.
  loads.add(2, { createdVisible: true });
  loads.begin(2, { show: false });
  loads.fail(2);
  loads.markHiddenByUser(2);
  assert.equal(loads.planRecovery(2, { loadFailed: true }), null);
  assert.equal(loads.has(2), true);
  // An explicit show still loads it and brings it back.
  loads.requestShow(2);
  assert.deepEqual(loads.planRecovery(2, { loadFailed: true }), { show: true });
});

test('recovery leaves a never-attempted window to the server-ready path and keeps single flight', () => {
  const loads = new DeferredLoads();
  loads.add(1, { createdVisible: true });
  assert.equal(loads.planRecovery(1, { loadFailed: false }), null, 'no real load attempted yet');
  assert.equal(loads.get(1)?.attempts, 0);

  // A load already in flight keeps its flight; recovery only refreshes the
  // budget so a later failure schedules a new retry.
  loads.add(2, { createdVisible: true });
  loads.begin(2, { show: false });
  loads.fail(2);
  assert.ok(loads.begin(2, { show: false }));
  assert.equal(loads.planRecovery(2, { loadFailed: true }), null);
  assert.equal(loads.get(2)?.loading, true);
  assert.equal(loads.get(2)?.attempts, 0);
  assert.equal(loads.begin(2, { show: false }), null, 'still single flight');
  const retry = loads.fail(2);
  assert.equal(retry.attempts, 1);
  assert.equal(retry.retryDelayMs, deferredRetryDelay(1));
});

test('retry delay grows exponentially and stays capped', () => {
  assert.equal(deferredRetryDelay(1), 1_000);
  assert.equal(deferredRetryDelay(2), 2_000);
  assert.equal(deferredRetryDelay(3), 4_000);
  assert.equal(deferredRetryDelay(20), 30_000);
  assert.equal(deferredRetryDelay(0), 1_000);
});

test('remove clears a pending window when it is closed', () => {
  const loads = new DeferredLoads();
  loads.add(3, { createdVisible: false });
  loads.remove(3);
  assert.equal(loads.has(3), false);
  assert.equal(loads.planServerReady(3), 'stay-pending');
});

test('in-page session switches keep the renderer ready claim', () => {
  // Session switches are pushState navigations: same document, same renderer
  // and same IPC listeners. Only a real document load may drop readiness.
  assert.equal(replacesDocument({ isMainFrame: true, isSameDocument: false }), true);
  assert.equal(replacesDocument({ isMainFrame: true, isSameDocument: true }), false);
  assert.equal(replacesDocument({ isMainFrame: false, isSameDocument: false }), false);
});
