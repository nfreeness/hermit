import assert from 'node:assert/strict';
import test from 'node:test';
import { createHubTailHarness } from './hub-tail-test-harness.js';

/**
 * Hidden connections are not active tail watchers: they do not count toward
 * tail watcher gating, receive no tail/skip frames, and consume no connection
 * data budget. The last visible watcher hiding exposes pending unread
 * immediately; becoming visible again re-confirms with ack + current tail.
 */
const harness = await createHubTailHarness({
  sessions: ['hidden-watcher', 'last-visible-hide', 'resume-tail', 'hidden-push'],
});
const { state, unreadTail, hub, readModel } = harness;
const CAPABILITIES = ['resync', 'frame_chunks', 'session_tail'];

test.after(async () => {
  await harness.close();
});

function clientState(message: { visible: boolean; sessionId?: string | null }): Record<string, unknown> {
  return {
    type: 'client_state',
    visible: message.visible,
    viewingOnly: false,
    sessionId: message.sessionId ?? null,
    capabilities: CAPABILITIES,
  };
}

test('hidden connections are not active watchers and receive no tail frames', async () => {
  const id = 'hidden-watcher';
  const hiddenClient = harness.addClient({ visible: false, watchIds: [id] });
  assert.equal(hub.tailWatcherCount(id), 0, 'a hidden watcher must not count');
  assert.ok(hiddenClient.state.watch);

  // With only a hidden watcher, a turn end takes the no-watcher path and
  // exposes unread immediately, without waiting for the ready deadline.
  await unreadTail.noteTurnEndUnread(id, {});
  assert.ok(state.getSessionState(id).unreadAt, 'unread must be exposed immediately');
  assert.equal(state.getSessionState(id).unreadPending, undefined);
  assert.equal(harness.tailMessages(hiddenClient.sent).length, 0);
  assert.equal(hiddenClient.closed, false);

  const tail = readModel.readModelTail(id);
  assert.ok(tail);
  const order = tail.contentOrder;
  const before = hub.tailStats();
  await hub.deliverExposure(id, { releaseOrder: order, forceSkip: true });
  await harness.pushWatchedTails([id]);
  assert.equal(harness.tailMessages(hiddenClient.sent).length, 0);
  assert.equal(hub.tailStats().framesSent, before.framesSent);
  assert.equal(hub.tailStats().skipsSent, before.skipsSent);
  assert.equal(hiddenClient.closed, false);
});

test('hiding the last visible watcher exposes pending unread immediately without frames', async () => {
  const id = 'last-visible-hide';
  const watcher = harness.addClient({ visible: true, watchIds: [id] });
  assert.equal(hub.tailWatcherCount(id), 1);
  const gate = harness.deferred();
  harness.setDeliverGate(gate);
  try {
    await unreadTail.noteTurnEndUnread(id, {});
    await harness.waitFor(() => Boolean(state.getSessionState(id).unreadPending));
    assert.equal(state.getSessionState(id).unreadAt, undefined);
    watcher.sent.length = 0;
    const started = Date.now();

    await watcher.deliver(clientState({ visible: false }));
    assert.equal(hub.tailWatcherCount(id), 0);
    await harness.waitFor(() => Boolean(state.getSessionState(id).unreadAt), 1500);
    assert.ok(Date.now() - started < 1000, 'unread must be exposed without waiting for the deadline');
    assert.equal(harness.tailMessages(watcher.sent).length, 0);
    assert.equal(state.getSessionState(id).unreadPending, undefined);
    assert.equal(watcher.closed, false);
  } finally {
    harness.setDeliverGate(null);
    gate.release();
  }
});

test('becoming visible again re-confirms the watch with ack and current tail', async () => {
  const id = 'resume-tail';
  const client = harness.addClient({ visible: false, watchIds: [id] });
  assert.ok(client.state.watch);
  // A pending reference parked while hidden must not carry over.
  client.state.watch.pending.set(id, { sessionId: id, createdAt: Date.now(), bytes: 64 });
  client.state.watch.pendingBytes = 64;

  await client.deliver(clientState({ visible: true }));
  await harness.waitFor(() => client.sent.some((frame) => frame.type === 'session_tail_ack'), 3000);
  await harness.waitFor(() => client.sent.some((frame) => frame.type === 'session_tail'), 3000);
  const ack = client.sent.find((frame) => frame.type === 'session_tail_ack') as {
    entries: Array<{ id: string; status: string }>;
  };
  assert.ok(ack.entries.some((entry) => entry.id === id));
  const tail = client.sent.find((frame) => frame.type === 'session_tail') as { sessionId: string };
  assert.equal(tail.sessionId, id);
  assert.equal(client.state.watch.pending.size, 0);
  assert.equal(client.closed, false);
});

test('a hidden connection gets no pushed or re-watched tails until visible again', async () => {
  const id = 'hidden-push';
  const client = harness.addClient({ visible: true, watchIds: [id] });
  await client.deliver(clientState({ visible: false }));
  assert.equal(hub.tailWatcherCount(id), 0);
  client.sent.length = 0;

  const tail = readModel.readModelTail(id);
  assert.ok(tail);
  const order = tail.contentOrder;
  await hub.deliverExposure(id, { releaseOrder: order, forceSkip: true });
  await harness.pushWatchedTails([id]);
  assert.equal(harness.tailMessages(client.sent).length, 0);
  assert.equal(client.closed, false);

  // A watch sent while hidden registers but produces no ack/tail frames.
  const reWatcher = harness.addClient({ visible: false });
  await reWatcher.deliver({ type: 'session_watch', ids: [id], acceptMetadataPartial: true });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(harness.tailMessages(reWatcher.sent).length, 0);
  assert.equal(reWatcher.closed, false);

  // Retaining the original watch across hide means becoming visible again
  // re-confirms it without a new session_watch.
  await client.deliver(clientState({ visible: true }));
  await harness.waitFor(() => client.sent.some((frame) => frame.type === 'session_tail_ack'), 3000);
  await harness.waitFor(() => client.sent.some((frame) => frame.type === 'session_tail'), 3000);
  assert.equal(client.closed, false);

  await reWatcher.deliver(clientState({ visible: true }));
  await harness.waitFor(() => reWatcher.sent.some((frame) => frame.type === 'session_tail_ack'), 3000);
  await harness.waitFor(() => reWatcher.sent.some((frame) => frame.type === 'session_tail'), 3000);
  assert.equal(reWatcher.closed, false);
});
