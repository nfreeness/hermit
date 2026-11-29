import assert from 'node:assert/strict';
import test from 'node:test';
import type { Item } from '@hermit/protocol';
import { isOpenQuestion, lastOpenQuestionId } from '../../web/src/utils/questions.ts';

const question = {
  question: '选哪个？',
  header: '选择',
  multiSelect: false,
  options: [
    { label: 'A', description: '' },
    { label: 'B', description: '' },
  ],
};

function questionItem(id: string, extra: Record<string, unknown> = {}): Extract<Item, { kind: 'question' }> {
  return {
    kind: 'question',
    id,
    timestamp: null,
    questions: [question],
    ...extra,
  } as Extract<Item, { kind: 'question' }>;
}

test('a question with no answer, notes or cancel marker is still open', () => {
  assert.equal(isOpenQuestion(questionItem('q1')), true);
});

test('any recorded answer or note closes the question', () => {
  assert.equal(isOpenQuestion(questionItem('q1', { answers: { '选哪个？': 'A' } })), false);
  assert.equal(isOpenQuestion(questionItem('q1', { annotations: { '选哪个？': { notes: '补一句' } } })), false);
});

test('skip and reject are closed too', () => {
  assert.equal(isOpenQuestion(questionItem('q1', { skipped: true })), false);
  assert.equal(isOpenQuestion(questionItem('q1', { rejected: true })), false);
});

test('the last question decides, even when an older one is unanswered', () => {
  const items = [
    questionItem('old'),
    { kind: 'assistant', id: 'a1', timestamp: null, blocks: [] } as unknown as Item,
    questionItem('answered', { answers: { '选哪个？': 'A' } }),
  ];
  // The live wait belongs to the newest call; an interrupted older question
  // must not keep a read-only card alive.
  assert.equal(lastOpenQuestionId(items), null);
});

test('the newest open question is reported', () => {
  const items = [questionItem('answered', { answers: { '选哪个？': 'A' } }), questionItem('open')];
  assert.equal(lastOpenQuestionId(items), 'open');
});

test('a transcript without questions has no pending question', () => {
  assert.equal(lastOpenQuestionId([]), null);
  assert.equal(
    lastOpenQuestionId([{ kind: 'assistant', id: 'a1', timestamp: null, blocks: [] } as unknown as Item]),
    null,
  );
});
