import type {
  BackgroundTaskInfo,
  Branch,
  ContentOrder,
  Order,
  SessionDetail,
  SessionDetailDelta,
  SessionStateSnapshot,
  SessionSummary,
  SessionTurnState,
  SessionTailAckEntry,
  SessionTailData,
  SessionTailSkipClass,
  SessionTailSkipReason,
  TurnInfo,
} from '@hermit/protocol';
import {
  CLIENT_CAPABILITIES,
  SESSION_BOUNDED_DETAIL_CAPABILITY,
  SESSION_STATE_WATCH_CAPABILITY,
  SESSION_TAIL_CAPABILITY,
  VIEW_SUBSCRIPTION_CAPABILITY,
  clientCapabilitiesForServer,
  compareOrder,
  orderEquals,
} from '@hermit/protocol';
import { weighValue } from '@hermit/protocol/weigh';
import { TAIL_RECORD_SCHEMA, type CachedTailRecord, type TailSegmentInput } from './sessionCacheCore';
import { applySessionPatch } from './sessionListSync';

export const TAIL_GATE_TIMEOUT_MS = 2000;
export const TAIL_WATCH_MAX_IDS = 60;

/**
 * Capabilities sent before hello (and after a disconnect). Every capability
 * beyond the pre-negotiation baseline is advertised only after the server's
 * hello lists it: older servers reject an unknown capability and drop the
 * whole `client_state` frame, losing visibility and viewing state.
 */
const PRE_NEGOTIATION_ONLY_CAPABILITIES: ReadonlySet<string> = new Set([
  SESSION_TAIL_CAPABILITY,
  VIEW_SUBSCRIPTION_CAPABILITY,
  SESSION_BOUNDED_DETAIL_CAPABILITY,
  SESSION_STATE_WATCH_CAPABILITY,
]);
export const BASE_CLIENT_CAPABILITIES: (typeof CLIENT_CAPABILITIES)[number][] = CLIENT_CAPABILITIES.filter(
  (capability) => !PRE_NEGOTIATION_ONLY_CAPABILITIES.has(capability),
);

/**
 * Capabilities this client may declare in `client_state`: only what the
 * connected server advertised in `hello`. Older servers reject a capability
 * outside their whitelist and drop the whole frame, losing visibility,
 * viewing session and base capabilities.
 */
export function negotiatedClientCapabilities(
  serverCapabilities: readonly string[] | undefined,
): (typeof CLIENT_CAPABILITIES)[number][] {
  if (!Array.isArray(serverCapabilities)) return [];
  return clientCapabilitiesForServer(serverCapabilities);
}

/**
 * Session-tail runtime state shared by the WebSocket handler and the transcript
 * view:
 * - versioned tail records plus their current-epoch confirmations;
 * - skip/release orders used to unblock the unread gate;
 * - per-session gate timeout bookkeeping for the fallback HTTP path.
 *
 * Pure enough to unit-test without React or a socket. The network/cache side
 * effects live in `sessions.ts` / `App.tsx`.
 */

export interface TailFrameMessage {
  sessionId: string;
  epoch: string;
  metaVersion: string;
  contentOrder: ContentOrder;
  stateOrder?: Order;
  metadataComplete: boolean;
  metadataPartial?: boolean;
  metadataOmitted?: { turns?: number; branches?: number; tasks?: number };
  partialTurn?: boolean;
  updatedItemsComplete: boolean;
  tail: SessionTailData;
}

export interface TailAckMessage {
  epoch: string;
  entries: SessionTailAckEntry[];
}

export interface TailSkipMessage {
  sessionId: string;
  epoch: string;
  reason: SessionTailSkipReason;
  releaseOrder: Order;
  metaVersion?: string;
  contentOrder?: ContentOrder;
  stateOrder?: Order;
  scope?: SessionTailSkipClass;
  retryAfterMs?: number;
  detail?: string;
}

/** Map a skip to its client class; old servers omit `scope`, so map reason. */
export function skipClassForMessage(message: {
  reason: SessionTailSkipReason;
  scope?: SessionTailSkipClass;
  detail?: string;
}): SessionTailSkipClass {
  if (message.scope === 'capability' || message.scope === 'transient' || message.scope === 'session') {
    return message.scope;
  }
  switch (message.reason) {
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

/**
 * Content-identity fingerprint for skip dedup/terminal notice. `stateOrder` and
 * `releaseOrder` are excluded: under the global HLC every skip gets a fresh
 * order, so keying on it would never dedup and would loop.
 */
export function skipFingerprint(message: {
  sessionId: string;
  reason: SessionTailSkipReason;
  detail?: string;
  metaVersion?: string;
  contentOrder?: ContentOrder;
}): string {
  const identity = `${message.reason}|${message.detail ?? ''}`;
  if (message.metaVersion || message.contentOrder) {
    const co = message.contentOrder
      ? `${message.contentOrder.epoch}:${message.contentOrder.ms}:${message.contentOrder.seq}`
      : '';
    return `${identity}|${message.metaVersion ?? ''}|${co}`;
  }
  return `${identity}|${message.sessionId}`;
}

export interface TailSkipResult {
  epochMismatch: boolean;
  releaseOrder?: Order;
  scope?: SessionTailSkipClass;
  action?: 'refresh' | 'capability' | 'ignore' | 'dedup' | 'notice';
  attempt?: number;
  retryAfterMs?: number;
  fingerprint?: string;
}

export interface BoundedUnverifiedResult {
  retry: boolean;
  attempt: number;
  notify: boolean;
}

export const BOUNDED_FALLBACK_MAX_ATTEMPTS = 2;
export const TRANSIENT_SKIP_MAX_ATTEMPTS = 2;

export interface TailConfirmResult {
  /** Sessions whose confirmation state became current. */
  confirmed: string[];
  /** Sessions that received an explicit skip/release for the current epoch. */
  skipped: string[];
}

export interface TailFrameResult {
  accepted: boolean;
  reason?: 'epoch' | 'partial' | 'order';
  record?: CachedTailRecord;
  completeUpgrade?: boolean;
}

export interface TailStateMessage {
  type: 'session_tail_state';
  sessionId: string;
  epoch: string;
  metaVersion?: string;
  contentOrder?: ContentOrder;
  stateOrder: Order;
  summary?: SessionSummary;
  tasks?: BackgroundTaskInfo[];
  tasksStale?: boolean;
  tasksComplete: boolean;
  turnState?: SessionTurnState;
  stateGap?: true;
  stateStale?: true;
  runtimeState?: Record<string, unknown>;
}

export interface DynamicObservation {
  epoch: string;
  stateOrder: Order;
  metaVersion?: string;
  contentOrder?: ContentOrder;
  summary?: SessionSummary;
  tasks?: BackgroundTaskInfo[];
  tasksStale: boolean;
  tasksComplete: boolean;
  turnState?: SessionTurnState;
  stateGap?: boolean;
  stateStale?: boolean;
  runtimeState?: Record<string, unknown>;
}

export type AcceptDetailResult =
  | { accepted: true; reason: 'ok'; record: CachedTailRecord }
  | {
      accepted: false;
      reason: 'epoch' | 'order' | 'partial' | 'missing-version' | 'unbounded';
      record: CachedTailRecord | null;
    };

interface CompletenessShape {
  metadataComplete?: boolean;
  metadataPartial?: boolean;
  metadataOmitted?: { turns?: number; branches?: number; tasks?: number };
}

export function isMetadataComplete(input: CompletenessShape): boolean {
  if (input.metadataComplete === false || input.metadataPartial === true) return false;
  const omitted = input.metadataOmitted;
  return !(omitted && ((omitted.turns ?? 0) > 0 || (omitted.branches ?? 0) > 0 || (omitted.tasks ?? 0) > 0));
}

function isValidOrder(value: unknown): value is Order {
  if (!value || typeof value !== 'object') return false;
  const order = value as { epoch?: unknown; ms?: unknown; seq?: unknown };
  return (
    typeof order.epoch === 'string' &&
    typeof order.ms === 'number' &&
    Number.isFinite(order.ms) &&
    typeof order.seq === 'number' &&
    Number.isFinite(order.seq)
  );
}

function isValidTurnState(value: unknown): value is SessionTurnState {
  if (!value || typeof value !== 'object') return false;
  const turn = value as { turnId?: unknown; phase?: unknown; workedMs?: unknown; updatedAt?: unknown };
  if (typeof turn.turnId !== 'string' || !turn.turnId) return false;
  if (turn.phase !== 'working' && turn.phase !== 'waiting' && turn.phase !== 'completed' && turn.phase !== 'failed') {
    return false;
  }
  if (typeof turn.workedMs !== 'number' || !Number.isFinite(turn.workedMs) || turn.workedMs < 0) return false;
  if (typeof turn.updatedAt !== 'number' || !Number.isFinite(turn.updatedAt)) return false;
  return true;
}

export interface TailSnapshotSummary {
  id: string;
  unreadAt?: string;
  unreadContentOrder?: ContentOrder;
  unreadEpoch?: string;
}

function orderKey(order: ContentOrder | Order): string {
  return `${order.epoch}:${order.ms}:${order.seq}`;
}

function isSameOrAfter(actual: Order | undefined, target: Order): boolean {
  if (!actual) return false;
  const cmp = compareOrder(actual, target);
  return cmp !== null && cmp >= 0;
}

/** Parsed summary fields stay from the versioned tail; live/app-state fields keep the row. */
const DYNAMIC_SUMMARY_KEYS = [
  'running',
  'held',
  'runningSource',
  'heldBy',
  'backgroundOwned',
  'activity',
  'turnEnded',
  'waitingEpisode',
  'waitingAcked',
  'control',
  'permissionMode',
  'planBaseMode',
  'bypassAvailable',
  'preferredModel',
  'effort',
  'preferredEffort',
  'fastMode',
  'preferredFastMode',
  'ultracode',
  'preferredUltracode',
  'systemPrompt',
  'unreadAt',
  'unreadContentOrder',
  'unreadEpoch',
  'pinnedAt',
  'archivedAt',
] as const;

/**
 * Detail-only fields the compact sidebar list strips before it reaches the
 * client, so an absent row field means "not sent", not "cleared". The
 * versioned tail already carries the merged snapshot value for them; the row
 * still wins whenever it provides one (including an explicit null clear).
 */
const COMPACT_OMITTED_SUMMARY_KEYS = ['lastTurnId', 'context', 'goal'] as const;

export function mergeTailSummary(
  tailSummary: SessionSummary | undefined,
  current: SessionSummary | undefined,
): SessionSummary | undefined {
  if (!tailSummary) return current;
  if (!current || current.id !== tailSummary.id) return tailSummary;
  const merged = { ...tailSummary } as SessionSummary;
  const fields = merged as unknown as Record<string, unknown>;
  // Dynamic/app-state fields are owned by the list/runtime overlay: stale
  // transcript-derived values must not leak back into the row.
  for (const key of DYNAMIC_SUMMARY_KEYS) {
    delete fields[key];
    const value = current[key];
    if (value !== undefined) {
      fields[key] = value;
    }
  }
  for (const key of COMPACT_OMITTED_SUMMARY_KEYS) {
    const value = current[key];
    if (value !== undefined) {
      fields[key] = value;
    }
  }
  return merged;
}

export function tailRecordBytes(input: TailSegmentInput): number {
  return weighValue(input);
}

export function recordToInput(record: CachedTailRecord): TailSegmentInput {
  const { schema: _schema, savedAt: _savedAt, bytes: _bytes, usedAt: _usedAt, ...input } = record;
  return input;
}

export function tailRecordToDetail(record: CachedTailRecord): SessionDetail {
  return {
    summary: record.summary,
    items: record.items,
    ...(record.turns ? { turns: record.turns } : {}),
    ...(record.branches ? { branches: record.branches } : {}),
    ...(record.tasks ? { tasks: record.tasks } : {}),
    ...(record.tasksStale ? { tasksStale: true } : {}),
    ...(record.hasMoreBefore ? { hasMoreBefore: true } : {}),
    before: record.before ?? null,
    ...(record.historyTruncated ? { historyTruncated: true } : {}),
    ...(record.partialTurn
      ? {
          bounded: {
            outcome: 'bounded' as const,
            reason: 'none' as const,
            partialTurn: true,
            hasMoreBefore: record.hasMoreBefore === true,
            before: record.before ?? null,
            stateOrder: record.contentOrder,
            epoch: record.contentOrder.epoch,
          },
        }
      : {}),
    metaVersion: record.metaVersion,
    contentOrder: record.contentOrder,
    metadataComplete: record.metadataComplete,
    ...(record.metadataPartial ? { metadataPartial: true } : {}),
    ...(record.metadataOmitted ? { metadataOmitted: record.metadataOmitted } : {}),
    ...(record.updatedItems ? { updatedItems: record.updatedItems } : {}),
    updatedItemsComplete: record.updatedItemsComplete,
  };
}

export class SessionTailRuntime {
  /** Server clock epoch advertised by the current connection's hello. */
  epoch: string | null = null;
  /** The server advertised the session_tail capability on this connection. */
  supported = false;
  /** The chat socket is currently open. */
  online = false;
  /**
   * Whether hello established the connection's capability. Before that the
   * server may still support tail, so unread rows gate instead of assuming
   * the legacy path; an explicit legacy hello or an offline connection keeps
   * the legacy behavior.
   */
  private helloSeen = false;
  private readonly records = new Map<string, CachedTailRecord>();
  /** Connection generation bound to each confirmation. */
  connGen = 0;
  private readonly confirmations = new Map<
    string,
    { connGen: number; metaVersion: string; contentOrder: ContentOrder }
  >();
  private readonly releases = new Map<string, Order>();
  private readonly gateSeen = new Map<string, { key: string; since: number }>();
  private readonly observations = new Map<string, DynamicObservation>();
  private readonly listStateOrders = new Map<string, Order>();
  private fallbackAttempts = new Set<string>();
  /**
   * Sessions whose tail lane is unavailable on this connection (an explicit
   * skip or a failed confirmation). HTTP page/delta responses are authoritative
   * for them until the connection/epoch changes or a tail confirmation lands.
   */
  private fallbackSessions = new Set<string>();
  /** Highest content version observed from any current-epoch response/HTTP body. */
  private readonly versionFloors = new Map<string, { metaVersion: string; contentOrder: ContentOrder }>();
  /** Negotiated capabilities on this connection's hello. */
  boundedDetailSupported = false;
  stateWatchSupported = false;
  private readonly sessionSkips = new Map<
    string,
    { fingerprint: string; attempts: number; lastEventKey?: string; notified: boolean }
  >();
  private readonly transientSkips = new Map<
    string,
    { fingerprint: string; attempts: number; retryAt: number; notified: boolean; lastEventKey?: string }
  >();
  private readonly boundedUnverified = new Map<string, { attempts: number; notified: boolean }>();

  setConnection(next: {
    epoch?: string | null;
    supported: boolean;
    online: boolean;
    connGen?: number;
    boundedDetail?: boolean;
    stateWatch?: boolean;
  }): {
    changed: boolean;
    epochChanged: boolean;
    connGenChanged: boolean;
  } {
    const epochChanged = next.epoch !== undefined && next.epoch !== this.epoch;
    const nextConnGen = next.connGen ?? this.connGen;
    const connGenChanged = nextConnGen !== this.connGen;
    const nextBounded = next.online && next.supported ? next.boundedDetail === true : false;
    const nextStateWatch = next.online && next.supported ? next.stateWatch === true : false;
    const capChanged = nextBounded !== this.boundedDetailSupported || nextStateWatch !== this.stateWatchSupported;
    const changed =
      epochChanged || connGenChanged || capChanged || next.supported !== this.supported || next.online !== this.online;
    if (!next.online) {
      // Confirmations/releases are per connection: after a drop the client
      // must get a fresh ack/frame/skip before gating or painting a tail again.
      this.confirmations.clear();
      this.releases.clear();
      this.fallbackAttempts.clear();
      this.fallbackSessions.clear();
      this.observations.clear();
      this.listStateOrders.clear();
      this.clearSkipBookkeeping();
    }
    if (epochChanged || connGenChanged) {
      if (epochChanged) this.epoch = next.epoch ?? null;
      this.connGen = nextConnGen;
      // Old-epoch/old-generation confirmations and skip releases cannot
      // validate the new connection or epoch.
      this.confirmations.clear();
      this.releases.clear();
      this.fallbackAttempts.clear();
      this.fallbackSessions.clear();
      this.gateSeen.clear();
      this.versionFloors.clear();
      this.observations.clear();
      this.listStateOrders.clear();
      this.clearSkipBookkeeping();
    } else if (next.epoch === null && this.epoch !== null) {
      this.epoch = null;
    }
    this.supported = next.supported;
    this.online = next.online;
    this.boundedDetailSupported = nextBounded;
    this.stateWatchSupported = nextStateWatch;
    if (next.online) this.helloSeen = true;
    return { changed, epochChanged, connGenChanged };
  }

  private clearSkipBookkeeping(): void {
    this.sessionSkips.clear();
    this.transientSkips.clear();
    this.boundedUnverified.clear();
  }

  private clearSkipState(id: string): void {
    this.sessionSkips.delete(id);
    this.transientSkips.delete(id);
    this.boundedUnverified.delete(id);
  }

  get active(): boolean {
    return this.supported && this.online && this.epoch !== null;
  }

  reset(): void {
    this.records.clear();
    this.confirmations.clear();
    this.releases.clear();
    this.gateSeen.clear();
    this.fallbackAttempts.clear();
    this.fallbackSessions.clear();
    this.versionFloors.clear();
    this.observations.clear();
    this.listStateOrders.clear();
    this.clearSkipBookkeeping();
    this.epoch = null;
    this.supported = false;
    this.online = false;
    this.boundedDetailSupported = false;
    this.stateWatchSupported = false;
    this.helloSeen = false;
  }

  /** Drop one session's cached tail after the server confirms it is gone. */
  forget(id: string): void {
    this.records.delete(id);
    this.confirmations.delete(id);
    this.releases.delete(id);
    this.gateSeen.delete(id);
    this.versionFloors.delete(id);
    this.observations.delete(id);
    this.listStateOrders.delete(id);
    this.fallbackSessions.delete(id);
    this.clearFallback(id);
    this.clearSkipState(id);
  }

  /** Load a persisted record for offline/history paint; runtimes keep the newest. */
  loadRecord(record: CachedTailRecord): void {
    const existing = this.records.get(record.sessionId);
    if (!existing) {
      this.records.set(record.sessionId, record);
      return;
    }
    if (existing.metaVersion === record.metaVersion) {
      if (!existing.metadataComplete && record.metadataComplete) {
        this.records.set(record.sessionId, record);
      }
      return;
    }
    const cmp = compareOrder(existing.contentOrder, record.contentOrder);
    if (cmp === null || cmp < 0) {
      this.records.set(record.sessionId, record);
    }
  }

  getRecord(id: string): CachedTailRecord | null {
    return this.records.get(id) ?? null;
  }

  /**
   * A local record is current only when the server confirmed the exact
   * metaVersion + contentOrder in the current epoch (ack current or a frame).
   */
  isConfirmed(id: string): boolean {
    if (!this.active) return false;
    const record = this.records.get(id);
    if (!record || !this.epoch) return false;
    if (record.contentOrder.epoch !== this.epoch) return false;
    const confirmed = this.confirmations.get(id);
    return (
      confirmed !== undefined &&
      confirmed.connGen === this.connGen &&
      confirmed.metaVersion === record.metaVersion &&
      orderEquals(confirmed.contentOrder, record.contentOrder)
    );
  }

  /**
   * Drop one session's confirmation so the next view revalidates it with the
   * server. The cached record stays paintable as unconfirmed.
   */
  invalidateConfirmation(id: string): void {
    this.confirmations.delete(id);
  }

  getConfirmedRecord(id: string): CachedTailRecord | null {
    return this.isConfirmed(id) ? (this.records.get(id) ?? null) : null;
  }

  /**
   * Whether an HTTP/delta body may confirm content for auto-read and reveal.
   * A tail-capable connection requires the matching tail confirmation, except
   * for a session that already fell back to the legacy HTTP path in this
   * connection; once hello rules out tail support, a server response itself is
   * authoritative. Before hello the capability is still unknown, so cached
   * content stays unconfirmed.
   */
  confirmsHttpContent(id: string): boolean {
    if (this.active) return this.fallbackSessions.has(id) || this.isConfirmed(id);
    return this.helloSeen && !this.supported;
  }

  /** Record that tail is unavailable for one session on this connection. */
  noteTailUnavailable(id: string): void {
    if (!this.active) return;
    this.fallbackSessions.add(id);
  }

  /** Whether this session already fell back to HTTP content on this connection. */
  isFallbackSession(id: string): boolean {
    return this.active && this.fallbackSessions.has(id);
  }

  knownEntries(ids: readonly string[]): Array<{ id: string; metaVersion?: string; contentOrder?: ContentOrder }> {
    if (!this.active) return [];
    const known: Array<{ id: string; metaVersion?: string; contentOrder?: ContentOrder }> = [];
    for (const id of ids) {
      const record = this.records.get(id);
      if (!record || !this.epoch || record.contentOrder.epoch !== this.epoch) continue;
      known.push({ id, metaVersion: record.metaVersion, contentOrder: record.contentOrder });
    }
    return known;
  }

  applyAck(message: TailAckMessage): TailConfirmResult {
    const result: TailConfirmResult = { confirmed: [], skipped: [] };
    if (!this.epoch || message.epoch !== this.epoch) return result;
    for (const entry of message.entries) {
      if (entry.releaseOrder.epoch !== this.epoch) continue;
      if (entry.status === 'skipped') {
        this.noteRelease(entry.id, entry.releaseOrder);
        result.skipped.push(entry.id);
        continue;
      }
      if (entry.status === 'current') {
        const record = this.records.get(entry.id);
        if (
          record &&
          entry.metaVersion === record.metaVersion &&
          entry.contentOrder !== undefined &&
          orderEquals(entry.contentOrder, record.contentOrder) &&
          record.contentOrder.epoch === this.epoch
        ) {
          this.confirmations.set(entry.id, {
            connGen: this.connGen,
            metaVersion: entry.metaVersion,
            contentOrder: entry.contentOrder,
          });
          this.noteRelease(entry.id, entry.releaseOrder);
          this.fallbackAttempts.delete(entry.id);
          this.fallbackSessions.delete(entry.id);
          this.clearSkipState(entry.id);
          result.confirmed.push(entry.id);
        }
      }
    }
    return result;
  }

  /**
   * Apply a `session_tail` frame through the same content CAS as IndexedDB:
   * same version only upgrades partial -> complete, different versions only a
   * strictly greater content order replaces the record.
   */
  acceptFrame(message: TailFrameMessage, fallbackSummary?: SessionSummary | null): TailFrameResult {
    if (!this.epoch || message.epoch !== this.epoch || message.contentOrder.epoch !== this.epoch) {
      return { accepted: false, reason: 'epoch' };
    }
    const baseSummary = message.tail.summary ?? fallbackSummary ?? undefined;
    if (!baseSummary) return { accepted: false, reason: 'order' };
    const existing = this.records.get(message.sessionId);
    const floor = this.versionFloors.get(message.sessionId);
    if (floor) {
      const floorCmp = compareOrder(floor.contentOrder, message.contentOrder);
      if (floorCmp !== null && floorCmp > 0) return { accepted: false, reason: 'order' };
      if (floorCmp === 0 && floor.metaVersion !== message.metaVersion) {
        return { accepted: false, reason: 'order' };
      }
    }
    const summary = mergeTailSummary(message.tail.summary, baseSummary) ?? baseSummary;
    const metadataComplete = isMetadataComplete({
      metadataComplete: message.metadataComplete,
      ...(message.metadataPartial ? { metadataPartial: true } : {}),
      ...(message.metadataOmitted ? { metadataOmitted: message.metadataOmitted } : {}),
    });
    const candidate: CachedTailRecord = {
      sessionId: message.sessionId,
      schema: TAIL_RECORD_SCHEMA,
      currentEpoch: this.epoch,
      metaVersion: message.metaVersion,
      contentOrder: message.contentOrder,
      metadataComplete,
      ...(message.metadataPartial ? { metadataPartial: true } : {}),
      ...(message.metadataOmitted ? { metadataOmitted: message.metadataOmitted } : {}),
      updatedItemsComplete: message.updatedItemsComplete,
      summary,
      items: message.tail.items,
      ...(message.tail.turns ? { turns: message.tail.turns } : {}),
      ...(message.tail.branches ? { branches: message.tail.branches } : {}),
      ...(message.tail.tasks ? { tasks: message.tail.tasks } : {}),
      ...(message.tail.tasksStale ? { tasksStale: true } : {}),
      ...(message.tail.hasMoreBefore ? { hasMoreBefore: true } : {}),
      ...(message.tail.before !== undefined ? { before: message.tail.before } : {}),
      ...(message.tail.historyTruncated ? { historyTruncated: true } : {}),
      ...(message.partialTurn ? { partialTurn: true } : {}),
      ...(message.tail.updatedItems ? { updatedItems: message.tail.updatedItems } : {}),
      savedAt: Date.now(),
      bytes: 0,
      usedAt: Date.now(),
    };
    candidate.bytes = tailRecordBytes(recordToInput(candidate));
    let completeUpgrade = false;
    if (existing && existing.contentOrder.epoch === this.epoch) {
      if (existing.metaVersion === message.metaVersion) {
        if (existing.metadataComplete && !candidate.metadataComplete) {
          return { accepted: false, reason: 'partial' };
        }
        const cmp = compareOrder(existing.contentOrder, candidate.contentOrder);
        if (cmp === null || cmp > 0) return { accepted: false, reason: 'order' };
        if (existing.metadataComplete && candidate.metadataComplete) {
          // Duplicate complete frame: keep the already verified window, but
          // still confirm the version for this connection and record a larger
          // same-version order (re-registration in the same epoch).
          const orderAdvanced = compareOrder(existing.contentOrder, candidate.contentOrder) === -1;
          const record = orderAdvanced ? { ...existing, contentOrder: candidate.contentOrder } : existing;
          if (orderAdvanced) this.records.set(message.sessionId, record);
          this.confirmations.set(message.sessionId, {
            connGen: this.connGen,
            metaVersion: existing.metaVersion,
            contentOrder: record.contentOrder,
          });
          this.noteRelease(message.sessionId, record.contentOrder);
          this.fallbackAttempts.delete(message.sessionId);
          this.fallbackSessions.delete(message.sessionId);
          this.clearSkipState(message.sessionId);
          return { accepted: true, record };
        }
        completeUpgrade = !existing.metadataComplete && candidate.metadataComplete;
      } else {
        const cmp = compareOrder(existing.contentOrder, candidate.contentOrder);
        if (cmp === null || cmp >= 0) return { accepted: false, reason: 'order' };
      }
    }
    this.records.set(message.sessionId, candidate);
    this.versionFloors.set(message.sessionId, {
      metaVersion: candidate.metaVersion,
      contentOrder: candidate.contentOrder,
    });
    this.confirmations.set(message.sessionId, {
      connGen: this.connGen,
      metaVersion: candidate.metaVersion,
      contentOrder: candidate.contentOrder,
    });
    this.noteRelease(message.sessionId, candidate.contentOrder);
    this.fallbackAttempts.delete(message.sessionId);
    this.fallbackSessions.delete(message.sessionId);
    this.clearSkipState(message.sessionId);
    return { accepted: true, record: candidate, ...(completeUpgrade ? { completeUpgrade: true } : {}) };
  }

  acceptSkip(message: TailSkipMessage, now = Date.now()): TailSkipResult {
    if (!this.epoch || message.epoch !== this.epoch) return { epochMismatch: true };
    if (message.releaseOrder.epoch !== this.epoch) return { epochMismatch: true };
    const id = message.sessionId;
    const scope = skipClassForMessage(message);
    const fingerprint = skipFingerprint(message);
    const eventKey = message.stateOrder
      ? `${fingerprint}|${message.stateOrder.epoch}:${message.stateOrder.ms}:${message.stateOrder.seq}`
      : undefined;
    this.noteRelease(id, message.releaseOrder);
    if (scope === 'transient') {
      // Transient skips (hidden/budget/timeout) never invalidate a confirmed
      // window; they only schedule a bounded retry of the watch/state path.
      if (message.reason === 'hidden') {
        return { epochMismatch: false, releaseOrder: message.releaseOrder, scope, action: 'ignore', fingerprint };
      }
      const existing = this.transientSkips.get(id);
      if (existing && existing.fingerprint !== fingerprint) this.transientSkips.delete(id);
      const entry = this.transientSkips.get(id) ?? {
        fingerprint,
        attempts: 0,
        retryAt: 0,
        notified: false,
        ...(eventKey ? { lastEventKey: eventKey } : {}),
      };
      const mutable = { ...entry };
      if (mutable.attempts > 0 && now < mutable.retryAt && mutable.lastEventKey === eventKey) {
        return { epochMismatch: false, releaseOrder: message.releaseOrder, scope, action: 'dedup', fingerprint };
      }
      if (mutable.attempts >= TRANSIENT_SKIP_MAX_ATTEMPTS) {
        if (!mutable.notified) {
          mutable.notified = true;
          if (eventKey) mutable.lastEventKey = eventKey;
          this.transientSkips.set(id, mutable);
          return {
            epochMismatch: false,
            releaseOrder: message.releaseOrder,
            scope,
            action: 'notice',
            attempt: mutable.attempts,
            retryAfterMs: message.retryAfterMs,
            fingerprint,
          };
        }
        return { epochMismatch: false, releaseOrder: message.releaseOrder, scope, action: 'ignore', fingerprint };
      }
      mutable.attempts += 1;
      mutable.retryAt = now + (message.retryAfterMs ?? 500);
      if (eventKey) mutable.lastEventKey = eventKey;
      this.transientSkips.set(id, mutable);
      return {
        epochMismatch: false,
        releaseOrder: message.releaseOrder,
        scope,
        action: 'refresh',
        attempt: mutable.attempts,
        ...(message.retryAfterMs !== undefined ? { retryAfterMs: message.retryAfterMs } : {}),
        fingerprint,
      };
    }
    if (scope === 'capability') {
      // Server/mode says tail is unavailable for this session: drop the
      // confirmation, keep the window readable and mark the HTTP path for
      // this connection/epoch. No forced HTTP refresh unless unconfirmed.
      this.confirmations.delete(id);
      this.fallbackSessions.add(id);
      this.clearSkipState(id);
      return { epochMismatch: false, releaseOrder: message.releaseOrder, scope, action: 'capability', fingerprint };
    }
    // Session-scoped skip: the local window is unconfirmed and the active
    // view needs an authoritative bounded HTTP refresh (bounded per gen/id).
    this.confirmations.delete(id);
    const existing = this.sessionSkips.get(id);
    const entry =
      existing && existing.fingerprint === fingerprint
        ? existing
        : {
            fingerprint,
            attempts: existing?.attempts ?? 0,
            lastEventKey: existing?.lastEventKey,
            notified: existing?.notified ?? false,
          };
    if (eventKey && entry.lastEventKey === eventKey && entry.attempts > 0) {
      return {
        epochMismatch: false,
        releaseOrder: message.releaseOrder,
        scope,
        action: 'dedup',
        attempt: entry.attempts,
        fingerprint,
      };
    }
    if (entry.attempts >= BOUNDED_FALLBACK_MAX_ATTEMPTS) {
      if (!entry.notified) {
        entry.notified = true;
        entry.lastEventKey = eventKey;
        this.sessionSkips.set(id, entry);
        return {
          epochMismatch: false,
          releaseOrder: message.releaseOrder,
          scope,
          action: 'notice',
          attempt: entry.attempts,
          fingerprint,
        };
      }
      entry.lastEventKey = eventKey;
      this.sessionSkips.set(id, entry);
      return {
        epochMismatch: false,
        releaseOrder: message.releaseOrder,
        scope,
        action: 'ignore',
        attempt: entry.attempts,
        fingerprint,
      };
    }
    entry.attempts += 1;
    entry.lastEventKey = eventKey;
    entry.notified = false;
    this.sessionSkips.set(id, entry);
    return {
      epochMismatch: false,
      releaseOrder: message.releaseOrder,
      scope,
      action: 'refresh',
      attempt: entry.attempts,
      fingerprint,
    };
  }

  skipAttempts(id: string): number {
    return this.sessionSkips.get(id)?.attempts ?? 0;
  }

  transientSkipAttempts(id: string): number {
    return this.transientSkips.get(id)?.attempts ?? 0;
  }

  /**
   * A bounded HTTP response without the `bounded` marker must not confirm or
   * overwrite a window (old server / generic fallback page). Allow one auto
   * retry, then one notice; further repeats stay silent.
   */
  noteBoundedUnverified(id: string): BoundedUnverifiedResult {
    const existing = this.boundedUnverified.get(id) ?? { attempts: 0, notified: false };
    existing.attempts += 1;
    if (existing.attempts === 1) {
      this.boundedUnverified.set(id, existing);
      return { retry: true, attempt: existing.attempts, notify: false };
    }
    const notify = !existing.notified;
    existing.notified = true;
    this.boundedUnverified.set(id, existing);
    return { retry: false, attempt: existing.attempts, notify };
  }

  clearBoundedUnverified(id: string): void {
    this.boundedUnverified.delete(id);
  }

  /**
   * Record the version carried by a current-epoch HTTP detail/delta response.
   * It never replaces the confirmed tail window, but a later tail frame with
   * a smaller content order (or a different version at the same order) is
   * stale and must not overwrite what HTTP just delivered.
   */
  observeDetailVersion(id: string, metaVersion: string | undefined, contentOrder: ContentOrder | undefined): boolean {
    if (!this.epoch || !metaVersion || !contentOrder || contentOrder.epoch !== this.epoch) return false;
    const existing = this.versionFloors.get(id);
    if (existing) {
      const cmp = compareOrder(existing.contentOrder, contentOrder);
      if (cmp !== null && cmp >= 0) return false;
    }
    this.versionFloors.set(id, { metaVersion, contentOrder });
    this.clearSkipState(id);
    return true;
  }

  /** Merge a complete metadata response into a same-version record. */
  acceptCompleteMetadata(
    id: string,
    metaVersion: string,
    metadata: { turns?: unknown[]; branches?: unknown[]; tasks?: unknown[] },
  ): CachedTailRecord | null {
    const record = this.records.get(id);
    if (!record || record.metaVersion !== metaVersion || !this.epoch || record.contentOrder.epoch !== this.epoch) {
      return null;
    }
    if (record.metadataComplete) return record;
    const next: CachedTailRecord = {
      ...record,
      metadataComplete: true,
      turns: (metadata.turns ?? []) as TurnInfo[],
      branches: (metadata.branches ?? []) as Branch[],
      ...(metadata.tasks !== undefined ? { tasks: metadata.tasks as NonNullable<CachedTailRecord['tasks']> } : {}),
      savedAt: Date.now(),
      usedAt: Date.now(),
    };
    delete next.metadataPartial;
    delete next.metadataOmitted;
    if (metadata.tasks === undefined) delete next.tasks;
    next.bytes = tailRecordBytes(recordToInput(next));
    this.records.set(id, next);
    return next;
  }

  /**
   * Accept a HTTP tail=1 response as a current frame for the current epoch if
   * it carries a version/order. Rejections have no side effects.
   */
  acceptDetail(
    detail: SessionDetail,
    epoch: string | null,
    metadata: {
      metadataPartial?: boolean;
      metadataOmitted?: CachedTailRecord['metadataOmitted'];
      requireBounded?: boolean;
    } = {},
  ): AcceptDetailResult {
    if (!detail.metaVersion || !detail.contentOrder || !epoch) {
      return { accepted: false, reason: 'missing-version', record: null };
    }
    const id = detail.summary?.id;
    const existing = id ? (this.records.get(id) ?? null) : null;
    if (!this.epoch || epoch !== this.epoch || detail.contentOrder.epoch !== this.epoch) {
      return { accepted: false, reason: 'epoch', record: existing };
    }
    if (!detail.summary) {
      return { accepted: false, reason: 'order', record: existing };
    }
    if (metadata.requireBounded === true && !detail.bounded) {
      // Never confirm or overwrite a window from an unbounded/generic page
      // (old server fallback) that happens to carry a newer version.
      return { accepted: false, reason: 'unbounded', record: existing };
    }
    const metadataPartial = metadata.metadataPartial || detail.metadataPartial;
    const metadataOmitted = metadata.metadataOmitted ?? detail.metadataOmitted;
    const metadataComplete = isMetadataComplete({
      metadataComplete: detail.metadataComplete !== undefined ? detail.metadataComplete : !metadataPartial,
      ...(metadataPartial ? { metadataPartial: true } : {}),
      ...(metadataOmitted ? { metadataOmitted } : {}),
    });
    const result = this.acceptFrame(
      {
        sessionId: detail.summary.id,
        epoch,
        metaVersion: detail.metaVersion,
        contentOrder: detail.contentOrder,
        ...(detail.stateOrder ? { stateOrder: detail.stateOrder } : {}),
        metadataComplete,
        ...(metadataPartial ? { metadataPartial: true } : {}),
        ...(metadataOmitted ? { metadataOmitted } : {}),
        ...(detail.bounded?.partialTurn ? { partialTurn: true } : {}),
        updatedItemsComplete: detail.updatedItemsComplete === true,
        tail: {
          summary: detail.summary,
          items: detail.items,
          ...(detail.turns ? { turns: detail.turns } : {}),
          ...(detail.branches ? { branches: detail.branches } : {}),
          ...(detail.tasks ? { tasks: detail.tasks } : {}),
          ...(detail.tasksStale ? { tasksStale: true } : {}),
          ...(detail.hasMoreBefore ? { hasMoreBefore: true } : {}),
          before: detail.before ?? null,
          ...(detail.historyTruncated ? { historyTruncated: true } : {}),
          ...(detail.bounded?.partialTurn ? { partialTurn: true } : {}),
          ...(detail.updatedItems ? { updatedItems: detail.updatedItems } : {}),
        },
      },
      detail.summary,
    );
    if (!result.accepted || !result.record) {
      const reason = result.reason === 'partial' ? 'partial' : result.reason === 'epoch' ? 'epoch' : 'order';
      return { accepted: false, reason, record: this.records.get(detail.summary.id) ?? null };
    }
    return { accepted: true, reason: 'ok', record: result.record };
  }

  getObservation(id: string): DynamicObservation | null {
    return this.observations.get(id) ?? null;
  }

  /** Apply a dynamic state frame to the in-memory observation overlay. */
  acceptState(message: TailStateMessage): boolean {
    if (!this.active || !this.epoch) return false;
    if (message.epoch !== this.epoch) return false;
    if (message.metaVersion !== undefined && (typeof message.metaVersion !== 'string' || !message.metaVersion)) {
      return false;
    }
    if (message.contentOrder !== undefined && message.contentOrder.epoch !== this.epoch) return false;
    if (!isValidOrder(message.stateOrder) || message.stateOrder.epoch !== this.epoch) return false;
    if (message.summary === null || (message.summary !== undefined && typeof message.summary !== 'object'))
      return false;
    if (!message.summary && message.stateStale !== true && message.stateGap !== true) return false;
    if (typeof message.tasksComplete !== 'boolean') return false;
    if (message.tasks !== undefined && !Array.isArray(message.tasks)) return false;
    if (message.turnState !== undefined && !isValidTurnState(message.turnState)) return false;
    const candidate: DynamicObservation = {
      epoch: this.epoch,
      stateOrder: message.stateOrder,
      ...(message.metaVersion !== undefined ? { metaVersion: message.metaVersion } : {}),
      ...(message.contentOrder !== undefined ? { contentOrder: message.contentOrder } : {}),
      ...(message.summary !== undefined ? { summary: message.summary } : {}),
      ...(message.tasks !== undefined ? { tasks: message.tasks } : {}),
      tasksStale: message.tasksStale === true,
      tasksComplete: message.tasksComplete,
      ...(message.turnState !== undefined ? { turnState: message.turnState } : {}),
      ...(message.stateGap === true ? { stateGap: true } : {}),
      ...(message.stateStale === true ? { stateStale: true } : {}),
      ...(message.runtimeState !== undefined ? { runtimeState: message.runtimeState } : {}),
    };
    return this.applyObservation(message.sessionId, candidate);
  }

  /** Apply an authoritative `/state` snapshot; clears any pending stateGap. */
  acceptStateSnapshot(snapshot: SessionStateSnapshot): boolean {
    if (!this.active || !this.epoch) return false;
    if (snapshot.epoch !== this.epoch) return false;
    if (!isValidOrder(snapshot.stateOrder) || snapshot.stateOrder.epoch !== this.epoch) return false;
    if (snapshot.summary !== undefined && (snapshot.summary === null || typeof snapshot.summary !== 'object')) {
      return false;
    }
    if (snapshot.tasks !== undefined && !Array.isArray(snapshot.tasks)) return false;
    if (snapshot.turnState !== undefined && !isValidTurnState(snapshot.turnState)) return false;
    if (snapshot.metaVersion !== undefined && (typeof snapshot.metaVersion !== 'string' || !snapshot.metaVersion)) {
      return false;
    }
    if (snapshot.contentOrder !== undefined && snapshot.contentOrder.epoch !== this.epoch) return false;
    const candidate: DynamicObservation = {
      epoch: this.epoch,
      stateOrder: snapshot.stateOrder,
      tasksStale: snapshot.tasksStale === true,
      tasksComplete: snapshot.tasksComplete === true,
      ...(snapshot.summary !== undefined ? { summary: snapshot.summary } : {}),
      ...(snapshot.tasks !== undefined ? { tasks: snapshot.tasks } : {}),
      ...(snapshot.turnState !== undefined ? { turnState: snapshot.turnState } : {}),
      ...(snapshot.metaVersion !== undefined ? { metaVersion: snapshot.metaVersion } : {}),
      ...(snapshot.contentOrder !== undefined ? { contentOrder: snapshot.contentOrder } : {}),
      ...(snapshot.stateStale === true ? { stateStale: true } : {}),
      ...(snapshot.runtimeState !== undefined ? { runtimeState: snapshot.runtimeState } : {}),
    };
    return this.applyObservation(snapshot.sessionId, candidate);
  }

  /** Whether an unread row may show its marker from state observation alone. */
  hasStateGap(id: string): boolean {
    return this.observations.get(id)?.stateGap === true;
  }

  /**
   * Observe dynamic fields from an accepted detail/delta/metadata=complete
   * response. Missing `tasks` on a delta keeps the previous tasks view.
   */
  observeDetailResponse(
    detail:
      | SessionDetail
      | SessionDetailDelta
      | {
          sessionId?: string;
          summary?: SessionSummary;
          metaVersion?: string;
          contentOrder?: ContentOrder;
          stateOrder?: Order;
          tasks?: BackgroundTaskInfo[];
          tasksStale?: boolean;
          tasksComplete?: boolean;
          epoch?: string;
          after?: string | null;
        },
  ): boolean {
    if (!this.active || !this.epoch) return false;
    if (!detail.summary || typeof detail.summary !== 'object' || typeof detail.summary.id !== 'string') return false;
    const raw = detail as { epoch?: string; sessionId?: string };
    const stateOrder = detail.stateOrder;
    if (!isValidOrder(stateOrder) || stateOrder.epoch !== this.epoch) return false;
    if (raw.epoch !== undefined && raw.epoch !== this.epoch) return false;
    if (typeof detail.metaVersion !== 'string' || !detail.metaVersion) return false;
    const contentOrder = detail.contentOrder;
    if (!contentOrder || contentOrder.epoch !== this.epoch) return false;
    if (raw.sessionId !== undefined && raw.sessionId !== detail.summary.id) return false;
    const id = detail.summary.id;
    const existing = this.observations.get(id);
    const isDelta = 'after' in detail;
    const hasTasks = detail.tasks !== undefined || !isDelta;
    const tasks = hasTasks ? detail.tasks : existing?.tasks;
    const tasksStale = hasTasks ? detail.tasksStale === true : (existing?.tasksStale ?? false);
    const tasksComplete = hasTasks ? detail.tasksComplete === true : (existing?.tasksComplete ?? false);
    const candidate: DynamicObservation = {
      epoch: this.epoch,
      stateOrder,
      metaVersion: detail.metaVersion,
      contentOrder,
      summary: detail.summary,
      ...(tasks !== undefined ? { tasks } : {}),
      tasksStale,
      tasksComplete,
    };
    return this.applyObservation(id, candidate);
  }

  private applyObservation(id: string, candidate: DynamicObservation): boolean {
    const existing = this.observations.get(id);
    if (!existing) {
      this.observations.set(id, candidate);
      return true;
    }
    const cmp = compareOrder(candidate.stateOrder, existing.stateOrder);
    if (cmp === null) return false;
    if (cmp > 0) {
      this.observations.set(id, candidate);
      return true;
    }
    if (cmp < 0) return false;
    if (candidate.stateGap === true && existing.stateGap !== true) {
      // An explicit gap marker is delivered once even when a same-order state
      // frame carries no other new payload; the snapshot refetch clears it.
      this.observations.set(id, { ...existing, stateGap: true });
      return true;
    }
    const staticCmp =
      candidate.contentOrder && existing.contentOrder
        ? compareOrder(candidate.contentOrder, existing.contentOrder)
        : null;
    if (staticCmp !== null && staticCmp > 0) {
      this.observations.set(id, candidate);
      return true;
    }
    return false;
  }

  /**
   * List rows carry an optional snapshot `stateOrder`. Only a strictly newer
   * list snapshot may replace an already applied list state for the session.
   */
  noteListStateOrder(id: string, stateOrder: Order | undefined): boolean {
    if (!stateOrder || !isValidOrder(stateOrder)) return false;
    if (!this.epoch || stateOrder.epoch !== this.epoch) return false;
    if (!this.online) return false;
    const existing = this.listStateOrders.get(id);
    if (existing) {
      const cmp = compareOrder(existing, stateOrder);
      if (cmp === null || cmp >= 0) return false;
    }
    this.listStateOrders.set(id, stateOrder);
    return true;
  }

  listStateOrder(id: string): Order | null {
    return this.listStateOrders.get(id) ?? null;
  }

  /** Apply a local optimistic patch to an observation summary so it never reverts it. */
  patchObservationSummary(id: string, patch: Partial<SessionSummary>): void {
    const existing = this.observations.get(id);
    if (!existing?.summary) return;
    this.observations.set(id, { ...existing, summary: applySessionPatch(existing.summary, patch) });
  }

  /** Replace an observation summary after a confirmed local mutation. */
  setObservationSummary(id: string, summary: SessionSummary): void {
    const existing = this.observations.get(id);
    if (!existing) return;
    this.observations.set(id, { ...existing, summary });
  }

  /**
   * A list row carries a state snapshot order. Later-wins: only a strictly
   * newer list order may update the state observation/dynamic summary; an
   * older or equal list row never overwrites a newer observation.
   */
  applyListState(id: string, summary: SessionSummary, stateOrder: Order | undefined): boolean {
    if (!this.active || !this.epoch || !stateOrder || !isValidOrder(stateOrder)) return false;
    if (stateOrder.epoch !== this.epoch) return false;
    const existing = this.observations.get(id);
    if (existing) {
      const cmp = compareOrder(stateOrder, existing.stateOrder);
      if (cmp === null || cmp <= 0) return false;
    }
    if (!this.noteListStateOrder(id, stateOrder)) return false;
    if (existing) {
      this.observations.set(id, { ...existing, stateOrder, summary });
      return true;
    }
    this.observations.set(id, {
      epoch: this.epoch,
      stateOrder,
      summary,
      tasksStale: false,
      tasksComplete: false,
    });
    return true;
  }

  /** Clear a pending state-gap flag after a snapshot proved the state current. */
  clearStateGapFlag(id: string, stateOrder?: Order): boolean {
    const existing = this.observations.get(id);
    if (!existing) return false;
    if (!existing.stateGap && !stateOrder) return false;
    const { stateGap: _gap, ...rest } = existing;
    const next: DynamicObservation = { ...rest };
    if (stateOrder && isValidOrder(stateOrder) && this.epoch && stateOrder.epoch === this.epoch) {
      const cmp = compareOrder(stateOrder, existing.stateOrder);
      if (cmp !== null && cmp > 0) next.stateOrder = stateOrder;
    }
    this.observations.set(id, next);
    return true;
  }

  private noteRelease(id: string, order: Order): void {
    const previous = this.releases.get(id);
    if (!previous) {
      this.releases.set(id, order);
      return;
    }
    const cmp = compareOrder(previous, order);
    if (cmp !== null && cmp < 0) this.releases.set(id, order);
  }

  releaseOrderFor(id: string): Order | null {
    return this.releases.get(id) ?? null;
  }

  /** Register/refresh gate timeout observations for unread rows. */
  observeUnreadGates(sessions: readonly TailSnapshotSummary[], now: number): number | null {
    const live = new Set<string>();
    let nextDeadline: number | null = null;
    for (const session of sessions) {
      const target = session.unreadContentOrder;
      if (!session.unreadAt || !target) continue;
      live.add(session.id);
      const key = orderKey(target);
      const seen = this.gateSeen.get(session.id);
      if (!seen || seen.key !== key) {
        this.gateSeen.set(session.id, { key, since: now });
        const deadline = now + TAIL_GATE_TIMEOUT_MS;
        nextDeadline = nextDeadline === null ? deadline : Math.min(nextDeadline, deadline);
      } else if (now - seen.since < TAIL_GATE_TIMEOUT_MS) {
        const deadline = seen.since + TAIL_GATE_TIMEOUT_MS;
        nextDeadline = nextDeadline === null ? deadline : Math.min(nextDeadline, deadline);
      }
    }
    for (const id of [...this.gateSeen.keys()]) {
      if (!live.has(id)) this.gateSeen.delete(id);
    }
    return nextDeadline;
  }

  /**
   * Whether an unread row may show its marker. Legacy rows without a content
   * order or an old server/offline connection never gate; before hello the
   * capability is still unknown, so the row gates like an unconfirmed tail
   * until hello or the gate timeout. Once tail is active, the local confirmed
   * tail or a same-epoch skip release at/after the unread order (or the gate
   * timeout) is required.
   */
  isUnreadVisible(
    summary: Pick<SessionSummary, 'id' | 'unreadAt' | 'unreadContentOrder' | 'unreadEpoch'>,
    now = Date.now(),
  ): boolean {
    if (!summary.unreadAt) return true;
    const target = summary.unreadContentOrder;
    if (!target) return true;
    if (!this.active) return this.helloSeen || this.gateTimeoutReached(summary.id, target, now);
    if (this.epoch && target.epoch !== this.epoch) {
      // Old-epoch order: server startup reconciliation will refresh it. Gate
      // until that list update or release timeout, never compare across epochs.
    } else {
      const record = this.getConfirmedRecord(summary.id);
      if (record && isSameOrAfter(record.contentOrder, target)) return true;
      const release = this.releases.get(summary.id);
      if (release && isSameOrAfter(release, target)) return true;
    }
    return this.gateTimeoutReached(summary.id, target, now);
  }

  private gateTimeoutReached(id: string, target: ContentOrder, now: number): boolean {
    const seen = this.gateSeen.get(id);
    return seen !== undefined && seen.key === orderKey(target) && now - seen.since >= TAIL_GATE_TIMEOUT_MS;
  }

  /** One fallback attempt per session/episode for a waiting active open. */
  claimFallback(id: string, reason: string): boolean {
    const key = `${id}:${reason}`;
    if (this.fallbackAttempts.has(key)) return false;
    this.fallbackAttempts.add(key);
    return true;
  }

  clearFallback(id: string): void {
    for (const key of [...this.fallbackAttempts]) {
      if (key.startsWith(`${id}:`)) this.fallbackAttempts.delete(key);
    }
  }

  recordsSnapshot(): CachedTailRecord[] {
    return [...this.records.values()];
  }
}
