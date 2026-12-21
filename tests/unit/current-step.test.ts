import assert from 'node:assert/strict';
import test from 'node:test';
import type { Block, Item } from '../../packages/protocol/src/index.ts';
import { activityLabel, awaitsModelResponse, currentStep, latestStep } from '../../web/src/utils/tools.ts';

type Assistant = Extract<Item, { kind: 'assistant' }>;

function assistant(blocks: Block[], id = 'a1'): Assistant {
  return {
    kind: 'assistant',
    id,
    timestamp: null,
    blocks,
    messageId: id,
    turnId: 'turn-1',
  };
}

const tool = (input: unknown, extra: { running?: boolean; result?: string } = {}, name = 'Read'): Block => ({
  kind: 'tool',
  id: 'tool-1',
  name,
  input,
  ...extra,
});

test('a running tool is the current step, in the tool row words', () => {
  const items = [assistant([tool({ file_path: '/tmp/a/Message.tsx' }, { running: true })])];
  assert.equal(currentStep(items), '读取 Message.tsx');
});

test('the Agent subagent tool reads like Task, not raw JSON', () => {
  const items = [
    assistant([
      tool(
        {
          description: '独立 review 当前 diff',
          subagent_type: 'general-purpose',
          run_in_background: false,
          prompt: '你是...',
        },
        { running: true },
        'Agent',
      ),
    ]),
  ];
  assert.equal(currentStep(items), '子代理 独立 review 当前 diff');
});

test('an unknown tool falls back to a readable field, never JSON', () => {
  const withDescription = [assistant([tool({ description: '整理数据' }, { running: true }, 'Mystery')])];
  assert.equal(currentStep(withDescription), 'Mystery 整理数据');

  const withoutKnownFields = [assistant([tool({ weird: { nested: true } }, { running: true }, 'Mystery')])];
  assert.equal(currentStep(withoutKnownFields), 'Mystery');
});

test('a finished tool with nothing after it reads as thinking', () => {
  // The model is between two tool calls: the newest block is a tool whose
  // result already came back. The digest used to fall back to a generic label
  // for the whole gap.
  const items = [assistant([tool({ file_path: '/tmp/a/Message.tsx' })])];
  assert.equal(currentStep(items), '正在思考');
});

test('a streaming reply reads as replying', () => {
  const items = [assistant([{ kind: 'text', text: '改好了' }])];
  assert.equal(currentStep(items), '正在回复');
});

test('an unfinished thinking block reads as thinking', () => {
  const items = [assistant([{ kind: 'thinking', text: '先看调用方', done: false }])];
  assert.equal(currentStep(items), '正在思考');
});

test('an empty assistant item reads as thinking', () => {
  assert.equal(currentStep([assistant([])]), '正在思考');
});

test('no assistant rows yet has no step', () => {
  assert.equal(currentStep([]), null);
});

test('the newest turn wins, not an older running tool', () => {
  const items = [
    assistant([tool({ file_path: '/tmp/a/old.tsx' }, { running: true })], 'a1'),
    {
      ...assistant([{ kind: 'thinking', text: '', done: false }], 'a2'),
      turnId: 'turn-2',
    },
  ];
  assert.equal(currentStep(items), '正在思考');
});

test('an explicit turn id ignores a late older assistant appended at the tail', () => {
  const current: Assistant = {
    ...assistant([{ kind: 'thinking', text: '新的思路' }], 'a2'),
    turnId: 'turn-2',
  };
  const oldTail = assistant([tool({ file_path: '/tmp/a/old.tsx' }, { running: true })], 'a1');
  const items = [current, oldTail];
  assert.equal(currentStep(items, 'turn-2'), '正在思考');
  assert.equal(latestStep(items, 'turn-2'), '思考：新的思路');
  // Without the turn id the trailing assistant still wins by inference.
  assert.equal(currentStep(items), '读取 old.tsx');

  const settled: Assistant = {
    ...assistant([tool({ file_path: '/tmp/a/new.tsx' }, { result: 'ok' })], 'a3'),
    turnId: 'turn-3',
  };
  assert.equal(awaitsModelResponse([settled, oldTail], 'turn-3'), true);
  assert.equal(awaitsModelResponse([settled, oldTail]), false);
});

/* --------------------------- awaitsModelResponse --------------------------- */

test('a settled call with nothing new reads as waiting for the model', () => {
  assert.equal(awaitsModelResponse([]), true);
  assert.equal(awaitsModelResponse([assistant([tool({ file_path: '/tmp/a/Message.tsx' }, { result: 'ok' })])]), true);
  assert.equal(awaitsModelResponse([assistant([{ kind: 'thinking', text: '', done: false }])]), true);
  assert.equal(awaitsModelResponse([assistant([])]), true);
});

test('a call without a result is still in flight in a transcript', () => {
  // The transcript writes the call before its result and never marks it
  // running, so a missing result is what says a tool still holds the turn.
  assert.equal(awaitsModelResponse([assistant([tool({ file_path: '/tmp/a/Message.tsx' })])]), false);
});

test('a running call or visible output is not a wait', () => {
  assert.equal(awaitsModelResponse([assistant([tool({}, { running: true })])]), false);
  assert.equal(awaitsModelResponse([assistant([{ kind: 'thinking', text: '先看调用方' }])]), false);
  assert.equal(awaitsModelResponse([assistant([{ kind: 'text', text: '改好了' }])]), false);
});

test('parallel calls returning out of order are not a wait while one runs', () => {
  const items = [
    assistant([
      tool({ file_path: '/tmp/a.ts' }, { running: true }),
      tool({ file_path: '/tmp/b.ts' }, { result: 'ok' }),
    ]),
  ];
  assert.equal(awaitsModelResponse(items), false);
});

/* ------------------------------ latestStep ------------------------------ */

test('the newest block is the step, even after the tool finished', () => {
  const items = [assistant([tool({ file_path: '/tmp/a/Message.tsx' })])];
  assert.equal(latestStep(items), '读取 Message.tsx');
});

test('a running tool wins over the text that preceded it', () => {
  const items = [
    assistant([{ kind: 'text', text: '我先查一下' }, tool({ file_path: '/tmp/a/Message.tsx' }, { running: true })]),
  ];
  assert.equal(latestStep(items), '读取 Message.tsx');
});

test('thinking and reply blocks name what the turn is doing', () => {
  const thinking = [assistant([{ kind: 'thinking', text: '先看调用方\n再看测试' }])];
  assert.equal(latestStep(thinking), '思考：先看调用方');

  const replying = [assistant([{ kind: 'text', text: '改好了\n可以跑测试' }])];
  assert.equal(latestStep(replying), '回复：改好了');
});

test('AskUserQuestion and TodoWrite are not steps', () => {
  const question = [assistant([tool({ questions: [] }, { running: true }, 'AskUserQuestion')])];
  assert.equal(latestStep(question), null);
});

test('the newest turn wins, and an empty one has no step', () => {
  const items = [
    assistant([tool({ file_path: '/tmp/a/old.tsx' }, { running: true })], 'a1'),
    { ...assistant([{ kind: 'thinking', text: '新的思路' }], 'a2'), turnId: 'turn-2' },
  ];
  assert.equal(latestStep(items), '思考：新的思路');
  assert.equal(latestStep([]), null);
});

test('a server-derived activity reads like the live one', () => {
  assert.equal(activityLabel({ kind: 'tool', name: 'Bash', input: { description: '跑测试' } }), '跑测试');
  assert.equal(activityLabel({ kind: 'thinking', text: '检查协议' }), '思考：检查协议');
  assert.equal(activityLabel({ kind: 'reply', text: '改完了' }), '回复：改完了');
  assert.equal(activityLabel({ kind: 'tool', name: 'TodoWrite', input: {} }), null);
  assert.equal(activityLabel({ kind: 'waiting', reason: 'user' }), '等待你处理');
  assert.equal(activityLabel({ kind: 'waiting', reason: 'model' }), '等待模型响应');
  assert.equal(activityLabel({ kind: 'waiting', reason: 'background' }), '等待后台任务');
  assert.equal(activityLabel({ kind: 'waiting', reason: 'resume' }), '继续处理中');
});
