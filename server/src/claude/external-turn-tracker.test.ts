import assert from 'node:assert/strict';
import test from 'node:test';
import { ExternalTurnTracker, classifyWaiting } from './external-turn-tracker.js';
import type { SessionPulse, TurnEndPulse } from './parser.js';
import type { ExternalSession } from './session-registry.js';

const NOW = Date.parse('2026-01-01T00:00:00.000Z');
const AT = new Date(NOW + 1_000).toISOString();

function row(id: string, patch: Partial<ExternalSession> = {}): ExternalSession {
  return {
    sessionId: id,
    cwd: '/tmp/project',
    pid: 123,
    status: 'idle',
    entrypoint: 'cli',
    source: 'terminal',
    busy: false,
    held: false,
    waitingFor: null,
    alive: true,
    startedAt: null,
    updatedAt: 100,
    statusUpdatedAt: 100,
    hasTty: null,
    interactiveByTty: false,
    ...patch,
  };
}

function end(patch: Partial<TurnEndPulse> = {}): TurnEndPulse {
  return {
    key: 'turn-1',
    at: AT,
    durationMs: 1_000,
    pendingAgents: 0,
    pendingWorkflows: 0,
    open: false,
    aborted: false,
    hadContent: true,
    entrypoint: 'cli',
    ...patch,
  };
}

function pulse(count: number, lastTurnEnd: TurnEndPulse | null = null): SessionPulse {
  return {
    messageCount: count,
    interrupted: false,
    turnHadContent: false,
    lastActivityAt: null,
    lastTurnEnd,
    turnEnded: false,
  };
}

function makeTracker(
  options: {
    startup?: ExternalSession[];
    visible?: boolean;
    unread?: boolean;
    waitingAck?: string;
    failWrites?: number;
    localRunning?: boolean;
  } = {},
) {
  const externals = new Map((options.startup ?? []).map((value) => [value.sessionId, value]));
  let currentPulse: SessionPulse | null = pulse(0);
  let now = NOW;
  let failures = options.failWrites ?? 0;
  let localRunning = options.localRunning === true;
  const writes: boolean[] = [];
  const broadcasts: unknown[] = [];
  const tracker = new ExternalTurnTracker({
    externalSessions: () => externals,
    externalSessionsFresh: () => externals,
    isLocalRunning: () => localRunning,
    readPulse: async () => currentPulse,
    hasVisibleViewer: () => options.visible === true,
    getSessionState: () => ({
      ...(options.unread ? { unreadAt: '2025-01-01T00:00:00.000Z' } : {}),
      ...(options.waitingAck ? { waitingAck: options.waitingAck } : {}),
    }),
    setUnread: async (_id, value) => {
      if (failures > 0) {
        failures -= 1;
        throw new Error('lock timeout');
      }
      writes.push(value);
    },
    notifyReadModel: () => undefined,
    broadcast: (message) => {
      broadcasts.push(message);
    },
    now: () => now,
  });
  return {
    tracker,
    externals,
    writes,
    broadcasts,
    setPulse: (value: SessionPulse | null) => {
      currentPulse = value;
    },
    setNow: (value: number) => {
      now = value;
    },
    setLocalRunning: (value: boolean) => {
      localRunning = value;
    },
  };
}

test('a turn that existed before the server started is not replayed', async () => {
  const harness = makeTracker({ startup: [row('s1')] });
  harness.setPulse(pulse(2, end({ at: new Date(NOW - 60_000).toISOString() })));
  await harness.tracker.onProjectFlush(['s1'], harness.externals);
  assert.deepEqual(harness.writes, []);
  assert.deepEqual(harness.broadcasts, []);
  harness.tracker.shutdown();
});

test('a new external turn that ends while the user is away is marked and notified', async () => {
  const harness = makeTracker();
  harness.externals.set('s1', row('s1'));
  harness.setPulse(pulse(3, end()));
  await harness.tracker.onProjectFlush(['s1'], harness.externals);
  assert.deepEqual(harness.writes, [true]);
  assert.equal(harness.broadcasts.length, 1);
  const message = harness.broadcasts[0] as { type: string; kind: string; key: string };
  assert.equal(message.type, 'session_attention');
  assert.equal(message.kind, 'done');
  assert.equal(message.key, 'done:turn-1');
  harness.tracker.shutdown();
});

test('a busy turn is held until the registry leaves busy', async () => {
  const harness = makeTracker();
  harness.externals.set('s1', row('s1', { status: 'busy', busy: true, held: true }));
  harness.setPulse(pulse(2));
  await harness.tracker.onRegistryChange();
  assert.deepEqual(harness.broadcasts, []);

  // The CLI wrote its terminal row but still owns background work.
  harness.setPulse(pulse(4, end({ pendingAgents: 1, open: true })));
  await harness.tracker.onRegistryChange();
  assert.deepEqual(harness.broadcasts, []);

  harness.externals.set('s1', row('s1'));
  await harness.tracker.onRegistryChange();
  assert.equal(harness.broadcasts.length, 1);
  assert.deepEqual(harness.writes, [true]);
  harness.tracker.shutdown();
});

test('a process that vanished with background work still open is not a completion', async () => {
  const harness = makeTracker();
  harness.externals.set('s1', row('s1', { status: 'busy', busy: true, held: true }));
  harness.setPulse(pulse(2));
  await harness.tracker.onRegistryChange();
  harness.setPulse(pulse(4, end({ pendingAgents: 1, open: true })));
  await harness.tracker.onRegistryChange();

  harness.externals.delete('s1');
  await harness.tracker.onRegistryChange();
  assert.deepEqual(harness.broadcasts, []);
  assert.deepEqual(harness.writes, []);
  harness.tracker.shutdown();
});

test('an aborted or empty turn is never reported', async () => {
  const harness = makeTracker();
  harness.externals.set('s1', row('s1'));
  harness.setPulse(pulse(3, end({ aborted: true })));
  await harness.tracker.onProjectFlush(['s1'], harness.externals);
  assert.deepEqual(harness.broadcasts, []);

  harness.setPulse(pulse(4, end({ key: 'turn-2', hadContent: false })));
  await harness.tracker.onProjectFlush(['s1'], harness.externals);
  assert.deepEqual(harness.broadcasts, []);
  harness.tracker.shutdown();
});

test('a visible viewer suppresses the mark', async () => {
  const harness = makeTracker({ visible: true });
  harness.externals.set('s1', row('s1'));
  harness.setPulse(pulse(3, end()));
  await harness.tracker.onProjectFlush(['s1'], harness.externals);
  assert.deepEqual(harness.writes, []);
  assert.deepEqual(harness.broadcasts, []);
  harness.tracker.shutdown();
});

test('an already-unread session still notifies so the toast is replaced', async () => {
  const harness = makeTracker({ unread: true });
  harness.externals.set('s1', row('s1'));
  harness.setPulse(pulse(3, end()));
  await harness.tracker.onProjectFlush(['s1'], harness.externals);
  assert.deepEqual(harness.writes, []);
  assert.equal(harness.broadcasts.length, 1);
  harness.tracker.shutdown();
});

test('a registry fallback reports growth only when the row is still idle', async () => {
  const harness = makeTracker();
  harness.externals.set('s1', row('s1', { status: 'busy', busy: true, held: true }));
  harness.setPulse(pulse(2));
  await harness.tracker.onRegistryChange();

  // No turn_duration: only the live idle row proves the CLI came back.
  harness.externals.set('s1', row('s1'));
  harness.setPulse({ ...pulse(4), turnHadContent: true, lastActivityAt: AT });
  harness.setNow(NOW + 3_000);
  await harness.tracker.onRegistryChange();
  assert.equal(harness.broadcasts.length, 1);
  assert.match((harness.broadcasts[0] as { key: string }).key, /^done:registry:s1:4$/);
  harness.tracker.shutdown();
});

test('an interrupted fallback turn is not a completion', async () => {
  const harness = makeTracker();
  harness.externals.set('s1', row('s1', { status: 'busy', busy: true, held: true }));
  harness.setPulse(pulse(2));
  await harness.tracker.onRegistryChange();
  harness.externals.set('s1', row('s1'));
  harness.setPulse({
    messageCount: 4,
    interrupted: true,
    turnHadContent: true,
    lastActivityAt: null,
    lastTurnEnd: null,
    turnEnded: false,
  });
  await harness.tracker.onRegistryChange();
  assert.deepEqual(harness.broadcasts, []);
  harness.tracker.shutdown();
});

test('a one-shot process that never appeared in the registry can still report', async () => {
  const harness = makeTracker();
  harness.setPulse(pulse(2, end()));
  await harness.tracker.onProjectFlush(['s1'], harness.externals);
  assert.equal(harness.broadcasts.length, 1);
  harness.tracker.shutdown();
});

test('a one-shot SDK row is not mistaken for an interactive completion', async () => {
  const harness = makeTracker();
  harness.setPulse(pulse(2, end({ entrypoint: 'sdk-cli' })));
  await harness.tracker.onProjectFlush(['s1'], harness.externals);
  assert.deepEqual(harness.broadcasts, []);
  harness.tracker.shutdown();
});

test('waiting is delayed, rechecked, and classified', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const harness = makeTracker();
  harness.externals.set('s1', row('s1', { status: 'waiting', busy: false, held: true, waitingFor: 'input needed' }));
  harness.setPulse(pulse(2));
  await harness.tracker.onRegistryChange();
  assert.deepEqual(harness.broadcasts, []);

  t.mock.timers.tick(3_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(harness.broadcasts.length, 1);
  const message = harness.broadcasts[0] as {
    type: string;
    kind: string;
    waitKind: string;
  };
  assert.equal(message.type, 'session_attention');
  assert.equal(message.kind, 'needs-reply');
  assert.equal(message.waitKind, 'input');
  harness.tracker.shutdown();
});

test('an acknowledged waiting episode does not notify again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const harness = makeTracker({ waitingAck: '123:100:input needed' });
  harness.externals.set('s1', row('s1', { status: 'waiting', busy: false, held: true, waitingFor: 'input needed' }));
  harness.setPulse(pulse(2));
  await harness.tracker.onRegistryChange();
  t.mock.timers.tick(3_000);
  await new Promise((resolve) => setImmediate(resolve));
  // The reminder layer was already seen; the turn tracker must stay quiet.
  assert.deepEqual(harness.broadcasts, []);
  harness.tracker.shutdown();
});

test('a dialog only shows status and does not notify', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const harness = makeTracker();
  harness.externals.set('s1', row('s1', { status: 'waiting', held: true, waitingFor: 'dialog open' }));
  harness.setPulse(pulse(2));
  await harness.tracker.onRegistryChange();
  t.mock.timers.tick(3_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(harness.broadcasts, []);
  harness.tracker.shutdown();
});

test('a registry fallback and its later turn_duration report once', async () => {
  const harness = makeTracker();
  harness.externals.set('s1', row('s1', { status: 'busy', busy: true, held: true }));
  harness.setPulse(pulse(2));
  await harness.tracker.onRegistryChange();

  // Registry went idle before the final row reached the watcher.
  harness.externals.set('s1', row('s1'));
  harness.setPulse({ ...pulse(4), turnHadContent: true, lastActivityAt: AT });
  harness.setNow(NOW + 3_000);
  await harness.tracker.onRegistryChange();
  assert.equal(harness.broadcasts.length, 1);
  assert.match((harness.broadcasts[0] as { key: string }).key, /^done:registry:s1:4$/);

  // The real turn_duration arrives moments later; it is the same turn.
  harness.setPulse(pulse(4, end()));
  await harness.tracker.onProjectFlush(['s1'], harness.externals);
  assert.equal(harness.broadcasts.length, 1);
  harness.tracker.shutdown();
});

test('a session that existed at startup still reports a turn that ends after it', async () => {
  const harness = makeTracker({ startup: [row('s1')] });
  harness.setPulse(pulse(3, end()));
  await harness.tracker.onProjectFlush(['s1'], harness.externals);
  assert.deepEqual(harness.writes, [true]);
  assert.equal(harness.broadcasts.length, 1);
  harness.tracker.shutdown();
});

test('a desktop turn without turn_duration is reported when first seen after it ended', async () => {
  const harness = makeTracker();
  harness.externals.set('s1', row('s1', { entrypoint: 'claude-desktop-3p', source: 'desktop' }));
  const finished: SessionPulse = {
    ...pulse(4),
    turnHadContent: true,
    lastActivityAt: AT,
  };
  harness.setPulse(finished);
  harness.setNow(NOW + 3_000);
  await harness.tracker.onRegistryChange();
  assert.deepEqual(harness.writes, [true]);
  assert.equal(harness.broadcasts.length, 1);
  harness.tracker.shutdown();
});

test('an older turn_duration does not hide a desktop turn finished after startup', async () => {
  const harness = makeTracker();
  harness.externals.set('s1', row('s1', { entrypoint: 'claude-desktop-3p', source: 'desktop' }));
  // The transcript still carries the previous turn's end row. The new turn is
  // registry-only, so only its activity timestamp proves it ran under us.
  const finished: SessionPulse = {
    ...pulse(4, end({ key: 'old-turn', at: new Date(NOW - 60_000).toISOString() })),
    turnHadContent: true,
    lastActivityAt: AT,
  };
  harness.setPulse(finished);
  harness.setNow(NOW + 3_000);
  await harness.tracker.onRegistryChange();
  assert.deepEqual(harness.writes, [true]);
  assert.equal(harness.broadcasts.length, 1);
  harness.tracker.shutdown();
});

test('a failed unread write leaves the turn unhandled and retries', async () => {
  const harness = makeTracker({ failWrites: 1 });
  harness.externals.set('s1', row('s1', { status: 'busy', busy: true, held: true }));
  harness.setPulse(pulse(2));
  await harness.tracker.onRegistryChange();

  harness.externals.set('s1', row('s1'));
  harness.setPulse(pulse(4, end()));
  await harness.tracker.onRegistryChange();
  assert.deepEqual(harness.writes, []);
  assert.deepEqual(harness.broadcasts, []);

  await harness.tracker.onProjectFlush(['s1'], harness.externals);
  assert.deepEqual(harness.writes, [true]);
  assert.equal(harness.broadcasts.length, 1);
  harness.tracker.shutdown();
});

test('an SDK turn end is not an external completion', async () => {
  const harness = makeTracker();
  harness.externals.set('s1', row('s1', { status: 'busy', busy: true, held: true }));
  harness.setPulse(pulse(2));
  await harness.tracker.onRegistryChange();

  // The terminal freed the session and a Hermit SDK run used it next; its end
  // row must not be reported a second time by this tracker.
  harness.externals.set('s1', row('s1'));
  harness.setPulse(pulse(4, end({ entrypoint: 'sdk-ts' })));
  await harness.tracker.onRegistryChange();
  assert.deepEqual(harness.broadcasts, []);
  assert.deepEqual(harness.writes, []);
  harness.tracker.shutdown();
});

test('a tty-classified row does not make a Hermit turn an external completion', async () => {
  const harness = makeTracker();
  harness.externals.set(
    's1',
    row('s1', { entrypoint: 'sdk-ts', interactiveByTty: true, status: 'busy', busy: true, held: true }),
  );
  harness.setPulse(pulse(2));
  await harness.tracker.onRegistryChange();

  harness.externals.set('s1', row('s1', { entrypoint: 'sdk-ts', interactiveByTty: true }));
  harness.setPulse(pulse(4, end({ entrypoint: 'sdk-ts' })));
  await harness.tracker.onRegistryChange();
  assert.deepEqual(harness.broadcasts, []);
  assert.deepEqual(harness.writes, []);
  harness.tracker.shutdown();
});

test('a tty-classified fallback needs an observed busy, not recent transcript activity', async () => {
  const harness = makeTracker();
  harness.externals.set('s1', row('s1', { entrypoint: 'sdk-ts', interactiveByTty: true }));
  // `initialState` would synthesize `wasBusy` from this; it is not evidence
  // that the external writer ran the turn.
  harness.setPulse({
    messageCount: 3,
    interrupted: false,
    turnHadContent: true,
    lastActivityAt: new Date(NOW + 1_000).toISOString(),
    lastTurnEnd: null,
    turnEnded: false,
  });
  harness.setNow(NOW + 5_000);
  await harness.tracker.onRegistryChange();
  assert.deepEqual(harness.broadcasts, []);
  assert.deepEqual(harness.writes, []);
  harness.tracker.shutdown();
});

test('a tty-classified fallback reports after the registry was seen busy', async () => {
  const harness = makeTracker();
  harness.externals.set(
    's1',
    row('s1', { entrypoint: 'sdk-ts', interactiveByTty: true, status: 'busy', busy: true, held: true }),
  );
  harness.setPulse(pulse(2));
  await harness.tracker.onRegistryChange();

  harness.externals.set('s1', row('s1', { entrypoint: 'sdk-ts', interactiveByTty: true }));
  harness.setPulse({ ...pulse(4), turnHadContent: true, lastActivityAt: new Date(NOW - 5_000).toISOString() });
  harness.setNow(NOW);
  await harness.tracker.onRegistryChange();
  assert.deepEqual(harness.writes, [true]);
  assert.equal(harness.broadcasts.length, 1);
  harness.tracker.shutdown();
});

test('a local run keeps a pending external completion', async () => {
  const harness = makeTracker();
  harness.externals.set('s1', row('s1', { status: 'busy', busy: true, held: true }));
  harness.setPulse(pulse(2));
  await harness.tracker.onRegistryChange();

  // The external turn ends while the writer is still busy; its end is held.
  harness.setPulse(pulse(3, end({ key: 'turn-ext', entrypoint: 'cli' })));
  await harness.tracker.onRegistryChange();
  assert.deepEqual(harness.broadcasts, []);

  // A queued message starts a Hermit run in the same registry-debounce window.
  harness.setLocalRunning(true);
  harness.externals.set('s1', row('s1'));
  await harness.tracker.onRegistryChange();

  // The run ends; the external completion is still reported once.
  harness.setLocalRunning(false);
  await harness.tracker.onRegistryChange();
  assert.deepEqual(harness.writes, [true]);
  assert.equal(harness.broadcasts.length, 1);
  harness.tracker.shutdown();
});

test('a later short desktop turn is reported without observing busy', async () => {
  const harness = makeTracker();
  harness.externals.set('s1', row('s1', { entrypoint: 'claude-desktop-3p', source: 'desktop' }));
  // Settle the existing history first.
  harness.setPulse({ ...pulse(2), lastActivityAt: new Date(NOW - 60_000).toISOString() });
  await harness.tracker.onRegistryChange();
  assert.deepEqual(harness.broadcasts, []);

  // A whole turn lands and finishes between two registry reads; the busy
  // window was merged away by the debounce.
  harness.setPulse({ ...pulse(4), turnHadContent: true, lastActivityAt: AT });
  harness.setNow(NOW + 3_000);
  await harness.tracker.onRegistryChange();
  assert.equal(harness.broadcasts.length, 1);
  harness.tracker.shutdown();
});

test('a turn that is still writing is not reported on a stale idle snapshot', async () => {
  const harness = makeTracker();
  harness.externals.set('s1', row('s1'));
  // The transcript already has the new prompt, but the registry snapshot the
  // flush carries still says idle.
  harness.setPulse({ ...pulse(4), turnHadContent: true, lastActivityAt: AT });
  await harness.tracker.onProjectFlush(['s1'], harness.externals);
  assert.deepEqual(harness.broadcasts, []);

  harness.setNow(NOW + 3_000);
  await harness.tracker.onProjectFlush(['s1'], harness.externals);
  assert.equal(harness.broadcasts.length, 1);
  harness.tracker.shutdown();
});

test('a dead registry row is a vanished writer, not a completion', async () => {
  const harness = makeTracker();
  harness.externals.set('s1', row('s1', { status: 'busy', busy: true, held: true }));
  harness.setPulse(pulse(2));
  await harness.tracker.onRegistryChange();

  // `kill -9` leaves the row on disk with its old status; the pid is gone.
  harness.externals.set('s1', row('s1', { alive: false }));
  harness.setPulse({ ...pulse(4), turnHadContent: true, lastActivityAt: AT });
  harness.setNow(NOW + 3_000);
  await harness.tracker.onRegistryChange();
  assert.deepEqual(harness.writes, []);
  assert.deepEqual(harness.broadcasts, []);
  harness.tracker.shutdown();
});

test('a fallback does not cover a later turn’s real end', async () => {
  const harness = makeTracker();
  harness.externals.set('s1', row('s1', { status: 'busy', busy: true, held: true }));
  harness.setPulse(pulse(2));
  await harness.tracker.onRegistryChange();

  // Turn 1 ends without a turn_duration; the registry fallback reports it.
  harness.externals.set('s1', row('s1'));
  harness.setPulse({ ...pulse(4), turnHadContent: true, lastActivityAt: AT });
  harness.setNow(NOW + 3_000);
  await harness.tracker.onRegistryChange();
  assert.equal(harness.broadcasts.length, 1);

  // Turn 2 is short: busy is never observed, but its real end row arrives.
  harness.setPulse(pulse(6, end({ key: 'turn-2', at: new Date(NOW + 5_000).toISOString() })));
  harness.setNow(NOW + 6_000);
  await harness.tracker.onProjectFlush(['s1'], harness.externals);
  assert.equal(harness.broadcasts.length, 2);
  harness.tracker.shutdown();
});

test('a desktop turn already busy at startup is reported when it ends', async () => {
  const harness = makeTracker();
  harness.externals.set(
    's1',
    row('s1', {
      entrypoint: 'claude-desktop-3p',
      source: 'desktop',
      status: 'busy',
      busy: true,
      held: true,
    }),
  );
  // The whole turn is already in the transcript; only uncounted tool work is
  // left, so there is no growth after this baseline.
  harness.setPulse({
    ...pulse(4),
    turnHadContent: true,
    lastActivityAt: new Date(NOW - 2_000).toISOString(),
  });
  await harness.tracker.onRegistryChange();
  assert.deepEqual(harness.broadcasts, []);

  harness.externals.set('s1', row('s1', { entrypoint: 'claude-desktop-3p', source: 'desktop' }));
  harness.setNow(NOW + 3_000);
  await harness.tracker.onRegistryChange();
  assert.equal(harness.broadcasts.length, 1);
  harness.tracker.shutdown();
});

test('a command-only write is not a completion', async () => {
  const harness = makeTracker();
  harness.externals.set('s1', row('s1'));
  harness.setPulse({ ...pulse(2), lastActivityAt: new Date(NOW - 60_000).toISOString() });
  await harness.tracker.onProjectFlush(['s1'], harness.externals);

  // A slash command runs without an assistant turn; it must not look done.
  harness.setPulse({ ...pulse(3), turnHadContent: false, lastActivityAt: AT });
  harness.setNow(NOW + 3_000);
  await harness.tracker.onProjectFlush(['s1'], harness.externals);
  assert.deepEqual(harness.broadcasts, []);
  harness.tracker.shutdown();
});

test('waiting classifications', () => {
  assert.equal(classifyWaiting('input needed'), 'input');
  assert.equal(classifyWaiting('permission prompt'), 'approval');
  assert.equal(classifyWaiting('sandbox request'), 'approval');
  assert.equal(classifyWaiting('worker request'), 'approval');
  assert.equal(classifyWaiting('goal proposal'), 'approval');
  assert.equal(classifyWaiting('dialog open'), 'dialog');
  assert.equal(classifyWaiting('something new'), null);
  assert.equal(classifyWaiting(null), null);
});
