import assert from 'node:assert/strict';
import test from 'node:test';
import { clientId } from '../../web/src/api.ts';
import {
  CLIENT_LOG_CONSOLE_DEDUP_MS,
  CLIENT_LOG_FLUSH_THRESHOLD,
  CLIENT_LOG_MAX_BUFFER_BYTES,
  CLIENT_LOG_MAX_BUFFER_ENTRIES,
  CLIENT_LOG_WS_WINDOW_MS,
  ClientLogger,
  type ClientLogWindow,
} from '../../web/src/diagnostics/clientLog.ts';
import type { ClientLogEvent } from '@hermit/protocol';

const client = { clientId: 'tab-test', app: 'web' as const };

interface CapturedCall {
  url: string;
  init?: RequestInit;
  body?: { client: { clientId?: string; app?: string }; events: ClientLogEvent[] };
}

function fakeFetch(
  status = 202,
  calls: CapturedCall[] = [],
): (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> {
  return async (input, init) => {
    const call: CapturedCall = { url: String(input), init };
    if (typeof init?.body === 'string') {
      call.body = JSON.parse(init.body) as CapturedCall['body'];
    }
    calls.push(call);
    return new Response(JSON.stringify({ accepted: call.body?.events.length ?? 0, dropped: 0 }), { status });
  };
}

function makeLogger(
  options: {
    calls?: CapturedCall[];
    fetchImpl?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
    now?: () => number;
    token?: string | null;
    timerMs?: number;
  } = {},
) {
  const calls = options.calls ?? [];
  const logger = new ClientLogger({
    now: options.now,
    timerMs: options.timerMs ?? 0,
    fetchImpl: options.fetchImpl ?? fakeFetch(202, calls),
    getToken: () => (options.token === undefined ? 'test-token' : (options.token ?? '')),
  });
  return { logger, calls };
}

function fakeWindow() {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const window: ClientLogWindow = {
    addEventListener(type, listener) {
      const set = listeners.get(type) ?? new Set();
      set.add(listener);
      listeners.set(type, set);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
  };
  return {
    window,
    dispatch(type: string, event: unknown = {}) {
      for (const listener of listeners.get(type) ?? []) listener(event);
    },
    listenerCount(type: string) {
      return listeners.get(type)?.size ?? 0;
    },
  };
}

function fakeConsole() {
  const calls = { warn: [] as unknown[][], error: [] as unknown[][] };
  const target = {
    warn: (...args: unknown[]) => {
      calls.warn.push(args);
    },
    error: (...args: unknown[]) => {
      calls.error.push(args);
    },
  };
  return { console: target, calls };
}

async function flushAndEvents(logger: ClientLogger, calls: CapturedCall[]): Promise<ClientLogEvent[]> {
  await logger.flush();
  return calls.flatMap((call) => call.body?.events ?? []);
}

test('reuses the per-tab clientId and sends auth plus client headers', async () => {
  const { logger, calls } = makeLogger();
  logger.log('warn', 'ws_resync_rejected', { code: 'stale' });
  const events = await flushAndEvents(logger, calls);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, '/api/diagnostics/client-log');
  assert.equal(calls[0]?.body?.client.clientId, clientId);
  assert.equal(calls[0]?.body?.client.app, 'web');
  const headers = calls[0]?.init?.headers as Record<string, string>;
  assert.equal(headers.Authorization, 'Bearer test-token');
  assert.equal(headers['X-Hermit-Client'], clientId);
  assert.equal(events[0]?.msg, 'ws_resync_rejected');
  assert.equal(events[0]?.level, 'warn');
  assert.equal(events[0]?.data?.code, 'stale');
});

test('the default descriptor uses the shared clientDescriptor', async () => {
  const calls: CapturedCall[] = [];
  const logger = new ClientLogger({
    timerMs: 0,
    fetchImpl: fakeFetch(202, calls),
    getToken: () => 'tok',
  });
  logger.log('info', 'ws_open', { openedOnce: false, attempt: 0 });
  await logger.flush();
  assert.equal(calls[0]?.body?.client.clientId, clientId);
  assert.equal(calls[0]?.body?.client.app, 'web');
});

test('connection and session ids are attached automatically; ws events get a channel', async () => {
  const { logger, calls } = makeLogger();
  logger.setConnectionId('chat', 'conn-chat');
  logger.setConnectionId('terminal', 'conn-term');
  logger.setSessionId('session-1');
  logger.log('info', 'ws_open', { openedOnce: false, attempt: 0 });
  logger.log('info', 'ws_open', { openedOnce: true, attempt: 1, channel: 'terminal' });
  logger.log('error', 'uncaught_error', { label: 'boom' });
  const events = await flushAndEvents(logger, calls);
  assert.equal(events[0]?.connectionId, 'conn-chat');
  assert.equal(events[0]?.sessionId, 'session-1');
  assert.equal(events[0]?.data?.channel, 'chat');
  assert.equal(events[1]?.connectionId, 'conn-term');
  assert.equal(events[1]?.data?.channel, 'terminal');
  assert.equal(events[2]?.connectionId, 'conn-chat');
  assert.equal(events[2]?.data?.channel, undefined);
});

test('unknown data keys and object values never leave the client', async () => {
  const { logger, calls } = makeLogger();
  logger.log('warn', 'ws_resync_rejected', {
    code: 'busy',
    message: 'kept',
    text: 'message body must not be sent',
    // @ts-expect-error deliberately invalid payload shape
    nested: { secret: 'nope' },
  });
  const events = await flushAndEvents(logger, calls);
  const data = events[0]?.data ?? {};
  assert.equal(data.code, 'busy');
  assert.equal(data.message, 'kept');
  assert.equal('text' in data, false);
  assert.equal('nested' in data, false);
  assert.ok(!JSON.stringify(events).includes('message body'));
});

test('delivery_disconnected keeps identifiers and counts, never message text', async () => {
  const { logger, calls } = makeLogger();
  logger.log('info', 'delivery_disconnected', {
    runIds: 'run-1,run-2',
    draft: 1,
    restoredToComposer: 2,
    // Unknown data keys are dropped by the sanitizer before the event leaves.
    text: 'message body must not be sent',
  });
  const events = await flushAndEvents(logger, calls);
  assert.equal(events[0]?.msg, 'delivery_disconnected');
  assert.equal(events[0]?.level, 'info');
  assert.deepEqual(events[0]?.data, {
    runIds: 'run-1,run-2',
    draft: 1,
    restoredToComposer: 2,
  });
  assert.ok(!JSON.stringify(events).includes('message body'));
});

test('the buffer caps at 100 events and drops the oldest with a count', async () => {
  const { logger } = makeLogger({ fetchImpl: () => new Promise<Response>(() => {}) });
  for (let index = 0; index < 16; index += 1) {
    logger.log('warn', 'ws_resync_rejected', { code: 'seed' });
  }
  for (let index = 0; index < CLIENT_LOG_MAX_BUFFER_ENTRIES + 5; index += 1) {
    logger.log('warn', 'ws_resync_rejected', { code: `c${index}` });
  }
  const stats = logger.stats();
  assert.equal(stats.buffered, CLIENT_LOG_MAX_BUFFER_ENTRIES);
  assert.equal(stats.dropped, 5);
});

test('the buffer also caps at 50 KiB', async () => {
  const { logger } = makeLogger({ fetchImpl: () => new Promise<Response>(() => {}) });
  for (let index = 0; index < 16; index += 1) {
    logger.log('warn', 'ws_resync_rejected', { code: 'seed' });
  }
  for (let index = 0; index < 40; index += 1) {
    logger.log('error', 'uncaught_error', { label: `e${index}`, stack: 's'.repeat(2000) });
  }
  const stats = logger.stats();
  assert.ok(stats.bufferedBytes <= CLIENT_LOG_MAX_BUFFER_BYTES);
  assert.ok(stats.buffered < 40);
  assert.ok(stats.dropped > 0);
});

test('16 buffered events flush immediately in a batch', async () => {
  const { logger, calls } = makeLogger();
  for (let index = 0; index < CLIENT_LOG_FLUSH_THRESHOLD - 1; index += 1) {
    logger.log('warn', 'ws_resync_rejected', { code: `c${index}` });
  }
  assert.equal(calls.length, 0);
  logger.log('warn', 'ws_resync_rejected', { code: 'last' });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.body?.events.length, CLIENT_LOG_FLUSH_THRESHOLD);
});

test('the 1s timer flushes buffered events', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  try {
    const { logger, calls } = makeLogger({ timerMs: 1000 });
    logger.log('info', 'ws_open', { openedOnce: false, attempt: 0 });
    assert.equal(calls.length, 0);
    t.mock.timers.tick(1000);
    await Promise.resolve();
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.body?.events.length, 1);
    logger.dispose();
  } finally {
    t.mock.timers.reset();
  }
});

test('flush chunks at 32 events and a missing token discards the buffer', async () => {
  const calls: CapturedCall[] = [];
  const releases: Array<() => void> = [];
  const fetchImpl = (input: RequestInfo | URL, init?: RequestInit) => {
    const call: CapturedCall = { url: String(input), init };
    if (typeof init?.body === 'string') call.body = JSON.parse(init.body) as CapturedCall['body'];
    calls.push(call);
    return new Promise<Response>((resolve) => {
      releases.push(() => resolve(new Response('{}', { status: 202 })));
    });
  };
  const logger = new ClientLogger({
    timerMs: 0,
    fetchImpl,
    getToken: () => 'test-token',
    descriptor: () => client,
  });
  for (let index = 0; index < 16; index += 1) {
    logger.log('warn', 'ws_resync_rejected', { code: `c${index}` });
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.body?.events.length, 16);
  // While the first request is in flight, more events accumulate and the next
  // batch is capped at 32.
  for (let index = 0; index < 40; index += 1) {
    logger.log('warn', 'ws_resync_rejected', { code: `d${index}` });
  }
  releases.shift()?.();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls.length, 2);
  assert.equal(calls[1]?.body?.events.length, 32);
  releases.shift()?.();
  await Promise.resolve();
  await Promise.resolve();
  const finalFlush = logger.flush();
  await Promise.resolve();
  assert.equal(calls.length, 3);
  assert.equal(calls[2]?.body?.events.length, 8);
  releases.shift()?.();
  await finalFlush;

  const noToken = makeLogger({ token: null });
  noToken.logger.log('info', 'ws_open', { openedOnce: false, attempt: 0 });
  await noToken.logger.flush();
  assert.equal(noToken.calls.length, 0);
  assert.equal(noToken.logger.stats().buffered, 0);
});

test('a 401 discards the buffer and network/404 failures never throw', async () => {
  const unauthorized = makeLogger({ fetchImpl: fakeFetch(401) });
  unauthorized.logger.log('info', 'ws_open', { openedOnce: false, attempt: 0 });
  unauthorized.logger.log('info', 'ws_open', { openedOnce: false, attempt: 1 });
  await unauthorized.logger.flush();
  assert.equal(unauthorized.logger.stats().buffered, 0);

  const failing = makeLogger({
    fetchImpl: async () => {
      throw new Error('old server');
    },
  });
  failing.logger.log('info', 'ws_open', { openedOnce: false, attempt: 0 });
  await assert.doesNotReject(() => failing.logger.flush());
  assert.equal(failing.logger.stats().buffered, 0);
});

test('console wrappers keep the original output, never serialize objects and dedupe by fingerprint', async () => {
  const calls: CapturedCall[] = [];
  let now = 1_000_000;
  const clocked = new ClientLogger({
    timerMs: 0,
    now: () => now,
    fetchImpl: fakeFetch(202, calls),
    getToken: () => 'tok',
    descriptor: () => client,
  });
  const target = fakeConsole();
  const win = fakeWindow();
  clocked.install({ window: win.window, console: target.console });
  try {
    target.console.warn('warn text', { secret: 'body-secret' });
    assert.deepEqual(target.calls.warn[0], ['warn text', { secret: 'body-secret' }]);
    target.console.error({ text: 'object-secret' });
    assert.equal(target.calls.error.length, 1);

    const error = new Error('line one\nline two') as Error & { code?: string };
    error.code = 'E_TEST';
    error.stack = ['Error: boom', '    at a', '    at b', '    at c', '    at d', '    at e', '    at f'].join('\n');
    target.console.error(error);
    target.console.error(error);
    target.console.error(error);

    let events = await flushAndEvents(clocked, calls);
    assert.equal(events.length, 3, 'duplicates inside the 10s window are suppressed');
    assert.equal(events[0]?.msg, 'console_warn');
    assert.equal(events[0]?.level, 'debug');
    assert.equal(events[0]?.data?.label, 'warn text');
    assert.ok(!JSON.stringify(events).includes('body-secret'));
    assert.equal(events[1]?.msg, 'console_error');
    assert.equal(events[1]?.level, 'warn');
    assert.equal(events[1]?.data?.label, '[object]');
    assert.ok(!JSON.stringify(events).includes('object-secret'));
    assert.equal(events[2]?.data?.label, '[object]');
    assert.equal(events[2]?.data?.name, 'Error');
    assert.equal(events[2]?.data?.code, 'E_TEST');
    assert.equal(events[2]?.data?.message, 'line one\nline two');
    assert.equal(events[2]?.data?.stack, 'Error: boom\n    at a\n    at b\n    at c\n    at d');
    assert.equal(events[2]?.data?.suppressed, undefined);

    now += CLIENT_LOG_CONSOLE_DEDUP_MS;
    target.console.error(error);
    calls.length = 0;
    events = await flushAndEvents(clocked, calls);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.data?.suppressed, 2);
  } finally {
    clocked.dispose();
  }
  assert.equal(win.listenerCount('error'), 0);
});

test('window error and unhandled rejection events are captured', async () => {
  const { logger, calls } = makeLogger();
  const target = fakeConsole();
  const win = fakeWindow();
  logger.install({ window: win.window, console: target.console });
  try {
    const error = new Error('render failed') as Error & { code?: string };
    error.code = 'E_RENDER';
    win.dispatch('error', {
      message: 'Uncaught Error: render failed',
      filename: 'https://example.test/app.js',
      lineno: 12,
      colno: 34,
      error,
    });
    win.dispatch('unhandledrejection', { reason: new Error('async failed') });
    win.dispatch('unhandledrejection', { reason: 'plain reason' });
    win.dispatch('unhandledrejection', { reason: { secret: 'no' } });
    const events = await flushAndEvents(logger, calls);
    assert.equal(events.length, 4);
    assert.equal(events[0]?.msg, 'uncaught_error');
    assert.equal(events[0]?.level, 'error');
    assert.equal(events[0]?.data?.label, 'Uncaught Error: render failed');
    assert.equal(events[0]?.data?.name, 'Error');
    assert.equal(events[0]?.data?.code, 'E_RENDER');
    assert.equal(events[0]?.data?.message, 'render failed');
    assert.equal(events[0]?.data?.source, 'https://example.test/app.js');
    assert.equal(events[0]?.data?.line, 12);
    assert.equal(events[0]?.data?.col, 34);
    assert.equal(events[1]?.msg, 'unhandled_rejection');
    assert.equal(events[1]?.data?.message, 'async failed');
    assert.equal(events[2]?.data?.label, 'plain reason');
    assert.equal(events[3]?.data?.label, '[object]');
    assert.ok(!JSON.stringify(events).includes('"secret"'));
  } finally {
    logger.dispose();
  }
  assert.equal(win.listenerCount('error'), 0);
  assert.equal(win.listenerCount('unhandledrejection'), 0);
  assert.equal(win.listenerCount('pagehide'), 0);
});

test('100 reconnects in a 60s window collapse to a handful of events', async () => {
  let now = 1_000_000;
  const { logger, calls } = makeLogger({ now: () => now });
  for (let index = 0; index < 100; index += 1) {
    logger.log('info', 'ws_open', { openedOnce: index > 0, attempt: index });
    logger.log('info', 'ws_closed', { code: 1006, wasClean: false, opened: true, retryAttempt: index, reason: '' });
    now += 100;
  }
  now += CLIENT_LOG_WS_WINDOW_MS;
  logger.log('info', 'ws_open', { openedOnce: true, attempt: 100 });
  logger.log('info', 'ws_closed', { code: 1000, wasClean: true, opened: true, retryAttempt: 0, reason: 'bye' });

  const events = await flushAndEvents(logger, calls);
  assert.equal(events.length, 6, 'first + summary + new, for open and closed');
  const summaries = events.filter((event) => event.data?.suppressed === 99);
  assert.equal(summaries.length, 2);
  assert.equal(events.filter((event) => event.msg === 'ws_open').length, 3);
  assert.equal(events.filter((event) => event.msg === 'ws_closed').length, 3);
});

test('pagehide summarizes suppressed socket events and flushes with keepalive', async () => {
  const { logger, calls } = makeLogger();
  const target = fakeConsole();
  const win = fakeWindow();
  logger.install({ window: win.window, console: target.console });
  try {
    logger.log('info', 'ws_open', { openedOnce: false, attempt: 0 });
    logger.log('info', 'ws_open', { openedOnce: true, attempt: 1 });
    logger.log('info', 'ws_open', { openedOnce: true, attempt: 2 });
    win.dispatch('pagehide');
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.init?.keepalive, true);
    const events = calls[0]?.body?.events ?? [];
    assert.equal(events.length, 2);
    assert.equal(events[0]?.data?.suppressed, undefined);
    assert.equal(events[1]?.data?.suppressed, 2);
  } finally {
    logger.dispose();
  }
});

test('draft reconciliation events keep fixed levels, accept result, and drop content or unknown keys', async () => {
  const { logger, calls } = makeLogger();
  logger.log('error', 'draft_unconfirmed', {
    reason: 'detail_failed',
    code: 'http_409',
    source: 'hello',
    result: 'promoted',
    text: '不要落盘的正文',
    name: 'draft.png',
  });
  logger.log('error', 'draft_recheck', { result: 'unconfirmed', reason: 'partial_timeout', code: 'timeout' });
  logger.log('info', 'draft_rollback', { reason: 'user_restore', name: 'draft.png' });
  logger.log('error', 'draft_abandoned', { source: 'candidate', runId: 'run-1' });

  const events = await flushAndEvents(logger, calls);
  assert.deepEqual(
    events.map((event) => ({ msg: event.msg, level: event.level })),
    [
      { msg: 'draft_unconfirmed', level: 'warn' },
      { msg: 'draft_recheck', level: 'info' },
      { msg: 'draft_rollback', level: 'info' },
      { msg: 'draft_abandoned', level: 'info' },
    ],
  );
  assert.deepEqual(events[0]?.data, {
    result: 'promoted',
    reason: 'detail_failed',
    code: 'http_409',
    source: 'hello',
  });
  assert.deepEqual(events[1]?.data, { result: 'unconfirmed', reason: 'partial_timeout', code: 'timeout' });
  assert.deepEqual(events[2]?.data, { reason: 'user_restore' });
  assert.deepEqual(events[3]?.data, { source: 'candidate' });
  const serialized = JSON.stringify(events);
  assert.equal(serialized.includes('不要落盘'), false);
  assert.equal(serialized.includes('draft.png'), false);
  assert.equal(serialized.includes('run-1'), false);
});
