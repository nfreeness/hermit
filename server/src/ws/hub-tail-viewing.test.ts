import assert from 'node:assert/strict';
import test from 'node:test';
import { createHubTailHarness } from './hub-tail-test-harness.js';

/**
 * Viewer-driven unread semantics: opening a conversation whose tail is still
 * pending cancels that pending by epoch, while visibility changes (blur/focus,
 * hide/show) never clear an exposed mark on their own so a manual "mark
 * unread" survives. Only the explicit read path clears an exposed unread.
 */
const harness = await createHubTailHarness({
  sessions: [
    'open-pending',
    'settle-viewer',
    'hidden-viewer',
    'disconnect-viewer',
    'manual-unread',
    'exposed-open',
    'other-pending',
  ],
});
const { state, connections, unreadTail, readModel } = harness;
const CAPABILITIES = ['resync', 'frame_chunks', 'session_tail'];

test.after(async () => {
  await harness.close();
});

function clientState(message: {
  visible: boolean;
  viewingOnly?: boolean;
  sessionId: string | null;
  capabilities?: string[];
}): Record<string, unknown> {
  return {
    type: 'client_state',
    visible: message.visible,
    viewingOnly: message.viewingOnly ?? true,
    sessionId: message.sessionId,
    capabilities: message.capabilities ?? CAPABILITIES,
  };
}

test('opening a conversation waiting for its tail cancels the pending unread', async () => {
  const id = 'open-pending';
  harness.addClient({ visible: true, watchIds: [id] });
  const gate = harness.deferred();
  harness.setDeliverGate(gate);
  try {
    await unreadTail.noteTurnEndUnread(id, {});
    assert.ok(state.getSessionState(id).unreadPending, 'pending must wait for the tail/settle');
    assert.equal(state.getSessionState(id).unreadAt, undefined);
    await harness.waitFor(() => harness.deliverCalls.includes(id));

    const viewer = harness.addClient({ visible: true, viewing: null });
    const notifiedBefore = harness.notified.length;
    await viewer.deliver(clientState({ visible: true, sessionId: id }));
    await harness.waitFor(() => state.getSessionState(id).unreadPending === undefined, 2000);
    assert.equal(state.getSessionState(id).unreadAt, undefined);
    assert.equal(viewer.state.record.viewingSessionId, id);

    gate.release();
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(state.getSessionState(id).unreadAt, undefined);
    assert.equal(state.getSessionState(id).unreadPending, undefined);
    assert.ok(
      !harness.notified.slice(notifiedBefore).includes(id),
      'cancelling a pending unread must not broadcast an unread mark',
    );
  } finally {
    harness.setDeliverGate(null);
    gate.release();
  }
});

test('settling a ready tail while a visible viewer is on the session cancels instead of marking unread', async () => {
  const id = 'settle-viewer';
  harness.addClient({ visible: true, watchIds: [id] });
  const gate = harness.deferred();
  harness.setDeliverGate(gate);
  try {
    await unreadTail.noteTurnEndUnread(id, {});
    await harness.waitFor(() => Boolean(state.getSessionState(id).unreadPending));
    await harness.waitFor(() => harness.deliverCalls.includes(id));
    // A visible viewer appears while exposure is in flight, without the
    // client_state cancellation path (for example a window that reported
    // earlier and stayed open).
    harness.addClient({ visible: true, viewing: id });
    assert.equal(connections.hasVisibleViewer(id), true);
    const notifiedBefore = harness.notified.length;

    gate.release();
    await harness.waitFor(() => state.getSessionState(id).unreadPending === undefined, 2000);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(state.getSessionState(id).unreadAt, undefined);
    assert.ok(!harness.notified.slice(notifiedBefore).includes(id));
  } finally {
    harness.setDeliverGate(null);
    gate.release();
  }
});

test('a hidden viewer does not cancel a pending unread', async () => {
  const id = 'hidden-viewer';
  harness.addClient({ visible: true, watchIds: [id] });
  const gate = harness.deferred();
  harness.setDeliverGate(gate);
  try {
    await unreadTail.noteTurnEndUnread(id, {});
    await harness.waitFor(() => Boolean(state.getSessionState(id).unreadPending));
    harness.addClient({ visible: false, viewing: id });
    assert.equal(connections.hasVisibleViewer(id), false);

    gate.release();
    await harness.waitFor(() => Boolean(state.getSessionState(id).unreadAt), 2000);
    assert.equal(state.getSessionState(id).unreadPending, undefined);
  } finally {
    harness.setDeliverGate(null);
    gate.release();
  }
});

test('disconnecting the last visible viewer exposes pending unread instead of cancelling it', async () => {
  const id = 'disconnect-viewer';
  const watcher = harness.addClient({ visible: true, viewing: null, watchIds: [id] });
  const gate = harness.deferred();
  harness.setDeliverGate(gate);
  try {
    await unreadTail.noteTurnEndUnread(id, {});
    await harness.waitFor(() => Boolean(state.getSessionState(id).unreadPending) && harness.deliverCalls.includes(id));
    assert.equal(harness.hub.tailWatcherCount(id), 1);
    // The record became a viewer while the settle was in flight, then the
    // socket dropped before any client_state cancellation could run.
    connections.setConnectionViewing(watcher.state.record, id);
    assert.equal(connections.hasVisibleViewer(id), true);

    harness.dropClient(watcher);
    assert.equal(harness.hub.tailWatcherCount(id), 0);
    assert.equal(connections.hasVisibleViewer(id), false);
    await harness.waitFor(() => Boolean(state.getSessionState(id).unreadAt), 2000);
    assert.equal(state.getSessionState(id).unreadPending, undefined);
  } finally {
    harness.setDeliverGate(null);
    gate.release();
  }
});

test('manual unread survives blur/focus and hide/show on the viewed conversation', async () => {
  const id = 'manual-unread';
  const client = harness.addClient({ visible: true, viewing: id, watchIds: [id] });
  const contentOrder = readModel.readModelTail(id)?.contentOrder;
  assert.ok(contentOrder);
  await state.setUnread(id, true, { contentOrder, unreadEpoch: contentOrder.epoch });
  const manualAt = state.getSessionState(id).unreadAt;
  assert.ok(manualAt);
  const notifiedBefore = harness.notified.length;

  // Blur (still visible, no conversation on screen) then focus back on the
  // same conversation: the client reports sessionId null -> id.
  await client.deliver(clientState({ visible: true, sessionId: null }));
  await client.deliver(clientState({ visible: true, sessionId: id }));
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(state.getSessionState(id).unreadAt, manualAt, 'blur/focus must keep a manual unread mark');
  assert.deepEqual(state.getSessionState(id).unreadContentOrder, contentOrder);

  // Switch tabs / background then foreground: visible false -> true.
  await client.deliver(clientState({ visible: false, sessionId: null }));
  await client.deliver(clientState({ visible: true, sessionId: id }));
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(state.getSessionState(id).unreadAt, manualAt, 'hide/show must keep a manual unread mark');
  assert.deepEqual(state.getSessionState(id).unreadContentOrder, contentOrder);
  assert.ok(
    !harness.notified.slice(notifiedBefore).includes(id),
    'visibility changes must not broadcast a read acknowledgement',
  );

  // The existing explicit read path still clears the mark.
  assert.equal(await state.clearUnreadIfMatches(id, manualAt), true);
  assert.equal(state.getSessionState(id).unreadAt, undefined);
});

test('opening an exposed unread relies on the explicit read path and leaves other pending sessions alone', async () => {
  const opened = 'exposed-open';
  const other = 'other-pending';
  harness.addClient({ visible: true, watchIds: [opened] });
  await unreadTail.noteTurnEndUnread(opened, {});
  await harness.waitFor(() => Boolean(state.getSessionState(opened).unreadAt));
  const exposedAt = state.getSessionState(opened).unreadAt;
  assert.ok(exposedAt);

  const viewer = harness.addClient({ visible: true, viewing: null });
  const notifiedBefore = harness.notified.length;
  await viewer.deliver(clientState({ visible: true, sessionId: opened }));
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(state.getSessionState(opened).unreadAt, exposedAt, 'viewing alone does not clear an exposed mark');
  assert.ok(!harness.notified.slice(notifiedBefore).includes(opened));
  // Client auto-read on opening/switching issues POST /unread {unread:false, at}.
  assert.equal(await state.clearUnreadIfMatches(opened, exposedAt), true);
  assert.equal(state.getSessionState(opened).unreadAt, undefined);

  harness.addClient({ visible: true, watchIds: [other] });
  const gate = harness.deferred();
  harness.setDeliverGate(gate);
  try {
    await unreadTail.noteTurnEndUnread(other, {});
    await harness.waitFor(() => Boolean(state.getSessionState(other).unreadPending));
    const opener = harness.addClient({ visible: true, viewing: null });
    await opener.deliver(clientState({ visible: true, sessionId: opened }));
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.ok(state.getSessionState(other).unreadPending, 'pending for an unopened conversation must survive');
    gate.release();
    await harness.waitFor(() => Boolean(state.getSessionState(other).unreadAt), 2000);
  } finally {
    harness.setDeliverGate(null);
    gate.release();
  }
});
