import assert from 'node:assert/strict';
import test from 'node:test';
import { evictWeighted, totalWeight } from '../../web/src/state/memoryBudget.ts';

test('a cache within both limits keeps everything', () => {
  const weights = new Map([
    ['a', 10],
    ['b', 20],
  ]);
  assert.deepEqual(evictWeighted(weights.keys(), weights, 30, { entries: 8, weight: 4_000 }), []);
});

test('the oldest entries go first until the row budget fits', () => {
  const weights = new Map([
    ['a', 3_000],
    ['b', 2_000],
    ['c', 500],
  ]);
  const dropped = evictWeighted(weights.keys(), weights, 5_500, { entries: 8, weight: 4_000 });
  assert.deepEqual(dropped, ['a']);
});

test('the entry count still applies when the weights are small', () => {
  const weights = new Map([
    ['a', 1],
    ['b', 1],
    ['c', 1],
  ]);
  assert.deepEqual(evictWeighted(weights.keys(), weights, 3, { entries: 2, weight: 100 }), ['a']);
});

test('the protected conversation is skipped, not the eviction', () => {
  const weights = new Map([
    ['active', 9_000],
    ['b', 500],
  ]);
  const dropped = evictWeighted(weights.keys(), weights, 9_500, { entries: 8, weight: 4_000 }, 'active');
  assert.deepEqual(dropped, ['b']);
});

test('an oversized protected conversation leaves nothing to evict', () => {
  const weights = new Map([['active', 9_000]]);
  assert.deepEqual(evictWeighted(weights.keys(), weights, 9_000, { entries: 8, weight: 4_000 }, 'active'), []);
});

test('weights add up over the whole cache', () => {
  assert.equal(
    totalWeight(
      new Map([
        ['a', 2],
        ['b', 3],
      ]),
    ),
    5,
  );
  assert.equal(totalWeight(new Map()), 0);
});
