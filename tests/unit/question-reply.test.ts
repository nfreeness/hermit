import assert from 'node:assert/strict';
import test from 'node:test';
import type { Item, UserQuestion } from '@hermit/protocol';
import { blankAnswerLabel, questionReply } from '../../web/src/utils/questionReply.ts';

const weather: UserQuestion = {
  question: '今天你那边天气如何？',
  header: '天气',
  multiSelect: false,
  options: [
    { label: '晴', description: '' },
    { label: '雨', description: '' },
  ],
};

const notes: UserQuestion = {
  question: '还有什么要补充？',
  header: '补充',
  multiSelect: true,
  options: [
    { label: '无', description: '' },
    { label: '稍后说', description: '' },
  ],
};

function questionItem(
  questions: UserQuestion[],
  extra: Record<string, unknown> = {},
): Extract<Item, { kind: 'question' }> {
  return { kind: 'question', id: 'q1', timestamp: null, questions, ...extra } as Extract<Item, { kind: 'question' }>;
}

test('an answered batch keeps the question, the selected labels and the typed answer', () => {
  const reply = questionReply(
    questionItem([notes], {
      answers: { [notes.question]: '无, 有点风' },
      annotations: { [notes.question]: { notes: '出门带外套' } },
    }),
    false,
  );
  assert.equal(reply.state, 'answered');
  assert.equal(reply.answered, 1);
  assert.equal(reply.total, 1);
  assert.deepEqual(reply.pairs[0]?.answers, ['无', '有点风']);
  assert.equal(reply.pairs[0]?.notes, '出门带外套');
});

test('a single-select custom answer stays one value', () => {
  const reply = questionReply(questionItem([weather], { answers: { [weather.question]: '晴, 有点风' } }), false);
  assert.deepEqual(reply.pairs[0]?.answers, ['晴, 有点风']);
});

test('a notes-only answer counts as answered without inventing an option', () => {
  const reply = questionReply(
    questionItem([weather], {
      answers: { [weather.question]: '(no option selected)' },
      annotations: { [weather.question]: { notes: '只想说明一下' } },
    }),
    false,
  );
  assert.equal(reply.state, 'answered');
  assert.equal(reply.answered, 1);
  assert.deepEqual(reply.pairs[0]?.answers, []);
  assert.equal(reply.pairs[0]?.notes, '只想说明一下');
});

test('a multi-question batch counts only the questions that got an answer or note', () => {
  const reply = questionReply(questionItem([weather, notes], { answers: { [weather.question]: '雨' } }), false);
  assert.equal(reply.state, 'answered');
  assert.equal(reply.answered, 1);
  assert.equal(reply.total, 2);
  assert.deepEqual(reply.pairs[1]?.answers, []);
});

test('a skipped batch keeps its questions and reports no answer', () => {
  const reply = questionReply(questionItem([weather], { skipped: true }), false);
  assert.equal(reply.state, 'skipped');
  assert.equal(reply.answered, 0);
  assert.equal(reply.pairs.length, 1);
});

test('a cancelled batch wins over the partial answers it recorded', () => {
  const reply = questionReply(
    questionItem([weather], { answers: { [weather.question]: '晴' }, rejected: true }),
    false,
  );
  assert.equal(reply.state, 'rejected');
  assert.deepEqual(reply.pairs[0]?.answers, ['晴']);
});

test('the writer waiting on an open call is waiting, not unanswered', () => {
  assert.equal(questionReply(questionItem([weather]), true).state, 'waiting');
  assert.equal(questionReply(questionItem([weather]), false).state, 'unanswered');
});

test('a header that repeats the question is kept as data; the row decides whether to show it', () => {
  const plain = { ...weather, header: weather.question };
  const reply = questionReply(questionItem([plain], { answers: { [weather.question]: '晴' } }), false);
  assert.equal(reply.pairs[0]?.header, weather.question);
});

test('the pair keeps the choices on offer without the free-text escape hatch', () => {
  const withOther: UserQuestion = {
    ...weather,
    options: [...weather.options, { label: '其他（请说明）', description: '' }],
  };
  const reply = questionReply(questionItem([withOther]), true);
  assert.deepEqual(
    reply.pairs[0]?.options.map((option) => option.label),
    ['晴', '雨'],
  );
});

test('a blank question reads as skipped, cancelled or unanswered by batch state', () => {
  assert.equal(blankAnswerLabel('skipped'), '已跳过');
  assert.equal(blankAnswerLabel('rejected'), '已取消提问');
  assert.equal(blankAnswerLabel('unanswered'), '未回答');
});
