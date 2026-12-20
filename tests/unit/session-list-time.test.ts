import assert from 'node:assert/strict';
import test from 'node:test';

import { syncServerClock } from '../../web/src/state/serverClock.ts';
import { formatRelativeTime, formatSessionListTime } from '../../web/src/utils/time.ts';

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

test('the hover card time says how long ago in the coarsest useful unit', () => {
  assert.equal(formatRelativeTime('2026-11-10T11:59:30.000Z', now), '刚刚');
  assert.equal(formatRelativeTime('2026-11-10T11:55:00.000Z', now), '5 分钟前');
  assert.equal(formatRelativeTime('2026-11-10T08:00:00.000Z', now), '4 小时前');
  assert.equal(formatRelativeTime('2026-11-09T12:00:00.000Z', now), '1 天前');
  // A future server timestamp (clock skew) and an unparseable value read as
  // just now rather than a negative age.
  assert.equal(formatRelativeTime('2026-11-10T12:05:00.000Z', now), '刚刚');
  assert.equal(formatRelativeTime('not a date', now), '刚刚');
});
