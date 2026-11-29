import assert from 'node:assert/strict';
import test from 'node:test';
import type { UserQuestion } from '@hermit/protocol';
import { parseQuestionAnswers } from './question-answers.js';

const questions: UserQuestion[] = [
  {
    question: '你更喜欢哪种布局？',
    header: '布局',
    multiSelect: false,
    options: [
      { label: '三栏并排', description: '三栏' },
      { label: '双栏 + 抽屉', description: '双栏' },
    ],
  },
  {
    question: '哪些功能需要保留？',
    header: '功能',
    multiSelect: true,
    options: [
      { label: '底部终端', description: '终端' },
      { label: '文件浏览', description: '文件' },
    ],
  },
  {
    question: '输入框风格？',
    header: '输入框',
    multiSelect: false,
    options: [
      { label: '紧凑单行', description: '单行' },
      { label: '自动增高', description: '增高' },
    ],
  },
  {
    question: '还有什么建议？（可选 Other 自由填写）',
    header: '建议',
    multiSelect: false,
    options: [
      { label: '暂无', description: '无' },
      { label: '选 Other 填写', description: '其他' },
    ],
  },
];

test('parses answers, multi-select, and a notes-only question', () => {
  const text =
    'The user answered: "你更喜欢哪种布局？"="三栏并排" notes: 第一题备注, ' +
    '"哪些功能需要保留？"="底部终端, 文件浏览", ' +
    '"还有什么建议？（可选 Other 自由填写）"=(no option selected) notes: 第四题备注。' +
    '. Read the answers carefully — they may request clarification, changes, or that you not proceed — and follow what they actually say.';

  assert.deepEqual(parseQuestionAnswers(text, questions), {
    answers: {
      '你更喜欢哪种布局？': '三栏并排',
      '哪些功能需要保留？': '底部终端, 文件浏览',
    },
    annotations: {
      '你更喜欢哪种布局？': { notes: '第一题备注' },
      '还有什么建议？（可选 Other 自由填写）': { notes: '第四题备注。' },
    },
  });
});

test('a question with no answer and no notes is omitted', () => {
  const text = '"输入框风格？"="紧凑单行". You can now continue with these answers in mind.';
  assert.deepEqual(parseQuestionAnswers(text, questions), {
    answers: { '输入框风格？': '紧凑单行' },
  });
});

test('an all-skipped result is marked skipped', () => {
  assert.deepEqual(parseQuestionAnswers('The user did not answer the questions.', questions), {
    skipped: true,
  });
});

test('a quoted sentinel is a real answer, not a notes-only placeholder', () => {
  const text = '"输入框风格？"="(no option selected)". You can now continue with these answers in mind.';
  assert.deepEqual(parseQuestionAnswers(text, questions), {
    answers: { '输入框风格？': '(no option selected)' },
  });
});

test('selected preview and notes are both captured', () => {
  const text =
    '"输入框风格？"="自动增高" selected preview:\n<div>preview</div> notes: 想再高一点' +
    '. Read the answers carefully — they may request clarification, changes, or that you not proceed — and follow what they actually say.';
  assert.deepEqual(parseQuestionAnswers(text, questions), {
    answers: { '输入框风格？': '自动增高' },
    annotations: { '输入框风格？': { preview: '<div>preview</div>', notes: '想再高一点' } },
  });
});

test('"Chat about this" keeps the partial answers and notes from the deny message', () => {
  const text = [
    'The user wants to clarify these questions.',
    'This means they may have additional information, context or questions for you.',
    'Take their response into account and then reformulate the questions if appropriate.',
    'Start by asking them what they would like to clarify.',
    '',
    'Questions asked:',
    '你更喜欢哪种布局？',
    'Answer: 三栏并排',
    'User notes: 第一题备注',
    '哪些功能需要保留？',
    'Answer: (No answer provided)',
    '输入框风格？',
    'Answer: (No answer provided)',
    'User notes: 想要更宽',
  ].join('\n');

  assert.deepEqual(parseQuestionAnswers(text, questions), {
    answers: { '你更喜欢哪种布局？': '三栏并排' },
    annotations: {
      '你更喜欢哪种布局？': { notes: '第一题备注' },
      '输入框风格？': { notes: '想要更宽' },
    },
  });
});

test('a clarify message with no picks is not mistaken for a skip', () => {
  const text = [
    'The user wants to clarify these questions.',
    '',
    'Questions asked:',
    '你更喜欢哪种布局？',
    'Answer: (No answer provided)',
  ].join('\n');

  assert.deepEqual(parseQuestionAnswers(text, questions), {});
});
