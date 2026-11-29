import assert from 'node:assert/strict';
import test from 'node:test';
import type { UserQuestion } from '@hermit/protocol';
import {
  advancesOnPick,
  chatRowNumber,
  hasPreviewPanel,
  needsReview,
  otherRowNumber,
} from '../../web/src/utils/questionFlow.ts';

function question(overrides: Partial<UserQuestion> = {}): UserQuestion {
  return {
    question: 'Q?',
    header: '',
    multiSelect: false,
    options: [
      { label: 'A', description: '' },
      { label: 'B', description: '' },
    ],
    ...overrides,
  };
}

test('a single single-select question submits on pick; everything else reviews', () => {
  assert.equal(needsReview([question()]), false);
  assert.equal(needsReview([question({ multiSelect: true })]), true);
  assert.equal(needsReview([question(), question({ question: 'Q2?' })]), true);
  assert.equal(needsReview([]), false);
});

test('only single-select picks move the wizard on', () => {
  assert.equal(advancesOnPick(question()), true);
  assert.equal(advancesOnPick(question({ multiSelect: true })), false);
});

test('the preview panel (and notes) need a single-select question with a preview', () => {
  assert.equal(hasPreviewPanel(question()), false);
  assert.equal(
    hasPreviewPanel(
      question({
        options: [{ label: 'A', description: '', preview: '## Design' }],
      }),
    ),
    true,
  );
  assert.equal(
    hasPreviewPanel(
      question({
        multiSelect: true,
        options: [{ label: 'A', description: '', preview: '## Design' }],
      }),
    ),
    false,
  );
  assert.equal(hasPreviewPanel(question({ options: [{ label: 'A', description: '', preview: '  ' }] })), false);
});

test('row numbers skip a model-provided Other option', () => {
  const withOther = question({
    options: [
      { label: 'A', description: '' },
      { label: 'Other', description: '' },
      { label: 'B', description: '' },
    ],
  });
  // Only A and B are drawn, so Other is row 3 and Chat about this row 4.
  assert.equal(otherRowNumber(withOther), 3);
  assert.equal(chatRowNumber(withOther), 4);
});
