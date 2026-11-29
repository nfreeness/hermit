import assert from 'node:assert/strict';
import test from 'node:test';
import { consumeWsTicket, discardLegacyWsTickets, issueWsTicket } from './ws-tickets.js';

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
