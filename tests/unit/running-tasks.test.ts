import assert from 'node:assert/strict';
import test from 'node:test';
import type { BackgroundTaskInfo, SubagentInfo } from '@hermit/protocol';
import { runningBackgroundCount } from '../../web/src/utils/process.ts';

function task(overrides: Partial<BackgroundTaskInfo> & { taskId: string }): BackgroundTaskInfo {
  return {
    taskType: 'local_bash',
    description: overrides.taskId,
    status: 'running',
    ...overrides,
  };
}

function agent(overrides: Partial<SubagentInfo> & { agentId: string }): SubagentInfo {
  return {
    sessionId: 's',
    description: '子代理',
    agentType: 'general-purpose',
    status: 'running',
    startedAt: null,
    endedAt: null,
    durationMs: null,
    messageCount: 0,
    toolUses: 0,
    tokens: null,
    ...overrides,
  };
}

test('runningBackgroundCount counts live non-ambient tasks and subagents', () => {
  const tasks = [
    task({ taskId: 'bash' }),
    task({ taskId: 'ambient', taskType: 'monitor', ambient: true }),
    // A local_agent appears in both lists; it is one running item.
    task({ taskId: 'agent-1', taskType: 'local_agent' }),
  ];
  const agents = [
    agent({ agentId: 'agent-1' }),
    agent({ agentId: 'agent-2' }),
    agent({ agentId: 'agent-done', status: 'completed' }),
  ];
  assert.equal(runningBackgroundCount(tasks, agents), 3);
});

test('runningBackgroundCount is zero when every item has settled', () => {
  const tasks = [task({ taskId: 'bash', status: 'completed' })];
  const agents = [agent({ agentId: 'agent-1', status: 'completed' })];
  assert.equal(runningBackgroundCount(tasks, agents), 0);
});
