/**
 * Assembles `session_tail` frames and tail-first HTTP responses from the
 * versioned read-model projection. Static content (items + bounded metadata)
 * is versioned by `metaVersion`/`contentOrder`; only the dynamic pending-tool
 * overlay and `stateOrder` are applied per response.
 */
import type {
  ContentOrder,
  Order,
  ServerMsg,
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
  type ReadModelTailView,
} from '../read-model/index.js';
import { getSnapshot } from '../read-model/model.js';
import { applyRecordedTurnDurations } from './turn-duration-overlay.js';
import { withSubagentChanges } from '../claude/turn-review.js';
import {
  mergeSummaryFromSnapshot,
  sessionTaskViewFromSnapshot,
  settleSnapshotTasks,
  type TranscriptDynamicSnapshot,
} from './detail-merge.js';
import { readTurnDurations } from '../state/turn-durations.js';
import { getDetailClock, hasDetailClock } from './detail-clock.js';
import { getDetailVersions } from './detail-version.js';
import { overlayTailData, fitTailMetadata, TAIL_FRAME_MAX_BYTES, type MetadataFit } from './tail-projection.js';

export interface TailFrameOptions {
  acceptMetadataPartial: boolean;
  /** Skip returning items unchanged when the caller already knows this version. */
  known?: { metaVersion?: string; contentOrder?: ContentOrder };
  /** Suppress the frame when the known version matches. */
  currentCheck?: boolean;
  /** Dynamic snapshot for settling task status in the response overlay. */
  snapshot?: TranscriptDynamicSnapshot | (() => TranscriptDynamicSnapshot);
  resumedAt?: ReadonlyMap<string, string> | (() => ReadonlyMap<string, string> | undefined);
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

function stateOrder(): StateOrder {
  return getDetailVersions().nextStateOrder();
}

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

function cachedMetadataFit(
  cached: { turns?: unknown[]; branches?: unknown[]; tasks?: unknown[] } | null,
): MetadataFit | null {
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

function enrichedTailFor(view: ReadModelTailView): ReadModelTailView['tail'] {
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
  options: TailFrameOptions,
): { metadata: MetadataFit['metadata']; tasksStale: boolean } {
  const snapshot = typeof options.snapshot === 'function' ? options.snapshot() : options.snapshot;
  if (!snapshot) return { metadata, tasksStale: false };
  const resumedAt = typeof options.resumedAt === 'function' ? options.resumedAt() : options.resumedAt;
  const settled = settleSnapshotTasks(metadata.tasks, snapshot, resumedAt);
  const taskView = sessionTaskViewFromSnapshot(settled, snapshot);
  const tasks = taskView.tasks ?? settled;
  const metadataChanged = tasks !== metadata.tasks;
  return {
    metadata: metadataChanged ? { ...metadata, ...(tasks ? { tasks } : {}) } : metadata,
    tasksStale: taskView.tasksStale,
  };
}

function buildFromView(view: ReadModelTailView, options: TailFrameOptions): TailFetchResult {
  const order = stateOrder();
  const baseTail = enrichedTailFor(view);
  const snapshot = typeof options.snapshot === 'function' ? options.snapshot() : options.snapshot;
  const summary = snapshot
    ? mergeSummaryFromSnapshot(baseTail.summary, snapshot, snapshot.backgroundOwned === true)
    : baseTail.summary;
  const cachedMeta = readModelTailMeta(view.id, view.metaVersion);
  let metadataFit: MetadataFit | null = null;
  if (cachedMeta) {
    metadataFit = cachedMetadataFit(cachedMeta);
  }
  if (!metadataFit) {
    metadataFit = fitTailMetadata(
      baseTail,
      options.acceptMetadataPartial,
      view.tail.metadataPartial ? view.tail.metadataOmitted : undefined,
    );
  }
  if (!metadataFit) {
    return skip('budget', order, {
      detail: 'metadata-partial-required',
      metaVersion: view.metaVersion,
      contentOrder: view.contentOrder,
    });
  }
  const settled = settleMetadataFor(metadataFit.metadata, options);
  if (settled.metadata !== metadataFit.metadata) {
    metadataFit = {
      ...metadataFit,
      metadata: settled.metadata,
      bytes: Buffer.byteLength(JSON.stringify(settled.metadata)),
    };
  }
  const external = summary.running === true && summary.runningSource !== 'hermit';
  const tail = overlayTailData(baseTail, metadataFit, external, {
    summary,
    tasksStale: settled.tasksStale,
  });
  const metadataComplete = metadataFit.metadataComplete;
  const frame: BuiltTailFrame = {
    metaVersion: view.metaVersion,
    contentOrder: view.contentOrder,
    metadataComplete,
    ...(metadataFit.metadataPartial ? { metadataPartial: true } : {}),
    ...(metadataFit.metadataOmitted ? { metadataOmitted: metadataFit.metadataOmitted } : {}),
    updatedItemsComplete: baseTail.updatedItemsComplete,
    tail,
    bytes: 0,
    stateOrder: order,
    releaseOrder: view.contentOrder,
  };
  // Measure the final frame shape including version/order fields.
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
    return skip('oversized', order, {
      detail: 'frame-bytes',
      metaVersion: view.metaVersion,
      contentOrder: view.contentOrder,
    });
  }
  return { kind: 'tail', frame };
}

/**
 * Fetch the current tail projection for a session, optionally reading it back
 * from SQLite when the memory cache evicted it. Never parses a transcript on
 * the caller thread.
 */
export async function fetchSessionTail(sessionId: string, options: TailFrameOptions): Promise<TailFetchResult> {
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
    const order = stateOrder();
    return skip(isHiddenSession(sessionId) ? 'hidden' : 'budget', order);
  }
  if (
    options.known?.metaVersion === view.metaVersion &&
    options.known.contentOrder &&
    orderEquals(options.known.contentOrder, view.contentOrder)
  ) {
    const order = stateOrder();
    return {
      kind: 'current',
      metaVersion: view.metaVersion,
      contentOrder: view.contentOrder,
      stateOrder: order,
      releaseOrder: view.contentOrder,
    };
  }
  return buildFromView(view, options);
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
