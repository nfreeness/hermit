import assert from 'node:assert/strict';
import test from 'node:test';
import { consumeUnreadSuppression, suppressAutoUnread } from './unread-guard.js';

test('a suppression is consumed once, not by wall clock alone', () => {
  suppressAutoUnread('session-a');
  assert.equal(consumeUnreadSuppression('session-a'), true);
  assert.equal(consumeUnreadSuppression('session-a'), false);
  assert.equal(consumeUnreadSuppression('session-b'), false);
});
