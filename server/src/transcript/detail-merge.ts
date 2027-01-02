import type {
  AgentBackend,
  BackgroundTaskInfo,
  ContextUsage,
  PermissionMode,
  SessionActivity,
  SessionControl,
  SessionPromptSummary,
  SessionSummary,
  SessionTurnState,
  ContentOrder,
} from '@hermit/protocol';
import { settleStaleTasks, writerStartedAt } from '../http/stale-tasks.js';
import { mergeRunStatus, mergeWaitingState } from '../http/summary-status.js';
import { canonicalModel } from '../claude/parser-context.js';

/**
 * Keys that only app-state/dynamic overlays can produce. A raw transcript
 * summary never carries them, and `mergeSummaryFromSnapshot` only spreads
 * them conditionally, so leaving an old value on the base would survive a
 * clear (unpin, read, archive restore, model/effort reset).
 */
export const STATE_DERIVED_SUMMARY_KEYS = [
  'pinnedAt',
  'archivedAt',
  'unreadAt',
  'unreadContentOrder',
  'unreadEpoch',
  'waitingEpisode',
  'waitingAcked',
  'effort',
  'preferredEffort',
  'fastMode',
  'preferredFastMode',
  'ultracode',
  'preferredUltracode',
  'backgroundOwned',
  'originRunId',
] as const;

/**
 * Serializable inputs the detail/state-write responses overlay on top of a
 * transcript summary. Captured on the main thread at request start, sent to
 * the interactive transcript worker, and folded there by the same pure
 * functions the main-thread list reads use.
 */
export interface SnapshotExternalOwner {
  alive: boolean;
  busy: boolean;
  held: boolean;
  source: string;
  pid: number;
  statusUpdatedAt: number;
  waitingFor: string | null;
  startedAt: number | null;
}

export interface SnapshotRunState {
  isWorking: boolean;
  isRunning: boolean;
  runStartedAt: string | null;
  sessionActivity: SessionActivity | null;
  taskSnapshot: BackgroundTaskInfo[] | null;
}

export interface SnapshotSessionState {
  pinnedAt?: string;
  archivedAt?: string;
  backend?: AgentBackend;
  origin?: 'run';
  originRunId?: string;
  projectPath?: string;
  titleSeed?: string;
  createdAt?: string;
  unreadAt?: string;
  unreadContentOrder?: ContentOrder;
  unreadEpoch?: string;
  waitingAck?: string;
  model?: string | null;
  effort?: string | null;
  preferredEffort?: string | null;
  fastMode?: boolean;
  preferredFastMode?: boolean | null;
  ultracode?: boolean;
  preferredUltracode?: boolean | null;
  permissionMode?: PermissionMode | null;
  planBaseMode?: PermissionMode | null;
  bypassAvailable?: boolean;
  context?: ContextUsage | null;
  updatedAt?: string;
}

export interface SnapshotTaskInventory {
  tasks: BackgroundTaskInfo[];
  updatedAt: string;
}

export interface TranscriptDynamicSnapshot {
  state: SnapshotSessionState;
  external: SnapshotExternalOwner | null;
  run: SnapshotRunState;
  promptBinding: SessionPromptSummary | null;
  liveActivity: SessionActivity | null;
  taskInventory: SnapshotTaskInventory | null;
  /** Whether the session id is in the read model's listed projection. */
  projectionListed: boolean;
  /** Origin summary for a run-created session, when the state record carries one. */
  originSummary: SessionSummary | null;
  /** `snapshot.run.isRunning || snapshot.external?.alive === true`. */
  live: boolean;
  /** `writerStartedAt(runStartedAt, external)`. */
  ownerStartedAt: string | null;
  /** Backend recorded in app state, if any (used for harness dispatch). */
  recordedBackend: AgentBackend | null;
  /** Whether a Claude background job currently owns this session's work. */
  backgroundOwned?: boolean;
  /** Unified session occupancy control, captured on the main thread. */
  control?: SessionControl | null;
  /** Authoritative live/completed turn working time for the state plane. */
  turnState?: SessionTurnState | null;
  /** Reserved runtime-owned state source (P2c). */
  runtimeState?: Record<string, unknown> | null;
}

const PERMISSION_MODES = new Set(['default', 'plan', 'acceptEdits', 'bypassPermissions', 'dontAsk', 'auto']);

function isPermissionModeValue(value: unknown): value is PermissionMode {
  return typeof value === 'string' && PERMISSION_MODES.has(value);
}

/** Whether the session's open turn is driven by an external writer. */

/** The start of the writer that owns the session (Hermit run or external). */
export function snapshotOwnerStartedAt(
  runStartedAt: string | null,
  external: SnapshotExternalOwner | null,
): string | null {
  return writerStartedAt(runStartedAt, external);
}

/** Running tasks come from the live run, then persisted inventory, then transcript. */
export function mergeTaskListsPure(
  primary: readonly BackgroundTaskInfo[] | undefined,
  secondary: readonly BackgroundTaskInfo[] | undefined,
): BackgroundTaskInfo[] | undefined {
  if (!primary?.length) return secondary?.length ? [...secondary] : undefined;
  if (!secondary?.length) return [...primary];
  const merged = new Map<string, BackgroundTaskInfo>();
  for (const task of secondary) merged.set(task.taskId, task);
  for (const task of primary) {
    const older = merged.get(task.taskId);
    if (!older) {
      merged.set(task.taskId, task);
      continue;
    }
    const next: BackgroundTaskInfo = { ...older, ...task };
    if (!next.toolUseId && older.toolUseId) next.toolUseId = older.toolUseId;
    if (!next.subagentType && older.subagentType) next.subagentType = older.subagentType;
    if (!next.parentTaskId && older.parentTaskId) next.parentTaskId = older.parentTaskId;
    if (!next.command && older.command) next.command = older.command;
    if (!next.description && older.description) next.description = older.description;
    merged.set(task.taskId, next);
  }
  return sortTaskListPure([...merged.values()]);
}

export function markStaleTasksPure(tasks: readonly BackgroundTaskInfo[]): BackgroundTaskInfo[] {
  return tasks.map((task) =>
    task.status === 'running' ? { ...task, status: 'unknown' as const, terminalReason: 'unknown' as const } : task,
  );
}

export function sortTaskListPure(tasks: readonly BackgroundTaskInfo[]): BackgroundTaskInfo[] {
  const running: BackgroundTaskInfo[] = [];
  const settled: BackgroundTaskInfo[] = [];
  for (const task of tasks) (task.status === 'running' ? running : settled).push(task);
  settled.sort((a, b) => (b.endedAt ?? '').localeCompare(a.endedAt ?? ''));
  return [...running, ...settled];
}

export function sessionTaskViewFromSnapshot(
  transcriptTasks: BackgroundTaskInfo[] | undefined,
  snapshot: TranscriptDynamicSnapshot,
): { tasks?: BackgroundTaskInfo[]; tasksStale: boolean } {
  const live = snapshot.run.taskSnapshot;
  const stored = snapshot.taskInventory;
  const observed = mergeTaskListsPure(live ?? undefined, stored?.tasks);
  const merged = mergeTaskListsPure(observed, transcriptTasks);
  const stale = !snapshot.run.isRunning && (stored?.tasks.some((task) => task.status === 'running') ?? false);
  return { ...(merged ? { tasks: stale ? markStaleTasksPure(merged) : merged } : {}), tasksStale: stale };
}

export function mergeSummaryFromSnapshot(
  summary: SessionSummary,
  snapshot: TranscriptDynamicSnapshot,
  backgroundOwned: boolean,
): SessionSummary {
  const state = snapshot.state;
  const stateContext = state.context
    ? {
        ...state.context,
        source: state.context.source ?? ('sdk' as const),
        ...(state.context.contextAt ? { contextAt: state.context.contextAt } : {}),
      }
    : null;
  const summaryContext = summary.context ?? null;
  const stateAt = stateContext?.contextAt ? Date.parse(stateContext.contextAt) : 0;
  const summaryAt = summaryContext?.contextAt ? Date.parse(summaryContext.contextAt) : 0;
  let context = stateContext && (!summaryContext || stateAt >= summaryAt) ? stateContext : summaryContext;
  if (
    context &&
    stateContext &&
    context !== stateContext &&
    context.source === 'transcript' &&
    canonicalModel(stateContext.model) !== '' &&
    canonicalModel(stateContext.model) === canonicalModel(context.model)
  ) {
    context = {
      ...context,
      maxTokens: stateContext.maxTokens,
      percentage: Math.min(100, Math.round((context.usedTokens / stateContext.maxTokens) * 1000) / 10),
      ...(stateContext.autoCompactThreshold !== undefined
        ? { autoCompactThreshold: stateContext.autoCompactThreshold }
        : {}),
      ...(stateContext.isAutoCompactEnabled !== undefined
        ? { isAutoCompactEnabled: stateContext.isAutoCompactEnabled }
        : {}),
    };
  }
  const external = snapshot.external ?? undefined;
  const status = mergeRunStatus(snapshot.run.isWorking, snapshot.run.isRunning, external, summary.turnEnded === true);
  const waiting = mergeWaitingState(status, external, state.waitingAck);
  const systemPrompt = snapshot.promptBinding;
  const storedMode = isPermissionModeValue(state.permissionMode) ? state.permissionMode : null;
  const liveActivity = snapshot.liveActivity ?? snapshot.run.sessionActivity;
  const { control: _previousControl, originRunId: _previousOriginRunId, ...baseSummary } = summary;
  return {
    ...baseSummary,
    ...status,
    ...waiting,
    ...(backgroundOwned ? { backgroundOwned: true } : {}),
    ...(snapshot.control ? { control: snapshot.control } : {}),
    ...(state.originRunId ? { originRunId: state.originRunId } : {}),
    ...(storedMode
      ? {
          permissionMode: storedMode,
          planBaseMode: state.planBaseMode ?? null,
          ...(state.bypassAvailable !== undefined ? { bypassAvailable: state.bypassAvailable } : {}),
        }
      : {}),
    ...(state.pinnedAt ? { pinnedAt: state.pinnedAt } : {}),
    ...(state.archivedAt ? { archivedAt: state.archivedAt } : {}),
    ...(state.unreadAt ? { unreadAt: state.unreadAt } : {}),
    ...(state.unreadContentOrder ? { unreadContentOrder: state.unreadContentOrder } : {}),
    ...(state.unreadEpoch ? { unreadEpoch: state.unreadEpoch } : {}),
    preferredModel: state.model ?? null,
    ...(state.effort !== undefined ? { effort: state.effort } : {}),
    ...(state.preferredEffort !== undefined ? { preferredEffort: state.preferredEffort } : {}),
    ...(state.fastMode !== undefined ? { fastMode: state.fastMode } : {}),
    ...(state.preferredFastMode !== undefined ? { preferredFastMode: state.preferredFastMode } : {}),
    ...(state.ultracode !== undefined ? { ultracode: state.ultracode } : {}),
    ...(state.preferredUltracode !== undefined ? { preferredUltracode: state.preferredUltracode } : {}),
    ...(systemPrompt ? { systemPrompt } : {}),
    ...(liveActivity ? { activity: liveActivity } : {}),
    context,
  };
}

/** Settle transcript task ownership against the captured writer snapshot. */
export function stripStateDerivedFields(base: SessionSummary): SessionSummary {
  const out: Record<string, unknown> = { ...base };
  for (const key of STATE_DERIVED_SUMMARY_KEYS) delete out[key];
  return out as unknown as SessionSummary;
}

export function settleSnapshotTasks(
  tasks: BackgroundTaskInfo[] | undefined,
  snapshot: TranscriptDynamicSnapshot,
  resumedAt?: ReadonlyMap<string, string>,
): BackgroundTaskInfo[] | undefined {
  return settleStaleTasks(tasks, {
    alive: snapshot.live,
    ownerStartedAt: snapshot.ownerStartedAt,
    ...(resumedAt ? { resumedAt } : {}),
  });
}
