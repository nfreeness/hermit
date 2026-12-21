import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { codexGoalState } from '../goal-state.js';

/**
 * A Codex approval is answered by an app-server that lives for one turn. There
 * is no persisted rule to write, so the card must not offer "always allow".
 */
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-codex-approval-'));
process.env.HERMIT_STATE_DIR = stateDir;

const {
  codexAnswers,
  codexApprovalCard,
  codexQuestions,
  isCompactCommand,
  parseCodexGoalCommand,
  questionAutoResolutionMs,
} = await import('./runner.js');

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

test('a command approval card never promises a persisted allow', () => {
  const card = codexApprovalCard(
    'command',
    { itemId: 'item-1', approvalId: 'approval-1', command: ['bash', '-lc', 'ls'], cwd: '/repo', reason: 'needs cwd' },
    undefined,
  );
  assert.equal(card.requestId, 'approval-1');
  assert.equal(card.toolName, 'Bash');
  assert.equal(card.toolUseId, 'item-1');
  assert.equal(card.description, 'needs cwd');
  assert.deepEqual(card.input, { command: 'bash -lc ls', cwd: '/repo' });
  assert.equal(card.canPersistAllow, false);
});

test('a file change approval card has nothing to remember either', () => {
  const card = codexApprovalCard(
    'file',
    { itemId: 'item-2', grantRoot: '/repo' },
    { changes: [{ path: '/repo/a.ts' }] },
  );
  assert.equal(card.toolName, 'Edit');
  assert.deepEqual(card.input, { changes: [{ path: '/repo/a.ts' }], grantRoot: '/repo' });
  assert.equal(card.canPersistAllow, false);
});

const questionFrame = {
  threadId: 'thread-1',
  turnId: 'turn-1',
  itemId: 'item-question',
  questions: [
    {
      id: 'free_day',
      header: '问题一',
      question: '突然多出一天空闲时间，你想怎么过？',
      isOther: true,
      isSecret: false,
      isBlocking: true,
      autoResolutionMs: 60_000,
      options: [{ label: '独自旅行', description: '去没去过的城市走走。' }, { label: '宅家充电' }],
    },
    { id: 'empty', header: '问题二', question: '没有选项的问题？', options: [] },
  ],
};

test('requestUserInput becomes the existing question card', () => {
  const entries = codexQuestions(questionFrame);
  // A question with no options cannot be answered on the card, so it is
  // dropped rather than rendered as an unanswerable row.
  assert.equal(entries.length, 1);
  assert.equal(entries[0].id, 'free_day');
  assert.deepEqual(entries[0].question, {
    question: '突然多出一天空闲时间，你想怎么过？',
    header: '问题一',
    multiSelect: false,
    options: [
      { label: '独自旅行', description: '去没去过的城市走走。' },
      { label: '宅家充电', description: '' },
    ],
  });
});

test('question answers map back to the runtime question ids', () => {
  const entries = codexQuestions(questionFrame);
  assert.deepEqual(codexAnswers(entries, { '突然多出一天空闲时间，你想怎么过？': '独自旅行' }), {
    answers: { free_day: { answers: ['独自旅行'] } },
  });
  // Rejecting, cancelling or timing out sends an empty answer set; the runtime
  // reads that as "no answers" and the turn can continue.
  assert.deepEqual(codexAnswers(entries, null), { answers: {} });
  assert.deepEqual(codexAnswers(entries, {}), { answers: {} });
});

test('the question deadline is read from the request, not from each question', () => {
  // `autoResolutionMs` is a top-level field of `ToolRequestUserInputParams`;
  // reading it from the questions left the timer unarmed (it silently timed
  // out never). Both spellings the runtime has used are accepted.
  assert.equal(questionAutoResolutionMs({ autoResolutionMs: 30_000, questions: [] }), 30_000);
  assert.equal(questionAutoResolutionMs({ auto_resolution_ms: 5_000 }), 5_000);
  assert.equal(questionAutoResolutionMs({ questions: [{ autoResolutionMs: 30_000 }] }), undefined);
  assert.equal(questionAutoResolutionMs({ autoResolutionMs: 0 }), undefined);
  assert.equal(questionAutoResolutionMs({}), undefined);
});

test('only the compact command becomes thread/compact/start', () => {
  assert.equal(isCompactCommand('/compact'), true);
  assert.equal(isCompactCommand('  /compact  '), true);
  // Claude accepts trailing instructions; the runtime method has no parameter
  // for them, but the command is still the compact command.
  assert.equal(isCompactCommand('/compact 保留公开接口'), true);
  assert.equal(isCompactCommand('/compact\n保留公开接口'), true);
  // A message that merely starts with the word is not the command.
  for (const text of ['/compact继续', '/compact。', '/compact,', '/compact!', '/compact(', '/compact/foo']) {
    assert.equal(isCompactCommand(text), false, text);
  }
  assert.equal(isCompactCommand('/compaction'), false);
  assert.equal(isCompactCommand('please /compact'), false);
  assert.equal(isCompactCommand(''), false);
});

test('/goal becomes the runtime goal mutation', () => {
  assert.deepEqual(parseCodexGoalCommand('/goal 修复登录问题'), { kind: 'set', objective: '修复登录问题' });
  assert.deepEqual(parseCodexGoalCommand('  /goal   发布 0.3  '), { kind: 'set', objective: '发布 0.3' });
  assert.deepEqual(parseCodexGoalCommand('/goal clear'), { kind: 'clear' });
  assert.deepEqual(parseCodexGoalCommand('/goal CLEAR'), { kind: 'clear' });
  assert.deepEqual(parseCodexGoalCommand('/goal resume'), { kind: 'resume' });
  assert.deepEqual(parseCodexGoalCommand('/goal continue'), { kind: 'resume' });
  // No objective and no clear is not a mutation; it stays an ordinary send.
  assert.equal(parseCodexGoalCommand('/goal'), null);
  assert.equal(parseCodexGoalCommand('/goal   '), null);
  assert.equal(parseCodexGoalCommand('/goals'), null);
  assert.equal(parseCodexGoalCommand('please /goal x'), null);
});

test('a runtime goal maps into Hermit goal state', () => {
  const state = codexGoalState({
    objective: '发布 beta',
    status: 'active',
    createdAt: 1_700_000_000,
    tokensUsed: 1234,
    timeUsedSeconds: 42,
  });
  assert.deepEqual(state, {
    condition: '发布 beta',
    active: true,
    setAt: 1_700_000_000_000,
    tokens: 1234,
    durationMs: 42_000,
  });

  // The bar's clock must follow the runtime's own active time, not wall time
  // since creation: a goal paused for a while still reports only the seconds
  // it ran. `updatedAt - timeUsedSeconds` is the instant that clock was zero.
  assert.deepEqual(
    codexGoalState({
      objective: '发布 beta',
      status: 'active',
      createdAt: 1_700_000_000,
      updatedAt: 1_700_000_500,
      timeUsedSeconds: 100,
    }),
    {
      condition: '发布 beta',
      active: true,
      setAt: 1_700_000_400_000,
      durationMs: 100_000,
    },
  );

  // `complete` is the runtime's own end state; the bar drops out.
  assert.deepEqual(codexGoalState({ objective: '发布 beta', status: 'complete' }), {
    condition: '发布 beta',
    active: false,
    met: true,
  });

  // An active goal carries its token budget when the runtime has one.
  assert.deepEqual(
    codexGoalState({ objective: '发布 beta', status: 'active', tokensUsed: 1000, tokenBudget: 250000 }),
    {
      condition: '发布 beta',
      active: true,
      tokens: 1000,
      tokenBudget: 250000,
    },
  );

  // Paused keeps the condition but starts no turns, so the bar can offer a
  // resume while the queue keeps its ordinary semantics.
  assert.deepEqual(codexGoalState({ objective: '发布 beta', status: 'paused' }), {
    condition: '发布 beta',
    active: true,
    paused: true,
  });

  // The two runtime limits stay distinguishable from an ordinary pause, and a
  // budget limit carries the budget the runtime answered with.
  assert.deepEqual(codexGoalState({ objective: '发布 beta', status: 'usageLimited', tokensUsed: 500 }), {
    condition: '发布 beta',
    active: true,
    paused: true,
    limited: 'usage',
    tokens: 500,
  });
  assert.deepEqual(
    codexGoalState({
      objective: '发布 beta',
      status: 'budgetLimited',
      tokensUsed: 302562,
      tokenBudget: 250000,
    }),
    {
      condition: '发布 beta',
      active: true,
      paused: true,
      limited: 'budget',
      tokens: 302562,
      tokenBudget: 250000,
    },
  );
  // A null budget is omitted rather than written as null.
  assert.deepEqual(codexGoalState({ objective: '发布 beta', status: 'budgetLimited', tokenBudget: null }), {
    condition: '发布 beta',
    active: true,
    paused: true,
    limited: 'budget',
  });

  // Blocked is a real runtime state and stays distinguishable from a pause;
  // its reason is kept only when the runtime (or a fixture) supplies one.
  assert.deepEqual(codexGoalState({ objective: '发布 beta', status: 'blocked', reason: '审批被拒绝' }), {
    condition: '发布 beta',
    active: true,
    paused: true,
    blocked: true,
    reason: '审批被拒绝',
  });
  assert.deepEqual(codexGoalState({ objective: '发布 beta', status: 'blocked' }), {
    condition: '发布 beta',
    active: true,
    paused: true,
    blocked: true,
  });

  assert.equal(codexGoalState(null), null);
  assert.equal(codexGoalState({ status: 'active' }), null);
});
