import assert from 'node:assert/strict';
import test from 'node:test';
import { createHubTailHarness, type FakeClient } from './hub-tail-test-harness.js';

/**
 * T10/T11/T15/T16: per-id bounded watch scheduling.
 *
 * One active slot per connection (viewing id) plus two background slots and
 * a bounded queue; same-id requests coalesce into one dirty rerun; priority
 * replaces a background run and invalidates the old token; busy results retry
 * at most three times before a budget skip; watch resends diff by id and
 * window/known changes; visibility restores active first per id.
 */
const SCHED_IDS = Array.from({ length: 60 }, (_, i) => `sched-${String(i).padStart(2, '0')}`);
const harness = await createHubTailHarness({
  sessions: [
    ...SCHED_IDS,
    'sched-evict-a',
    'sched-evict-b',
    'sched-dirty',
    'sched-busy',
    'sched-busy-hide',
    'sched-busy-drop',
    'sched-busy-remove',
    'sched-diff-a',
    'sched-diff-b',
    'sched-diff-c',
  ],
});
const { hub } = harness;
const CAPABILITIES = ['resync', 'frame_chunks', 'session_tail'];

interface WatchEntryLike {
  token: number;
  priority: boolean;
  retries: number;
  timer: NodeJS.Timeout | null;
  dirty: boolean;
}

interface WatchLike {
  window: { limit: number; maxBytes: number };
  inflight: Map<string, WatchEntryLike>;
  bgSlots: Set<number>;
  bgQueue: Array<{ id: string; reason: string }>;
  activeSlot: { id: string; token: number } | null;
  known: Map<string, { metaVersion?: string; contentOrder?: { epoch: string; ms: number; seq: number } }>;
  pending: Map<string, unknown>;
}

interface HubInternals {
  runWatchFetch: (
    ws: unknown,
    client: unknown,
    watch: unknown,
    id: string,
    entry: WatchEntryLike,
    reason: string,
  ) => Promise<void>;
  handleWatchFetchResult: (
    ws: unknown,
    client: unknown,
    watch: unknown,
    id: string,
    entry: WatchEntryLike,
    reason: string,
    generation: number,
    result: unknown,
  ) => void;
}

const internals = hub as unknown as HubInternals;
const originalRun = internals.runWatchFetch.bind(hub);

test.after(async () => {
  internals.runWatchFetch = originalRun;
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

function watchOf(client: FakeClient): WatchLike {
  const watch = client.state.watch as unknown as WatchLike | undefined;
  assert.ok(watch, 'client must have a watch');
  return watch;
}

function countType(client: FakeClient, type: string, sessionId?: string): number {
  return client.sent.filter(
    (frame) => frame.type === type && (sessionId === undefined || frame.sessionId === sessionId),
  ).length;
}

function ackEntries(client: FakeClient): Array<{ id: string; status: string; reason?: string }> {
  return client.sent
    .filter((frame) => frame.type === 'session_tail_ack')
    .flatMap((frame) => frame.entries as Array<{ id: string; status: string; reason?: string }>);
}

test('T15: 60-id watch keeps a slow background read from blocking the active id and bounds concurrency', async () => {
  const activeId = SCHED_IDS[SCHED_IDS.length - 1]!;
  const slowId = SCHED_IDS[1]!;
  const client = harness.addClient({ visible: true, viewing: activeId });
  const slowGate = harness.deferred();
  const calls: Array<{ id: string; reason: string; priority: boolean }> = [];
  let maxActive = 0;
  let maxBg = 0;
  let maxTotal = 0;
  let slowSeen = false;
  internals.runWatchFetch = async (ws, clientStateArg, watch, id, entry, reason) => {
    calls.push({ id, reason, priority: entry.priority });
    const inflight = (watch as WatchLike).inflight;
    let activeCount = 0;
    let bgCount = 0;
    for (const pending of inflight.values()) {
      if (pending.priority) activeCount += 1;
      else bgCount += 1;
    }
    maxActive = Math.max(maxActive, activeCount);
    maxBg = Math.max(maxBg, bgCount);
    maxTotal = Math.max(maxTotal, inflight.size);
    if (id === slowId && !entry.priority && !slowSeen) {
      slowSeen = true;
      await slowGate.promise;
    }
    await originalRun(ws, clientStateArg, watch, id, entry, reason);
  };
  try {
    await client.deliver({
      type: 'session_watch',
      ids: SCHED_IDS,
      acceptMetadataPartial: true,
      limit: 400,
      maxBytes: 384 * 1024,
    });
    await harness.waitFor(
      () => client.sent.some((frame) => frame.type === 'session_tail' && frame.sessionId === activeId),
      3000,
    );
    assert.equal(
      calls.find((call) => call.id === activeId)?.priority,
      true,
      'the viewing id runs on the active slot first',
    );
    assert.equal(slowSeen, true, 'a slow background read is in flight while active completes');
    assert.ok(maxActive <= 1, `active slot exceeded: ${maxActive}`);
    assert.ok(maxBg <= 2, `background slots exceeded: ${maxBg}`);
    assert.ok(maxTotal <= 3, `per-connection in-flight bound exceeded: ${maxTotal}`);

    slowGate.release();
    const watch = watchOf(client);
    await harness.waitFor(() => watch.inflight.size === 0 && watch.bgQueue.length === 0, 20_000);
    const delivered = new Set(
      client.sent.filter((frame) => frame.type === 'session_tail').map((frame) => frame.sessionId),
    );
    for (const id of SCHED_IDS) assert.ok(delivered.has(id), `missing tail for ${id}`);
    assert.ok(maxActive <= 1);
    assert.ok(maxBg <= 2);
    assert.ok(maxTotal <= 3);
    assert.equal(watch.window.limit, 400);
    assert.equal(watch.window.maxBytes, 384 * 1024);
  } finally {
    slowGate.release();
    internals.runWatchFetch = originalRun;
    harness.dropClient(client);
  }
});

test('T15/T14: a new active id invalidates the old active fetch and the stale result is discarded', async () => {
  const idA = 'sched-evict-a';
  const idB = 'sched-evict-b';
  const client = harness.addClient({ visible: true, viewing: idA, watchIds: [idA, idB] });
  const gateA = harness.deferred();
  const calls: Array<{ id: string; reason: string; priority: boolean }> = [];
  let gatedA = false;
  internals.runWatchFetch = async (ws, clientStateArg, watch, id, entry, reason) => {
    calls.push({ id, reason, priority: entry.priority });
    if (id === idA && entry.priority && !gatedA) {
      gatedA = true;
      await gateA.promise;
    }
    return originalRun(ws, clientStateArg, watch, id, entry, reason);
  };
  try {
    await harness.pushWatchedTails([idA, idB]);
    await harness.waitFor(() => gatedA, 2000);
    await harness.waitFor(() => countType(client, 'session_tail', idB) >= 1, 2000);
    assert.equal(countType(client, 'session_tail', idA), 0);

    await client.deliver(clientState({ visible: true, sessionId: idB }));
    await harness.waitFor(
      () =>
        calls.some((call) => call.id === idB && call.reason === 'active' && call.priority) &&
        countType(client, 'session_tail', idB) >= 2,
      2000,
    );
    assert.equal(countType(client, 'session_tail', idA), 0, 'old active must wait for its gate');

    gateA.release();
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(countType(client, 'session_tail', idA), 0, 'superseded active result must not be delivered');
    const watch = watchOf(client);
    await harness.waitFor(() => watch.inflight.size === 0, 2000);
    assert.equal(watch.activeSlot, null);
  } finally {
    gateA.release();
    internals.runWatchFetch = originalRun;
    harness.dropClient(client);
  }
});

test('T15: same-id pushes coalesce into one dirty rerun and never run concurrently', async () => {
  const id = 'sched-dirty';
  const client = harness.addClient({ visible: true, viewing: id, watchIds: [id] });
  const firstGate = harness.deferred();
  const calls: Array<{ id: string; reason: string; priority: boolean }> = [];
  let first = true;
  internals.runWatchFetch = async (ws, clientStateArg, watch, target, entry, reason) => {
    calls.push({ id: target, reason, priority: entry.priority });
    if (first) {
      first = false;
      await firstGate.promise;
    }
    await originalRun(ws, clientStateArg, watch, target, entry, reason);
  };
  try {
    await harness.pushWatchedTails([id]);
    await harness.waitFor(() => calls.length === 1, 2000);
    await harness.pushWatchedTails([id]);
    await harness.pushWatchedTails([id]);
    hub.notifySessionsChanged([id]);
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(calls.length, 1, 'dirty pushes must not start concurrent same-id reads');
    assert.equal(watchOf(client).inflight.get(id)?.dirty, true);

    firstGate.release();
    await harness.waitFor(() => calls.length === 2, 3000);
    const watch = watchOf(client);
    await harness.waitFor(() => watch.inflight.size === 0, 3000);
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(calls.length, 2, 'dirty rerun must coalesce to one pass');
  } finally {
    firstGate.release();
    internals.runWatchFetch = originalRun;
    harness.dropClient(client);
  }
});

test('T15: busy retries at most three times then sends budget skip tail-lane-busy', async () => {
  const id = 'sched-busy';
  const client = harness.addClient({ visible: true, viewing: id, watchIds: [id] });
  const attempts: Array<{ id: string; reason: string; priority: boolean; retries: number }> = [];
  internals.runWatchFetch = async (ws, clientStateArg, watch, target, entry, reason) => {
    attempts.push({ id: target, reason, priority: entry.priority, retries: entry.retries });
    const generation = (watch as { generation: number }).generation;
    internals.handleWatchFetchResult(ws, clientStateArg, watch, target, entry, reason, generation, {
      kind: 'busy',
    });
  };
  try {
    const beforeRetries = hub.tailStats().watchBusyRetries;
    await harness.pushWatchedTails([id]);
    await harness.waitFor(
      () => client.sent.some((frame) => frame.type === 'session_tail_skip' && frame.detail === 'tail-lane-busy'),
      3000,
    );
    assert.equal(attempts.length, 4, 'initial attempt plus three retries');
    assert.deepEqual(
      attempts.map((attempt) => attempt.retries),
      [0, 1, 2, 3],
    );
    assert.equal(attempts[0]?.reason, 'push');
    assert.ok(attempts.slice(1).every((attempt) => attempt.reason === 'retry'));
    assert.equal(hub.tailStats().watchBusyRetries - beforeRetries, 3);
    const skip = client.sent.find((frame) => frame.type === 'session_tail_skip');
    assert.equal(skip?.reason, 'budget');
    assert.equal(skip?.detail, 'tail-lane-busy');
    assert.equal(countType(client, 'session_tail'), 0);
    assert.ok(
      ackEntries(client).some((entry) => entry.id === id && entry.status === 'skipped' && entry.reason === 'budget'),
    );
  } finally {
    internals.runWatchFetch = originalRun;
    harness.dropClient(client);
  }
});

test('T15: hiding, dropping or unwatching clears a pending busy retry timer', async () => {
  const hideId = 'sched-busy-hide';
  const dropId = 'sched-busy-drop';
  const removeId = 'sched-busy-remove';
  const hideClient = harness.addClient({ visible: true, viewing: hideId, watchIds: [hideId] });
  const dropClient = harness.addClient({ visible: true, viewing: dropId, watchIds: [dropId] });
  const removeClient = harness.addClient({ visible: true, viewing: removeId, watchIds: [removeId] });
  const attempts = new Map<string, number>();
  internals.runWatchFetch = async (ws, clientStateArg, watch, target, entry, reason) => {
    attempts.set(target, (attempts.get(target) ?? 0) + 1);
    const generation = (watch as { generation: number }).generation;
    internals.handleWatchFetchResult(ws, clientStateArg, watch, target, entry, reason, generation, {
      kind: 'busy',
    });
  };
  try {
    await Promise.all([
      harness.pushWatchedTails([hideId]),
      harness.pushWatchedTails([dropId]),
      harness.pushWatchedTails([removeId]),
    ]);
    await harness.waitFor(
      () => attempts.get(hideId) === 1 && attempts.get(dropId) === 1 && attempts.get(removeId) === 1,
      2000,
    );

    await hideClient.deliver(clientState({ visible: false, sessionId: hideId }));
    harness.dropClient(dropClient);
    await removeClient.deliver({ type: 'session_watch', ids: [], acceptMetadataPartial: true });
    assert.equal(watchOf(hideClient).inflight.size, 0);
    assert.equal(watchOf(removeClient).inflight.size, 0);

    await new Promise((resolve) => setTimeout(resolve, 520));
    assert.equal(attempts.get(hideId), 1);
    assert.equal(attempts.get(dropId), 1);
    assert.equal(attempts.get(removeId), 1);
    assert.equal(countType(hideClient, 'session_tail_skip'), 0);
    assert.equal(countType(dropClient, 'session_tail_skip'), 0);
    assert.equal(countType(removeClient, 'session_tail_skip'), 0);
  } finally {
    internals.runWatchFetch = originalRun;
    harness.dropClient(hideClient);
    harness.dropClient(dropClient);
    harness.dropClient(removeClient);
  }
});

test('T16/T10/T11: watch resend diffs retained ids; active switching, known/window changes and visibility reorder per id', async () => {
  const idA = 'sched-diff-a';
  const idB = 'sched-diff-b';
  const idC = 'sched-diff-c';
  const client = harness.addClient({ visible: true, viewing: null });
  const calls: Array<{
    id: string;
    reason: string;
    priority: boolean;
    window: { limit: number; maxBytes: number };
  }> = [];
  internals.runWatchFetch = async (ws, clientStateArg, watch, id, entry, reason) => {
    const current = watch as { window: { limit: number; maxBytes: number } };
    calls.push({ id, reason, priority: entry.priority, window: { ...current.window } });
    return originalRun(ws, clientStateArg, watch, id, entry, reason);
  };
  const count = (id: string): number => calls.filter((call) => call.id === id).length;
  try {
    await client.deliver({ type: 'session_watch', ids: [idA, idB], acceptMetadataPartial: true });
    const watch = watchOf(client);
    await harness.waitFor(() => count(idA) === 1 && count(idB) === 1 && watch.inflight.size === 0, 3000);
    assert.deepEqual(watch.window, { limit: 80, maxBytes: 128 * 1024 });
    assert.deepEqual(
      calls.filter((call) => call.id === idA || call.id === idB).map((call) => call.window),
      [
        { limit: 80, maxBytes: 128 * 1024 },
        { limit: 80, maxBytes: 128 * 1024 },
      ],
    );

    // Adding C refreshes only C; retained A/B are not refetched.
    await client.deliver({ type: 'session_watch', ids: [idA, idB, idC], acceptMetadataPartial: true });
    await harness.waitFor(() => count(idC) === 1 && watch.inflight.size === 0, 3000);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(count(idA), 1);
    assert.equal(count(idB), 1);

    // Switching viewing inside the set triggers an active fetch for that id
    // only, without resending session_watch or refetching the others.
    await client.deliver(clientState({ visible: true, sessionId: idA }));
    await harness.waitFor(() => count(idA) === 2 && watch.inflight.size === 0, 3000);
    assert.deepEqual(calls.filter((call) => call.id === idA).at(-1), {
      id: idA,
      reason: 'active',
      priority: true,
      window: { limit: 80, maxBytes: 128 * 1024 },
    });
    assert.equal(count(idB), 1);
    assert.equal(count(idC), 1);

    await client.deliver(clientState({ visible: true, sessionId: idB }));
    await harness.waitFor(() => count(idB) === 2 && watch.inflight.size === 0, 3000);
    assert.equal(calls.filter((call) => call.id === idB).at(-1)?.reason, 'active');
    assert.equal(calls.filter((call) => call.id === idB).at(-1)?.priority, true);
    assert.equal(count(idA), 2);
    assert.equal(count(idC), 1);

    // Known change clears sent and refreshes only that id; removing C does not fetch.
    await client.deliver({
      type: 'session_watch',
      ids: [idA, idB],
      known: [{ id: idA, metaVersion: 'known-v2' }],
      acceptMetadataPartial: true,
    });
    await harness.waitFor(() => count(idA) === 3 && watch.inflight.size === 0, 3000);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(count(idB), 2);
    assert.equal(count(idC), 1);

    // A window change clears all sent keys and reschedules all retained ids,
    // active (viewing B) first.
    const beforeWindowChange = calls.length;
    await client.deliver({
      type: 'session_watch',
      ids: [idA, idB],
      known: [{ id: idA, metaVersion: 'known-v2' }],
      acceptMetadataPartial: true,
      limit: 200,
      maxBytes: 200 * 1024,
    });
    await harness.waitFor(() => count(idA) === 4 && count(idB) === 3 && watch.inflight.size === 0, 3000);
    const windowCalls = calls.slice(beforeWindowChange);
    assert.equal(windowCalls[0]?.id, idB);
    assert.equal(windowCalls[0]?.priority, true);
    assert.equal(windowCalls[0]?.reason, 'watch');
    assert.equal(windowCalls[1]?.id, idA);
    assert.equal(windowCalls[1]?.priority, false);
    assert.deepEqual(windowCalls[0]?.window, { limit: 200, maxBytes: 200 * 1024 });
    assert.deepEqual(windowCalls[1]?.window, { limit: 200, maxBytes: 200 * 1024 });

    // Visibility restore reschedules every watched id active first.
    await client.deliver(clientState({ visible: false, sessionId: idB }));
    const beforeVisible = calls.length;
    await client.deliver(clientState({ visible: true, sessionId: idB }));
    await harness.waitFor(() => calls.length === beforeVisible + 2 && watch.inflight.size === 0, 3000);
    const visibleCalls = calls.slice(beforeVisible);
    assert.equal(visibleCalls[0]?.id, idB);
    assert.equal(visibleCalls[0]?.priority, true);
    assert.equal(visibleCalls[0]?.reason, 'visible');
    assert.equal(visibleCalls[1]?.id, idA);
    assert.equal(visibleCalls[1]?.priority, false);
    assert.equal(visibleCalls[1]?.reason, 'visible');
    assert.deepEqual(visibleCalls[0]?.window, { limit: 200, maxBytes: 200 * 1024 });
    assert.deepEqual(visibleCalls[1]?.window, { limit: 200, maxBytes: 200 * 1024 });
    assert.equal(count(idB), 4);
    assert.equal(count(idA), 5);
  } finally {
    internals.runWatchFetch = originalRun;
    harness.dropClient(client);
  }
});

test('T17: empty sessions_changed ids refresh list/state only and never re-push watched tails', async () => {
  const id = SCHED_IDS[0]!;
  const client = harness.addClient({ visible: true, viewing: id, watchIds: [id] });
  const calls: string[] = [];
  internals.runWatchFetch = async (ws, clientStateArg, watch, target, entry, reason) => {
    calls.push(target);
    await originalRun(ws, clientStateArg, watch, target, entry, reason);
  };
  try {
    await client.deliver({
      type: 'session_watch',
      ids: [id],
      acceptMetadataPartial: true,
      limit: 400,
      maxBytes: 384 * 1024,
    });
    await harness.waitFor(
      () => client.sent.some((frame) => frame.type === 'session_tail' && frame.sessionId === id),
      5000,
    );
    await harness.waitFor(() => watchOf(client).inflight.size === 0, 5000);
    const callsBefore = calls.length;
    const tailsBefore = countType(client, 'session_tail', id);
    const acksBefore = countType(client, 'session_tail_ack');

    hub.notifySessionsChanged([]);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const listFrame = client.sent.filter((frame) => frame.type === 'sessions_changed').at(-1);
    assert.deepEqual(listFrame?.ids, [], 'empty ids carry the list/state-only signal');
    assert.equal(calls.length, callsBefore, 'an empty signal must not fetch watched tails');
    assert.equal(countType(client, 'session_tail', id), tailsBefore, 'an empty signal must not re-push frames');
    assert.equal(countType(client, 'session_tail_ack'), acksBefore, 'an empty signal must not re-push acks');

    await harness.pushWatchedTails([]);
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(calls.length, callsBefore, 'an empty push list must not fall back to every watch');
  } finally {
    internals.runWatchFetch = originalRun;
    harness.dropClient(client);
  }
});
