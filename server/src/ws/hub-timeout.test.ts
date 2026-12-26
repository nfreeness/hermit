import assert from 'node:assert/strict';
import test from 'node:test';
import { createHubTailHarness } from './hub-tail-test-harness.js';

/**
 * Visible sockets keep the strict deadline; hidden sockets get a bounded grace
 * so a throttled background window survives, while an unreachable one still
 * loses its record. Hidden viewer semantics stay unchanged.
 */
const harness = await createHubTailHarness({ sessions: ['timeout-session'] });
const { hub, connections } = harness;

test.after(async () => {
  await harness.close();
});

function tick(): void {
  (hub as unknown as { tick: () => void }).tick();
}

function clientCount(): number {
  return (hub as unknown as { clients: Map<unknown, unknown> }).clients.size;
}

function expire(client: { state: { lastSeen: number } }, ageMs: number): void {
  client.state.lastSeen = Date.now() - ageMs;
}

test('a silent visible client is dropped at the strict timeout', () => {
  const client = harness.addClient({ visible: true });
  expire(client, connections.CONNECTION_TIMEOUT_MS + 100);
  tick();
  assert.equal(client.closed, true);
  assert.equal(clientCount(), 0);
});

test('a silent hidden client survives the strict timeout but is dropped at the hidden grace', () => {
  const client = harness.addClient({ visible: false });
  expire(client, connections.CONNECTION_TIMEOUT_MS + 5_000);
  tick();
  assert.equal(client.closed, false, 'hidden grace is separate from the visible deadline');
  assert.equal(clientCount(), 1);

  expire(client, connections.HIDDEN_CONNECTION_TIMEOUT_MS + 100);
  tick();
  assert.equal(client.closed, true);
  assert.equal(clientCount(), 0);
});

test('a hidden client becoming visible is held to the strict deadline immediately', async () => {
  const client = harness.addClient({ visible: false });
  expire(client, connections.CONNECTION_TIMEOUT_MS + 5_000);
  await client.deliver({ type: 'client_state', visible: true, viewingOnly: false, sessionId: null, capabilities: [] });
  tick();
  assert.equal(client.closed, true);
  assert.equal(clientCount(), 0);
});

test('hidden clients still do not count as visible viewers', () => {
  const client = harness.addClient({ visible: true, viewing: 'timeout-session' });
  assert.equal(connections.hasVisibleViewer('timeout-session'), true);
  connections.setConnectionVisible(client.state.record, false);
  assert.equal(connections.hasVisibleViewer('timeout-session'), false);
  harness.dropClient(client);
});
