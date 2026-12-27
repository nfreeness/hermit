import assert from 'node:assert/strict';
import test from 'node:test';
import { createHubTailHarness } from './hub-tail-test-harness.js';

/**
 * Unread exposure is gated by delivered coverage, not by `client_state`
 * viewing alone. A visible page only cancels a pending mark once a tail frame,
 * current ack or skip covering the pending target actually entered its
 * outbound path; visibility changes still never clear an exposed mark and the
 * explicit read path remains the only way to clear it.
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
    'covered-ack',
    'covered-skip',
    'unfocused-watcher',
  ],
});
const { state, connections, unreadTail, readModel, hub } = harness;
const CAPABILITIES = ['resync', 'frame_chunks', 'session_tail'];

test.after(async () => {
  await harness.close();
});

function clientState(message: {
  visible: boolean;
  viewingOnly?: boolean;
  sessionId: string | null;
  focused?: boolean;
  capabilities?: string[];
}): Record<string, unknown> {
  return {
    type: 'client_state',
    visible: message.visible,
    ...(message.focused !== undefined ? { focused: message.focused } : {}),
    viewingOnly: message.viewingOnly ?? true,
    sessionId: message.sessionId,
    capabilities: message.capabilities ?? CAPABILITIES,
  };
}

test('client_state viewing alone keeps pending; uncovered viewers do not cancel and exposure stays tail-first', async () => {
  const id = 'open-pending';
  const watcher = harness.addClient({ visible: true, watchIds: [id] });
  const gate = harness.deferred();
  harness.setDeliverGate(gate);
  try {
    await unreadTail.noteTurnEndUnread(id, {});
    await harness.waitFor(() => Boolean(state.getSessionState(id).unreadPending));
    await harness.waitFor(() => harness.deliverCalls.includes(id));
    const targetOrder = state.getSessionState(id).unreadPending!.targetContentOrder;
    const viewer = harness.addClient({ visible: true, viewing: null });
    const notifiedBefore = harness.notified.length;
    await viewer.deliver(clientState({ visible: true, sessionId: id }));
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(viewer.state.record.viewingSessionId, id);
    assert.ok(state.getSessionState(id).unreadPending, 'viewing alone must keep the pending mark');
    assert.equal(state.getSessionState(id).unreadAt, undefined);
    assert.equal(hub.hasCoveredViewer(id, targetOrder), false);
    assert.equal(harness.tailMessages(viewer.sent).length, 0, 'a viewer without a watch gets no frame');

    gate.release();
    await harness.waitFor(() => state.getSessionState(id).unreadAt !== undefined, 2000);
    assert.equal(state.getSessionState(id).unreadPending, undefined);
    assert.ok(harness.notified.slice(notifiedBefore).includes(id));
    assert.equal(hub.hasCoveredViewer(id, targetOrder), false);
    const tailIndex = watcher.sent.findIndex((frame) => frame.type === 'session_tail');
    const listIndex = watcher.sent.findIndex((frame) => frame.type === 'sessions_changed');
    assert.ok(tailIndex >= 0, 'the other watcher gets the exposure frame');
    assert.ok(listIndex > tailIndex, 'exposure frame must precede the list update');
  } finally {
    harness.setDeliverGate(null);
    gate.release();
  }
});

test('a covering tail frame delivered to a viewing watcher cancels pending without broadcasting unread', async () => {
  const id = 'settle-viewer';
  harness.addClient({ visible: true, watchIds: [id] });
  const gate = harness.deferred();
  harness.setDeliverGate(gate);
  try {
    await unreadTail.noteTurnEndUnread(id, {});
    await harness.waitFor(() => Boolean(state.getSessionState(id).unreadPending));
    await harness.waitFor(() => harness.deliverCalls.includes(id));

    const viewer = harness.addClient({ visible: true, viewing: null, watchIds: [id] });
    const notifiedBefore = harness.notified.length;
    await viewer.deliver(clientState({ visible: true, sessionId: id }));
    await harness.waitFor(() => state.getSessionState(id).unreadPending === undefined, 2000);
    assert.equal(state.getSessionState(id).unreadAt, undefined);
    assert.ok(viewer.sent.some((frame) => frame.type === 'session_tail' || frame.type === 'session_tail_skip'));
    assert.ok(
      !harness.notified.slice(notifiedBefore).includes(id),
      'cancelling a covered pending unread must not broadcast an unread mark',
    );
    gate.release();
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(state.getSessionState(id).unreadAt, undefined);
  } finally {
    harness.setDeliverGate(null);
    gate.release();
  }
});

test('a current ack covering the target cancels pending without broadcasting unread', async () => {
  const id = 'covered-ack';
  const viewer = harness.addClient({ visible: true, viewing: id, watchIds: [id] });
  const view = readModel.readModelTail(id);
  assert.ok(view);
  viewer.state.watch!.known.set(id, { metaVersion: view.metaVersion, contentOrder: view.contentOrder });
  const gate = harness.deferred();
  harness.setDeliverGate(gate);
  try {
    await unreadTail.noteTurnEndUnread(id, {});
    await harness.waitFor(() => Boolean(state.getSessionState(id).unreadPending));
    await harness.waitFor(() => harness.deliverCalls.includes(id));
    const notifiedBefore = harness.notified.length;

    await harness.pushWatchedTails([id]);
    await harness.waitFor(() => state.getSessionState(id).unreadPending === undefined, 2000);
    assert.equal(state.getSessionState(id).unreadAt, undefined);
    assert.ok(
      viewer.sent.some(
        (frame) =>
          frame.type === 'session_tail_ack' &&
          (frame.entries as Array<{ id: string; status: string }>).some(
            (entry) => entry.id === id && entry.status === 'current',
          ),
      ),
    );
    assert.ok(!harness.notified.slice(notifiedBefore).includes(id));
    gate.release();
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(state.getSessionState(id).unreadAt, undefined);
  } finally {
    harness.setDeliverGate(null);
    gate.release();
  }
});

test('a skip release covering the target cancels pending without broadcasting unread', async () => {
  const id = 'covered-skip';
  const viewer = harness.addClient({ visible: true, viewing: id, watchIds: [id] });
  const view = readModel.readModelTail(id);
  assert.ok(view);
  const gate = harness.deferred();
  harness.setDeliverGate(gate);
  try {
    await unreadTail.noteTurnEndUnread(id, {});
    await harness.waitFor(() => Boolean(state.getSessionState(id).unreadPending));
    await harness.waitFor(() => harness.deliverCalls.includes(id));
    const notifiedBefore = harness.notified.length;

    await hub.deliverExposure(id, { releaseOrder: view.contentOrder, forceSkip: true });
    await harness.waitFor(() => state.getSessionState(id).unreadPending === undefined, 2000);
    assert.equal(state.getSessionState(id).unreadAt, undefined);
    assert.ok(viewer.sent.some((frame) => frame.type === 'session_tail_skip'));
    assert.ok(!harness.notified.slice(notifiedBefore).includes(id));
    gate.release();
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(state.getSessionState(id).unreadAt, undefined);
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

test('a visible unfocused watcher keeps getting the tail but does not cancel a pending unread', async () => {
  const id = 'unfocused-watcher';
  const client = harness.addClient({
    visible: true,
    viewing: id,
    watchIds: [id],
    capabilities: [...CAPABILITIES, 'view_subscription'],
  });
  await client.deliver(
    clientState({
      visible: true,
      sessionId: id,
      focused: false,
      capabilities: [...CAPABILITIES, 'view_subscription'],
    }),
  );
  assert.equal(connections.hasVisibleViewer(id), false);
  client.sent.length = 0;
  const notifiedBefore = harness.notified.length;

  await unreadTail.noteTurnEndUnread(id, {});
  await harness.waitFor(() => Boolean(state.getSessionState(id).unreadAt), 2500);
  assert.equal(state.getSessionState(id).unreadPending, undefined);
  assert.ok(harness.notified.slice(notifiedBefore).includes(id), 'unread must be exposed while unfocused');
  assert.ok(
    harness.tailMessages(client.sent).some((frame) => frame.type === 'session_tail'),
    'the unfocused visible watcher still receives live tail content',
  );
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
    // socket dropped before any covering frame reached it.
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
