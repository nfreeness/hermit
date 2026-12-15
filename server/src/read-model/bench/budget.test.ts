import assert from 'node:assert/strict';
import { test } from 'node:test';
import { READ_MODEL_BUDGETS, checkReadModelBudgets, checkWallRegression } from './budget.js';

test('a run under every ceiling has no failures', () => {
  const failures = checkReadModelBudgets(
    { singleRssMB: 100, singleTextRssMB: 110, peakRssMB: 400, coldBuildMs: 1_000 },
    READ_MODEL_BUDGETS.smoke,
  );
  assert.deepEqual(failures, []);
});

test('a missing measurement is skipped, not treated as zero', () => {
  assert.deepEqual(checkReadModelBudgets({}, READ_MODEL_BUDGETS.smoke), []);
});

test('a measurement over its ceiling is reported with the effective budget', () => {
  const failures = checkReadModelBudgets({ singleRssMB: 500 }, READ_MODEL_BUDGETS.real, 2);
  assert.equal(failures.length, 1);
  assert.equal(failures[0]?.metric, 'singleRssMB');
  assert.equal(failures[0]?.budget, 400);
});

test('a non-positive factor is rejected', () => {
  assert.throws(() => checkReadModelBudgets({}, READ_MODEL_BUDGETS.smoke, 0), /positive/);
  assert.throws(() => checkReadModelBudgets({}, READ_MODEL_BUDGETS.smoke, Number.NaN), /positive/);
});

test('wall regression warns above 1.5x and fails above 2x', () => {
  const baseline = { singleMs: 500, singleTextMs: 500, coldBuildMs: 10_000 };
  const target = checkWallRegression({ singleMs: 800, singleTextMs: 500, coldBuildMs: 10_000 }, baseline);
  assert.equal(
    target.every((entry) => !entry.failure),
    true,
  );
  assert.equal(target.find((entry) => entry.metric === 'singleMs')?.target, false);

  const hard = checkWallRegression({ singleMs: 1_001 }, baseline);
  assert.equal(hard[0]?.failure, true);
  assert.equal(hard[0]?.ratio, 2.002);
});

test('missing baseline values are skipped', () => {
  assert.deepEqual(checkWallRegression({ singleMs: 100 }, {}), []);
});
