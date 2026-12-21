import assert from 'node:assert/strict';
import test from 'node:test';
import type { Block, Item } from '../../packages/protocol/src/index.ts';
import { sameSessionActivities, sessionActivities } from '../../web/src/state/runs.ts';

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

interface TestRun {
  sessionId: string | null;
  paused: boolean;
  ended: boolean;
  items: Item[];
  currentTurnId?: string;
  permissions: unknown[];
  questions: unknown[];
  approvals: unknown[];
  backgroundTasks?: number;
  streaming?: boolean;
}

function run(overrides: Partial<TestRun> = {}): TestRun {
  return {
    sessionId: 's1',
    paused: false,
    ended: false,
    items: [],
    permissions: [],
    questions: [],
    approvals: [],
    ...overrides,
  };
}

function state(runs: TestRun[]) {
  return {
    order: runs.map((_, index) => `r${index}`),
    runs: Object.fromEntries(runs.map((entry, index) => [`r${index}`, entry])),
  };
}

test('a running tool is the session step, in the tool row words', () => {
  const map = sessionActivities(
    state([
      run({
        items: [assistant([tool({ file_path: '/tmp/a/Sidebar.tsx' }, { running: true })])],
      }),
    ]),
  );
  assert.equal(map.get('s1'), '读取 Sidebar.tsx');
});

test('a paused run with live background tasks says what it is waiting on', () => {
  const map = sessionActivities(
    state([
      run({
        paused: true,
        backgroundTasks: 1,
        items: [assistant([tool({ file_path: '/tmp/a/Sidebar.tsx' }, { running: true })])],
      }),
    ]),
  );
  assert.equal(map.get('s1'), '等待后台任务');
});

test('a paused run with no live task is waiting for the wake-up turn', () => {
  const map = sessionActivities(
    state([
      run({
        paused: true,
        items: [assistant([tool({ file_path: '/tmp/a/Sidebar.tsx' }, { running: true })])],
      }),
    ]),
  );
  assert.equal(map.get('s1'), '继续处理中');
});

test('a run blocked on a permission says the next move is the reader', () => {
  const map = sessionActivities(
    state([
      run({
        items: [assistant([tool({ command: 'pnpm test' }, { running: true }, 'Bash')])],
        permissions: [{ requestId: 'p1' }],
      }),
    ]),
  );
  assert.equal(map.get('s1'), '等待你处理');
});

test('an ended run contributes nothing, so the row falls back to preview', () => {
  const map = sessionActivities(
    state([
      run({
        ended: true,
        items: [assistant([tool({ file_path: '/tmp/a/Sidebar.tsx' }, { running: true })])],
      }),
    ]),
  );
  assert.equal(map.has('s1'), false);
});

test('the latest run for a session wins, including its ended state', () => {
  const running = run({
    items: [assistant([tool({ file_path: '/tmp/a/Sidebar.tsx' }, { running: true })])],
  });
  const ended = run({ ended: true });
  assert.equal(sessionActivities(state([running, ended])).has('s1'), false);
  assert.equal(sessionActivities(state([ended, running])).get('s1'), '读取 Sidebar.tsx');
});

test('a draft run without a session id is not addressable in the list', () => {
  const map = sessionActivities(
    state([
      run({
        sessionId: null,
        items: [assistant([tool({ file_path: '/tmp/a/Sidebar.tsx' }, { running: true })])],
      }),
    ]),
  );
  assert.equal(map.size, 0);
});

test('a settled call names the wait for the next model message', () => {
  const map = sessionActivities(
    state([run({ items: [assistant([tool({ file_path: '/tmp/a/Sidebar.tsx' }, { result: 'ok' })])] })]),
  );
  assert.equal(map.get('s1'), '等待模型响应');
});

test('a call whose result has not landed is still the step', () => {
  const map = sessionActivities(state([run({ items: [assistant([tool({ file_path: '/tmp/a/Sidebar.tsx' })])] })]));
  assert.equal(map.get('s1'), '读取 Sidebar.tsx');
});

test('a run before its first assistant row is waiting for the model', () => {
  assert.equal(sessionActivities(state([run()])).get('s1'), '等待模型响应');
});

test('visible thinking is still the step, not a wait', () => {
  const map = sessionActivities(state([run({ items: [assistant([{ kind: 'thinking', text: '先看调用方' }])] })]));
  assert.equal(map.get('s1'), '思考：先看调用方');
});

test('a late assistant from an older turn at the tail does not drive the current activity', () => {
  const current: Assistant = {
    ...assistant([{ kind: 'text', text: '新的回复' }], 'a-new'),
    turnId: 'T_new',
  };
  const oldTail: Assistant = {
    ...assistant([tool({ file_path: '/tmp/a/old.tsx' }, { running: true })], 'a-old'),
    turnId: 'T_old',
  };
  const map = sessionActivities(state([run({ currentTurnId: 'T_new', items: [current, oldTail] })]));
  assert.equal(map.get('s1'), '回复：新的回复');

  const waiting: Assistant = {
    ...assistant([tool({ file_path: '/tmp/a/new.tsx' }, { result: 'ok' })], 'a-new-2'),
    turnId: 'T_new',
  };
  assert.equal(
    sessionActivities(state([run({ currentTurnId: 'T_new', items: [waiting, oldTail] })])).get('s1'),
    '等待模型响应',
  );
  assert.equal(
    sessionActivities(state([run({ currentTurnId: 'T_old', items: [current, oldTail] })])).get('s1'),
    '读取 old.tsx',
  );
});

test('activity maps compare by content, not identity', () => {
  assert.equal(sameSessionActivities(new Map([['s1', '读取 A']]), new Map([['s1', '读取 A']])), true);
  assert.equal(sameSessionActivities(new Map([['s1', '读取 A']]), new Map([['s1', '读取 B']])), false);
  assert.equal(sameSessionActivities(new Map(), new Map([['s1', '读取 A']])), false);
});

test('a scoped connection only trusts items for runs it started itself', () => {
  const items = [assistant([tool({ file_path: '/tmp/a/Sidebar.tsx' }, { running: true })])];
  const snapshotRun = run({ items });
  const localRun = { ...run({ items }), streaming: true };
  const map = sessionActivities(state([snapshotRun, localRun]), (entry) => entry.streaming === true);
  // Both share session 's1'; the later local run supplies the step. Without
  // the predicate, a hello snapshot's stale items would also qualify.
  assert.equal(map.get('s1'), '读取 Sidebar.tsx');
  const excluded = sessionActivities(state([run({ items, streaming: false })]), (entry) => entry.streaming === true);
  assert.equal(excluded.has('s1'), false);
});
