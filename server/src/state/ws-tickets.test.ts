import assert from 'node:assert/strict';
import test from 'node:test';
import { consumeWsTicket, discardLegacyWsTickets, issueWsTicket, sanitizeWsClient } from './ws-tickets.js';

const identity = { deviceId: 'device-1', legacy: false };

test('a ticket is spent exactly once', () => {
  const ticket = issueWsTicket(identity);
  assert.deepEqual(consumeWsTicket(ticket), identity);
  assert.equal(consumeWsTicket(ticket), null);
});

test('tickets are unique and carry their own identity', () => {
  const first = issueWsTicket(identity);
  const second = issueWsTicket({ deviceId: 'device-2', legacy: true });
  assert.notEqual(first, second);
  assert.deepEqual(consumeWsTicket(second), { deviceId: 'device-2', legacy: true });
  assert.deepEqual(consumeWsTicket(first), identity);
});

test('rejects unknown and malformed tickets', () => {
  assert.equal(consumeWsTicket('not-a-ticket'), null);
  assert.equal(consumeWsTicket(''), null);
  assert.equal(consumeWsTicket(42), null);
  assert.equal(consumeWsTicket(undefined), null);
});

test('discarding legacy tickets leaves paired-device tickets alone', () => {
  const legacy = issueWsTicket({ deviceId: 'legacy', legacy: true });
  const device = issueWsTicket(identity);
  discardLegacyWsTickets();
  assert.equal(consumeWsTicket(legacy), null);
  assert.deepEqual(consumeWsTicket(device), identity);
});

test('a ticket carries its validated client descriptor', () => {
  const client = { clientId: '0123456789abcdef01', app: 'desktop' as const, appVersion: '1.2.3' };
  const ticket = issueWsTicket({ ...identity, client });
  assert.deepEqual(consumeWsTicket(ticket), { ...identity, client });
});

test('sanitizeWsClient accepts existing tab ids and validates each field on its own', () => {
  assert.deepEqual(sanitizeWsClient({ clientId: '0123456789abcdef01', app: 'web', appVersion: '0.2.0' }), {
    clientId: '0123456789abcdef01',
    app: 'web',
    appVersion: '0.2.0',
  });
  // The fallback id from a browser with blocked storage is 12 base36 chars.
  assert.deepEqual(sanitizeWsClient({ clientId: 'k3j4h5g6f7d8' }), { clientId: 'k3j4h5g6f7d8' });
  for (const app of ['desktop', 'web', 'ios', 'android']) {
    assert.equal(sanitizeWsClient({ app })?.app, app);
  }

  // One malformed field is dropped without discarding the valid ones.
  assert.deepEqual(sanitizeWsClient({ clientId: 'bad id!', app: 'desktop', appVersion: '1.0' }), {
    app: 'desktop',
    appVersion: '1.0',
  });
  assert.deepEqual(sanitizeWsClient({ clientId: 'tab-1', app: 'tv', appVersion: 'x'.repeat(65) }), {
    clientId: 'tab-1',
  });
  assert.equal(sanitizeWsClient({ clientId: '', app: 42, appVersion: null }), null);
  assert.equal(sanitizeWsClient(null), null);
  assert.equal(sanitizeWsClient('tab-1'), null);
  assert.equal(sanitizeWsClient(['tab-1']), null);
});
