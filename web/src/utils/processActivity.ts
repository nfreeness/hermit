import { t } from '@lingui/core/macro';
import type { ProcessKind } from './process';
import type { QuestionState } from './questionReply';
import { toolCategory, toolTarget, type ToolCategory } from './tools';

/**
 * One row of process evidence. A thinking node may hold several protocol
 * blocks, so callers flatten blocks, not timeline nodes.
 */
export type ProcessEntry =
  | { kind: 'thinking'; text: string }
  | { kind: 'tool'; name: string; input: unknown; running?: boolean }
  /** A settled subagent or background task that joined the run. */
  | { kind: 'activity'; activityKind: ProcessKind }
  /** One answered, skipped, rejected or still-waiting question batch. */
  | { kind: 'question'; state: QuestionState };

export type ProcessActivity = 'thinking' | 'monitor' | 'workflow' | ToolCategory;

/**
 * The header's glyph kind: the live step's category, or `group` for a settled
 * group, whose header is a group rather than one more row.
 */
type ProcessSummaryIcon = ProcessActivity | 'group';

export interface ProcessSummary {
  /** The category the live title comes from. */
  activity: ProcessActivity;
  /** What the group header leads with. */
  icon: ProcessSummaryIcon;
  title: string;
}

const LIVE_DETAIL_MAX = 160;

/**
 * The completion marker shared by the Chinese labels. Two finished labels are
 * joined as `已完成分析并读取文件`, so the shared `已` stays on the first label
 * only. Other locales' labels do not carry this prefix, and `startsWith` on
 * them is a no-op.
 */
const COMPLETION_PREFIX = '已';

function closedActivityLabel(activity: ProcessActivity): string {
  switch (activity) {
    case 'thinking':
      return t`已完成分析`;
    case 'commands':
      return t`执行了命令`;
    case 'read':
      return t`已读取文件`;
    case 'write':
      return t`已写入文件`;
    case 'edit':
      return t`修改了文件`;
    case 'search':
      return t`已搜索代码`;
    case 'webSearch':
      return t`已搜索网页`;
    case 'webFetch':
      return t`已访问网页`;
    case 'subagents':
      return t`已协调子代理`;
    case 'monitor':
      return t`已监视`;
    case 'workflow':
      return t`已运行工作流`;
    case 'plan':
      return t`更新了计划`;
    case 'questions':
      return t`向你提出了问题`;
    case 'tools':
      return t`已调用工具`;
  }
}

/**
 * Only reasoning and a running tool call title a live group: a settled
 * activity row never names the live step, so monitor and workflow have no live
 * label.
 */
type LiveActivity = 'thinking' | ToolCategory;

export function liveActivityLabel(activity: LiveActivity): string {
  switch (activity) {
    case 'thinking':
      return t`正在思考`;
    case 'commands':
      return t`正在运行命令`;
    case 'read':
      return t`正在读取文件`;
    case 'write':
      return t`正在写入文件`;
    case 'edit':
      return t`正在编辑文件`;
    case 'search':
      return t`正在搜索代码`;
    case 'webSearch':
      return t`正在搜索网页`;
    case 'webFetch':
      return t`正在访问网页`;
    case 'subagents':
      return t`正在协调子代理`;
    case 'plan':
      return t`正在更新计划`;
    case 'questions':
      return t`等待你的操作`;
    case 'tools':
      return t`正在调用工具`;
  }
}

/**
 * The header category for a task the timeline already knows by its own name.
 * Monitor and workflow keep their own categories so the header cannot show a
 * terminal glyph above a row that shows an eye or layers.
 */
function activityOfKind(kind: ProcessKind): ProcessActivity {
  switch (kind) {
    case 'agent':
      return 'subagents';
    case 'monitor':
      return 'monitor';
    case 'workflow':
      return 'workflow';
    case 'command':
    case 'task':
      return 'commands';
  }
}

/**
 * Rank categories by call count, breaking ties by first appearance. Reasoning
 * is the whole title only when there is no tool call: beside real work it adds
 * no information to the header.
 */
function rankedActivities(entries: readonly ProcessEntry[]): { activity: ProcessActivity; count: number }[] {
  const counts = new Map<ProcessActivity, number>();
  const order: ProcessActivity[] = [];
  for (const entry of entries) {
    const activity: ProcessActivity =
      entry.kind === 'thinking'
        ? 'thinking'
        : entry.kind === 'activity'
          ? activityOfKind(entry.activityKind)
          : entry.kind === 'question'
            ? 'questions'
            : toolCategory(entry.name);
    if (!counts.has(activity)) order.push(activity);
    counts.set(activity, (counts.get(activity) ?? 0) + 1);
  }
  const ranked = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || order.indexOf(a[0]) - order.indexOf(b[0]))
    .map(([activity, count]) => ({ activity, count }));
  const tools = ranked.filter((entry) => entry.activity !== 'thinking');
  return tools.length > 0 ? tools : ranked;
}

/** One readable line, bounded so a long command cannot become the title. */
function oneLine(value: string): string {
  const normalized = value.replace(/\s+/g, ' ').trim();
  const chars = Array.from(normalized);
  if (chars.length <= LIVE_DETAIL_MAX) return normalized;
  return `${chars
    .slice(0, LIVE_DETAIL_MAX - 1)
    .join('')
    .trimEnd()}…`;
}

/**
 * The one-line detail of the live step. Only a running call has one: its target
 * is the only step name the writer itself reports. Reasoning is not a step
 * name — a thinking block's text is what the model is telling itself, it
 * changes with every finished paragraph, and it reads as raw prose rather
 * than a status. The thinking row shows its own clock instead. No live source
 * means no detail, so the title falls back to the activity alone rather than
 * to stale text.
 */
function liveDetail(entries: readonly ProcessEntry[]): string {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry?.kind !== 'tool' || !entry.running) continue;
    return oneLine(toolTarget(entry.name, entry.input)) || oneLine(entry.name);
  }
  return '';
}

/** Lower-case a continued label so an English title reads as one sentence. */
function continuation(label: string): string {
  return label.charAt(0).toLowerCase() + label.slice(1);
}

/**
 * A finished group's title: its top three categories without counts, joined as
 * a sentence rather than a list. Two labels share one `并`, and the Chinese
 * completion prefix stays on the first only; three take commas; more than
 * three end in `等`.
 */
function closedTitle(ranked: readonly { activity: ProcessActivity; count: number }[]): string {
  const labels = ranked.slice(0, 3).map((entry) => closedActivityLabel(entry.activity));
  const first = labels[0];
  if (first === undefined) return closedActivityLabel('thinking');
  const second = labels[1];
  if (second === undefined) return first;
  if (labels.length === 2) {
    const rest =
      first.startsWith(COMPLETION_PREFIX) && second.startsWith(COMPLETION_PREFIX)
        ? second.slice(COMPLETION_PREFIX.length)
        : second;
    return t`${first}并${continuation(rest)}`;
  }
  const rest = labels.slice(1).map(continuation).join(t`，`);
  const title = t`${first}，${rest}`;
  return ranked.length > 3 ? t`${title}等` : title;
}

/**
 * Whether a process group renders as live (its running summary, automatic
 * open and held rows). The turn staying open is not enough: a paused run keeps
 * its header and fold control, but the model is not working, so its groups
 * read as settled. External writers held on a prompt have no frozen input and
 * stay on their own `externalState` branch.
 */
export function processGroupLive(args: {
  active: boolean;
  frozen: boolean;
  hasRunning: boolean;
  isTail: boolean;
}): boolean {
  if (!args.active || args.frozen) return false;
  return args.hasRunning || args.isTail;
}

/** The minimal process-group shape shared by the transcript and search views. */
export interface LiveProcessGroupFacts {
  readonly kind: string;
  readonly nodes?: readonly { readonly kind: string; readonly block?: { readonly running?: boolean } }[];
}

/**
 * The one process group a running turn may show as live.
 *
 * When the last visible group is a process group it is the turn's current
 * activity even between calls; every earlier group is settled, including one
 * that still carries a stale running flag from an old stream. When the last
 * visible group is prose or a divider, only a process group that actually has
 * a running tool (the latest one) stays live. A turn never shows two live
 * groups at once.
 */
export function liveProcessGroupIndex(groups: readonly LiveProcessGroupFacts[], lastVisibleGroupIndex: number): number {
  if (lastVisibleGroupIndex < 0) return -1;
  if (groups[lastVisibleGroupIndex]?.kind === 'process') return lastVisibleGroupIndex;
  for (let index = lastVisibleGroupIndex - 1; index >= 0; index -= 1) {
    const group = groups[index];
    if (group?.kind !== 'process') continue;
    if (group.nodes?.some((node) => node.kind === 'tool' && node.block?.running === true)) return index;
  }
  return -1;
}

/**
 * The header of one run of process rows. A live group names what is happening
 * now (and, at the levels that ask for it, the exact target); a closed group
 * names the kinds of work it did, in the past tense and without counts.
 *
 * With no call in flight, the group is either reading a model that is already
 * producing something or waiting for its next message. `awaitingModel` is the
 * second case: the live stream has delivered nothing visible since the last
 * step, so the title claims a wait rather than reasoning it cannot show.
 */
/**
 * The live phase of an external writer. `waiting` means the CLI is blocked on
 * the reader; `replying` means it is generating and no call is in flight.
 */
export type ExternalLiveState = 'waiting' | 'replying';

export function summarizeProcess(
  entries: readonly ProcessEntry[],
  live: boolean,
  withDetail: boolean,
  awaitingModel = false,
  external?: ExternalLiveState,
  statusOverride?: string | null,
): ProcessSummary {
  const ranked = rankedActivities(entries);
  if (live) {
    // An external writer blocked on the reader is the step to act on, even
    // when the permission-pending call is marked running.
    if (external === 'waiting') {
      return { activity: 'questions', icon: 'questions', title: t`等待你处理` };
    }
    // A staged Hermit run names its startup/waiting phase in the live group
    // head; the turn header keeps its own 工作中/发送中 row with the clock.
    if (statusOverride) {
      return { activity: 'thinking', icon: 'thinking', title: statusOverride };
    }
    // An external writer blocked on a question is the step the reader has to
    // act on, even when an earlier call in the run is still marked running.
    if (entries.some((entry) => entry.kind === 'question' && entry.state === 'waiting')) {
      return { activity: 'questions', icon: 'questions', title: liveActivityLabel('questions') };
    }
    const running = [...entries]
      .reverse()
      .find(
        (entry): entry is Extract<ProcessEntry, { kind: 'tool' }> => entry.kind === 'tool' && entry.running === true,
      );
    if (running) {
      const activity = toolCategory(running.name);
      const label = liveActivityLabel(activity);
      const detail = withDetail ? liveDetail(entries) : '';
      return { activity, icon: activity, title: detail ? t`${label} · ${detail}` : label };
    }
    return {
      activity: 'thinking',
      icon: 'thinking',
      title: awaitingModel
        ? external === 'replying'
          ? t`模型回复中`
          : t`等待模型响应`
        : liveActivityLabel('thinking'),
    };
  }
  const activity = ranked[0]?.activity ?? 'thinking';
  // A settled group always leads with the group glyph, however many kinds it
  // did: the header stands for the whole run, and repeating a category glyph
  // would make it look like one more row. A live header keeps the glyph of the
  // step it names (see above), which is what the reader is watching.
  return { activity, icon: 'group', title: closedTitle(ranked) };
}
