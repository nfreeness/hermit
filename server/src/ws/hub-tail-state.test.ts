import assert from 'node:assert/strict';
import test from 'node:test';
import { createHubTailHarness, type FakeClient } from './hub-tail-test-harness.js';

const TAIL_CONN_DATA_LIMIT_BYTES = 1024 * 1024;
const TAIL_FRAME_MAX_BYTES = 768 * 1024;

/**
 * Dynamic session_tail_state delivery: only negotiated, visible watchers get
 * state frames; delivery shares the connection's 1 MiB tail data budget,
 * dedupes by fingerprint + per-session state order, parks without recording
 * sent state, expires after 5s and stays out of the tail control/ack path.
 */
const harness = await createHubTailHarness({ sessions: ['state-a', 'state-b'] });
const { hub, state } = harness;
const CAPABILITIES = ['resync', 'frame_chunks', 'session_tail'];
const ID_A = 'state-a';
const ID_B = 'state-b';

test.after(async () => {
  await harness.close();
});

function stateFrames(client: FakeClient, id?: string): Array<Record<string, unknown>> {
  return client.sent.filter(
    (frame) => frame.type === 'session_tail_state' && (id === undefined || frame.sessionId === id),
  );
}

test('state frames go only to visible clients that negotiated session_tail and watch the session', async () => {
  const capable = harness.addClient({ visible: true, capabilities: CAPABILITIES, watchIds: [ID_A] });
  const legacy = harness.addClient({ visible: true, capabilities: ['resync'], watchIds: [ID_A] });
  const noWatch = harness.addClient({ visible: true, capabilities: CAPABILITIES });
  try {
    hub.notifySessionStateChanged([ID_A]);
    await harness.waitFor(() => stateFrames(capable, ID_A).length > 0, 2000);
    await new Promise((resolve) => setTimeout(resolve, 180));
    assert.equal(stateFrames(legacy, ID_A).length, 0);
    assert.equal(stateFrames(noWatch, ID_A).length, 0);
    const frame = stateFrames(capable, ID_A)[0]!;
    assert.equal(frame.type, 'session_tail_state');
    assert.equal(frame.sessionId, ID_A);
    assert.equal(typeof frame.metaVersion, 'string');
    assert.equal(typeof frame.tasksComplete, 'boolean');
    assert.equal((frame.summary as { id?: string }).id, ID_A);
    assert.equal(frame.stateOrder !== undefined, true);
  } finally {
    harness.dropClient(capable);
    harness.dropClient(legacy);
    harness.dropClient(noWatch);
  }
});

test('dedupe by fingerprint skips unchanged payloads and emits a new frame after state changes', async () => {
  const client = harness.addClient({ visible: true, capabilities: CAPABILITIES, watchIds: [ID_A] });
  try {
    await state.setPinned(ID_A, false);
    hub.notifySessionStateChanged([ID_A]);
    await harness.waitFor(() => stateFrames(client, ID_A).length === 1, 2000);
    const firstOrder = stateFrames(client, ID_A)[0]!.stateOrder as { ms: number; seq: number };

    hub.notifySessionStateChanged([ID_A]);
    await new Promise((resolve) => setTimeout(resolve, 220));
    assert.equal(stateFrames(client, ID_A).length, 1, 'same fingerprint/order must be suppressed');

    await state.setPinned(ID_A, true);
    hub.notifySessionStateChanged([ID_A]);
    await harness.waitFor(() => stateFrames(client, ID_A).length === 2, 2000);
    const second = stateFrames(client, ID_A)[1]!;
    assert.equal(typeof (second.summary as { pinnedAt?: unknown }).pinnedAt, 'string');
    const secondOrder = second.stateOrder as { ms: number; seq: number };
    assert.ok(
      secondOrder.ms > firstOrder.ms || (secondOrder.ms === firstOrder.ms && secondOrder.seq > firstOrder.seq),
      'state order must advance',
    );

    await state.setPinned(ID_A, false);
    hub.notifySessionStateChanged([ID_A]);
    await harness.waitFor(() => stateFrames(client, ID_A).length === 3, 2000);
    assert.equal('pinnedAt' in (stateFrames(client, ID_A)[2]!.summary as Record<string, unknown>), false);
  } finally {
    harness.dropClient(client);
  }
});

test('per-session state tracks independently and out-of-order cross-session completion cannot suppress delivery', async () => {
  const client = harness.addClient({ visible: true, capabilities: CAPABILITIES, watchIds: [ID_A, ID_B] });
  const hubAny = hub as unknown as {
    resolveStateFrame: (id: string, stillValid: () => boolean) => Promise<unknown>;
  };
  const original = hubAny.resolveStateFrame.bind(hub);
  hubAny.resolveStateFrame = async (id, stillValid) => {
    if (id === ID_A) await new Promise((resolve) => setTimeout(resolve, 80));
    return original(id, stillValid);
  };
  try {
    await state.setPinned(ID_A, true);
    await state.setPinned(ID_B, true);
    hub.notifySessionStateChanged([ID_A, ID_B]);
    await harness.waitFor(() => stateFrames(client).length === 2, 3000);
    const frames = stateFrames(client);
    assert.equal(frames[0]!.sessionId, ID_B, 'the faster session delivers first');
    assert.equal(frames[1]!.sessionId, ID_A);
    assert.equal(typeof (frames[0]!.summary as { pinnedAt?: unknown }).pinnedAt, 'string');
    assert.equal(typeof (frames[1]!.summary as { pinnedAt?: unknown }).pinnedAt, 'string');

    // B's later change does not need A to advance and vice versa.
    await state.setUnread(ID_B, true, {
      contentOrder: frames[0]!.contentOrder as { epoch: string; ms: number; seq: number },
      unreadEpoch: (frames[0]!.contentOrder as { epoch: string }).epoch,
    });
    hub.notifySessionStateChanged([ID_B]);
    await harness.waitFor(() => stateFrames(client, ID_B).length === 2, 2000);
    assert.equal(stateFrames(client, ID_A).length, 1);
  } finally {
    hubAny.resolveStateFrame = original;
    await state.setUnread(ID_B, false);
    await state.setPinned(ID_A, false);
    await state.setPinned(ID_B, false);
    harness.dropClient(client);
  }
});

test('enqueue failure does not commit sentStates, so the same payload can be sent later', async () => {
  const client = harness.addClient({ visible: true, capabilities: CAPABILITIES, watchIds: [ID_A] });
  const target = client.state as unknown as {
    outbound?: { isClosed: boolean; enqueue: () => boolean; stats: () => { queuedBytes: number } };
  };
  const previous = target.outbound;
  try {
    target.outbound = { isClosed: true, enqueue: () => false, stats: () => ({ queuedBytes: 0 }) };
    hub.notifySessionStateChanged([ID_A]);
    await new Promise((resolve) => setTimeout(resolve, 220));
    assert.equal(stateFrames(client, ID_A).length, 0);
    assert.equal(client.state.watch?.sentStates.size, 0);
    assert.equal(client.state.watch?.pendingStates.size, 0);

    target.outbound = previous;
    hub.notifySessionStateChanged([ID_A]);
    await harness.waitFor(() => stateFrames(client, ID_A).length === 1, 2000);
  } finally {
    target.outbound = previous;
    harness.dropClient(client);
  }
});

test('connection budget parks a state reference without sentState and flushes after budget frees', async () => {
  const client = harness.addClient({ visible: true, capabilities: CAPABILITIES, watchIds: [ID_A] });
  try {
    client.ws.bufferedAmount = TAIL_CONN_DATA_LIMIT_BYTES;
    hub.notifySessionStateChanged([ID_A]);
    await harness.waitFor(() => (client.state.watch?.pendingStates.size ?? 0) === 1, 2000);
    await new Promise((resolve) => setTimeout(resolve, 220));
    assert.equal(stateFrames(client, ID_A).length, 0, 'no frame while budget is full');
    assert.equal(client.state.watch?.sentStates.size, 0);

    client.ws.bufferedAmount = 0;
    await harness.waitFor(() => stateFrames(client, ID_A).length === 1, 2000);
    assert.equal(client.state.watch?.pendingStates.size, 0);
    assert.equal(client.state.watch?.sentStates.has(ID_A), true);
  } finally {
    harness.dropClient(client);
  }
});

test('parked state expires after 5s and is dropped without delivery', async () => {
  const client = harness.addClient({ visible: true, capabilities: CAPABILITIES, watchIds: [ID_A] });
  const before = hub.tailStats().statePendingExpired;
  try {
    client.ws.bufferedAmount = TAIL_CONN_DATA_LIMIT_BYTES;
    hub.notifySessionStateChanged([ID_A]);
    await harness.waitFor(() => (client.state.watch?.pendingStates.size ?? 0) === 1, 2000);
    await harness.waitFor(() => hub.tailStats().statePendingExpired > before, 6500);
    assert.equal(client.state.watch?.pendingStates.size, 0);
    assert.equal(stateFrames(client, ID_A).length, 0);
  } finally {
    harness.dropClient(client);
  }
});

test('hidden clients receive no state frames or parked refs; becoming visible rebuilds and sends again', async () => {
  const client = harness.addClient({ visible: false, capabilities: CAPABILITIES, watchIds: [ID_A] });
  try {
    hub.notifySessionStateChanged([ID_A]);
    await new Promise((resolve) => setTimeout(resolve, 220));
    assert.equal(stateFrames(client, ID_A).length, 0);
    assert.equal(client.state.watch?.pendingStates.size, 0);
    assert.equal(client.state.watch?.sentStates.size, 0);

    await client.deliver({
      type: 'client_state',
      visible: true,
      viewingOnly: true,
      sessionId: ID_A,
      capabilities: CAPABILITIES,
    });
    await harness.waitFor(() => stateFrames(client, ID_A).length > 0, 2000);
    assert.equal(client.state.watch?.pendingStates.size, 0);
  } finally {
    harness.dropClient(client);
  }
});

test('state frames do not consume tail control, ack/skip or exposure paths and oversized bases are skipped', async () => {
  const client = harness.addClient({ visible: true, capabilities: CAPABILITIES, watchIds: [ID_A] });
  try {
    const before = hub.tailStats();
    const deliverCallsBefore = harness.deliverCalls.length;
    hub.notifySessionStateChanged([ID_A]);
    await harness.waitFor(() => stateFrames(client, ID_A).length === 1, 2000);
    const after = hub.tailStats();
    assert.equal(after.controlFrames, before.controlFrames);
    assert.equal(after.skipsSent, before.skipsSent);
    assert.equal(after.framesSent, before.framesSent);
    assert.equal(after.stateFramesSent, before.stateFramesSent + 1);
    assert.ok(after.stateFrameBytes > before.stateFrameBytes);
    assert.equal(harness.deliverCalls.length, deliverCallsBefore);
    assert.equal(
      client.sent.some((frame) => frame.type === 'session_tail_ack' || frame.type === 'session_tail_skip'),
      false,
    );

    const hubAny = hub as unknown as {
      resolveStateFrame: (id: string, stillValid: () => boolean) => Promise<unknown>;
    };
    const original = hubAny.resolveStateFrame.bind(hub);
    const skippedBefore = hub.tailStats().statePendingSkipped;
    hubAny.resolveStateFrame = async () => ({ kind: 'oversized', bytes: TAIL_FRAME_MAX_BYTES + 1 });
    try {
      hub.notifySessionStateChanged([ID_A]);
      await harness.waitFor(() => hub.tailStats().statePendingSkipped === skippedBefore + 1, 2000);
      assert.equal(stateFrames(client, ID_A).length, 1);
      assert.equal(client.state.watch?.pendingStates.has(ID_A), false);
    } finally {
      hubAny.resolveStateFrame = original;
    }
  } finally {
    harness.dropClient(client);
  }
});

test('replacing a watch clears per-watch sent/pending state and the rebuilt watch still receives the same payload', async () => {
  const client = harness.addClient({ visible: true, capabilities: CAPABILITIES, watchIds: [ID_A] });
  try {
    hub.notifySessionStateChanged([ID_A]);
    await harness.waitFor(() => stateFrames(client, ID_A).length === 1, 2000);
    await client.deliver({ type: 'session_watch', ids: [ID_A], acceptMetadataPartial: true });
    await harness.waitFor(() => stateFrames(client, ID_A).length >= 2, 2000);
    assert.equal(client.state.watch?.pendingStates.size, 0);
  } finally {
    harness.dropClient(client);
  }
});

test('parked tail retries on the flush timer and releases pending states after budget recovery', async () => {
  const client = harness.addClient({ visible: true, capabilities: CAPABILITIES, watchIds: [ID_A] });
  try {
    client.ws.bufferedAmount = TAIL_CONN_DATA_LIMIT_BYTES;
    await harness.pushWatchedTails([ID_A]);
    const watch = client.state.watch;
    assert.ok(watch);
    await harness.waitFor(() => watch.pending.has(ID_A), 2000);
    assert.equal(watch.pending.has(ID_A), true, 'tail should park while the budget is full');

    hub.notifySessionStateChanged([ID_A]);
    await harness.waitFor(() => watch.pendingStates.has(ID_A), 1500);
    assert.equal(watch.pending.has(ID_A), true);
    assert.equal(
      client.sent.filter((frame) => frame.type === 'session_tail' || frame.type === 'session_tail_skip').length,
      0,
    );
    assert.equal(stateFrames(client, ID_A).length, 0);

    // Let the first 150ms flush run while the budget is still exhausted.
    await new Promise((resolve) => setTimeout(resolve, 260));
    assert.equal(watch.pending.has(ID_A), true);
    assert.equal(watch.pendingStates.has(ID_A), true);
    assert.equal(
      client.sent.filter((frame) => frame.type === 'session_tail' || frame.type === 'session_tail_skip').length,
      0,
    );
    assert.equal(stateFrames(client, ID_A).length, 0);
    assert.notEqual(watch.flushTimer, null, 'flush must keep a retry timer while refs remain pending');

    // Budget recovers without a new session event: the retry timer must send
    // the parked tail first, then the state parked behind it.
    client.ws.bufferedAmount = 0;
    await harness.waitFor(
      () =>
        watch.pending.size === 0 &&
        watch.pendingStates.size === 0 &&
        client.sent.some((frame) => frame.type === 'session_tail' && frame.sessionId === ID_A) &&
        stateFrames(client, ID_A).length > 0,
      900,
    );
    const tailIndex = client.sent.findIndex((frame) => frame.type === 'session_tail' && frame.sessionId === ID_A);
    const stateIndex = client.sent.findIndex(
      (frame) => frame.type === 'session_tail_state' && frame.sessionId === ID_A,
    );
    assert.ok(tailIndex >= 0 && stateIndex > tailIndex, 'parked tail must still be sent before the state');
    assert.equal(watch.flushTimer, null);
  } finally {
    harness.dropClient(client);
  }
});
