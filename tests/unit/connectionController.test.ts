import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ConnectionController,
  type ConnectionStatus,
  type ConnectionControllerDeps,
  HEARTBEAT_MS,
  HEARTBEAT_PROBE_MS,
  HELLO_TIMEOUT_MS,
  RECOVERY_GRACE_MS,
  RESUME_PROBE_MS,
  STABLE_ONLINE_MS,
  WS_CONNECT_TIMEOUT_MS,
  reconnectDelay,
} from '../../web/src/connectionController.ts';
import { resetServerBaseForTests, setServerBaseForTests } from '../../web/src/serverBase.ts';

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

class FakeClock {
  now = 1_000;
  private seq = 0;
  private timers = new Map<number, { at: number; cb: () => void }>();

  setTimer = (cb: () => void, ms: number): number => {
    const id = ++this.seq;
    this.timers.set(id, { at: this.now + ms, cb });
    return id;
  };

  clearTimer = (id: number): void => {
    this.timers.delete(id);
  };

  /** Fire every timer whose deadline falls inside the window, in order. */
  advance(ms: number): void {
    const target = this.now + ms;
    for (;;) {
      let nextId: number | null = null;
      let nextAt = Infinity;
      for (const [id, entry] of this.timers) {
        if (entry.at <= target && entry.at < nextAt) {
          nextAt = entry.at;
          nextId = id;
        }
      }
      if (nextId === null) break;
      const entry = this.timers.get(nextId)!;
      this.timers.delete(nextId);
      this.now = entry.at;
      entry.cb();
    }
    this.now = target;
  }

  /** Move wall time without running any renderer timer (frozen renderer). */
  jump(ms: number): void {
    this.now += ms;
  }

  get pendingTimerCount(): number {
    return this.timers.size;
  }
}

class FakeSocket {
  readyState = 0;
  onopen: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  sent: Array<Record<string, unknown>> = [];
  closed = false;
  readonly url: string;

  constructor(url: string) {
    this.url = url;
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.(new Event('open'));
  }

  receive(message: unknown): void {
    this.onmessage?.({ data: JSON.stringify(message) } as MessageEvent);
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }

  serverClose(code: number, reason = '', wasClean = false): void {
    this.readyState = 3;
    this.onclose?.({ code, wasClean, reason } as CloseEvent);
  }
}

interface HarnessOptions {
  onMessage?: (message: unknown) => void;
  onHello?: () => void;
  onHandlerError?: (error: unknown) => void;
  createTicket?: (signal: AbortSignal) => Promise<string>;
  tokenAccepted?: () => Promise<boolean>;
  refreshDesktopToken?: () => string | null;
}

function createHarness(options: HarnessOptions = {}) {
  const clock = new FakeClock();
  const sockets: FakeSocket[] = [];
  const messages: Array<Record<string, unknown>> = [];
  const events: string[] = [];
  const deferred: Array<() => void> = [];
  let ticketSeq = 0;
  const deps: ConnectionControllerDeps = {
    createTicket: (signal) => {
      ticketSeq += 1;
      if (options.createTicket) return options.createTicket(signal);
      return Promise.resolve(`ticket-${ticketSeq}`);
    },
    createSocket: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket;
    },
    onMessage: (message) => {
      messages.push(message as unknown as Record<string, unknown>);
      options.onMessage?.(message);
    },
    onHello: () => {
      options.onHello?.();
    },
    onStatus: (status, previous, reason) => events.push(`status:${previous}->${status}:${reason}`),
    onOffline: (recovering) => events.push(recovering ? 'offline:recovering' : 'offline'),
    onAuthFailure: () => events.push('auth_failure'),
    onTokenRevoked: () => events.push('token_revoked'),
    onDeviceRevoked: () => events.push('device_revoked'),
    onHandlerError: (error) => {
      events.push('handler_error');
      options.onHandlerError?.(error);
    },
    log: (level, msg, data) => events.push(`log:${level}:${msg}:${JSON.stringify(data ?? {})}`),
    isUnauthorizedError: (error) => (error as { status?: number })?.status === 401,
    tokenAccepted: options.tokenAccepted,
    refreshDesktopToken: options.refreshDesktopToken,
    now: () => clock.now,
    random: () => 1,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    defer: (callback) => deferred.push(callback),
    capabilities: 'frame_chunks',
  };
  const controller = new ConnectionController(deps);
  const flushDeferred = () => {
    for (const callback of deferred.splice(0)) callback();
  };
  return { clock, sockets, messages, events, controller, flushDeferred, ticketSeq: () => ticketSeq };
}

async function bringOnline(harness: ReturnType<typeof createHarness>) {
  harness.controller.start();
  await flush();
  const socket = harness.sockets.at(-1)!;
  socket.open();
  socket.receive({ type: 'hello', connectionId: 'conn-1' });
  harness.flushDeferred();
  assert.equal(harness.controller.currentStatus, 'online');
  return socket;
}

test('online opens only after the complete hello handler returns and commits', async () => {
  const statuses: ConnectionStatus[] = [];
  let protocolDuringHello: boolean | null = null;
  let actionDuringHello: boolean | null = null;
  const harness = createHarness({
    onMessage: (message) => {
      if ((message as { type: string }).type !== 'hello') return;
      protocolDuringHello = harness.controller.send(
        { type: 'run_resync', runId: 'r1', resyncId: 'x' } as never,
        'protocol',
      );
      actionDuringHello = harness.controller.send({ type: 'run', runId: 'r1' } as never, 'action');
    },
  });
  harness.controller.start();
  await flush();
  const socket = harness.sockets[0];
  socket.open();
  assert.equal(harness.controller.currentStatus, 'connecting');
  socket.receive({ type: 'hello', connectionId: 'conn-1' });
  assert.equal(protocolDuringHello, true, 'protocol frames open inside the hello handler');
  assert.equal(actionDuringHello, false, 'user actions wait for the committed online state');
  assert.equal(harness.controller.isProtocolReady, true);
  assert.equal(harness.controller.isOnline, false, 'status stays connecting until the deferred commit');
  harness.flushDeferred();
  assert.equal(harness.controller.isOnline, true);
  statuses.push(harness.controller.currentStatus);
  assert.equal(harness.controller.send({ type: 'run', runId: 'r1' } as never, 'action'), true);
  assert.equal(
    socket.sent.some((frame) => frame.type === 'run_resync'),
    true,
  );
  assert.deepEqual(statuses, ['online']);
});

test('onHello runs once per connection and again after reconnect; a throwing hook cannot fail hello', async () => {
  let calls = 0;
  const harness = createHarness({ onHello: () => (calls += 1) });
  const socket = await bringOnline(harness);
  assert.equal(calls, 1);
  // Duplicate hello on the same connection attempt must not re-trigger.
  socket.receive({ type: 'hello', connectionId: 'conn-1' });
  harness.flushDeferred();
  assert.equal(calls, 1);
  // A reconnect gets a fresh attempt and triggers once more.
  socket.serverClose(1006);
  harness.controller.retryNow('manual');
  await flush();
  const second = harness.sockets.at(-1)!;
  second.open();
  second.receive({ type: 'hello', connectionId: 'conn-2' });
  harness.flushDeferred();
  assert.equal(harness.controller.currentStatus, 'online');
  assert.equal(calls, 2);

  const throwing = createHarness({
    onHello: () => {
      throw new Error('boom');
    },
  });
  await bringOnline(throwing);
  assert.equal(throwing.controller.currentStatus, 'online');
  assert.equal(throwing.controller.isProtocolReady, true);
});

test('hello chunks reassemble; an invalid chunk and an old generation are ignored', async () => {
  const harness = createHarness();
  harness.controller.start();
  await flush();
  const first = harness.sockets[0];
  first.open();
  const payload = JSON.stringify({ type: 'hello', connectionId: 'conn-1' });
  const half = Math.floor(payload.length / 2);
  first.receive({
    type: 'frame_chunk',
    id: 'hello-chunk',
    index: 0,
    count: 2,
    totalBytes: payload.length,
    data: payload.slice(0, half),
  });
  assert.equal(harness.controller.isOnline, false);
  first.receive({
    type: 'frame_chunk',
    id: 'hello-chunk',
    index: 1,
    count: 2,
    totalBytes: payload.length,
    data: payload.slice(half),
  });
  harness.flushDeferred();
  assert.equal(harness.controller.isOnline, true);

  // An invalid frame chunk drops the partial assembly instead of delivering.
  first.receive({ type: 'frame_chunk', id: 'bad', index: 0, count: 2, data: 'x' });
  first.receive({ type: 'frame_chunk', id: 'other', index: 1, count: 2, data: 'y' });
  assert.equal(harness.messages.length, 1);

  // Force a replacement: the old socket's late hello and close are stale.
  harness.controller.retryNow('test');
  await flush();
  const second = harness.sockets[1];
  first.open();
  first.receive({ type: 'hello', connectionId: 'old' });
  first.serverClose(1006);
  harness.flushDeferred();
  assert.equal(harness.sockets.length, 2);
  assert.equal(harness.controller.isOnline, false);
  second.open();
  second.receive({ type: 'hello', connectionId: 'conn-2' });
  harness.flushDeferred();
  assert.equal(harness.controller.isOnline, true);
  assert.equal(harness.messages.length, 2);
});

test('a hello handler exception fails the attempt and never goes online', async () => {
  const harness = createHarness({
    onMessage: (message) => {
      if ((message as { type: string }).type === 'hello') throw new Error('boom');
    },
  });
  harness.controller.start();
  await flush();
  const socket = harness.sockets[0];
  socket.open();
  socket.receive({ type: 'hello', connectionId: 'conn-1' });
  harness.flushDeferred();
  assert.equal(harness.controller.isOnline, false);
  assert.equal(harness.events.includes('handler_error'), true);
  assert.equal(socket.closed, true);
  assert.equal(harness.controller.currentStatus, 'connecting');
});

test('attempt deadlines self-fire without external tick and retry after backoff', async () => {
  const connect = createHarness();
  connect.controller.start();
  await flush();
  const stuck = connect.sockets[0];
  connect.clock.advance(WS_CONNECT_TIMEOUT_MS - 1);
  assert.equal(stuck.closed, false, 'not before the connect deadline');
  connect.clock.advance(1);
  assert.equal(stuck.closed, true, 'connect deadline closes the stuck socket');
  assert.equal(connect.controller.currentStatus, 'connecting');
  assert.equal(connect.sockets.length, 1);
  // The backoff retry and the replacement attempt are driven by timers too.
  connect.clock.advance(800);
  await flush();
  assert.equal(connect.sockets.length, 2);
  assert.ok(
    connect.events.some((event) => event.startsWith('log:debug:ws_reconnect:') && event.includes('connect_timeout')),
  );

  const hello = createHarness();
  hello.controller.start();
  await flush();
  const silent = hello.sockets[0];
  silent.open();
  hello.clock.advance(HELLO_TIMEOUT_MS - 1);
  assert.equal(silent.closed, false, 'not before the hello deadline');
  hello.clock.advance(1);
  assert.equal(silent.closed, true, 'hello deadline closes the silent socket');
  assert.equal(hello.controller.isOnline, false);
  hello.clock.advance(800);
  await flush();
  assert.equal(hello.sockets.length, 2);
  assert.ok(
    hello.events.some((event) => event.startsWith('log:debug:ws_reconnect:') && event.includes('hello_timeout')),
  );
  // The discarded socket's late frames cannot revive the old attempt.
  silent.receive({ type: 'hello', connectionId: 'stale' });
  hello.flushDeferred();
  assert.equal(hello.controller.isOnline, false);
});

test('attempt deadline timers are cleared on phase advance, replacement and dispose', async () => {
  const advancing = createHarness();
  advancing.controller.start();
  await flush();
  const connecting = advancing.sockets[0];
  advancing.clock.advance(5_000);
  connecting.open();
  connecting.receive({ type: 'hello', connectionId: 'conn-1' });
  advancing.flushDeferred();
  assert.equal(advancing.controller.isOnline, true);
  advancing.clock.advance(WS_CONNECT_TIMEOUT_MS);
  assert.equal(connecting.closed, false, 'the stale connect deadline no longer fires');
  assert.equal(advancing.controller.isOnline, true);

  const replacing = createHarness();
  replacing.controller.start();
  await flush();
  const old = replacing.sockets[0];
  replacing.clock.advance(5_000);
  replacing.controller.retryNow('test');
  await flush();
  const fresh = replacing.sockets[1];
  // The old connect deadline would fall in 5s; the replacement's in 10s.
  replacing.clock.advance(WS_CONNECT_TIMEOUT_MS - 5_000);
  assert.equal(old.closed, true);
  assert.equal(fresh.closed, false, 'the replaced attempt timer was cleared');
  replacing.clock.advance(5_000);
  assert.equal(fresh.closed, true, 'the replacement attempt deadline still fires');

  const disposed = createHarness();
  disposed.controller.start();
  await flush();
  const socket = disposed.sockets[0];
  disposed.controller.dispose();
  assert.equal(socket.closed, true);
  assert.equal(disposed.clock.pendingTimerCount, 0);
  disposed.clock.advance(WS_CONNECT_TIMEOUT_MS * 3);
  assert.equal(disposed.sockets.length, 1);
});

test('main tick alone enforces ticket, connect and hello deadlines with renderer timers frozen', async () => {
  const hanging = createHarness({ createTicket: () => new Promise<string>(() => {}) });
  hanging.controller.start();
  hanging.clock.jump(8_000);
  hanging.controller.tick(hanging.clock.now);
  assert.equal(hanging.sockets.length, 0);
  assert.equal(hanging.controller.currentStatus, 'connecting');
  assert.equal(
    hanging.events.some((event) => event.startsWith('log:debug:ws_reconnect:') && event.includes('ticket_timeout')),
    true,
  );

  const harness = createHarness();
  harness.controller.start();
  await flush();
  const first = harness.sockets[0];
  // Connect deadline: socket never opens.
  harness.clock.jump(WS_CONNECT_TIMEOUT_MS);
  harness.controller.tick(harness.clock.now);
  assert.equal(first.closed, true);
  // Retry due: main tick starts the next attempt without any renderer timer.
  harness.clock.jump(800);
  harness.controller.tick(harness.clock.now);
  await flush();
  assert.equal(harness.sockets.length, 2);
  const second = harness.sockets[1];
  second.open();
  // Hello deadline: socket opened, no hello.
  harness.clock.jump(HELLO_TIMEOUT_MS);
  harness.controller.tick(harness.clock.now);
  assert.equal(second.closed, true);
  assert.equal(harness.controller.isOnline, false);
});

test('main tick drives a full reconnect after a probe timeout when renderer timers are frozen', async () => {
  const harness = createHarness();
  const socket = await bringOnline(harness);
  harness.controller.resume('visibility');
  assert.equal(socket.sent.filter((frame) => frame.type === 'ping').length, 1);
  harness.clock.jump(RESUME_PROBE_MS);
  harness.controller.tick(harness.clock.now);
  assert.equal(socket.closed, true, 'unanswered probe replaces the socket');
  await flush();
  assert.equal(harness.sockets.length, 2);
  const replacement = harness.sockets[1];
  replacement.open();
  replacement.receive({ type: 'hello', connectionId: 'conn-2' });
  harness.flushDeferred();
  assert.equal(harness.controller.isOnline, true);
});

test('only a matching pong clears a probe; server ping and stale frames only refresh passive activity', async () => {
  const harness = createHarness();
  const socket = await bringOnline(harness);
  const before = harness.controller.passiveActivityAt;
  harness.clock.jump(100);
  harness.controller.resume('visibility');
  const ping = socket.sent.find((frame) => frame.type === 'ping')!;
  const t = ping.t as number;
  harness.clock.jump(100);
  // Arbitrary inbound traffic does not prove the uplink works.
  socket.receive({ type: 'ping', t: 1 });
  socket.receive({ type: 'session_changed', sessionId: 's1' });
  socket.receive({ type: 'pong', t: t - 1 });
  assert.equal(harness.controller.passiveActivityAt > before, true);
  harness.clock.jump(RESUME_PROBE_MS);
  harness.controller.tick(harness.clock.now);
  assert.equal(socket.closed, true, 'still no matching pong: the probe deadline replaces the socket');

  // A matching pong clears the probe; the socket survives past the deadline.
  await flush();
  const second = harness.sockets[1];
  second.open();
  second.receive({ type: 'hello', connectionId: 'conn-2' });
  harness.flushDeferred();
  harness.controller.resume('focus');
  const secondPing = second.sent.find((frame) => frame.type === 'ping')!;
  second.receive({ type: 'pong', t: secondPing.t });
  harness.clock.jump(RESUME_PROBE_MS + 100);
  harness.controller.tick(harness.clock.now);
  assert.equal(second.closed, false);
  assert.equal(harness.controller.isOnline, true);
});

test('resume merges while a probe is pending and sends one ping', async () => {
  const harness = createHarness();
  const socket = await bringOnline(harness);
  harness.controller.resume('visibility');
  harness.controller.resume('focus');
  harness.controller.resume('hermit:resume');
  assert.equal(socket.sent.filter((frame) => frame.type === 'ping').length, 1);
});

test('offline event triggers a probe without declaring the socket dead', async () => {
  const harness = createHarness();
  const socket = await bringOnline(harness);
  harness.controller.resume('offline');
  assert.equal(socket.sent.filter((frame) => frame.type === 'ping').length, 1);
  assert.equal(socket.closed, false);
  assert.equal(harness.controller.isOnline, true);
});

test('backoff uses exponential tiers with jitter and resets only after a stable online window', async () => {
  assert.equal(
    reconnectDelay(0, () => 1),
    800,
  );
  assert.equal(
    reconnectDelay(1, () => 1),
    1600,
  );
  assert.equal(
    reconnectDelay(2, () => 1),
    3200,
  );
  assert.equal(
    reconnectDelay(3, () => 1),
    5000,
  );
  assert.equal(
    reconnectDelay(5, () => 0),
    2500,
  );
  const harness = createHarness();
  const socket = await bringOnline(harness);
  // Drop quickly before the stable window: retry count survives.
  harness.clock.jump(STABLE_ONLINE_MS - 1);
  socket.serverClose(1006);
  await flush();
  assert.equal(
    harness.events.some((event) => event.startsWith('log:debug:ws_reconnect:') && event.includes('"attempt":1')),
    true,
  );
  harness.clock.advance(800);
  await flush();
  const second = harness.sockets[1];
  second.open();
  second.receive({ type: 'hello', connectionId: 'conn-2' });
  harness.flushDeferred();
  assert.equal(harness.controller.isOnline, true);
  // Stay online past the stable window: the retry count resets.
  harness.clock.advance(STABLE_ONLINE_MS + 10);
  second.serverClose(1006);
  await flush();
  const lastReconnect = [...harness.events].reverse().find((event) => event.startsWith('log:debug:ws_reconnect:'));
  assert.ok(lastReconnect);
  assert.equal(lastReconnect.includes('"attempt":1'), true, 'backoff restarts from attempt 1 after stability');
});

test('manual retry and system resume bypass backoff immediately and single-flight', async () => {
  const harness = createHarness();
  const socket = await bringOnline(harness);
  socket.serverClose(1006);
  assert.equal(harness.sockets.length, 1);
  harness.controller.retryNow('manual');
  await flush();
  assert.equal(harness.sockets.length, 2, 'manual retry starts immediately');
  harness.controller.retryNow('manual');
  await flush();
  assert.equal(harness.sockets.length, 3, 'replacement is single-flight, not doubled');
});

test('token rotation reconnects with a refreshed desktop token, otherwise asks for auth', async () => {
  const refreshable = createHarness({ refreshDesktopToken: () => 'fresh' });
  await bringOnline(refreshable);
  refreshable.sockets[0].serverClose(4001);
  assert.equal(refreshable.controller.currentStatus, 'recovering');
  assert.equal(refreshable.events.includes('auth_failure'), false);
  refreshable.clock.advance(RECOVERY_GRACE_MS);
  assert.equal(refreshable.controller.currentStatus, 'reconnecting');

  const locked = createHarness({ refreshDesktopToken: () => null });
  await bringOnline(locked);
  locked.sockets[0].serverClose(4001);
  assert.equal(locked.controller.currentStatus, 'unauthorized');
  assert.equal(locked.events.includes('auth_failure'), true);
});

test('heartbeat probes are driven by main tick and judged by matching pong', async () => {
  const harness = createHarness();
  const socket = await bringOnline(harness);
  harness.clock.jump(HEARTBEAT_MS + 1);
  harness.controller.tick(harness.clock.now);
  const ping = socket.sent.find((frame) => frame.type === 'ping')!;
  assert.ok(ping);
  socket.receive({ type: 'pong', t: ping.t });
  harness.clock.jump(HEARTBEAT_PROBE_MS + 1);
  harness.controller.tick(harness.clock.now);
  assert.equal(socket.closed, false);
});

test('a quick resume replaces the dead socket in recovering and returns online without reporting a disconnect', async () => {
  const harness = createHarness();
  const socket = await bringOnline(harness);
  harness.controller.resume('visibility');
  harness.clock.advance(RESUME_PROBE_MS);
  assert.equal(socket.closed, true, 'unanswered probe replaces the socket');
  assert.equal(harness.controller.currentStatus, 'recovering');
  assert.equal(harness.events.filter((event) => event === 'offline:recovering').length, 1);
  assert.equal(
    harness.events.some((event) => event.startsWith('status:online->reconnecting')),
    false,
  );
  await flush();
  const replacement = harness.sockets[1];
  replacement.open();
  replacement.receive({ type: 'hello', connectionId: 'conn-2' });
  harness.flushDeferred();
  assert.equal(harness.controller.currentStatus, 'online');
  assert.equal(harness.events.includes('status:online->recovering:probe_timeout'), true);
  assert.equal(harness.events.includes('status:recovering->online:hello'), true);
  assert.equal(
    harness.events.some((event) => event.startsWith('status:recovering->reconnecting')),
    false,
  );
  assert.equal(harness.events.includes('offline'), false, 'the transient loss never reports a disconnect');
});

test('a socket closed while away recovers through the transient state without reconnecting status', async () => {
  const harness = createHarness();
  const socket = await bringOnline(harness);
  socket.serverClose(1006);
  assert.equal(harness.controller.currentStatus, 'recovering');
  await flush();
  harness.clock.advance(800);
  await flush();
  const replacement = harness.sockets[1];
  replacement.open();
  replacement.receive({ type: 'hello', connectionId: 'conn-2' });
  harness.flushDeferred();
  assert.equal(harness.controller.currentStatus, 'online');
  assert.equal(
    harness.events.some((event) => event.startsWith('status:online->reconnecting')),
    false,
  );
});

test('a loss that outlives the grace window promotes to reconnecting on its own timer', async () => {
  const harness = createHarness();
  const socket = await bringOnline(harness);
  socket.serverClose(1006);
  await flush();
  assert.equal(harness.controller.currentStatus, 'recovering');
  harness.clock.advance(RECOVERY_GRACE_MS - 1);
  assert.equal(harness.controller.currentStatus, 'recovering');
  harness.clock.advance(1);
  assert.equal(harness.controller.currentStatus, 'reconnecting');
  assert.equal(harness.events.includes('status:recovering->reconnecting:recovery_timeout'), true);
  assert.equal(harness.events.filter((event) => event.startsWith('offline')).length, 1);
});

test('external tick expires the recovery grace when renderer timers are frozen', async () => {
  const harness = createHarness();
  await bringOnline(harness);
  harness.controller.resume('visibility');
  harness.clock.jump(RESUME_PROBE_MS);
  harness.controller.tick(harness.clock.now);
  assert.equal(harness.controller.currentStatus, 'recovering');
  harness.clock.jump(RECOVERY_GRACE_MS - 1);
  harness.controller.tick(harness.clock.now);
  assert.equal(harness.controller.currentStatus, 'recovering');
  harness.clock.jump(1);
  harness.controller.tick(harness.clock.now);
  assert.equal(harness.controller.currentStatus, 'reconnecting');
});

test('user actions are refused while recovering instead of pretending to send', async () => {
  const harness = createHarness();
  await bringOnline(harness);
  harness.controller.resume('visibility');
  harness.clock.advance(RESUME_PROBE_MS);
  await flush();
  assert.equal(harness.controller.currentStatus, 'recovering');
  assert.equal(harness.controller.send({ type: 'run', runId: 'r1' } as never, 'action'), false);
  const replacement = harness.sockets[1];
  replacement.open();
  replacement.receive({ type: 'hello', connectionId: 'conn-2' });
  harness.flushDeferred();
  assert.equal(harness.controller.currentStatus, 'online');
  assert.equal(harness.controller.send({ type: 'run', runId: 'r1' } as never, 'action'), true);
  assert.equal(
    replacement.sent.some((frame) => frame.type === 'run'),
    true,
  );
});

test('manual retry during recovery surfaces reconnecting immediately', async () => {
  const harness = createHarness();
  const socket = await bringOnline(harness);
  socket.serverClose(1006);
  assert.equal(harness.controller.currentStatus, 'recovering');
  harness.controller.retryNow('manual');
  assert.equal(harness.controller.currentStatus, 'reconnecting');
});

test('dispose clears the recovery grace timer', async () => {
  const harness = createHarness();
  const socket = await bringOnline(harness);
  socket.serverClose(1006);
  assert.equal(harness.controller.currentStatus, 'recovering');
  harness.controller.dispose();
  assert.equal(harness.clock.pendingTimerCount, 0);
  harness.clock.advance(RECOVERY_GRACE_MS * 2);
  assert.equal(harness.controller.currentStatus, 'recovering');
});

test('the connection socket URL resolves through the configured server base', async () => {
  setServerBaseForTests('https://server.example:8443/');
  try {
    const secure = createHarness();
    secure.controller.start();
    await flush();
    assert.equal(secure.sockets[0]?.url, 'wss://server.example:8443/ws?ticket=ticket-1&capabilities=frame_chunks');
    secure.controller.dispose();
  } finally {
    resetServerBaseForTests();
  }
  setServerBaseForTests('http://127.0.0.1:8787');
  try {
    const local = createHarness();
    local.controller.start();
    await flush();
    assert.equal(local.sockets[0]?.url, 'ws://127.0.0.1:8787/ws?ticket=ticket-1&capabilities=frame_chunks');
    local.controller.dispose();
  } finally {
    resetServerBaseForTests();
  }
});

test('a resume reaching an awaiting-hello half-open socket replaces it immediately', async () => {
  const harness = createHarness();
  harness.controller.start();
  await flush();
  const silent = harness.sockets[0]!;
  silent.open();
  harness.clock.advance(100);
  harness.controller.resume('visibility');
  await flush();
  assert.equal(silent.closed, true, 'the half-open socket is dropped before the hello deadline');
  assert.equal(harness.sockets.length, 2, 'a fresh ticket/socket starts at once');
  assert.equal(harness.controller.currentStatus, 'connecting');
  assert.ok(
    harness.events.some(
      (event) => event.startsWith('log:info:conn_attempt_replaced:') && event.includes('"phase":"awaiting-hello"'),
    ),
  );
});

test('a recovery trigger on a silent online socket replaces it without a probe', async () => {
  const harness = createHarness();
  const socket = await bringOnline(harness);
  harness.clock.jump(HEARTBEAT_MS + 1);
  harness.controller.resume('visibility');
  await flush();
  assert.equal(socket.closed, true);
  assert.equal(socket.sent.filter((frame) => frame.type === 'ping').length, 0);
  assert.equal(harness.sockets.length, 2);
  assert.ok(
    harness.events.some(
      (event) => event.startsWith('log:info:conn_attempt_replaced:') && event.includes('"phase":"online"'),
    ),
  );
});

test('connection generation increments only when a complete hello lands', async () => {
  const harness = createHarness();
  assert.equal(harness.controller.connectionGen, 0);
  const socket = await bringOnline(harness);
  assert.equal(harness.controller.connectionGen, 1);
  socket.serverClose(1006);
  assert.equal(harness.controller.connectionGen, 1, 'a drop does not increment the generation');
  harness.controller.retryNow('manual');
  await flush();
  const second = harness.sockets.at(-1)!;
  second.open();
  second.receive({ type: 'hello', connectionId: 'conn-2' });
  harness.flushDeferred();
  assert.equal(harness.controller.connectionGen, 2);
});
