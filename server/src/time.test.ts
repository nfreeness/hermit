import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addDays,
  dayAndHour,
  dayKey,
  dayRange,
  daysBetween,
  hourOfDay,
  isValidDayKey,
  startOfDay,
  zonedParts,
} from './time.js';

test('startOfDay resolves midnight in the requested zone, not UTC', () => {
  assert.equal(startOfDay('2026-01-01', 'UTC').toISOString(), '2026-01-01T00:00:00.000Z');
  assert.equal(startOfDay('2026-01-01', 'Asia/Shanghai').toISOString(), '2025-12-31T16:00:00.000Z');
  assert.equal(startOfDay('2026-01-01', 'America/New_York').toISOString(), '2026-01-01T05:00:00.000Z');
  assert.equal(startOfDay('2026-07-01', 'America/New_York').toISOString(), '2026-07-01T04:00:00.000Z');
  assert.equal(startOfDay('2026-01-01', 'Europe/Berlin').toISOString(), '2025-12-31T23:00:00.000Z');
});

test('startOfDay is correct on both sides of a DST transition', () => {
  // US DST starts 2026-03-08 02:00 and ends 2026-11-01 02:00.
  assert.equal(startOfDay('2026-03-08', 'America/New_York').toISOString(), '2026-03-08T05:00:00.000Z');
  assert.equal(startOfDay('2026-03-09', 'America/New_York').toISOString(), '2026-03-09T04:00:00.000Z');
  assert.equal(startOfDay('2026-11-01', 'America/New_York').toISOString(), '2026-11-01T04:00:00.000Z');
  assert.equal(startOfDay('2026-11-02', 'America/New_York').toISOString(), '2026-11-02T05:00:00.000Z');
  // EU DST starts 2026-03-29 02:00.
  assert.equal(startOfDay('2026-03-29', 'Europe/Berlin').toISOString(), '2026-03-28T23:00:00.000Z');
  assert.equal(startOfDay('2026-03-30', 'Europe/Berlin').toISOString(), '2026-03-29T22:00:00.000Z');
});

test('startOfDay finds the first instant of zones whose midnight is skipped', () => {
  // Santiago springs forward at 00:00 (23:59 -> 01:00) on 2026-09-06.
  const santiago = startOfDay('2026-09-06', 'America/Santiago');
  assert.equal(dayKey(santiago, 'America/Santiago'), '2026-09-06');
  assert.ok(!Number.isNaN(santiago.getTime()));

  // Havana springs forward at 00:00 on 2026-03-08.
  const havana = startOfDay('2026-03-08', 'America/Havana');
  assert.equal(dayKey(havana, 'America/Havana'), '2026-03-08');
  assert.ok(!Number.isNaN(havana.getTime()));
});

test('startOfDay round-trips every hour of a DST day', () => {
  for (const zone of ['UTC', 'Asia/Shanghai', 'America/New_York', 'Europe/Berlin']) {
    for (const day of ['2026-03-08', '2026-11-01', '2026-03-29', '2026-10-25']) {
      const start = startOfDay(day, zone);
      assert.equal(dayKey(start, zone), day, `${zone} ${day}`);
      assert.equal(hourOfDay(start, zone), 0, `${zone} ${day}`);
      assert.equal(startOfDay(dayKey(start, zone), zone).getTime(), start.getTime(), `${zone} ${day} idempotent`);
    }
  }
});

test('dayKey and hourOfDay use the server zone', () => {
  assert.equal(dayKey('2025-12-31T15:59:59.999Z', 'Asia/Shanghai'), '2025-12-31');
  assert.equal(dayKey('2025-12-31T16:00:00.000Z', 'Asia/Shanghai'), '2026-01-01');
  assert.equal(hourOfDay('2025-12-31T16:00:00.000Z', 'Asia/Shanghai'), 0);
  assert.equal(hourOfDay('2025-12-31T16:00:00.000Z', 'UTC'), 16);
  assert.equal(dayKey('not-a-date'), '');
});

test('dayKey keeps a UTC instant on the previous day west of UTC', () => {
  // 01:00Z is still 01-04 in a UTC-11 zone. The costs page only materializes
  // the server zone and UTC, but the day-key helper itself is zone-complete.
  assert.equal(dayKey('2026-01-05T01:00:00.000Z', 'Pacific/Pago_Pago'), '2026-01-04');
  assert.equal(dayKey('2026-01-05T01:00:00.000Z', 'UTC'), '2026-01-05');
});

test('dayAndHour agrees with dayKey and hourOfDay', () => {
  const instants = ['2025-12-31T15:59:59.999Z', '2025-12-31T16:00:00.000Z', '2025-06-15T07:45:00.000Z'];
  for (const timeZone of ['Asia/Shanghai', 'UTC', 'America/New_York']) {
    for (const instant of instants) {
      assert.deepEqual(dayAndHour(instant, timeZone), {
        day: dayKey(instant, timeZone),
        hour: hourOfDay(instant, timeZone),
      });
    }
  }
  assert.deepEqual(dayAndHour('not-a-date'), { day: null, hour: 0 });
});

test('zonedParts reads wall-clock fields in the zone', () => {
  const parts = zonedParts(new Date('2025-12-31T16:34:56.789Z'), 'Asia/Shanghai');
  assert.deepEqual(parts, {
    year: 2026,
    month: 1,
    day: 1,
    hour: 0,
    minute: 34,
    second: 56,
    millisecond: 789,
  });
});

test('calendar arithmetic is zone-free and handles leap days', () => {
  assert.equal(addDays('2024-02-28', 1), '2024-02-29');
  assert.equal(addDays('2024-02-29', 1), '2024-03-01');
  assert.equal(addDays('2026-12-31', 1), '2027-01-01');
  assert.equal(addDays('2026-01-01', -1), '2025-12-31');
  assert.equal(addDays('bogus', 1), 'bogus');
  assert.equal(daysBetween('2026-03-07', '2026-03-09'), 2);
});

test('dayRange spans month and DST boundaries', () => {
  assert.deepEqual(dayRange('2026-02-27', '2026-03-02'), ['2026-02-27', '2026-02-28', '2026-03-01', '2026-03-02']);
  assert.deepEqual(dayRange('2026-03-07', '2026-03-09'), ['2026-03-07', '2026-03-08', '2026-03-09']);
  assert.deepEqual(dayRange('2026-03-09', '2026-03-07'), []);
  assert.deepEqual(dayRange('bad', '2026-03-07'), []);
});

test('isValidDayKey rejects impossible dates', () => {
  assert.equal(isValidDayKey('2026-01-01'), true);
  assert.equal(isValidDayKey('2024-02-29'), true);
  assert.equal(isValidDayKey('2026-02-29'), false);
  assert.equal(isValidDayKey('2026-13-01'), false);
  assert.equal(isValidDayKey('2026-1-1'), false);
  assert.equal(isValidDayKey(''), false);
});
