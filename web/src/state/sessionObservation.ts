import type { BackgroundTaskInfo, ContentOrder, SessionDetail, SessionSummary } from '@hermit/protocol';
import { compareOrder, orderEquals } from '@hermit/protocol';
import { mergeTasks } from '../utils/tasks';
import type { CachedTailRecord } from './sessionCacheCore';
import { isMetadataComplete, type DynamicObservation, type SessionTailRuntime } from './sessionTail';
import type { TranscriptMeta } from './transcriptStore';

const OVERLAY_STATE_SUMMARY_KEYS = [
  'running',
  'held',
  'runningSource',
  'heldBy',
  'backgroundOwned',
  'control',
  'waitingEpisode',
  'waitingAcked',
  'pinnedAt',
  'archivedAt',
  'unreadAt',
  'unreadContentOrder',
  'unreadEpoch',
  'preferredModel',
  'preferredEffort',
  'effort',
  'fastMode',
  'preferredFastMode',
  'ultracode',
  'preferredUltracode',
  'systemPrompt',
] as const;

const OVERLAY_STATIC_SUMMARY_KEYS = [
  'permissionMode',
  'planBaseMode',
  'bypassAvailable',
  'turnEnded',
  'activity',
] as const;

interface OverlayBase {
  summary: SessionSummary;
  metaVersion?: string;
  contentOrder?: ContentOrder;
  tasks?: BackgroundTaskInfo[];
  tasksStale?: boolean;
}

export function staticKnown(base: { metaVersion?: string; contentOrder?: ContentOrder }): boolean {
  return typeof base.metaVersion === 'string' && base.metaVersion.length > 0 && base.contentOrder !== undefined;
}

export function staticAtLeast(
  obs: DynamicObservation,
  base: { metaVersion?: string; contentOrder?: ContentOrder },
): boolean {
  if (!staticKnown(base) || !base.contentOrder || !obs.contentOrder) return false;
  const cmp = compareOrder(obs.contentOrder, base.contentOrder);
  if (cmp === null) return false;
  if (obs.metaVersion === base.metaVersion) return cmp >= 0;
  return cmp > 0;
}

function timestampOf(value: unknown): number | null {
  if (!value || typeof value !== 'object') return null;
  const at = (value as { contextAt?: unknown }).contextAt;
  if (typeof at !== 'string') return null;
  const parsed = Date.parse(at);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Overlay the in-memory dynamic observation on an accepted static window.
 * Only summary dynamic fields and tasks/tasksStale are touched; items, turns,
 * branches and scroll state always come from the accepted content window.
 */
export function applyDynamicObservation<T extends OverlayBase>(base: T, obs: DynamicObservation): T {
  const summaryRecord = { ...base.summary } as unknown as Record<string, unknown>;
  const obsRecord = (obs.summary ?? {}) as unknown as Record<string, unknown>;
  if (obs.summary) {
    for (const key of OVERLAY_STATE_SUMMARY_KEYS) {
      const value = obsRecord[key];
      if (value === undefined) delete summaryRecord[key];
      else summaryRecord[key] = value;
    }
  }
  const atLeast = staticAtLeast(obs, base);
  if (atLeast && obs.summary) {
    for (const key of OVERLAY_STATIC_SUMMARY_KEYS) {
      const value = obsRecord[key];
      if (value === undefined) delete summaryRecord[key];
      else summaryRecord[key] = value;
    }
    for (const key of ['goal', 'lastTurnId'] as const) {
      if (Object.hasOwn(obsRecord, key) && obsRecord[key] !== undefined) {
        summaryRecord[key] = obsRecord[key];
      }
    }
  }
  if (obs.summary && Object.hasOwn(obsRecord, 'context')) {
    const obsContext = obsRecord.context;
    if (obsContext !== undefined) {
      const baseContext = summaryRecord.context;
      if (baseContext === undefined || baseContext === null) {
        summaryRecord.context = obsContext;
      } else {
        const obsAt = timestampOf(obsContext);
        const baseAt = timestampOf(baseContext);
        if (obsAt === null && baseAt === null) summaryRecord.context = obsContext;
        else if (obsAt !== null && (baseAt === null || obsAt >= baseAt)) summaryRecord.context = obsContext;
      }
    }
  }

  let nextTasks = base.tasks;
  const obsHasTasksView =
    obs.tasks !== undefined || obs.tasksComplete === true || obs.stateStale === true || obs.stateGap === true;
  if (obs.tasksComplete === true) {
    if (atLeast || !staticKnown(base) || !obs.contentOrder) nextTasks = obs.tasks ?? [];
    else nextTasks = mergeTasks(obs.tasks, base.tasks);
  } else if (obs.tasks !== undefined) {
    nextTasks = mergeTasks(obs.tasks, base.tasks);
  }
  let nextStale = base.tasksStale;
  if (obsHasTasksView) nextStale = obs.tasksStale === true;

  const copy: Record<string, unknown> = {
    ...(base as unknown as Record<string, unknown>),
    summary: summaryRecord as unknown as SessionSummary,
  };
  if (nextTasks === undefined) delete copy.tasks;
  else copy.tasks = nextTasks;
  if (nextStale === true) copy.tasksStale = true;
  else delete copy.tasksStale;
  return copy as unknown as T;
}

/**
 * A same-version complete confirmed record must not be replaced on screen by
 * an incomplete detail (plain reload / stale HTTP response). Versionless full
 * details and legal older-page prepends pass through.
 */
export function isIncompleteDetailBlocked(
  record: { metaVersion?: string; contentOrder?: ContentOrder; metadataComplete?: boolean } | null,
  meta: {
    metaVersion?: string;
    contentOrder?: ContentOrder;
    metadataComplete?: boolean;
    metadataPartial?: boolean;
    metadataOmitted?: { turns?: number; branches?: number; tasks?: number };
  },
): boolean {
  return (
    record?.metadataComplete === true &&
    meta.metaVersion !== undefined &&
    record.metaVersion === meta.metaVersion &&
    meta.contentOrder !== undefined &&
    record.contentOrder !== undefined &&
    orderEquals(meta.contentOrder, record.contentOrder) &&
    !isMetadataComplete(meta)
  );
}

export type VersionedDetailPlan =
  | { kind: 'apply'; record: CachedTailRecord }
  | { kind: 'reject' }
  | { kind: 'conflict' };

/**
 * Decide a versioned HTTP detail reload against the accepted window and tail
 * runtime. A conflict keeps the newer local window for a catch-up rerun; a
 * rejected response (partial/order/epoch) is not applied, cached or observed.
 */
export function planVersionedReload(
  runtime: SessionTailRuntime,
  target: string,
  page: SessionDetail,
  metaBefore: TranscriptMeta | null,
  options: { requireBounded?: boolean } = {},
): VersionedDetailPlan {
  const knownOrder =
    metaBefore?.contentOrder ??
    (metaBefore?.summary.id === target ? runtime.getRecord(target)?.contentOrder : undefined);
  if (page.contentOrder && knownOrder) {
    const cmp = compareOrder(knownOrder, page.contentOrder);
    const sameVersionConflict =
      cmp === 0 &&
      page.metaVersion !== undefined &&
      metaBefore?.metaVersion !== undefined &&
      page.metaVersion !== metaBefore.metaVersion;
    if ((cmp !== null && cmp > 0) || sameVersionConflict) return { kind: 'conflict' };
  }
  const accepted = runtime.acceptDetail(
    page,
    runtime.epoch,
    options.requireBounded === true ? { requireBounded: true } : {},
  );
  if (!accepted.accepted || !accepted.record) return { kind: 'reject' };
  return { kind: 'apply', record: accepted.record };
}

/** Decide a versioned full-detail response; only accepted versions are applied. */
export function planVersionedLoadFull(
  runtime: SessionTailRuntime,
  page: SessionDetail,
): { kind: 'apply'; record: CachedTailRecord } | { kind: 'reject' } {
  const accepted = runtime.acceptDetail(page, runtime.epoch);
  if (!accepted.accepted || !accepted.record) return { kind: 'reject' };
  return { kind: 'apply', record: accepted.record };
}

/**
 * Single-flight and failure backoff gate for `metadata=complete` backfills.
 * A newer static version cancels the old key's cooldown; failures back off the
 * same key, and a successful completion clears it.
 */
export class TailMetadataGate {
  private readonly flights = new Set<string>();
  private readonly backoff = new Map<string, number>();
  private readonly backoffMs: number;

  constructor(backoffMs = 5_000) {
    this.backoffMs = backoffMs;
  }

  begin(id: string, metaVersion: string, now = Date.now()): string | null {
    const key = `${id}\u0000${metaVersion}`;
    if (this.flights.has(key)) return null;
    for (const candidate of [...this.backoff.keys()]) {
      if (candidate.startsWith(`${id}\u0000`) && candidate !== key) this.backoff.delete(candidate);
    }
    const failedAt = this.backoff.get(key);
    if (failedAt !== undefined && now - failedAt < this.backoffMs) return null;
    this.flights.add(key);
    return key;
  }

  succeed(key: string): void {
    this.backoff.delete(key);
    this.flights.delete(key);
  }

  fail(key: string, now = Date.now()): void {
    this.flights.delete(key);
    this.backoff.set(key, now);
  }

  finish(key: string): void {
    this.flights.delete(key);
  }

  clear(): void {
    this.flights.clear();
    this.backoff.clear();
  }
}
