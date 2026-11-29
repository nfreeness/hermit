import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BUDGETS, checkBudgets } from './budget.js';

test('a run under every ceiling has no failures', () => {
  const failures = checkBudgets({ coldBuildMs: 1_000, restartMs: 200, peakRssMB: 100 }, BUDGETS.smoke);
  assert.deepEqual(failures, []);
});

test('a missing measurement is skipped, not treated as zero', () => {
  assert.deepEqual(checkBudgets({}, BUDGETS.smoke), []);
  assert.deepEqual(checkBudgets({ appendP95Ms: 999_999 }, BUDGETS.real), []);
});

test('a measurement over its ceiling is reported with the effective budget', () => {
  const failures = checkBudgets({ coldBuildMs: 50_000 }, BUDGETS.smoke, 2);
  assert.equal(failures.length, 1);
  assert.equal(failures[0]?.metric, 'coldBuildMs');
  assert.equal(failures[0]?.budget, BUDGETS.smoke.coldBuildMs * 2);
});

test('the factor applies to every ceiling', () => {
  assert.deepEqual(checkBudgets({ coldBuildMs: 30_000 }, BUDGETS.smoke, 1.5), []);
  assert.equal(checkBudgets({ coldBuildMs: 30_001 }, BUDGETS.smoke, 1.5).length, 1);
});

test('a non-positive factor is rejected', () => {
  assert.throws(() => checkBudgets({}, BUDGETS.smoke, 0), /positive/);
  assert.throws(() => checkBudgets({}, BUDGETS.smoke, Number.NaN), /positive/);
});
