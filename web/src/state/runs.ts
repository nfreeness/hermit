import type {
  ApprovalRequest,
  BackgroundTaskInfo,
  Block,
  ContextUsage,
  GoalState,
  ImageRef,
  Item,
  ModelInfo,
  NoticeLevel,
  PendingPermission,
  PendingQuestion,
  PermissionMode,
  QueueState,
  RunSnapshot,
  RunStage,
  ServerErrorCode,
  ServerMsg,
  SessionSummary,
  SlashCommandInfo,
  Telemetry,
} from '@hermit/protocol';
import {
  computeRunItemEffect,
  settleItemBlocks,
  type RunItemEffect,
  type RunItemLookup,
  type RunResyncPayload,
} from '@hermit/protocol';
import { settleRunningTasks, runningTaskCount } from '../utils/tasks.ts';
import {
  awaitsModelResponse,
  currentTurnAssistants,
  latestStep,
  toolCategory,
  waitingActivityLabel,
  waitingStageLabel,
} from '../utils/tools.ts';
import { liveActivityLabel } from '../utils/processActivity.ts';
import { controlShowsRunning } from '../utils/sessionControl.ts';
import { backendOf, capabilityKey } from '../utils/backend.ts';
import { getLocale } from '../i18n/core.ts';
import { serverNowIso } from './serverClock.ts';
import { isLocalRow } from './transcriptPage';
import { t } from '@lingui/core/macro';

export function queueKey(sessionId: string | null, runId?: string | null): string | null {
  if (sessionId) return `s:${sessionId}`;
  if (runId) return `d:${runId}`;
  return null;
}

export interface RunView {
  runId: string;
  sessionId: string | null;
  cwd: string;
  startedAt: number;
  /**
   * When the turn this run is on now began. The top clock starts here, not at
   * the run's start: a message sent after the previous turn ended opens a turn
   * of its own inside the same run.
   */
  turnStartedAt?: number;
  /** Working time the turn had accumulated when the server last spoke. */
  turnActiveMs?: number;
  /** Local time the current segment resumed; absent while paused on tasks. */
  turnActiveAt?: number;
  /**
   * Current UI turn id the run is on (authoritative server mirror when the
   * server sends it; derived from events' own turn ids for older servers).
   * Late frames and leftover items from an older turn carry a different turn
   * id and must not drive the current turn's clock, pause, blocks or activity.
   */
  currentTurnId?: string;
  status: 'running' | 'requires_action' | 'idle';
  /**
   * Observable startup progress from the server. Absent means unknown: an
   * older server, an external writer or a harness that reports none.
   */
  stage?: RunStage;
  /**
   * Web-only in-flight send marker. Written and cleared by the local send
   * path; never sent by or read from the server, snapshots or resync. While
   * set, the run shows only "sending" instead of a stage or wait label.
   */
  delivery?: 'sending';
  items: Item[];
  permissions: PendingPermission[];
  questions: PendingQuestion[];
  approvals: ApprovalRequest[];
  permissionMode?: PermissionMode;
  /** While in plan, the mode the plan is layered on. */
  planBaseMode?: PermissionMode | null;
  model?: string;
  effort?: string | null;
  fastMode?: boolean;
  ultracode?: boolean;
  ultracodeAvailable?: boolean;
  /**
   * This run replaced a prompt in the transcript. While it is live (and for a
   * short time after), the client trims the old branch at this row.
   */
  editFrom?: string;
  /**
   * The replaced row's timestamp. A window that never loaded that row (an
   * older page, a second window) cuts the old branch by time instead.
   */
  editFromAt?: string;
  /** Started from this window; only this window restores a rejected edit. */
  local?: boolean;
  /**
   * This connection started the run and keeps receiving its frames even when
   * the session is in the background. A reconnect clears it: the new socket
   * only receives another window's background run through snapshots.
   */
  streaming?: boolean;
  costUsd?: number;
  durationMs?: number;
  /**
   * The failure stays raw (the server's fallback) and the code travels with
   * it, so the turn renders in the current locale instead of the one that was
   * active when the event arrived.
   */
  error?: string | null;
  errorCode?: ServerErrorCode;
  errorDetail?: string;
  /** Background work the CLI still owns; the run stays open until it settles. */
  backgroundTasks?: number;
  /** Those tasks, as the CLI last reported them; empty when none are live. */
  tasks: BackgroundTaskInfo[];
  /**
   * The reply is finished but the run is still open on background work. The
   * model is not working — the prompt is free, and a new message opens a turn
   * inside this run (the CLI's own behavior) instead of starting another one.
   */
  paused: boolean;
  ended: boolean;
  aborted: boolean;
}

/** Run metadata without its item array (meta-only consumers). */
export type RunMetaView = Omit<RunView, 'items'>;

/** The minimal run index shape shared by RunsState and meta-only state. */
export interface RunsMetaLike {
  readonly order: readonly string[];
  readonly runs: Readonly<Record<string, RunMetaView>>;
}

export interface RunsState {
  runs: Record<string, RunView>;
  order: string[];
  telemetry: Telemetry | null;
  models: Record<string, ModelInfo[]>;
  commands: Record<string, SlashCommandInfo[]>;
  goals: Record<string, GoalState | null>;
  /** Slash goal commands dispatched but not yet confirmed by the server. */
  goalPending: Record<string, true>;
  /**
   * After a reconnect or a `goal_state hasGoal:false`, the local goal is not
   * trusted for display until a fresh detail or an authoritative frame lands.
   */
  goalAwaiting: Record<string, true>;
  /**
   * How many target-related transitions this window has applied per session.
   * Goal restores and in-flight fresh details carry the value they saw when
   * their request started and apply only when it still matches.
   */
  goalEpoch: Record<string, number>;
  /**
   * The target transitions that came from live/authoritative frames
   * (`hello`, `goal_state`, `goal_update`, run-snapshot goals, restores). A
   * native `goal-restore` checks only this counter: a transcript detail is not
   * authoritative for a native goal and must not invalidate a read in flight.
   */
  goalLiveEpoch: Record<string, number>;
  /** Bumped on every `hello`, so effects can refetch state a reconnect missed. */
  helloSeq: number;
  contexts: Record<string, ContextUsage | null>;
  queues: Record<string, QueueState>;
  interrupted: Record<string, true>;
}

export const emptyRuns: RunsState = {
  runs: {},
  order: [],
  telemetry: null,
  models: {},
  commands: {},
  goals: {},
  goalPending: {},
  goalAwaiting: {},
  goalEpoch: {},
  goalLiveEpoch: {},
  helloSeq: 0,
  contexts: {},
  queues: {},
  interrupted: {},
};

function omitKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!Object.hasOwn(record, key)) return record;
  const next = { ...record };
  delete next[key];
  return next;
}

/**
 * The goal the UI may show. Pending and awaiting sessions deliberately show
 * nothing (never an old condition, clear or summary frame) until the server
 * confirms a value or a fresh transcript detail overwrites it.
 */
export function goalForSession(
  state: Pick<RunsState, 'goals' | 'goalPending' | 'goalAwaiting'>,
  sessionId: string | null,
): GoalState | null {
  if (!sessionId) return null;
  if (state.goalPending[sessionId] || state.goalAwaiting[sessionId]) return null;
  if (!Object.hasOwn(state.goals, sessionId)) return null;
  return state.goals[sessionId] ?? null;
}

function baseRun(input: {
  runId: string;
  sessionId: string | null;
  cwd: string;
  startedAt?: number;
  turnStartedAt?: number;
  turnActiveMs?: number;
  turnActiveAt?: number;
  status?: RunView['status'];
  stage?: RunStage;
  permissionMode?: PermissionMode;
  planBaseMode?: PermissionMode | null;
  model?: string;
  effort?: string | null;
  fastMode?: boolean;
  ultracode?: boolean;
  ultracodeAvailable?: boolean;
  editFrom?: string;
  editFromAt?: string;
  local?: boolean;
  streaming?: boolean;
  delivery?: RunView['delivery'];
}): RunView {
  return {
    runId: input.runId,
    sessionId: input.sessionId,
    cwd: input.cwd,
    startedAt: input.startedAt ?? Date.now(),
    ...(input.turnStartedAt !== undefined ? { turnStartedAt: input.turnStartedAt } : {}),
    ...(input.turnActiveMs !== undefined ? { turnActiveMs: input.turnActiveMs } : {}),
    ...(input.turnActiveAt !== undefined ? { turnActiveAt: input.turnActiveAt } : {}),
    status: input.status ?? 'running',
    ...(input.stage ? { stage: input.stage } : {}),
    ...(input.delivery ? { delivery: input.delivery } : {}),
    items: [],
    permissions: [],
    questions: [],
    approvals: [],
    ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
    ...(input.planBaseMode !== undefined ? { planBaseMode: input.planBaseMode } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(input.effort !== undefined ? { effort: input.effort } : {}),
    ...(input.fastMode !== undefined ? { fastMode: input.fastMode } : {}),
    ...(input.ultracode !== undefined ? { ultracode: input.ultracode } : {}),
    ...(input.ultracodeAvailable !== undefined ? { ultracodeAvailable: input.ultracodeAvailable } : {}),
    ...(input.editFrom ? { editFrom: input.editFrom } : {}),
    ...(input.editFromAt ? { editFromAt: input.editFromAt } : {}),
    ...(input.local ? { local: true } : {}),
    ...(input.streaming ? { streaming: true } : {}),
    backgroundTasks: 0,
    tasks: [],
    paused: false,
    ended: input.status === 'idle',
    aborted: false,
  };
}

export { settleItemBlocks };

/**
 * Settle one late block update of an older turn. Only items whose own turn id
 * is known to differ from the run's current turn are settled; the current
 * turn, the event's own turn and untagged items keep their blocks as-is.
 * Shared by the reducer and the live `RunsStore.applyStreaming` path.
 */
export function settleStaleItemBlocks(item: Item, currentTurnId: string | undefined): Item {
  if (item.kind !== 'assistant' || item.turnId == null || currentTurnId == null) return item;
  if (item.turnId === currentTurnId) return item;
  return settleItemBlocks(item);
}

/** Close whatever the model had open when its reply for this segment stopped. */
function settleBlocks(run: RunView): RunView {
  return {
    ...run,
    items: run.items.map((item) => settleItemBlocks(item)),
  };
}

/** Settle stale unfinished blocks across items; an unchanged list keeps its reference. */
function settleStaleItems(items: Item[], currentTurnId: string | undefined): Item[] {
  if (!currentTurnId) return items;
  let changed = false;
  const next = items.map((item) => {
    const settled = settleStaleItemBlocks(item, currentTurnId);
    if (settled !== item) changed = true;
    return settled;
  });
  return changed ? next : items;
}

/** Settle only items of turns older than the run's current UI turn. */
function settleBlocksOutsideTurn(run: RunView, currentTurnId: string | undefined): RunView {
  const items = settleStaleItems(run.items, currentTurnId);
  return items === run.items ? run : { ...run, items };
}

function addNotice(
  run: RunView,
  text: string,
  level: 'info' | 'success' | 'warning' | 'error',
  local = false,
): RunView {
  return {
    ...run,
    items: [
      ...run.items,
      {
        kind: 'notice',
        id: `notice-${run.runId}-${run.items.length}-${Date.now()}`,
        timestamp: serverNowIso(),
        text,
        level,
        ...(local ? { local: true } : {}),
      },
    ],
  };
}

interface LocalNotice {
  text: string;
  level: NoticeLevel;
  code?: ServerErrorCode;
  detail?: string;
}

/**
 * Append a notice the transcript will never carry. The window folds it in
 * (`keepRunNotices`) before the run is dropped, so it outlives the turn; the
 * same failure arriving twice (a mid-turn `error`, then `turn_end`) is kept
 * once.
 */
export function appendLocalNotice(run: RunView, notice: LocalNotice): RunView {
  const seen = run.items.some(
    (item) => isLocalRow(item) && item.level === notice.level && item.text === notice.text && item.code === notice.code,
  );
  if (seen) return run;
  return {
    ...run,
    items: [
      ...run.items,
      {
        kind: 'notice',
        id: `notice-${run.runId}-${run.items.length}-${Date.now()}`,
        timestamp: serverNowIso(),
        local: true,
        ...notice,
      },
    ],
  };
}

function runItemLookup(run: RunView): RunItemLookup {
  return {
    hasItem: (id) => run.items.some((item) => item.id === id),
    indexOfItem: (id) => {
      for (let i = run.items.length - 1; i >= 0; i -= 1) {
        if (run.items[i]!.id === id) return i;
      }
      return -1;
    },
    itemAt: (index) => run.items[index],
    pendingQuestion: (requestId) => {
      const pending = run.questions.find((item) => item.requestId === requestId);
      return pending ? { questions: pending.questions, toolUseId: pending.toolUseId } : undefined;
    },
    nowIso: () => serverNowIso(),
  };
}

/** Apply a shared item effect to the immutable item list; null when unchanged. */
function applyItemEffect(run: RunView, effect: RunItemEffect): Item[] | null {
  switch (effect.kind) {
    case 'append': {
      if (!effect.settled || effect.settled.length === 0) return [...run.items, effect.item];
      const items = run.items.slice();
      for (const settled of effect.settled) items[settled.index] = settled.item;
      items.push(effect.item);
      return items;
    }
    case 'replace': {
      const items = run.items.slice();
      items[effect.index] = effect.item;
      return items;
    }
    case 'question-resolve':
      return effect.item ? [...run.items, effect.item] : null;
    default:
      return null;
  }
}

/** Drop the stage key so an authoritative absent value erases an older one. */
function withoutStage(run: RunView): RunView {
  if (!Object.hasOwn(run, 'stage')) return run;
  const next = { ...run };
  delete next.stage;
  return next;
}

/** A newer server may send a stage this client does not know; treat it as unknown. */
function knownStage(value: unknown): RunStage | undefined {
  return value === 'starting' || value === 'preparing' || value === 'running' ? value : undefined;
}

function clearDelivery(run: RunView): RunView {
  if (!Object.hasOwn(run, 'delivery')) return run;
  const next = { ...run };
  delete next.delivery;
  return next;
}

function applyRunEvent(run: RunView, message: ServerMsg): RunView {
  switch (message.type) {
    case 'user_item': {
      // A message into the run is either a new turn or a steer into the one
      // already running; the server names the turn and its clock. The prompt
      // this window sent is already on screen, but this echo is the first
      // event that carries the turn's origin — keep its clock fields instead
      // of dropping the whole event with the duplicate row.
      // The echo of this window's own send confirms it; another turn's item
      // leaves the delivery mark for `run_status`.
      const confirmed = message.item.id === run.currentTurnId;
      if (confirmed) run = clearDelivery(run);
      const eventTurn =
        typeof message.item.turnId === 'string' && message.item.turnId.length > 0 ? message.item.turnId : null;
      const serverCurrent =
        typeof message.currentTurnId === 'string' && message.currentTurnId.length > 0
          ? message.currentTurnId
          : undefined;
      const hasServerCurrent = serverCurrent !== undefined;
      const nextCurrent = serverCurrent ?? eventTurn ?? run.currentTurnId;
      // An event naming another turn than the server's current UI turn is a
      // late echo from an older turn: keep its row (if new) but never touch
      // the current turn's clock, pause state or blocks.
      const stale = hasServerCurrent && eventTurn != null && eventTurn !== serverCurrent;
      const currentPatch =
        nextCurrent !== undefined && nextCurrent !== run.currentTurnId ? { currentTurnId: nextCurrent } : {};
      const effect = computeRunItemEffect(runItemLookup(run), message);
      if (stale) {
        const items = applyItemEffect(run, effect);
        if (items) return { ...run, ...currentPatch, items };
        return Object.keys(currentPatch).length > 0 ? { ...run, ...currentPatch } : run;
      }
      const next: RunView = {
        ...run,
        ...currentPatch,
        paused: false,
        ...(message.turnStartedAt ? { turnStartedAt: Date.parse(message.turnStartedAt) } : {}),
        ...(message.turnActiveMs !== undefined ? { turnActiveMs: message.turnActiveMs, turnActiveAt: Date.now() } : {}),
      };
      const items = applyItemEffect(run, effect);
      const base = items ? { ...next, items } : next;
      return settleBlocksOutsideTurn(base, nextCurrent);
    }
    case 'assistant_started': {
      const eventTurn = typeof message.turnId === 'string' && message.turnId.length > 0 ? message.turnId : null;
      const serverCurrent =
        typeof message.currentTurnId === 'string' && message.currentTurnId.length > 0
          ? message.currentTurnId
          : undefined;
      const hasServerCurrent = serverCurrent !== undefined;
      const nextCurrent = serverCurrent ?? eventTurn ?? run.currentTurnId;
      const stale = hasServerCurrent && eventTurn != null && eventTurn !== serverCurrent;
      const currentPatch =
        nextCurrent !== undefined && nextCurrent !== run.currentTurnId ? { currentTurnId: nextCurrent } : {};
      const effect = computeRunItemEffect(runItemLookup(run), message);
      const items = applyItemEffect(run, effect);
      if (stale) {
        if (items) return { ...run, ...currentPatch, items };
        return Object.keys(currentPatch).length > 0 ? { ...run, ...currentPatch } : run;
      }
      if (!items) {
        return Object.keys(currentPatch).length > 0 ? { ...run, ...currentPatch } : run;
      }
      const next: RunView = {
        ...run,
        ...currentPatch,
        // The CLI woke the session: background work it was waiting on has a
        // wake-up turn now, so the run is working again. Other tasks may still
        // be live, so the count comes from the set, not a reset.
        paused: false,
        ...(message.turnActiveMs !== undefined ? { turnActiveMs: message.turnActiveMs, turnActiveAt: Date.now() } : {}),
        backgroundTasks: runningTaskCount(run.tasks),
        items,
      };
      return settleBlocksOutsideTurn(next, nextCurrent);
    }
    case 'block_started':
    case 'block_delta':
    case 'tool_input':
    case 'tool_result': {
      const effect = computeRunItemEffect(runItemLookup(run), message);
      const items = applyItemEffect(run, effect);
      if (!items) return run;
      // A late block/tool update of an older turn changes only that item's own
      // content and settles its unfinished blocks immediately; the current
      // turn's clock, pause and blocks stay exactly as they are.
      if (effect.kind === 'replace') {
        const touched = items[effect.index];
        if (touched) {
          const settled = settleStaleItemBlocks(touched, run.currentTurnId);
          if (settled !== touched) items[effect.index] = settled;
        }
      }
      return { ...run, items };
    }
    case 'permission_request': {
      if (run.permissions.some((item) => item.requestId === message.requestId)) return run;
      return {
        ...run,
        status: 'requires_action',
        permissions: [
          ...run.permissions,
          {
            requestId: message.requestId,
            runId: message.runId,
            backend: backendOf(message.backend),
            toolName: message.toolName,
            toolUseId: message.toolUseId,
            input: message.input,
            ...(message.title ? { title: message.title } : {}),
            ...(message.description ? { description: message.description } : {}),
            ...(message.canPersistAllow === false ? { canPersistAllow: false } : {}),
            ...(message.decisionReason ? { decisionReason: message.decisionReason } : {}),
            ...(message.persistScope ? { persistScope: message.persistScope } : {}),
          },
        ],
      };
    }
    case 'permission_resolved': {
      return {
        ...run,
        permissions: run.permissions.filter((item) => item.requestId !== message.requestId),
      };
    }
    case 'question_request': {
      if (run.questions.some((item) => item.requestId === message.requestId)) return run;
      return {
        ...run,
        status: 'requires_action',
        questions: [
          ...run.questions,
          {
            requestId: message.requestId,
            runId: message.runId,
            toolUseId: message.toolUseId,
            questions: message.questions,
          },
        ],
      };
    }
    case 'question_resolved': {
      const effect = computeRunItemEffect(runItemLookup(run), message);
      const questions = run.questions.filter((item) => item.requestId !== message.requestId);
      const items = applyItemEffect(run, effect);
      // The transcript writes the answer back onto the question row in place;
      // a delta refresh cannot deliver that mutation, so keep the card here.
      return items ? { ...run, questions, items } : { ...run, questions };
    }
    case 'approval_request': {
      const known = new Set(run.approvals.map((item) => item.id));
      const additions = message.approvals.filter((item) => !known.has(item.id));
      if (additions.length === 0) return run;
      return {
        ...run,
        status: 'requires_action',
        approvals: [...run.approvals, ...additions],
      };
    }
    case 'approval_resolved': {
      return {
        ...run,
        approvals: run.approvals.filter((item) => item.id !== message.approvalId),
      };
    }
    case 'notice': {
      const effect = computeRunItemEffect(runItemLookup(run), message);
      const items = applyItemEffect(run, effect);
      return items ? { ...run, items } : run;
    }
    case 'local_output': {
      return addNotice(run, message.output, 'info', true);
    }
    case 'session_started': {
      return { ...run, sessionId: message.sessionId };
    }
    case 'session_init': {
      return {
        ...run,
        sessionId: message.sessionId,
        ...(message.model ? { model: message.model } : {}),
        ...(message.permissionMode ? { permissionMode: message.permissionMode as PermissionMode } : {}),
      };
    }
    case 'run_status': {
      run = clearDelivery(run);
      const stage = knownStage(message.stage);
      return {
        ...withoutStage(run),
        status: message.state,
        ...(message.sessionId ? { sessionId: message.sessionId } : {}),
        ...(message.permissionMode ? { permissionMode: message.permissionMode } : {}),
        ...(message.planBaseMode !== undefined ? { planBaseMode: message.planBaseMode } : {}),
        ...(message.model ? { model: message.model } : {}),
        // Never clear here: only `run_removed` ends an edit anchor.
        ...(typeof message.editFrom === 'string' ? { editFrom: message.editFrom } : {}),
        ...(typeof message.editFromAt === 'string' ? { editFromAt: message.editFromAt } : {}),
        // Authoritative: present sets the stage, absent clears an older value.
        ...(stage ? { stage } : {}),
      };
    }
    case 'effort_update': {
      return {
        ...run,
        ...(message.effort !== undefined ? { effort: message.effort } : {}),
        ...(message.fastMode !== undefined ? { fastMode: message.fastMode } : {}),
        ...(message.ultracode !== undefined ? { ultracode: message.ultracode } : {}),
        ...(message.ultracodeAvailable !== undefined ? { ultracodeAvailable: message.ultracodeAvailable } : {}),
      };
    }
    case 'background_tasks': {
      // Level state, not an edge: the CLI reports the whole set on every
      // change. Settled tasks stay in the list as history; only running ones
      // count as activity. Ambient watchers are kept for the panel but never
      // count.
      return {
        ...run,
        tasks: message.tasks,
        backgroundTasks: runningTaskCount(message.tasks),
      };
    }
    case 'turn_pause': {
      // The reply for this stretch is finished but the run is not: the CLI
      // owns background work and will wake the session when it settles. Keep
      // the turn open so the wake-up answer lands in the same turn.
      const settled = withoutStage(settleBlocks(run));
      return {
        ...settled,
        paused: true,
        // The turn's clock stops while only background work is live; the
        // server sends the activity it had banked.
        ...(message.turnActiveMs !== undefined ? { turnActiveMs: message.turnActiveMs } : {}),
        turnActiveAt: undefined,
        // A stop that still owns background tasks pauses instead of ending;
        // the turn was cut, so the UI must not call it completed.
        aborted: message.aborted === true,
        permissions: [],
        questions: [],
        approvals: [],
        backgroundTasks: message.backgroundTasks,
        ...(message.costUsd !== undefined ? { costUsd: message.costUsd } : {}),
        ...(message.sessionId ? { sessionId: message.sessionId } : {}),
      };
    }
    case 'turn_end': {
      // The process is gone; keep the task list so the panel can still say what
      // ran and how it ended. A task the server never settled is stopped here.
      const settled: RunView = {
        ...withoutStage(clearDelivery(settleBlocks(run))),
        status: 'idle',
        ended: true,
        paused: false,
        aborted: message.aborted === true,
        backgroundTasks: 0,
        tasks: settleRunningTasks(run.tasks, serverNowIso()),
        permissions: [],
        questions: [],
        approvals: [],
        ...(message.costUsd !== undefined ? { costUsd: message.costUsd } : {}),
        ...(message.durationMs !== undefined ? { durationMs: message.durationMs } : {}),
        ...(message.error
          ? {
              error: message.error,
              ...(message.errorCode ? { errorCode: message.errorCode } : {}),
              ...(message.detail ? { errorDetail: message.detail } : {}),
            }
          : {}),
        ...(message.sessionId ? { sessionId: message.sessionId } : {}),
      };
      return settled;
    }
    case 'error': {
      const failed: RunView = {
        ...run,
        ...(run.ended
          ? {
              error: message.message,
              ...(message.code ? { errorCode: message.code } : {}),
              ...(message.detail ? { errorDetail: message.detail } : {}),
            }
          : {}),
      };
      // Keep the server text and its code: the notice translates at render
      // time, so it follows a language switch.
      return appendLocalNotice(failed, {
        text: message.message,
        level: 'error',
        ...(message.code ? { code: message.code } : {}),
        ...(message.detail ? { detail: message.detail } : {}),
      });
    }
    default:
      return run;
  }
}

function replaySnapshot(snapshot: RunSnapshot): RunView {
  let run = baseRun({
    runId: snapshot.runId,
    sessionId: snapshot.sessionId,
    cwd: snapshot.cwd,
    startedAt: new Date(snapshot.startedAt).getTime(),
    status: snapshot.status,
    ...(snapshot.editFrom ? { editFrom: snapshot.editFrom } : {}),
    ...(snapshot.editFromAt ? { editFromAt: snapshot.editFromAt } : {}),
  });
  // A long run drops its oldest events. The prompt echo is then gone from
  // `events`, but the snapshot keeps it separately.
  for (const item of snapshot.seedItems ?? []) {
    if (run.items.some((known) => known.id === item.id)) continue;
    run.items = [...run.items, item];
  }
  for (const event of snapshot.events) run = applyRunEvent(run, event);
  // The snapshot names the current turn authoritatively (a truncated event
  // log can miss the `user_item`/`assistant_started` that would derive it).
  // Absent on older servers: keep the value derived by the replay, and never
  // write an explicit `undefined` key that would erase an existing value when
  // a snapshot is merged into a known run.
  if (typeof snapshot.currentTurnId === 'string' && snapshot.currentTurnId.length > 0) {
    run = { ...run, currentTurnId: snapshot.currentTurnId };
  }
  // The snapshot is the run's current state, not its launch state: a mode or
  // model switched while it was live reaches clients as a broadcast only, so
  // the events alone still carry the values from start.
  if (snapshot.permissionMode) run = { ...run, permissionMode: snapshot.permissionMode };
  if (snapshot.planBaseMode !== undefined) run = { ...run, planBaseMode: snapshot.planBaseMode };
  if (snapshot.model) run = { ...run, model: snapshot.model };
  if (snapshot.effort !== undefined) run = { ...run, effort: snapshot.effort };
  if (snapshot.fastMode !== undefined) run = { ...run, fastMode: snapshot.fastMode };
  if (snapshot.ultracode !== undefined) run = { ...run, ultracode: snapshot.ultracode };
  if (snapshot.ultracodeAvailable !== undefined) run = { ...run, ultracodeAvailable: snapshot.ultracodeAvailable };
  // The snapshot is authoritative for the stage: an absent field means the
  // stage is unknown or was cleared, never a value carried by an older replay.
  const snapshotStage = knownStage(snapshot.stage);
  run = snapshotStage ? { ...run, stage: snapshotStage } : withoutStage(run);
  // The clock belongs to the snapshot, not to the event log: replaying a
  // `turn_pause` would put the bank back to the pause value and a `user_item`
  // would re-base the open segment. The snapshot's activity already includes
  // the segment that was open when it was taken, so it wins over both.
  run = {
    ...run,
    ...(snapshot.turnStartedAt ? { turnStartedAt: Date.parse(snapshot.turnStartedAt) } : {}),
    ...(snapshot.turnActiveMs !== undefined ? { turnActiveMs: snapshot.turnActiveMs } : {}),
  };
  // State kept outside the bounded event log wins over a replay that may have
  // lost its origin. The task list is authoritative even when the turn is
  // over: a runtime may keep background terminals alive after `turn_end` with
  // the ended run as their inventory keeper.
  if (snapshot.tasks !== undefined) {
    run = { ...run, tasks: snapshot.tasks, backgroundTasks: runningTaskCount(snapshot.tasks) };
  }
  if (snapshot.permissions !== undefined) run = { ...run, permissions: snapshot.permissions };
  if (snapshot.questions !== undefined) run = { ...run, questions: snapshot.questions };
  if (snapshot.approvals !== undefined) run = { ...run, approvals: snapshot.approvals };
  if (snapshot.costUsd !== undefined) run = { ...run, costUsd: snapshot.costUsd };
  if (snapshot.durationMs !== undefined) run = { ...run, durationMs: snapshot.durationMs };
  if (snapshot.aborted !== undefined) run = { ...run, aborted: snapshot.aborted };
  const paused = snapshot.paused === true || run.paused;
  return {
    ...run,
    status: snapshot.status,
    // A snapshot taken mid-interject can carry an older turn's unfinished
    // blocks (the server accumulator keeps them as they were). Settle the
    // turns other than the final current one; an older server with no
    // current turn id leaves them untouched.
    items: settleStaleItems(run.items, run.currentTurnId),
    // Older servers do not send the flag; the replayed turn_pause still has it.
    paused,
    ended: snapshot.status === 'idle',
    // The snapshot's `turnActiveMs` already includes the segment that was open
    // when it was taken, so the client only continues from this instant.
    ...(run.turnActiveMs !== undefined && !paused && snapshot.status !== 'idle'
      ? { turnActiveAt: Date.now() }
      : { turnActiveAt: undefined }),
  };
}

/**
 * A snapshot's event log is bounded, so a live run that has been running for
 * a while may replay only its newest items. Existing client state already
 * holds the earlier rows: keep its order and prefix, replacing items the
 * replay carries and appending the ones it does not have yet.
 */
function mergeSnapshotItems(existing: Item[], replayed: Item[]): Item[] {
  if (existing.length === 0) return replayed;
  if (replayed.length === 0) return existing;
  const incoming = new Map(replayed.map((item) => [item.id, item]));
  const merged = existing.map((item) => {
    const replacement = incoming.get(item.id);
    if (!replacement) return item;
    incoming.delete(item.id);
    return replacement;
  });
  for (const item of replayed) {
    if (incoming.has(item.id)) {
      merged.push(item);
      incoming.delete(item.id);
    }
  }
  return merged;
}

/**
 * Merge a snapshot into a run this window already knows. The event log is
 * bounded, so for collections the snapshot does not carry (older servers)
 * keep the live state we already have instead of letting the replay erase it.
 */
function mergeSnapshotRun(existing: RunView, replayed: RunView, snapshot: RunSnapshot): RunView {
  // `replayed.currentTurnId` comes from the snapshot field or from replayed
  // event ids; when present it overrides the existing value (server
  // authority). When the snapshot is from an older server and neither source
  // exists, `replaySnapshot` leaves the key out and the spread keeps existing.
  const merged: RunView = {
    ...withoutStage(existing),
    ...replayed,
    items: mergeSnapshotItems(existing.items, replayed.items),
    ...(existing.local ? { local: true } : {}),
    ...(existing.streaming ? { streaming: true } : {}),
    ...(snapshot.tasks === undefined
      ? { tasks: existing.tasks, backgroundTasks: runningTaskCount(existing.tasks) }
      : {}),
    ...(snapshot.permissions === undefined ? { permissions: existing.permissions } : {}),
    ...(snapshot.questions === undefined ? { questions: existing.questions } : {}),
    ...(snapshot.approvals === undefined ? { approvals: existing.approvals } : {}),
    ...(snapshot.aborted === undefined ? { aborted: existing.aborted } : {}),
  };
  // The snapshot is the server's authoritative view: a local delivery mark
  // never survives the merge, even though the replay does not carry the field.
  const base = clearDelivery(merged);
  // Existing rows the replay did not carry can still hold an older turn's
  // unfinished blocks; settle against the merged run's final current turn.
  const items = settleStaleItems(base.items, base.currentTurnId);
  return items === base.items ? base : { ...base, items };
}

/**
 * Resync replaces items wholesale, but client-only notices (`local: true`,
 * including slash-command local output) never exist on the server. Keep the
 * ones the payload does not already carry, appending them after the payload
 * rows and deduplicating by id and content.
 */
function keepLocalNotices(previous: readonly Item[], next: Item[]): Item[] {
  const local = previous.filter((item) => isLocalRow(item));
  if (local.length === 0) return next;
  const ids = new Set(next.map((item) => item.id));
  const seen = new Set<string>();
  for (const item of next) {
    if (isLocalRow(item)) seen.add(`${item.level}\u0000${item.text}`);
  }
  const kept: Item[] = [];
  for (const item of local) {
    if (ids.has(item.id)) continue;
    const key = `${item.level}\u0000${item.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(item);
  }
  return kept.length > 0 ? [...next, ...kept] : next;
}

/**
 * Build a run from a complete resync payload. Unlike `replaySnapshot` this
 * replaces items wholesale: the payload is the materialized state at one
 * boundary, not a bounded event log merged with stale rows. Only client-local
 * flags (`local`, `streaming`) and local notices survive from the previous view.
 */
function runFromResync(payload: RunResyncPayload, existing: RunView | undefined): RunView {
  const snapshot = payload.run;
  const startedAt = Date.parse(snapshot.startedAt);
  const paused = snapshot.paused === true;
  const base = baseRun({
    runId: snapshot.runId,
    sessionId: snapshot.sessionId,
    cwd: snapshot.cwd,
    startedAt: Number.isFinite(startedAt) ? startedAt : Date.now(),
    status: snapshot.status,
    ...(snapshot.editFrom ? { editFrom: snapshot.editFrom } : {}),
    ...(snapshot.editFromAt ? { editFromAt: snapshot.editFromAt } : {}),
    ...(existing?.local ? { local: true } : {}),
    ...(existing?.streaming ? { streaming: true } : {}),
  });
  // An ended run may still own live background tasks (the runtime keeps its
  // terminals open while the run only inventories them); the snapshot's list
  // already reflects what the runtime owns.
  const tasks = snapshot.tasks ?? [];
  const turnStartedAt = snapshot.turnStartedAt ? Date.parse(snapshot.turnStartedAt) : undefined;
  // Older servers omit the field and resync has no event log to derive it
  // from; leave the key absent so the view takes the legacy path.
  const currentTurnId =
    typeof snapshot.currentTurnId === 'string' && snapshot.currentTurnId.length > 0
      ? snapshot.currentTurnId
      : undefined;
  return {
    ...base,
    ...(turnStartedAt !== undefined && Number.isFinite(turnStartedAt) ? { turnStartedAt } : {}),
    ...(snapshot.turnActiveMs !== undefined ? { turnActiveMs: snapshot.turnActiveMs } : {}),
    ...(snapshot.turnActiveMs !== undefined && !paused && snapshot.status !== 'idle'
      ? { turnActiveAt: Date.now() }
      : {}),
    ...(snapshot.permissionMode ? { permissionMode: snapshot.permissionMode } : {}),
    ...(snapshot.planBaseMode !== undefined ? { planBaseMode: snapshot.planBaseMode } : {}),
    ...(snapshot.model ? { model: snapshot.model } : {}),
    ...(snapshot.effort !== undefined ? { effort: snapshot.effort } : {}),
    ...(snapshot.fastMode !== undefined ? { fastMode: snapshot.fastMode } : {}),
    ...(snapshot.ultracode !== undefined ? { ultracode: snapshot.ultracode } : {}),
    ...(snapshot.ultracodeAvailable !== undefined ? { ultracodeAvailable: snapshot.ultracodeAvailable } : {}),
    ...(knownStage(snapshot.stage) ? { stage: knownStage(snapshot.stage) } : {}),
    // The payload's items come from the server accumulator, which keeps an
    // older turn's blocks as they were when a steer cut it. Settle those
    // turns against the payload's current turn; keep local notices as-is.
    items: settleStaleItems(keepLocalNotices(existing?.items ?? [], payload.items), currentTurnId),
    permissions: snapshot.permissions ?? [],
    questions: snapshot.questions ?? [],
    approvals: snapshot.approvals ?? [],
    tasks,
    backgroundTasks: runningTaskCount(tasks),
    paused,
    ended: snapshot.status === 'idle',
    aborted: snapshot.aborted === true,
    ...(snapshot.costUsd !== undefined ? { costUsd: snapshot.costUsd } : {}),
    ...(snapshot.durationMs !== undefined ? { durationMs: snapshot.durationMs } : {}),
    ...(snapshot.error !== undefined ? { error: snapshot.error } : {}),
    ...(snapshot.errorCode !== undefined ? { errorCode: snapshot.errorCode } : {}),
    ...(snapshot.errorDetail !== undefined ? { errorDetail: snapshot.errorDetail } : {}),
    ...(currentTurnId ? { currentTurnId } : {}),
  };
}

export type RunsAction =
  | { type: 'hello'; message: Extract<ServerMsg, { type: 'hello' }> }
  | { type: 'event'; message: ServerMsg }
  /**
   * Several events applied in one state update. Streaming text and reasoning
   * arrive per token; the socket handler folds them into one dispatch per
   * frame window so a long block does not repaint the whole session per delta.
   */
  | { type: 'events'; messages: ServerMsg[] }
  | {
      type: 'local-run';
      runId: string;
      /** Client-minted turn uuid; must match what the server was sent. */
      uuid: string;
      sessionId: string | null;
      cwd: string;
      text: string;
      images: ImageRef[];
      permissionMode: PermissionMode;
      planBaseMode?: PermissionMode | null;
      model?: string;
      effort?: string | null;
      fastMode?: boolean | null;
      ultracode?: boolean | null;
      editFrom?: string;
      editFromAt?: string;
      /** Web-only: ordinary send recorded as in flight on this connection. */
      delivery?: 'sending';
    }
  | {
      /**
       * A goal read back from the runtime when a conversation opens. Live
       * events win: the read is a snapshot from before they landed, and
       * `epoch` is the counter value the request saw when it started.
       */
      type: 'goal-restore';
      sessionId: string;
      goal: GoalState | null;
      epoch: number;
    }
  /**
   * A fresh transcript detail response. Only a transcript-readable harness
   * writes a goal here; the request's connection/epoch guard rejects a
   * response overtaken by a newer target frame.
   */
  | {
      type: 'detail-goal';
      sessionId: string;
      goal: GoalState | null;
      connection: number;
      epoch: number;
      transcript: boolean;
    }
  | { type: 'session-deleted'; sessionId: string }
  | { type: 'run-snapshot'; runs: RunSnapshot[] }
  | { type: 'run-resync'; payload: RunResyncPayload }
  | { type: 'drop-run'; runId: string }
  | { type: 'set-time'; runId: string; startedAt: number };

function ensureRun(state: RunsState, runId: string, message?: ServerMsg): RunView {
  const existing = state.runs[runId];
  if (existing) return existing;
  const sessionId =
    message && 'sessionId' in message && typeof message.sessionId === 'string' ? message.sessionId : null;
  const cwd = message && 'cwd' in message && typeof message.cwd === 'string' ? message.cwd : '';
  return baseRun({ runId, sessionId, cwd, status: 'running' });
}

/**
 * Keep at most one ended run per session: the one that just settled. It is the
 * newest live tail and may still carry an edit anchor, while earlier ended runs
 * only duplicate rows the transcript already has.
 */
export function pruneSettledRuns(
  runs: Record<string, RunView>,
  order: string[],
  sessionId: string,
  keepRunId: string,
): { runs: Record<string, RunView>; order: string[] } {
  const dropped = new Set<string>();
  for (const id of order) {
    if (id === keepRunId) continue;
    const run = runs[id];
    if (run?.sessionId === sessionId && run.ended) dropped.add(id);
  }
  if (dropped.size === 0) return { runs, order };
  const kept = { ...runs };
  for (const id of dropped) delete kept[id];
  return { runs: kept, order: order.filter((id) => !dropped.has(id)) };
}

/**
 * Whether a run must outlive the server's snapshot. A failed turn's reason
 * lives only on the run (`TurnMeta`), and a client-only notice has no
 * transcript row yet when its session was in the background at `turn_end`.
 * A run that never got a session has nothing to show: its prompt was restored
 * to the composer when it failed, so the snapshot expiry deletes it.
 */
export function keepRunAfterSnapshot(run: RunView): boolean {
  if (!run.sessionId) return false;
  if (run.error) return true;
  return run.items.some((item) => isLocalRow(item));
}
export function runsReducer(state: RunsState, action: RunsAction): RunsState {
  switch (action.type) {
    case 'hello': {
      const runs: Record<string, RunView> = {};
      const order: string[] = [];
      for (const snapshot of action.message.runs) {
        const existing = state.runs[snapshot.runId];
        const replayed = replaySnapshot(snapshot);
        // A truncated wire snapshot only carries the newest suffix; keep the
        // earlier items this window already has until `run_resync` replaces
        // the run with its complete state. Non-truncated snapshots keep the
        // existing whole-snapshot replacement.
        const merged =
          snapshot.truncated === true && existing
            ? {
                ...replayed,
                // An older server's truncated replay may carry neither the
                // field nor an event that derives the current turn; keep the
                // one this window already knows instead of dropping it.
                ...(replayed.currentTurnId === undefined && existing.currentTurnId !== undefined
                  ? { currentTurnId: existing.currentTurnId }
                  : {}),
                items: mergeSnapshotItems(existing.items, replayed.items),
              }
            : replayed;
        // Existing rows the truncated replay did not carry can still hold an
        // older turn's unfinished blocks; settle against the merged run's
        // final current turn (an older server without one leaves them as-is).
        const items = settleStaleItems(merged.items, merged.currentTurnId);
        const settled = items === merged.items ? merged : { ...merged, items };
        // `local` is client-only and absent from the wire snapshot. A
        // reconnect must not turn the window that sent an edit into a
        // bystander before a failure can restore its text.
        runs[snapshot.runId] = existing?.local ? { ...settled, local: true } : settled;
        order.push(snapshot.runId);
      }
      // Approvals/questions in hello may arrive separately from snapshot
      // events; attach them by run id.
      for (const approval of action.message.approvals) {
        const run = runs[approval.runId];
        if (!run) continue;
        if (run.approvals.some((item) => item.id === approval.id)) continue;
        run.approvals = [...run.approvals, approval];
        if (run.status !== 'idle') run.status = 'requires_action';
      }
      for (const question of action.message.questions) {
        const run = runs[question.runId];
        if (!run) continue;
        if (run.questions.some((item) => item.requestId === question.requestId)) continue;
        run.questions = [...run.questions, question];
        if (run.status !== 'idle') run.status = 'requires_action';
      }
      const goals = { ...state.goals };
      const goalEpoch = { ...state.goalEpoch };
      const goalLiveEpoch = { ...state.goalLiveEpoch };
      const goalPending: Record<string, true> = {};
      const goalAwaiting: Record<string, true> = {};
      const contexts = { ...state.contexts };
      const helloPending = new Set(action.message.goalPending ?? []);
      const snapshotInfo = new Map<string, { has: boolean; goal: GoalState | null; pending: boolean }>();
      const candidates = new Set<string>([
        ...Object.keys(state.goals),
        ...Object.keys(state.goalPending),
        ...Object.keys(state.goalAwaiting),
        ...helloPending,
      ]);
      for (const snapshot of action.message.runs) {
        if (snapshot.sessionId) {
          candidates.add(snapshot.sessionId);
          if (snapshot.context) contexts[snapshot.sessionId] = snapshot.context;
          if (snapshot.goalPending) {
            snapshotInfo.set(snapshot.sessionId, { has: false, goal: null, pending: true });
          } else if (Object.hasOwn(snapshot, 'goal')) {
            snapshotInfo.set(snapshot.sessionId, {
              has: true,
              goal: snapshot.goal ?? null,
              pending: false,
            });
          }
        }
      }
      for (const sessionId of candidates) {
        const info = snapshotInfo.get(sessionId);
        if (helloPending.has(sessionId) || info?.pending) {
          goalPending[sessionId] = true;
          delete goals[sessionId];
        } else if (info?.has) {
          goals[sessionId] = info.goal;
        } else {
          // No confirmed source this connection: ignore any pre-reconnect
          // local value until a fresh detail or authoritative frame lands.
          goalAwaiting[sessionId] = true;
        }
        goalEpoch[sessionId] = (goalEpoch[sessionId] ?? 0) + 1;
        goalLiveEpoch[sessionId] = (goalLiveEpoch[sessionId] ?? 0) + 1;
      }
      const queues: Record<string, QueueState> = {};
      for (const queue of action.message.queues ?? []) {
        const key = queueKey(queue.sessionId, queue.runId);
        if (key) queues[key] = queue;
      }
      const interrupted: Record<string, true> = {};
      for (const entry of action.message.interrupted ?? []) {
        interrupted[entry.sessionId] = true;
      }
      return {
        ...state,
        runs,
        order,
        telemetry: action.message.telemetry,
        models: { ...state.models, ...action.message.models },
        goals,
        goalPending,
        goalAwaiting,
        goalEpoch,
        goalLiveEpoch,
        helloSeq: state.helloSeq + 1,
        contexts,
        queues,
        interrupted,
      };
    }
    case 'local-run': {
      const run = baseRun({
        runId: action.runId,
        sessionId: action.sessionId,
        cwd: action.cwd,
        permissionMode: action.permissionMode,
        ...(action.planBaseMode !== undefined ? { planBaseMode: action.planBaseMode } : {}),
        ...(action.model ? { model: action.model } : {}),
        ...(action.effort !== undefined ? { effort: action.effort } : {}),
        ...(typeof action.fastMode === 'boolean' ? { fastMode: action.fastMode } : {}),
        ...(typeof action.ultracode === 'boolean' ? { ultracode: action.ultracode } : {}),
        ...(action.editFrom ? { editFrom: action.editFrom } : {}),
        ...(action.editFromAt ? { editFromAt: action.editFromAt } : {}),
        ...(action.delivery ? { delivery: action.delivery } : {}),
        local: true,
        streaming: true,
        // The local send time gives the optimistic row a clock before the
        // server's `user_item` echo replaces it with the authoritative origin.
        turnStartedAt: Date.now(),
      });
      run.currentTurnId = action.uuid;
      run.items = [
        {
          kind: 'user',
          id: action.uuid,
          turnId: action.uuid,
          text: action.text,
          timestamp: serverNowIso(),
          ...(action.images.length > 0 ? { images: action.images } : {}),
        },
      ];
      return {
        ...state,
        runs: { ...state.runs, [action.runId]: run },
        order: [...state.order, action.runId],
      };
    }
    case 'goal-restore': {
      // A `goal_update`/`goal_state`/new connection may have arrived while the
      // read was on the wire; that live frame is newer than the snapshot. A
      // transcript detail is not authoritative for a native goal, so it bumps
      // `goalEpoch` without touching `goalLiveEpoch` and cannot discard this
      // read. A newer restore bumps both for anything older still in flight.
      if ((state.goalLiveEpoch[action.sessionId] ?? 0) !== action.epoch) return state;
      return {
        ...state,
        goals: { ...state.goals, [action.sessionId]: action.goal },
        goalPending: omitKey(state.goalPending, action.sessionId),
        goalAwaiting: omitKey(state.goalAwaiting, action.sessionId),
        goalEpoch: {
          ...state.goalEpoch,
          [action.sessionId]: (state.goalEpoch[action.sessionId] ?? 0) + 1,
        },
        goalLiveEpoch: {
          ...state.goalLiveEpoch,
          [action.sessionId]: (state.goalLiveEpoch[action.sessionId] ?? 0) + 1,
        },
      };
    }
    case 'detail-goal': {
      if (!action.transcript) return state;
      if (action.connection !== state.helloSeq) return state;
      if ((state.goalEpoch[action.sessionId] ?? 0) !== action.epoch) return state;
      if (state.goalPending[action.sessionId]) return state;
      return {
        ...state,
        goals: { ...state.goals, [action.sessionId]: action.goal },
        goalAwaiting: omitKey(state.goalAwaiting, action.sessionId),
        goalEpoch: {
          ...state.goalEpoch,
          [action.sessionId]: (state.goalEpoch[action.sessionId] ?? 0) + 1,
        },
      };
    }
    case 'events': {
      // Same rules as one event, applied in order. The intermediate states are
      // private to this call: React renders once, after the whole batch.
      let next = state;
      for (const message of action.messages) next = runsReducer(next, { type: 'event', message });
      return next;
    }
    case 'event': {
      const message = action.message;
      if (message.type === 'hello') return state;

      if (message.type === 'goal_update') {
        return {
          ...state,
          goals: { ...state.goals, [message.sessionId]: message.goal },
          goalPending: omitKey(state.goalPending, message.sessionId),
          goalAwaiting: omitKey(state.goalAwaiting, message.sessionId),
          goalEpoch: {
            ...state.goalEpoch,
            [message.sessionId]: (state.goalEpoch[message.sessionId] ?? 0) + 1,
          },
          goalLiveEpoch: {
            ...state.goalLiveEpoch,
            [message.sessionId]: (state.goalLiveEpoch[message.sessionId] ?? 0) + 1,
          },
        };
      }
      if (message.type === 'goal_state') {
        const sid = message.sessionId;
        const nextEpoch = (state.goalEpoch[sid] ?? 0) + 1;
        const nextLiveEpoch = (state.goalLiveEpoch[sid] ?? 0) + 1;
        if (message.pending) {
          return {
            ...state,
            goals: omitKey(state.goals, sid),
            goalPending: { ...state.goalPending, [sid]: true },
            goalAwaiting: omitKey(state.goalAwaiting, sid),
            goalEpoch: { ...state.goalEpoch, [sid]: nextEpoch },
            goalLiveEpoch: { ...state.goalLiveEpoch, [sid]: nextLiveEpoch },
          };
        }
        if (message.hasGoal) {
          return {
            ...state,
            goals: { ...state.goals, [sid]: message.goal ?? null },
            goalPending: omitKey(state.goalPending, sid),
            goalAwaiting: omitKey(state.goalAwaiting, sid),
            goalEpoch: { ...state.goalEpoch, [sid]: nextEpoch },
            goalLiveEpoch: { ...state.goalLiveEpoch, [sid]: nextLiveEpoch },
          };
        }
        return {
          ...state,
          goalPending: omitKey(state.goalPending, sid),
          goalAwaiting: { ...state.goalAwaiting, [sid]: true },
          goalEpoch: { ...state.goalEpoch, [sid]: nextEpoch },
          goalLiveEpoch: { ...state.goalLiveEpoch, [sid]: nextLiveEpoch },
        };
      }
      if (message.type === 'context_update') {
        return {
          ...state,
          contexts: { ...state.contexts, [message.sessionId]: message.usage },
        };
      }
      if (message.type === 'models_update') {
        return {
          ...state,
          models: { ...state.models, [capabilityKey(message.backend, message.cwd)]: message.models },
        };
      }
      if (message.type === 'commands_update') {
        return {
          ...state,
          commands: { ...state.commands, [capabilityKey(message.backend, message.cwd)]: message.commands },
        };
      }
      if (message.type === 'queue_state') {
        const key = queueKey(message.state.sessionId, message.state.runId);
        if (!key) return state;
        const queues = { ...state.queues };
        if (message.state.items.length === 0) delete queues[key];
        else queues[key] = message.state;
        return { ...state, queues };
      }
      if (message.type === 'run_interrupted') {
        return {
          ...state,
          interrupted: { ...state.interrupted, [message.sessionId]: true },
        };
      }
      if (message.type === 'session_mode') {
        // An idle mode change carries no run; keep any retained run view for
        // this session from overriding it in the composer's mode resolution.
        let changed = false;
        const runs = { ...state.runs };
        for (const [id, run] of Object.entries(runs)) {
          if (run.sessionId !== message.sessionId) continue;
          runs[id] = {
            ...run,
            permissionMode: message.permissionMode,
            planBaseMode: message.planBaseMode ?? null,
          };
          changed = true;
        }
        return changed ? { ...state, runs } : state;
      }
      if (message.type === 'session_deleted') {
        const runs = { ...state.runs };
        const order = state.order.filter((id) => {
          const run = runs[id];
          if (run?.sessionId === message.sessionId) {
            delete runs[id];
            return false;
          }
          return true;
        });
        const goals = omitKey(state.goals, message.sessionId);
        const goalPending = omitKey(state.goalPending, message.sessionId);
        const goalAwaiting = omitKey(state.goalAwaiting, message.sessionId);
        const goalEpoch = omitKey(state.goalEpoch, message.sessionId);
        const goalLiveEpoch = omitKey(state.goalLiveEpoch, message.sessionId);
        const contexts = { ...state.contexts };
        delete contexts[message.sessionId];
        return { ...state, runs, order, goals, goalPending, goalAwaiting, goalEpoch, goalLiveEpoch, contexts };
      }
      if (message.type === 'run_removed') {
        const kept = state.runs[message.runId];
        if (!kept || keepRunAfterSnapshot(kept)) return state;
        const runs = { ...state.runs };
        delete runs[message.runId];
        return {
          ...state,
          runs,
          order: state.order.filter((id) => id !== message.runId),
        };
      }
      // The server never accepted this run, so nothing exists to keep. This
      // has to come before `ensureRun`: building a run only to delete it would
      // also add it to `order`.
      if (message.type === 'error' && message.rejected && message.runId) {
        if (!state.runs[message.runId]) return state;
        const runs = { ...state.runs };
        delete runs[message.runId];
        return {
          ...state,
          runs,
          order: state.order.filter((id) => id !== message.runId),
        };
      }

      const runId = 'runId' in message && typeof message.runId === 'string' ? message.runId : null;
      // An error about a run this client does not track must not invent one
      // (aborting a run whose snapshot already expired would otherwise leave a
      // phantom "running" entry behind).
      if (runId && message.type === 'error' && !state.runs[runId]) return state;
      if (runId) {
        const run = ensureRun(state, runId, message);
        const next = applyRunEvent(run, message);
        const existed = Boolean(state.runs[runId]);
        let interrupted = state.interrupted;
        if (
          message.type === 'run_status' &&
          message.state !== 'idle' &&
          next.sessionId &&
          state.interrupted[next.sessionId]
        ) {
          interrupted = { ...state.interrupted };
          delete interrupted[next.sessionId];
        }
        const runs = { ...state.runs, [runId]: next };
        const order = existed ? state.order : [...state.order, runId];
        // The newest ended run still supplies the live tail and an edit anchor
        // until the transcript catches up. Runs before it only duplicate rows
        // the server already has, and a window left open for days would keep
        // every turn's items in memory.
        const settled =
          message.type === 'turn_end' && next.ended && next.sessionId
            ? pruneSettledRuns(runs, order, next.sessionId, runId)
            : { runs, order };
        return {
          ...state,
          interrupted,
          runs: settled.runs,
          order: settled.order,
        };
      }
      return state;
    }
    case 'run-snapshot': {
      if (action.runs.length === 0) return state;
      const runs = { ...state.runs };
      const order = [...state.order];
      const goals = { ...state.goals };
      const goalPending = { ...state.goalPending };
      const goalAwaiting = { ...state.goalAwaiting };
      const goalEpoch = { ...state.goalEpoch };
      const goalLiveEpoch = { ...state.goalLiveEpoch };
      const contexts = { ...state.contexts };
      for (const snapshot of action.runs) {
        const replayed = replaySnapshot(snapshot);
        const existing = runs[snapshot.runId];
        runs[snapshot.runId] = existing ? mergeSnapshotRun(existing, replayed, snapshot) : replayed;
        if (!existing) order.push(snapshot.runId);
        const sid = snapshot.sessionId;
        if (sid && snapshot.context) contexts[sid] = snapshot.context;
        if (!sid) continue;
        if (snapshot.goalPending) {
          delete goals[sid];
          delete goalAwaiting[sid];
          goalPending[sid] = true;
          goalEpoch[sid] = (goalEpoch[sid] ?? 0) + 1;
          goalLiveEpoch[sid] = (goalLiveEpoch[sid] ?? 0) + 1;
        } else if (Object.hasOwn(snapshot, 'goal')) {
          goals[sid] = snapshot.goal ?? null;
          delete goalPending[sid];
          delete goalAwaiting[sid];
          goalEpoch[sid] = (goalEpoch[sid] ?? 0) + 1;
          goalLiveEpoch[sid] = (goalLiveEpoch[sid] ?? 0) + 1;
        }
      }
      return { ...state, runs, order, goals, goalPending, goalAwaiting, goalEpoch, goalLiveEpoch, contexts };
    }
    case 'run-resync': {
      const snapshot = action.payload.run;
      const existing = state.runs[snapshot.runId];
      const run = runFromResync(action.payload, existing);
      const runs = { ...state.runs, [snapshot.runId]: run };
      const order = existing ? state.order : [...state.order, snapshot.runId];
      const goals = { ...state.goals };
      const goalEpoch = { ...state.goalEpoch };
      const contexts = { ...state.contexts };
      if (snapshot.sessionId && snapshot.context) contexts[snapshot.sessionId] = snapshot.context;
      if (snapshot.sessionId && Object.hasOwn(snapshot, 'goal')) {
        goals[snapshot.sessionId] = snapshot.goal ?? null;
        goalEpoch[snapshot.sessionId] = (goalEpoch[snapshot.sessionId] ?? 0) + 1;
      }
      return { ...state, runs, order, goals, goalEpoch, contexts };
    }
    case 'session-deleted': {
      const runs = { ...state.runs };
      const order = state.order.filter((id) => {
        if (runs[id]?.sessionId === action.sessionId) {
          delete runs[id];
          return false;
        }
        return true;
      });
      const goals = omitKey(state.goals, action.sessionId);
      const goalPending = omitKey(state.goalPending, action.sessionId);
      const goalAwaiting = omitKey(state.goalAwaiting, action.sessionId);
      const goalEpoch = omitKey(state.goalEpoch, action.sessionId);
      const goalLiveEpoch = omitKey(state.goalLiveEpoch, action.sessionId);
      const contexts = { ...state.contexts };
      delete contexts[action.sessionId];
      return { ...state, runs, order, goals, goalPending, goalAwaiting, goalEpoch, goalLiveEpoch, contexts };
    }
    case 'drop-run': {
      if (!state.runs[action.runId]) return state;
      const runs = { ...state.runs };
      delete runs[action.runId];
      return { ...state, runs, order: state.order.filter((id) => id !== action.runId) };
    }
    case 'set-time': {
      const run = state.runs[action.runId];
      if (!run) return state;
      return {
        ...state,
        runs: { ...state.runs, [action.runId]: { ...run, startedAt: action.startedAt } },
      };
    }
    default:
      return state;
  }
}

/** Latest run for a session (there can only be one active, but idle runs linger). */
export function runForSession(state: RunsMetaLike, sessionId: string | null): RunMetaView | null {
  if (!sessionId) return null;
  for (let i = state.order.length - 1; i >= 0; i--) {
    const run = state.runs[state.order[i]];
    if (run?.sessionId === sessionId) return run;
  }
  return null;
}

export function activeRunForSession(state: RunsMetaLike, sessionId: string | null): RunMetaView | null {
  const run = runForSession(state, sessionId);
  return run && !run.ended ? run : null;
}

/**
 * Whether the session list shows this run as running. The list keeps one
 * running signal: live background tasks the runtime still owns, or a turn
 * being worked on. A run paused with no live task is only waiting for the CLI
 * to wake it and stays idle in the list. A runtime may end the turn while its
 * background terminals keep running (the ended run only inventories them), so
 * live tasks count even when the run has ended.
 */
export function runRunningInList(run: Pick<RunView, 'ended' | 'paused' | 'backgroundTasks'>): boolean {
  return (run.backgroundTasks ?? 0) > 0 || (!run.ended && !run.paused);
}

/**
 * Whether the session list shows this conversation as running. A local Hermit
 * run always wins over the server-published control (which may lag), but only
 * a live run or one that still holds running background tasks counts as a
 * local hold: an ended run kept for its error/notice must not shadow what the
 * server says the session is doing. Without a local hold the unified control
 * decides.
 */
export function sessionRunningInList(
  summary: Pick<SessionSummary, 'control' | 'turnEnded' | 'runningSource'>,
  runs: readonly Pick<RunView, 'ended' | 'paused' | 'backgroundTasks'>[],
): boolean {
  const holds = runs.some((run) => !run.ended || (run.backgroundTasks ?? 0) > 0);
  if (holds) return runs.some(runRunningInList);
  return controlShowsRunning(summary);
}

/**
 * The single derivation of what a live run is waiting on. Shared by the live
 * process group head, the session list and the phone list so every surface
 * says the same thing at the same moment; the turn header only takes the
 * `sending` label and otherwise shows 工作中 with its clock.
 *
 * - `ended` / `paused` / `requires_action` keep their existing contracts; the
 *   action label belongs to the session list, not the turn header.
 * - `delivery: 'sending'` is the only label while the local send is in flight.
 * - A known stage names the startup phase; `running` without visible content
 *   says the prompt was handed over, and with visible content falls back to
 *   `awaitsModelResponse` for the gap between steps.
 * - An absent or unknown stage degrades to the legacy labels (no stage label,
 *   turn header keeps its old wording).
 */
export type WaitingKind =
  | 'ended'
  | 'paused'
  | 'requires_action'
  | 'sending'
  | 'starting'
  | 'preparing'
  | 'submitted'
  | 'awaiting'
  | 'working'
  | 'legacy';

export interface WaitingRun {
  paused: boolean;
  ended: boolean;
  status?: RunView['status'];
  stage?: RunStage;
  delivery?: 'sending';
  permissions: readonly unknown[];
  questions: readonly unknown[];
  approvals: readonly unknown[];
  backgroundTasks?: number;
}

export interface WaitingState {
  kind: WaitingKind;
  /** Label for the live group head (and the sending turn header); null means show none. */
  label: string | null;
  /** Second line for the session list (same source as `activityLabel`). */
  activity: string | null;
}

function hasVisibleContent(items: readonly Item[], turnId?: string): boolean {
  for (const item of currentTurnAssistants(items, turnId)) {
    for (const block of item.blocks) {
      if (block.kind === 'tool') return true;
      if (block.text.trim()) return true;
    }
  }
  return false;
}

/** The live group head's base label while a staged run is working. */
function workingLabel(items: readonly Item[], turnId?: string): string | null {
  const blocks = currentTurnAssistants(items, turnId).flatMap((item) => item.blocks);
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i];
    if (block?.kind === 'tool' && block.running) return liveActivityLabel(toolCategory(block.name));
  }
  const last = blocks[blocks.length - 1];
  // Streaming prose has no waiting label; the group head stays out of the way.
  if (last?.kind === 'text' && last.text.trim()) return null;
  return liveActivityLabel('thinking');
}

export function waitingState(run: WaitingRun, items: readonly Item[], turnId?: string): WaitingState {
  if (run.ended) return { kind: 'ended', label: null, activity: null };
  if (run.paused) {
    // The spinner is already off for a paused run; name what it is waiting on.
    // With no live task left, the run is waiting for the CLI to answer a
    // settled notification — its wake-up turn can be preceded by real work
    // (auto-compaction on a large transcript takes minutes).
    const label = waitingActivityLabel(run.backgroundTasks);
    return { kind: 'paused', label, activity: label };
  }
  if (
    run.status === 'requires_action' ||
    run.permissions.length > 0 ||
    run.questions.length > 0 ||
    run.approvals.length > 0
  ) {
    // Still running by status, but the next move is the reader's. The action
    // label belongs to the session list; the turn header keeps its legacy row.
    return { kind: 'requires_action', label: null, activity: t`等待你处理` };
  }
  if (run.delivery === 'sending') {
    const label = t`发送中`;
    return { kind: 'sending', label, activity: label };
  }
  const stage = knownStage(run.stage);
  if (stage === 'starting' || stage === 'preparing') {
    const label = waitingStageLabel(stage);
    return { kind: stage, label, activity: label };
  }
  if (stage === 'running') {
    if (!hasVisibleContent(items, turnId)) {
      const label = t`已交给运行时，等待输出`;
      return { kind: 'submitted', label, activity: label };
    }
    if (awaitsModelResponse(items, turnId)) {
      const label = waitingStageLabel('running');
      return { kind: 'awaiting', label, activity: label };
    }
    return { kind: 'working', label: workingLabel(items, turnId), activity: latestStep(items, turnId) };
  }
  // Absent or unknown stage: an older server, an external writer or a harness
  // that reports none. Keep the legacy labels and let the turn header say 工作中.
  const activity = awaitsModelResponse(items, turnId) ? waitingStageLabel('running') : latestStep(items, turnId);
  return { kind: 'legacy', label: null, activity };
}

/**
 * The subset of a run a list row needs. Kept structural so a RunView is
 * assignable without the selector knowing about pending-request shapes.
 */
interface ActivityRun {
  sessionId: string | null;
  local?: boolean;
  streaming?: boolean;
  paused: boolean;
  ended: boolean;
  status?: RunView['status'];
  stage?: RunStage;
  delivery?: 'sending';
  items: Item[];
  currentTurnId?: string;
  permissions: readonly unknown[];
  questions: readonly unknown[];
  approvals: readonly unknown[];
  backgroundTasks?: number;
}

/**
 * A run's live step is a pure function of its own items, and the object
 * identity changes only when the run changed. Cache on that identity so a
 * render that touches every running session still scans only what moved.
 * The active locale is part of the key because the labels are translated.
 */
const activityByRun = new WeakMap<ActivityRun, { locale: string; text: string | null }>();

function activityTextForRun(run: ActivityRun): string | null {
  const locale = getLocale();
  const cached = activityByRun.get(run);
  if (cached && cached.locale === locale) return cached.text;
  const text = waitingState(run, run.items, run.currentTurnId).activity;
  activityByRun.set(run, { locale, text });
  return text;
}

/**
 * Live step text per session for the phone list's second line. Only Hermit
 * runs have this data; an external terminal/Desktop turn falls back to the
 * server's `preview`. Derived on the client so no token-level list refresh or
 * protocol message is added. Currently a reserved/test-only entry point (no
 * production caller); kept as the pure derivation the phone list can share.
 */
export function sessionActivities(
  state: {
    readonly order: readonly string[];
    readonly runs: Readonly<Record<string, ActivityRun>>;
  },
  include?: (run: ActivityRun) => boolean,
): Map<string, string> {
  // A session can briefly own two runs (the ended one lingers). The last run
  // in `order` is the one the composer and transcript use.
  const latest = new Map<string, ActivityRun>();
  for (const runId of state.order) {
    const run = state.runs[runId];
    if (run?.sessionId) latest.set(run.sessionId, run);
  }
  const out = new Map<string, string>();
  for (const [sessionId, run] of latest) {
    if (run.ended) continue;
    if (include && !include(run)) continue;
    const text = activityTextForRun(run);
    if (text) out.set(sessionId, text);
  }
  return out;
}

/** Whether two activity maps say the same thing, for reference stability. */
export function sameSessionActivities(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const [sessionId, text] of a) {
    if (b.get(sessionId) !== text) return false;
  }
  return true;
}

function pendingForSession(
  state: RunsMetaLike,
  sessionId: string,
): {
  approvals: ApprovalRequest[];
  questions: PendingQuestion[];
  permissions: PendingPermission[];
  run: RunMetaView | null;
} {
  const run = activeRunForSession(state, sessionId);
  if (!run) {
    return { approvals: [], questions: [], permissions: [], run: null };
  }
  return {
    approvals: run.approvals,
    questions: run.questions,
    permissions: run.permissions,
    run,
  };
}

function pendingCount(state: RunsMetaLike, sessionId: string): number {
  const pending = pendingForSession(state, sessionId);
  return pending.approvals.length + pending.questions.length + pending.permissions.length;
}

export function totalPending(state: RunsMetaLike): number {
  let total = 0;
  for (const run of Object.values(state.runs)) {
    if (run.ended) continue;
    total += run.approvals.length + run.questions.length + run.permissions.length;
  }
  return total;
}

export function pendingCountsForSessions(state: RunsMetaLike, sessionIds: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const id of sessionIds) counts[id] = pendingCount(state, id);
  for (const run of Object.values(state.runs)) {
    if (run.ended || !run.sessionId) continue;
    const count = run.approvals.length + run.questions.length + run.permissions.length;
    if (count > 0) counts[run.sessionId] = Math.max(counts[run.sessionId] ?? 0, count);
  }
  return counts;
}

export function pendingSessions(state: RunsMetaLike): string[] {
  const sessions = new Set<string>();
  for (const run of Object.values(state.runs)) {
    if (run.ended || !run.sessionId) continue;
    if (run.approvals.length + run.questions.length + run.permissions.length > 0) {
      sessions.add(run.sessionId);
    }
  }
  return [...sessions];
}

function sameUserMessage(a: Item, b: Item): boolean {
  if (a.kind !== 'user' || b.kind !== 'user') return false;
  if (a.text !== b.text) return false;
  if (!a.timestamp || !b.timestamp) return true;
  const at = new Date(a.timestamp).getTime();
  const bt = new Date(b.timestamp).getTime();
  if (!Number.isFinite(at) || !Number.isFinite(bt)) return true;
  return Math.abs(at - bt) < 120_000;
}

/**
 * Append live items that are not in the persisted transcript. While a run is
 * active this is simply the tail; right after `turn_end` the jsonl can lag, so
 * unmatched items stay visible until the next detail refresh.
 *
 * Identity comes first: transcript assistant items and SDK items both use the
 * Anthropic message id. Content signatures are only a fallback for older
 * transcripts without ids.
 */
function assistantKey(item: Item): string {
  return item.kind === 'assistant' ? (item.messageId ?? item.id) : item.id;
}

function itemSignature(item: Item): string | null {
  if (item.kind === 'assistant') {
    const parts = item.blocks
      .map((block) => {
        if (block.kind === 'text') return block.text.trim() ? `t:${block.text.trim()}` : '';
        if (block.kind === 'thinking') return block.text.trim() ? `k:${block.text.trim()}` : '';
        if (block.kind === 'tool') return `u:${block.id}`;
        return '';
      })
      .filter(Boolean);
    return parts.length > 0 ? `a:${parts.join('|')}` : null;
  }
  if (item.kind === 'question') {
    return `q:${item.questions.map((question) => question.question).join('|')}`;
  }
  return null;
}

export function mergeAssistantItem(
  detail: Extract<Item, { kind: 'assistant' }>,
  live: Extract<Item, { kind: 'assistant' }>,
  questionTools: Set<string>,
): Extract<Item, { kind: 'assistant' }> {
  const mergedBlocks: Block[] = detail.blocks.map((block) => ({ ...block }));
  const usedLive = new Set<number>();

  const liveBlock = (predicate: (block: Block) => boolean): [Block, number] | null => {
    for (let i = 0; i < live.blocks.length; i += 1) {
      if (usedLive.has(i)) continue;
      const block = live.blocks[i];
      if (predicate(block)) {
        usedLive.add(i);
        return [block, i];
      }
    }
    return null;
  };

  for (let i = 0; i < mergedBlocks.length; i += 1) {
    const block = mergedBlocks[i];
    if (block.kind === 'tool') {
      if (questionTools.has(block.id)) continue;
      const match = liveBlock((candidate) => candidate.kind === 'tool' && candidate.id === block.id);
      if (!match || match[0].kind !== 'tool') continue;
      const liveTool = match[0];
      // The live block is this run's truth for a tool that is still executing:
      // the transcript row is written before the tool runs, so the disk copy
      // always says `running: false`. Preferring it used to blank the row's
      // spinner and the digest's current step whenever a detail refresh landed
      // mid-tool. `turn_end` settles the live copy, so this cannot outlive the
      // run.
      const liveInput =
        liveTool.input && typeof liveTool.input === 'object' && Object.keys(liveTool.input).length > 0
          ? liveTool.input
          : block.input;
      const result = block.result !== undefined ? block.result : liveTool.result;
      mergedBlocks[i] = {
        ...block,
        ...(block.result === undefined && liveTool.result !== undefined
          ? { result: liveTool.result, ...(liveTool.isError !== undefined ? { isError: liveTool.isError } : {}) }
          : {}),
        input: liveInput,
        // A tool that already returned cannot be running again; a stale live
        // flag must not override the persisted result.
        running: result !== undefined ? false : (liveTool.running ?? block.running),
        ...(liveTool.images && liveTool.images.length > 0
          ? {
              images: [
                ...(block.images ?? []),
                ...liveTool.images.filter((image) => !(block.images ?? []).some((known) => known.id === image.id)),
              ],
            }
          : {}),
      };
      continue;
    }
    if (block.kind === 'text' || block.kind === 'thinking') {
      const channel = block.kind;
      const match = liveBlock((candidate) => candidate.kind === channel);
      if (!match || match[0].kind !== channel) continue;
      const liveBlockValue = match[0];
      mergedBlocks[i] =
        liveBlockValue.text.length > block.text.length ? { ...block, text: liveBlockValue.text } : block;
      if (block.kind === 'thinking' && liveBlockValue.kind === 'thinking') {
        mergedBlocks[i] = {
          ...mergedBlocks[i],
          done: block.done === true || liveBlockValue.done === true,
          // Only the live stream knows when the block started; the transcript
          // row is written when it finished. Keep it across the merge so the
          // running row can show its clock.
          ...(liveBlockValue.startedAt ? { startedAt: liveBlockValue.startedAt } : {}),
        } as Block;
      }
    }
  }

  const tail: Block[] = [];
  live.blocks.forEach((block, index) => {
    if (usedLive.has(index)) return;
    if (block.kind === 'tool') return;
    if (block.kind === 'text' && !block.text.trim()) return;
    if (block.kind === 'thinking' && !block.text.trim()) return;
    tail.push(block);
  });

  return {
    ...detail,
    blocks: [...mergedBlocks, ...tail],
  };
}

/**
 * Test mirror of the item-level merge; not the production merge path (the
 * view merges through `mergeViewRows`). Its behavior may and now does differ
 * from `mergeViewRows` (no current-turn anchoring); kept for tests that pin
 * item-level content dedupe rules.
 */
export function mergeItems(
  detail: Item[],
  live: Item[],
  options: { userDedupe?: 'content' | 'id'; leadUserIds?: ReadonlySet<string> } = {},
): Item[] {
  if (live.length === 0) return detail;
  const userDedupe = options.userDedupe ?? 'content';
  const ids = new Set(detail.map((item) => item.id));
  const detailUserIds = new Set(detail.filter((item) => item.kind === 'user').map((item) => item.id));
  const assistantPositions = new Map<string, number>();
  const questionTools = new Set<string>();
  detail.forEach((item, index) => {
    if (item.kind === 'assistant') assistantPositions.set(assistantKey(item), index);
    if (item.kind === 'question' && item.toolUseId) questionTools.add(item.toolUseId);
  });

  // Fallback signatures stay scoped to the current turn. Start at the live
  // turn's user message when possible; otherwise use the recent suffix.
  let suffixStart = Math.max(0, detail.length - live.length - 4);
  const firstLiveUser = live.find((item) => item.kind === 'user');
  if (firstLiveUser) {
    for (let i = detail.length - 1; i >= 0; i -= 1) {
      const existing = detail[i];
      if (existing.kind === 'user' && sameUserMessage(existing, firstLiveUser)) {
        suffixStart = i;
        break;
      }
    }
  }
  const signatures = new Map<string, number>();
  for (const item of detail.slice(suffixStart)) {
    const signature = itemSignature(item);
    if (signature) signatures.set(signature, (signatures.get(signature) ?? 0) + 1);
  }

  // An optimistic question item is appended on `question_resolved`; the
  // transcript may already contain the same tool_use row without answers.
  const questionPositions = new Map<string, number>();
  const questionSignatures = new Map<string, number[]>();
  detail.forEach((item, index) => {
    if (item.kind !== 'question') return;
    if (item.toolUseId) questionPositions.set(item.toolUseId, index);
    if (index < suffixStart) return;
    const signature = itemSignature(item);
    if (!signature) return;
    const positions = questionSignatures.get(signature) ?? [];
    positions.push(index);
    questionSignatures.set(signature, positions);
  });
  const mergedQuestions = new Set<number>();
  for (const item of live) {
    if (item.kind === 'question' && item.toolUseId) questionTools.add(item.toolUseId);
  }

  // A prompt the transcript has no row for (a native goal condition) still
  // opened the turn its run produced, so appending it would put it below its
  // own output. Locate that turn through a live assistant row the transcript
  // already has, then walk back over the turn's rows so a notice or a steered
  // row at its head is not jumped over. With no matched row yet there is no
  // output above it either, and the tail is the right place.
  let leadPosition: number | undefined;
  if (options.leadUserIds && options.leadUserIds.size > 0) {
    for (const item of live) {
      if (item.kind !== 'assistant') continue;
      const position = assistantPositions.get(assistantKey(item));
      if (position === undefined) continue;
      const turnId = detail[position].turnId;
      let start = position;
      while (turnId !== undefined && start > 0 && detail[start - 1].turnId === turnId) start -= 1;
      if (leadPosition === undefined || start < leadPosition) leadPosition = start;
    }
  }

  const merged = detail.slice();
  const leads: Item[] = [];
  for (const item of live) {
    if (item.kind === 'user') {
      // While an edit anchor is active the transcript may already hold the new
      // prompt. Content equality is wrong there: the user may have re-sent the
      // same words, and the id is the only identity.
      const duplicate =
        userDedupe === 'id' ? detailUserIds.has(item.id) : detail.some((existing) => sameUserMessage(existing, item));
      if (duplicate) continue;
      if (leadPosition !== undefined && options.leadUserIds?.has(item.id)) {
        leads.push(item);
        continue;
      }
    }
    if (item.kind === 'assistant') {
      const position = assistantPositions.get(assistantKey(item));
      if (position !== undefined) {
        const existing = merged[position];
        if (existing?.kind === 'assistant') {
          merged[position] = mergeAssistantItem(existing, item, questionTools);
        }
        continue;
      }
      const blocks = item.blocks.filter((block) => !(block.kind === 'tool' && questionTools.has(block.id)));
      if (blocks.length === 0) continue;
      if (ids.has(item.id)) continue;
      ids.add(item.id);
      merged.push({ ...item, blocks });
      continue;
    }
    if (item.kind === 'question') {
      const signature = itemSignature(item);
      const position =
        (item.toolUseId ? questionPositions.get(item.toolUseId) : undefined) ??
        (signature ? questionSignatures.get(signature)?.find((index) => !mergedQuestions.has(index)) : undefined);
      if (position !== undefined) {
        mergedQuestions.add(position);
        const existing = merged[position];
        if (existing?.kind === 'question') {
          merged[position] = {
            ...existing,
            ...(item.answers ? { answers: item.answers } : {}),
            ...(item.annotations ? { annotations: item.annotations } : {}),
            ...(item.skipped ? { skipped: true } : {}),
            ...(item.rejected ? { rejected: true } : {}),
          };
        }
        continue;
      }
      if (ids.has(item.id)) continue;
      ids.add(item.id);
      merged.push(item);
      continue;
    }
    if (ids.has(item.id)) continue;
    const signature = itemSignature(item);
    if (signature) {
      const remaining = signatures.get(signature) ?? 0;
      if (remaining > 0) {
        signatures.set(signature, remaining - 1);
        continue;
      }
    }
    ids.add(item.id);
    merged.push(item);
  }
  if (leadPosition !== undefined && leads.length > 0) merged.splice(leadPosition, 0, ...leads);
  return merged;
}

export interface EditAnchor {
  runId: string;
  editFrom: string;
  editFromAt?: string;
}

/**
 * The edit anchor for a session: the most recent run that replaced a prompt.
 * It survives later runs in the same session; once the transcript follows the
 * new branch the anchor's row is gone from `detail`, so trimming is a no-op
 * and the anchor only keeps live-run merging scoped to the right runs.
 */
export function editAnchorForSession(state: RunsMetaLike, sessionId: string | null): EditAnchor | null {
  if (!sessionId) return null;
  for (let i = state.order.length - 1; i >= 0; i -= 1) {
    const run = state.runs[state.order[i]];
    if (!run || run.sessionId !== sessionId) continue;
    if (typeof run.editFrom === 'string') {
      return {
        runId: run.runId,
        editFrom: run.editFrom,
        ...(run.editFromAt ? { editFromAt: run.editFromAt } : {}),
      };
    }
  }
  return null;
}

/**
 * Drop the edited branch from `detail`. The first item carrying the edited
 * row's id and everything after it belongs to the old branch; the run's own
 * items carry the replacement. A window that never loaded that row (an older
 * page, a second window) cuts at the first row written after it instead, using
 * the edited row's timestamp. Returns the input array unchanged when the
 * transcript has already switched to the new branch.
 */
export function trimFromEdit(items: Item[], editFrom: string, editFromAt?: string): Item[] {
  const index = items.findIndex((item) => item.id === editFrom);
  if (index !== -1) return items.slice(0, index);
  if (!editFromAt) return items;
  const editedAt = Date.parse(editFromAt);
  if (!Number.isFinite(editedAt)) return items;
  const later = items.findIndex((item) => {
    if (!item.timestamp) return false;
    const at = Date.parse(item.timestamp);
    return Number.isFinite(at) && at >= editedAt;
  });
  return later === -1 ? items : items.slice(0, later);
}

/**
 * Live items for a session, scoped to an edit anchor: only the anchor run and
 * the runs that came after it are merged, and a run that replaced a different
 * prompt is skipped so a superseded branch cannot leak back in.
 */
export function runItemsForSession(
  state: RunsState,
  sessionId: string | null,
  anchorRunId: string,
  anchorEditFrom: string,
): Item[] {
  if (!sessionId) return [];
  const start = state.order.indexOf(anchorRunId);
  if (start === -1) return [];
  const merged: Item[] = [];
  const ids = new Set<string>();
  for (let i = start; i < state.order.length; i += 1) {
    const run = state.runs[state.order[i]];
    if (!run || run.sessionId !== sessionId) continue;
    if (typeof run.editFrom === 'string' && run.editFrom !== anchorEditFrom) continue;
    for (const item of run.items) {
      if (ids.has(item.id)) continue;
      ids.add(item.id);
      merged.push(item);
    }
  }
  return merged;
}
