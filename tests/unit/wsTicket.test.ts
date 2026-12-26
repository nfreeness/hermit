import assert from 'node:assert/strict';
import test from 'node:test';
import { TicketGate, WS_TICKET_STALE_MS, WS_TICKET_TIMEOUT_MS } from '../../web/src/wsTicket.ts';
import { clientDescriptor, clientId, createWsTicket } from '../../web/src/api.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('a ticket request is single flight and settles back to idle', () => {
  const gate = new TicketGate();
  const first = gate.begin();
  assert.ok(first);
  assert.equal(gate.isPending, true);
  assert.equal(gate.begin(), null, 'a second non-forced request is skipped');
  gate.settle(first.generation);
  assert.equal(gate.isPending, false);
  const second = gate.begin();
  assert.ok(second);
  assert.notEqual(second.generation, first.generation);
  gate.settle(second.generation);
});

test('force supersedes a pending request, aborts it and invalidates its generation', () => {
  const gate = new TicketGate();
  const first = gate.begin();
  assert.ok(first);
  let aborted = false;
  first.signal.addEventListener('abort', () => {
    aborted = true;
  });
  const second = gate.begin(true);
  assert.ok(second);
  assert.equal(aborted, true, 'the superseded request is aborted');
  assert.equal(gate.isCurrent(first.generation), false);
  assert.equal(gate.isCurrent(second.generation), true);
  // A late settle of the superseded generation must not clear the new one.
  gate.settle(first.generation);
  assert.equal(gate.isPending, true);
  gate.settle(second.generation);
  assert.equal(gate.isPending, false);
});

test('a hanging request times out, clears pending and lets the next attempt start', async () => {
  let timedOut = 0;
  const gate = new TicketGate({ timeoutMs: 15, onTimeout: () => (timedOut += 1) });
  const first = gate.begin();
  assert.ok(first);
  let aborted = false;
  first.signal.addEventListener('abort', () => {
    aborted = true;
  });
  await sleep(40);
  assert.equal(timedOut, 1);
  assert.equal(aborted, true);
  assert.equal(gate.isPending, false, 'a timed-out request does not lock the gate');
  assert.equal(gate.isCurrent(first.generation), false, 'its generation is invalidated');
  // The late rejection of the hung promise settles harmlessly and the next
  // resume can mint a fresh ticket immediately.
  gate.settle(first.generation);
  const next = gate.begin();
  assert.ok(next);
  gate.settle(next.generation);
});

test('resume supersedes a pending ticket only after the stale threshold', async () => {
  let now = 1_000;
  const gate = new TicketGate({ timeoutMs: 10_000, now: () => now });
  const first = gate.begin();
  assert.ok(first);
  now += WS_TICKET_STALE_MS - 1;
  assert.equal(gate.isStale(), false);
  // online/pageshow while fresh: non-forced begin returns null (still single flight).
  assert.equal(gate.begin(gate.isStale()), null);
  now += 1;
  assert.equal(gate.isStale(), true);
  const forced = gate.begin(gate.isStale());
  assert.ok(forced, 'a stale pending ticket is superseded on resume');
  assert.equal(forced.generation, first.generation + 1);
  gate.settle(forced.generation);
  assert.equal(gate.isPending, false);
});

test('cancel invalidates the generation and isExpired reports the deadline', () => {
  let now = 5_000;
  const gate = new TicketGate({ timeoutMs: 2_000, now: () => now });
  assert.equal(gate.pendingStartedAt(), null);
  assert.equal(gate.pendingGeneration(), null);
  const first = gate.begin();
  assert.ok(first);
  assert.equal(gate.pendingStartedAt(), 5_000);
  assert.equal(gate.pendingGeneration(), first.generation);
  assert.equal(gate.isExpired(6_999), false);
  assert.equal(gate.isExpired(7_000), true);
  let aborted = false;
  first.signal.addEventListener('abort', () => {
    aborted = true;
  });
  gate.cancel(first.generation + 1);
  assert.equal(gate.isPending, true, 'a mismatched generation leaves the pending request alone');
  gate.cancel(first.generation);
  assert.equal(gate.isPending, false);
  assert.equal(aborted, true);
  assert.equal(gate.isCurrent(first.generation), false, 'cancelled generation is invalidated');
  assert.equal(gate.pendingStartedAt(), null);
  assert.equal(gate.isExpired(99_999), false);
});

test('reset aborts an in-flight request on dispose', () => {
  const gate = new TicketGate();
  const request = gate.begin();
  assert.ok(request);
  let aborted = false;
  request.signal.addEventListener('abort', () => {
    aborted = true;
  });
  gate.reset();
  assert.equal(aborted, true);
  assert.equal(gate.isPending, false);
});

test('createWsTicket passes the abort signal to fetch and rejects when aborted', async () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {};
  let seenPath = '';
  let seenInit: RequestInit | undefined;
  try {
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      seenPath = String(input);
      seenInit = init;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    }) as typeof fetch;

    const controller = new AbortController();
    const pending = createWsTicket(controller.signal);
    assert.equal(seenPath, '/api/ws-ticket');
    assert.equal(seenInit?.method, 'POST');
    assert.equal(seenInit?.signal, controller.signal);
    controller.abort();
    await assert.rejects(pending, /aborted/);
  } finally {
    globalThis.fetch = originalFetch;
    (globalThis as { window?: unknown }).window = originalWindow;
  }
});

test('createWsTicket sends the client descriptor in the ticket body', async () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {};
  let seenBody: string | null | undefined;
  let seenContentType: string | null = null;
  try {
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      seenBody = init?.body as string | null | undefined;
      seenContentType = new Headers(init?.headers).get('content-type');
      return Promise.resolve(new Response(JSON.stringify({ ticket: 'ticket-1' }), { status: 200 }));
    }) as typeof fetch;
    const descriptor = clientDescriptor();
    const ticket = await createWsTicket(undefined, descriptor);
    assert.equal(ticket, 'ticket-1');
    assert.equal(seenContentType, 'application/json');
    assert.deepEqual(JSON.parse(seenBody ?? 'null'), { client: descriptor });
  } finally {
    globalThis.fetch = originalFetch;
    (globalThis as { window?: unknown }).window = originalWindow;
  }
});

test('clientDescriptor reuses the per-tab clientId and identifies each shell', () => {
  const originalWindow = (globalThis as { window?: unknown }).window;
  try {
    assert.match(clientId, /^[A-Za-z0-9_-]{1,64}$/);
    (globalThis as { window?: unknown }).window = {};
    assert.deepEqual(clientDescriptor(), { clientId, app: 'web' });
    assert.equal('appVersion' in clientDescriptor(), false);

    (globalThis as { window?: unknown }).window = { hermitDesktop: { appVersion: '1.2.3' } };
    assert.deepEqual(clientDescriptor(), { clientId, app: 'desktop', appVersion: '1.2.3' });

    // An older desktop shell has no appVersion field; the descriptor omits it.
    (globalThis as { window?: unknown }).window = { hermitDesktop: {} };
    assert.deepEqual(clientDescriptor(), { clientId, app: 'desktop' });

    (globalThis as { window?: unknown }).window = {
      hermitMobile: { platform: 'ios', appVersion: '2.0.0' },
    };
    assert.deepEqual(clientDescriptor(), { clientId, app: 'ios', appVersion: '2.0.0' });

    (globalThis as { window?: unknown }).window = {
      hermitMobile: { platform: 'android', appVersion: '' },
    };
    assert.deepEqual(clientDescriptor(), { clientId, app: 'android' });
  } finally {
    (globalThis as { window?: unknown }).window = originalWindow;
  }
});

test('the default ticket timeout is shorter than the pair request timeout', () => {
  assert.ok(WS_TICKET_TIMEOUT_MS <= 15_000);
  assert.ok(WS_TICKET_STALE_MS <= WS_TICKET_TIMEOUT_MS);
});
