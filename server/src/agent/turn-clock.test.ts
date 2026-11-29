import assert from 'node:assert/strict';
import test from 'node:test';

import { activeMsAt, beginTurnClock, resumeTurnClock, settleTurnClock, startTurnClock } from './turn-clock.js';

test('a fresh turn has no banked time and its open segment grows', () => {
  const clock = startTurnClock(1_000);
  assert.equal(clock.turnStartedAt, new Date(1_000).toISOString());
  assert.equal(activeMsAt(clock, 1_000), 0);
  assert.equal(activeMsAt(clock, 4_000), 3_000);
});

test('a pause banks the segment and freezes the clock', () => {
  const clock = startTurnClock(1_000);
  settleTurnClock(clock, 4_000);
  assert.equal(clock.activeSince, null);
  assert.equal(activeMsAt(clock, 60_000), 3_000, 'waiting on background work is not activity');
});

test('settling twice does not double-count', () => {
  const clock = startTurnClock(1_000);
  settleTurnClock(clock, 4_000);
  settleTurnClock(clock, 9_000);
  assert.equal(clock.activeMs, 3_000);
});

test('resuming continues from the banked time', () => {
  const clock = startTurnClock(1_000);
  settleTurnClock(clock, 4_000);
  resumeTurnClock(clock, 60_000);
  assert.equal(activeMsAt(clock, 60_000), 3_000);
  assert.equal(activeMsAt(clock, 62_000), 5_000);
});

test('resuming twice keeps the first segment start', () => {
  const clock = startTurnClock(1_000);
  settleTurnClock(clock, 4_000);
  resumeTurnClock(clock, 10_000);
  resumeTurnClock(clock, 20_000);
  // 3s banked before the pause, then the segment that began at 10s; the
  // second resume must not move its start to 20s.
  assert.equal(activeMsAt(clock, 21_000), 14_000);
});

test('a new turn resets both the origin and the banked activity', () => {
  const clock = startTurnClock(1_000);
  settleTurnClock(clock, 4_000);
  beginTurnClock(clock, 100_000);
  assert.equal(clock.turnStartedAt, new Date(100_000).toISOString());
  assert.equal(activeMsAt(clock, 100_000), 0);
  assert.equal(activeMsAt(clock, 105_000), 5_000);
});

test('a clock never reports negative activity', () => {
  const clock = startTurnClock(5_000);
  assert.equal(activeMsAt(clock, 4_000), 0);
  settleTurnClock(clock, 4_000);
  assert.equal(clock.activeMs, 0);
});
