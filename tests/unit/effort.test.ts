import assert from 'node:assert/strict';
import test from 'node:test';
import type { EffortLevel, ModelInfo } from '@hermit/protocol';
import { effortOptions, resolveEffort } from '../../web/src/utils/effort.ts';

const ALL: EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const model = (patch: Partial<ModelInfo>): ModelInfo => ({
  value: 'test',
  displayName: 'Test',
  ...patch,
});

test('an unknown or default model keeps every level selectable', () => {
  assert.deepEqual(effortOptions(null), ALL);
  assert.deepEqual(effortOptions(undefined), ALL);
  assert.deepEqual(effortOptions(model({})), ALL);
  assert.deepEqual(effortOptions(model({ supportsEffort: true })), ALL);
});

test('a model that reports no effort hides the row', () => {
  assert.deepEqual(effortOptions(model({ supportsEffort: false })), []);
  // Explicit false wins over a stale level list from an older CLI.
  assert.deepEqual(effortOptions(model({ supportsEffort: false, supportedEffortLevels: ['low', 'high'] })), []);
});

test('reported levels are offered in the CLI order', () => {
  assert.deepEqual(effortOptions(model({ supportedEffortLevels: ['low', 'medium', 'high'] })), [
    'low',
    'medium',
    'high',
  ]);
  // supportsEffort may be missing while levels are present.
  assert.deepEqual(effortOptions(model({ supportedEffortLevels: ['high', 'max'] })), ['high', 'max']);
});

test('preview keeps a supported level and ignores a null preference', () => {
  assert.equal(resolveEffort('high', ALL), 'high');
  assert.equal(resolveEffort(null, ALL), null);
  assert.equal(resolveEffort('high', []), null);
});

test('preview picks the nearest level and ties go to the higher one', () => {
  assert.equal(resolveEffort('xhigh', ['low', 'medium', 'high']), 'high');
  assert.equal(resolveEffort('max', ['low', 'medium', 'high']), 'high');
  assert.equal(resolveEffort('low', ['medium', 'high']), 'medium');
  assert.equal(resolveEffort('medium', ['low', 'high']), 'high');
  assert.equal(resolveEffort('xhigh', ['medium', 'max']), 'max');
  // Non-contiguous lists still use the global level order, not list position.
  assert.equal(resolveEffort('medium', ['low', 'max']), 'low');
});
