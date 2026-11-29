import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_RESTART_ATTEMPTS, restartDelay } from '../../desktop/electron/restartPolicy.ts';

test('restart delays double until the cap', () => {
  assert.equal(restartDelay(1), 1_000);
  assert.equal(restartDelay(2), 2_000);
  assert.equal(restartDelay(3), 4_000);
  assert.equal(restartDelay(4), 8_000);
  assert.equal(restartDelay(5), 16_000);
  assert.equal(restartDelay(6), 30_000);
});

test('a nonsense attempt still waits instead of spinning', () => {
  assert.equal(restartDelay(0), 1_000);
  assert.equal(restartDelay(-3), 1_000);
  assert.equal(restartDelay(2.7), 2_000);
});

test('no attempt in the budget exceeds the cap', () => {
  for (let attempt = 1; attempt <= MAX_RESTART_ATTEMPTS; attempt += 1) {
    assert.ok(restartDelay(attempt) <= 30_000);
  }
});
