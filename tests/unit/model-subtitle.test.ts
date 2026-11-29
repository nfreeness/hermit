import assert from 'node:assert/strict';
import test from 'node:test';
import { modelSubtitle } from '../../web/src/utils/model-description.ts';

test('the CLI price suffix is stripped from the capability sentence', () => {
  assert.equal(
    modelSubtitle('Opus 5.5 · Best for everyday, complex tasks · $4/$20 per Mtok'),
    'Opus 5.5 · Best for everyday, complex tasks',
  );
  assert.equal(
    modelSubtitle('Sonnet 5.5 · Efficient for routine tasks · $2/$10 per Mtok'),
    'Sonnet 5.5 · Efficient for routine tasks',
  );
});

test('the long-context parenthesis belongs to the price and goes with it', () => {
  assert.equal(
    modelSubtitle('Haiku 5.5 · Fastest for quick answers · $0.10/$0.50 per Mtok ($0.50/$2.50 for prompts over 100k)'),
    'Haiku 5.5 · Fastest for quick answers',
  );
});

test('the default entry keeps its wording and loses only the price', () => {
  assert.equal(
    modelSubtitle('Use the default model (currently Opus 5.5) · $4/$20 per Mtok'),
    'Use the default model (currently Opus 5.5)',
  );
});

test('an unlabelled marker before the price is part of the suffix', () => {
  assert.equal(
    modelSubtitle('Opus 5.5 · Best for everyday, complex tasks · (↯) $4/$20 per Mtok'),
    'Opus 5.5 · Best for everyday, complex tasks',
  );
});

test('a description without a price is shown as-is', () => {
  assert.equal(modelSubtitle('Sonnet 5.5 · Efficient for routine tasks'), 'Sonnet 5.5 · Efficient for routine tasks');
  assert.equal(modelSubtitle('A custom model for local work'), 'A custom model for local work');
});

test('custom provider descriptions survive without a price', () => {
  assert.equal(modelSubtitle('Custom Opus model (1M context)'), 'Custom Opus model (1M context)');
  assert.equal(modelSubtitle('Custom Haiku model'), 'Custom Haiku model');
  assert.equal(modelSubtitle('via magpie'), 'via magpie');
});

test('an unrecognised price shape is hidden rather than shown raw', () => {
  assert.equal(modelSubtitle('Opus 5.5 · $4/20 per Mtok'), null);
  assert.equal(modelSubtitle('Opus 5.5 · $4/$20 per million tokens'), null);
});

test('empty input yields no subtitle', () => {
  assert.equal(modelSubtitle(undefined), null);
  assert.equal(modelSubtitle(null), null);
  assert.equal(modelSubtitle(''), null);
  assert.equal(modelSubtitle('   '), null);
});

test('a description that is only a name and a price keeps the name', () => {
  assert.equal(modelSubtitle('Opus 5.5 · $4/$20 per Mtok'), 'Opus 5.5');
});
