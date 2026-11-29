import assert from 'node:assert/strict';
import test from 'node:test';

import { syncServerClock } from '../../web/src/state/serverClock.ts';
import { formatSessionListTime } from '../../web/src/utils/time.ts';

syncServerClock(undefined, 'UTC');

const now = Date.parse('2026-11-10T12:00:00.000Z');

test('the session list keeps the date whole and drops the clock once it is not today', () => {
  assert.equal(formatSessionListTime('2026-11-10T08:12:00.000Z', now), '08:12');
  assert.equal(formatSessionListTime('2026-11-09T08:12:00.000Z', now), '昨天 08:12');
  assert.equal(formatSessionListTime('2026-11-08T08:12:00.000Z', now), '11月8日');
  assert.equal(formatSessionListTime('2024-11-09T08:12:00.000Z', now), '2024年11月9日');
});

test('a missing or invalid timestamp leaves the column empty', () => {
  assert.equal(formatSessionListTime('', now), '');
  assert.equal(formatSessionListTime(null, now), '');
  assert.equal(formatSessionListTime('not a date', now), '');
});
