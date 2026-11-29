import type { BackgroundTaskInfo, Block, Item, SubagentInfo, SubagentStatus } from '@hermit/protocol';
import { toolRowLabel } from './tools.ts';
import { settledResultOf, type ProcessKind } from './process.ts';

type ToolBlockData = Extract<Block, { kind: 'tool' }>;

/**
 * One tool call that owns work the reader can follow: a subagent, a background
 * shell, a monitor. The call keeps its place in the transcript timeline, but it
 * renders as a status row instead of a tool card, and clicking it opens the
 * right panel's view of the same object.
 */
export interface TurnActivity {
  toolUseId: string;
  /** `agent` opens the subagents tab; `task` opens the tasks tab. */
  kind: 'agent' | 'task';
  agent: SubagentInfo | null;
  task: BackgroundTaskInfo | null;
  label: string;
  status: SubagentStatus;
  startedAt: string | null;
  durationMs: number | null;
  toolUses: number | null;
  /** The settled task's error/summary, for the inline one-liner. */
  summary: string | null;
  /** The instruction the launch call carried (an Agent/Task prompt). */
  prompt: string | null;
  /** A local_agent's task id is its agent id; ordinary tasks have none. */
  agentId: string | null;
}

/**
 * The kind of work an activity row stands for. A local agent is an agent, a
 * background shell is a command, and monitor/workflow keep their own kind so
 * the row and its group header resolve the same glyph.
 */
export function processKindOfActivity(activity: TurnActivity): ProcessKind {
  if (activity.kind === 'agent') return 'agent';
  const taskType = activity.task?.taskType;
  if (taskType === 'monitor') return 'monitor';
  if (taskType === 'local_workflow' || taskType === 'workflow') return 'workflow';
  return 'command';
}

function statusOf(block: ToolBlockData, agent: SubagentInfo | null, task: BackgroundTaskInfo | null): SubagentStatus {
  // For a local_agent the transcript evidence decides; the task record is a
  // second view of the same object and can lag a resume or a lost process.
  if (agent) return agent.status;
  if (task) return task.status;
  if (block.running) return 'running';
  return block.isError ? 'failed' : 'completed';
}

function isBackgroundInput(input: unknown): boolean {
  return Boolean(input && typeof input === 'object' && (input as Record<string, unknown>).run_in_background === true);
}

/**
 * Map every transcript tool call that has a followable object behind it.
 *
 * A call with no record is only promoted while it is still running (a live
 * event may not have produced the record yet) or when its input explicitly
 * moved it to the background. A finished, unrecorded call stays a normal tool
 * card: a clickable row that opens nothing is worse than no row.
 */
export function buildSessionActivities(
  items: Item[],
  agents: SubagentInfo[],
  tasks: BackgroundTaskInfo[],
): Map<string, TurnActivity> {
  const agentByTool = new Map<string, SubagentInfo>();
  for (const agent of agents) {
    if (agent.toolUseId) agentByTool.set(agent.toolUseId, agent);
  }
  const taskByTool = new Map<string, BackgroundTaskInfo>();
  const ambientTools = new Set<string>();
  for (const task of tasks) {
    if (!task.toolUseId) continue;
    // Ambient watchers keep the process alive but are explicitly not activity;
    // the transcript must not grow a clickable row for them.
    if (task.ambient) {
      ambientTools.add(task.toolUseId);
      continue;
    }
    taskByTool.set(task.toolUseId, task);
  }

  const out = new Map<string, TurnActivity>();
  for (const item of items) {
    if (item.kind !== 'assistant') continue;
    for (const block of item.blocks) {
      if (block.kind !== 'tool') continue;
      if (ambientTools.has(block.id)) continue;
      const agent = agentByTool.get(block.id) ?? null;
      const task = taskByTool.get(block.id) ?? null;

      let eligible = false;
      if (block.name === 'Task' || block.name === 'Agent') {
        eligible =
          Boolean(agent || task) || block.running || (isBackgroundInput(block.input) && block.isError !== true);
      } else if (block.name === 'Bash' && isBackgroundInput(block.input)) {
        eligible = Boolean(task) || Boolean(block.running);
      } else if (block.name === 'Monitor') {
        eligible = Boolean(task) || Boolean(block.running);
      }
      if (!eligible) continue;

      const kind: TurnActivity['kind'] =
        agent || task?.taskType === 'local_agent' || block.name === 'Task' || block.name === 'Agent' ? 'agent' : 'task';
      const input = block.input as Record<string, unknown> | null;
      const inputDescription = input && typeof input.description === 'string' ? input.description : '';
      out.set(block.id, {
        toolUseId: block.id,
        kind,
        agent,
        task,
        label:
          agent?.description ||
          task?.description ||
          inputDescription ||
          toolRowLabel(block.name, block.input) ||
          block.name,
        status: statusOf(block, agent, task),
        startedAt: task?.startedAt ?? agent?.startedAt ?? null,
        durationMs: task?.durationMs ?? agent?.durationMs ?? null,
        toolUses: task?.toolUses ?? agent?.toolUses ?? null,
        summary: settledResultOf(task),
        // The row's expanded body shows the assignment, not the outcome; a
        // shell task has no prompt and shows its command and output instead.
        prompt: input && typeof input.prompt === 'string' && input.prompt.trim() ? input.prompt.trim() : null,
        agentId: agent?.agentId ?? (task?.taskType === 'local_agent' ? task.taskId : null),
      });
    }
  }
  return out;
}
