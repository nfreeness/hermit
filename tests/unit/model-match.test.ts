import assert from 'node:assert/strict';
import test from 'node:test';
import type { ModelInfo } from '@hermit/protocol';
import { canonicalModel, findModel } from '../../web/src/utils/model-match.ts';

const models: ModelInfo[] = [
  { value: 'default', displayName: 'Default (recommended)' },
  {
    value: 'vendor/model[1m]',
    displayName: 'model · routing group',
    resolvedModel: 'vendor/model[1m]',
  },
  { value: 'vendor/other', displayName: 'Other' },
];

test('canonicalModel drops the context-window suffix and normalizes case', () => {
  assert.equal(canonicalModel('vendor/model[1m]'), 'vendor/model');
  assert.equal(canonicalModel('VENDOR/Model'), 'vendor/model');
  assert.equal(canonicalModel(null), '');
});

test('findModel matches the bare model id Claude Code writes in transcripts', () => {
  assert.equal(findModel(models, 'vendor/model')?.value, 'vendor/model[1m]');
});

test('findModel prefers an exact value match', () => {
  const both: ModelInfo[] = [
    { value: 'vendor/model[1m]', displayName: 'with window' },
    { value: 'vendor/model', displayName: 'bare' },
  ];
  assert.equal(findModel(both, 'vendor/model')?.value, 'vendor/model');
});

test('findModel keeps exact behavior for unrelated values', () => {
  assert.equal(findModel(models, 'vendor/other')?.value, 'vendor/other');
  assert.equal(findModel(models, 'missing'), undefined);
  assert.equal(findModel(models, null), undefined);
});
