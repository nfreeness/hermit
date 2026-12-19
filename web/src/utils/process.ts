import type { BackgroundTaskInfo, SubagentInfo, SubagentStatus, SubagentTerminalReason } from '@hermit/protocol';
import { t } from '@lingui/core/macro';
import { i18n } from '@lingui/core';

/** The process classes the UI draws; they share one icon set and one row. */
export type ProcessKind = 'agent' | 'command' | 'monitor' | 'workflow' | 'task';

function buildProcessKindLabels(): Record<ProcessKind, string> {
  return {
    agent: t`子代理`,
    command: t`命令`,
    monitor: t`监视`,
    workflow: t`工作流`,
    task: t`任务`,
  };
}

export let PROCESS_KIND_LABEL = buildProcessKindLabels();
i18n.on('change', () => {
  PROCESS_KIND_LABEL = buildProcessKindLabels();
});

function processKindOf(taskType: string | null | undefined): ProcessKind {
  if (taskType === 'local_agent') return 'agent';
  if (taskType === 'local_bash') return 'command';
  if (taskType === 'monitor') return 'monitor';
  if (taskType === 'local_workflow' || taskType === 'workflow') return 'workflow';
  return 'task';
}

/**
 * One object the CLI runs beside the reply, whichever table it was read from.
 * A local_agent exists in both the task list and the subagent list; it is one
 * item here, with the agent's transcript attached.
 */
export interface ProcessItem {
  id: string;
  kind: ProcessKind;
  status: SubagentStatus;
  terminalReason?: SubagentTerminalReason;
  label: string;
  startedAt: string | null;
  durationMs: number | null;
  task: BackgroundTaskInfo | null;
  agent: SubagentInfo | null;
  ambient: boolean;
}

function agentLabel(agent: SubagentInfo): string {
  return agent.description || agent.agentType || agent.agentId.slice(0, 8);
}

/**
 * The settled line says why it ended, not what it consumed. A clean exit is
 * already said by the check mark and the duration; the CLI's English
 * "Background command … completed (exit code 0)" is not worth repeating.
 */
export function settledResultOf(task: BackgroundTaskInfo | null): string | null {
  if (!task || task.status === 'running') return null;
  if (task.error) return task.error;
  if (task.exitCode !== null && task.exitCode !== undefined && task.exitCode !== 0) {
    return t`退出码 ${task.exitCode}`;
  }
  if (task.status === 'stopped') return t`已停止`;
  if (task.status === 'failed') return task.summary || t`失败`;
  return null;
}

function fromTask(task: BackgroundTaskInfo, agent: SubagentInfo | null): ProcessItem {
  // A local_agent's task record and its transcript describe one object, but
  // the transcript carries the stronger end evidence. The task row must not
  // keep saying running when the agent has settled (or the reverse).
  const running = agent ? agent.status === 'running' : task.status === 'running';
  return {
    id: task.taskId,
    kind: agent ? 'agent' : processKindOf(task.taskType),
    status: agent ? agent.status : task.status,
    terminalReason: running ? undefined : (agent?.terminalReason ?? task.terminalReason),
    label: agent ? agentLabel(agent) : task.description || PROCESS_KIND_LABEL[processKindOf(task.taskType)],
    startedAt: task.startedAt ?? agent?.startedAt ?? null,
    durationMs: task.durationMs ?? agent?.durationMs ?? null,
    task,
    agent,
    ambient: task.ambient === true,
  };
}

function fromAgent(agent: SubagentInfo): ProcessItem {
  return {
    id: agent.agentId,
    kind: 'agent',
    status: agent.status,
    terminalReason: agent.terminalReason,
    label: agentLabel(agent),
    startedAt: agent.startedAt,
    durationMs: agent.durationMs,
    task: null,
    agent,
    ambient: false,
  };
}

/** Merge both sources without drawing an agent twice. */
export function buildProcessItems(tasks: BackgroundTaskInfo[], agents: SubagentInfo[]): ProcessItem[] {
  const agentById = new Map(agents.map((agent) => [agent.agentId, agent]));
  const merged = new Map<string, ProcessItem>();
  for (const task of tasks) {
    const agent = task.taskType === 'local_agent' ? (agentById.get(task.taskId) ?? null) : null;
    merged.set(task.taskId, fromTask(task, agent));
  }
  for (const agent of agents) {
    if (merged.has(agent.agentId)) continue;
    merged.set(agent.agentId, fromAgent(agent));
  }
  return [...merged.values()];
}

/**
 * How many non-ambient items are running right now. The session-owned work is
 * the one the title bar and the workbench tab point at; ambient monitors are
 * left to the task panel.
 */
export function runningBackgroundCount(tasks: BackgroundTaskInfo[], agents: SubagentInfo[]): number {
  let count = 0;
  for (const item of buildProcessItems(tasks, agents)) {
    if (!item.ambient && item.status === 'running') count += 1;
  }
  return count;
}

/** Running first, then most recent. */
export function sortProcessItems(items: ProcessItem[]): ProcessItem[] {
  return [...items].sort((left, right) => {
    if ((left.status === 'running') !== (right.status === 'running')) {
      return left.status === 'running' ? -1 : 1;
    }
    const leftTime = left.startedAt ? Date.parse(left.startedAt) : 0;
    const rightTime = right.startedAt ? Date.parse(right.startedAt) : 0;
    return rightTime - leftTime;
  });
}
