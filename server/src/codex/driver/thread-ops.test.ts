import assert from 'node:assert/strict';
import test from 'node:test';
import {
  codexOperationInitialize,
  forkCodexThread,
  prepareCodexApprovedPlan,
  setCodexThreadName,
  type CodexOneShot,
} from './thread-ops.js';

test('会话操作的握手声明 experimentalApi，否则计划批准会被运行时拒绝', () => {
  // 真实症状：不带这个能力时 `thread/prepareApprovedPlan` 返回
  // "requires experimentalApi capability"，计划批准整条路径不可用。
  assert.equal(codexOperationInitialize.capabilities.experimentalApi, true);
});

/**
 * 会话操作只做请求映射：真实的 app-server 由 `runCodexOneShot` 起进程，
 * 测试注入假的请求函数，既不起进程也能固定请求形状。
 */

function recorder(response: (request: CodexOneShot) => unknown) {
  const calls: CodexOneShot[] = [];
  const request = async (call: CodexOneShot) => {
    calls.push(call);
    return response(call);
  };
  return { calls, request };
}

/** Records a whole sequence, answering every call with the same response. */
function sequenceRecorder(response: (request: CodexOneShot) => unknown) {
  const calls: CodexOneShot[] = [];
  const run = async (list: CodexOneShot[]) => {
    calls.push(...list);
    return list.map((call) => response(call));
  };
  return { calls, run };
}

test('分叉请求带上切点，并在新 thread 上写标题', async () => {
  const { calls, request } = recorder(() => ({ thread: { id: 'fork-1' } }));
  const id = await forkCodexThread('thread-1', { lastTurnId: 'turn-9', name: '[Fork] 原标题' }, '/repo', request);
  assert.equal(id, 'fork-1');
  assert.deepEqual(calls, [
    {
      method: 'thread/fork',
      params: { threadId: 'thread-1', lastTurnId: 'turn-9' },
      cwd: '/repo',
    },
    {
      method: 'thread/name/set',
      params: { threadId: 'fork-1', name: '[Fork] 原标题' },
      cwd: '/repo',
    },
  ]);
});

test('分叉可以按 beforeTurnId 切开，且没有标题时不发第二个请求', async () => {
  const { calls, request } = recorder(() => ({ thread: { id: 'fork-2' } }));
  await forkCodexThread('thread-1', { beforeTurnId: 'turn-3' }, '/repo', request);
  assert.deepEqual(calls, [
    {
      method: 'thread/fork',
      params: { threadId: 'thread-1', beforeTurnId: 'turn-3' },
      cwd: '/repo',
    },
  ]);
});

test('运行时没有返回新 thread id 时分叉失败', async () => {
  const { request } = recorder(() => ({}));
  await assert.rejects(forkCodexThread('thread-1', {}, '/repo', request), /没有返回分叉后的会话 id/);
});

test('标题写入失败不影响已经创建的分叉', async () => {
  const request = async (call: CodexOneShot) => {
    if (call.method === 'thread/fork') return { thread: { id: 'fork-1' } };
    throw new Error('index is read-only');
  };
  assert.equal(await forkCodexThread('thread-1', { name: '[Fork] 原标题' }, '/repo', request), 'fork-1');
});

test('生成标题的写入走持有 thread 的连接，也不受运行中保护阻挡', async () => {
  const calls: unknown[] = [];
  const connection = {
    hasActiveTurn: () => true,
    ensure: async () => {},
    request: async (method: string, params: unknown) => {
      calls.push({ method, params });
      return {};
    },
  };
  await setCodexThreadName('thread-1', '新标题', '/repo', () => connection as never);
  assert.deepEqual(calls, [{ method: 'thread/name/set', params: { threadId: 'thread-1', name: '新标题' } }]);
});

test('批准计划请求映射到运行时的方法，并取回提示词', async () => {
  const { calls, run } = sequenceRecorder(() => ({ prompt: 'Implement the plan.' }));
  const prompt = await prepareCodexApprovedPlan('thread-1', '# 计划', '/repo', run);
  assert.equal(prompt, 'Implement the plan.');
  // The thread must be resumed on the same connection first: an unprepared
  // thread answers "thread not found", and a separate process would too.
  assert.deepEqual(calls, [
    { method: 'thread/resume', params: { threadId: 'thread-1' }, cwd: '/repo' },
    {
      method: 'thread/prepareApprovedPlan',
      params: { threadId: 'thread-1', markdown: '# 计划' },
      cwd: '/repo',
    },
  ]);
});

test('运行时没有返回提示词时失败，不伪造下一回合输入', async () => {
  const { run } = sequenceRecorder(() => ({}));
  await assert.rejects(prepareCodexApprovedPlan('thread-1', '# 计划', '/repo', run), /没有返回已批准计划的提示词/);
});
