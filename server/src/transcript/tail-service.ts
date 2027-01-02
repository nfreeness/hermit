/**
 * Assembles `session_tail` frames, dynamic `session_tail_state` frames, and
 * tail-first HTTP responses from the versioned read-model projection. Static
 * content (items + bounded metadata) is versioned by `metaVersion`/`contentOrder`;
 * only the dynamic pending-tool overlay and `stateOrder` are applied per response.
 */
import type {
  BackgroundTaskInfo,
  ContentOrder,
  Order,
  ServerMsg,
  SessionSummary,
  SessionTailData,
  SessionTailSkipClass,
  SessionTailSkipReason,
  SessionTurnState,
  StateOrder,
} from '@hermit/protocol';
import { orderEquals } from '@hermit/protocol';
import {
  ensureModelTail,
  isTailListable,
  loadModelTail,
  readModelTail,
  readModelTailMeta,
  resolveFullTailMeta,
  validateModelTailForOpen,
  type FullTailMetaResult,
  type ReadModelTailView,
} from '../read-model/index.js';
import type { TailMetaData } from '../read-model/store.js';
import { getSnapshot } from '../read-model/model.js';
import { applyRecordedTurnDurations } from './turn-duration-overlay.js';
import { withSubagentChangesAsync } from '../claude/turn-review.js';
import {
  mergeSummaryFromSnapshot,
  sessionTaskViewFromSnapshot,
  settleSnapshotTasks,
  sortTaskListPure,
  stripStateDerivedFields,
  type TranscriptDynamicSnapshot,
} from './detail-merge.js';
import { readTurnDurations } from '../state/turn-durations.js';
import { getDetailClock, hasDetailClock } from './detail-clock.js';
import { getDetailVersions } from './detail-version.js';
import { overlayTailData, fitTailMetadata, TAIL_FRAME_MAX_BYTES, type MetadataFit } from './tail-projection.js';
import { normalizeTailWindowRequest, sliceTailWindow, type TailWindowRequest } from './tail-window.js';

export interface TailCapture {
  snapshot: TranscriptDynamicSnapshot;
  stateOrder: StateOrder;
}

export interface TailFrameOptions {
  acceptMetadataPartial: boolean;
  /** Skip returning items unchanged when the caller already knows this version. */
  known?: { metaVersion?: string; contentOrder?: ContentOrder };
  /** Suppress the frame when the known version matches. */
  currentCheck?: boolean;
  /** Dynamic snapshot for settling task status in the response overlay. */
  snapshot?: TranscriptDynamicSnapshot | (() => TranscriptDynamicSnapshot);
  /** Shared capture: snapshot and state order assigned in one synchronous block. */
  capture?: () => TailCapture;
  resumedAt?:
    | ReadonlyMap<string, string>
    | (() => ReadonlyMap<string, string> | undefined | Promise<ReadonlyMap<string, string> | undefined>);
  /** Client soft window; defaults to the old-client 80 / 128 KiB shape. */
  window?: TailWindowRequest;
  /** Active/user-visible open: jumps the tail lane and bounds metadata waiting. */
  priority?: boolean;
  /** The caller's watch token is no longer current; do not start new tail reads. */
  stale?: () => boolean;
}

export interface BuiltTailFrame {
  metaVersion: string;
  contentOrder: ContentOrder;
  metadataComplete: boolean;
  metadataPartial?: boolean;
  metadataOmitted?: { turns?: number; branches?: number; tasks?: number };
  updatedItemsComplete: boolean;
  tail: SessionTailData;
  bytes: number;
  stateOrder: StateOrder;
  releaseOrder: Order;
  /** Captured dynamic snapshot used to assemble this frame (not serialized). */
  snapshot: TranscriptDynamicSnapshot | undefined;
  /** Merged task view from the same capture, for tail-first HTTP responses. */
  tasks?: BackgroundTaskInfo[];
  tasksStale: boolean;
  tasksComplete: boolean;
}

export type TailFetchResult =
  | { kind: 'tail'; frame: BuiltTailFrame }
  | { kind: 'busy' }
  | { kind: 'current'; metaVersion: string; contentOrder: ContentOrder; stateOrder: StateOrder; releaseOrder: Order }
  | {
      kind: 'skip';
      reason: SessionTailSkipReason;
      detail?: string;
      scope?: SessionTailSkipClass;
      retryAfterMs?: number;
      metaVersion?: string;
      contentOrder?: ContentOrder;
      stateOrder: StateOrder;
      releaseOrder: Order;
    };

/** Client-actionable skip class; old servers omit it, new clients map the reason. */
export function skipScopeFor(reason: SessionTailSkipReason, _detail?: string): SessionTailSkipClass {
  switch (reason) {
    case 'hidden':
    case 'budget':
    case 'timeout':
      return 'transient';
    case 'oversized':
    case 'incomplete':
    case 'uncertified':
    case 'parse-failed':
      return 'session';
    case 'none':
    default:
      return 'capability';
  }
}

export function retryAfterMsFor(reason: SessionTailSkipReason): number | undefined {
  switch (reason) {
    case 'hidden':
      return 1000;
    case 'budget':
      return 250;
    case 'timeout':
      return 1000;
    default:
      return undefined;
  }
}

/** Longest an active open with partial metadata acceptance waits for full metadata. */
export const TAIL_ACTIVE_META_GRACE_MS = 150;

export interface BuiltStateFrame {
  epoch: string;
  metaVersion?: string;
  contentOrder?: ContentOrder;
  stateOrder: StateOrder;
  summary?: SessionSummary;
  tasks?: BackgroundTaskInfo[];
  tasksStale?: boolean;
  tasksComplete: boolean;
  turnState?: SessionTurnState;
  stateGap?: true;
  stateStale?: true;
  bytes: number;
}

export type StateFrameBuildResult =
  | { kind: 'state'; frame: BuiltStateFrame }
  | { kind: 'base-oversized'; bytes: number };

export function currentDetailEpoch(): string | null {
  return hasDetailClock() ? getDetailClock().epoch : null;
}

function isHiddenSession(id: string): boolean {
  const session = getSnapshot().sessions.get(id);
  return !session || session.summary.messageCount <= 0 || !session.substantive;
}

function skip(
  reason: SessionTailSkipReason,
  order: StateOrder,
  extra: {
    detail?: string;
    scope?: SessionTailSkipClass;
    retryAfterMs?: number;
    metaVersion?: string;
    contentOrder?: ContentOrder;
  } = {},
): TailFetchResult {
  const scope = extra.scope ?? skipScopeFor(reason, extra.detail);
  const retryAfterMs = extra.retryAfterMs ?? retryAfterMsFor(reason);
  return {
    kind: 'skip',
    reason,
    scope,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(extra.detail ? { detail: extra.detail } : {}),
    ...(extra.metaVersion ? { metaVersion: extra.metaVersion } : {}),
    ...(extra.contentOrder ? { contentOrder: extra.contentOrder } : {}),
    stateOrder: order,
    releaseOrder: extra.contentOrder ?? order,
  };
}

function captureNow(options: TailFrameOptions): TailCapture {
  if (options.capture) return options.capture();
  const snapshot = typeof options.snapshot === 'function' ? options.snapshot() : options.snapshot;
  return { snapshot: snapshot as TranscriptDynamicSnapshot, stateOrder: getDetailVersions().nextStateOrder() };
}

function cachedMetadataFit(cached: TailMetaData | null): MetadataFit | null {
  if (!cached) return null;
  const metadata = {
    ...(Array.isArray(cached.turns) && cached.turns.length > 0
      ? { turns: cached.turns as SessionTailData['turns'] }
      : {}),
    ...(Array.isArray(cached.branches) && cached.branches.length > 0
      ? { branches: cached.branches as SessionTailData['branches'] }
      : {}),
    ...(Array.isArray(cached.tasks) && cached.tasks.length > 0
      ? { tasks: cached.tasks as SessionTailData['tasks'] }
      : {}),
  };
  const bytes = Buffer.byteLength(JSON.stringify(metadata));
  return {
    metadata,
    metadataPartial: false,
    metadataComplete: true,
    bytes,
    _complete: true,
  } as MetadataFit & { _complete?: boolean };
}

export async function enrichedTailFor(view: ReadModelTailView): Promise<ReadModelTailView['tail']> {
  let turns = view.tail.turns;
  const recorded = readTurnDurations(view.id);
  if (turns && recorded) {
    const withDurations = applyRecordedTurnDurations(turns, recorded);
    if (withDurations) turns = withDurations;
  }
  // A truncated ring cannot prove older subagent changes were seen; skip the
  // partial overlay and mark metadata incomplete so clients request completion.
  const partialSubagents =
    view.backend === 'claude-code' && view.tail.ringTruncated && turns !== undefined && turns.length > 0;
  if (view.backend === 'claude-code' && !partialSubagents && turns && turns.length > 0 && view.tail.items.length > 0) {
    try {
      turns = (
        await withSubagentChangesAsync(view.id, {
          summary: view.summary,
          items: view.tail.items,
          turns,
          branches: view.tail.branches,
        })
      ).turns;
    } catch {
      /* Subagent evidence is advisory; keep the parent transcript fields. */
    }
  }
  const metadataIncomplete = view.tail.metadataIncomplete === true || partialSubagents;
  if (turns === view.tail.turns && metadataIncomplete === (view.tail.metadataIncomplete === true)) return view.tail;
  return {
    ...view.tail,
    ...(turns ? { turns } : {}),
    ...(metadataIncomplete ? { metadataIncomplete: true } : {}),
  };
}

function settleMetadataFor(
  metadata: MetadataFit['metadata'],
  snapshot: TranscriptDynamicSnapshot | undefined,
  resumedAt: ReadonlyMap<string, string> | undefined,
): { metadata: MetadataFit['metadata']; tasksStale: boolean; tasks?: BackgroundTaskInfo[] } {
  if (!snapshot) return { metadata, tasksStale: false };
  const settled = settleSnapshotTasks(metadata.tasks, snapshot, resumedAt);
  const taskView = sessionTaskViewFromSnapshot(settled, snapshot);
  const tasks = taskView.tasks ?? settled;
  const metadataChanged = tasks !== metadata.tasks;
  return {
    metadata: metadataChanged ? { ...metadata, ...(tasks ? { tasks } : {}) } : metadata,
    tasksStale: taskView.tasksStale,
    ...(tasks ? { tasks } : {}),
  };
}

export function projectionTasksSource(view: ReadModelTailView): {
  sourceTasks: BackgroundTaskInfo[] | undefined;
  sourceComplete: boolean;
} {
  if (view.tail.metadataComplete === true && !((view.tail.metadataOmitted?.tasks ?? 0) > 0)) {
    return { sourceTasks: view.tail.tasks ?? [], sourceComplete: true };
  }
  return { sourceTasks: view.tail.tasks, sourceComplete: false };
}

interface StateFrameCoreInput {
  sessionId: string;
  captured: TailCapture;
  baseSummary: SessionSummary | null;
  sourceTasks: BackgroundTaskInfo[] | undefined;
  sourceComplete: boolean;
  metaVersion?: string;
  contentOrder?: ContentOrder;
  resumedAt?: ReadonlyMap<string, string>;
  turnState?: SessionTurnState | null;
  stateGap?: boolean;
  stateStale?: boolean;
}

function resolveTurnState(
  snapshot: TranscriptDynamicSnapshot,
  turnState: SessionTurnState | null | undefined,
): SessionTurnState | undefined {
  if (turnState !== undefined) return turnState ?? undefined;
  return snapshot.turnState ?? undefined;
}

/**
 * Assemble a dynamic state frame from a captured snapshot and an optional
 * base summary/task source. Independent of any content projection: a missing
 * base degrades to the stale minimal frame instead of dropping the state.
 */
function buildStateFrameCore(input: StateFrameCoreInput): StateFrameBuildResult {
  const { sessionId, captured } = input;
  const snapshot = captured.snapshot;
  const turnState = resolveTurnState(snapshot, input.turnState);
  const stateStale = input.stateStale === true || input.baseSummary === null;
  const stateGap = input.stateGap === true;
  const versionFields = {
    ...(input.metaVersion ? { metaVersion: input.metaVersion } : {}),
    ...(input.contentOrder ? { contentOrder: input.contentOrder } : {}),
  };
  const extraFields = {
    ...(turnState ? { turnState } : {}),
    ...(stateGap ? { stateGap: true as const } : {}),
    ...(stateStale ? { stateStale: true as const } : {}),
  };

  if (!input.baseSummary) {
    const baseFields = {
      type: 'session_tail_state' as const,
      sessionId,
      epoch: captured.stateOrder.epoch,
      ...versionFields,
      stateOrder: captured.stateOrder,
      ...extraFields,
    };
    const bytes = Buffer.byteLength(JSON.stringify({ ...baseFields, tasksComplete: false }));
    if (bytes > TAIL_FRAME_MAX_BYTES) return { kind: 'base-oversized', bytes };
    return {
      kind: 'state',
      frame: {
        epoch: baseFields.epoch,
        ...versionFields,
        stateOrder: captured.stateOrder,
        ...extraFields,
        tasksComplete: false,
        bytes,
      },
    };
  }

  const baseSummary = stripStateDerivedFields(input.baseSummary);
  const summary = mergeSummaryFromSnapshot(baseSummary, snapshot, snapshot.backgroundOwned === true);
  const sourceComplete = input.sourceComplete;
  const settled = settleSnapshotTasks(input.sourceTasks, snapshot, input.resumedAt);
  const taskView = sessionTaskViewFromSnapshot(settled, snapshot);
  const merged = sourceComplete ? (taskView.tasks ?? []) : taskView.tasks;
  const tasksStale = taskView.tasksStale;

  const baseFields = {
    type: 'session_tail_state' as const,
    sessionId,
    epoch: captured.stateOrder.epoch,
    ...versionFields,
    stateOrder: captured.stateOrder,
    summary,
    ...extraFields,
  };
  const baseBytes = Buffer.byteLength(JSON.stringify({ ...baseFields, tasksComplete: sourceComplete }));
  if (baseBytes > TAIL_FRAME_MAX_BYTES) return { kind: 'base-oversized', bytes: baseBytes };

  const measure = (tasks: BackgroundTaskInfo[] | undefined, complete: boolean): number =>
    Buffer.byteLength(
      JSON.stringify({
        ...baseFields,
        ...(tasks !== undefined ? { tasks } : {}),
        ...(tasksStale ? { tasksStale: true } : {}),
        tasksComplete: complete,
      }),
    );

  const initialTasks = sourceComplete ? (merged ?? []) : merged;
  if (measure(initialTasks, sourceComplete) <= TAIL_FRAME_MAX_BYTES) {
    return {
      kind: 'state',
      frame: {
        epoch: baseFields.epoch,
        ...versionFields,
        stateOrder: captured.stateOrder,
        summary,
        ...(initialTasks !== undefined ? { tasks: initialTasks } : {}),
        ...(tasksStale ? { tasksStale: true } : {}),
        tasksComplete: sourceComplete,
        ...extraFields,
        bytes: measure(initialTasks, sourceComplete),
      },
    };
  }

  // Deterministic trim: running first in original order, settled newest first;
  // keep the longest prefix that fits and mark the list incomplete.
  const sorted = sortTaskListPure(initialTasks ?? []);
  const kept: BackgroundTaskInfo[] = [];
  for (const task of sorted) {
    const next = [...kept, task];
    if (measure(next, false) > TAIL_FRAME_MAX_BYTES) break;
    kept.push(task);
  }
  const bytes = measure(kept, false);
  if (bytes > TAIL_FRAME_MAX_BYTES) return { kind: 'base-oversized', bytes };
  return {
    kind: 'state',
    frame: {
      epoch: baseFields.epoch,
      ...versionFields,
      stateOrder: captured.stateOrder,
      summary,
      tasks: kept,
      ...(tasksStale ? { tasksStale: true } : {}),
      tasksComplete: false,
      ...extraFields,
      bytes,
    },
  };
}

/**
 * Build the legacy tail-watch dynamic state frame from a captured snapshot
 * plus full metadata (when available) or the projection, applying the
 * deterministic task trim. Legacy clients never receive state-plane fields
 * (`turnState`/`stateGap`/`stateStale`); those belong to `session_state_watch`.
 */
export function buildStateFrameFrom(
  view: ReadModelTailView,
  captured: TailCapture,
  fullMeta: TailMetaData | null,
  resumedAt?: ReadonlyMap<string, string>,
): StateFrameBuildResult {
  let sourceTasks: BackgroundTaskInfo[] | undefined;
  let sourceComplete: boolean;
  if (fullMeta) {
    sourceTasks = Array.isArray(fullMeta.tasks) ? (fullMeta.tasks as BackgroundTaskInfo[]) : [];
    sourceComplete = true;
  } else {
    const source = projectionTasksSource(view);
    sourceTasks = source.sourceTasks;
    sourceComplete = source.sourceComplete;
  }
  return buildStateFrameCore({
    sessionId: view.id,
    captured,
    baseSummary: view.tail.summary,
    sourceTasks,
    sourceComplete,
    metaVersion: view.metaVersion,
    contentOrder: view.contentOrder,
    resumedAt,
    turnState: null,
  });
}

export interface IndependentStateInput {
  sessionId: string;
  captured: TailCapture;
  baseSummary: SessionSummary | null;
  /** Transcript-derived task list when a projection was available (fallback only). */
  transcriptTasks?: BackgroundTaskInfo[];
  resumedAt?: ReadonlyMap<string, string>;
  metaVersion?: string;
  contentOrder?: ContentOrder;
  stateGap?: boolean;
  stateStale?: boolean;
  turnState?: SessionTurnState | null;
  /** Whether the task source is authoritative; defaults to a stored inventory. */
  tasksComplete?: boolean;
}

/**
 * Build a state frame without reading or depending on the content tail
 * projection: live run/activity/turnState + list/persisted summary base +
 * task inventory. A missing base still emits the stale minimal frame.
 */
export function buildIndependentStateFrame(input: IndependentStateInput): StateFrameBuildResult {
  const sourceComplete = input.tasksComplete ?? input.captured.snapshot.taskInventory !== null;
  return buildStateFrameCore({
    sessionId: input.sessionId,
    captured: input.captured,
    baseSummary: input.baseSummary,
    sourceTasks: input.transcriptTasks,
    sourceComplete,
    ...(input.metaVersion ? { metaVersion: input.metaVersion } : {}),
    ...(input.contentOrder ? { contentOrder: input.contentOrder } : {}),
    resumedAt: input.resumedAt,
    turnState: input.turnState,
    stateGap: input.stateGap,
    stateStale: input.stateStale,
  });
}

export function stateFrameMessage(
  sessionId: string,
  frame: BuiltStateFrame,
): Extract<ServerMsg, { type: 'session_tail_state' }> {
  return {
    type: 'session_tail_state',
    sessionId,
    epoch: frame.epoch,
    ...(frame.metaVersion ? { metaVersion: frame.metaVersion } : {}),
    ...(frame.contentOrder ? { contentOrder: frame.contentOrder } : {}),
    stateOrder: frame.stateOrder,
    ...(frame.summary ? { summary: frame.summary } : {}),
    ...(frame.tasks !== undefined ? { tasks: frame.tasks } : {}),
    ...(frame.tasksStale ? { tasksStale: true } : {}),
    tasksComplete: frame.tasksComplete,
    ...(frame.turnState ? { turnState: frame.turnState } : {}),
    ...(frame.stateGap ? { stateGap: true as const } : {}),
    ...(frame.stateStale ? { stateStale: true as const } : {}),
  };
}

interface BuildContext {
  view: ReadModelTailView;
  baseTail: ReadModelTailView['tail'];
  captured: TailCapture;
  fullMeta: TailMetaData | null;
}

function solveMetadataFit(context: BuildContext, acceptMetadataPartial: boolean): MetadataFit | null {
  const { view, baseTail, fullMeta } = context;
  if (fullMeta) return cachedMetadataFit(fullMeta);
  const fit = fitTailMetadata(
    baseTail,
    acceptMetadataPartial,
    view.tail.metadataPartial ? view.tail.metadataOmitted : undefined,
  );
  return fit;
}

type BuildOutcome = { kind: 'result'; result: TailFetchResult } | { kind: 'stale' };

async function resolveTailMetaWithGrace(
  id: string,
  metaVersion: string,
  contentOrder: ContentOrder,
  graceMs: number,
): Promise<FullTailMetaResult | 'timeout'> {
  const pending = resolveFullTailMeta(id, metaVersion, contentOrder);
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), graceMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([pending, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function buildFromView(view: ReadModelTailView, options: TailFrameOptions, attempt = 0): Promise<BuildOutcome> {
  const captured = captureNow(options);
  const baseTail = await enrichedTailFor(view);
  let fullMeta: TailMetaData | null = null;
  const active = options.priority !== false;
  const graceMs = active && options.acceptMetadataPartial ? TAIL_ACTIVE_META_GRACE_MS : null;
  const memory = readModelTailMeta(view.id, view.metaVersion);
  if (memory) {
    fullMeta = memory;
  } else if (!(view.tail.metadataComplete === true && !((view.tail.metadataOmitted?.tasks ?? 0) > 0))) {
    const resolved =
      graceMs === null
        ? await resolveFullTailMeta(view.id, view.metaVersion, view.contentOrder)
        : await resolveTailMetaWithGrace(view.id, view.metaVersion, view.contentOrder, graceMs);
    if (resolved === 'timeout') {
      // Active opens fall back to the fitted partial projection after the
      // bounded wait; the still-pending load caches full metadata for state
      // frames when it resolves.
      fullMeta = null;
    } else if (resolved.stale) {
      if (attempt < 1) {
        const next = readModelTail(view.id) ?? (await loadModelTail(view.id)) ?? readModelTail(view.id);
        if (next) return await buildFromView(next, options, attempt + 1);
      }
      // Never mix versions: fall back to the projection source of this view.
      fullMeta = null;
    } else {
      fullMeta = resolved.meta;
    }
  }
  const snapshot = captured.snapshot;
  const order = captured.stateOrder;
  const summary = snapshot
    ? mergeSummaryFromSnapshot(stripStateDerivedFields(baseTail.summary), snapshot, snapshot.backgroundOwned === true)
    : baseTail.summary;
  const metadataFit = solveMetadataFit({ view, baseTail, captured, fullMeta }, options.acceptMetadataPartial);
  if (!metadataFit) {
    return {
      kind: 'result',
      result: skip('budget', order, {
        detail: 'metadata-partial-required',
        metaVersion: view.metaVersion,
        contentOrder: view.contentOrder,
      }),
    };
  }
  const resumedAt = typeof options.resumedAt === 'function' ? await options.resumedAt() : options.resumedAt;
  const settled = settleMetadataFor(metadataFit.metadata, snapshot, resumedAt);
  let finalFit = metadataFit;
  if (settled.metadata !== metadataFit.metadata) {
    finalFit = {
      ...metadataFit,
      metadata: settled.metadata,
      bytes: Buffer.byteLength(JSON.stringify(settled.metadata)),
    };
  }
  const external = summary.running === true && summary.runningSource !== 'hermit';
  const sliced = sliceTailWindow(baseTail, options.window ?? normalizeTailWindowRequest());
  if (!sliced.ok) {
    return {
      kind: 'result',
      result: skip(sliced.reason, order, {
        detail: sliced.detail,
        metaVersion: view.metaVersion,
        contentOrder: view.contentOrder,
      }),
    };
  }
  const metadataComplete = finalFit.metadataComplete;
  const sourceComplete =
    fullMeta !== null || (view.tail.metadataComplete === true && !((view.tail.metadataOmitted?.tasks ?? 0) > 0));
  const buildFrame = (includeUpdated: boolean): BuiltTailFrame => {
    let tailSource = sliced.tail;
    if (!includeUpdated) {
      tailSource = { ...sliced.tail };
      delete tailSource.updatedItems;
    }
    const tail = overlayTailData(tailSource, finalFit, external, {
      summary,
      tasksStale: settled.tasksStale,
    });
    const updatedItemsComplete = includeUpdated ? sliced.tail.updatedItemsComplete : false;
    const frame: BuiltTailFrame = {
      metaVersion: view.metaVersion,
      contentOrder: view.contentOrder,
      metadataComplete,
      ...(finalFit.metadataPartial ? { metadataPartial: true } : {}),
      ...(finalFit.metadataOmitted ? { metadataOmitted: finalFit.metadataOmitted } : {}),
      updatedItemsComplete,
      tail,
      bytes: 0,
      stateOrder: order,
      releaseOrder: view.contentOrder,
      snapshot,
      ...(settled.tasks !== undefined ? { tasks: settled.tasks } : {}),
      tasksStale: settled.tasksStale,
      tasksComplete:
        sourceComplete &&
        metadataComplete &&
        !finalFit.metadataPartial &&
        !((finalFit.metadataOmitted?.tasks ?? 0) > 0),
    };
    frame.bytes = Buffer.byteLength(
      JSON.stringify({
        type: 'session_tail',
        sessionId: view.id,
        epoch: view.contentOrder.epoch,
        metaVersion: view.metaVersion,
        contentOrder: view.contentOrder,
        stateOrder: order,
        metadataComplete,
        ...(frame.metadataPartial ? { metadataPartial: true } : {}),
        ...(frame.metadataOmitted ? { metadataOmitted: frame.metadataOmitted } : {}),
        updatedItemsComplete: frame.updatedItemsComplete,
        tail,
      }),
    );
    return frame;
  };
  let frame = buildFrame(true);
  if (frame.bytes > TAIL_FRAME_MAX_BYTES) {
    // Optional updated evidence is bounded; drop it once before giving up on
    // the whole window.
    frame = buildFrame(false);
    if (frame.bytes > TAIL_FRAME_MAX_BYTES) {
      return {
        kind: 'result',
        result: skip('oversized', order, {
          detail: 'frame-bytes',
          metaVersion: view.metaVersion,
          contentOrder: view.contentOrder,
        }),
      };
    }
  }
  return { kind: 'result', result: { kind: 'tail', frame } };
}

/**
 * Fetch the current tail projection for a session, optionally reading it back
 * from SQLite when the memory cache evicted it. Never parses a transcript on
 * the caller thread.
 */
export async function fetchSessionTail(sessionId: string, options: TailFrameOptions): Promise<TailFetchResult> {
  const priority = options.priority !== false;
  const staleSkip = (): TailFetchResult | null =>
    options.stale?.() ? skip('budget', getDetailVersions().nextStateOrder(), { detail: 'stale' }) : null;
  const earlyStale = staleSkip();
  if (earlyStale) return earlyStale;
  // Interactive opens validate the stored metadata snapshot inside the tail
  // worker lane before serving it; the main thread never stats the file.
  if (priority) {
    const current = getSnapshot().sessions.get(sessionId);
    if (current?.tail) await validateModelTailForOpen(sessionId);
  }
  for (let round = 0; round < 2; round += 1) {
    let view = readModelTail(sessionId);
    if (!view) {
      view = await loadModelTail(sessionId);
    }
    if (!view && isTailListable(sessionId)) {
      const staleBeforeRead = staleSkip();
      if (staleBeforeRead) return staleBeforeRead;
      // A listable historical session with no persisted projection is filled
      // by the bounded newest-tail read before falling back to a skip; watch
      // and HTTP share this single-flight path.
      const outcome = await ensureModelTail(sessionId, { background: !priority });
      const staleAfterRead = staleSkip();
      if (staleAfterRead) return staleAfterRead;
      if (outcome.status === 'busy') return { kind: 'busy' };
      if (outcome.status === 'missing') {
        const order = getDetailVersions().nextStateOrder();
        return skip(isHiddenSession(sessionId) ? 'hidden' : 'budget', order);
      }
      if (outcome.status === 'superseded') {
        return skip('budget', getDetailVersions().nextStateOrder(), { detail: 'superseded' });
      }
      if (outcome.status === 'unavailable') {
        return skip(outcome.reason, getDetailVersions().nextStateOrder(), {
          ...(outcome.detail ? { detail: outcome.detail } : {}),
        });
      }
      view = readModelTail(sessionId);
    }
    if (!view) {
      const order = getDetailVersions().nextStateOrder();
      return skip(isHiddenSession(sessionId) ? 'hidden' : 'budget', order);
    }
    if (
      options.known?.metaVersion === view.metaVersion &&
      options.known.contentOrder &&
      orderEquals(options.known.contentOrder, view.contentOrder)
    ) {
      // Ack-only state order: a current ack advances no client-visible
      // dynamic watermark and does not capture a snapshot.
      const order = getDetailVersions().nextStateOrder();
      return {
        kind: 'current',
        metaVersion: view.metaVersion,
        contentOrder: view.contentOrder,
        stateOrder: order,
        releaseOrder: view.contentOrder,
      };
    }
    const outcome = await buildFromView(view, options);
    if (outcome.kind === 'result') return outcome.result;
    const latest = readModelTail(sessionId);
    if (latest && latest.metaVersion === view.metaVersion && orderEquals(latest.contentOrder, view.contentOrder)) {
      // Version did not move despite a stale recheck; build with projection.
      const fallback = await buildFromView(latest, options, 1);
      if (fallback.kind === 'result') return fallback.result;
    }
  }
  const order = getDetailVersions().nextStateOrder();
  return skip('budget', order, { detail: 'version-changed' });
}

export function tailFrameMessage(
  sessionId: string,
  frame: BuiltTailFrame,
): Extract<ServerMsg, { type: 'session_tail' }> {
  return {
    type: 'session_tail',
    sessionId,
    epoch: frame.contentOrder.epoch,
    metaVersion: frame.metaVersion,
    contentOrder: frame.contentOrder,
    stateOrder: frame.stateOrder,
    metadataComplete: frame.metadataComplete,
    ...(frame.metadataPartial ? { metadataPartial: true } : {}),
    ...(frame.metadataOmitted ? { metadataOmitted: frame.metadataOmitted } : {}),
    updatedItemsComplete: frame.updatedItemsComplete,
    tail: frame.tail,
  };
}

export function tailSkipMessage(
  sessionId: string,
  result: Extract<TailFetchResult, { kind: 'skip' }>,
): Extract<ServerMsg, { type: 'session_tail_skip' }> {
  const epoch = currentDetailEpoch() ?? (result.releaseOrder.epoch || '');
  const scope = result.scope ?? skipScopeFor(result.reason, result.detail);
  const retryAfterMs = result.retryAfterMs ?? retryAfterMsFor(result.reason);
  return {
    type: 'session_tail_skip',
    sessionId,
    epoch,
    reason: result.reason,
    scope,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(result.detail ? { detail: result.detail } : {}),
    ...(result.metaVersion ? { metaVersion: result.metaVersion } : {}),
    ...(result.contentOrder ? { contentOrder: result.contentOrder } : {}),
    stateOrder: result.stateOrder,
    releaseOrder: result.releaseOrder,
  };
}
