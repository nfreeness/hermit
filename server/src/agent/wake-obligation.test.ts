import assert from 'node:assert/strict';
import test from 'node:test';
import { WAKE_HARD_LIMIT_MS, WakeObligation } from './wake-obligation.js';

const T0 = 1_000_000;

test('a settled background task owes a wake until a real turn clears it', () => {
  const wake = new WakeObligation();
  assert.equal(wake.pending(), false);
  assert.equal(wake.expired(T0), false);

  wake.enter(T0);
  assert.equal(wake.pending(), true);
  assert.equal(wake.expired(T0), false);
  assert.equal(wake.expired(T0 + WAKE_HARD_LIMIT_MS - 1), false);
  assert.equal(wake.expired(T0 + WAKE_HARD_LIMIT_MS), true);

  wake.clear();
  assert.equal(wake.pending(), false);
  assert.equal(wake.expired(T0 + WAKE_HARD_LIMIT_MS * 2), false);
});

test('a long task cannot spend the guard before the wait begins', () => {
  const wake = new WakeObligation();
  // Task A settles at T0 while task B is still running.
  wake.enter(T0);
  // B runs well past the guard, then leaves and the run starts waiting.
  const waitingAt = T0 + WAKE_HARD_LIMIT_MS * 2;
  wake.beginWaiting(waitingAt);

  // The wait gets its full window; it must not expire the moment it begins.
  assert.equal(wake.expired(waitingAt + 1), false);
  assert.equal(wake.remainingMs(waitingAt), WAKE_HARD_LIMIT_MS);
  assert.equal(wake.expired(waitingAt + WAKE_HARD_LIMIT_MS), true);
});

test('progress frames extend the guard but do not answer the debt', () => {
  const wake = new WakeObligation();
  wake.enter(T0);
  wake.beginWaiting(T0);
  const late = T0 + WAKE_HARD_LIMIT_MS - 1;
  wake.progress(late);

  assert.equal(wake.pending(), true);
  assert.equal(wake.expired(T0 + WAKE_HARD_LIMIT_MS), false);
  assert.equal(wake.remainingMs(late), WAKE_HARD_LIMIT_MS);
  assert.equal(wake.expired(late + WAKE_HARD_LIMIT_MS), true);
});

test('progress and beginWaiting do nothing without an owed wake', () => {
  const wake = new WakeObligation();
  wake.progress(T0 + WAKE_HARD_LIMIT_MS * 2);
  wake.beginWaiting(T0 + WAKE_HARD_LIMIT_MS * 2);
  assert.equal(wake.pending(), false);
  assert.equal(wake.remainingMs(T0 + WAKE_HARD_LIMIT_MS * 2), 0);
});
