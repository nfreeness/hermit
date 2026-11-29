import assert from 'node:assert/strict';
import test from 'node:test';
import type { BackgroundTaskInfo, Block, Item, SubagentInfo } from '@hermit/protocol';
import { buildSessionActivities } from '../../web/src/utils/activity.ts';

function tool(
  id: string,
  name: string,
  input: Record<string, unknown> = {},
  extra: { running?: boolean; isError?: boolean } = {},
): Item {
  const block: Block = {
    kind: 'tool',
    id,
    name,
    input,
    running: extra.running ?? false,
    ...(extra.isError ? { isError: true } : {}),
  };
  return {
    kind: 'assistant',
    id: `item-${id}`,
    timestamp: null,
    blocks: [block],
  };
}

function agent(overrides: Partial<SubagentInfo> & { agentId: string }): SubagentInfo {
  return {
    sessionId: 's',
    description: '找 bug',
    agentType: 'general-purpose',
    status: 'completed',
    startedAt: null,
    endedAt: null,
    durationMs: null,
    messageCount: 1,
    toolUses: 2,
    tokens: null,
    ...overrides,
  };
}

function task(overrides: Partial<BackgroundTaskInfo> & { taskId: string }): BackgroundTaskInfo {
  return {
    taskType: 'local_bash',
    description: `task ${overrides.taskId}`,
    status: 'running',
    ...overrides,
  };
}

test('a Task call with a subagent becomes an agent activity', () => {
  const activities = buildSessionActivities(
    [tool('t1', 'Task', { description: '找 bug', subagent_type: 'general-purpose' })],
    [agent({ agentId: 'a1', toolUseId: 't1', status: 'running' })],
    [],
  );
  const activity = activities.get('t1');
  assert.ok(activity);
  assert.equal(activity.kind, 'agent');
  assert.equal(activity.agentId, 'a1');
  assert.equal(activity.label, '找 bug');
  assert.equal(activity.status, 'running');
  assert.equal(activity.toolUses, 2);
});

test('an async agent task without a subagent record still opens the agent', () => {
  const activities = buildSessionActivities(
    [tool('t1', 'Agent', { description: 'review' })],
    [],
    [
      task({
        taskId: 'agent_task',
        taskType: 'local_agent',
        description: 'review',
        status: 'completed',
        toolUseId: 't1',
        summary: 'Agent "review" completed',
      }),
    ],
  );
  const activity = activities.get('t1')!;
  assert.equal(activity.kind, 'agent');
  assert.equal(activity.agentId, 'agent_task');
  assert.equal(activity.status, 'completed');
  // A clean finish is already said by the check mark; the CLI's English
  // summary is not repeated in the row.
  assert.equal(activity.summary, null);
});

test('a background Bash call becomes a task activity', () => {
  const activities = buildSessionActivities(
    [tool('t1', 'Bash', { command: 'pnpm dev', run_in_background: true })],
    [],
    [
      task({
        taskId: 'b1',
        toolUseId: 't1',
        status: 'failed',
        summary: 'Background command failed',
        exitCode: 1,
        durationMs: 2000,
      }),
    ],
  );
  const activity = activities.get('t1')!;
  assert.equal(activity.kind, 'task');
  assert.equal(activity.agentId, null);
  assert.equal(activity.status, 'failed');
  assert.equal(activity.durationMs, 2000);
  assert.equal(activity.summary, '退出码 1');
});

test('a running Monitor is followable before its task record arrives', () => {
  const activities = buildSessionActivities([tool('t1', 'Monitor', {}, { running: true })], [], []);
  assert.equal(activities.get('t1')?.status, 'running');
  assert.equal(activities.get('t1')?.kind, 'task');
});

test('a settled unrecorded Monitor stays a normal tool card', () => {
  const activities = buildSessionActivities([tool('t1', 'Monitor', {}, { running: false })], [], []);
  assert.equal(activities.has('t1'), false);
});

test('a failed launch without a record does not create a dead entry', () => {
  const activities = buildSessionActivities(
    [tool('t1', 'Task', { description: 'bad', run_in_background: true }, { isError: true })],
    [],
    [],
  );
  assert.equal(activities.has('t1'), false);
});

test('a foreground Bash call is not an activity', () => {
  const activities = buildSessionActivities([tool('t1', 'Bash', { command: 'ls' })], [], []);
  assert.equal(activities.has('t1'), false);
});

test('a running Task without records is still visible, just not openable', () => {
  const activities = buildSessionActivities(
    [tool('t1', 'Task', { description: '长时间任务' }, { running: true })],
    [],
    [],
  );
  const activity = activities.get('t1')!;
  assert.equal(activity.kind, 'agent');
  assert.equal(activity.status, 'running');
  assert.equal(activity.label, '长时间任务');
  assert.equal(activity.agentId, null);
});

test('an ambient watcher never becomes a transcript activity', () => {
  // The SDK asks hosts to keep ambient watchers out of activity indicators.
  const activities = buildSessionActivities(
    [tool('t1', 'Monitor', {}, { running: true })],
    [],
    [task({ taskId: 'w1', taskType: 'monitor', toolUseId: 't1', ambient: true })],
  );
  assert.equal(activities.has('t1'), false);
});

test('a local agent transcript outranks its older task record', () => {
  // The task record is one run; the agent status already accounts for a later
  // resume, so a completed task must not hide a live agent.
  const resumed = buildSessionActivities(
    [tool('t1', 'Task', { description: 'x' })],
    [agent({ agentId: 'a1', toolUseId: 't1', status: 'running' })],
    [task({ taskId: 'a1', taskType: 'local_agent', toolUseId: 't1', status: 'stopped' })],
  );
  assert.equal(resumed.get('t1')?.status, 'running');

  const settled = buildSessionActivities(
    [tool('t1', 'Task', { description: 'x' })],
    [agent({ agentId: 'a1', toolUseId: 't1', status: 'completed' })],
    [task({ taskId: 'a1', taskType: 'local_agent', toolUseId: 't1', status: 'running' })],
  );
  assert.equal(settled.get('t1')?.status, 'completed');
});

test('an agent carries its launch prompt; a shell task has none', () => {
  const activities = buildSessionActivities(
    [
      tool('t1', 'Task', { description: '找 bug', prompt: '  看看登录流程  ' }),
      tool('t2', 'Bash', { command: 'sleep 60', run_in_background: true }),
    ],
    [agent({ agentId: 'a1', toolUseId: 't1' })],
    [task({ taskId: 'b1', toolUseId: 't2', command: 'sleep 60' })],
  );
  assert.equal(activities.get('t1')?.prompt, '看看登录流程');
  assert.equal(activities.get('t2')?.prompt, null);
});
