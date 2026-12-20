import assert from 'node:assert/strict';
import test from 'node:test';
import type { TurnInfo } from '@hermit/protocol';
import { applyRecordedTurnDurations, turnDurationsDigest } from './turn-duration-overlay.js';

function turn(id: string, extra: Partial<TurnInfo> = {}): TurnInfo {
  return { id, startedAt: null, endedAt: null, source: 'span', ...extra };
}

test('a recorded duration overrides native and span turns without changing source or inputs', () => {
  const native = turn('native', { durationMs: 2_000, source: 'native' });
  const span = turn('span', { durationMs: 5_000, source: 'span' });
  const unrecorded = turn('span-only', { durationMs: 9_000, source: 'span' });
  const turns = [native, span, unrecorded];
  const recorded = { native: 4_500, span: 7_777 };

  const applied = applyRecordedTurnDurations(turns, recorded);
  assert.ok(applied);
  assert.notEqual(applied, turns);
  assert.deepEqual(applied[0], { ...native, durationMs: 4_500 });
  assert.equal(applied[0]?.source, 'native');
  assert.deepEqual(applied[1], { ...span, durationMs: 7_777 });
  assert.equal(applied[1]?.source, 'span');
  assert.equal(applied[2], unrecorded, 'a turn without a record keeps the same object');
  assert.equal(applied[2]?.durationMs, 9_000);

  // Inputs and the record map stay untouched.
  assert.equal(native.durationMs, 2_000);
  assert.equal(span.durationMs, 5_000);
  assert.equal(turns[0], native);
  assert.deepEqual(recorded, { native: 4_500, span: 7_777 });
});

test('no turns or no recorded keys returns the input array itself', () => {
  const turns = [turn('a', { durationMs: 1_000, source: 'span' })];
  assert.equal(applyRecordedTurnDurations(turns, {}), turns);
  const empty: TurnInfo[] = [];
  assert.equal(applyRecordedTurnDurations(empty, { a: 1 }), empty);
  assert.equal(applyRecordedTurnDurations(undefined, { a: 1 }), undefined);
});

test('unrecorded turns still get the parser fallback and records never invent durations', () => {
  const turns = [turn('a', { durationMs: 1_000, source: 'native' }), turn('b', { source: 'span' })];
  const applied = applyRecordedTurnDurations(turns, { a: Number.NaN, b: -5 });
  assert.equal(applied, turns, 'invalid values are ignored like absent records');
});

test('prototype-inherited members are never applied', () => {
  const turns = [turn('toString'), turn('constructor'), turn('inherited'), turn('own')];
  const proto = { toString: 4_000, constructor: 5_000, inherited: 6_000 };
  const hostile = Object.assign(Object.create(proto) as Record<string, number>, { own: 1_200 });

  const applied = applyRecordedTurnDurations(turns, hostile);
  assert.ok(applied);
  assert.equal(applied[0], turns[0]);
  assert.equal(applied[0]?.durationMs, undefined, 'toString is not read from Object.prototype');
  assert.equal(applied[1], turns[1]);
  assert.equal(applied[2], turns[2], 'inherited members are not records');
  assert.equal(applied[3]?.durationMs, 1_200);
});

test('recorded digest is order-independent, stable and separates empty from non-empty', () => {
  assert.equal(turnDurationsDigest(undefined), '');
  assert.equal(turnDurationsDigest(null), '');
  assert.equal(turnDurationsDigest({}), '');
  const a = turnDurationsDigest({ b: 2, a: 1 });
  assert.notEqual(a, '');
  assert.equal(a, turnDurationsDigest({ a: 1, b: 2 }));
  assert.notEqual(a, turnDurationsDigest({ a: 1, b: 3 }));
  assert.notEqual(a, turnDurationsDigest({ a: 1 }));
  assert.notEqual(turnDurationsDigest({ a: 1 }), '', 'non-empty never collides with empty');

  const proto = { inherited: 9 };
  const digest = turnDurationsDigest(Object.assign(Object.create(proto), { a: 1 }));
  assert.equal(digest, turnDurationsDigest({ a: 1 }), 'inherited keys are ignored');
});
