import {
  closeSync,
  existsSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  type Dirent,
  type Stats,
} from 'node:fs';
import { open as openAsync, stat as statAsync } from 'node:fs/promises';
import path from 'node:path';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { weighValue } from '@hermit/protocol/weigh';
import { sessionReferencePlainText } from '@hermit/protocol/session-reference';
import {
  hasSessionReferenceContext,
  stripSessionReferenceContent,
  stripSessionReferenceContext,
} from '@hermit/protocol/session-reference';
import { isGoalClearCommand } from '../agent/goal-control.js';
import { currentIndexedFile, requestSessionProbe } from '../read-model/session-index.js';
import type {
  BackgroundTaskInfo,
  Block,
  Branch,
  ContextUsage,
  GoalState,
  ImageRef,
  Item,
  NoticeCode,
  PermissionMode,
  Plan,
  PlanItem,
  PlanStatus,
  ReadModelProfile,
  SessionActivity,
  SessionSummary,
  TurnChangePartial,
  TurnInfo,
  WrapUpAction,
} from '@hermit/protocol';
import { changeFromToolResult, foldTurnChanges, mergeFileChange, type FileChange } from './changes.js';
import { readInformational } from './informational.js';
import { CLAUDE_PROJECTS_DIR, isPermissionMode } from '../config.js';
import { saveAttachmentBase64 } from '../state/attachments.js';
import { UnitCollector } from '../search/extract.js';
import { plainText, type SearchUnit } from '../search/session-search.js';
import { projectIdFor } from './project-id.js';
import { parseQuestionAnswers } from './question-answers.js';
import { normalizeQuestions } from './questions.js';
import {
  createRingState,
  finalizeTailRing,
  pushTailRingItem,
  tailSection,
  trimTailRing,
  type TailParseSection,
  type TailRingState,
} from '../transcript/tail-ring.js';
import { readBoundedTailText, TAIL_READ_MAX_BYTES, type BoundedTailResult } from '../transcript/bounded-read.js';
import { readPreserved, resolveView, type ResolvedView, type ViewGraph } from './view.js';
import { CompactViewRows } from './view-rows.js';
import {
  MAX_INCREMENTAL_APPEND_BYTES,
  MAX_INDEX_LINE_BYTES,
  STREAM_THRESHOLD_BYTES,
  TranscriptChangedError,
  noteSkippedLongLines,
  parseValidTranscriptRow,
  preservesSnapshotPrefix,
  sameFdSnapshot,
  snapshotFd,
  streamFdLinesSync,
  streamFdLinesAsync,
  type FdSnapshot,
} from '../transcript/read.js';

/**
 * Parsing one transcript file. This module owns the jsonl format and the
 * in-process caches; it knows nothing about the read model, HTTP, or config
 * visibility. `parseForIndex` is the cache-free entry a worker uses.
 */

// The pulse shape is shared with the other runtimes and the external-turn
// tracker; it lives in `agent/` so a harness contract does not import a
// backend module. Re-exported here for the existing callers.
import type { LiveTaskPulse, SessionPulse, TurnEndPulse, TurnPulse } from '../agent/turn-pulse.js';
import { summarizeSessionTitle } from '../agent/session-title.js';
export type { SessionPulse, TurnEndPulse };

export interface ForkRowRef {
  uuid: string;
  line: number;
  endOffset: number;
}

export interface ForkSegmentInfo {
  segmentId: string;
  turnId: string;
  startedAt: string | null;
  lastRow: (ForkRowRef & { kind: 'user' | 'assistant' | 'tool_result' }) | null;
  terminal: boolean;
  aborted: boolean;
  shutdown: boolean;
  contentAfterTerminal: boolean;
  visible: boolean;
  runningTaskIds: string[];
  startsAfterWake: boolean;
}

export interface ForkTaskLaunchInfo {
  taskId: string;
  segmentId: string;
  turnId: string;
}

export interface ForkAnalysis {
  segments: ForkSegmentInfo[];
  taskLaunches: ForkTaskLaunchInfo[];
  openSegment: boolean;
  historyTruncated: boolean;
}

interface ParsedSession {
  summary: SessionSummary;
  items: Item[];
  /** Turns in transcript order; drives grouping and duration in the UI. */
  turns: TurnInfo[];
  /** Other terminal branches on the same transcript, newest first. */
  branches: Branch[];
  /** Turn boundaries for the server's external-turn tracker. */
  pulse: TurnPulse;
  /** Background tasks the transcript has not seen settle yet. */
  tasks?: BackgroundTaskInfo[];
  /** Worker-only fork segment/task analysis; never persisted. */
  forkAnalysis?: ForkAnalysis;
  /**
   * A compaction seam could not be stitched, so an earlier era is missing from
   * the transcript: Claude Code deleted those rows from the file. Absent on a
   * summary-only read, which never builds the view.
   */
  historyTruncated?: boolean;
  /** False when the transcript holds only local slash commands (e.g. /context). */
  substantive: boolean;
  /** Bounded newest-item ring when the caller asked for a tail projection. */
  tail?: TailParseSection;
}

interface CacheEntry<T> {
  key: string;
  /** File this view belongs to; mirrors the transcript entry's lifetime. */
  file?: string;
  value: T;
  /** Parsed-object bytes, for the caches that share the transcript budget. */
  weight?: number;
}

const detailCache = new Map<string, CacheEntry<ParsedSession>>();
const summaryCache = new Map<string, CacheEntry<{ summary: SessionSummary; substantive: boolean; pulse: TurnPulse }>>();
// Main-thread caches are zero by default: the interactive worker pool owns the
// detail cache budget and configures each worker with its share explicitly.
let DETAIL_CACHE_LIMIT = 0;
let SUMMARY_CACHE_LIMIT = 0;

import {
  activityForBlock,
  contentToText,
  contextFromRow,
  contextFromUsage,
  clipMiddle,
  laterContext,
  looksLikeInjectedContext,
  parseContextCommand,
  parseLocalCommandOutput,
  reportedWindow,
  TERMINAL_STOP_REASONS,
  truncate,
  type UsageLike,
} from './parser-context.js';
import { isPeerRow, readPeerUserRow, readQueuedPeerMessage } from './peer-message.js';
import {
  classifyPeerDeliveryText,
  peerDeliveryMsgIds,
  peerDeliveryNoticeText,
  readPeerDeliveryPrompt,
  readPeerDeliveryRow,
  type PeerDeliveryCode,
  type PeerDeliveryFeedback,
} from './peer-delivery.js';

// The patterns are anchored to the start of the result: a `cat` of another
// transcript, or any output that happens to contain this boilerplate, must not
// register a task the call never launched.
const BASH_BACKGROUND_RE = /^Command running in background with ID:\s*([A-Za-z0-9_-]+)/;
const MONITOR_START_RE = /^Monitor started \(task\s+([A-Za-z0-9_-]+)/;
const AGENT_LAUNCH_RE = /^Async agent launched successfully[\s\S]{0,600}?\bagentId:\s*([A-Za-z0-9_-]+)/;
const AGENT_JSON_RE = /"agentId"\s*:\s*"([A-Za-z0-9_-]+)"/;
/** The JSON form of an async launch: a single object, not arbitrary output. */
const AGENT_JSON_HEAD_RE = /^\{[\s\S]*?"status"\s*:\s*"async_launched"/;
const TASK_ID_RE = /<task-id>\s*([^<\s]+)\s*<\/task-id>/g;
const TASK_TOOL_USE_RE = /<tool-use-id>\s*([^<\s]+)\s*<\/tool-use-id>/;
const TASK_STATUS_RE = /<status>\s*([^<\s]+)\s*<\/status>/;
const TASK_SUMMARY_RE = /<summary>([\s\S]*?)<\/summary>/;
/** Where the CLI writes a background task's output. */
const TASK_OUTPUT_RE = /Output is being written to:\s*(\S+)/;
/** The CLI's own last line, written when the task process ends. */
const TASK_EXIT_RE = /\[exited with code (-?\d+)\]|\[killed\]/g;
/** A monitor's result names how long it may run. */
const TASK_TTL_RE = /expires in (\d+)m/;

export interface TaskTailEvidence {
  exited: boolean;
  exitCode?: number;
  killed?: boolean;
}

/**
 * Read-only output tail check for a background task: the CLI's exit marker in
 * the last `maxBytes` proves the task ended. No marker or any read failure
 * returns `exited:false`, leaving the task conservatively alive.
 */
function tailEvidenceFromText(tail: string): TaskTailEvidence {
  let match: RegExpExecArray | null = null;
  for (const candidate of tail.matchAll(TASK_EXIT_RE)) match = candidate;
  if (!match) return { exited: false };
  if (match[1] !== undefined) return { exited: true, exitCode: Number(match[1]) };
  return { exited: true, killed: true };
}

/** Async counterpart used by main-thread occupancy/fork refresh paths. */
export async function readTaskTailEvidenceAsync(file: string, maxBytes = 64 * 1024): Promise<TaskTailEvidence> {
  try {
    const info = await statAsync(file);
    if (!info.isFile()) return { exited: false };
    const length = Math.min(info.size, maxBytes);
    if (length <= 0) return { exited: false };
    const handle = await openAsync(file, 'r');
    let tail = '';
    try {
      const buffer = Buffer.allocUnsafe(length);
      let total = 0;
      while (total < length) {
        const { bytesRead } = await handle.read(buffer, total, length - total, info.size - length + total);
        if (bytesRead <= 0) break;
        total += bytesRead;
      }
      tail = buffer.toString('utf8', 0, total);
    } finally {
      await handle.close();
    }
    return tailEvidenceFromText(tail);
  } catch {
    return { exited: false };
  }
}

/** Description and agent type from the call that started a task. */
const MAX_COMMAND_CHARS = 8 * 1024;

function taskCallInfo(input: unknown): { description: string; command?: string; subagentType?: string } {
  if (!input || typeof input !== 'object') return { description: '' };
  const value = input as Record<string, unknown>;
  const rawCommand = typeof value.command === 'string' && value.command.trim() ? value.command.trim() : '';
  const command = rawCommand.length > MAX_COMMAND_CHARS ? `${rawCommand.slice(0, MAX_COMMAND_CHARS)}…` : rawCommand;
  const description =
    typeof value.description === 'string' && value.description.trim()
      ? value.description.trim()
      : command
        ? command.split('\n')[0]!.slice(0, 120)
        : '';
  return {
    description,
    ...(command ? { command } : {}),
    ...(typeof value.subagent_type === 'string' ? { subagentType: value.subagent_type } : {}),
  };
}

/**
 * The task a successful TaskStop names. The tool call carries `task_id`; the
 * CLI's JSON receipt repeats it and is the fallback for a call whose input was
 * not retained. A failed stop has no `Successfully stopped` message and must
 * not settle anything.
 */
function stoppedTaskId(input: unknown, result: string): string | null {
  if (input && typeof input === 'object') {
    const value = (input as Record<string, unknown>).task_id;
    if (typeof value === 'string' && value) return value;
  }
  const trimmed = result.trimStart();
  if (!trimmed.startsWith('{')) return null;
  try {
    const value = JSON.parse(trimmed) as Record<string, unknown>;
    if (typeof value.message === 'string' && !value.message.startsWith('Successfully stopped')) return null;
    return typeof value.task_id === 'string' && value.task_id ? value.task_id : null;
  } catch {
    return null;
  }
}

/** The task id a tool result launched, or null when it stayed foreground. */
function launchedTask(name: string, result: string): { taskId: string; taskType: string } | null {
  const head = result.trimStart();
  if (name === 'Bash') {
    const taskId = head.match(BASH_BACKGROUND_RE)?.[1];
    return taskId ? { taskId, taskType: 'local_bash' } : null;
  }
  if (name === 'Monitor') {
    const taskId = head.match(MONITOR_START_RE)?.[1];
    return taskId ? { taskId, taskType: 'monitor' } : null;
  }
  if (name === 'Task' || name === 'Agent') {
    const taskId =
      head.match(AGENT_LAUNCH_RE)?.[1] ?? (AGENT_JSON_HEAD_RE.test(head) ? head.match(AGENT_JSON_RE)?.[1] : undefined);
    return taskId ? { taskId, taskType: 'local_agent' } : null;
  }
  return null;
}

function taskStatusFrom(value: string): BackgroundTaskInfo['status'] | null {
  if (value === 'completed') return 'completed';
  if (value === 'failed' || value === 'error') return 'failed';
  if (value === 'stopped' || value === 'killed') return 'stopped';
  return null;
}

/** A successful SendMessage receipt says the agent got new work. */
function isResumeAckText(text: string): boolean {
  const head = text.trimStart();
  if (head.startsWith('{')) {
    try {
      const value = JSON.parse(head) as Record<string, unknown>;
      if (value.success === false) return false;
      if (typeof value.resumedAgentId === 'string') return true;
      return typeof value.message === 'string' && /Resuming agent|Message queued/.test(value.message);
    } catch {
      return false;
    }
  }
  return head.startsWith('Resuming agent') || head.startsWith('Message queued for delivery');
}

/** A terminal task drops the output-file bookkeeping that only live tasks need. */
function settleTaskRecord(
  state: ParseState,
  task: BackgroundTaskInfo,
  status: BackgroundTaskInfo['status'],
  endedAt: string | null,
): void {
  // The CLI can deliver one notification twice: absorbed mid-turn as a queued
  // command, then written again as the standalone wake-up row. The first copy
  // carries the real end; a repeat must not push it forward and stretch the
  // duration, so only the first settlement of a terminal status sets the time.
  //
  // A resume breaks that rule: the agent ran again and its new completion is a
  // real end, even though the task already has one from the previous run.
  const resumedAt = state.taskResumedAt.get(task.taskId) ?? null;
  const resumedAfter = Boolean(resumedAt && task.endedAt && Date.parse(resumedAt) > Date.parse(task.endedAt));
  const duplicate = task.status === status && Boolean(task.endedAt) && !resumedAfter;
  task.status = status;
  if (!duplicate) {
    task.endedAt = endedAt;
    if (task.startedAt && endedAt) {
      const span = Date.parse(endedAt) - Date.parse(task.startedAt);
      if (Number.isFinite(span) && span >= 0) task.durationMs = span;
    }
  }
  state.taskOutputs.delete(task.taskId);
  state.taskExpiry.delete(task.taskId);
}

/**
 * One wake-up row can settle several tasks; the CLI writes a block per task.
 * A task's `<result>` may quote another notification verbatim (an agent that
 * cat'ed a transcript), so the scan stops at the first result: only the fields
 * before it belong to this row, and text inside a result is never parsed.
 */
interface TaskNotificationBlock {
  /** One block may settle several tasks with the same status. */
  taskIds: string[];
  toolUseId: string | null;
  status: BackgroundTaskInfo['status'] | null;
  summary: string | null;
}

/**
 * Read the notification blocks in one row. The CLI writes one block per wake-up
 * but can name several task ids in it — "these agents did not finish before the
 * previous session ended" — with a single status for all of them. `<result>`
 * ends the block: it may quote another notification verbatim, whose ids and
 * statuses are not this row's.
 */
export function parseTaskNotifications(content: string): TaskNotificationBlock[] {
  const OPEN = '<task-notification>';
  const CLOSE = '</task-notification>';
  const blocks: TaskNotificationBlock[] = [];
  let cursor = content;
  for (;;) {
    const start = cursor.indexOf(OPEN);
    if (start < 0) break;
    const rest = cursor.slice(start + OPEN.length);
    const resultAt = rest.indexOf('<result>');
    const closeAt = rest.indexOf(CLOSE);
    const stop = resultAt >= 0 && (closeAt < 0 || resultAt < closeAt) ? resultAt : closeAt;
    const body = stop >= 0 ? rest.slice(0, stop) : rest;
    const taskIds = [...body.matchAll(TASK_ID_RE)].map((match) => match[1]!);
    if (taskIds.length > 0) {
      const rawStatus = body.match(TASK_STATUS_RE)?.[1];
      blocks.push({
        taskIds,
        toolUseId: body.match(TASK_TOOL_USE_RE)?.[1] ?? null,
        status: rawStatus ? taskStatusFrom(rawStatus) : null,
        summary: body.match(TASK_SUMMARY_RE)?.[1]?.trim() || null,
      });
    }
    // Nothing after a result can be trusted as a task block.
    if (stop === resultAt) break;
    if (closeAt < 0) break;
    cursor = rest.slice(closeAt + CLOSE.length);
  }
  return blocks;
}

function applyTaskNotification(state: ParseState, content: string, timestamp: string | null): void {
  for (const block of parseTaskNotifications(content)) {
    if (!block.status) continue;
    const endedAt = timestamp ?? new Date().toISOString();
    for (const taskId of block.taskIds) {
      const task =
        state.tasks.get(taskId) ??
        (block.toolUseId ? [...state.tasks.values()].find((entry) => entry.toolUseId === block.toolUseId) : undefined);
      if (!task) continue;
      if (block.summary) task.summary = block.summary;
      const exit = block.summary?.match(/exit code (-?\d+)/)?.[1];
      if (exit !== undefined) task.exitCode = Number(exit);
      settleTaskRecord(state, task, block.status, endedAt);
    }
  }
}

/** The CLI's marker for a turn the user stopped from the UI or terminal. */
const INTERRUPT_MARKER_RE = /^\[Request interrupted by user(?: for tool use)?\]$/;

function isInterruptMarker(text: string): boolean {
  return INTERRUPT_MARKER_RE.test(text.trim());
}

/**
 * A row the CLI injects to wake the model for background work. It opens no
 * turn the reader can see, but it does start a fresh turn for the tracker:
 * a previous abort must not leak into this one.
 */
function isWakeUpNotice(text: string): boolean {
  const trimmed = text.trimStart();
  return trimmed.startsWith('<task-notification>') || text.includes('[SYSTEM NOTIFICATION - NOT USER INPUT]');
}

/** A fresh turn starts: neither a previous abort nor previous output carries over. */
function resetTurnPulse(state: ParseState, at: string | null = null): void {
  state.pulse.interrupted = false;
  state.pulse.turnHadContent = false;
  state.pulse.turnEnded = false;
  state.lastActivity = null;
  if (at) state.pulse.lastActivityAt = at;
}

/** Background work the transcript has not seen settle yet. */
function hasLiveTasks(state: ParseState): boolean {
  for (const task of state.tasks.values()) {
    if (task.status === 'running') return true;
  }
  return false;
}

/**
 * A terminal marker only closes the turn when no background work is still
 * owed. The CLI writes `turn_duration` for the foreground turn even while a
 * background shell keeps running; that is not an idle session.
 */
function settleTurnEnded(state: ParseState, ended: boolean): void {
  state.pulse.turnEnded = ended && !hasLiveTasks(state);
}

/**
 * A stop marker closes the turn without rendering a user bubble. A shutdown
 * writes the same marker flagged `interruptedByShutdown`: the turn still did
 * not finish, but the reader did not cancel it, so it reads as interrupted
 * while the session's restart banner explains why.
 */
function markInterruptedTurn(state: ParseState, byShutdown: boolean): void {
  const turn = state.turnState.current;
  if (byShutdown) {
    if (turn) {
      touchWeight(state, turn);
      turn.shutdown = true;
    }
    return;
  }
  // The pulse keeps only a reader's own interrupt: it can be the reason a
  // later idle must not be reported as complete.
  state.pulse.interrupted = true;
  if (turn) {
    touchWeight(state, turn);
    turn.aborted = true;
  }
  // The cut itself closes the turn: no stop marker follows an interrupt.
  settleTurnEnded(state, true);
}

function setGoalState(
  state: { goal: GoalState | null; goalRevision: number },
  goal: GoalState | null,
  line: number,
): void {
  state.goal = goal;
  state.goalRevision = line + 1;
}

/** `<command-name>/goal</command-name> ... <command-args>x</command-args>` */
function parseSlashCommand(text: string): string | null {
  // The CLI writes the same row in two orders: `<command-name>` first for a
  // command the terminal handled, `<command-message>` first for a prompt the
  // model received from a skill. Both are the reader's own message; the old
  // prefix check dropped the second and left the session untitled.
  const trimmed = text.trimStart();
  if (!trimmed.startsWith('<command-name>') && !trimmed.startsWith('<command-message>')) {
    return null;
  }
  const name = /<command-name>([\s\S]*?)<\/command-name>/.exec(trimmed)?.[1]?.trim();
  if (!name) return null;
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(trimmed)?.[1]?.trim();
  return args ? `${name} ${args}` : name;
}

function fallbackProjectPath(dirName: string): string {
  // ~/.claude/projects/-home-me-projects-demo -> /home/me/projects/demo
  if (dirName.startsWith('-')) {
    return '/' + dirName.slice(1).replace(/-/g, '/');
  }
  return dirName;
}

function summarizeTitle(text: string): string {
  // No text means no title; the interface supplies its own localized
  // placeholder instead of the server baking in a Chinese one.
  return summarizeSessionTitle(text);
}

function materializeImage(block: Record<string, unknown>): ImageRef | null {
  const source = block.source as Record<string, unknown> | undefined;
  if (!source || source.type !== 'base64') return null;
  if (typeof source.data !== 'string' || !source.data) return null;
  const mediaType = typeof source.media_type === 'string' ? source.media_type : undefined;
  return saveAttachmentBase64(source.data, mediaType);
}

type GoalStatusRow = { cleared: true } | { cleared: false; goal: GoalState };

/**
 * A hook's `systemMessage`, as the CLI persisted it. The CLI also streams the
 * same event as `system/informational` with this row's uuid, so building the
 * notice here makes the live and transcript copies one item instead of leaving
 * it to the run snapshot, which is discarded.
 */
function hookSystemMessageText(attachment: Record<string, unknown>): string | null {
  if (attachment.type !== 'hook_system_message') return null;
  const content = typeof attachment.content === 'string' ? attachment.content : '';
  if (!content.trim()) return null;
  const name = typeof attachment.hookName === 'string' ? attachment.hookName.trim() : '';
  const prefix = `${name || 'Hook'} says: `;
  // The CLI prefixes every line, so a multi-line message reads as one block.
  return content
    .replace(/\r\n?|[\v\f\u0085\u2028\u2029]/g, '\n')
    .split('\n')
    .map((line) => prefix + line)
    .join('\n')
    .trim();
}

/**
 * The CLI records goal state as `goal_status` attachments. A `sentinel` row is
 * written when /goal sets or clears the goal: `{met:false}` marks a set goal,
 * `{met:true}` means the user cleared it — it must not read as "achieved".
 * A non-sentinel `failed` row is a goal the checker judged impossible; it is
 * no longer active either.
 */
function readGoalStatus(attachment: Record<string, unknown>): GoalStatusRow | null {
  if (attachment.type !== 'goal_status') return null;
  const condition = typeof attachment.condition === 'string' ? attachment.condition : '';
  if (!condition) return null;
  if (attachment.sentinel === true && attachment.met === true) return { cleared: true };
  const met = attachment.met === true;
  const failed = attachment.failed === true;
  return {
    cleared: false,
    goal: {
      condition,
      active: !met && !failed,
      met,
      ...(failed ? { failed: true } : {}),
      ...(typeof attachment.reason === 'string' && attachment.reason ? { reason: attachment.reason } : {}),
      ...(typeof attachment.iterations === 'number' ? { iterations: attachment.iterations } : {}),
      ...(typeof attachment.tokens === 'number' ? { tokens: attachment.tokens } : {}),
      ...(typeof attachment.durationMs === 'number' ? { durationMs: attachment.durationMs } : {}),
    },
  };
}

/**
 * Rows Claude Code writes for its own bookkeeping: queue operations, mode
 * switches, file-history snapshots, worktree state, unhandled system subtypes,
 * attachments Hermit has no surface for. They are kept as `internal` items so
 * the transcript can be audited, and the client renders them only when the
 * internal-events switch is on.
 *
 * Types already consumed into the summary, and transport telemetry, are not
 * internal events: `api-request*` carries whole request bodies, so keeping
 * them would multiply the payload for no insight.
 */
/**
 * Rows that only restate a fact Hermit already shows: the user's own prompt
 * (last-prompt is the DAG checkpoint the CLI rewrites after every request),
 * the tool list the assistant rows already carry, and the subagent name on its
 * own status row. Keeping them would put a second copy of the conversation in
 * the bookkeeping log.
 */
const INTERNAL_SKIP_TYPES = new Set([
  'custom-title',
  'ai-title',
  'permission-mode',
  'cost-state',
  'last-prompt',
  'tools-used',
  'agent-name',
]);

/**
 * State rows: the CLI writes the same value again on later turns (the model,
 * the environment, the working directory). Only a change adds information, so
 * the parser emits the first value and every change, not every turn.
 */
const INTERNAL_STATE_TYPES = new Set([
  'mode',
  'relocated',
  'worktree-state',
  'attachment:model',
  'attachment:environment',
  'attachment:language',
  'attachment:date',
  'attachment:instructions',
  'attachment:nested_memory',
]);

/**
 * Context-injection attachments. The CLI rewrites the tool/agent/skill lists
 * into the transcript over and over (one session sampled ~95
 * `deferred_tools_record` rows); they say nothing about what happened and
 * would dominate the internal-events view.
 */
const INTERNAL_SKIP_ATTACHMENTS = new Set([
  'deferred_tools_record',
  'deferred_tools_delta',
  'agent_listing_delta',
  'skill_listing',
  'hook_additional_context',
]);

/** Hook plumbing: raw pass/fail rows, not a step the reader can act on. */
const INTERNAL_SKIP_SUBTYPES = new Set(['hook_success', 'hook_response']);

/** Enough of the row to read its shape; a transcript holds hundreds of them. */
const INTERNAL_RAW_LIMIT = 800;

function oneLine(value: string, max: number): string {
  return truncate(value.replace(/\s+/g, ' ').trim(), max);
}

function internalEventType(row: Record<string, unknown>): string {
  const type = typeof row.type === 'string' ? row.type : 'row';
  if (type === 'system') {
    const subtype = typeof row.subtype === 'string' ? row.subtype : '';
    return subtype ? `system:${subtype}` : 'system';
  }
  if (type === 'attachment') {
    const attachment = row.attachment as Record<string, unknown> | undefined;
    const kind = typeof attachment?.type === 'string' ? attachment.type : '';
    return kind ? `attachment:${kind}` : 'attachment';
  }
  return type;
}

/**
 * The row's own value, with no translated label. The type chip already names
 * the event (`mode`, `attachment:model`), so repeating that name in Chinese
 * would only add a second name for the same thing. A row with no value left
 * after that is bookkeeping without content and is dropped by the caller.
 */
function internalEventText(row: Record<string, unknown>): string {
  const type = typeof row.type === 'string' ? row.type : '';
  switch (type) {
    case 'queue-operation':
      return typeof row.operation === 'string' ? row.operation : '';
    case 'mode':
      return typeof row.mode === 'string' ? row.mode : '';
    case 'atis-latch':
      return typeof row.atis === 'string' ? oneLine(row.atis, 80) : '';
    case 'file-history-snapshot': {
      const snapshot = row.snapshot as Record<string, unknown> | undefined;
      const tracked = snapshot?.trackedFileBackups;
      const files = tracked && typeof tracked === 'object' ? Object.keys(tracked) : [];
      return files.length > 0 ? oneLine(files.join(', '), 120) : '';
    }
    case 'file-history-delta':
      return typeof row.trackingPath === 'string' ? oneLine(row.trackingPath, 120) : '';
    case 'relocated':
      return typeof row.relocatedCwd === 'string' ? oneLine(row.relocatedCwd, 120) : '';
    case 'worktree-state': {
      const state = row.worktreeSession as Record<string, unknown> | undefined;
      const name = typeof state?.worktreeName === 'string' ? state.worktreeName : '';
      const branch = typeof state?.worktreeBranch === 'string' ? state.worktreeBranch : '';
      return [name, branch].filter(Boolean).join(' · ');
    }
    case 'attachment':
      return attachmentValue(row.attachment);
    case 'system':
      return typeof row.content === 'string' ? oneLine(row.content, 120) : '';
    default:
      return oneLine(JSON.stringify(row), 160);
  }
}

/** The payload a reader can use, per attachment kind; empty when it is only
 *  context the CLI re-injects (a session snapshot, an empty prompt skeleton). */
function attachmentValue(attachment: unknown): string {
  if (!attachment || typeof attachment !== 'object') return '';
  const value = attachment as Record<string, unknown>;
  const text = (key: string) => (typeof value[key] === 'string' ? oneLine(value[key] as string, 120) : '');
  switch (value.type) {
    case 'environment': {
      const snapshot = value.snapshot as Record<string, unknown> | undefined;
      return typeof snapshot?.workingDirectory === 'string' ? oneLine(snapshot.workingDirectory, 120) : '';
    }
    case 'model': {
      const identity = value.identity as Record<string, unknown> | undefined;
      return typeof identity?.modelId === 'string' ? identity.modelId : '';
    }
    case 'language':
      return text('language');
    case 'date':
      return text('date');
    case 'instructions': {
      const files = Array.isArray(value.files) ? value.files : [];
      const paths = files
        .map((file) => (file && typeof file === 'object' ? (file as Record<string, unknown>).path : ''))
        .filter((path): path is string => typeof path === 'string');
      return oneLine(paths.join(', '), 120);
    }
    case 'nested_memory':
      return text('displayPath') || text('path');
    case 'file':
      return text('filename');
    case 'compact_file_reference':
      return text('displayPath') || text('filename');
    case 'edited_text_file':
      return text('filename');
    case 'command_permissions': {
      const tools = Array.isArray(value.allowedTools)
        ? value.allowedTools.filter((tool): tool is string => typeof tool === 'string')
        : [];
      return tools.join('、');
    }
    case 'invoked_skills': {
      const skills = Array.isArray(value.skills) ? value.skills : [];
      return skills
        .map((skill) => (skill && typeof skill === 'object' ? (skill as Record<string, unknown>).name : ''))
        .filter((name): name is string => typeof name === 'string')
        .join('、');
    }
    case 'queued_command':
      return text('prompt') || text('commandMode');
    case 'task_status':
      return [text('description'), text('status')].filter(Boolean).join(' · ');
    default:
      return '';
  }
}

/**
 * Build the internal item for one transcript row, or null when the row is
 * already represented elsewhere or carries no signal (an empty `atis-latch`
 * is written after every tool result).
 */
function internalEvent(
  row: Record<string, unknown>,
  seed: string,
  line: number,
  includeRaw = true,
): Extract<Item, { kind: 'internal' }> | null {
  const type = row.type;
  if (typeof type !== 'string' || INTERNAL_SKIP_TYPES.has(type)) return null;
  // The CLI adds transport variants (`api-request-shape`, …) over time; none
  // of them belong in a transcript.
  if (type.startsWith('api-request')) return null;
  if (type === 'atis-latch' && !row.atis) return null;
  if (type === 'attachment') {
    const attachment = row.attachment as Record<string, unknown> | undefined;
    const kind = typeof attachment?.type === 'string' ? attachment.type : '';
    if (INTERNAL_SKIP_ATTACHMENTS.has(kind)) return null;
  }
  if (type === 'system' && typeof row.subtype === 'string') {
    if (INTERNAL_SKIP_SUBTYPES.has(row.subtype)) return null;
  }
  const text = internalEventText(row);
  if (!text) return null;
  let raw = '';
  if (includeRaw) {
    try {
      raw = JSON.stringify(row, null, 2);
    } catch {
      raw = '';
    }
  }
  return {
    kind: 'internal',
    id: `internal-${seed}`,
    timestamp: typeof row.timestamp === 'string' ? row.timestamp : null,
    type: internalEventType(row),
    text,
    /** Physical position in the transcript; the raw row is read from here. */
    line,
    ...(raw ? { raw: truncate(raw, INTERNAL_RAW_LIMIT) } : {}),
  };
}

interface ParseResult extends ParsedSession {
  goal: GoalState | null;
}

export type RowEntry = { row: Record<string, unknown>; line: number; endOffset?: number };

function isCompactBoundary(row: Record<string, unknown>): boolean {
  return row.type === 'system' && row.subtype === 'compact_boundary';
}

/**
 * Build the lightweight graph the view resolver needs. Keeping this separate
 * from the parsed items is what lets an appended transcript be re-resolved
 * without re-reading the rows before it.
 */
export function buildViewGraph(rows: RowEntry[]): ViewGraph {
  const graph: ViewGraph = { rows: new CompactViewRows(), checkpoints: [], boundaries: [] };
  for (const entry of rows) appendViewRow(graph, entry);
  return graph;
}

function stripPromptContent(content: unknown): unknown {
  if (typeof content === 'string') return stripSessionReferenceContent(content);
  if (Array.isArray(content)) return stripSessionReferenceContent(content);
  return content;
}

/**
 * Top-level user text for a graph preview: top-level text blocks are filtered
 * for reference envelopes, while tool_result content keeps its visible text
 * untouched so an envelope quoted inside a tool result is never scanned.
 */
function previewSourceText(content: unknown): string {
  if (typeof content === 'string') return stripSessionReferenceContext(content).trim();
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const raw of content) {
    if (!raw || typeof raw !== 'object') continue;
    const block = raw as Record<string, unknown>;
    if (block.type === 'text' && typeof block.text === 'string') {
      const text = stripSessionReferenceContext(block.text);
      if (text.trim()) parts.push(text);
    } else if (block.type === 'image') {
      parts.push('[image]');
    } else if (block.type === 'tool_result') {
      parts.push(contentToText(block.content));
    }
  }
  return parts.join('\n').trim();
}

export function appendViewRow(graph: ViewGraph, entry: RowEntry): void {
  const row = entry.row;
  const type = String(row.type ?? '');

  if (type === 'last-prompt') {
    const leafUuid = row.leafUuid === null ? null : typeof row.leafUuid === 'string' ? row.leafUuid : undefined;
    if (leafUuid !== undefined) {
      graph.checkpoints.push({
        leafUuid,
        explicit: row.explicit === true,
        line: entry.line,
      });
    }
    return;
  }

  const uuid = typeof row.uuid === 'string' ? row.uuid : null;
  if (!uuid) return;
  // A transcript can contain a replayed block: the same row written twice,
  // sometimes with a rewritten parent. The uuid is the identity, and the first
  // occurrence is the one in the original timeline, so later copies are
  // dropped. This is also what keeps the history walk from following a
  // replayed `parentUuid` back into a boundary it is expanding.
  if (graph.rows.has(uuid)) return;

  if (isCompactBoundary(row)) {
    const metadata = (row.compactMetadata ?? {}) as Record<string, unknown>;
    graph.boundaries.push({
      line: entry.line,
      uuid,
      preserved: readPreserved(row),
      ...(typeof metadata.cumulativeDroppedTokens === 'number'
        ? { droppedTokens: metadata.cumulativeDroppedTokens }
        : {}),
      ...(typeof metadata.messagesSummarized === 'number' ? { messagesSummarized: metadata.messagesSummarized } : {}),
    });
  }

  const attachment = row.attachment as Record<string, unknown> | undefined;
  const attachmentType = typeof attachment?.type === 'string' ? attachment.type : undefined;
  const message = row.message as Record<string, unknown> | undefined;
  const isQueued = attachmentType === 'queued_command';
  const queuedText = isQueued ? previewSourceText(attachment?.prompt) : '';
  const peer = isQueued ? readQueuedPeerMessage(attachment!) : type === 'user' ? readPeerUserRow(row) : null;
  const previewText = peer
    ? peer.text
    : isQueued
      ? queuedText
      : type === 'user'
        ? previewSourceText(message?.content)
        : contentToText(message?.content).trim();
  const preview = truncate(sessionReferencePlainText(previewText), 200);

  graph.rows.set(uuid, {
    uuid,
    parent: typeof row.parentUuid === 'string' ? row.parentUuid : null,
    type,
    ...(typeof row.subtype === 'string' ? { subtype: row.subtype } : {}),
    timestamp: typeof row.timestamp === 'string' ? row.timestamp : null,
    entrypoint: typeof row.entrypoint === 'string' ? row.entrypoint : null,
    isSidechain: row.isSidechain === true,
    line: entry.line,
    isPrompt: peer
      ? false
      : isQueued
        ? Boolean(queuedText) && !looksLikeInjectedContext(queuedText)
        : type === 'user' && isPromptRow(row),
    isAssistant: type === 'assistant',
    ...(type === 'assistant' && typeof message?.id === 'string' && message.id ? { messageId: message.id } : {}),
    preview,
    excludeFromLastRow:
      (type === 'system' && row.subtype === 'file_snapshot') ||
      (type === 'attachment' && attachmentType === 'fork_briefing'),
  });
}

/**
 * Everything a parse accumulates. It stays alive between requests so an
 * appended transcript can be consumed row by row: a large conversation costs
 * one full parse, then only the rows written after it.
 */
/**
 * The minimal fields the parser's tail checks read from the last stored item.
 * Index parses keep this instead of an items array so search text is emitted
 * straight into the bounded collector.
 */
interface UnitTail {
  kind: Item['kind'];
  messageId?: string;
  assistantItemId?: string;
  assistantTextBlocks?: number;
  timestamp?: string | null;
  turnId?: string;
  type?: string;
  text?: string;
}

interface ParseState {
  collectItems: boolean;
  includeSidechain: boolean;
  /**
   * Index parses of a visible project need search units, not the full items
   * array retained for detail rendering: user/assistant/recap units go
   * straight to the bounded collector, while other kinds update only the
   * minimal tail state the parser checks.
   */
  unitsOnly: boolean;
  /** Present when unitsOnly is true; accumulates search units in stream order. */
  unitCollector: UnitCollector | null;
  /**
   * Equivalent of `state.items[state.items.length - 1]` for unitsOnly. Every
   * store path (including placeholder items and pending compaction flushes)
   * must update it: assistant same-message merging and internal de-duplication
   * depend on exactly which kind was stored last.
   */
  unitTail: UnitTail | null;
  /**
   * Index parses never render full items or write attachments: tool results
   * and images are processed for turns and tasks, not retained.
   */
  indexOnly: boolean;
  items: Item[];
  /** Bounded item ring kept when wantTail is set; items is then the ring array. */
  tailRing: TailRingState | null;
  tailItems: Set<Item>;
  tailMutated: Map<object, number> | null;
  toolBlocks: Map<string, Extract<Block, { kind: 'tool' }>>;
  questionItems: Map<string, Extract<Item, { kind: 'question' }>>;
  assistantMessageIds: Set<string>;
  /** User-chosen title; always outranks the runtime-generated one. */
  customTitle: string;
  /** First runtime `ai-title` accepted for the title. */
  generatedTitle: string;
  firstUserText: string;
  cwd: string | null;
  /** Latest explicit runtime relocation target; outranks the starting cwd. */
  relocatedCwd: string | null;
  model: string | null;
  permissionMode: string | null;
  /**
   * The last non-plan mode seen before the active plan. It is the transcript's
   * answer to "what should plan resume to" when Hermit has no stored base.
   */
  planBaseMode: PermissionMode | null;
  /** This session ever ran with bypass (launch fact or a switch row). */
  bypassAvailable: boolean;
  costUsd: number | null;
  createdAt: string | null;
  /**
   * Latest human-authored prompt time, the value the sidebar sorts and groups
   * by. CLI bookkeeping rows (`cost-state`, `mode`, `last-prompt`) and resume
   * writes carry no prompt and must not move a session to the top.
   */
  lastPromptAt: string | null;
  messageCount: number;
  hasRealUserContent: boolean;
  hasAssistantContent: boolean;
  index: number;
  goal: GoalState | null;
  /** Valid row number (1-based) of the last executed goal assignment; 0 if none. */
  goalRevision: number;
  contextSnapshot: ContextUsage | null;
  lastUsage: { usage: UsageLike; timestamp: string | null; model: string | null } | null;
  lastCompact: Extract<Item, { kind: 'compact' }> | null;
  /**
   * A manual compaction marker whose place is not decided yet: the boundary row
   * comes before the `/compact` row it belongs to. `flushPendingCompact` files
   * it against the next visible item.
   */
  pendingCompact: Extract<Item, { kind: 'compact' }> | null;
  pendingCompactSummary: string | null;
  recaps: Extract<Item, { kind: 'recap' }>[];
  turns: TurnInfo[];
  turnState: { current: TurnInfo | null };
  promptTurns: Map<string, TurnInfo>;
  /**
   * Terminal delivery outcomes already turned into a notice. The CLI emits a
   * warning row and a model-facing notice for the same outcome, without a
   * shared recipient or id, so the two channels pair one-to-one per outcome
   * group in arrival order; `missing` names the counterpart that can still pair.
   */
  peerDeliveryEvents: {
    group: string;
    missing: 'model' | 'informational' | null;
    item: Extract<Item, { kind: 'notice' }> | null;
  }[];
  /** Model notice ids already handled, so a replayed row cannot emit twice. */
  peerDeliveryModelKeys: Set<string>;
  /**
   * File edits per turn, folded as tool results arrive. Kept separate from
   * `TurnInfo.changes` (the wire shape) because it carries the absolute path
   * and edit count the parser needs to merge repeated edits to one file.
   */
  turnChanges: Map<string, Map<string, FileChange>>;
  /** Turns that ran a tool whose writes cannot be seen (Bash, MCP). */
  turnOpaque: Set<string>;
  /** Uuids already turned into an item, so a replayed row is not emitted twice. */
  seenUuids: Set<string>;
  /** Last emitted value per state row type; repeats are not events. */
  internalValues: Map<string, string>;
  /**
   * Background tasks the transcript records, settled ones included. A session
   * driven by another client has no live event stream here, so the tool result
   * that starts a task and the `<task-notification>` that settles it are the
   * only record — the same two rows the CLI writes for any host.
   */
  tasks: Map<string, BackgroundTaskInfo>;
  /** Output file of each live task, for the CLI's exit marker. */
  taskOutputs: Map<string, string>;
  /**
   * When a SendMessage resumed each agent. A second completion after a resume
   * is a real new end, not the CLI delivering one notification twice.
   */
  taskResumedAt: Map<string, string>;
  /** Wall-clock end a monitor announced for itself, when it named one. */
  taskExpiry: Map<string, number>;
  /** Session-level plan; desktop keeps it across turns, not per turn. */
  plan: Plan | null;
  /** The card for the current turn, updated until the turn ends. */
  planItem: Extract<Item, { kind: 'plan' }> | null;
  planItemTurnId: string | null;
  /**
   * Turn-boundary state for the external-tracker. It lives in the same parse
   * state so an incremental read keeps it current without a second reader, and
   * it is updated even when `collectItems` is false.
   */
  pulse: TurnPulse;
  /**
   * The newest visible step of the open turn (last assistant block). Sent to
   * lists of sessions Hermit does not run, whose clients only see the
   * transcript, so their second line can name the step instead of repeating
   * a generic "正在思考".
   */
  lastActivity: SessionActivity | null;
  /**
   * Weight of each object that already existed when the current append
   * started, recorded the first time a row mutates it. Appending does not only
   * create items: it pushes blocks onto the open assistant row, fills in tool
   * results and question answers, and closes the open turn. Those bytes belong
   * to objects the incremental path never weighs again, so they are weighed
   * once before the first mutation and once after. Null outside an append.
   */
  pendingWeights: Map<object, number> | null;
  /** Worker-only fork analysis built from raw rows, including hidden branches. */
  fork: ForkAnalysisState;
  /** Turn/segment that launched each background task, for liveTasks pulses. */
  taskMeta: Map<string, { turnId?: string; segmentId?: string }>;
}

interface MutableForkSegment {
  segmentId: string;
  turnId: string;
  startedAt: string | null;
  lastRow: (ForkRowRef & { kind: 'user' | 'assistant' | 'tool_result' }) | null;
  terminal: boolean;
  aborted: boolean;
  shutdown: boolean;
  contentAfterTerminal: boolean;
  visible: boolean;
  runningTaskIds: Set<string>;
  startsAfterWake: boolean;
  promptId: string | null;
}

interface ForkTaskRuntime {
  segmentId: string;
  turnId: string;
  running: boolean;
}

interface ForkAnalysisState {
  segments: MutableForkSegment[];
  taskLaunches: ForkTaskLaunchInfo[];
  current: MutableForkSegment | null;
  turnCounter: number;
  segmentsByTurn: Map<string, number>;
  taskRuntime: Map<string, ForkTaskRuntime>;
  toolUseToTask: Map<string, string>;
  rawToolUses: Map<string, { name: string; input: unknown }>;
  historyTruncated: boolean;
}

function createForkState(): ForkAnalysisState {
  return {
    segments: [],
    taskLaunches: [],
    current: null,
    turnCounter: 0,
    segmentsByTurn: new Map(),
    taskRuntime: new Map(),
    toolUseToTask: new Map(),
    rawToolUses: new Map(),
    historyTruncated: false,
  };
}

function createParseState(
  collectItems: boolean,
  includeSidechain: boolean,
  unitsOnly = false,
  indexOnly = false,
  wantTail = false,
): ParseState {
  return {
    collectItems,
    includeSidechain,
    unitsOnly,
    unitCollector: unitsOnly && collectItems ? new UnitCollector() : null,
    unitTail: null,
    indexOnly,
    items: [],
    tailRing: wantTail && collectItems ? createRingState() : null,
    tailItems: new Set(),
    tailMutated: wantTail && collectItems ? new Map() : null,
    toolBlocks: new Map(),
    questionItems: new Map(),
    assistantMessageIds: new Set(),
    customTitle: '',
    generatedTitle: '',
    firstUserText: '',
    cwd: null,
    relocatedCwd: null,
    model: null,
    permissionMode: null,
    planBaseMode: null,
    bypassAvailable: false,
    costUsd: null,
    createdAt: null,
    lastPromptAt: null,
    messageCount: 0,
    hasRealUserContent: false,
    hasAssistantContent: false,
    index: 0,
    goal: null,
    goalRevision: 0,
    contextSnapshot: null,
    lastUsage: null,
    lastCompact: null,
    pendingCompact: null,
    pendingCompactSummary: null,
    recaps: [],
    turns: [],
    turnState: { current: null },
    promptTurns: new Map(),
    peerDeliveryEvents: [],
    peerDeliveryModelKeys: new Set(),
    turnChanges: new Map(),
    turnOpaque: new Set(),
    seenUuids: new Set(),
    internalValues: new Map(),
    tasks: new Map(),
    taskOutputs: new Map(),
    taskResumedAt: new Map(),
    taskExpiry: new Map(),
    plan: null,
    planItem: null,
    planItemTurnId: null,
    pulse: {
      interrupted: false,
      turnHadContent: false,
      lastActivityAt: null,
      lastTurnEnd: null,
      turnEnded: false,
    },
    lastActivity: null,
    pendingWeights: null,
    fork: createForkState(),
    taskMeta: new Map(),
  };
}

/**
 * A row that only carries tool results. Parallel calls write one result row
 * each, and the CLI chains only the last of them: the others hang off their
 * own tool_use row as siblings. They are still answers to a call the reader
 * can see, so they belong to the branch — see `isActiveRow`.
 */
function isToolResultOnlyRow(row: Record<string, unknown>): boolean {
  const message = row.message as Record<string, unknown> | undefined;
  const content = message?.content;
  if (!Array.isArray(content) || content.length === 0) return false;
  return content.every(
    (block) => Boolean(block) && typeof block === 'object' && (block as Record<string, unknown>).type === 'tool_result',
  );
}

function isActiveRow(entry: RowEntry, view: ResolvedView): boolean {
  const uuid = entry.row.uuid;
  const inHistory = typeof uuid === 'string' && view.history.has(uuid);
  // A parallel call's result row is a sibling of the branch, not an ancestor
  // of the leaf: the chain follows only the last result of the group. Keep it
  // when the call it answers is itself on the branch — without this the tool
  // row stays unresolved, and a reader looking at a live session sees that
  // call as still running long after it returned. This runs before the era
  // check below: the same sibling shape appears inside a stitched era, and
  // the answer to a visible call belongs to it wherever the row sits.
  if (entry.row.type === 'user' && !inHistory && !view.cleared && isToolResultOnlyRow(entry.row)) {
    const parent = entry.row.parentUuid;
    if (typeof parent === 'string' && view.history.has(parent)) return true;
  }
  // Rows cropped by a compaction stay out — unless the history is stitched
  // through them, in which case they are exactly the rows to keep. Only rows
  // with a uuid can be named by `n_o`: the bookkeeping rows (`last-prompt`,
  // `mode`, file snapshots) have none, are never deleted, and are emitted in
  // file order as before.
  if (
    typeof uuid === 'string' &&
    !inHistory &&
    view.deletedBefore !== null &&
    entry.line < view.deletedBefore &&
    !view.preserved.has(uuid)
  ) {
    return false;
  }
  // A rewind to empty hides every conversation row. A transcript that simply
  // has no resolvable leaf yet (metadata only, a fresh session) keeps its
  // bookkeeping rows visible, as before.
  if (!view.leaf) return !view.cleared;
  if (view.cleared) return false;
  if (typeof uuid !== 'string') return true;
  if (inHistory) return true;
  const type = entry.row.type;
  if (type !== 'system' && type !== 'attachment') return false;
  // A compaction boundary is an era marker, not a conversation row: the new
  // era may parent its first rows to the boundary (then it is in the history),
  // or the CLI may record the seam in `logicalParentUuid` instead.
  if (type === 'system' && entry.row.subtype === 'compact_boundary') {
    const logical = entry.row.logicalParentUuid;
    return typeof logical === 'string' && view.history.has(logical);
  }
  return reachesSelectedChain(uuid, view);
}

/**
 * A metadata row belongs to the selected branch when its ancestors reach the
 * chain without passing through an abandoned user/assistant row. Stopping at
 * that row is what keeps a discarded branch's turn_duration / attachments out
 * (an ancestor-chain check alone would accept them at the divergence point).
 */
function reachesSelectedChain(uuid: string, view: ResolvedView): boolean {
  // The history spans every era, so this walks the unpruned parent map: a
  // metadata row from an earlier era must still be able to reach it.
  let cursor = view.allParents.get(uuid) ?? null;
  const seen = new Set<string>();
  for (let hops = 0; cursor && hops < 200_000; hops += 1) {
    if (view.history.has(cursor)) return true;
    if (seen.has(cursor)) return false;
    seen.add(cursor);
    const row = view.rows.get(cursor);
    if (!row) return false;
    if ((row.type === 'user' || row.type === 'assistant') && !view.history.has(cursor)) {
      return false;
    }
    cursor = view.allParents.get(cursor) ?? null;
  }
  return false;
}

function openTurn(state: ParseState, id: string, timestamp: string | null): TurnInfo {
  const turn: TurnInfo = { id, startedAt: timestamp, endedAt: null, source: 'span' };
  state.turns.push(turn);
  state.turnState.current = turn;
  return turn;
}

function attachTurn<T extends Item>(state: ParseState, item: T): T {
  const turn = state.turnState.current;
  if (!turn) return item;
  item.turnId = turn.id;
  if (item.timestamp && (!turn.endedAt || item.timestamp > turn.endedAt)) {
    touchWeight(state, turn);
    turn.endedAt = item.timestamp;
  }
  return item;
}

/**
 * Files the manual compaction marker a boundary row left waiting.
 *
 * The CLI writes a manual compaction's boundary before the rows that explain
 * it: the summary and the `/compact` row the reader sent come after the
 * boundary in the file even though the command's timestamp is earlier. Filing
 * the marker when its own row was read put it at the end of the finished turn
 * above the bubble that produced it, and stretched that turn's span to the
 * compaction. The marker therefore waits for the next visible item — normally
 * the command bubble, which files it after itself.
 *
 * `extendTurn` is false when a non-compact prompt is about to open the next
 * turn: the command row never arrived (a rewind dropped it, or the writer died
 * mid-compaction), so the marker falls back to the turn it followed without
 * borrowing that new turn's id or stretching the old turn's span.
 */
function flushPendingCompact(state: ParseState, extendTurn = true): void {
  const pending = state.pendingCompact;
  if (!pending) return;
  state.pendingCompact = null;
  if (!state.collectItems) return;
  if (extendTurn) {
    storeItem(state, attachTurn(state, pending));
    return;
  }
  const turn = state.turnState.current;
  if (turn) {
    touchWeight(state, pending);
    pending.turnId = turn.id;
  }
  storeItem(state, pending);
}

/**
 * Emit an item's search units and update the minimal tail state in unitsOnly
 * mode. Every item kind reaches here (directly or through pushInternal) so a
 * placeholder breaks assistant merging exactly as it did when placeholders
 * were stored in `state.items`.
 */
function storeUnitItem(state: ParseState, item: Item): void {
  const collector = state.unitCollector;
  if (item.kind === 'user') {
    collector?.add(`user:${item.id}`, item.id, item.turnId, 'user', item.timestamp, item.text);
    state.unitTail = { kind: 'user' };
    return;
  }
  if (item.kind === 'assistant') {
    let blockIndex = 0;
    for (const block of item.blocks) {
      if (block.kind !== 'text') continue;
      collector?.addAssistantText(item.id, blockIndex, item.turnId, item.timestamp, block.text);
      blockIndex += 1;
    }
    state.unitTail = {
      kind: 'assistant',
      ...(item.messageId ? { messageId: item.messageId } : {}),
      assistantItemId: item.id,
      assistantTextBlocks: blockIndex,
      timestamp: item.timestamp,
      ...(item.turnId ? { turnId: item.turnId } : {}),
    };
    return;
  }
  if (item.kind === 'recap') {
    collector?.replaceRecap(item.id, item.id, item.turnId, item.timestamp, item.text);
    state.unitTail = { kind: 'recap' };
    return;
  }
  if (item.kind === 'agent_message') {
    collector?.add(`agent:${item.id}`, item.id, item.turnId, 'agent', item.timestamp, item.text);
    state.unitTail = { kind: 'agent_message' };
    return;
  }
  if (item.kind === 'internal') {
    state.unitTail = { kind: 'internal', type: item.type, text: item.text };
    return;
  }
  state.unitTail = { kind: item.kind };
}

function tailDropItem(state: ParseState, item: Item): void {
  state.tailItems.delete(item);
  if (item.kind === 'assistant') {
    for (const block of item.blocks) {
      if (block.kind === 'tool' && state.toolBlocks.get(block.id) === block) {
        state.toolBlocks.delete(block.id);
      }
    }
  } else if (item.kind === 'question' && item.toolUseId) {
    if (state.questionItems.get(item.toolUseId) === item) state.questionItems.delete(item.toolUseId);
  } else if (item.kind === 'recap') {
    const index = state.recaps.indexOf(item);
    if (index >= 0) state.recaps.splice(index, 1);
  }
}

function pushTailItem<T extends Item>(state: ParseState, item: T): void {
  const ring = state.tailRing!;
  state.tailItems.add(item);
  pushTailRingItem(ring, state.items, item, (dropped) => tailDropItem(state, dropped));
}

function storeItem<T extends Item>(state: ParseState, item: T): void {
  if (!state.collectItems) return;
  if (state.unitsOnly) storeUnitItem(state, item);
  if (state.tailRing) {
    pushTailItem(state, item);
    return;
  }
  if (!state.unitsOnly) state.items.push(item);
}

/** Appends a visible item, filing a waiting compaction marker before it. */
function pushItem<T extends Item>(state: ParseState, item: T): void {
  flushPendingCompact(state);
  if (state.collectItems) storeItem(state, attachTurn(state, item));
}

/**
 * Appends the `/compact` bubble, then the marker the command produced: the
 * reader issued the command before the CLI rewrote the context, so the timeline
 * reads command, then compaction, then whatever comes next.
 */
function pushCompactCommandItem(state: ParseState, item: Extract<Item, { kind: 'user' }>): void {
  if (state.collectItems) storeItem(state, attachTurn(state, item));
  flushPendingCompact(state);
}

/**
 * Records an object's weight before the first time this append mutates it, so
 * the incremental path can add the delta afterwards. No-op outside an append
 * (the full path weighs the whole state once it is done).
 */
function touchWeight(state: ParseState, value: object): void {
  if (state.tailRing && state.tailMutated && state.tailItems.has(value as Item) && !state.tailMutated.has(value)) {
    state.tailMutated.set(value, weighValue(value));
  }
  if (!state.pendingWeights || state.pendingWeights.has(value)) return;
  state.pendingWeights.set(value, weighValue(value));
}

/** Rebuilds one turn's wire-level change summary from the folded edits. */
function recomputeTurnChanges(state: ParseState, turnId: string): void {
  const turn =
    state.turnState.current?.id === turnId
      ? state.turnState.current
      : state.turns.find((candidate) => candidate.id === turnId);
  const files = state.turnChanges.get(turnId);
  if (!turn || !files || files.size === 0) return;
  const partials: TurnChangePartial[] = [];
  if (state.turnOpaque.has(turnId)) partials.push('opaque-tool');
  if (turn.aborted) partials.push('interrupted');
  touchWeight(state, turn);
  const next = foldTurnChanges(turnId, files.values(), state.relocatedCwd || state.cwd, partials);
  if (next) turn.changes = next;
}

function applyTurnChange(state: ParseState, turn: TurnInfo | undefined, change: FileChange): void {
  if (!turn) return;
  let files = state.turnChanges.get(turn.id);
  if (!files) {
    files = new Map();
    state.turnChanges.set(turn.id, files);
  }
  const existing = files.get(change.absolutePath);
  files.set(change.absolutePath, existing ? mergeFileChange(existing, change) : change);
  recomputeTurnChanges(state, turn.id);
}

function clonePlan(plan: Plan): Plan {
  return { scope: plan.scope, items: plan.items.map((item) => ({ ...item })) };
}

function normalizePlanItems(raw: unknown[]): PlanItem[] {
  const items: PlanItem[] = [];
  for (const value of raw) {
    if (!value || typeof value !== 'object') continue;
    const entry = value as Record<string, unknown>;
    if (typeof entry.content !== 'string' || !entry.content.trim()) continue;
    const status: PlanStatus =
      entry.status === 'in_progress' || entry.status === 'completed' ? entry.status : 'pending';
    items.push({ content: entry.content, status });
  }
  return items;
}

function setPlanStatus(items: PlanItem[], index: number, status: PlanStatus): void {
  if (!Number.isInteger(index) || index < 0 || index >= items.length) return;
  items[index]!.status = status;
}

/** `advance`: close the current item, then start the first pending one. */
function advancePlan(items: PlanItem[]): void {
  const current = items.findIndex((item) => item.status === 'in_progress');
  if (current >= 0) items[current]!.status = 'completed';
  const next = items.findIndex((item) => item.status === 'pending');
  if (next >= 0) items[next]!.status = 'in_progress';
}

/**
 * Fold one `mcp__ccd_turn__update_plan` event. The plan is session-level, so
 * an `advance` in turn 463 still applies to the snapshot from turn 12. The
 * card is created at the first update of a turn and rewritten until the turn
 * ends, so it shows the turn-end snapshot rather than the first event.
 */
function applyPlan(state: ParseState, input: unknown, timestamp: string | null, seed: string): void {
  if (!input || typeof input !== 'object') return;
  const value = input as Record<string, unknown>;
  let plan = state.plan;

  if (Array.isArray(value.items)) {
    // The desktop app rejects `items` without a scope; do not invent one.
    if (typeof value.scope !== 'string' || !value.scope.trim()) return;
    plan = { scope: value.scope, items: normalizePlanItems(value.items) };
  } else if (plan) {
    // `done` and `start` are independent and both 1-based; apply them in
    // that order, then advance.
    if (Array.isArray(value.done)) {
      for (const raw of value.done) {
        setPlanStatus(plan.items, Number(raw) - 1, 'completed');
      }
    }
    if (typeof value.start === 'number') {
      setPlanStatus(plan.items, value.start - 1, 'in_progress');
    }
    if (value.advance === true) advancePlan(plan.items);
  } else {
    // An incremental event before the first snapshot has nothing to act on.
    return;
  }

  state.plan = plan;
  const turnId = state.turnState.current?.id ?? null;
  if (!state.planItem || state.planItemTurnId !== turnId) {
    const item: Extract<Item, { kind: 'plan' }> = {
      kind: 'plan',
      id: `plan-${seed}-${state.index}`,
      timestamp,
      plan: clonePlan(plan),
      ...(turnId ? { turnId } : {}),
    };
    state.planItem = item;
    state.planItemTurnId = turnId;
    if (state.collectItems) pushItem(state, item);
    state.index += 1;
    return;
  }
  touchWeight(state, state.planItem);
  state.planItem.plan = clonePlan(plan);
}

function pushWrapUp(state: ParseState, input: unknown, timestamp: string | null, seed: string): void {
  if (!input || typeof input !== 'object') return;
  const value = input as Record<string, unknown>;
  const recap = typeof value.recap === 'string' ? value.recap.trim() : '';
  if (!recap) return;
  const ask = typeof value.ask === 'string' && value.ask.trim() ? value.ask.trim() : undefined;
  const actions: WrapUpAction[] = [];
  if (Array.isArray(value.actions)) {
    for (const raw of value.actions) {
      if (!raw || typeof raw !== 'object') continue;
      const action = raw as Record<string, unknown>;
      const label = typeof action.label === 'string' ? action.label.trim() : '';
      const name = typeof action.action === 'string' ? action.action.trim() : '';
      if (name) actions.push({ action: name, ...(label ? { label } : {}) });
      else if (label) actions.push({ label });
    }
  }
  const item: Extract<Item, { kind: 'wrap_up' }> = {
    kind: 'wrap_up',
    id: `wrap-${seed}-${state.index}`,
    timestamp,
    recap,
    ...(ask ? { ask } : {}),
    ...(actions.length > 0 ? { actions } : {}),
  };
  if (state.collectItems) pushItem(state, item);
  state.index += 1;
}

/**
 * A user row opens or continues a turn. Claude Code keeps `promptId` stable
 * for every row of one turn — including the rows written after a compaction
 * — so a repeated id means "still the same turn" (e.g. a queued message
 * folded in mid-turn, or a slash command appended to the running turn).
 */
function enterUserTurn(
  state: ParseState,
  row: Record<string, unknown>,
  itemId: string,
  timestamp: string | null,
): TurnInfo {
  const promptId = typeof row.promptId === 'string' ? row.promptId : null;
  const known = promptId ? state.promptTurns.get(promptId) : undefined;
  if (known) {
    state.turnState.current = known;
    return known;
  }
  const turn = openTurn(state, itemId, timestamp);
  if (promptId) state.promptTurns.set(promptId, turn);
  return turn;
}

function pushNoticeItem(state: ParseState, item: Extract<Item, { kind: 'notice' }>): void {
  if (!state.collectItems) return;
  pushItem(state, item);
  state.index++;
}

function pushNotice(
  state: ParseState,
  text: string,
  level: 'info' | 'success' | 'warning' | 'error',
  timestamp: string | null,
  idSeed: string,
  worded?: { code: NoticeCode; detail?: string },
): void {
  pushNoticeItem(state, {
    kind: 'notice',
    id: `notice-${idSeed}-${state.index}`,
    timestamp,
    text,
    level,
    ...(worded ? { code: worded.code, ...(worded.detail ? { detail: worded.detail } : {}) } : {}),
  });
}

/** Drops and generic failures word the same event differently across channels. */
function peerDeliveryGroup(code: PeerDeliveryCode): string {
  return code === 'peer_delivery_dropped' || code === 'peer_delivery_failed' ? 'terminal_failure' : code;
}

function pushPeerDeliveryNotice(
  state: ParseState,
  delivery: PeerDeliveryFeedback,
  rawText: string,
  timestamp: string | null,
  seed: string,
  source: 'model' | 'informational',
  exactId?: string,
): void {
  if (delivery.action !== 'notice' || !state.collectItems) return;
  if (source === 'model') {
    const ids = peerDeliveryMsgIds(peerDeliveryNoticeText(rawText) ?? rawText);
    if (ids.length > 0) {
      const key = ids.join(',');
      if (state.peerDeliveryModelKeys.has(key)) return;
      state.peerDeliveryModelKeys.add(key);
    }
  }
  const group = peerDeliveryGroup(delivery.code);
  const paired = state.peerDeliveryEvents.find((entry) => entry.group === group && entry.missing === source);
  if (paired) {
    // Legacy or interactive transcripts can persist both the warning row and
    // the model notice. When the model notice came first, keep its place but
    // adopt the warning row's id and recipient detail so both channels agree.
    paired.missing = null;
    if (source !== 'informational' || !exactId) return;
    if (paired.item && state.items.includes(paired.item)) {
      touchWeight(state, paired.item);
      paired.item.id = exactId;
      paired.item.timestamp = timestamp;
      paired.item.text = delivery.text;
      paired.item.level = 'warning';
      paired.item.code = delivery.code;
      if (delivery.detail) paired.item.detail = delivery.detail;
      else delete paired.item.detail;
      return;
    }
    const upgraded: Extract<Item, { kind: 'notice' }> = {
      kind: 'notice',
      id: exactId,
      timestamp,
      text: delivery.text,
      level: 'warning',
      code: delivery.code,
      ...(delivery.detail ? { detail: delivery.detail } : {}),
    };
    pushNoticeItem(state, upgraded);
    paired.item = upgraded;
    return;
  }
  const item: Extract<Item, { kind: 'notice' }> = {
    kind: 'notice',
    id: exactId ?? `notice-${seed}-${state.index}`,
    timestamp,
    text: delivery.text,
    level: 'warning',
    code: delivery.code,
    ...(delivery.detail ? { detail: delivery.detail } : {}),
  };
  pushNoticeItem(state, item);
  state.peerDeliveryEvents.push({
    group,
    missing: source === 'model' ? 'informational' : 'model',
    item,
  });
}

/**
 * Bookkeeping rows stay out of turn accounting: they neither extend a turn's
 * duration nor count as messages. They keep their place in the transcript so
 * the reader can see when Claude Code wrote them.
 */
function pushInternal(state: ParseState, row: Record<string, unknown>, seed: string, line: number): void {
  if (!state.collectItems) return;
  const event = internalEvent(row, `${seed}-${state.index}`, line, !state.unitsOnly || state.tailRing !== null);
  if (!event) return;
  // A state row rewritten with the same value on a later turn says nothing new;
  // the first value and every change are enough. Action rows never collapse:
  // each occurrence is a moment in the transcript.
  if (INTERNAL_STATE_TYPES.has(event.type)) {
    if (state.internalValues.get(event.type) === event.text) return;
    state.internalValues.set(event.type, event.text);
  }
  // A run of identical action rows is still one line; the CLI can write the
  // same queue or file-history row twice in a row.
  const last = state.unitsOnly && !state.tailRing ? state.unitTail : state.items[state.items.length - 1];
  if (last?.kind === 'internal' && last.type === event.type && last.text === event.text) {
    return;
  }
  storeItem(state, event);
  state.index++;
}

/**
 * Record one mode observation. The transcript has two shapes: an explicit
 * `permission-mode` row (a mid-session switch, no timestamp) and the mode
 * snapshot every prompt row carries. Both are observations of the same state,
 * so they share this update. A plan observation remembers the last real mode
 * before it; a non-plan observation clears that base.
 */
function recordPermissionMode(state: ParseState, next: string): void {
  const previous = state.permissionMode;
  if (next === 'plan') {
    if (previous && previous !== 'plan' && isPermissionMode(previous)) state.planBaseMode = previous;
  } else {
    state.planBaseMode = null;
  }
  if (next === 'bypassPermissions') state.bypassAvailable = true;
  state.permissionMode = next;
}

function forkNextSyntheticTurn(fork: ForkAnalysisState): string {
  return `fork-turn-${fork.turnCounter++}`;
}

function forkSegmentForTurn(
  fork: ForkAnalysisState,
  turnId: string,
  startsAfterWake: boolean,
  timestamp: string | null,
  promptId: string | null,
): MutableForkSegment {
  const index = fork.segmentsByTurn.get(turnId) ?? 0;
  fork.segmentsByTurn.set(turnId, index + 1);
  const segment: MutableForkSegment = {
    segmentId: `${turnId}#${index}`,
    turnId,
    startedAt: timestamp,
    lastRow: null,
    terminal: false,
    aborted: false,
    shutdown: false,
    contentAfterTerminal: false,
    visible: false,
    runningTaskIds: new Set(),
    startsAfterWake,
    promptId,
  };
  fork.segments.push(segment);
  fork.current = segment;
  return segment;
}

function forkEnsureSegment(state: ParseState, timestamp: string | null): MutableForkSegment {
  return (
    state.fork.current ?? forkSegmentForTurn(state.fork, forkNextSyntheticTurn(state.fork), false, timestamp, null)
  );
}

function forkMarkVisible(
  state: ParseState,
  entry: RowEntry,
  row: Record<string, unknown>,
  active: boolean,
  kind: 'user' | 'assistant' | 'tool_result',
): void {
  if (!active) return;
  const segment = state.fork.current;
  if (!segment) return;
  segment.visible = true;
  const uuid = typeof row.uuid === 'string' ? row.uuid : '';
  if (!uuid) return;
  segment.lastRow = { uuid, line: entry.line, endOffset: entry.endOffset ?? 0, kind };
}

function forkRowText(content: unknown): string {
  if (typeof content === 'string') return stripSessionReferenceContext(content);
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const raw of stripSessionReferenceContent(content)) {
    if (!raw || typeof raw !== 'object') continue;
    const block = raw as Record<string, unknown>;
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n');
}

function forkSettleTask(state: ParseState, taskId: string): void {
  const runtime = state.fork.taskRuntime.get(taskId);
  if (!runtime || !runtime.running) return;
  runtime.running = false;
  const segment = state.fork.segments.find((candidate) => candidate.segmentId === runtime.segmentId);
  segment?.runningTaskIds.delete(taskId);
}

function forkLaunchTask(state: ParseState, taskId: string, toolUseId: string): void {
  const fork = state.fork;
  const segment = forkEnsureSegment(state, null);
  const previous = fork.taskRuntime.get(taskId);
  if (previous?.running) {
    const old = fork.segments.find((candidate) => candidate.segmentId === previous.segmentId);
    old?.runningTaskIds.delete(taskId);
  }
  fork.taskRuntime.set(taskId, { segmentId: segment.segmentId, turnId: segment.turnId, running: true });
  segment.runningTaskIds.add(taskId);
  fork.taskLaunches.push({ taskId, segmentId: segment.segmentId, turnId: segment.turnId });
  if (toolUseId) fork.toolUseToTask.set(toolUseId, taskId);
  state.taskMeta.set(taskId, {
    turnId: segment.turnId,
    segmentId: segment.segmentId,
  });
}

function forkResumeTask(state: ParseState, taskId: string): void {
  const runtime = state.fork.taskRuntime.get(taskId);
  if (!runtime) return;
  runtime.running = true;
  const segment = state.fork.segments.find((candidate) => candidate.segmentId === runtime.segmentId);
  segment?.runningTaskIds.add(taskId);
}

function forkSettleNotifications(state: ParseState, content: string): void {
  for (const block of parseTaskNotifications(content)) {
    if (!block.status) continue;
    const targets = [...block.taskIds];
    if (block.toolUseId) {
      const mapped = state.fork.toolUseToTask.get(block.toolUseId);
      if (mapped) targets.push(mapped);
    }
    for (const taskId of targets) forkSettleTask(state, taskId);
  }
}

function forkScanAttachment(state: ParseState, row: Record<string, unknown>): void {
  const attachment = row.attachment as Record<string, unknown> | undefined;
  if (!attachment || attachment.type !== 'queued_command') return;
  const text = contentToText(stripPromptContent(attachment.prompt));
  if (text.trimStart().startsWith('<task-notification>')) forkSettleNotifications(state, text);
}

function forkScanUserTasks(state: ParseState, content: unknown, text: string, hasToolResult: boolean): void {
  if (typeof content === 'string') {
    if (text.trimStart().startsWith('<task-notification>')) forkSettleNotifications(state, text);
    return;
  }
  if (!Array.isArray(content)) return;
  if (!hasToolResult && text.trimStart().startsWith('<task-notification>')) forkSettleNotifications(state, text);
  for (const raw of content) {
    if (!raw || typeof raw !== 'object') continue;
    const block = raw as Record<string, unknown>;
    if (block.type !== 'tool_result') continue;
    const toolUseId = typeof block.tool_use_id === 'string' ? block.tool_use_id : '';
    const meta = toolUseId ? state.fork.rawToolUses.get(toolUseId) : undefined;
    if (!meta) continue;
    const resultText = contentToText(block.content);
    const success = block.is_error !== true;
    if (meta.name === 'TaskStop' && success) {
      const taskId = stoppedTaskId(meta.input, resultText);
      if (taskId) forkSettleTask(state, taskId);
    }
    if (meta.name === 'SendMessage' && success) {
      const input = meta.input as Record<string, unknown> | null;
      const to = input && typeof input.to === 'string' ? input.to : null;
      if (to && isResumeAckText(resultText)) forkResumeTask(state, to);
    }
    const launched = launchedTask(meta.name, resultText);
    if (launched) forkLaunchTask(state, launched.taskId, toolUseId);
  }
}

/**
 * Update fork segment/task facts for one raw row. Runs for every non-sidechain
 * row, including rows hidden by compaction or abandoned branches, so the fork
 * planner never depends on the active view or on `state.tasks`.
 */
function consumeForkRow(state: ParseState, entry: RowEntry, _view: ResolvedView, active: boolean): void {
  const row = entry.row;
  if (row.isSidechain === true) return;
  const type = row.type;
  const timestamp = typeof row.timestamp === 'string' ? row.timestamp : null;
  const fork = state.fork;
  if (type === 'attachment') {
    forkScanAttachment(state, row);
    return;
  }
  if (type === 'system') {
    const subtype = row.subtype;
    if (subtype === 'turn_duration') {
      const pendingAgents = typeof row.pendingBackgroundAgentCount === 'number' ? row.pendingBackgroundAgentCount : 0;
      const pendingWorkflows = typeof row.pendingWorkflowCount === 'number' ? row.pendingWorkflowCount : 0;
      if (pendingAgents === 0 && pendingWorkflows === 0 && fork.current) {
        fork.current.terminal = true;
        fork.current.contentAfterTerminal = false;
      }
    } else if (subtype === 'stop_hook_summary' && fork.current) {
      fork.current.terminal = true;
      fork.current.contentAfterTerminal = false;
    }
    return;
  }
  if (type !== 'user' && type !== 'assistant') return;
  const message = row.message as Record<string, unknown> | undefined;
  const content = message?.content;

  if (type === 'assistant') {
    const segment = forkEnsureSegment(state, timestamp);
    if (segment.terminal) {
      segment.terminal = false;
      segment.contentAfterTerminal = true;
    }
    forkMarkVisible(state, entry, row, active, 'assistant');
    const modelName = typeof message?.model === 'string' ? message.model : '';
    const stopReason = typeof message?.stop_reason === 'string' ? message.stop_reason : null;
    if (stopReason && TERMINAL_STOP_REASONS.has(stopReason) && modelName !== '<synthetic>') {
      segment.terminal = true;
      segment.contentAfterTerminal = false;
    }
    if (Array.isArray(content)) {
      for (const raw of content) {
        if (!raw || typeof raw !== 'object') continue;
        const block = raw as Record<string, unknown>;
        if (block.type !== 'tool_use') continue;
        const id = typeof block.id === 'string' ? block.id : '';
        const name = typeof block.name === 'string' ? block.name : '';
        if (id && name) fork.rawToolUses.set(id, { name, input: block.input });
      }
    }
    return;
  }

  // user row
  const text = forkRowText(content);
  const hasToolResult =
    Array.isArray(content) &&
    content.some(
      (raw) => Boolean(raw) && typeof raw === 'object' && (raw as Record<string, unknown>).type === 'tool_result',
    );
  const interrupt = !hasToolResult && isInterruptMarker(text);
  const opening = !hasToolResult && !interrupt && isTurnOpeningRow(row);
  const injected = !hasToolResult && text.length > 0 && looksLikeInjectedContext(text);
  let segment: MutableForkSegment;
  if (opening) {
    const promptId = typeof row.promptId === 'string' && row.promptId ? row.promptId : null;
    const turnId = promptId ?? (typeof row.uuid === 'string' && row.uuid ? row.uuid : forkNextSyntheticTurn(fork));
    segment = forkSegmentForTurn(fork, turnId, false, timestamp, promptId);
  } else if (injected) {
    if (!fork.current || fork.current.terminal) {
      const previous = fork.current;
      const turnId = previous ? previous.turnId : forkNextSyntheticTurn(fork);
      segment = forkSegmentForTurn(fork, turnId, true, timestamp, previous?.promptId ?? null);
    } else {
      segment = fork.current;
    }
  } else {
    segment = forkEnsureSegment(state, timestamp);
    if (segment.terminal) {
      segment.terminal = false;
      segment.contentAfterTerminal = true;
    }
  }
  if (interrupt) {
    if (row.interruptedByShutdown === true) segment.shutdown = true;
    else segment.aborted = true;
  }
  forkMarkVisible(state, entry, row, active, isToolResultOnlyRow(row) ? 'tool_result' : 'user');
  forkScanUserTasks(state, content, text, hasToolResult);
}

function forkAnalysisSnapshot(state: ParseState, view: ResolvedView): ForkAnalysis {
  const fork = state.fork;
  fork.historyTruncated = view.historyTruncated === true;
  const segments: ForkSegmentInfo[] = fork.segments.map((segment) => ({
    segmentId: segment.segmentId,
    turnId: segment.turnId,
    startedAt: segment.startedAt,
    lastRow: segment.lastRow ? { ...segment.lastRow } : null,
    terminal: segment.terminal,
    aborted: segment.aborted,
    shutdown: segment.shutdown,
    contentAfterTerminal: segment.contentAfterTerminal,
    visible: segment.visible,
    runningTaskIds: [...segment.runningTaskIds].sort(),
    startsAfterWake: segment.startsAfterWake,
  }));
  const last = fork.segments[fork.segments.length - 1];
  return {
    segments,
    taskLaunches: fork.taskLaunches.map((launch) => ({ ...launch })),
    openSegment: last !== undefined && !last.terminal,
    historyTruncated: fork.historyTruncated,
  };
}

function liveTaskPulse(state: ParseState): LiveTaskPulse[] {
  const live: LiveTaskPulse[] = [];
  for (const task of state.tasks.values()) {
    if (task.status !== 'running') continue;
    const meta = state.taskMeta.get(task.taskId);
    const expiresAt = state.taskExpiry.get(task.taskId);
    const outputPath = state.taskOutputs.get(task.taskId);
    live.push({
      taskId: task.taskId,
      ...(meta?.turnId ? { turnId: meta.turnId } : {}),
      ...(meta?.segmentId ? { segmentId: meta.segmentId } : {}),
      ...(task.startedAt !== undefined ? { startedAt: task.startedAt } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(outputPath ? { outputPath } : {}),
      ...(task.taskType ? { taskType: task.taskType } : {}),
    });
  }
  return live;
}

/**
 * A `peer_message_hold` system row: Claude Code parked or expired an inbound
 * cross-session message. Only states with a reader-facing outcome become a
 * notice; a plain queued hold (waiting for room) stays invisible.
 */
function consumePeerHold(state: ParseState, row: Record<string, unknown>, timestamp: string | null): void {
  const holdId = typeof row.hold_id === 'string' && row.hold_id ? row.hold_id : String(row.uuid ?? state.index);
  const stateValue = typeof row.state === 'string' ? row.state : '';
  const cause = typeof row.cause === 'string' ? row.cause : undefined;
  const outcome = typeof row.outcome === 'string' ? row.outcome : undefined;
  const sender =
    (typeof row.from_name === 'string' && row.from_name.trim()) ||
    (typeof row.from === 'string' && row.from.trim()) ||
    '';
  let code: NoticeCode | null = null;
  let text = '';
  const from = sender ? `来自 ${sender} 的消息` : '其他会话的消息';
  if (stateValue === 'dropped' && outcome === 'expired') {
    code = 'peer_message_expired';
    text = `${from}已过期，未送达`;
  } else if (stateValue === 'held' && cause !== undefined) {
    if (cause === 'mode-mismatch') {
      code = 'peer_message_held_mode';
      text = `${from}因权限模式不同被暂存，尚未送达`;
    } else if (cause === 'no-mode-asserted') {
      code = 'peer_message_held_no_mode';
      text = `${from}因发送方未声明权限模式被暂存，尚未送达`;
    } else if (cause === 'explicit-setting' || cause === 'invalid-setting') {
      code = 'peer_message_held_setting';
      text = `${from}因跨会话消息设置被暂存，尚未送达`;
    } else {
      code = 'peer_message_held';
      text = `${from}已被暂存，尚未送达`;
    }
  }
  if (!code) return;
  pushNotice(state, text, 'warning', timestamp, `peer-hold-${holdId}`, {
    code,
    ...(sender ? { detail: sender } : {}),
  });
}

/** Feed one transcript row into the running parse. */
function consumeEntry(state: ParseState, entry: RowEntry, view: ResolvedView): void {
  consumeEntryInner(state, entry, view);
  const mutated = state.tailMutated;
  const ring = state.tailRing;
  if (mutated && ring && mutated.size > 0) {
    for (const [value, before] of mutated) {
      if (state.tailItems.has(value as Item)) ring.bytes += weighValue(value) - before;
    }
    mutated.clear();
    trimTailRing(ring, state.items, (dropped) => tailDropItem(state, dropped));
  }
}

function consumeEntryInner(state: ParseState, entry: RowEntry, view: ResolvedView): void {
  const row = entry.row;
  const type = row.type as string | undefined;
  const timestamp = typeof row.timestamp === 'string' ? row.timestamp : null;
  const active = isActiveRow(entry, view);
  consumeForkRow(state, entry, view, active);
  // A transcript can contain a replayed block: the same uuid twice. Only the
  // first active occurrence becomes an item — otherwise the transcript shows
  // the row twice and the client sees duplicate item ids.
  if (active && typeof row.uuid === 'string') {
    if (state.seenUuids.has(row.uuid)) return;
    state.seenUuids.add(row.uuid);
  }
  if (timestamp) {
    if (!state.createdAt) state.createdAt = timestamp;
    // Only a human prompt advances "last updated". Assistant replies, tool
    // results, sidechain rows and CLI bookkeeping are not list activity.
    if (
      type === 'user' &&
      row.isSidechain !== true &&
      isPromptRow(row) &&
      (!state.lastPromptAt || timestamp > state.lastPromptAt)
    ) {
      state.lastPromptAt = timestamp;
    }
  }

  if (type === 'custom-title' && typeof row.customTitle === 'string' && row.customTitle.trim()) {
    state.customTitle = row.customTitle.trim();
    return;
  }
  if (type === 'ai-title' && typeof row.aiTitle === 'string' && row.aiTitle.trim()) {
    if (!state.customTitle && !state.generatedTitle) {
      state.generatedTitle = row.aiTitle.trim();
    }
    return;
  }
  if (type === 'relocated' && typeof row.relocatedCwd === 'string' && row.relocatedCwd) {
    state.relocatedCwd = row.relocatedCwd;
  }
  if (type === 'permission-mode' && typeof row.permissionMode === 'string') {
    recordPermissionMode(state, row.permissionMode);
    return;
  }
  if (type === 'cost-state' && typeof row.totalCostUSD === 'number') {
    state.costUsd = row.totalCostUSD;
    return;
  }

  if (type === 'attachment') {
    const attachment = row.attachment as Record<string, unknown> | undefined;
    if (!attachment) return;
    // A hook's `systemMessage`. The live run already shows it as a notice; the
    // attachment is the copy that outlives the run, so it becomes the same
    // item (same uuid) and stays where the hook fired.
    if (attachment.type === 'hook_system_message' && active) {
      const text = hookSystemMessageText(attachment);
      const id = typeof row.uuid === 'string' ? row.uuid : '';
      if (text && id) {
        pushNoticeItem(state, { kind: 'notice', id, timestamp, text, level: 'info' });
        return;
      }
    }
    // A message the user sent mid-turn. The CLI folds it into the running
    // turn instead of starting a new one, so it belongs to whichever turn is
    // open; its `source_uuid` is the uuid the client minted for the send,
    // which is why the live bubble and the transcript row share an id.
    if (attachment.type === 'queued_command' && active) {
      const peer = readQueuedPeerMessage(attachment);
      if (peer) {
        const sourceUuid = typeof attachment.source_uuid === 'string' ? attachment.source_uuid : null;
        if (state.collectItems) {
          const id = sourceUuid ?? `peer-${String(row.uuid ?? state.index)}`;
          pushItem(state, { kind: 'agent_message', id, timestamp, ...peer });
          state.index++;
        }
        return;
      }
      const delivery = readPeerDeliveryPrompt(attachment);
      if (delivery) {
        const rowUuid = typeof row.uuid === 'string' && row.uuid ? row.uuid : undefined;
        const noticeText = peerDeliveryNoticeText(attachment.prompt) ?? contentToText(attachment.prompt);
        pushPeerDeliveryNotice(
          state,
          delivery,
          noticeText,
          timestamp,
          rowUuid ?? String(attachment.source_uuid ?? state.index),
          'model',
          rowUuid,
        );
        return;
      }
      const hadEnvelope = hasSessionReferenceContext(attachment.prompt);
      const prompt = stripPromptContent(attachment.prompt);
      const text = contentToText(prompt).trim();
      const sourceUuid = typeof attachment.source_uuid === 'string' ? attachment.source_uuid : null;
      if (hadEnvelope && !text) return;
      // Background-task wake-ups are absorbed as queued commands too. They
      // are addressed to the model, not typed by the user, so they must not
      // become a bubble or count as a prompt. A notification in this shape is
      // also the only end-of-task signal when the task finished mid-turn:
      // without settling it here, a finished agent stays `running` in the
      // transcript for as long as the session exists.
      if (text && looksLikeInjectedContext(text)) {
        if (text.trimStart().startsWith('<task-notification>')) {
          applyTaskNotification(state, text, timestamp);
        }
        if (isWakeUpNotice(text)) resetTurnPulse(state, timestamp);
        return;
      }
      if (text || sourceUuid) {
        state.hasRealUserContent = true;
        state.messageCount++;
        if (state.collectItems && (text || sourceUuid)) {
          const id = sourceUuid ?? `queued-${String(row.uuid ?? state.index)}`;
          pushItem(state, {
            kind: 'user',
            id,
            timestamp,
            text,
          });
          state.index++;
        }
      }
      return;
    }
    const nextGoal = readGoalStatus(attachment);
    if (nextGoal) {
      if (nextGoal.cleared) setGoalState(state, null, entry.line);
      else {
        const value = nextGoal.goal;
        if (value.met && (!state.goal || state.goal.active)) {
          pushNotice(state, `目标已达成：${value.condition}`, 'success', timestamp, String(row.uuid ?? 'goal'), {
            code: 'goal_met',
            detail: value.condition,
          });
        } else if (value.failed && (!state.goal || state.goal.active)) {
          pushNotice(
            state,
            `目标未达成：${value.condition}${value.reason ? ` · ${value.reason}` : ''}`,
            'warning',
            timestamp,
            String(row.uuid ?? 'goal'),
            {
              code: 'goal_failed',
              detail: value.reason ? `${value.condition} · ${value.reason}` : value.condition,
            },
          );
        }
        setGoalState(state, value, entry.line);
      }
      // The goal row already became a notice (or updated the goal silently);
      // it must not also appear as an internal event.
      return;
    }
    // Any other attachment is bookkeeping Hermit has no surface for.
    if (active) pushInternal(state, row, String(row.uuid ?? 'attachment'), entry.line);
    return;
  }

  if (type === 'system') {
    const subtype = row.subtype as string | undefined;
    if (!active) return;
    // A subagent's system rows describe the subagent's turn, not this one.
    if (row.isSidechain === true && !state.includeSidechain) return;
    if (subtype === 'compact_boundary') {
      const metadata = (row.compactMetadata ?? {}) as Record<string, unknown>;
      const trigger = metadata.trigger === 'auto' ? 'auto' : 'manual';
      const compact: Extract<Item, { kind: 'compact' }> = {
        kind: 'compact',
        id: `compact-${String(row.uuid ?? state.index)}`,
        timestamp,
        trigger,
        ...(typeof metadata.preTokens === 'number' ? { preTokens: metadata.preTokens } : {}),
        ...(typeof metadata.postTokens === 'number' ? { postTokens: metadata.postTokens } : {}),
        ...(typeof metadata.durationMs === 'number' ? { durationMs: metadata.durationMs } : {}),
        ...(state.pendingCompactSummary ? { summary: state.pendingCompactSummary } : {}),
      };
      state.pendingCompactSummary = null;
      state.lastCompact = compact;
      if (trigger === 'auto') {
        // Automatic compaction happens inside the open turn, so the boundary
        // row already sits where the context was rewritten.
        pushItem(state, compact);
      } else {
        // A manual compaction's `/compact` row is written after the boundary
        // (with an earlier timestamp) and opens the turn it belongs to, so the
        // marker waits for that bubble instead of landing in the turn above.
        state.pendingCompact = compact;
      }
      state.index++;
    } else if (subtype === 'away_summary' && typeof row.content === 'string') {
      const text = row.content.replace(/\s*\(disable recaps in \/config\)\s*$/i, '').trim();
      if (text) {
        const recap: Extract<Item, { kind: 'recap' }> = {
          kind: 'recap',
          id: `recap-${String(row.uuid ?? state.index)}`,
          timestamp,
          text,
        };
        if (!state.unitsOnly || state.tailRing) state.recaps.push(recap);
        if (state.collectItems) pushItem(state, recap);
        state.index++;
      }
    } else if (subtype === 'turn_duration') {
      // Native end-of-turn accounting: the duration comes straight from the
      // CLI, so the UI never has to subtract timestamps. The row has no
      // promptId, so it closes whichever turn is currently open.
      //
      // A turn that waits on background work can be written in more than one
      // stretch, and each stretch's work belongs to the turn, so the values
      // add up. But not every value is activity: real transcripts carry
      // wake-up rows whose `durationMs` spans the wait (or the whole chain
      // behind the background task) — a 31-second turn was seen reporting 12
      // minutes. A turn cannot have worked longer than it has existed, so a
      // value that would push the total past the turn's own wall span is not
      // activity and is dropped.
      const durationMs = typeof row.durationMs === 'number' ? row.durationMs : undefined;
      const turn = state.turnState.current;
      if (turn) {
        touchWeight(state, turn);
        turn.endedAt = timestamp ?? turn.endedAt;
        if (durationMs !== undefined) {
          const spanMs =
            turn.startedAt !== null && timestamp !== null
              ? Date.parse(timestamp) - Date.parse(turn.startedAt)
              : Number.NaN;
          const next = (turn.durationMs ?? 0) + durationMs;
          // Only a span we can read bounds the value; without one, keep the
          // CLI's number rather than inventing a rejection rule.
          if (!Number.isFinite(spanMs) || spanMs < 0 || next <= spanMs + Math.max(5_000, spanMs * 0.1)) {
            turn.durationMs = next;
            turn.source = 'native';
          }
        }
      }
      const pendingAgents = typeof row.pendingBackgroundAgentCount === 'number' ? row.pendingBackgroundAgentCount : 0;
      const pendingWorkflows = typeof row.pendingWorkflowCount === 'number' ? row.pendingWorkflowCount : 0;
      const open = pendingAgents > 0 || pendingWorkflows > 0;
      state.pulse.lastTurnEnd = {
        key: typeof row.uuid === 'string' && row.uuid ? row.uuid : (timestamp ?? `idx:${state.index}`),
        ...(state.turnState.current?.id ? { turnId: state.turnState.current.id } : {}),
        at: timestamp,
        ...(durationMs !== undefined ? { durationMs } : {}),
        pendingAgents,
        pendingWorkflows,
        open,
        aborted: state.pulse.interrupted,
        hadContent: state.pulse.turnHadContent,
        ...(typeof row.entrypoint === 'string' && row.entrypoint ? { entrypoint: row.entrypoint } : {}),
      };
      // The same row is also the transcript's end-of-turn marker. `open`
      // says the CLI still owes background work; that turn has not ended.
      settleTurnEnded(state, !open);
      state.pulse.interrupted = false;
    } else if ((subtype === 'local_command_output' || subtype === 'local_command') && typeof row.content === 'string') {
      const text = row.content.trim();
      // The CLI writes the structured snapshot beside the box-drawing text;
      // it is exact, while the text has to be re-parsed.
      const parsed = contextFromRow(row, timestamp) ?? parseContextCommand(text, timestamp);
      if (parsed) {
        state.contextSnapshot = laterContext(state.contextSnapshot, parsed);
      } else {
        // Persisted local commands carry their output inside a stdout/stderr
        // tag; live events already carry the output itself. Either way the
        // UI renders it as a notice, not as a model reply.
        const output = parseLocalCommandOutput(text);
        const shown = output ? output.text : subtype === 'local_command_output' ? text : '';
        if (shown) {
          pushNotice(state, shown, output?.level ?? 'info', timestamp, String(row.uuid ?? 'local'));
        }
      }
    } else if (subtype === 'informational') {
      // Status lines and hook feedback. Keep the same levels as the live
      // runner so a notice survives a refresh or a run snapshot removal.
      const feedback = readInformational(row);
      if (feedback) {
        const delivery = classifyPeerDeliveryText(feedback.text);
        if (delivery) {
          pushPeerDeliveryNotice(state, delivery, feedback.text, timestamp, feedback.id, 'informational', feedback.id);
        } else {
          pushNoticeItem(state, {
            kind: 'notice',
            id: feedback.id,
            timestamp,
            text: feedback.text,
            level: feedback.level,
          });
        }
      } else {
        // `info` is transcript-only in the CLI; it stays in the internal lane.
        pushInternal(state, row, String(row.uuid ?? 'system'), entry.line);
      }
    } else if (subtype === 'peer_message_hold') {
      consumePeerHold(state, row, timestamp);
    } else if (subtype === 'stop_hook_summary') {
      // The CLI stamps this once its stop hooks finish, after the last
      // assistant row. A turn that owns live background work is still open.
      settleTurnEnded(state, true);
      pushInternal(state, row, String(row.uuid ?? 'system'), entry.line);
    } else {
      // An unhandled system subtype (hook summaries, stop reasons…).
      pushInternal(state, row, String(row.uuid ?? 'system'), entry.line);
    }
    return;
  }

  if (type !== 'user' && type !== 'assistant') {
    if (active) pushInternal(state, row, String(row.uuid ?? 'row'), entry.line);
    return;
  }
  if (!active) return;
  if (row.isSidechain === true && !state.includeSidechain) return;
  if (type === 'user') {
    const peer = readPeerUserRow(row);
    if (peer) {
      resetTurnPulse(state, timestamp);
      if (state.collectItems) {
        const id = String(row.uuid ?? `peer-${state.index}`);
        // A peer message opens a model turn like a prompt does, but it is not
        // user input: it leaves message counts, title and last-prompt alone.
        flushPendingCompact(state, false);
        enterUserTurn(state, row, id, timestamp);
        pushItem(state, { kind: 'agent_message', id, timestamp, ...peer });
      }
      state.index++;
      return;
    }
    const delivery = readPeerDeliveryRow(row);
    if (delivery) {
      const message = row.message as Record<string, unknown> | undefined;
      const rowUuid = typeof row.uuid === 'string' && row.uuid ? row.uuid : undefined;
      pushPeerDeliveryNotice(
        state,
        delivery,
        contentToText(message?.content),
        timestamp,
        rowUuid ?? String(state.index),
        'model',
        rowUuid,
      );
      return;
    }
  }
  if (row.isMeta === true) return;

  // Every prompt row carries the permission mode in force for its turn. A
  // conversation whose modes only ever came from the CLI launch argument has
  // no `permission-mode` row at all (that row is written on a mid-session
  // switch), so the prompts are the only record — without this the summary
  // reports null and clients fall back to the default mode for a session
  // that has been running with bypassPermissions all along.
  if (type === 'user' && typeof row.permissionMode === 'string' && isPromptRow(row)) {
    recordPermissionMode(state, row.permissionMode);
  }

  // A session belongs to the directory it was started in. Later rows can
  // carry a different cwd when the agent works in a subdirectory (or another
  // project), so never let the last row re-home the conversation.
  if (!state.cwd && typeof row.cwd === 'string' && row.cwd) state.cwd = row.cwd;

  const message = row.message as Record<string, unknown> | undefined;
  if (!message) return;
  const content = message.content;

  // The compact summary is a synthetic user row. It belongs to the compact
  // boundary above, not to the visible conversation.
  if (type === 'user' && row.isCompactSummary === true) {
    const summary = contentToText(content).trim();
    if (summary) {
      if (state.lastCompact) state.lastCompact.summary = summary;
      else state.pendingCompactSummary = summary;
    }
    return;
  }

  if (type === 'assistant') {
    const modelName = typeof message.model === 'string' ? message.model : '';
    // The CLI's repair row for a turn that had nothing to answer. It is not
    // model output, so it must not render as a reply — the turn stays
    // unanswered until the user says something.
    if (modelName === '<synthetic>' && contentToText(content).trim() === 'No response requested.') {
      return;
    }
    // Synthetic rows are CLI repairs and do not make a command-only
    // transcript a real conversation, nor do they name the session's model.
    if (modelName !== '<synthetic>') {
      state.hasAssistantContent = true;
      state.pulse.turnHadContent = true;
      if (timestamp) state.pulse.lastActivityAt = timestamp;
    }
    if (modelName && modelName !== '<synthetic>') state.model = modelName;
    const usage = message.usage as UsageLike | undefined;
    // Only the newest era is the live context window. Usage from an earlier
    // era — including the rows a compaction kept — would report a stale token
    // total as the current one.
    const preservedUsage =
      (view.lastBoundaryLine !== null && entry.line < view.lastBoundaryLine) ||
      (typeof row.uuid === 'string' && view.zeroUsage.has(row.uuid));
    if (usage && modelName !== '<synthetic>' && !preservedUsage) {
      state.lastUsage = {
        usage,
        timestamp,
        model: modelName || state.model,
      };
    }
    const messageId = typeof message.id === 'string' && message.id ? message.id : null;
    // Fork points need the transcript row uuid, not the Anthropic message id.
    const rowUuid = typeof row.uuid === 'string' && row.uuid ? row.uuid : undefined;
    const blocks: Block[] = [];
    const flushBlocks = () => {
      if (blocks.length === 0) return;
      state.messageCount++;
      if (state.collectItems) {
        if (state.unitsOnly && !state.tailRing) {
          const tail = state.unitTail;
          if (messageId && tail?.kind === 'assistant' && tail.messageId === messageId) {
            // The transcript splits one API message into multiple rows.
            // Merged text blocks continue the first row's item id, timestamp
            // and turn; a placeholder in between changes `unitTail.kind` and
            // breaks the merge just like the old last-item check did.
            const itemId = tail.assistantItemId ?? messageId;
            let blockIndex = tail.assistantTextBlocks ?? 0;
            for (const block of blocks) {
              if (block.kind !== 'text') continue;
              state.unitCollector?.addAssistantText(
                itemId,
                blockIndex,
                tail.turnId,
                tail.timestamp ?? null,
                block.text,
              );
              blockIndex += 1;
            }
            tail.assistantTextBlocks = blockIndex;
            blocks.length = 0;
          } else {
            const id = messageId
              ? state.assistantMessageIds.has(messageId)
                ? `${messageId}:${state.index}`
                : messageId
              : `${String(row.uuid ?? 'assistant')}:${state.index}`;
            if (messageId) state.assistantMessageIds.add(messageId);
            pushItem(state, {
              kind: 'assistant',
              id,
              timestamp,
              blocks: blocks.splice(0),
              ...(messageId ? { messageId } : {}),
              ...(rowUuid ? { chainUuid: rowUuid } : {}),
            });
          }
        } else {
          const last = state.items[state.items.length - 1];
          if (messageId && last?.kind === 'assistant' && last.messageId === messageId) {
            // The transcript splits one API message into multiple rows
            // (thinking / text / tool_use). Keep them as one item so live
            // SDK items and on-disk items share a stable identity.
            touchWeight(state, last);
            if (state.unitsOnly) {
              // Tail ring in index mode: append only the new text units.
              const tail = state.unitTail;
              if (tail?.kind === 'assistant' && tail.messageId === messageId && tail.assistantItemId === last.id) {
                let blockIndex = tail.assistantTextBlocks ?? 0;
                for (const block of blocks) {
                  if (block.kind !== 'text') continue;
                  state.unitCollector?.addAssistantText(
                    last.id,
                    blockIndex,
                    last.turnId,
                    last.timestamp ?? null,
                    block.text,
                  );
                  blockIndex += 1;
                }
                tail.assistantTextBlocks = blockIndex;
              }
            }
            last.blocks.push(...blocks.splice(0));
            if (rowUuid) last.chainUuid = rowUuid;
          } else {
            const id = messageId
              ? state.assistantMessageIds.has(messageId)
                ? `${messageId}:${state.index}`
                : messageId
              : `${String(row.uuid ?? 'assistant')}:${state.index}`;
            if (messageId) state.assistantMessageIds.add(messageId);
            pushItem(state, {
              kind: 'assistant',
              id,
              timestamp,
              blocks: blocks.splice(0),
              ...(messageId ? { messageId } : {}),
              ...(rowUuid ? { chainUuid: rowUuid } : {}),
            });
          }
        }
      } else {
        blocks.length = 0;
      }
      state.index++;
    };
    const noteActivity = (block: Block) => {
      if (modelName === '<synthetic>') return;
      const activity = activityForBlock(block);
      if (activity) state.lastActivity = activity;
    };
    if (typeof content === 'string') {
      if (content.trim()) {
        blocks.push({ kind: 'text', text: content });
        noteActivity(blocks[blocks.length - 1]!);
      }
    } else if (Array.isArray(content)) {
      for (const rawBlock of content) {
        if (!rawBlock || typeof rawBlock !== 'object') continue;
        const block = rawBlock as Record<string, unknown>;
        if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          blocks.push({ kind: 'text', text: block.text });
          noteActivity(blocks[blocks.length - 1]!);
        } else if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.trim()) {
          blocks.push({ kind: 'thinking', text: block.thinking, done: true });
          noteActivity(blocks[blocks.length - 1]!);
        } else if (block.type === 'tool_use') {
          const toolUseId = String(block.id ?? '');
          if (block.name === 'mcp__ccd_turn__update_plan') {
            flushBlocks();
            applyPlan(state, block.input, timestamp, toolUseId || String(row.uuid ?? 'plan'));
            continue;
          }
          if (block.name === 'mcp__ccd_turn__wrap_up') {
            flushBlocks();
            pushWrapUp(state, block.input, timestamp, toolUseId || String(row.uuid ?? 'wrap'));
            continue;
          }
          if (block.name === 'AskUserQuestion') {
            const questions = normalizeQuestions(block.input);
            if (questions.length > 0) {
              flushBlocks();
              const questionItem: Extract<Item, { kind: 'question' }> = {
                kind: 'question',
                id: `${String(row.uuid ?? 'assistant')}:${state.index}`,
                timestamp,
                questions,
                ...(messageId ? { messageId } : {}),
                ...(toolUseId ? { toolUseId } : {}),
              };
              state.questionItems.set(toolUseId, questionItem);
              if (state.collectItems) pushItem(state, questionItem);
              state.messageCount++;
              state.index++;
              continue;
            }
          }
          const tool: Extract<Block, { kind: 'tool' }> = {
            kind: 'tool',
            id: toolUseId || `tool-${state.index}-${blocks.length}`,
            name: String(block.name ?? 'tool'),
            input: block.input ?? {},
            running: false,
          };
          state.toolBlocks.set(tool.id, tool);
          blocks.push(tool);
          noteActivity(tool);
        }
      }
    }
    // A terminal stop reason is the per-message end the CLI also reports via
    // turn_duration; older writers (and Claude Desktop) may only write this.
    const stopReason = typeof message.stop_reason === 'string' ? message.stop_reason : null;
    if (stopReason && TERMINAL_STOP_REASONS.has(stopReason) && modelName !== '<synthetic>') {
      settleTurnEnded(state, true);
    }
    flushBlocks();
    return;
  }

  // user rows: real prompts, slash commands, images or tool results
  const parentId = typeof row.parentUuid === 'string' && row.parentUuid ? row.parentUuid : undefined;
  if (typeof content === 'string') {
    const filtered = stripSessionReferenceContent(content);
    // A stopped turn writes this row in place of a prompt. It is not
    // something the user said: mark the open turn cancelled and keep it out
    // of the transcript.
    if (isInterruptMarker(filtered)) {
      markInterruptedTurn(state, row.interruptedByShutdown === true);
      return;
    }
    const command = parseSlashCommand(filtered);
    if (command) {
      resetTurnPulse(state, timestamp);
      state.messageCount++;
      if (!state.firstUserText) state.firstUserText = command;
      if (isGoalClearCommand(command)) setGoalState(state, null, entry.line);
      if (state.collectItems) {
        const id = String(row.uuid ?? `user-${state.index}`);
        const item: Extract<Item, { kind: 'user' }> = {
          kind: 'user',
          id,
          timestamp,
          text: command,
          ...(parentId ? { parentId } : {}),
        };
        if (/^\/compact(?:\s|$)/.test(command)) {
          enterUserTurn(state, row, id, timestamp);
          pushCompactCommandItem(state, item);
        } else {
          // No `/compact` row will follow; file a waiting marker before this
          // prompt opens its own turn.
          flushPendingCompact(state, false);
          enterUserTurn(state, row, id, timestamp);
          pushItem(state, item);
        }
      }
      state.index++;
      return;
    }
    // A task's wake-up row names the task it settles. It stays out of the
    // conversation, but it is the only end-of-task signal an externally
    // driven session writes. Settled tasks stay in `state.tasks` as history.
    if (filtered.trimStart().startsWith('<task-notification>')) {
      applyTaskNotification(state, filtered, timestamp);
      resetTurnPulse(state, timestamp);
    }
    if (looksLikeInjectedContext(filtered)) {
      if (isWakeUpNotice(filtered) && !filtered.trimStart().startsWith('<task-notification>')) {
        resetTurnPulse(state, timestamp);
      }
      return;
    }
    resetTurnPulse(state, timestamp);
    state.hasRealUserContent = true;
    state.messageCount++;
    if (!state.firstUserText) state.firstUserText = filtered;
    if (state.collectItems) {
      const id = String(row.uuid ?? `user-${state.index}`);
      // A waiting compaction marker belongs above this prompt, not inside the
      // turn it opens.
      flushPendingCompact(state, false);
      enterUserTurn(state, row, id, timestamp);
      pushItem(state, {
        kind: 'user',
        id,
        timestamp,
        text: filtered,
        ...(parentId ? { parentId } : {}),
      });
    }
    state.index++;
    return;
  }

  if (!Array.isArray(content)) return;
  const filteredBlocks = stripSessionReferenceContent(content);
  const texts: string[] = [];
  const images: ImageRef[] = [];
  let hasToolResult = false;
  for (const rawBlock of filteredBlocks) {
    if (!rawBlock || typeof rawBlock !== 'object') continue;
    const block = rawBlock as Record<string, unknown>;
    if (block.type === 'tool_result') {
      hasToolResult = true;
      const toolUseId = String(block.tool_use_id ?? '');
      const questionItem = state.questionItems.get(toolUseId);
      if (questionItem) {
        const parsed = parseQuestionAnswers(contentToText(block.content), questionItem.questions);
        touchWeight(state, questionItem);
        if (parsed.answers) questionItem.answers = parsed.answers;
        if (parsed.annotations) questionItem.annotations = parsed.annotations;
        if (parsed.skipped) questionItem.skipped = true;
        // A denied AskUserQuestion comes back as an error result; the user
        // cancelled or chose "Chat about this" rather than skipping a page.
        if (block.is_error === true) questionItem.rejected = true;
        continue;
      }
      const target = state.toolBlocks.get(toolUseId);
      if (target) {
        touchWeight(state, target);
        if (!state.indexOnly || state.tailRing) target.result = clipMiddle(contentToText(block.content), 20000);
        target.isError = block.is_error === true;
        target.running = false;
        if ((!state.indexOnly || state.tailRing) && Array.isArray(block.content)) {
          const resultImages: ImageRef[] = [];
          for (const part of block.content) {
            if (!part || typeof part !== 'object') continue;
            const imageBlock = part as Record<string, unknown>;
            if (imageBlock.type !== 'image') continue;
            const image = materializeImage(imageBlock);
            if (image) resultImages.push(image);
          }
          if (resultImages.length > 0) target.images = resultImages;
        }
      }
      // File-writing tools carry their patch on the result row; that is the
      // only record of what this turn did after the working tree moves on.
      if (target) {
        // Results can land long after their turn closed (background Bash, a
        // queued MCP call), so attribute them by the row's promptId rather
        // than by whichever turn happens to be current now.
        const resultPromptId = typeof row.promptId === 'string' ? row.promptId : null;
        const owner = (resultPromptId ? state.promptTurns.get(resultPromptId) : undefined) ?? state.turnState.current;
        const name = target.name;
        if (name === 'Bash' || name.startsWith('mcp__')) {
          // Shells and MCP servers can write files with no structured patch.
          // The card stays accurate by marking the list as incomplete.
          if (owner) {
            state.turnOpaque.add(owner.id);
            if (state.turnChanges.get(owner.id)?.size) recomputeTurnChanges(state, owner.id);
          }
        } else if (block.is_error !== true) {
          const change = changeFromToolResult(name, row.toolUseResult);
          if (change) applyTurnChange(state, owner ?? undefined, change);
        }
      }
      // The result, not the call's input, says whether it moved to the
      // background. This also catches Ctrl+B and async Agents whose input has
      // no `run_in_background`.
      if (target) {
        const name = target.name;
        const needsText =
          name === 'TaskStop' ||
          name === 'SendMessage' ||
          name === 'Bash' ||
          name === 'Monitor' ||
          name === 'Task' ||
          name === 'Agent';
        const text = needsText ? contentToText(block.content) : '';
        // The model can stop a background task itself with the CLI's
        // TaskStop tool. That receipt is the only settlement the transcript
        // gets when the task was not launched from this window; without it
        // the row stays "running" forever after a reload.
        if (target.name === 'TaskStop' && block.is_error !== true) {
          const taskId = stoppedTaskId(target.input, text);
          const task = taskId ? state.tasks.get(taskId) : undefined;
          if (task) settleTaskRecord(state, task, 'stopped', timestamp ?? new Date().toISOString());
        }
        // A successful SendMessage starts a new run of an existing agent. The
        // receipt time is what lets a later completion count as a new end.
        if (target.name === 'SendMessage' && block.is_error !== true && timestamp) {
          const input = target.input as Record<string, unknown> | null;
          const to = input && typeof input.to === 'string' ? input.to : null;
          if (to && isResumeAckText(text)) state.taskResumedAt.set(to, timestamp);
        }
        const launched = launchedTask(target.name, text);
        if (launched) {
          const info = taskCallInfo(target.input);
          state.tasks.set(launched.taskId, {
            taskId: launched.taskId,
            taskType: launched.taskType,
            description: info.description,
            status: 'running',
            toolUseId,
            startedAt: timestamp,
            ...(info.command ? { command: info.command } : {}),
            ...(info.subagentType ? { subagentType: info.subagentType } : {}),
          });
          // Only a shell writes a meaningful output file for the exit marker.
          if (launched.taskType === 'local_bash') {
            const output = text.match(TASK_OUTPUT_RE)?.[1]?.replace(/\.$/, '');
            if (output) state.taskOutputs.set(launched.taskId, output);
          }
          // A monitor has no output file of its own here; it names the time
          // it will stop instead.
          if (launched.taskType === 'monitor') {
            const ttl = text.match(TASK_TTL_RE)?.[1];
            if (ttl) {
              const started = timestamp ? Date.parse(timestamp) : Number.NaN;
              const base = Number.isFinite(started) ? started : Date.now();
              state.taskExpiry.set(launched.taskId, base + Number(ttl) * 60_000);
            }
          }
        }
      }
    } else if (block.type === 'text' && typeof block.text === 'string') {
      texts.push(block.text);
    } else if (block.type === 'image' && state.collectItems) {
      const image = materializeImage(block);
      if (image) images.push(image);
    }
  }
  const joined = texts.join('\n').trim();
  if (isInterruptMarker(joined)) {
    markInterruptedTurn(state, row.interruptedByShutdown === true);
    return;
  }
  const command = parseSlashCommand(joined);
  const text = command ?? joined;
  if (command && isGoalClearCommand(command)) setGoalState(state, null, entry.line);
  if (!hasToolResult && (text || images.length > 0)) {
    const realText = looksLikeInjectedContext(text) && !command ? '' : text;
    if (!realText && images.length === 0) {
      if (isWakeUpNotice(text)) resetTurnPulse(state, timestamp);
      return;
    }
    resetTurnPulse(state, timestamp);
    state.hasRealUserContent = true;
    state.messageCount++;
    if (!state.firstUserText) {
      // An image-only message has no text to title the session with. Leave it
      // empty so the interface supplies its own localized placeholder instead
      // of the server baking in a Chinese one.
      state.firstUserText = realText;
    }
    if (state.collectItems) {
      const id = String(row.uuid ?? `user-${state.index}`);
      const item: Extract<Item, { kind: 'user' }> = {
        kind: 'user',
        id,
        timestamp,
        text: realText,
        ...(images.length > 0 ? { images } : {}),
        ...(parentId ? { parentId } : {}),
      };
      if (command && /^\/compact(?:\s|$)/.test(command)) {
        enterUserTurn(state, row, id, timestamp);
        pushCompactCommandItem(state, item);
      } else {
        // No `/compact` row will follow; file a waiting marker before this
        // prompt opens its own turn.
        flushPendingCompact(state, false);
        enterUserTurn(state, row, id, timestamp);
        pushItem(state, item);
      }
    }
    state.index++;
  }
}

/** Turn the accumulated state into the shape the rest of the server expects. */
/**
 * The transcript may not carry a settlement notification (a killed process does
 * not always write one). The task's output file does — its last line is the
 * CLI's exit marker — and a monitor names its own expiry. Mark those tasks
 * settled instead of dropping them: the tasks panel keeps the history.
 *
 * Only a detail read calls this. A summary/index read never needs output-file
 * stats, and must not mutate the cached parse state on behalf of one request.
 */
function pruneSettledTasks(state: ParseState): void {
  const now = Date.now();
  for (const task of state.tasks.values()) {
    if (task.status !== 'running') continue;
    const expiry = state.taskExpiry.get(task.taskId);
    if (expiry !== undefined && now > expiry) {
      settleTaskRecord(state, task, 'completed', new Date(expiry).toISOString());
      continue;
    }
    // An agent's output file is not a command stream; only shell and monitor
    // tasks write the CLI's exit marker.
    if (task.taskType !== 'local_bash' && task.taskType !== 'monitor') continue;
    const file = state.taskOutputs.get(task.taskId);
    if (!file) continue;
    let tail = '';
    let mtimeMs = now;
    try {
      const stat = statSync(file);
      mtimeMs = stat.mtimeMs;
      const size = stat.size;
      const fd = openSync(file, 'r');
      try {
        const length = Math.min(size, 200);
        const buffer = Buffer.alloc(length);
        readSync(fd, buffer, 0, length, Math.max(0, size - length));
        tail = buffer.toString('utf8');
      } finally {
        closeSync(fd);
      }
    } catch {
      // No output file (yet, or any more): nothing to learn from it.
      continue;
    }
    let match: RegExpExecArray | null = null;
    for (const candidate of tail.matchAll(TASK_EXIT_RE)) match = candidate;
    if (!match) continue;
    const endedAt = new Date(mtimeMs).toISOString();
    if (match[1] !== undefined) {
      task.exitCode = Number(match[1]);
      settleTaskRecord(state, task, task.exitCode === 0 ? 'completed' : 'failed', endedAt);
    } else {
      settleTaskRecord(state, task, 'stopped', endedAt);
    }
  }
}

/** Keep the task map bounded; running tasks are never evicted. */
function trimTaskHistory(state: ParseState): void {
  const settled = [...state.tasks.values()]
    .filter((task) => task.status !== 'running')
    .sort((a, b) => (a.endedAt ?? '').localeCompare(b.endedAt ?? ''));
  for (const task of settled.slice(0, Math.max(0, settled.length - 100))) {
    state.tasks.delete(task.taskId);
    state.taskOutputs.delete(task.taskId);
    state.taskExpiry.delete(task.taskId);
  }
}

/** Running first, then settled newest-first; the panel's own order. */
function taskSnapshot(state: ParseState): BackgroundTaskInfo[] | undefined {
  if (state.tasks.size === 0) return undefined;
  const running: BackgroundTaskInfo[] = [];
  const settled: BackgroundTaskInfo[] = [];
  for (const task of state.tasks.values()) {
    (task.status === 'running' ? running : settled).push({ ...task });
  }
  settled.sort((a, b) => (b.endedAt ?? '').localeCompare(a.endedAt ?? ''));
  const tasks = [...running, ...settled.slice(0, 100)];
  return tasks.length > 0 ? tasks : undefined;
}

/**
 * Text of the newest message on the active branch, for the phone's second
 * line. Walking back from the leaf skips tool-only rows and metadata, and it
 * costs only the tail between the leaf and the last row that carried text —
 * the same rows a user would call "the last message".
 */
function latestMessagePreview(view: ResolvedView): string | undefined {
  return latestPreview(view, (row) => row.isAssistant || row.isPrompt);
}

/** The newest assistant reply on the active branch, for completion notifications. */
function latestAssistantPreview(view: ResolvedView): string | undefined {
  return latestPreview(view, (row) => row.isAssistant);
}

function latestPreview(
  view: ResolvedView,
  matches: (row: { isAssistant: boolean; isPrompt: boolean }) => boolean,
): string | undefined {
  let cursor = view.leaf;
  // A corrupt file could make the parent map cyclic; the bound keeps a bad
  // input from hanging the whole server.
  for (let hops = 0; cursor && hops < 200_000; hops += 1) {
    const row = view.rows.get(cursor);
    if (row && !row.isSidechain && matches(row) && row.hasPreview !== false && row.preview) {
      // The list reads like the rendered message, not its Markdown source.
      const text = plainText(row.preview);
      if (text) return truncate(text, 200);
    }
    cursor = view.parents.get(cursor) ?? null;
  }
  // After a compaction the leaf chain can be rewritten and stop reaching a
  // row that carries text; the history still has the last matching row. Only
  // the cleared era is skipped — a message from a branch the user rewound away
  // must not reappear as the list subtitle.
  if (view.cleared) return undefined;
  let best: { line: number; preview: string } | null = null;
  for (const row of view.rows.values()) {
    if (row.isSidechain || !matches(row) || row.hasPreview === false) continue;
    if (!row.preview) continue;
    if (best === null || row.line > best.line) best = { line: row.line, preview: row.preview };
  }
  if (!best) return undefined;
  const text = plainText(best.preview);
  return text ? truncate(text, 200) : undefined;
}

/**
 * The list's "last updated": the latest human prompt, or the creation time
 * when the transcript holds none. mtime is a non-empty fallback only — a
 * resume rewrites `cost-state`/`mode` rows without new conversation content,
 * and those writes must not reorder the sidebar.
 */
function sessionUpdatedAt(state: ParseState, mtimeMs: number): string {
  const fallback = state.createdAt ?? new Date(mtimeMs).toISOString();
  return state.lastPromptAt && state.lastPromptAt > fallback ? state.lastPromptAt : fallback;
}

/**
 * The title the runtime's read-model profile promises: an appended title row
 * wins (with the first prompt as fallback), a first-message runtime never
 * lets a later row rewrite it, and `none` supplies no title at all.
 */
function titleForSource(
  state: { customTitle: string; generatedTitle: string; firstUserText: string },
  source: ReadModelProfile['title']['source'],
): string {
  switch (source) {
    case 'appended-line':
      return state.customTitle || state.generatedTitle || summarizeTitle(state.firstUserText);
    case 'first-user-message':
      return summarizeTitle(state.firstUserText);
    case 'none':
      return '';
  }
}

function finishParse(
  state: ParseState,
  stat: { size: number; mtimeMs: number },
  file: string,
  id: string,
  view: ResolvedView,
  titleSource: ReadModelProfile['title']['source'] = 'appended-line',
  includeAssistantPreview = false,
): ParsedSession {
  const projectPath = state.relocatedCwd || state.cwd || fallbackProjectPath(path.basename(path.dirname(file)));
  if (state.collectItems) {
    pruneSettledTasks(state);
    trimTaskHistory(state);
  }

  // Claude Code only shows the newest recap; older ones remain in the file.
  if ((!state.unitsOnly || state.tailRing) && state.recaps.length > 1) {
    const keep = state.recaps[state.recaps.length - 1]?.id;
    for (let i = state.items.length - 1; i >= 0; i--) {
      const item = state.items[i];
      if (item.kind === 'recap' && item.id !== keep) {
        state.items.splice(i, 1);
        state.tailItems.delete(item);
      }
    }
  }
  const contextDerived = state.lastUsage
    ? contextFromUsage(
        state.lastUsage.usage,
        state.lastUsage.model,
        state.lastUsage.timestamp,
        reportedWindow(state.contextSnapshot, state.lastUsage.model ?? state.model),
      )
    : null;
  const context = laterContext(state.contextSnapshot, contextDerived);
  const preview = latestMessagePreview(view);
  const lastAssistantPreview = includeAssistantPreview ? latestAssistantPreview(view) : undefined;
  // A step describes the open turn only. Once the CLI stamped the end, the
  // list shows the reply preview again — a stale tool name next to a stopped
  // spinner reads as work that is still happening.
  const activity = state.pulse.turnEnded ? null : state.lastActivity;

  const lastTurn = state.turns[state.turns.length - 1];
  const summary: SessionSummary = {
    id,
    projectId: projectIdFor(projectPath),
    projectPath,
    title: titleForSource(state, titleSource),
    createdAt: state.createdAt,
    updatedAt: sessionUpdatedAt(state, stat.mtimeMs),
    messageCount: state.messageCount,
    model: state.model,
    permissionMode: state.permissionMode,
    planBaseMode: state.planBaseMode,
    bypassAvailable: state.bypassAvailable,
    costUsd: state.costUsd,
    size: stat.size,
    goal: state.goal,
    context,
    ...(preview ? { preview } : {}),
    ...(activity ? { activity } : {}),
    ...(state.pulse.turnEnded ? { turnEnded: true } : {}),
    ...(lastTurn ? { lastTurnId: lastTurn.id } : {}),
    ...(view.branches.length > 0 ? { branchCount: view.branches.length } : {}),
  };

  // A turn can be cancelled or run an opaque tool after its last recorded
  // edit; both are facts about the list, so settle them once here.
  for (const turn of state.turns) {
    if (!turn.changes) continue;
    const partial: TurnChangePartial[] = [];
    if (state.turnOpaque.has(turn.id)) partial.push('opaque-tool');
    if (turn.aborted) partial.push('interrupted');
    const previous = turn.changes.partial ?? [];
    if (partial.length !== previous.length || partial.some((item, i) => item !== previous[i])) {
      // Incremental parsing only re-weighs mutated values; this replacement
      // must count like every other one or the cached weight drifts.
      touchWeight(state, turn);
      turn.changes = { ...turn.changes, ...(partial.length > 0 ? { partial } : {}) };
      if (partial.length === 0) delete turn.changes.partial;
    }
  }

  const tasks = taskSnapshot(state);
  let tail: TailParseSection | undefined;
  if (state.tailRing) {
    finalizeTailRing(state.tailRing, state.items, (item) => tailDropItem(state, item));
    const lastTurnId = state.pulse.lastTurnEnd?.turnId ?? lastTurn?.id;
    tail = tailSection(state.items, state.turns, view.branches, state.tailRing, {
      ...(tasks ? { tasks } : {}),
      ...(view.historyTruncated ? { historyTruncated: true } : {}),
      ...(lastTurnId ? { lastTurnId } : {}),
    });
  }
  const liveTasks = liveTaskPulse(state);
  const pulse: TurnPulse = {
    ...state.pulse,
    ...(lastAssistantPreview ? { lastAssistantPreview } : {}),
    ...(liveTasks.length > 0 ? { liveTasks } : {}),
  };
  return {
    summary,
    items: state.items,
    turns: state.turns,
    branches: view.branches,
    pulse,
    ...(tasks ? { tasks } : {}),
    forkAnalysis: forkAnalysisSnapshot(state, view),
    historyTruncated: view.historyTruncated,
    substantive: state.hasRealUserContent || state.hasAssistantContent,
    ...(tail ? { tail } : {}),
  };
}

interface TranscriptCacheEntry {
  file: string;
  id: string;
  includeSidechain: boolean;
  size: number;
  /**
   * Retained size of the parsed objects, in bytes. Source bytes understate it
   * badly (items, turns, tool payloads and the parent map all outlive the
   * text), so the budget is charged against this instead.
   */
  weight: number;
  mtimeMs: number;
  /** Recency stamp shared with the compact cache for LRU eviction. */
  usedAt: number;
  /** Byte position just past the last consumed newline. */
  offset: number;
  /** Whether `offset` sits on a line boundary, so appending can resume there. */
  endsWithNewline: boolean;
  tail: Buffer;
  state: ParseState;
  consumedRows: number;
  /** Lightweight DAG used to re-resolve the view on the next append. */
  graph: ViewGraph;
  /** The resolved view the cached items were built with. */
  view: ResolvedView;
  /** Sparse valid-line checkpoints recorded while scanning. */
  checkpoints: LineCheckpoint[];
}

interface LineCheckpoint {
  line: number;
  offset: number;
}

interface CompactItemRef {
  id: string;
  kind: Item['kind'];
  line: number;
  turnId: string | null;
  /** Assistant API message id (also on a question carved out of that message), kept for live-gap identity alignment. */
  messageId?: string;
  /** AskUserQuestion tool-use id, kept for live-gap identity alignment. */
  toolUseId?: string;
  /** UTF-8 length of JSON.stringify(item), matching sessionPage's itemBytes. */
  jsonBytes: number;
  chunk: number;
  offset: number;
  length: number;
}

/**
 * Over-budget cached form: everything detail/pagination needs to answer from
 * metadata plus item slices compressed by byte range, without retaining the
 * full parsed object graph.
 */
export interface CompactTranscriptEntry {
  file: string;
  id: string;
  includeSidechain: boolean;
  size: number;
  mtimeMs: number;
  snapshot: FdSnapshot;
  weight: number;
  usedAt: number;
  oversized: boolean;
  summary: SessionSummary;
  turns: TurnInfo[];
  branches: Branch[];
  pulse: TurnPulse;
  tasks?: BackgroundTaskInfo[];
  forkAnalysis?: ForkAnalysis;
  historyTruncated: boolean;
  substantive: boolean;
  goal: GoalState | null;
  itemRefs: CompactItemRef[];
  chunks: Buffer[];
  graph: ViewGraph;
  view: ResolvedView;
  toolTurns: Map<string, string>;
  checkpoints: LineCheckpoint[];
  /** Incremental/transform facts retained from the parser state. */
  incremental: {
    consumedRows: number;
    offset: number;
    endsWithNewline: boolean;
    meta: Partial<ParseState>;
  };
}

const transcriptCache = new Map<string, TranscriptCacheEntry>();
const compactCache = new Map<string, CompactTranscriptEntry>();
let TRANSCRIPT_CACHE_LIMIT = 0;
/** Parsed objects only; measured by `weighTranscript`, not by source bytes. */
let TRANSCRIPT_CACHE_BYTES = 0;
/** Additional budget reserved for at most one oversized compact entry. */
let OVERSIZED_COMPACT_BYTES = 0;
let COMPACT_HARD_MAX_BYTES = 64 * 1024 * 1024;
const COMPACT_CHUNK_BYTES = 256 * 1024;
const TAIL_BYTES = 256;
let cacheClock = 0;

function nextCacheClock(): number {
  cacheClock += 1;
  return cacheClock;
}

/**
 * Reconfigure the parse cache budget. The interactive worker calls this once
 * with its share of the shared detail cache budget, so a pool of N workers
 * never holds N × the main-thread budget. Full and compact entries share the
 * same byte budget, entry limit and LRU clock.
 */
export function configureParserCache(options: {
  bytes?: number;
  transcriptEntries?: number;
  detailEntries?: number;
  summaryEntries?: number;
  compactHardMaxBytes?: number;
  oversizedCompactBytes?: number;
}): void {
  if (typeof options.bytes === 'number' && Number.isFinite(options.bytes) && options.bytes >= 0) {
    TRANSCRIPT_CACHE_BYTES = Math.max(0, Math.trunc(options.bytes));
  }
  if (typeof options.transcriptEntries === 'number' && options.transcriptEntries >= 0) {
    TRANSCRIPT_CACHE_LIMIT = Math.max(0, Math.trunc(options.transcriptEntries));
  }
  if (typeof options.detailEntries === 'number' && options.detailEntries >= 0) {
    DETAIL_CACHE_LIMIT = Math.max(0, Math.trunc(options.detailEntries));
  }
  if (typeof options.summaryEntries === 'number' && options.summaryEntries >= 0) {
    SUMMARY_CACHE_LIMIT = Math.max(0, Math.trunc(options.summaryEntries));
  }
  if (typeof options.compactHardMaxBytes === 'number' && options.compactHardMaxBytes >= 0) {
    COMPACT_HARD_MAX_BYTES = Math.max(0, Math.trunc(options.compactHardMaxBytes));
  }
  if (typeof options.oversizedCompactBytes === 'number' && options.oversizedCompactBytes >= 0) {
    OVERSIZED_COMPACT_BYTES = Math.max(0, Math.trunc(options.oversizedCompactBytes));
  }
  trimTranscriptCache();
}

function compactWeightOf(entry: CompactTranscriptEntry): number {
  let total = weighValue(entry.summary) + weighValue(entry.turns) + weighValue(entry.branches);
  total += weighValue(entry.pulse);
  if (entry.tasks) total += weighValue(entry.tasks);
  if (entry.forkAnalysis) total += weighValue(entry.forkAnalysis);
  if (entry.goal) total += weighValue(entry.goal);
  for (const chunk of entry.chunks) total += chunk.length;
  total += entry.itemRefs.length * 64;
  for (const ref of entry.itemRefs) total += ref.id.length * 2 + (ref.turnId?.length ?? 0) * 2;
  total += entry.graph.rows.size * 64 + entry.view.parents.size * 96;
  total += (entry.graph.checkpoints.length + entry.graph.boundaries.length) * 48;
  total += entry.checkpoints.length * 24;
  for (const key of entry.toolTurns.keys()) total += 48 + key.length * 2;
  total += weighValue(entry.incremental.meta);
  return total;
}

function dropDetailForFile(file: string): void {
  for (const [id, entry] of detailCache) {
    if (entry.file === file) detailCache.delete(id);
  }
}

function dropTranscriptFile(file: string): void {
  const removed = transcriptCache.get(file);
  if (removed) {
    transcriptCache.delete(file);
    dropDetailForFile(file);
  }
}

function dropCompactFile(file: string): void {
  compactCache.delete(file);
}

function cacheEntries(): {
  kind: 'full' | 'compact';
  file: string;
  usedAt: number;
  weight: number;
  oversized: boolean;
}[] {
  const entries: { kind: 'full' | 'compact'; file: string; usedAt: number; weight: number; oversized: boolean }[] = [];
  for (const [file, entry] of transcriptCache) {
    entries.push({ kind: 'full', file, usedAt: entry.usedAt, weight: entry.weight, oversized: false });
  }
  for (const [file, entry] of compactCache) {
    entries.push({ kind: 'compact', file, usedAt: entry.usedAt, weight: entry.weight, oversized: entry.oversized });
  }
  return entries;
}

function removeCacheEntry(entry: { kind: 'full' | 'compact'; file: string }): void {
  if (entry.kind === 'full') dropTranscriptFile(entry.file);
  else dropCompactFile(entry.file);
}

function trimTranscriptCache(): void {
  if (TRANSCRIPT_CACHE_LIMIT === 0 || TRANSCRIPT_CACHE_BYTES === 0) {
    for (const file of [...transcriptCache.keys()]) dropTranscriptFile(file);
    compactCache.clear();
    return;
  }
  const limitEvict = (): void => {
    for (;;) {
      const all = cacheEntries();
      if (all.length <= TRANSCRIPT_CACHE_LIMIT) return;
      // An oversized compact entry is kept only while another candidate can
      // go; the total budget below decides if it can stay on its own.
      const protectedEntry = all.find((entry) => entry.kind === 'compact' && entry.oversized);
      const candidates = all.filter((entry) => entry !== protectedEntry).sort((a, b) => a.usedAt - b.usedAt);
      if (candidates.length === 0) {
        if (protectedEntry) removeCacheEntry(protectedEntry);
        return;
      }
      removeCacheEntry(candidates[0]!);
    }
  };
  const budgetEvict = (): void => {
    for (;;) {
      const all = cacheEntries();
      let normalBytes = 0;
      let oversizedBytes = 0;
      let oversizedEntry: (typeof all)[number] | undefined;
      for (const entry of all) {
        if (entry.kind === 'compact' && entry.oversized) {
          oversizedBytes += entry.weight;
          oversizedEntry = entry;
        } else normalBytes += entry.weight;
      }
      const totalCap = TRANSCRIPT_CACHE_BYTES + (oversizedEntry ? OVERSIZED_COMPACT_BYTES : 0);
      if (normalBytes <= TRANSCRIPT_CACHE_BYTES && normalBytes + oversizedBytes <= totalCap) return;
      const candidates = all
        .filter((entry) => !(entry.kind === 'compact' && entry.oversized))
        .sort((a, b) => a.usedAt - b.usedAt);
      if (candidates.length > 0) {
        removeCacheEntry(candidates[0]!);
        continue;
      }
      if (oversizedEntry) removeCacheEntry(oversizedEntry);
      else return;
    }
  };
  limitEvict();
  budgetEvict();
}

/** Drop every cached parse; used when an idle worker releases its memory. */
export function clearParserCache(): void {
  transcriptCache.clear();
  compactCache.clear();
  summaryCache.clear();
  detailCache.clear();
}

/** Aggregate main-thread parser cache weights for the W0 ledger. */
export function parserCacheStats(): {
  transcript: { entries: number; bytes: number; limitEntries: number; limitBytes: number };
  compact: {
    entries: number;
    bytes: number;
    oversized: number;
    limitEntries: number;
    hardMaxBytes: number;
    limitBytes: number;
    oversizedAllowanceBytes: number;
  };
  detail: { entries: number; bytes: number; limitEntries: number };
  summary: { entries: number; limitEntries: number };
} {
  let transcriptBytes = 0;
  for (const entry of transcriptCache.values()) transcriptBytes += entry.weight;
  let compactBytes = 0;
  let oversized = 0;
  for (const entry of compactCache.values()) {
    compactBytes += entry.weight;
    if (entry.oversized) oversized += 1;
  }
  let detailBytes = 0;
  for (const entry of detailCache.values()) detailBytes += entry.weight ?? 0;
  return {
    transcript: {
      entries: transcriptCache.size,
      bytes: transcriptBytes,
      limitEntries: TRANSCRIPT_CACHE_LIMIT,
      limitBytes: TRANSCRIPT_CACHE_BYTES,
    },
    compact: {
      entries: compactCache.size,
      bytes: compactBytes,
      oversized,
      limitEntries: TRANSCRIPT_CACHE_LIMIT,
      hardMaxBytes: COMPACT_HARD_MAX_BYTES,
      limitBytes: TRANSCRIPT_CACHE_BYTES,
      oversizedAllowanceBytes: OVERSIZED_COMPACT_BYTES,
    },
    detail: {
      entries: detailCache.size,
      bytes: detailBytes,
      limitEntries: DETAIL_CACHE_LIMIT,
    },
    summary: {
      entries: summaryCache.size,
      limitEntries: SUMMARY_CACHE_LIMIT,
    },
  };
}

/**
 * Parsed-object weight the transcript cache holds for a file. The incremental
 * path maintains this by delta, so a test can compare it with a full read of
 * the same bytes.
 */
export function __transcriptWeightForTests(file: string): number | null {
  return transcriptCache.get(file)?.weight ?? null;
}

function rememberParsed(
  file: string,
  id: string,
  cacheKey: string,
  parsed: ParsedSession,
  collectItems: boolean,
  weight: number,
): void {
  summaryCache.delete(id);
  summaryCache.set(id, {
    key: cacheKey,
    value: { summary: parsed.summary, substantive: parsed.substantive, pulse: parsed.pulse },
  });
  while (summaryCache.size > SUMMARY_CACHE_LIMIT) {
    const first = summaryCache.keys().next().value;
    if (first === undefined) break;
    summaryCache.delete(first);
  }
  if (!collectItems) return;
  // Detail entries are views over transcript entries; evicting the transcript
  // entry removes its detail view, so the shared bytes are counted once.
  const transcript = transcriptCache.get(file);
  if (!transcript || transcript.state.items !== parsed.items) {
    detailCache.delete(id);
    return;
  }
  detailCache.delete(id);
  detailCache.set(id, { key: cacheKey, file, value: parsed, weight });
  while (detailCache.size > DETAIL_CACHE_LIMIT) {
    const first = detailCache.keys().next().value;
    if (first === undefined) break;
    detailCache.delete(first);
  }
}

export function weighTranscript(state: ParseState, view: ResolvedView, graphRows: number): number {
  let total = 0;
  for (const item of state.items) total += weighValue(item);
  for (const turn of state.turns) total += weighValue(turn);
  // Map entries are two string references plus bucket overhead.
  total += view.parents.size * 96;
  // One lightweight row per uuid; this is what lets an append re-resolve the
  // view without re-reading the whole file.
  total += graphRows * 160;
  total += state.assistantMessageIds.size * 48;
  total += state.toolBlocks.size * 64;
  total += state.questionItems.size * 64;
  // Incremental scan state: seen rows, dedupe state, task records, turn edit
  // accumulators and the recap history retained alongside items.
  total += state.seenUuids.size * 40;
  total += state.internalValues.size * 64;
  total += state.tasks.size * 192;
  total += state.taskOutputs.size * 64;
  total += state.taskResumedAt.size * 64;
  total += state.taskExpiry.size * 32;
  total += state.turnChanges.size * 96;
  total += state.recaps.length * 64;
  total += weighForkState(state);
  return total;
}

function weighForkState(state: ParseState): number {
  let total =
    state.fork.segments.length * 256 +
    state.fork.taskLaunches.length * 96 +
    state.fork.taskRuntime.size * 64 +
    state.fork.rawToolUses.size * 128 +
    state.fork.toolUseToTask.size * 64 +
    state.taskMeta.size * 64;
  for (const segment of state.fork.segments) total += segment.runningTaskIds.size * 32;
  return total;
}

function rememberTranscript(
  file: string,
  id: string,
  stat: { size: number; mtimeMs: number },
  includeSidechain: boolean,
  state: ParseState,
  graph: ViewGraph,
  view: ResolvedView,
  consumedRows: number,
  endsWithNewline: boolean,
  tailBuffer?: Buffer,
  checkpoints: LineCheckpoint[] = [],
): number {
  const weight = weighTranscript(state, view, graph.rows.size) + checkpoints.length * 24;
  dropTranscriptFile(file);
  dropCompactFile(file);
  if (TRANSCRIPT_CACHE_LIMIT <= 0 || TRANSCRIPT_CACHE_BYTES <= 0 || weight > TRANSCRIPT_CACHE_BYTES) {
    trimTranscriptCache();
    return weight;
  }
  transcriptCache.set(file, {
    file,
    id,
    includeSidechain,
    size: stat.size,
    weight,
    mtimeMs: stat.mtimeMs,
    usedAt: nextCacheClock(),
    offset: stat.size,
    endsWithNewline,
    tail: tailBuffer ?? readTail(file, stat.size),
    state,
    consumedRows,
    graph,
    view,
    checkpoints,
  });
  trimTranscriptCache();
  return weight;
}

/** Build the over-budget compact index from a freshly parsed session. */
export function buildCompactEntry(input: {
  file: string;
  id: string;
  includeSidechain: boolean;
  stat: { size: number; mtimeMs: number };
  snapshot: FdSnapshot;
  parsed: ParsedSession;
  state: ParseState;
  graph: ViewGraph;
  view: ResolvedView;
  checkpoints: LineCheckpoint[];
  parsedOffset: number;
  endsWithNewline: boolean;
  consumedRows: number;
}): CompactTranscriptEntry {
  const chunks: Buffer[] = [];
  const itemRefs: CompactItemRef[] = [];
  let rawParts: Buffer[] = [];
  let rawBytes = 0;
  const sealChunk = (): void => {
    if (rawParts.length === 0) return;
    chunks.push(deflateRawSync(Buffer.concat(rawParts)));
    rawParts = [];
    rawBytes = 0;
  };
  for (let i = 0; i < input.parsed.items.length; i += 1) {
    const item = input.parsed.items[i]!;
    const json = JSON.stringify(item);
    const bytes = Buffer.byteLength(json, 'utf8');
    if (rawBytes > 0 && rawBytes + bytes > COMPACT_CHUNK_BYTES) sealChunk();
    const chunk = chunks.length;
    const offset = rawBytes;
    const part = Buffer.from(json, 'utf8');
    rawParts.push(part);
    rawBytes += bytes;
    itemRefs.push({
      id: item.id,
      kind: item.kind,
      line: i,
      turnId: typeof (item as { turnId?: unknown }).turnId === 'string' ? (item as { turnId: string }).turnId : null,
      ...((item.kind === 'assistant' || item.kind === 'question') && item.messageId
        ? { messageId: item.messageId }
        : {}),
      ...(item.kind === 'question' && item.toolUseId ? { toolUseId: item.toolUseId } : {}),
      jsonBytes: bytes,
      chunk,
      offset,
      length: bytes,
    });
    if (rawBytes >= COMPACT_CHUNK_BYTES) sealChunk();
  }
  sealChunk();
  const toolTurns = new Map<string, string>();
  for (const item of input.parsed.items) {
    if (item.kind !== 'assistant' || !item.turnId) continue;
    for (const block of item.blocks) {
      if (block.kind === 'tool') toolTurns.set(block.id, item.turnId);
    }
  }
  const stateMeta: Partial<ParseState> = {
    customTitle: input.state.customTitle,
    generatedTitle: input.state.generatedTitle,
    firstUserText: input.state.firstUserText,
    cwd: input.state.cwd,
    relocatedCwd: input.state.relocatedCwd,
    model: input.state.model,
    permissionMode: input.state.permissionMode,
    planBaseMode: input.state.planBaseMode,
    bypassAvailable: input.state.bypassAvailable,
    costUsd: input.state.costUsd,
    createdAt: input.state.createdAt,
    lastPromptAt: input.state.lastPromptAt,
    messageCount: input.state.messageCount,
    hasRealUserContent: input.state.hasRealUserContent,
    hasAssistantContent: input.state.hasAssistantContent,
    index: input.state.index,
    goal: input.state.goal,
    contextSnapshot: input.state.contextSnapshot,
    lastUsage: input.state.lastUsage,
    lastCompact: input.state.lastCompact,
    pendingCompact: null,
    pendingCompactSummary: null,
    recaps: input.state.recaps,
    plan: input.state.plan,
    planItem: null,
    planItemTurnId: input.state.planItemTurnId,
    pulse: input.state.pulse,
    lastActivity: input.state.lastActivity,
    internalValues: input.state.internalValues,
    turnChanges: input.state.turnChanges,
    turnOpaque: input.state.turnOpaque,
    tasks: input.state.tasks,
  };
  const entry: CompactTranscriptEntry = {
    file: input.file,
    id: input.id,
    includeSidechain: input.includeSidechain,
    size: input.stat.size,
    mtimeMs: input.stat.mtimeMs,
    snapshot: input.snapshot,
    weight: 0,
    usedAt: nextCacheClock(),
    oversized: false,
    summary: input.parsed.summary,
    turns: input.parsed.turns,
    branches: input.parsed.branches,
    pulse: input.parsed.pulse,
    ...(input.parsed.tasks ? { tasks: input.parsed.tasks } : {}),
    ...(input.parsed.forkAnalysis ? { forkAnalysis: input.parsed.forkAnalysis } : {}),
    historyTruncated: input.parsed.historyTruncated === true,
    substantive: input.parsed.substantive,
    goal: input.parsed.summary.goal ?? null,
    itemRefs,
    chunks,
    graph: input.graph,
    view: input.view,
    toolTurns,
    checkpoints: input.checkpoints,
    incremental: {
      consumedRows: input.consumedRows,
      offset: input.parsedOffset,
      endsWithNewline: input.endsWithNewline,
      meta: stateMeta,
    },
  };
  entry.weight = compactWeightOf(entry);
  return entry;
}

/** Cache (or refresh) a compact index under the same budget as full entries. */
function rememberCompact(entry: CompactTranscriptEntry): CompactTranscriptEntry {
  dropTranscriptFile(entry.file);
  dropCompactFile(entry.file);
  const oversized = entry.weight > TRANSCRIPT_CACHE_BYTES;
  const canStoreOversized =
    oversized && OVERSIZED_COMPACT_BYTES > 0 && entry.weight <= TRANSCRIPT_CACHE_BYTES + OVERSIZED_COMPACT_BYTES;
  if (
    TRANSCRIPT_CACHE_LIMIT <= 0 ||
    TRANSCRIPT_CACHE_BYTES <= 0 ||
    entry.weight > COMPACT_HARD_MAX_BYTES ||
    (oversized && !canStoreOversized)
  ) {
    trimTranscriptCache();
    return entry;
  }
  entry.oversized = oversized;
  if (entry.oversized) {
    // At most one oversized compact entry may exist; replace any previous one.
    for (const [file, existing] of compactCache) {
      if (existing.oversized) compactCache.delete(file);
    }
  }
  entry.usedAt = nextCacheClock();
  compactCache.set(entry.file, entry);
  trimTranscriptCache();
  return entry;
}

function statSnapshot(file: string): FdSnapshot | null {
  try {
    const info = statSync(file, { bigint: true });
    return {
      dev: info.dev,
      ino: info.ino,
      nlink: info.nlink,
      size: info.size,
      mtimeNs: info.mtimeNs,
      ctimeNs: info.ctimeNs,
    };
  } catch {
    return null;
  }
}

function compactSnapshotCurrent(entry: CompactTranscriptEntry): boolean {
  const current = statSnapshot(entry.file);
  return current !== null && sameFdSnapshot(entry.snapshot, current);
}

/** Return a cached compact entry whose snapshot still matches, else drop it. */
function findCachedCompact(file: string, includeSidechain: boolean): CompactTranscriptEntry | null {
  const entry = compactCache.get(file);
  if (!entry) return null;
  if (entry.includeSidechain !== includeSidechain) return null;
  if (!compactSnapshotCurrent(entry)) {
    dropCompactFile(file);
    return null;
  }
  entry.usedAt = nextCacheClock();
  return entry;
}

export function __compactEntryForTests(file: string): CompactTranscriptEntry | null {
  return compactCache.get(file) ?? null;
}

export function __compactWeightForTests(file: string): number | null {
  return compactCache.get(file)?.weight ?? null;
}

export function compactItemCount(entry: CompactTranscriptEntry): number {
  return entry.itemRefs.length;
}

export function compactItemRef(entry: CompactTranscriptEntry, index: number): CompactItemRef | null {
  return entry.itemRefs[index] ?? null;
}

export function compactIndexOfId(entry: CompactTranscriptEntry, id: string): number {
  for (let i = 0; i < entry.itemRefs.length; i += 1) {
    if (entry.itemRefs[i]!.id === id) return i;
  }
  return -1;
}

/**
 * Materialize item slices by byte range inside a worker. The file snapshot is
 * verified before inflating; any change throws `TranscriptChangedError` so the
 * caller retries and rebuilds instead of serving stale items.
 */
/**
 * Materialize compact items while inflating each compressed chunk at most once
 * for the materializer's lifetime. A detail request/window reuses one
 * materializer across page trimming and slice materialization.
 */
export interface CompactItemMaterializer {
  itemAt(index: number): Item;
  range(start?: number, end?: number): Item[];
  inflatedChunkCount(): number;
}

export function createCompactItemMaterializer(entry: CompactTranscriptEntry): CompactItemMaterializer {
  const inflated = new Map<number, Buffer>();
  let snapshotVerified = false;
  const verify = (): void => {
    if (snapshotVerified) return;
    if (!compactSnapshotCurrent(entry)) {
      throw new TranscriptChangedError('compact index file snapshot changed');
    }
    snapshotVerified = true;
  };
  const bufferFor = (chunk: number): Buffer => {
    let raw = inflated.get(chunk);
    if (raw) return raw;
    const compressed = entry.chunks[chunk];
    if (!compressed) throw new TranscriptChangedError('compact index chunk missing');
    raw = inflateRawSync(compressed);
    inflated.set(chunk, raw);
    return raw;
  };
  const itemAt = (index: number): Item => {
    verify();
    if (!Number.isInteger(index) || index < 0 || index >= entry.itemRefs.length) {
      throw new TranscriptChangedError('compact index range invalid');
    }
    const ref = entry.itemRefs[index]!;
    const raw = bufferFor(ref.chunk);
    if (ref.offset + ref.length > raw.length) {
      throw new TranscriptChangedError('compact index range invalid');
    }
    return JSON.parse(raw.toString('utf8', ref.offset, ref.offset + ref.length)) as Item;
  };
  const range = (start = 0, end = entry.itemRefs.length): Item[] => {
    verify();
    const from = Math.max(0, Math.min(entry.itemRefs.length, Math.trunc(start)));
    const to = Math.max(from, Math.min(entry.itemRefs.length, Math.trunc(end)));
    if (from >= to) return [];
    const items: Item[] = [];
    for (let i = from; i < to; i += 1) {
      const ref = entry.itemRefs[i]!;
      const raw = bufferFor(ref.chunk);
      if (ref.offset + ref.length > raw.length) {
        throw new TranscriptChangedError('compact index range invalid');
      }
      items.push(JSON.parse(raw.toString('utf8', ref.offset, ref.offset + ref.length)) as Item);
    }
    return items;
  };
  return { itemAt, range, inflatedChunkCount: () => inflated.size };
}

export function materializeCompactItems(entry: CompactTranscriptEntry, start = 0, end = entry.itemRefs.length): Item[] {
  return createCompactItemMaterializer(entry).range(start, end);
}

export function materializeCompactAll(entry: CompactTranscriptEntry): ParsedSession {
  return {
    summary: entry.summary,
    items: materializeCompactItems(entry),
    turns: entry.turns,
    branches: entry.branches,
    pulse: entry.pulse,
    ...(entry.tasks ? { tasks: entry.tasks } : {}),
    ...(entry.forkAnalysis ? { forkAnalysis: entry.forkAnalysis } : {}),
    ...(entry.historyTruncated ? { historyTruncated: true } : {}),
    substantive: entry.substantive,
  };
}

function compactAsParsed(entry: CompactTranscriptEntry): ParseResult {
  return { ...materializeCompactAll(entry), goal: entry.goal };
}

function readTail(file: string, end: number): Buffer {
  const length = Math.min(TAIL_BYTES, end);
  if (length <= 0) return Buffer.alloc(0);
  const buffer = Buffer.allocUnsafe(length);
  const fd = openSync(file, 'r');
  let total = 0;
  try {
    while (total < length) {
      const read = readSync(fd, buffer, total, length - total, end - length + total);
      if (read <= 0) break;
      total += read;
    }
  } finally {
    closeSync(fd);
  }
  // A short tail is still a valid tail; the caller compares lengths.
  return total === length ? buffer : buffer.subarray(0, total);
}

/**
 * Read `[from, size)` after proving the bytes before `from` are unchanged.
 * A transcript is append-only in normal use, but a rewind or a fresh session
 * that reused the id rewrites it — the tail check turns that into a full read
 * instead of a silently corrupted parse.
 */
function readAppended(file: string, from: number, size: number, tail: Buffer): Buffer | null {
  const length = size - from;
  if (length <= 0) return null;
  // An append larger than the incremental budget falls back to the streaming
  // full parse instead of borrowing the whole suffix on the main thread.
  if (length > MAX_INCREMENTAL_APPEND_BYTES) return null;
  const fd = openSync(file, 'r');
  try {
    if (tail.length > 0) {
      const actual = Buffer.allocUnsafe(tail.length);
      const read = readSync(fd, actual, 0, tail.length, from - tail.length);
      if (read !== tail.length || !actual.equals(tail)) return null;
    }
    const buffer = Buffer.allocUnsafe(length);
    let total = 0;
    while (total < length) {
      const read = readSync(fd, buffer, total, length - total, from + total);
      if (read <= 0) break;
      total += read;
    }
    return total === length ? buffer : buffer.subarray(0, total);
  } finally {
    closeSync(fd);
  }
}

function isAncestor(ancestor: string, node: string, parents: Map<string, string | null>): boolean {
  let cursor: string | null = node;
  // A corrupt file could make this cyclic; the bound keeps a bad input from
  // hanging the whole server.
  for (let hops = 0; cursor && hops < 200_000; hops += 1) {
    if (cursor === ancestor) return true;
    cursor = parents.get(cursor) ?? null;
  }
  return false;
}

function tryIncrementalParse(
  file: string,
  id: string,
  stat: { size: number; mtimeMs: number },
  includeSidechain: boolean,
): { parsed: ParsedSession; weight: number } | null {
  const cached = transcriptCache.get(file);
  if (!cached) return null;
  if (cached.includeSidechain !== includeSidechain) return null;
  if (!cached.endsWithNewline) return null;
  if (stat.size <= cached.size) return null;

  const appended = readAppended(file, cached.offset, stat.size, cached.tail);
  if (!appended) return null;
  const text = appended.toString('utf8');
  const lastNewline = text.lastIndexOf('\n');
  if (lastNewline < 0) return null;
  const complete = text.slice(0, lastNewline + 1);
  const consumedBytes = Buffer.byteLength(complete, 'utf8');

  const rows: RowEntry[] = [];
  const appendedCheckpoints: LineCheckpoint[] = [];
  let line = cached.consumedRows;
  let bytePos = cached.offset;
  for (const rawLine of complete.split('\n')) {
    const lineStart = bytePos;
    bytePos += Buffer.byteLength(rawLine, 'utf8') + 1;
    const row = parseValidTranscriptRow(rawLine);
    if (!row) continue;
    if (line % 64 === 0) appendedCheckpoints.push({ line, offset: lineStart });
    rows.push({ row, line, endOffset: bytePos });
    line += 1;
  }
  if (rows.length === 0) return null;
  // A compaction can rewrite branch semantics (and its seam walks backwards
  // through the file), so the cheap path does not apply.
  if (rows.some((entry) => isCompactBoundary(entry.row))) return null;
  // Re-resolve the view on a lightweight copy of the graph. Appending can
  // move the leaf forward (a new turn), but must never switch branches: a
  // rewind or a sibling branch needs the full read to rebuild every item.
  const graph: ViewGraph = {
    rows: cached.graph.rows instanceof CompactViewRows ? cached.graph.rows.clone() : new Map(cached.graph.rows),
    checkpoints: [...cached.graph.checkpoints],
    boundaries: [...cached.graph.boundaries],
  };
  for (const entry of rows) appendViewRow(graph, entry);
  const view = resolveView(graph, { agent: includeSidechain });
  if (!view.leaf) return null;
  // A cached empty view cannot be extended incrementally: rows that were
  // inactive before (metadata, an old turn the new checkpoint promotes) would
  // need to be re-consumed, and the append path only replays the new rows.
  if (!cached.view.leaf) return null;
  if (!isAncestor(cached.view.leaf, view.leaf, view.parents)) {
    return null;
  }
  for (const uuid of cached.view.history) {
    if (!view.history.has(uuid)) return null;
  }
  // The append may only *extend* the displayed history with rows from this
  // append. A checkpoint that promotes an existing row, or D1 picking an older
  // row, changes what the old rows mean and needs a full rebuild.
  const appendedUuids = new Set<string>();
  for (const entry of rows) {
    if (typeof entry.row.uuid === 'string') appendedUuids.add(entry.row.uuid);
  }
  for (const uuid of view.history) {
    if (!cached.view.history.has(uuid) && !appendedUuids.has(uuid)) return null;
  }
  // A child row can be written before its parent (A18). If an existing row's
  // parent arrives in this append, the child may flip from inactive to active
  // without being in the chain — and the append path would not re-consume it.
  for (const row of cached.graph.rows.values()) {
    if (row.parent !== null && appendedUuids.has(row.parent)) return null;
  }

  // `cached.state` is shared with the cache, and consuming mutates it in place.
  // If a row throws halfway through, the state is neither the old transcript
  // nor the new one: drop the entry so the caller rebuilds it in full instead
  // of replaying the same rows on the next request.
  const state = cached.state;
  const itemsBefore = state.items.length;
  const turnsBefore = state.turns.length;
  const messageIdsBefore = state.assistantMessageIds.size;
  const toolBlocksBefore = state.toolBlocks.size;
  const questionItemsBefore = state.questionItems.size;
  const parentsBefore = cached.view.parents.size;
  const graphRowsBefore = cached.graph.rows.size;
  const seenBefore = state.seenUuids.size;
  const internalBefore = state.internalValues.size;
  const tasksBefore = state.tasks.size;
  const taskOutputsBefore = state.taskOutputs.size;
  const taskResumedBefore = state.taskResumedAt.size;
  const taskExpiryBefore = state.taskExpiry.size;
  const turnChangesBefore = state.turnChanges.size;
  const recapsBefore = state.recaps.length;
  const forkWeightBefore = weighForkState(state);
  const addedItems: Item[] = [];
  const addedTurns: TurnInfo[] = [];
  const pending = new Map<object, number>();
  state.pendingWeights = pending;
  let parsed: ParsedSession;
  try {
    for (const entry of rows) consumeEntry(state, entry, view);
    // Weigh before `finishParse`, which drops older recaps and shifts indices.
    for (let i = itemsBefore; i < state.items.length; i += 1) addedItems.push(state.items[i]);
    for (let i = turnsBefore; i < state.turns.length; i += 1) addedTurns.push(state.turns[i]);
    parsed = finishParse(state, stat, file, id, view);
  } catch {
    dropTranscriptFile(file);
    return null;
  } finally {
    state.pendingWeights = null;
  }

  // Only the rows just consumed need weighing. Re-walking the whole transcript
  // would make every append O(history) and give back what this path saves.
  let weight = cached.weight;
  for (const item of addedItems) weight += weighValue(item);
  for (const turn of addedTurns) weight += weighValue(turn);
  // Rows also fill in objects that were already there (a split assistant row,
  // a tool result, question answers, the open turn). Those were weighed once
  // before their first mutation, so the difference is what they now add.
  // Objects this append created are already weighed in full; anything older
  // contributes only its delta. A tool block counts as created here even when
  // it lands inside an older item (the transcript splits one message across
  // rows, so a tool_use can join an item from an earlier append), and its
  // weight already reaches the total through that item's delta — counting its
  // own delta as well would add the result twice.
  const fresh = new Set<object>(addedTurns);
  for (const item of addedItems) fresh.add(item);
  const blocks = [...state.toolBlocks.values()];
  for (let i = toolBlocksBefore; i < blocks.length; i += 1) fresh.add(blocks[i]!);
  for (const [value, before] of pending) {
    if (fresh.has(value)) continue;
    weight += weighValue(value) - before;
  }
  // Per-entry overhead of the index maps, counted the same way `weighTranscript`
  // counts them so an appended transcript weighs what a full read would.
  weight += (view.parents.size - parentsBefore) * 96;
  weight += (graph.rows.size - graphRowsBefore) * 160;
  weight += (state.assistantMessageIds.size - messageIdsBefore) * 48;
  weight += (state.toolBlocks.size - toolBlocksBefore) * 64;
  weight += (state.questionItems.size - questionItemsBefore) * 64;
  weight += (state.seenUuids.size - seenBefore) * 40;
  weight += (state.internalValues.size - internalBefore) * 64;
  weight += (state.tasks.size - tasksBefore) * 192;
  weight += (state.taskOutputs.size - taskOutputsBefore) * 64;
  weight += (state.taskResumedAt.size - taskResumedBefore) * 64;
  weight += (state.taskExpiry.size - taskExpiryBefore) * 32;
  weight += (state.turnChanges.size - turnChangesBefore) * 96;
  weight += (state.recaps.length - recapsBefore) * 64;
  weight += weighForkState(state) - forkWeightBefore;
  const checkpoints = cached.checkpoints.concat(appendedCheckpoints);
  weight += appendedCheckpoints.length * 24;

  const nextOffset = cached.offset + consumedBytes;
  dropTranscriptFile(file);
  // Only keep the incrementally updated full entry when it still fits the
  // budget; an over-budget transcript falls back to a fresh compact rebuild.
  if (TRANSCRIPT_CACHE_LIMIT > 0 && TRANSCRIPT_CACHE_BYTES > 0 && weight <= TRANSCRIPT_CACHE_BYTES) {
    dropCompactFile(file);
    transcriptCache.set(file, {
      ...cached,
      size: stat.size,
      weight,
      mtimeMs: stat.mtimeMs,
      usedAt: nextCacheClock(),
      offset: nextOffset,
      endsWithNewline: true,
      tail: readTail(file, nextOffset),
      state,
      consumedRows: line,
      graph,
      view,
      checkpoints,
    });
  }
  trimTranscriptCache();
  return { parsed, weight };
}

export function parseSessionFile(file: string, id: string, collectItems = true, includeSidechain = false): ParseResult {
  try {
    return parseSessionFileOnce(file, id, collectItems, includeSidechain);
  } catch (error) {
    // A transcript being appended or rewritten while the streaming detail
    // parse runs is retried once from a fresh stat and cache decision; a
    // second failure propagates to the caller.
    if (!(error instanceof TranscriptChangedError)) throw error;
    return parseSessionFileOnce(file, id, collectItems, includeSidechain);
  }
}

function parseSessionFileOnce(file: string, id: string, collectItems: boolean, includeSidechain: boolean): ParseResult {
  const stat = statSync(file);
  const cacheKey = `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}:${includeSidechain ? 'side' : 'main'}`;
  const detail = detailCache.get(id);
  if (collectItems && detail && detail.key === cacheKey) {
    detailCache.delete(id);
    detailCache.set(id, detail);
    const transcript = transcriptCache.get(file);
    if (transcript) transcript.usedAt = nextCacheClock();
    return { ...detail.value, goal: detail.value.summary.goal ?? null };
  }
  const summaryCached = summaryCache.get(id);
  if (!collectItems && summaryCached && summaryCached.key === cacheKey) {
    summaryCache.delete(id);
    summaryCache.set(id, summaryCached);
    const cached = summaryCached.value;
    return {
      summary: cached.summary,
      items: [],
      turns: [],
      branches: [],
      pulse: cached.pulse,
      goal: cached.summary.goal ?? null,
      substantive: cached.substantive,
    };
  }
  const compact = findCachedCompact(file, includeSidechain);
  if (compact) {
    if (!collectItems) {
      return {
        summary: compact.summary,
        items: [],
        turns: [],
        branches: [],
        pulse: compact.pulse,
        goal: compact.goal,
        substantive: compact.substantive,
      };
    }
    return compactAsParsed(compact);
  }

  // The transcript was read before and the file only grew: consume the new
  // rows instead of re-parsing (and re-sending) the whole conversation.
  if (collectItems) {
    const incremental = tryIncrementalParse(file, id, stat, includeSidechain);
    if (incremental) {
      rememberParsed(file, id, cacheKey, incremental.parsed, true, incremental.weight);
      return { ...incremental.parsed, goal: incremental.parsed.summary.goal ?? null };
    }
  }

  const { parsed, weight } = parseFresh(file, id, stat, collectItems, includeSidechain, true, 'appended-line', {
    prefixSnapshot: true,
  });
  rememberParsed(file, id, cacheKey, parsed, collectItems, weight);
  return { ...parsed, goal: parsed.summary.goal ?? null };
}

/** Thrown when an interactive parse observes cancellation at a quota boundary. */
export class CooperativeParseCanceledError extends Error {
  constructor(message = 'parse canceled') {
    super(message);
    this.name = 'CooperativeParseCanceledError';
  }
}

export interface CooperativeParseControl {
  /** Return true when the job was superseded/canceled; checked at chunk boundaries. */
  isCanceled?: () => boolean;
  /** Custom yield between chunks (default setImmediate in the worker). */
  yieldNow?: () => Promise<void>;
  /** Bytes read per chunk before yielding. */
  chunkBytes?: number;
  /** Called with parse progress for accounting/diagnostics. */
  onProgress?: (bytesRead: number) => void;
}

function throwIfCanceled(control: CooperativeParseControl | undefined): void {
  if (control?.isCanceled?.()) throw new CooperativeParseCanceledError();
}

export type CooperativeDetailResult =
  | { kind: 'full'; parsed: ParseResult; weight: number }
  | { kind: 'compact'; compact: CompactTranscriptEntry };

export type ParsePathInfo =
  | { kind: 'unchanged' }
  | { kind: 'compact' }
  | { kind: 'incremental'; fromOffset: number; toOffset: number }
  | { kind: 'full' };

export interface CooperativeParseOptions {
  /** Worker-only: the caller reads `forkAnalysis` (and nothing else). */
  forkAnalysis?: boolean;
  /** Worker-only: report how the parse was served (cache/incremental/full). */
  onParsePath?: (info: ParsePathInfo) => void;
}

/** Compact entry metadata for fork planning without materializing items. */
function compactForkAnalysisParsed(entry: CompactTranscriptEntry): ParseResult {
  return {
    summary: entry.summary,
    items: [],
    turns: entry.turns,
    branches: entry.branches,
    pulse: entry.pulse,
    ...(entry.forkAnalysis ? { forkAnalysis: entry.forkAnalysis } : {}),
    ...(entry.historyTruncated ? { historyTruncated: true } : {}),
    goal: entry.goal,
    substantive: entry.substantive,
  };
}

/**
 * Cooperative async counterpart of {@link parseSessionFile}: uses the same
 * caches and incremental rules, but a cold read streams both passes in bounded
 * chunks and yields to the event loop between chunks, honoring cancellation at
 * each boundary. Detail jobs use `loadCooperativeDetail` so an over-budget
 * transcript can stay as a compact index without materializing every item.
 */
export async function parseSessionFileCooperative(
  file: string,
  id: string,
  collectItems = true,
  includeSidechain = false,
  control: CooperativeParseControl = {},
  options: CooperativeParseOptions = {},
): Promise<ParseResult> {
  throwIfCanceled(control);
  try {
    const result = await loadCooperativeDetailOnce(
      file,
      id,
      collectItems,
      includeSidechain,
      control,
      options.onParsePath,
    );
    if (result.kind === 'full') return result.parsed;
    throwIfCanceled(control);
    return options.forkAnalysis ? compactForkAnalysisParsed(result.compact) : compactAsParsed(result.compact);
  } catch (error) {
    if (!(error instanceof TranscriptChangedError)) throw error;
    throwIfCanceled(control);
    const result = await loadCooperativeDetailOnce(
      file,
      id,
      collectItems,
      includeSidechain,
      control,
      options.onParsePath,
    );
    if (result.kind === 'full') return result.parsed;
    return options.forkAnalysis ? compactForkAnalysisParsed(result.compact) : compactAsParsed(result.compact);
  }
}

/**
 * Load a detail source: either a cached/fresh full parse or a compact index.
 * Compact indexes are verified against the file snapshot on every load; a
 * mismatch drops the entry and rebuilds from the file in the worker.
 */
export async function loadCooperativeDetail(
  file: string,
  id: string,
  includeSidechain = false,
  control: CooperativeParseControl = {},
  collectItems = true,
): Promise<CooperativeDetailResult> {
  throwIfCanceled(control);
  try {
    return await loadCooperativeDetailOnce(file, id, collectItems, includeSidechain, control);
  } catch (error) {
    if (!(error instanceof TranscriptChangedError)) throw error;
    throwIfCanceled(control);
    return loadCooperativeDetailOnce(file, id, collectItems, includeSidechain, control);
  }
}

async function loadCooperativeDetailOnce(
  file: string,
  id: string,
  collectItems: boolean,
  includeSidechain: boolean,
  control: CooperativeParseControl,
  onParsePath?: (info: ParsePathInfo) => void,
): Promise<CooperativeDetailResult> {
  const stat = statSync(file);
  const cacheKey = `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}:${includeSidechain ? 'side' : 'main'}`;
  if (!collectItems) {
    const compact = findCachedCompact(file, includeSidechain);
    if (compact) {
      onParsePath?.({ kind: 'compact' });
      return {
        kind: 'full',
        weight: compact.weight,
        parsed: {
          summary: compact.summary,
          items: [],
          turns: [],
          branches: [],
          pulse: compact.pulse,
          goal: compact.goal,
          substantive: compact.substantive,
        },
      };
    }
    const summaryCached = summaryCache.get(id);
    if (summaryCached && summaryCached.key === cacheKey) {
      summaryCache.delete(id);
      summaryCache.set(id, summaryCached);
      onParsePath?.({ kind: 'unchanged' });
      const cached = summaryCached.value;
      return {
        kind: 'full',
        weight: 0,
        parsed: {
          summary: cached.summary,
          items: [],
          turns: [],
          branches: [],
          pulse: cached.pulse,
          goal: cached.summary.goal ?? null,
          substantive: cached.substantive,
        },
      };
    }
    throwIfCanceled(control);
    const fresh = await parseFreshCooperativeStreamed(file, id, false, includeSidechain, control);
    throwIfCanceled(control);
    onParsePath?.({ kind: 'full' });
    rememberParsed(file, id, cacheKey, fresh.parsed, false, fresh.weight);
    return { kind: 'full', weight: fresh.weight, parsed: { ...fresh.parsed, goal: fresh.parsed.summary.goal ?? null } };
  }
  const detail = detailCache.get(id);
  if (detail && detail.key === cacheKey) {
    detailCache.delete(id);
    detailCache.set(id, detail);
    const transcript = transcriptCache.get(file);
    if (transcript) transcript.usedAt = nextCacheClock();
    onParsePath?.({ kind: 'unchanged' });
    return {
      kind: 'full',
      weight: detail.weight ?? 0,
      parsed: { ...detail.value, goal: detail.value.summary.goal ?? null },
    };
  }
  const compact = findCachedCompact(file, includeSidechain);
  if (compact) {
    onParsePath?.({ kind: 'compact' });
    return { kind: 'compact', compact };
  }
  const fromOffset = transcriptCache.get(file)?.offset ?? 0;
  const incremental = tryIncrementalParse(file, id, stat, includeSidechain);
  if (incremental) {
    throwIfCanceled(control);
    onParsePath?.({ kind: 'incremental', fromOffset, toOffset: stat.size });
    rememberParsed(file, id, cacheKey, incremental.parsed, true, incremental.weight);
    return {
      kind: 'full',
      weight: incremental.weight,
      parsed: { ...incremental.parsed, goal: incremental.parsed.summary.goal ?? null },
    };
  }
  throwIfCanceled(control);
  const fresh = await parseFreshCooperativeStreamed(file, id, true, includeSidechain, control);
  throwIfCanceled(control);
  onParsePath?.({ kind: 'full' });
  const overBudget =
    fresh.weight > TRANSCRIPT_CACHE_BYTES || TRANSCRIPT_CACHE_BYTES <= 0 || TRANSCRIPT_CACHE_LIMIT <= 0;
  if (!overBudget) {
    rememberTranscript(
      file,
      id,
      fresh.parsedStat,
      includeSidechain,
      fresh.state,
      fresh.graph,
      fresh.view,
      fresh.consumedRows,
      fresh.endsWithNewline,
      fresh.tail,
      fresh.checkpoints,
    );
    rememberParsed(file, id, cacheKey, fresh.parsed, true, fresh.weight);
    return {
      kind: 'full',
      weight: fresh.weight,
      parsed: { ...fresh.parsed, goal: fresh.parsed.summary.goal ?? null },
    };
  }
  if (TRANSCRIPT_CACHE_BYTES > 0 && TRANSCRIPT_CACHE_LIMIT > 0) {
    const compactEntry = buildCompactEntry({
      file,
      id,
      includeSidechain,
      stat: fresh.parsedStat,
      snapshot: fresh.snapshot,
      parsed: fresh.parsed,
      state: fresh.state,
      graph: fresh.graph,
      view: fresh.view,
      checkpoints: fresh.checkpoints,
      parsedOffset: fresh.parsedStat.size,
      endsWithNewline: fresh.endsWithNewline,
      consumedRows: fresh.consumedRows,
    });
    rememberCompact(compactEntry);
    rememberParsed(file, id, cacheKey, fresh.parsed, true, fresh.weight);
    return { kind: 'compact', compact: compactEntry };
  }
  rememberParsed(file, id, cacheKey, fresh.parsed, true, fresh.weight);
  return {
    kind: 'full',
    weight: fresh.weight,
    parsed: { ...fresh.parsed, goal: fresh.parsed.summary.goal ?? null },
  };
}

interface CooperativeFreshResult {
  parsed: ParsedSession;
  weight: number;
  state: ParseState;
  graph: ViewGraph;
  view: ResolvedView;
  snapshot: FdSnapshot;
  parsedStat: { size: number; mtimeMs: number };
  consumedRows: number;
  endsWithNewline: boolean;
  tail: Buffer;
  checkpoints: LineCheckpoint[];
}

async function parseFreshCooperativeStreamed(
  file: string,
  id: string,
  collectItems: boolean,
  includeSidechain: boolean,
  control: CooperativeParseControl,
): Promise<CooperativeFreshResult> {
  const fd = openSync(file, 'r');
  try {
    const beforeBig = snapshotFd(fd);
    const beforeNum = fstatSync(fd);
    const size = Number(beforeBig.size);
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new TranscriptChangedError('transcript size is not representable');
    }
    const checkCancel = (): void => throwIfCanceled(control);
    const skipEmptyOrInvalid = parseValidTranscriptRow;
    const streamOptions = {
      fd,
      size,
      maxLineBytes: MAX_INDEX_LINE_BYTES,
      checkCancel,
      // Pause at each chunk boundary so sibling jobs on this worker advance
      // and so a superseded job observes cancellation promptly.
      chunkBytes: control.chunkBytes ?? 128 * 1024,
      yieldNow: control.yieldNow,
      onProgress: control.onProgress,
    };
    const graph: ViewGraph = { rows: new CompactViewRows(), checkpoints: [], boundaries: [] };
    let pass1Rows = 0;
    const pass1 = await streamFdLinesAsync(streamOptions, (text) => {
      const row = skipEmptyOrInvalid(text);
      if (!row) return;
      const line = pass1Rows;
      pass1Rows += 1;
      appendViewRow(graph, { row, line });
    });
    if (pass1.bytesRead !== size) throw new TranscriptChangedError('transcript shortened during first pass');
    betweenPassHook?.(file);
    checkCancel();
    if (!preservesSnapshotPrefix(beforeBig, snapshotFd(fd))) {
      throw new TranscriptChangedError('transcript changed between passes');
    }
    const view = resolveView(graph, { agent: includeSidechain });
    const state = createParseState(collectItems, includeSidechain, false, false);
    let pass2Rows = 0;
    const checkpoints: LineCheckpoint[] = [];
    const pass2 = await streamFdLinesAsync(
      { ...streamOptions, tailBytes: TAIL_BYTES },
      (text, lineBytes, lineStart) => {
        const row = skipEmptyOrInvalid(text);
        if (!row) return;
        const line = pass2Rows;
        pass2Rows += 1;
        if (collectItems && line % 64 === 0) checkpoints.push({ line, offset: lineStart });
        const lineEnd = lineStart + lineBytes;
        consumeEntry(state, { row, line, endOffset: lineEnd + (lineEnd < size ? 1 : 0) }, view);
      },
    );
    if (pass2.bytesRead !== size || pass2Rows !== pass1Rows || pass2.skippedLongLines !== pass1.skippedLongLines) {
      throw new TranscriptChangedError('transcript rows changed between passes');
    }
    checkCancel();
    const afterBig = snapshotFd(fd);
    if (!preservesSnapshotPrefix(beforeBig, afterBig)) {
      throw new TranscriptChangedError('transcript changed during parse');
    }
    const parsedStat = { size, mtimeMs: beforeNum.mtimeMs };
    if (pass1.skippedLongLines > 0) {
      noteSkippedLongLines(pass1.skippedLongLines);
      console.warn('[transcript] 跳过长行', {
        file,
        scope: 'sessionDetail',
        skippedLongLines: pass1.skippedLongLines,
      });
    }
    const parsed = finishParse(state, parsedStat, file, id, view, 'appended-line');
    const weight = collectItems ? weighTranscript(state, view, graph.rows.size) + checkpoints.length * 24 : 0;
    return {
      parsed,
      weight,
      state,
      graph,
      view,
      snapshot: beforeBig,
      parsedStat,
      consumedRows: pass1Rows,
      endsWithNewline: pass2.endsWithNewline,
      tail: pass2.tail,
      checkpoints,
    };
  } finally {
    closeSync(fd);
  }
}

/**
 * A full read with no cache reads. `parseSessionFile` calls this after its
 * caches miss; the read model's worker calls it with `remember = false`,
 * because a worker that retained parsed transcripts would multiply the main
 * process's cache budget by the pool size.
 */
let streamThresholdBytes = STREAM_THRESHOLD_BYTES;
let betweenPassHook: ((file: string) => void) | null = null;

/** Test hook: force or disable the streaming path for a bounded fixture. */
export function __setStreamThresholdForTests(bytes: number | null): void {
  streamThresholdBytes = bytes ?? STREAM_THRESHOLD_BYTES;
}

/** Test hook: run between the two streaming passes to simulate a file race. */
export function __setBetweenPassHookForTests(hook: ((file: string) => void) | null): void {
  betweenPassHook = hook;
}

function parseFresh(
  file: string,
  id: string,
  stat: { size: number; mtimeMs: number },
  collectItems: boolean,
  includeSidechain: boolean,
  remember: boolean,
  titleSource: ReadModelProfile['title']['source'] = 'appended-line',
  options: {
    strictSnapshot?: boolean;
    prefixSnapshot?: boolean;
    unitsOnly?: boolean;
    indexOnly?: boolean;
    assistantPreview?: boolean;
    wantTail?: boolean;
  } = {},
): {
  parsed: ParsedSession;
  weight: number;
  key?: string;
  skippedLongLines?: number;
  units?: SearchUnit[];
  unitsTruncated?: boolean;
  unitsDropped?: number;
} {
  if (stat.size > streamThresholdBytes) {
    return parseFreshStreamed(
      file,
      id,
      collectItems,
      includeSidechain,
      remember,
      titleSource,
      options.strictSnapshot === true,
      options.prefixSnapshot === true,
      options.unitsOnly === true,
      options.indexOnly === true,
      options.assistantPreview === true,
      options.wantTail === true,
    );
  }
  const raw = readFileSync(file, 'utf8');
  // The CLI appends while this runs, so the file can grow between `statSync`
  // and `readFileSync`. `raw` is what was actually parsed: cache its byte
  // length as the offset, or the next append would re-consume the extra rows
  // and duplicate them in the transcript.
  const parsedStat = { size: Buffer.byteLength(raw, 'utf8'), mtimeMs: stat.mtimeMs };

  // Parse once so we can reconstruct the active branch. A transcript can keep
  // rows from an older /rewind or /branch; `last-prompt.leafUuid` points at the
  // current leaf, and only its ancestors (plus rows appended after it) belong
  // to what the CLI shows now.
  const rows: RowEntry[] = [];
  const checkpoints: LineCheckpoint[] = [];
  let bytePos = 0;
  for (const line of raw.split('\n')) {
    const lineStart = bytePos;
    bytePos += Buffer.byteLength(line, 'utf8') + 1;
    const row = parseValidTranscriptRow(line);
    if (!row) continue;
    if (rows.length % 64 === 0) checkpoints.push({ line: rows.length, offset: lineStart });
    rows.push({ row, line: rows.length, endOffset: Math.min(bytePos, parsedStat.size) });
  }

  const graph = buildViewGraph(rows);
  const view = resolveView(graph, { agent: includeSidechain });

  const state = createParseState(
    collectItems,
    includeSidechain,
    options.unitsOnly === true,
    options.indexOnly === true,
    options.wantTail === true,
  );
  for (const entry of rows) {
    consumeEntry(state, entry, view);
  }
  const parsed = finishParse(state, parsedStat, file, id, view, titleSource, options.assistantPreview === true);

  const weight =
    remember && collectItems
      ? rememberTranscript(
          file,
          id,
          parsedStat,
          includeSidechain,
          state,
          graph,
          view,
          rows.length,
          raw.endsWith('\n'),
          undefined,
          checkpoints,
        )
      : 0;
  return { parsed, weight, ...unitFields(state) };
}

function unitFields(state: ParseState): { units?: SearchUnit[]; unitsTruncated?: boolean; unitsDropped?: number } {
  const collected = state.unitCollector?.result();
  if (!collected) return {};
  return {
    units: collected.units,
    ...(collected.truncated ? { unitsTruncated: true } : {}),
    ...(collected.dropped > 0 ? { unitsDropped: collected.dropped } : {}),
  };
}

/**
 * Stream a large transcript in two passes over one open descriptor.
 *
 * Pass 1 builds only the compact view graph; pass 2 consumes every row in
 * file order so metadata branches (`custom-title`, `permission-mode`,
 * `cost-state`, goal attachments) keep their exact semantics. Both passes share
 * the same successful-JSON-parse line counter and the same line cap, so
 * `compact_boundary` / `deletedBefore` comparisons stay aligned. A strict
 * snapshot (the index path) rejects the result if the inode's size or
 * timestamps changed before, between, or after the passes.
 */
function parseFreshStreamed(
  file: string,
  id: string,
  collectItems: boolean,
  includeSidechain: boolean,
  remember: boolean,
  titleSource: ReadModelProfile['title']['source'],
  strictSnapshot: boolean,
  prefixSnapshot: boolean,
  unitsOnly: boolean,
  indexOnly: boolean,
  assistantPreview: boolean,
  wantTail: boolean,
): {
  parsed: ParsedSession;
  weight: number;
  key?: string;
  skippedLongLines?: number;
  units?: SearchUnit[];
  unitsTruncated?: boolean;
  unitsDropped?: number;
} {
  const fd = openSync(file, 'r');
  try {
    const beforeBig = snapshotFd(fd);
    const beforeNum = fstatSync(fd);
    const size = Number(beforeBig.size);
    if (!Number.isSafeInteger(size) || size < 0)
      throw new TranscriptChangedError('transcript size is not representable');
    const snapshotValid = (after: FdSnapshot): boolean => {
      if (strictSnapshot) return sameFdSnapshot(beforeBig, after);
      if (prefixSnapshot) return preservesSnapshotPrefix(beforeBig, after);
      return true;
    };
    const skipEmptyOrInvalid = parseValidTranscriptRow;
    const graph: ViewGraph = { rows: new CompactViewRows(), checkpoints: [], boundaries: [] };
    let pass1Rows = 0;
    const pass1 = streamFdLinesSync({ fd, size, maxLineBytes: MAX_INDEX_LINE_BYTES }, (text) => {
      const row = skipEmptyOrInvalid(text);
      if (!row) return;
      const line = pass1Rows;
      pass1Rows += 1;
      appendViewRow(graph, { row, line });
    });
    if (pass1.bytesRead !== size) throw new TranscriptChangedError('transcript shortened during first pass');
    betweenPassHook?.(file);
    if (!snapshotValid(snapshotFd(fd))) {
      throw new TranscriptChangedError('transcript changed between passes');
    }
    const view = resolveView(graph, { agent: includeSidechain });
    const state = createParseState(collectItems, includeSidechain, unitsOnly, indexOnly, wantTail);
    let pass2Rows = 0;
    const checkpoints: LineCheckpoint[] = [];
    const pass2 = streamFdLinesSync(
      { fd, size, maxLineBytes: MAX_INDEX_LINE_BYTES, tailBytes: TAIL_BYTES },
      (text, lineBytes, lineStart) => {
        const row = skipEmptyOrInvalid(text);
        if (!row) return;
        const line = pass2Rows;
        pass2Rows += 1;
        if (collectItems && line % 64 === 0) checkpoints.push({ line, offset: lineStart });
        const lineEnd = lineStart + lineBytes;
        consumeEntry(state, { row, line, endOffset: lineEnd + (lineEnd < size ? 1 : 0) }, view);
      },
    );
    if (pass2.bytesRead !== size || pass2Rows !== pass1Rows || pass2.skippedLongLines !== pass1.skippedLongLines) {
      throw new TranscriptChangedError('transcript rows changed between passes');
    }
    const afterBig = snapshotFd(fd);
    const afterNum = fstatSync(fd);
    if (!snapshotValid(afterBig)) {
      throw new TranscriptChangedError('transcript changed during parse');
    }
    const parsedStat = { size, mtimeMs: beforeNum.mtimeMs };
    if (!indexOnly && pass1.skippedLongLines > 0) {
      noteSkippedLongLines(pass1.skippedLongLines);
      console.warn('[transcript] 跳过长行', {
        file,
        scope: 'sessionDetail',
        skippedLongLines: pass1.skippedLongLines,
      });
    }
    // Streaming can drop an overlong row before it ever reaches an item; that
    // loss cannot be attributed to a ring eviction and must be rejected even
    // when the ring kept every row it saw.
    if (pass1.skippedLongLines > 0 && state.tailRing) state.tailRing.untrackedTruncation = true;
    const parsed = finishParse(state, parsedStat, file, id, view, titleSource, assistantPreview);
    const weight =
      remember && collectItems
        ? rememberTranscript(
            file,
            id,
            parsedStat,
            includeSidechain,
            state,
            graph,
            view,
            pass1Rows,
            pass2.endsWithNewline,
            pass2.tail,
            checkpoints,
          )
        : 0;
    return {
      parsed,
      weight,
      key: `${afterNum.mtimeMs}:${afterNum.size}`,
      skippedLongLines: pass1.skippedLongLines,
      ...unitFields(state),
    };
  } finally {
    closeSync(fd);
  }
}

/**
 * What the read model needs from one file: the summary every list query uses,
 * and (for a visible project) the text units search reads. No cache is touched
 * in either direction — the caller owns the projection.
 */
export interface IndexParseResult {
  summary: SessionSummary;
  substantive: boolean;
  units: SearchUnit[] | null;
  /** Turn boundary for the external-turn tracker; no wire cost. */
  pulse: SessionPulse;
  /**
   * The file is a subagent thread, not a session: the read model must not
   * list it. A backend whose subagents live in their own files sets this.
   */
  subagent?: boolean;
  /**
   * `${mtimeMs}:${size}` of the descriptor snapshot the result was parsed
   * from. The read model records this key instead of the scan's older stat.
   */
  key?: string;
  /** Overlong lines skipped while streaming this transcript. */
  skippedLongLines?: number;
  /** A bounded read dropped middle rows (Codex rollout/history prefix). */
  historyTruncated?: boolean;
  /** Search units exceeded the per-session cap and the middle was dropped. */
  unitsTruncated?: boolean;
  /** Number of search units not retained because of the caps. */
  unitsDropped?: number;
  /** Bounded newest-item ring emitted when the caller set wantTail. */
  tail?: TailParseSection;
  /** Filesystem identity captured by the worker alongside the parse. */
  fileIdentity?: string;
  /** Subagent directory digest captured by the worker alongside the parse. */
  subagentsDigest?: string;
  /** Recorded turn-duration digest captured by the worker alongside the parse. */
  turnDurationsDigest?: string;
}

/**
 * Readable transcript that cannot become a session (for example a legacy
 * rollout without a session header). The read model remembers the bytes as
 * ignored instead of retrying the same deterministic non-result.
 */
export interface IndexIgnoredResult {
  ignored: true;
  key?: string;
  /** Filesystem identity captured by the worker alongside the outcome. */
  fileIdentity?: string;
  subagentsDigest?: string;
  turnDurationsDigest?: string;
}

/** The worker observed that the transcript no longer exists. */
export interface IndexMissingResult {
  missing: true;
}

export type IndexParseOutcome = IndexParseResult | IndexIgnoredResult;
export type IndexPoolOutcome = IndexParseOutcome | IndexMissingResult;

function rowsFromTranscriptText(text: string): { rows: RowEntry[]; bytes: number } {
  const rows: RowEntry[] = [];
  let bytePos = 0;
  for (const line of text.split('\n')) {
    const lineStart = bytePos;
    const lineBytes = Buffer.byteLength(line, 'utf8');
    bytePos += lineBytes + 1;
    const row = parseValidTranscriptRow(line);
    if (!row) continue;
    rows.push({ row, line: rows.length, endOffset: Math.min(bytePos, lineStart + lineBytes) });
  }
  return { rows, bytes: bytePos };
}

function parseTailFromRows(
  rows: readonly RowEntry[],
  view: ResolvedView,
  file: string,
  id: string,
  bytes: number,
  truncated: boolean,
  startIndex = 0,
): ParsedSession {
  const state = createParseState(true, false, false, true, true);
  if (truncated) state.tailRing!.dropped = true;
  for (let i = startIndex; i < rows.length; i += 1) consumeEntry(state, rows[i]!, view);
  return finishParse(state, { size: bytes, mtimeMs: Date.now() }, file, id, view, 'appended-line', false);
}

function hasUnpairedToolResults(rows: readonly RowEntry[]): boolean {
  const uses = new Set<string>();
  const results: string[] = [];
  for (const entry of rows) {
    const row = entry.row;
    const message = row.message as Record<string, unknown> | undefined;
    const content = message?.content;
    if (!Array.isArray(content)) continue;
    for (const raw of content) {
      if (!raw || typeof raw !== 'object') continue;
      const block = raw as Record<string, unknown>;
      if (row.type === 'assistant' && block.type === 'tool_use' && typeof block.id === 'string') {
        uses.add(block.id);
      } else if (row.type === 'user' && block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
        results.push(block.tool_use_id);
      }
    }
  }
  return results.some((id) => !uses.has(id));
}

/**
 * Bounded newest-tail read for one Claude transcript. A small file is parsed
 * exactly like an index pass. For a larger file only the last 4 MiB are read
 * and the result is certified only when no compaction seam, missing checkpoint
 * target, unpaired tool result or insufficient visible horizon can make the
 * tail window differ from a full parse; anything else falls back to the full
 * worker instead of returning truncated content.
 */
export function parseClaudeBoundedTail(file: string, id: string, maxBytes = TAIL_READ_MAX_BYTES): BoundedTailResult {
  const outcome = readBoundedTailText(file, maxBytes);
  if (!outcome.ok) {
    return {
      ok: false,
      reason: outcome.reason === 'missing' ? 'missing' : outcome.reason === 'changed' ? 'changed' : 'unreadable',
      ...(outcome.fileIdentity ? { fileIdentity: outcome.fileIdentity } : {}),
    };
  }
  const read = outcome.read;
  const { rows, bytes } = rowsFromTranscriptText(read.text);
  if (!read.truncated) {
    const graph = buildViewGraph(rows);
    const view = resolveView(graph, { agent: false });
    const parsed = parseTailFromRows(rows, view, file, id, bytes, false);
    if (!parsed.tail) {
      return {
        ok: false,
        reason: 'uncertified',
        detail: 'no-tail',
        fileIdentity: read.fileIdentity,
        bytesRead: read.bytesRead,
      };
    }
    return {
      ok: true,
      tail: parsed.tail,
      metadataIncomplete: false,
      fileIdentity: read.fileIdentity,
      bytesRead: read.bytesRead,
      startOffset: 0,
      truncated: false,
    };
  }
  const graph = buildViewGraph(rows);
  if (graph.boundaries.length > 0) {
    return {
      ok: false,
      reason: 'uncertified',
      detail: 'compaction-seam',
      fileIdentity: read.fileIdentity,
      bytesRead: read.bytesRead,
    };
  }
  const checkpoint = graph.checkpoints[graph.checkpoints.length - 1];
  if (!checkpoint || checkpoint.leafUuid === null || !graph.rows.has(checkpoint.leafUuid)) {
    return {
      ok: false,
      reason: 'uncertified',
      detail: 'checkpoint-outside-window',
      fileIdentity: read.fileIdentity,
      bytesRead: read.bytesRead,
    };
  }
  const view = resolveView(graph, { agent: false });
  if (!view.leaf || view.cleared) {
    return {
      ok: false,
      reason: 'uncertified',
      detail: 'no-active-leaf',
      fileIdentity: read.fileIdentity,
      bytesRead: read.bytesRead,
    };
  }
  let startIndex = -1;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!.row;
    if (!isTurnOpeningRow(row) || row.isSidechain === true) continue;
    const uuid = typeof row.uuid === 'string' ? row.uuid : null;
    if (!uuid || (!view.chain.has(uuid) && !view.history.has(uuid))) continue;
    startIndex = i;
    break;
  }
  if (startIndex < 0) {
    return {
      ok: false,
      reason: 'uncertified',
      detail: 'no-prompt-start',
      fileIdentity: read.fileIdentity,
      bytesRead: read.bytesRead,
    };
  }
  // The first active prompt row must be a turn opening, not a steered/queued
  // row continuing a turn whose opening lies outside the suffix. Missing or
  // empty promptId is the legacy opening shape (enterUserTurn opens a turn);
  // a non-empty promptId names its own opening row by uuid.
  const startRow = rows[startIndex]!.row;
  const startPromptId =
    typeof startRow.promptId === 'string' && startRow.promptId.length > 0 ? startRow.promptId : null;
  const startUuid = typeof startRow.uuid === 'string' && startRow.uuid ? startRow.uuid : null;
  if (startPromptId !== null && startPromptId !== startUuid) {
    return {
      ok: false,
      reason: 'uncertified',
      detail: 'prompt-start-unproven',
      fileIdentity: read.fileIdentity,
      bytesRead: read.bytesRead,
    };
  }
  if (hasUnpairedToolResults(rows.slice(startIndex))) {
    return {
      ok: false,
      reason: 'uncertified',
      detail: 'tool-pairing',
      fileIdentity: read.fileIdentity,
      bytesRead: read.bytesRead,
    };
  }
  const parsed = parseTailFromRows(rows, view, file, id, bytes, true, startIndex);
  if (!parsed.tail) {
    return {
      ok: false,
      reason: 'uncertified',
      detail: 'no-tail',
      fileIdentity: read.fileIdentity,
      bytesRead: read.bytesRead,
    };
  }
  return {
    ok: true,
    tail: parsed.tail,
    metadataIncomplete: true,
    fileIdentity: read.fileIdentity,
    bytesRead: read.bytesRead,
    startOffset: read.startOffset,
    truncated: true,
  };
}

export function parseForIndex(
  file: string,
  id: string,
  collectText: boolean,
  includeSidechain = false,
  titleSource: ReadModelProfile['title']['source'] = 'appended-line',
  assistantPreview = false,
  wantTail = false,
): IndexParseResult {
  const stat = statSync(file);
  const { parsed, key, skippedLongLines, units, unitsTruncated, unitsDropped } = parseFresh(
    file,
    id,
    stat,
    collectText,
    includeSidechain,
    false,
    titleSource,
    { strictSnapshot: true, unitsOnly: collectText, indexOnly: true, assistantPreview, wantTail },
  );
  return {
    summary: parsed.summary,
    substantive: parsed.substantive,
    units: collectText ? (units ?? []) : null,
    pulse: { ...parsed.pulse, messageCount: parsed.summary.messageCount },
    ...(key ? { key } : {}),
    ...(skippedLongLines ? { skippedLongLines } : {}),
    ...(unitsTruncated ? { unitsTruncated: true } : {}),
    ...(unitsDropped ? { unitsDropped } : {}),
    ...(parsed.tail ? { tail: parsed.tail } : {}),
  };
}

/** Whether the transcript root can be listed at all. A missing/unreadable root
 * is not an empty corpus: callers must skip deletion passes in that case. */
export function sessionsRootReadable(): boolean {
  try {
    readdirSync(CLAUDE_PROJECTS_DIR);
    return true;
  } catch {
    return false;
  }
}

interface SessionScan {
  files: { file: string; id: string; mtimeMs: number; size: number }[];
  /** Every physical copy seen, including the ones superseded by a newer copy. */
  allFiles: { file: string; id: string; mtimeMs: number; size: number }[];
  /** Project directories that exist but could not be listed. */
  unreadableDirs: Set<string>;
}

/**
 * Enumerate transcripts and report which project directories could not be
 * read. A directory that fails `readdir` is not empty: callers must not delete
 * the sessions it holds just because they are missing from this scan.
 */
export function sessionScan(): SessionScan {
  const unreadableDirs = new Set<string>();
  if (!existsSync(CLAUDE_PROJECTS_DIR)) return { files: [], allFiles: [], unreadableDirs };
  let dirs: Dirent[] | null = null;
  try {
    dirs = readdirSync(CLAUDE_PROJECTS_DIR, { withFileTypes: true });
  } catch {
    unreadableDirs.add(CLAUDE_PROJECTS_DIR);
    return { files: [], allFiles: [], unreadableDirs };
  }
  const out: { file: string; id: string; mtimeMs: number; size: number }[] = [];
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue;
    const dirPath = path.join(CLAUDE_PROJECTS_DIR, dir.name);
    let files: string[] = [];
    try {
      files = readdirSync(dirPath).filter((f) => f.endsWith('.jsonl'));
    } catch {
      unreadableDirs.add(dirPath);
      continue;
    }
    for (const file of files) {
      const full = path.join(dirPath, file);
      let mtimeMs = 0;
      let size = 0;
      try {
        const stat = statSync(full);
        mtimeMs = stat.mtimeMs;
        size = stat.size;
      } catch {
        continue;
      }
      out.push({ file: full, id: file.slice(0, -'.jsonl'.length), mtimeMs, size });
    }
  }
  // Claude Code treats the id as the identity; keep the newest physical copy
  // when a project was moved or copied.
  const byId = new Map<string, { file: string; id: string; mtimeMs: number; size: number }>();
  for (const entry of out) {
    const current = byId.get(entry.id);
    if (!current || entry.mtimeMs > current.mtimeMs) byId.set(entry.id, entry);
  }
  return { files: [...byId.values()], allFiles: out, unreadableDirs };
}

/** The physical file for a session id, without parsing anything. */
export function findSessionFile(id: string): string | null {
  const indexed = currentIndexedFile(id, 'claude-code');
  if (indexed) return indexed.file;
  if (id) void requestSessionProbe(id, 'claude-code', { reason: 'find-session-file', throttle: true });
  return null;
}

/**
 * A user row that opens a turn: a reader prompt or an idle peer message.
 * Queued peer messages ride in the attachment lane and never reach here.
 */
export function isTurnOpeningRow(row: Record<string, unknown>): boolean {
  if (row.type !== 'user' || row.isCompactSummary === true) return false;
  if (isPromptRow(row)) return true;
  if (row.isSidechain === true) return false;
  return readPeerUserRow(row) !== null;
}

/** A real prompt starts a new turn; tool results and metadata rows do not. */
export function isPromptRow(row: Record<string, unknown>): boolean {
  if (row.type !== 'user') return false;
  if (row.isMeta === true || row.isCompactSummary === true) return false;
  if (isPeerRow(row)) return false;
  const message = row.message as Record<string, unknown> | undefined;
  const content = message?.content;
  if (typeof content === 'string') {
    const filtered = stripSessionReferenceContext(content);
    if (!filtered.trim()) return false;
    // A slash command is a prompt the reader typed, in either row order; it
    // feeds the list's last-prompt clock just like a plain message.
    return parseSlashCommand(filtered) !== null || !looksLikeInjectedContext(filtered);
  }
  if (!Array.isArray(content)) return false;
  let hasToolResult = false;
  let hasPrompt = false;
  for (const rawBlock of content) {
    if (!rawBlock || typeof rawBlock !== 'object') continue;
    const block = rawBlock as Record<string, unknown>;
    if (block.type === 'tool_result') hasToolResult = true;
    else if (block.type === 'image') hasPrompt = true;
    else if (
      block.type === 'text' &&
      typeof block.text === 'string' &&
      stripSessionReferenceContext(block.text).trim()
    ) {
      hasPrompt = true;
    }
  }
  return !hasToolResult && hasPrompt;
}

export interface GoalTranscriptRead {
  goal: GoalState | null;
  /** 1-based valid row number of the last executed goal assignment; 0 if none. */
  revision: number;
  /** Cache generation; changes when the file/cache is rebuilt, kept on LRU reload. */
  generation: number;
  /** `${mtimeMs}:${size}` of the snapshot this answer came from. */
  version: string;
}

interface GoalScanState {
  goal: GoalState | null;
  goalRevision: number;
  seenUuids: Set<string>;
}

/**
 * Apply the goal-relevant effects of one row without building transcript
 * items. Mirrors `consumeEntry`'s active-row dedupe, attachment handling and
 * user `/goal clear` rule so the lightweight cache agrees with a full parse.
 */
function consumeGoalEntry(state: GoalScanState, entry: RowEntry, view: ResolvedView): void {
  const row = entry.row;
  const type = row.type as string | undefined;
  const active = isActiveRow(entry, view);
  if (active && typeof row.uuid === 'string') {
    if (state.seenUuids.has(row.uuid)) return;
    state.seenUuids.add(row.uuid);
  }
  if (type === 'attachment') {
    const attachment = row.attachment as Record<string, unknown> | undefined;
    if (!attachment) return;
    const nextGoal = readGoalStatus(attachment);
    if (nextGoal) {
      if (nextGoal.cleared) setGoalState(state, null, entry.line);
      else setGoalState(state, nextGoal.goal, entry.line);
      return;
    }
    return;
  }
  if (type !== 'user') return;
  if (!active) return;
  if (row.isSidechain === true) return;
  if (row.isMeta === true) return;
  if (row.isCompactSummary === true) return;
  const message = row.message as Record<string, unknown> | undefined;
  if (!message) return;
  const content = message.content;
  if (typeof content === 'string') {
    if (isInterruptMarker(content)) return;
    const command = parseSlashCommand(content);
    if (command && isGoalClearCommand(command)) setGoalState(state, null, entry.line);
    return;
  }
  if (!Array.isArray(content)) return;
  const texts: string[] = [];
  for (const rawBlock of content) {
    if (!rawBlock || typeof rawBlock !== 'object') continue;
    const block = rawBlock as Record<string, unknown>;
    if (block.type === 'text' && typeof block.text === 'string') texts.push(block.text);
  }
  const joined = texts.join('\n').trim();
  if (isInterruptMarker(joined)) return;
  const command = parseSlashCommand(joined);
  if (command && isGoalClearCommand(command)) setGoalState(state, null, entry.line);
}

interface GoalCacheEntry extends GoalScanState {
  id: string;
  file: string;
  dev: bigint;
  ino: bigint;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  version: string;
  /** Byte offset after the last complete line processed. */
  offset: number;
  /** Last bytes before `offset`, for append prefix verification. */
  tail: Buffer;
  /** First bytes of the processed prefix, to catch a rewritten file head. */
  head: Buffer;
  /** Unprocessed trailing line bytes `[offset, size)`; empty when at a boundary. */
  partial: Buffer;
  /** The trailing partial line already exceeded the parser's line cap. */
  skipping: boolean;
  /** First bytes of the partial line, for prefix verification when large. */
  partialHead: Buffer;
  rows: number;
  /** Rolling digest over processed complete line bytes (excluding skipped long lines). */
  digest: number;
  graph: ViewGraph;
  view: ResolvedView;
  generation: number;
  weight: number;
}

const GOAL_CACHE_LIMIT = 16;
const GOAL_CACHE_BYTES = 16 * 1024 * 1024;
const GOAL_TAIL_BYTES = 256;
const GOAL_PARTIAL_HEAD_BYTES = 256;
const GOAL_DIGEST_SEED = 0x811c9dc5;

interface GoalGenerationInfo {
  generation: number;
  evicted?: {
    file: string;
    dev: bigint;
    ino: bigint;
    rows: number;
    offset: number;
    digest: number;
  };
}

function hashGoalBytes(hash: number, bytes: Uint8Array): number {
  let next = hash;
  for (let index = 0; index < bytes.length; index += 1) {
    next ^= bytes[index]!;
    next = Math.imul(next, 0x01000193) >>> 0;
  }
  return next;
}

function hashGoalLine(hash: number, text: string): number {
  return hashGoalBytes(hash, Buffer.from(`${text}\n`, 'utf8'));
}

const goalCache = new Map<string, GoalCacheEntry>();
const goalGenerationInfo = new Map<string, GoalGenerationInfo>();
let goalGenerationCounter = 0;

/** Test counters for the goal cache path. */
export const __goalCacheStats = { fullBuilds: 0, increments: 0 };

function bumpGoalGeneration(id: string): number {
  const generation = ++goalGenerationCounter;
  goalGenerationInfo.set(id, { generation });
  return generation;
}

function goalEntryWeight(entry: {
  partial: Buffer;
  seenUuids: Set<string>;
  graph: ViewGraph;
  view: ResolvedView;
}): number {
  return (
    entry.partial.length + entry.seenUuids.size * 48 + entry.graph.rows.size * 160 + entry.view.history.size * 64 + 4096
  );
}

function evictGoalCacheEntry(id: string, entry: GoalCacheEntry): void {
  goalCache.delete(id);
  goalGenerationInfo.set(id, {
    generation: entry.generation,
    evicted: {
      file: entry.file,
      dev: entry.dev,
      ino: entry.ino,
      rows: entry.rows,
      offset: entry.offset,
      digest: entry.digest,
    },
  });
}

function trimGoalCache(): void {
  let total = 0;
  for (const entry of goalCache.values()) total += entry.weight;
  while (goalCache.size > GOAL_CACHE_LIMIT || (total > GOAL_CACHE_BYTES && goalCache.size > 1)) {
    const first = goalCache.entries().next().value as [string, GoalCacheEntry] | undefined;
    if (!first) break;
    total -= first[1].weight;
    evictGoalCacheEntry(first[0], first[1]);
  }
}

export function invalidateGoalCache(id: string): void {
  const existed = goalCache.delete(id) || goalGenerationInfo.has(id);
  if (existed) bumpGoalGeneration(id);
}

/**
 * Drop cached goal views on idle memory reclaim. Generation identity and the
 * verified prefix summary are kept, so an unchanged transcript rebuilds the
 * same generation while a rewritten one still gets a new one.
 */
export function clearGoalCache(): void {
  for (const [id, entry] of goalCache) {
    goalGenerationInfo.set(id, {
      generation: entry.generation,
      evicted: {
        file: entry.file,
        dev: entry.dev,
        ino: entry.ino,
        rows: entry.rows,
        offset: entry.offset,
        digest: entry.digest,
      },
    });
  }
  goalCache.clear();
}

function readRange(fd: number, start: number, length: number): Buffer {
  if (length <= 0) return Buffer.alloc(0);
  const buffer = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const read = readSync(fd, buffer, total, length - total, start + total);
    if (read <= 0) throw new TranscriptChangedError('transcript ended before expected length');
    total += read;
  }
  return buffer;
}

function findLastNewlineOffset(fd: number, size: number): number {
  if (size <= 0) return 0;
  const chunkSize = 64 * 1024;
  let position = size;
  while (position > 0) {
    const length = Math.min(chunkSize, position);
    const chunk = readRange(fd, position - length, length);
    const index = chunk.lastIndexOf(0x0a);
    if (index >= 0) return position - length + index + 1;
    position -= length;
  }
  return 0;
}

function parseGoalRow(text: string): Record<string, unknown> | null {
  if (!text.trim()) return null;
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function goalReadOf(entry: GoalCacheEntry): GoalTranscriptRead {
  return {
    goal: entry.goal,
    revision: entry.goalRevision,
    generation: entry.generation,
    version: entry.version,
  };
}

function buildGoalCacheFull(id: string, file: string): GoalCacheEntry | undefined {
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch {
    if (goalCache.delete(id) || goalGenerationInfo.has(id)) {
      goalGenerationInfo.set(id, { generation: ++goalGenerationCounter });
    }
    return undefined;
  }
  try {
    const beforeBig = snapshotFd(fd);
    const beforeNum = fstatSync(fd);
    const size = Number(beforeBig.size);
    if (!Number.isSafeInteger(size) || size < 0) return undefined;
    const complete = findLastNewlineOffset(fd, size);
    const graph: ViewGraph = { rows: new CompactViewRows(), checkpoints: [], boundaries: [] };
    let pass1Rows = 0;
    const pass1 = streamFdLinesSync({ fd, size: complete, maxLineBytes: MAX_INDEX_LINE_BYTES }, (text) => {
      const row = parseGoalRow(text);
      if (!row) return;
      const line = pass1Rows;
      pass1Rows += 1;
      appendViewRow(graph, { row, line });
    });
    if (pass1.bytesRead !== complete) throw new TranscriptChangedError('transcript shortened during goal first pass');
    const view = resolveView(graph, { agent: false });
    const state: GoalScanState = { goal: null, goalRevision: 0, seenUuids: new Set() };
    let pass2Rows = 0;
    let digest = GOAL_DIGEST_SEED;
    let position = 0;
    const info = goalGenerationInfo.get(id);
    const evicted = info?.evicted;
    let prefixDigest: number | null = null;
    let prefixRows = -1;
    if (evicted && evicted.offset === 0) {
      prefixDigest = digest;
      prefixRows = 0;
    }
    const pass2 = streamFdLinesSync(
      { fd, size: complete, maxLineBytes: MAX_INDEX_LINE_BYTES, tailBytes: GOAL_TAIL_BYTES },
      (text, lineBytes) => {
        digest = hashGoalLine(digest, text);
        position += lineBytes + 1;
        const row = parseGoalRow(text);
        if (row) {
          const line = pass2Rows;
          pass2Rows += 1;
          consumeGoalEntry(state, { row, line }, view);
        }
        if (evicted && position === evicted.offset) {
          prefixDigest = digest;
          prefixRows = pass2Rows;
        }
      },
    );
    if (pass2.bytesRead !== complete || pass2Rows !== pass1Rows || pass2.skippedLongLines !== pass1.skippedLongLines) {
      throw new TranscriptChangedError('transcript rows changed during goal parse');
    }
    if (!preservesSnapshotPrefix(beforeBig, snapshotFd(fd))) {
      throw new TranscriptChangedError('transcript changed during goal parse');
    }
    let partial: Buffer = Buffer.alloc(0);
    let skipping = false;
    const tailLength = size - complete;
    if (tailLength > MAX_INDEX_LINE_BYTES) {
      skipping = true;
    } else if (tailLength > 0) {
      partial = readRange(fd, complete, tailLength);
    }
    const partialHead = partial.subarray(0, Math.min(GOAL_PARTIAL_HEAD_BYTES, partial.length));
    let generation: number;
    if (
      info &&
      evicted &&
      evicted.file === file &&
      evicted.dev === beforeBig.dev &&
      evicted.ino === beforeBig.ino &&
      evicted.offset <= complete &&
      evicted.rows === prefixRows &&
      evicted.digest === prefixDigest
    ) {
      generation = info.generation;
      info.evicted = undefined;
    } else {
      generation = ++goalGenerationCounter;
      goalGenerationInfo.set(id, { generation });
    }
    const entry: GoalCacheEntry = {
      id,
      file,
      dev: beforeBig.dev,
      ino: beforeBig.ino,
      size,
      mtimeMs: beforeNum.mtimeMs,
      ctimeMs: beforeNum.ctimeMs,
      version: `${beforeNum.mtimeMs}:${size}`,
      offset: complete,
      tail: pass2.tail,
      head: complete > 0 ? readRange(fd, 0, Math.min(GOAL_TAIL_BYTES, complete)) : Buffer.alloc(0),
      partial,
      skipping,
      partialHead,
      rows: pass2Rows,
      digest,
      graph,
      view,
      generation,
      ...state,
      weight: 0,
    };
    entry.weight = goalEntryWeight(entry);
    __goalCacheStats.fullBuilds += 1;
    goalCache.delete(id);
    goalCache.set(id, entry);
    trimGoalCache();
    return entry;
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

function fullGoalRead(id: string, file: string): GoalTranscriptRead | undefined {
  const built = buildGoalCacheFull(id, file);
  return built ? goalReadOf(built) : undefined;
}

function verifyGoalPrefix(fd: number, entry: GoalCacheEntry): boolean {
  if (entry.head.length > 0 && entry.offset >= entry.head.length) {
    const actualHead = readRange(fd, 0, entry.head.length);
    if (!actualHead.equals(entry.head)) return false;
  }
  if (entry.tail.length > 0) {
    const actual = readRange(fd, entry.offset - entry.tail.length, entry.tail.length);
    if (!actual.equals(entry.tail)) return false;
  }
  if (!entry.skipping && entry.partial.length > 0) {
    const headLength = Math.min(GOAL_PARTIAL_HEAD_BYTES, entry.partial.length);
    const actual = readRange(fd, entry.offset, headLength);
    const expected = entry.partial.subarray(0, headLength);
    if (!actual.equals(expected)) return false;
  }
  return true;
}

function appendGoalRows(
  entry: GoalCacheEntry,
  rows: RowEntry[],
  completeBytes: number,
  leftover: Buffer,
  skipping: boolean,
): boolean {
  const graph: ViewGraph = {
    rows: entry.graph.rows instanceof CompactViewRows ? entry.graph.rows.clone() : new Map(entry.graph.rows),
    checkpoints: [...entry.graph.checkpoints],
    boundaries: [...entry.graph.boundaries],
  };
  for (const row of rows) {
    if (isCompactBoundary(row.row)) return false;
    appendViewRow(graph, row);
  }
  const view = resolveView(graph, { agent: false });
  if (entry.view.cleared !== view.cleared) return false;
  if (entry.view.leaf !== view.leaf) return false;
  if (entry.view.leaf && view.leaf && !isAncestor(entry.view.leaf, view.leaf, view.parents)) return false;
  for (const uuid of entry.view.history) {
    if (!view.history.has(uuid)) return false;
  }
  const appendedUuids = new Set<string>();
  for (const row of rows) {
    if (typeof row.row.uuid === 'string') appendedUuids.add(row.row.uuid);
  }
  for (const uuid of view.history) {
    if (!entry.view.history.has(uuid) && !appendedUuids.has(uuid)) return false;
  }
  for (const row of entry.graph.rows.values()) {
    if (row.parent !== null && appendedUuids.has(row.parent)) return false;
  }
  const state: GoalScanState = entry;
  for (const row of rows) consumeGoalEntry(state, row, view);
  const nextOffset = entry.offset + completeBytes;
  entry.graph = graph;
  entry.view = view;
  entry.offset = nextOffset;
  entry.partial = leftover;
  entry.partialHead = leftover.subarray(0, Math.min(GOAL_PARTIAL_HEAD_BYTES, leftover.length));
  entry.skipping = skipping;
  return true;
}

interface GoalAppendOutcome {
  kind: 'ok' | 'budget';
  rows: RowEntry[];
  completeBytes: number;
  offset: number;
  partial: Buffer;
  skipping: boolean;
  rowCount: number;
  digest: number;
}

/**
 * Stream bytes appended since `entry.size` line by line. The append budget
 * covers only complete lines actually parsed: an unfinished line (even one
 * larger than MAX_INCREMENTAL_APPEND_BYTES) is assembled or skipped in chunks
 * and never forces a full rebuild.
 */
function streamGoalAppend(fd: number, entry: GoalCacheEntry, endSize: number): GoalAppendOutcome {
  let offset = entry.offset;
  let pending = entry.partial;
  let skipping = entry.skipping;
  let nextRows = entry.rows;
  let digest = entry.digest;
  const rows: RowEntry[] = [];
  let parsedCompleteBytes = 0;
  let position = entry.size;
  const chunk = Buffer.allocUnsafe(Math.min(256 * 1024, Math.max(1, endSize - entry.size)));
  while (position < endSize) {
    const toRead = Math.min(chunk.length, endSize - position);
    const read = readSync(fd, chunk, 0, toRead, position);
    if (read <= 0) throw new TranscriptChangedError('transcript ended during goal append');
    const chunkStart = position;
    let from = 0;
    for (;;) {
      const newline = chunk.indexOf(0x0a, from);
      if (newline < 0 || newline >= read) break;
      const lineBytes = chunkStart + newline - offset;
      if (!skipping && lineBytes <= MAX_INDEX_LINE_BYTES) {
        const text =
          pending.length > 0
            ? Buffer.concat([pending, chunk.subarray(from, newline)]).toString('utf8')
            : chunk.toString('utf8', from, newline);
        const completeBytes = lineBytes + 1;
        if (parsedCompleteBytes + completeBytes > MAX_INCREMENTAL_APPEND_BYTES) {
          return {
            kind: 'budget',
            rows: [],
            completeBytes: 0,
            offset: entry.offset,
            partial: Buffer.alloc(0),
            skipping: false,
            rowCount: entry.rows,
            digest: entry.digest,
          };
        }
        parsedCompleteBytes += completeBytes;
        digest = hashGoalLine(digest, text);
        const parsed = parseGoalRow(text);
        if (parsed) {
          rows.push({ row: parsed, line: nextRows });
          nextRows += 1;
        }
      }
      offset = chunkStart + newline + 1;
      pending = Buffer.alloc(0);
      skipping = false;
      from = newline + 1;
    }
    if (from < read) {
      const remaining = read - from;
      if (!skipping) {
        if (pending.length + remaining > MAX_INDEX_LINE_BYTES) {
          skipping = true;
          pending = Buffer.alloc(0);
        } else {
          const segment = Buffer.from(chunk.subarray(from, read));
          pending = pending.length > 0 ? Buffer.concat([pending, segment]) : segment;
        }
      }
    }
    position += read;
  }
  return {
    kind: 'ok',
    rows,
    completeBytes: offset - entry.offset,
    offset,
    partial: skipping ? Buffer.alloc(0) : pending,
    skipping,
    rowCount: nextRows,
    digest,
  };
}

/**
 * A budget rebuild of the same file keeps its prefix identity, so the full
 * builder can reuse the generation (and a pending command's baseline) after
 * verifying the same row count and digest prefix. A rewritten file fails that
 * check and gets a new generation.
 */
function preserveGoalGenerationForBudget(id: string, entry: GoalCacheEntry): void {
  goalGenerationInfo.set(id, {
    generation: entry.generation,
    evicted: {
      file: entry.file,
      dev: entry.dev,
      ino: entry.ino,
      rows: entry.rows,
      offset: entry.offset,
      digest: entry.digest,
    },
  });
  goalCache.delete(id);
}

function refreshGoalEntry(
  id: string,
  entry: GoalCacheEntry,
  stat: Stats,
  options: { trim?: boolean } = {},
): GoalTranscriptRead {
  entry.size = stat.size;
  entry.mtimeMs = stat.mtimeMs;
  entry.ctimeMs = stat.ctimeMs;
  entry.version = `${stat.mtimeMs}:${stat.size}`;
  entry.weight = goalEntryWeight(entry);
  goalCache.delete(id);
  goalCache.set(id, entry);
  if (options.trim) trimGoalCache();
  return goalReadOf(entry);
}

/**
 * Read the session's goal through a lightweight cache independent from the
 * detail/transcript caches. Appends consume only bytes after the last complete
 * line; a partial line waits for its newline, and an overlong line is skipped
 * with the parser's own cap without forcing repeated full rebuilds.
 */
export function readGoalIncremental(id: string, file: string): GoalTranscriptRead | undefined {
  let stat: Stats;
  try {
    stat = statSync(file);
  } catch {
    if (goalCache.delete(id) || goalGenerationInfo.has(id)) {
      goalGenerationInfo.set(id, { generation: ++goalGenerationCounter });
    }
    return undefined;
  }
  const entry = goalCache.get(id);
  if (!entry || entry.file !== file) {
    return fullGoalRead(id, file);
  }
  if (
    stat.size === entry.size &&
    stat.mtimeMs === entry.mtimeMs &&
    stat.ctimeMs === entry.ctimeMs &&
    BigInt(stat.dev) === entry.dev &&
    BigInt(stat.ino) === entry.ino
  ) {
    goalCache.delete(id);
    goalCache.set(id, entry);
    return goalReadOf(entry);
  }
  if (stat.size < entry.size || stat.size === entry.size) {
    goalCache.delete(id);
    goalGenerationInfo.set(id, { generation: ++goalGenerationCounter });
    return fullGoalRead(id, file);
  }
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch {
    goalCache.delete(id);
    goalGenerationInfo.set(id, { generation: ++goalGenerationCounter });
    return undefined;
  }
  let fallback = false;
  let budgetRebuild = false;
  try {
    const big = snapshotFd(fd);
    if (big.dev !== entry.dev || big.ino !== entry.ino) {
      fallback = true;
    } else if (!verifyGoalPrefix(fd, entry)) {
      fallback = true;
    } else {
      const outcome = streamGoalAppend(fd, entry, stat.size);
      if (outcome.kind === 'budget') {
        budgetRebuild = true;
      } else {
        const oldRows = entry.rows;
        const oldDigest = entry.digest;
        const nextTail =
          outcome.completeBytes > 0
            ? readRange(
                fd,
                outcome.offset - Math.min(GOAL_TAIL_BYTES, outcome.offset),
                Math.min(GOAL_TAIL_BYTES, outcome.offset),
              )
            : entry.tail;
        if (outcome.rows.length === 0) {
          entry.rows = outcome.rowCount;
          entry.digest = outcome.digest;
          entry.offset = outcome.offset;
          entry.tail = nextTail;
          entry.partial = outcome.partial;
          entry.partialHead = outcome.partial.subarray(0, Math.min(GOAL_PARTIAL_HEAD_BYTES, outcome.partial.length));
          entry.skipping = outcome.skipping;
          __goalCacheStats.increments += 1;
          return refreshGoalEntry(id, entry, stat);
        }
        entry.rows = outcome.rowCount;
        entry.digest = outcome.digest;
        const ok = appendGoalRows(entry, outcome.rows, outcome.completeBytes, outcome.partial, outcome.skipping);
        if (!ok) {
          entry.rows = oldRows;
          entry.digest = oldDigest;
          fallback = true;
        } else {
          entry.tail = nextTail;
          __goalCacheStats.increments += 1;
          return refreshGoalEntry(id, entry, stat, { trim: true });
        }
      }
    }
  } catch {
    fallback = true;
  } finally {
    closeSync(fd);
  }
  if (budgetRebuild) {
    preserveGoalGenerationForBudget(id, entry);
    return fullGoalRead(id, file);
  }
  if (fallback) {
    goalCache.delete(id);
    goalGenerationInfo.set(id, { generation: ++goalGenerationCounter });
    return fullGoalRead(id, file);
  }
  return undefined;
}

export function invalidateSession(id: string): void {
  detailCache.delete(id);
  summaryCache.delete(id);
  for (const [file, entry] of transcriptCache) {
    if (entry.id === id) dropTranscriptFile(file);
  }
  for (const [file, entry] of compactCache) {
    if (entry.id === id) dropCompactFile(file);
  }
  invalidateGoalCache(id);
}

/** Test hook: cache identity without exposing the maps themselves. */
export function __cachedSummaryKeyForTests(id: string): string | null {
  return summaryCache.get(id)?.key ?? null;
}
