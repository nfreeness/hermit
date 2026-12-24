import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { compareOrder, orderAfter } from '@hermit/protocol';
import { DETAIL_CLOCK_BLOCK_SEQ, DetailClock } from './detail-clock.js';

function tempFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-detail-clock-'));
  return path.join(dir, 'clock.sqlite');
}

test('clock orders increase numerically across block boundaries and same-ms bursts', () => {
  const file = tempFile();
  const clock = new DetailClock({ file, now: () => 1_700_000_000_000, logger: { warn() {} } });
  const orders: import('@hermit/protocol').Order[] = [];
  const count = DETAIL_CLOCK_BLOCK_SEQ * 3 + 7;
  for (let index = 0; index < count; index += 1) orders.push(clock.next());
  for (let index = 1; index < orders.length; index += 1) {
    const previous = orders[index - 1]!;
    const current = orders[index]!;
    assert.equal(previous.epoch, current.epoch);
    assert.ok((compareOrder(previous, current) ?? 0) < 0, `order ${index} should increase`);
    assert.ok(orderAfter(current, previous));
  }
  const stats = clock.stats();
  assert.ok(stats.blocksReserved >= 4);
  assert.equal(stats.issued, count);
  clock.close();
});

test('clock survives restart and wall-clock rollback without reusing orders', () => {
  const file = tempFile();
  const first = new DetailClock({ file, now: () => 5_000, logger: { warn() {} } });
  const recent = [];
  for (let index = 0; index < 5; index += 1) recent.push(first.next());
  const last = recent[recent.length - 1]!;
  first.close();

  const second = new DetailClock({ file, now: () => 1_000, logger: { warn() {} } });
  assert.equal(second.epoch, last.epoch);
  const restored = second.reservedUntil;
  assert.ok(restored.ms > last.ms || (restored.ms === last.ms && restored.seq >= last.seq));
  const next = second.next();
  assert.ok(orderAfter(next, last));
  assert.ok(orderAfter(next, restored));
  second.close();
});

test('corrupt clock file is quarantined and gets a new epoch', () => {
  const file = tempFile();
  fs.writeFileSync(file, 'this is not a sqlite database');
  const warnings: string[] = [];
  const clock = new DetailClock({
    file,
    now: () => 2_000,
    logger: { warn: (message) => warnings.push(message) },
  });
  assert.ok(clock.epoch.length > 0);
  assert.deepEqual(warnings, ['detail_clock_quarantined']);
  const entries = fs.readdirSync(path.dirname(file));
  assert.ok(entries.some((name) => name.includes('.corrupt-')));
  const first = clock.next();
  assert.equal(first.epoch, clock.epoch);
  clock.close();
});

test('unknown clock schema version is quarantined and rebuilt', () => {
  const file = tempFile();
  const db = new DatabaseSync(file);
  db.exec('PRAGMA user_version = 999');
  db.close();
  const clock = new DetailClock({ file, now: () => 3_000, logger: { warn() {} } });
  const order = clock.next();
  assert.equal(order.epoch, clock.epoch);
  assert.equal(clock.stats().quarantined, 1);
  clock.close();
});
