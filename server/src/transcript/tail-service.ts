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
  SessionTailSkipReason,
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
  type ReadModelTailView,
} from '../read-model/index.js';
import type { TailMetaData } from '../read-model/store.js';
import { getSnapshot } from '../read-model/model.js';
import { applyRecordedTurnDurations } from './turn-duration-overlay.js';
import { withSubagentChanges } from '../claude/turn-review.js';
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
  resumedAt?: ReadonlyMap<string, string> | (() => ReadonlyMap<string, string> | undefined);
  /** Client soft window; defaults to the old-client 80 / 128 KiB shape. */
  window?: TailWindowRequest;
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
  | { kind: 'current'; metaVersion: string; contentOrder: ContentOrder; stateOrder: StateOrder; releaseOrder: Order }
  | {
      kind: 'skip';
      reason: SessionTailSkipReason;
      detail?: string;
      metaVersion?: string;
      contentOrder?: ContentOrder;
      stateOrder: StateOrder;
      releaseOrder: Order;
    };

export interface BuiltStateFrame {
  epoch: string;
  metaVersion: string;
  contentOrder: ContentOrder;
  stateOrder: StateOrder;
  summary: SessionSummary;
  tasks?: BackgroundTaskInfo[];
  tasksStale?: boolean;
  tasksComplete: boolean;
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
  extra: { detail?: string; metaVersion?: string; contentOrder?: ContentOrder } = {},
): TailFetchResult {
  return {
    kind: 'skip',
    reason,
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

export function enrichedTailFor(view: ReadModelTailView): ReadModelTailView['tail'] {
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
      turns = withSubagentChanges(view.id, {
        summary: view.summary,
        items: view.tail.items,
        turns,
        branches: view.tail.branches,
      }).turns;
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

/**
 * Build the dynamic state frame from a captured snapshot, full metadata (when
 * available) or the complete projection, applying the deterministic task trim.
 */
export function buildStateFrameFrom(
  view: ReadModelTailView,
  captured: TailCapture,
  fullMeta: TailMetaData | null,
  resumedAt?: ReadonlyMap<string, string>,
): StateFrameBuildResult {
  const snapshot = captured.snapshot;
  const baseSummary = stripStateDerivedFields(view.tail.summary);
  const summary = mergeSummaryFromSnapshot(baseSummary, snapshot, snapshot.backgroundOwned === true);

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
  const settled = settleSnapshotTasks(sourceTasks, snapshot, resumedAt);
  const taskView = sessionTaskViewFromSnapshot(settled, snapshot);
  const merged = sourceComplete ? (taskView.tasks ?? []) : taskView.tasks;
  const tasksStale = taskView.tasksStale;

  const baseFields = {
    type: 'session_tail_state' as const,
    sessionId: view.id,
    epoch: view.contentOrder.epoch,
    metaVersion: view.metaVersion,
    contentOrder: view.contentOrder,
    stateOrder: captured.stateOrder,
    summary,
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
        metaVersion: baseFields.metaVersion,
        contentOrder: baseFields.contentOrder,
        stateOrder: baseFields.stateOrder,
        summary,
        ...(initialTasks !== undefined ? { tasks: initialTasks } : {}),
        ...(tasksStale ? { tasksStale: true } : {}),
        tasksComplete: sourceComplete,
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
      metaVersion: baseFields.metaVersion,
      contentOrder: baseFields.contentOrder,
      stateOrder: baseFields.stateOrder,
      summary,
      tasks: kept,
      ...(tasksStale ? { tasksStale: true } : {}),
      tasksComplete: false,
      bytes,
    },
  };
}

export function stateFrameMessage(
  sessionId: string,
  frame: BuiltStateFrame,
): Extract<ServerMsg, { type: 'session_tail_state' }> {
  return {
    type: 'session_tail_state',
    sessionId,
    epoch: frame.epoch,
    metaVersion: frame.metaVersion,
    contentOrder: frame.contentOrder,
    stateOrder: frame.stateOrder,
    summary: frame.summary,
    ...(frame.tasks !== undefined ? { tasks: frame.tasks } : {}),
    ...(frame.tasksStale ? { tasksStale: true } : {}),
    tasksComplete: frame.tasksComplete,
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

async function buildFromView(view: ReadModelTailView, options: TailFrameOptions, attempt = 0): Promise<BuildOutcome> {
  const captured = captureNow(options);
  const baseTail = enrichedTailFor(view);
  let fullMeta: TailMetaData | null = null;
  const memory = readModelTailMeta(view.id, view.metaVersion);
  if (memory) {
    fullMeta = memory;
  } else if (!(view.tail.metadataComplete === true && !((view.tail.metadataOmitted?.tasks ?? 0) > 0))) {
    const resolved = await resolveFullTailMeta(view.id, view.metaVersion, view.contentOrder);
    if (resolved.stale) {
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
  const resumedAt = typeof options.resumedAt === 'function' ? options.resumedAt() : options.resumedAt;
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
  const tail = overlayTailData(sliced.tail, finalFit, external, {
    summary,
    tasksStale: settled.tasksStale,
  });
  const metadataComplete = finalFit.metadataComplete;
  const sourceComplete =
    fullMeta !== null || (view.tail.metadataComplete === true && !((view.tail.metadataOmitted?.tasks ?? 0) > 0));
  const frame: BuiltTailFrame = {
    metaVersion: view.metaVersion,
    contentOrder: view.contentOrder,
    metadataComplete,
    ...(finalFit.metadataPartial ? { metadataPartial: true } : {}),
    ...(finalFit.metadataOmitted ? { metadataOmitted: finalFit.metadataOmitted } : {}),
    updatedItemsComplete: sliced.tail.updatedItemsComplete,
    tail,
    bytes: 0,
    stateOrder: order,
    releaseOrder: view.contentOrder,
    snapshot,
    ...(settled.tasks !== undefined ? { tasks: settled.tasks } : {}),
    tasksStale: settled.tasksStale,
    tasksComplete:
      sourceComplete && metadataComplete && !finalFit.metadataPartial && !((finalFit.metadataOmitted?.tasks ?? 0) > 0),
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
  return { kind: 'result', result: { kind: 'tail', frame } };
}

/**
 * Fetch the current tail projection for a session, optionally reading it back
 * from SQLite when the memory cache evicted it. Never parses a transcript on
 * the caller thread.
 */
export async function fetchSessionTail(sessionId: string, options: TailFrameOptions): Promise<TailFetchResult> {
  for (let round = 0; round < 2; round += 1) {
    let view = readModelTail(sessionId);
    if (!view) {
      view = await loadModelTail(sessionId);
    }
    if (!view && isTailListable(sessionId)) {
      // A listable historical session with no persisted projection is filled by
      // the bounded newest-tail read before falling back to a skip; watch and
      // HTTP share this single-flight path.
      await ensureModelTail(sessionId);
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
  return {
    type: 'session_tail_skip',
    sessionId,
    epoch,
    reason: result.reason,
    ...(result.detail ? { detail: result.detail } : {}),
    ...(result.metaVersion ? { metaVersion: result.metaVersion } : {}),
    ...(result.contentOrder ? { contentOrder: result.contentOrder } : {}),
    stateOrder: result.stateOrder,
    releaseOrder: result.releaseOrder,
  };
}
