import type { Block, Item, RunStage, SessionActivity } from '@hermit/protocol';
import { t } from '@lingui/core/macro';
import { prettyJson } from './json';

function basename(value: string): string {
  const clean = value.replace(/[\\/]+$/, '');
  const parts = clean.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || value;
}

export function toolFilePath(name: string, input: unknown): string | null {
  if (!['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(name)) return null;
  if (!input || typeof input !== 'object') return null;
  const value = input as Record<string, unknown>;
  const path =
    typeof value.file_path === 'string'
      ? value.file_path
      : typeof value.notebook_path === 'string'
        ? value.notebook_path
        : '';
  return path || null;
}

function pick(input: unknown, key: string): string {
  if (!input || typeof input !== 'object') return '';
  const value = (input as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : '';
}

/**
 * The one-line target of a tool call: the file, description, command or query
 * the row shows after its title. Bash prefers the description the model wrote
 * over the raw command, like Claude Code's own step names.
 */
export function toolTarget(name: string, input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  switch (name) {
    case 'Bash':
      return pick(input, 'description') || pick(input, 'command');
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit': {
      const path = toolFilePath(name, input);
      return path ? basename(path) : '';
    }
    case 'Grep': {
      const path = pick(input, 'path');
      return pick(input, 'pattern') + (path ? `  ${basename(path)}` : '');
    }
    case 'Glob':
      return pick(input, 'pattern');
    // Claude Code renamed the subagent tool from Task to Agent; the input
    // shape (description / subagent_type / prompt) did not change.
    case 'Task':
    case 'Agent':
      return pick(input, 'description') || pick(input, 'subagent_type');
    case 'WebFetch':
      return pick(input, 'url');
    case 'WebSearch':
      return pick(input, 'query');
    case 'Skill':
      return pick(input, 'skill');
    default:
      // A tool we do not know by name still usually describes itself in one
      // of these fields. Never fall back to the raw JSON: the row is a label,
      // and the full input is one click away in the tool body.
      return (
        pick(input, 'description') ||
        pick(input, 'command') ||
        pick(input, 'pattern') ||
        pick(input, 'path') ||
        pick(input, 'url') ||
        pick(input, 'query')
      );
  }
}

/**
 * The shell's exit status, derived from the result text rather than carried on
 * the wire: Claude Code writes a failed Bash result as `Exit code N` on its
 * first line. Only Bash results use that format, so the parse stays scoped to
 * it; a tool error without one has no exit status to name.
 */
export function toolExitCode(name: string, result: string | undefined): number | null {
  if (name !== 'Bash' || !result) return null;
  const firstLine = result.split('\n', 1)[0]?.trim() ?? '';
  const match = /^Exit code (-?\d+)$/.exec(firstLine);
  return match ? Number(match[1]) : null;
}

/**
 * Stable key for the single tool row's verb. It is the Chinese source verb, so
 * the row keeps its wording no matter which locale renders it.
 */
function toolVerbKey(name: string): string {
  switch (name) {
    case 'Bash':
    case 'BashOutput':
      return '运行';
    case 'Read':
      return '读取';
    case 'Write':
      return '写入';
    case 'Edit':
    case 'MultiEdit':
      return '编辑';
    case 'Grep':
      return '搜索';
    case 'Glob':
      return '查找';
    case 'WebFetch':
      return '获取';
    case 'WebSearch':
      return '联网搜索';
    case 'Task':
    case 'Agent':
      return '子代理';
    case 'TaskOutput':
      return '等待子代理';
    case 'TodoWrite':
    case 'ExitPlanMode':
    case 'mcp__ccd_turn__update_plan':
      return '计划';
    case 'mcp__ccd_turn__wrap_up':
      return '小结';
    case 'Skill':
      return '技能';
    case 'NotebookEdit':
      return '编辑笔记本';
    default:
      return name;
  }
}

export function toolVerb(name: string): string {
  switch (toolVerbKey(name)) {
    case '运行':
      return t`运行`;
    case '读取':
      return t`读取`;
    case '写入':
      return t`写入`;
    case '编辑':
      return t`编辑`;
    case '搜索':
      return t`搜索`;
    case '查找':
      return t`查找`;
    case '获取':
      return t`获取`;
    case '联网搜索':
      return t`联网搜索`;
    case '子代理':
      return t`子代理`;
    case '等待子代理':
      return t`等待子代理`;
    case '计划':
      return t`计划`;
    case '小结':
      return t`小结`;
    case '技能':
      return t`技能`;
    case '编辑笔记本':
      return t`编辑笔记本`;
    default:
      return name;
  }
}

/**
 * Tool families whose result is the content itself — a file, a match list, a
 * fetched page. Their open body reads as the row's continuation, so it renders
 * without a card; a box around a file's text only adds an edge to scan past.
 */
const PLAIN_BODY_CATEGORIES = new Set<ToolCategory>(['read', 'search', 'webFetch', 'webSearch']);

/**
 * Whether an open call shows its result as plain content instead of an
 * input/output card. A call with no result yet keeps the card, which is where
 * its input lives.
 */
export function toolPlainBody(name: string, result: string | undefined): boolean {
  return result !== undefined && PLAIN_BODY_CATEGORIES.has(toolCategory(name));
}

/**
 * The input an open call shows: a shell call shows the command it ran, not the
 * wrapper JSON around it.
 */
export function toolInputText(name: string, input: unknown): string {
  if (name === 'Bash' && typeof input === 'object' && input !== null) {
    const command = (input as Record<string, unknown>).command;
    if (typeof command === 'string' && command.trim() !== '') return command;
  }
  return prettyJson(input);
}

/** The kind of work a tool call does, for a process group's icon and title. */
export type ToolCategory =
  | 'commands'
  | 'read'
  | 'write'
  | 'edit'
  | 'search'
  | 'webSearch'
  | 'webFetch'
  | 'subagents'
  | 'plan'
  | 'questions'
  | 'tools';

export function toolCategory(name: string): ToolCategory {
  switch (name) {
    case 'Bash':
    case 'BashOutput':
    case 'KillShell':
      return 'commands';
    case 'Read':
      return 'read';
    case 'Write':
      return 'write';
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return 'edit';
    case 'Grep':
    case 'Glob':
      return 'search';
    case 'WebSearch':
      return 'webSearch';
    case 'WebFetch':
      return 'webFetch';
    case 'Task':
    case 'Agent':
    case 'TaskOutput':
      return 'subagents';
    case 'TodoWrite':
    case 'ExitPlanMode':
    case 'mcp__ccd_turn__update_plan':
      return 'plan';
    case 'AskUserQuestion':
      return 'questions';
    default:
      return 'tools';
  }
}

function assistantItems(items: readonly Item[]): Extract<Item, { kind: 'assistant' }>[] {
  const out: Extract<Item, { kind: 'assistant' }>[] = [];
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (item.kind !== 'assistant') break;
    out.unshift(item);
  }
  return out;
}

/**
 * Assistant items of a turn. When `turnId` is given (the run's current turn),
 * only assistant items of that exact turn qualify — never a trailing guess:
 * a new turn before its first assistant row yields an empty list (the model
 * is still being awaited), and late items of an older turn appended at the
 * tail cannot displace the current turn. Without `turnId`, keep the trailing
 * run fallback for single-turn callers and pre-turn-id data.
 */
export function currentTurnAssistants(items: readonly Item[], turnId?: string): Extract<Item, { kind: 'assistant' }>[] {
  if (turnId !== undefined) {
    return items.filter(
      (item): item is Extract<Item, { kind: 'assistant' }> => item.kind === 'assistant' && item.turnId === turnId,
    );
  }
  let inferred: string | undefined;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (item.kind === 'assistant') {
      if (item.turnId) inferred = item.turnId;
      break;
    }
    if (item.turnId) {
      inferred = item.turnId;
      break;
    }
  }
  if (!inferred) return assistantItems(items);
  return items.filter(
    (item): item is Extract<Item, { kind: 'assistant' }> => item.kind === 'assistant' && item.turnId === inferred,
  );
}

/**
 * The label of one tool row, in Claude Code's own words: Bash calls show the
 * description the model wrote (`查看通知解析逻辑`), not the raw command. Every
 * other tool keeps the verb + target form (`读取 Message.tsx`).
 */
export function toolRowLabel(name: string, input: unknown): string {
  if (name === 'Bash') return toolTarget(name, input) || t`运行命令`;
  const target = toolTarget(name, input);
  return target ? `${toolVerb(name)} ${target}` : toolVerb(name);
}

function stepForBlock(block: Block): string | null {
  if (block.kind === 'tool') {
    if (block.name === 'AskUserQuestion' || block.name === 'TodoWrite') return null;
    return toolRowLabel(block.name, block.input);
  }
  return null;
}

/**
 * Human-readable current action for the running turn's digest. A running tool
 * is the step itself. Otherwise the model owns the turn: it is streaming a
 * reply, or — between two tool calls — thinking about the result it just got.
 * Those gaps are why the digest used to fall back to a generic label: the last
 * block is a finished tool with nothing after it yet.
 */
export function currentStep(items: readonly Item[], turnId?: string): string | null {
  const assistants = currentTurnAssistants(items, turnId);
  if (assistants.length === 0) return null;
  const blocks: Block[] = assistants.flatMap((item) => item.blocks);
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i];
    if (block.kind === 'tool' && block.running) {
      const step = stepForBlock(block);
      if (step) return step;
    }
  }
  const last = blocks[blocks.length - 1];
  if (last?.kind === 'text' && last.text.trim()) return t`正在回复`;
  return t`正在思考`;
}

/** One line of a block's text, short enough for the list's second line. */
function excerpt(text: string, max = 90): string {
  const line =
    text
      .trim()
      .split('\n')
      .find((value) => value.trim()) ?? '';
  const clean = line.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

/**
 * The model has produced nothing visible since the last step: no tool is in
 * flight, and the newest assistant message either has not started, has no
 * blocks yet, or ends on a settled call / an empty block.
 *
 * A live stream says a call is running (`running`); a transcript writes the
 * call before its result, so a call with no result is the one still in flight
 * there. Callers gate this on the turn actually being worked on — a finished
 * turn whose last call was interrupted also lacks a result.
 */
export function awaitsModelResponse(items: readonly Item[], turnId?: string): boolean {
  const assistants = currentTurnAssistants(items, turnId);
  const blocks = assistants.flatMap((item) => item.blocks);
  // Parallel calls return in any order: a settled last block does not mean the
  // turn is between steps while an earlier call is still running.
  if (blocks.some((block) => block.kind === 'tool' && (block.running === true || block.result === undefined))) {
    return false;
  }
  const last = blocks[blocks.length - 1];
  if (!last) return true;
  if (last.kind === 'tool') return true;
  return !last.text.trim();
}

/**
 * The newest concrete step of the running turn, for the list's second line.
 *
 * Unlike `currentStep`, which answers "is it running a tool or writing", this
 * names each block the turn passes through — the tool, the thinking excerpt,
 * the reply excerpt — so a long turn reads as progress instead of a spinner
 * with a static label. A running tool still wins: with parallel calls or a
 * streamed text block before the call, the call is what is happening now.
 */
export function latestStep(items: readonly Item[], turnId?: string): string | null {
  const assistants = currentTurnAssistants(items, turnId);
  if (assistants.length === 0) return null;
  const blocks: Block[] = assistants.flatMap((item) => item.blocks);
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i];
    if (block.kind === 'tool' && block.running) {
      const step = stepForBlock(block);
      if (step) return step;
    }
  }
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i];
    if (block.kind === 'tool') {
      const step = stepForBlock(block);
      if (step) return step;
      continue;
    }
    if (block.kind === 'thinking') {
      const text = excerpt(block.text);
      if (text) return t`思考：${text}`;
      continue;
    }
    if (block.kind === 'text') {
      const text = excerpt(block.text);
      if (text) return t`回复：${text}`;
    }
  }
  return null;
}

/**
 * What a paused run is waiting on: live background tasks, or the wake-up turn
 * the CLI owes after their notification settled. Shared by the session list's
 * live step and the paused turn's header so both use the same words.
 */
export function waitingActivityLabel(backgroundTasks: number | undefined): string {
  return (backgroundTasks ?? 0) > 0 ? t`等待后台任务` : t`继续处理中`;
}

/**
 * The label for a run that is waiting for the model, keyed by the server's
 * startup stage. `running` means the prompt was handed over, not that the
 * model has answered: for the session list it reads as waiting for the model.
 * Absent or unknown stages keep the legacy wording.
 */
export function waitingStageLabel(stage: RunStage | undefined): string {
  switch (stage) {
    case 'starting':
      return t`正在启动运行时`;
    case 'preparing':
      return t`正在准备消息`;
    case 'running':
    default:
      return t`等待模型响应`;
  }
}

/** The second-line label for a step the server derived from a transcript. */
export function activityLabel(activity: SessionActivity): string | null {
  if (activity.kind === 'tool') {
    if (activity.name === 'AskUserQuestion' || activity.name === 'TodoWrite') return null;
    return toolRowLabel(activity.name, activity.input);
  }
  if (activity.kind === 'waiting') {
    switch (activity.reason) {
      case 'user':
        return t`等待你处理`;
      case 'background':
        return t`等待后台任务`;
      case 'resume':
        return t`继续处理中`;
      case 'model':
        return waitingStageLabel(activity.stage);
    }
  }
  const text = excerpt(activity.text);
  if (!text) return null;
  return activity.kind === 'thinking' ? t`思考：${text}` : t`回复：${text}`;
}
