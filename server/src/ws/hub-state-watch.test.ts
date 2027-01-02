import assert from 'node:assert/strict';
import test from 'node:test';
import { SESSION_STATE_WATCH_MAX } from '@hermit/protocol';
import { createHubTailHarness, type FakeClient } from './hub-tail-test-harness.js';
import { markStateGap } from '../transcript/state-gaps.js';

/**
 * Independent state-plane subscription (`session_state_watch`): capability
 * gating, ack/truncation at the fixed cap, state frames assembled without the
 * content tail projection (including missing-base `stateStale` degradation),
 * and explicit one-shot `stateGap`.
 */
const harness = await createHubTailHarness({ sessions: ['sw-a', 'sw-b'] });
const { hub, state } = harness;
const STATE_CAP = 'session_state_watch';
const LEGACY_CAPS = ['resync', 'frame_chunks', 'session_tail'];
const ID_A = 'sw-a';
const ID_B = 'sw-b';

test.after(async () => {
  await harness.close();
});

function stateFrames(client: FakeClient, id?: string): Array<Record<string, unknown>> {
  return client.sent.filter(
    (frame) => frame.type === 'session_tail_state' && (id === undefined || frame.sessionId === id),
  );
}

function acks(client: FakeClient): Array<Record<string, unknown>> {
  return client.sent.filter((frame) => frame.type === 'session_state_watch_ack');
}

test('state watch ack subscribes capped ids and reports overflow as truncated', async () => {
  const client = harness.addClient({ visible: true, capabilities: [...LEGACY_CAPS, STATE_CAP] });
  try {
    const ids = Array.from({ length: SESSION_STATE_WATCH_MAX + 1 }, (_, i) => `overflow-${i}`);
    await client.deliver({ type: 'session_state_watch', ids });
    const ack = acks(client)[0];
    assert.ok(ack);
    assert.equal((ack.subscribed as string[]).length, SESSION_STATE_WATCH_MAX);
    assert.deepEqual(ack.truncated, [`overflow-${SESSION_STATE_WATCH_MAX}`]);
    assert.equal((ack.subscribed as string[]).includes('overflow-0'), true);

    // max clamps below the constant and still splits the overflow.
    await client.deliver({ type: 'session_state_watch', ids: ['sw-a', 'sw-b', 'sw-c'], max: 2 });
    const second = acks(client)[1];
    assert.ok(second);
    assert.deepEqual(second.subscribed, ['sw-a', 'sw-b']);
    assert.deepEqual(second.truncated, ['sw-c']);
  } finally {
    harness.dropClient(client);
  }
});

test('state watch frames omit content versions and keep optional turnState shape', async () => {
  const client = harness.addClient({ visible: true, capabilities: [...LEGACY_CAPS, STATE_CAP] });
  try {
    await client.deliver({ type: 'session_state_watch', ids: [ID_A] });
    await state.setPinned(ID_A, true);
    hub.notifySessionStateChanged([ID_A]);
    await harness.waitFor(() => stateFrames(client, ID_A).length > 0, 2000);
    const frame = stateFrames(client, ID_A)[0]!;
    assert.equal(frame.type, 'session_tail_state');
    assert.equal(frame.sessionId, ID_A);
    assert.equal(typeof frame.stateOrder, 'object');
    assert.equal(typeof frame.tasksComplete, 'boolean');
    assert.equal((frame.summary as { id?: string }).id, ID_A);
    assert.equal((frame.summary as { pinnedAt?: unknown }).pinnedAt !== undefined, true);
    assert.equal('metaVersion' in frame, false, 'state watch frame does not depend on content metadata');
    assert.equal('contentOrder' in frame, false, 'state watch frame does not depend on content order');
  } finally {
    await state.setPinned(ID_A, false);
    harness.dropClient(client);
  }
});

test('a missing summary base still pushes a stale minimal state frame', async () => {
  const client = harness.addClient({ visible: true, capabilities: [...LEGACY_CAPS, STATE_CAP] });
  const ghost = 'ghost-state-session';
  try {
    await client.deliver({ type: 'session_state_watch', ids: [ghost] });
    hub.notifySessionStateChanged([ghost]);
    await harness.waitFor(() => stateFrames(client, ghost).length > 0, 2000);
    const frame = stateFrames(client, ghost)[0]!;
    assert.equal(frame.stateStale, true);
    assert.equal('summary' in frame, false);
    assert.equal(frame.tasksComplete, false);
    assert.equal(typeof frame.stateOrder, 'object');
  } finally {
    harness.dropClient(client);
  }
});

test('explicit stateGap is delivered once and cleared after send', async () => {
  const client = harness.addClient({ visible: true, capabilities: [...LEGACY_CAPS, STATE_CAP] });
  try {
    await client.deliver({ type: 'session_state_watch', ids: [ID_A] });
    await state.setPinned(ID_A, true);
    hub.notifySessionStateChanged([ID_A]);
    await harness.waitFor(() => stateFrames(client, ID_A).length >= 1, 2000);
    assert.equal(stateFrames(client, ID_A).at(-1)?.stateGap, undefined);

    markStateGap(ID_A);
    await state.setPinned(ID_A, false);
    hub.notifySessionStateChanged([ID_A]);
    await harness.waitFor(() => stateFrames(client, ID_A).length >= 2, 2000);
    assert.equal(stateFrames(client, ID_A).at(-1)?.stateGap, true);

    await state.setPinned(ID_A, true);
    hub.notifySessionStateChanged([ID_A]);
    await harness.waitFor(() => stateFrames(client, ID_A).length >= 3, 2000);
    assert.equal(stateFrames(client, ID_A).at(-1)?.stateGap, undefined);
  } finally {
    await state.setPinned(ID_A, false);
    harness.dropClient(client);
  }
});

test('legacy tail-watch clients keep the old required-version state frame shape', async () => {
  const legacy = harness.addClient({ visible: true, capabilities: LEGACY_CAPS, watchIds: [ID_B] });
  const modern = harness.addClient({ visible: true, capabilities: [...LEGACY_CAPS, STATE_CAP] });
  try {
    await modern.deliver({ type: 'session_state_watch', ids: [ID_B] });
    hub.notifySessionStateChanged([ID_B]);
    await harness.waitFor(() => stateFrames(legacy, ID_B).length > 0 && stateFrames(modern, ID_B).length > 0, 3000);
    const oldFrame = stateFrames(legacy, ID_B)[0]!;
    assert.equal(typeof oldFrame.metaVersion, 'string');
    assert.equal(typeof oldFrame.contentOrder, 'object');
    assert.equal(typeof oldFrame.tasksComplete, 'boolean');
    assert.equal('turnState' in oldFrame, false, 'legacy tail-watch frames never carry state-plane fields');
    assert.equal('stateGap' in oldFrame, false);
    assert.equal('stateStale' in oldFrame, false);
    const newFrame = stateFrames(modern, ID_B)[0]!;
    assert.equal('metaVersion' in newFrame, false);
    assert.equal('contentOrder' in newFrame, false);
  } finally {
    harness.dropClient(legacy);
    harness.dropClient(modern);
  }
});

test('a client without the capability cannot subscribe to the state plane', async () => {
  const legacy = harness.addClient({ visible: true, capabilities: LEGACY_CAPS });
  try {
    await legacy.deliver({ type: 'session_state_watch', ids: [ID_A] });
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(acks(legacy).length, 0);
    assert.equal((legacy.state as unknown as { stateWatch?: unknown }).stateWatch, undefined);
  } finally {
    harness.dropClient(legacy);
  }
});
