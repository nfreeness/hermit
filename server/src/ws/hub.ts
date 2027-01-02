import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import type {
  ClientMsg,
  ContentOrder,
  ImageRef,
  InterruptedRun,
  Order,
  PermissionMode,
  ServerErrorCode,
  ServerMsg,
  SessionActivity,
  SessionTailAckEntry,
  StateOrder,
} from '@hermit/protocol';
import { compareOrder, isEffortLevel, orderAfter, orderEquals } from '@hermit/protocol';
import {
  BASELINE_PROTOCOL_EPOCH,
  CAPABILITIES_HARD_MAX,
  CAPABILITIES_MAX,
  CLIENT_CAPABILITIES,
  CLOSE_OUTBOUND_OVERFLOW,
  FRAME_CHUNKS_CAPABILITY,
  PROTOCOL_EPOCH,
  RUN_RESYNC_MAX_CONCURRENT_PER_CONNECTION,
  SESSION_STATE_WATCH_CAPABILITY,
  SESSION_STATE_WATCH_MAX,
  SESSION_TAIL_CAPABILITY,
  VIEW_SUBSCRIPTION_CAPABILITY,
  clientNegotiableCapabilitiesAtEpoch,
  serverAdvertisedCapabilities,
  type ClientCapabilitiesIssue,
  type RunResyncErrorCode,
} from '@hermit/protocol';
import type { RunResyncSink } from '../agent/run-spool.js';
import type { RunManager, RunManagerControlPort } from '../agent/run-manager.js';
import { WIRE_SNAPSHOT_BUDGET_BYTES } from '../agent/run-manager.js';
import { SideQuestionManager } from '../agent/side-question.js';
import { PromptStoreError, type PromptStore } from '../agent/system-prompts.js';
import type { TranscriptSource } from '../agent/transcript.js';
import { backendOfSession, effortAllowedForBackend, permissionModesFor, supportsFeature } from '../agent/registry.js';
import { getCapabilities, allModelCaches } from '../agent/capabilities.js';
import type { InteractivePool } from '../transcript/interactive-pool.js';
import { getDetailClock, hasDetailClock } from '../transcript/detail-clock.js';
import {
  buildIndependentStateFrame,
  buildStateFrameFrom,
  currentDetailEpoch,
  fetchSessionTail,
  retryAfterMsFor,
  skipScopeFor,
  stateFrameMessage,
  tailFrameMessage,
  tailSkipMessage,
  type BuiltStateFrame,
  type TailFetchResult,
  type TailFrameOptions,
} from '../transcript/tail-service.js';
import { consumeStateGap, hasStateGap, markStateGap } from '../transcript/state-gaps.js';
import { captureDynamicSnapshotWithOrder } from '../transcript/dynamic-snapshot.js';
import {
  TAIL_CONN_DATA_LIMIT_BYTES,
  TAIL_CONTROL_FRAME_MAX_BYTES,
  TAIL_CONTROL_QUEUE_MAX_BYTES,
  TAIL_PENDING_MAX,
  TAIL_PENDING_MAX_BYTES,
} from '../transcript/tail-projection.js';
import { normalizeTailWindowRequest, type TailWindowRequest } from '../transcript/tail-window.js';
import {
  captureSessionContentOrder,
  isTailListable,
  loadModelTail,
  modelTailVersion,
  promoteModelTail,
  readModelTail,
  readModelTailMeta,
  resolveFullTailMeta,
  type ReadModelTailView,
} from '../read-model/index.js';
import { cancelTailSession } from '../costs/worker-pool.js';
import type { TailMetaData } from '../read-model/store.js';
import { getDetailVersions } from '../transcript/detail-version.js';
import { sessionResumeTimesAsync } from '../claude/subagents.js';
import { getPreferences } from '../config.js';
import { SERVER_TIME_ZONE, serverNow } from '../time.js';
import { getSessionState, setSessionModel } from '../state/app-state.js';
import { sessionOriginSummary } from '../agent/session-records.js';
import { noteSessionTailDelivered } from '../state/unread-tail.js';
import { attachmentByIdAsync } from '../state/attachments.js';
import { getTelemetry } from '../state/telemetry.js';
import { clientAddress, identityOf, isLocalRequest } from '../http/auth.js';
import { parseClientMessage, WS_MAX_PAYLOAD_BYTES } from './parse-client-message.js';
import { protocolV2Enabled } from '../protocol-flag.js';
import { writerGateDeniedCode } from '../supervisor/writer-gate.js';
import { registeredProjectPathAsync } from '../http/paths.js';
import {
  CONNECTION_TIMEOUT_MS,
  HIDDEN_CONNECTION_TIMEOUT_MS,
  closeConnection,
  isLiveConnection,
  openConnection,
  setConnectionFocused,
  setConnectionViewing,
  setConnectionVisible,
  touchConnection,
  type ConnectionRecord,
} from '../state/connections.js';
import { takeInterruptedRuns } from '../state/run-state.js';
import { errorMessage } from '../coded-error.js';
import { scopeOfFrame, isHiddenSkippableFrame, isTrimmableRunFrame } from './session-scope.js';
import { sameSessionActivity } from '../agent/run-activity.js';
import {
  DEFAULT_WS_OUTBOUND_LIMITS,
  FragmentBufferBudget,
  WsOutboundQueue,
  isFragmentableFrame,
  type FragmentAdmission,
  type WsOutboundLimits,
} from './outbound.js';
import { createLogger, type Logger } from '../logging/index.js';
import {
  ConnectionEventThrottle,
  connectionLog,
  connectionOrigin,
  recordConnectionEvent,
  type ConnectionCloseReason,
} from '../logging/connection-log.js';

const HEARTBEAT_MS = 25_000;
/** Background-step summaries are coalesced per session instead of per token. */
const ACTIVITY_THROTTLE_MS = 1_200;
const CLIENT_TIMEOUT_MS = CONNECTION_TIMEOUT_MS;
const PERMISSION_MODES = new Set<PermissionMode>([
  'default',
  'acceptEdits',
  'plan',
  'bypassPermissions',
  'dontAsk',
  'auto',
]);
const BASELINE_CLIENT_CAPABILITY_SET: ReadonlySet<string> = new Set(CLIENT_CAPABILITIES);
const CLIENT_CAPABILITY_SET: ReadonlySet<string> = new Set(
  clientNegotiableCapabilitiesAtEpoch(BASELINE_PROTOCOL_EPOCH),
);
const CLIENT_CAPABILITY_SET_V2: ReadonlySet<string> = new Set(clientNegotiableCapabilitiesAtEpoch(PROTOCOL_EPOCH));

function queryCapabilities(req: IncomingMessage): string[] {
  let raw: string | null = null;
  try {
    raw = new URL(req.url ?? '/', 'http://localhost').searchParams.get('capabilities');
  } catch {
    return [];
  }
  if (!raw) return [];
  const recognized = new Set<string>();
  for (const part of raw.split(',')) {
    const capability = part.trim();
    if (BASELINE_CLIENT_CAPABILITY_SET.has(capability)) recognized.add(capability);
  }
  return [...recognized];
}

interface ClientState {
  lastSeen: number;
  record: ConnectionRecord;
  /** This connection asked for session-scoped streaming frames. */
  viewingOnly: boolean;
  /** Runs this connection started; they keep streaming even after a switch. */
  ownedRuns: Set<string>;
  /** Capabilities the client declared in the upgrade query or `client_state`. */
  capabilities?: Set<string>;
  outbound?: WsOutboundQueue;
  /** Shared large-frame budget across this connection's outbound queue and resync hold. */
  fragmentBudget?: FragmentBufferBudget;
  resyncs?: Map<string, ActiveClientResync>;
  /** Broadcast frames held while a run resync is in flight on this connection. */
  pendingBroadcast?: PendingBroadcast[];
  pendingBytes?: number;
  /** Server-initiated close reason, read when the socket's close/error fires. */
  pendingClose?: { reason: ConnectionCloseReason; code?: number; text?: string };
  /** Bounded tail watch subscription for this connection. */
  watch?: WatchState;
  /** Independent state-plane subscription (`session_state_watch`). */
  stateWatch?: StateWatchState;
  /** Per-connection bounded control queue for tail acks/skips. */
  tailControl?: TailControlQueue;
  /** Highest version actually delivered to this visible viewer while it was viewing. */
  viewedCoverage?: { sessionId: string; order: Order };
}

interface TailControlAckItem {
  kind: 'ack';
  epoch: string;
  entry: SessionTailAckEntry;
  bytes: number;
}

interface TailControlSkipItem {
  kind: 'skip';
  message: Extract<ServerMsg, { type: 'session_tail_skip' }>;
  bytes: number;
}

type TailControlItem = TailControlAckItem | TailControlSkipItem;

interface TailControlQueue {
  /** Latest ack/skip per session id (insertion order preserved). */
  pending: Map<string, TailControlItem>;
  pendingBytes: number;
  /** Bytes handed to the outbound queue and not yet sent. */
  outstandingBytes: number;
  flushing: boolean;
}

interface PendingTailRef {
  sessionId: string;
  acceptMetadataPartial: boolean;
  createdAt: number;
  /** Estimated reference bytes, not the parked payload. */
  bytes: number;
}

/** Bounded tail-lane saturation skip (budget, no content parse on the caller). */
function busyTailSkip(): Extract<TailFetchResult, { kind: 'skip' }> {
  const order = getDetailVersions().nextStateOrder();
  return { kind: 'skip', reason: 'budget', detail: 'tail-lane-busy', stateOrder: order, releaseOrder: order };
}

type WatchFetchReason = 'watch' | 'active' | 'push' | 'visible' | 'retry';

interface WatchKnownEntry {
  metaVersion?: string;
  contentOrder?: ContentOrder;
}

interface WatchInflight {
  token: number;
  priority: boolean;
  dirty: boolean;
  dirtyPriority: boolean;
  dirtyReason: WatchFetchReason | null;
  retries: number;
  timer: NodeJS.Timeout | null;
}

interface WatchState {
  ids: string[];
  acceptMetadataPartial: boolean;
  /** Normalised soft window for this watch; default 80 rows / 128 KiB. */
  window: TailWindowRequest;
  /** Versions the client reported with `session_watch`, for current checks. */
  known: Map<string, WatchKnownEntry>;
  generation: number;
  /** Last viewing session observed by this watch (drives active priority). */
  lastViewingId: string | null;
  /** Last version delivered per session so unchanged updates are not resent. */
  sent: Map<string, string>;
  /** Session references waiting for the connection's data byte budget. */
  pending: Map<string, PendingTailRef>;
  pendingBytes: number;
  flushTimer: NodeJS.Timeout | null;
  flushing?: boolean;
  /** Last delivered dynamic state per session, for dedupe and ordering. */
  sentStates: Map<string, SentStateRef>;
  /** Dynamic state references waiting for the connection's data byte budget. */
  pendingStates: Map<string, PendingStateRef>;
  /** Explicit dirty-gap markers for state-watch targets. */
  stateGaps?: Set<string>;
  /** Per-id single-flight watch reads; at most one active slot and two bg slots. */
  inflight: Map<string, WatchInflight>;
  nextToken: number;
  activeSlot: { id: string; token: number } | null;
  bgSlots: Set<number>;
  bgQueue: Array<{ id: string; reason: WatchFetchReason }>;
}

interface StateWatchState {
  ids: string[];
  generation: number;
  sentStates: Map<string, SentStateRef>;
  pendingStates: Map<string, PendingStateRef>;
  flushTimer: NodeJS.Timeout | null;
  flushing?: boolean;
  /** Sessions whose pending state was dropped/merged and must carry stateGap. */
  stateGaps: Set<string>;
}

/** Dynamic state delivery target shared by tail watches and state watches. */
interface StatePushTarget {
  generation: number;
  sentStates: Map<string, SentStateRef>;
  pendingStates: Map<string, PendingStateRef>;
  flushTimer: NodeJS.Timeout | null;
  flushing?: boolean;
  stateGaps?: Set<string>;
}

const TAIL_PENDING_MAX_AGE_MS = 5_000;
const STATE_PUSH_DEBOUNCE_MS = 100;
/** Busy retries: initial attempt plus at most three retries before a budget skip. */
const WATCH_BUSY_RETRY_MS = 150;
const WATCH_BUSY_MAX_RETRIES = 3;
const WATCH_ACTIVE_SLOTS = 1;
const WATCH_BG_SLOTS = 2;

function sameWatchKnown(a: WatchKnownEntry | undefined, b: WatchKnownEntry | undefined): boolean {
  if ((a?.metaVersion ?? '') !== (b?.metaVersion ?? '')) return false;
  const ao = a?.contentOrder;
  const bo = b?.contentOrder;
  if (!ao || !bo) return !ao && !bo;
  return orderEquals(ao, bo);
}

interface SentStateRef {
  fingerprint: string;
  lastStateOrder: Order;
}

interface PendingStateRef {
  sessionId: string;
  createdAt: number;
  updatedAt: number;
  fingerprint: string;
  stateOrder: StateOrder;
  metaVersion?: string;
  contentOrder?: ContentOrder;
  lastBytes: number;
}

function activityStableKey(activity: SessionActivity | null): string {
  if (!activity) return 'null';
  if (activity.kind === 'waiting') {
    return `waiting:${activity.reason}${activity.stage ? `:${activity.stage}` : ''}`;
  }
  return activity.kind;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
}

function stateFrameFingerprint(frame: BuiltStateFrame): string {
  return canonicalJson({
    metaVersion: frame.metaVersion,
    contentOrder: frame.contentOrder,
    summary: frame.summary,
    ...(frame.tasks !== undefined ? { tasks: frame.tasks } : {}),
    ...(frame.tasksStale ? { tasksStale: true } : {}),
    tasksComplete: frame.tasksComplete,
    ...(frame.turnState ? { turnState: frame.turnState } : {}),
    ...(frame.stateGap ? { stateGap: true } : {}),
    ...(frame.stateStale ? { stateStale: true } : {}),
  });
}

interface ActiveClientResync {
  resyncId: string;
  runId: string;
  sessionId: string | null;
  startedAt: number;
  /** Resync frames handed to the outbound queue for this request. */
  frames: number;
}

interface PendingBroadcast {
  message: ServerMsg;
  payload: string;
  heldBy: Set<string>;
  /** Set for a large frame already admitted to the shared fragment budget. */
  admission?: FragmentAdmission;
}

/** Session-level frames that can race a resync snapshot and must wait for it. */
const RESYNC_SESSION_FRAMES = new Set<ServerMsg['type']>([
  'goal_update',
  'context_update',
  'session_mode',
  'session_deleted',
  'run_interrupted',
]);

export class Hub {
  private wss: WebSocketServer;
  private clients = new Map<WebSocket, ClientState>();
  private heartbeat: NodeJS.Timeout;
  private revision = 0;
  private broadcastCount = 0;
  private broadcastFrameCount = 0;
  private broadcastBytes = 0;
  private tailStats_ = {
    framesSent: 0,
    frameBytes: 0,
    skipsSent: 0,
    controlFrames: 0,
    controlBytes: 0,
    controlMerged: 0,
    controlDropped: 0,
    maxControlOutstandingBytes: 0,
    maxPendingRefs: 0,
    stateFramesSent: 0,
    stateFrameBytes: 0,
    statePendingSkipped: 0,
    statePendingExpired: 0,
    statePendingDropped: 0,
    watchActivePriority: 0,
    watchBusyRetries: 0,
  };
  private activityTimers = new Map<string, NodeJS.Timeout>();
  private activityPending = new Map<string, SessionActivity | null>();
  private activitySent = new Map<string, SessionActivity>();
  private activityStateKeys = new Map<string, string>();
  private statePushPending = new Set<string>();
  private statePushAll = false;
  private statePushTimer: NodeJS.Timeout | null = null;
  private runManager: RunManager;
  private controls: RunManagerControlPort | null = null;
  private interrupted: InterruptedRun[];
  private closed = false;
  private readonly outboundLimits: WsOutboundLimits;
  private readonly log: Logger;
  private readonly connectionThrottle: ConnectionEventThrottle;
  private readonly protocolV2: boolean;
  private tailWatcherIdleListener: ((sessionId: string) => void) | null = null;

  constructor(
    runManager: RunManager,
    private transcript: TranscriptSource,
    private prompts: PromptStore,
    // Shared with `RunManager` through its `isSessionBusy` callback: the two
    // managers must agree on whether a side question owns a session.
    private sideQuestions: SideQuestionManager = new SideQuestionManager(),
    private interactivePool?: InteractivePool,
    options: {
      outbound?: Partial<WsOutboundLimits>;
      maxPayload?: number;
      controls?: RunManagerControlPort;
      log?: Logger;
      connectionThrottle?: ConnectionEventThrottle;
      /** Test switch; default reads HERMIT_PROTOCOL_V2 (off unless explicitly set). */
      protocolV2?: boolean;
    } = {},
  ) {
    this.runManager = runManager;
    this.controls = options.controls ?? null;
    this.outboundLimits = { ...DEFAULT_WS_OUTBOUND_LIMITS, ...options.outbound };
    this.log = options.log ? options.log.child({}, 'ws') : createLogger({}, 'ws');
    this.protocolV2 = options.protocolV2 ?? protocolV2Enabled(this.log);
    this.connectionThrottle = options.connectionThrottle ?? new ConnectionEventThrottle();
    this.wss = new WebSocketServer({ noServer: true, maxPayload: options.maxPayload ?? WS_MAX_PAYLOAD_BYTES });
    this.interrupted = takeInterruptedRuns().map((run) => ({
      sessionId: run.sessionId,
      reason: 'server_restart' as const,
    }));
    this.wss.on('connection', (ws, req) => this.onConnection(ws, req));
    this.heartbeat = setInterval(() => this.tick(), HEARTBEAT_MS);
    this.heartbeat.unref?.();
  }

  setControls(controls: RunManagerControlPort): void {
    this.controls = controls;
  }

  private async controlGuardForWrite(
    sessionId: string,
  ): Promise<{ ok: true } | { ok: false; code: ServerErrorCode; message: string }> {
    if (!this.controls) return { ok: true };
    const guard = await this.controls.assertWritable(sessionId);
    if (guard.status === 'held') {
      return { ok: false, code: 'session_controlled', message: '会话正在被占用，暂时不能在这里继续。' };
    }
    if (guard.status === 'unknown') {
      return { ok: false, code: 'session_state_unknown', message: '暂时无法确认会话状态，请稍后再试。' };
    }
    return { ok: true };
  }

  private budgetFor(state: ClientState): FragmentBufferBudget {
    if (!state.fragmentBudget) state.fragmentBudget = new FragmentBufferBudget();
    return state.fragmentBudget;
  }

  private outboundFor(ws: WebSocket, state: ClientState): WsOutboundQueue {
    if (!state.outbound) {
      state.outbound = new WsOutboundQueue(
        {
          isOpen: () => ws.readyState === WebSocket.OPEN,
          send: (payload, callback) => {
            if (ws.send.length < 2) {
              try {
                ws.send(payload);
                callback();
              } catch (error) {
                callback(error instanceof Error ? error : new Error(String(error)));
              }
              return;
            }
            try {
              ws.send(payload, (error?: Error) => callback(error));
            } catch (error) {
              callback(error instanceof Error ? error : new Error(String(error)));
            }
          },
          closeSlow: (reason) => this.closeSlow(ws, state, reason),
        },
        this.outboundLimits,
        {
          canFragment: () => state.capabilities?.has(FRAME_CHUNKS_CAPABILITY) === true,
          budget: this.budgetFor(state),
        },
      );
    }
    return state.outbound;
  }

  /**
   * Frame-level replay budget for `hello` / `run_snapshot`. Derived from the
   * outbound ceiling so test limits also exercise trimming; leaving three
   * quarters of the hard limit for metadata and queued frames.
   */
  private snapshotBudgetBytes(): number {
    return Math.min(WIRE_SNAPSHOT_BUDGET_BYTES, Math.floor(this.outboundLimits.hardLimitBytes / 4));
  }

  private enqueueMessage(ws: WebSocket, message: ServerMsg, onSent?: () => void): boolean {
    const state = this.clients.get(ws);
    if (!state || ws.readyState !== WebSocket.OPEN) return false;
    const outbound = this.outboundFor(ws, state);
    if (outbound.isClosed) return false;
    return outbound.enqueue(message, JSON.stringify(message), onSent);
  }

  /**
   * A slow connection crossed the outbound hard limit. Capable clients get a
   * retryable application close and rebuild with `run_resync` on reconnect;
   * older clients are simply disconnected as before.
   */
  private closeSlow(ws: WebSocket, state: ClientState, reason: 'bytes' | 'frames'): void {
    this.cancelClientResyncs(state);
    state.outbound?.close();
    const supportsResync = state.capabilities?.has('resync') === true;
    const code = supportsResync ? CLOSE_OUTBOUND_OVERFLOW : 1013;
    const text = reason === 'frames' ? 'outbound frame limit' : 'outbound byte limit';
    try {
      connectionLog(this.log, state.record).warn('ws_slow_close', { reason });
    } catch {
      /* diagnostics only */
    }
    this.dropClient(ws, reason === 'frames' ? 'slow_frames' : 'slow_bytes', { code, text });
    try {
      ws.close(code, text);
    } catch {
      /* ignore */
    }
  }

  private clearPendingBroadcast(state: ClientState): void {
    for (const entry of state.pendingBroadcast ?? []) entry.admission?.release();
    state.pendingBroadcast = [];
    state.pendingBytes = 0;
  }

  private cancelClientResyncs(state: ClientState): void {
    const resyncs = state.resyncs;
    if (resyncs && resyncs.size > 0) {
      const entries = [...resyncs.values()];
      resyncs.clear();
      this.clearPendingBroadcast(state);
      for (const entry of entries) {
        this.runManager.cancelRunResync(entry.resyncId);
        this.logResyncFinished(state, entry, 'cancelled');
      }
    }
    this.clearPendingBroadcast(state);
  }

  private resyncHoldIds(
    state: ClientState,
    message: ServerMsg,
    runId: string | undefined,
    sessionId: string | null,
  ): Set<string> {
    const held = new Set<string>();
    if (!state.resyncs || state.resyncs.size === 0) return held;
    for (const resync of state.resyncs.values()) {
      if (runId !== undefined && resync.runId === runId) {
        held.add(resync.resyncId);
      } else if (
        runId === undefined &&
        RESYNC_SESSION_FRAMES.has(message.type) &&
        sessionId !== null &&
        resync.sessionId === sessionId
      ) {
        held.add(resync.resyncId);
      }
    }
    return held;
  }

  private bufferBroadcast(
    ws: WebSocket,
    state: ClientState,
    message: ServerMsg,
    payload: string,
    heldBy: Set<string>,
  ): void {
    if (!state.pendingBroadcast) state.pendingBroadcast = [];
    const pending = state.pendingBroadcast;
    const bytes = Buffer.byteLength(payload);
    if (isFragmentableFrame(this.outboundLimits, bytes, state.capabilities?.has(FRAME_CHUNKS_CAPABILITY) === true)) {
      const admission = this.budgetFor(state).admit(bytes);
      if (!admission) {
        this.closeSlow(ws, state, 'bytes');
        return;
      }
      pending.push({ message, payload, heldBy, admission });
      this.flushBroadcast(ws, state);
      return;
    }
    const nextBytes = (state.pendingBytes ?? 0) + bytes;
    if (nextBytes > this.outboundLimits.hardLimitBytes || pending.length + 1 > this.outboundLimits.maxFrames) {
      this.closeSlow(ws, state, 'bytes');
      return;
    }
    pending.push({ message, payload, heldBy });
    state.pendingBytes = nextBytes;
    this.flushBroadcast(ws, state);
  }

  private flushBroadcast(ws: WebSocket, state: ClientState): void {
    const pending = state.pendingBroadcast;
    if (!pending || pending.length === 0) return;
    const outbound = state.outbound ?? this.outboundFor(ws, state);
    while (pending.length > 0 && pending[0].heldBy.size === 0) {
      const entry = pending.shift()!;
      if (entry.admission) {
        outbound.enqueueAdmitted(entry.message, entry.payload, entry.admission);
      } else {
        state.pendingBytes = Math.max(0, (state.pendingBytes ?? 0) - Buffer.byteLength(entry.payload));
        outbound.enqueue(entry.message, entry.payload);
      }
    }
  }

  private finishResync(ws: WebSocket, state: ClientState, resyncId: string, outcome: string): void {
    const resync = state.resyncs?.get(resyncId);
    if (!resync || !state.resyncs?.delete(resyncId)) return;
    this.releaseResyncHold(ws, state, resyncId);
    this.logResyncFinished(state, resync, outcome);
  }

  private logResyncFinished(
    state: ClientState,
    resync: Pick<ActiveClientResync, 'resyncId' | 'runId' | 'sessionId' | 'startedAt' | 'frames'>,
    outcome: string,
  ): void {
    try {
      this.stateLog(state, { runId: resync.runId, sessionId: resync.sessionId ?? undefined }).debug('ws_resync', {
        phase: 'finished',
        resyncId: resync.resyncId,
        runId: resync.runId,
        frames: resync.frames,
        durationMs: Math.max(0, Date.now() - resync.startedAt),
        outcome,
      });
    } catch {
      /* diagnostics only */
    }
  }

  private releaseResyncHold(ws: WebSocket, state: ClientState, resyncId: string): void {
    const pending = state.pendingBroadcast;
    if (!pending) return;
    for (const entry of pending) entry.heldBy.delete(resyncId);
    this.flushBroadcast(ws, state);
  }

  private sendResyncError(ws: WebSocket, resyncId: string, runId: string, code: RunResyncErrorCode): void {
    this.enqueueMessage(ws, { type: 'run_resync_error', resyncId, runId, code });
    try {
      this.stateLog(this.clients.get(ws), { runId: runId || undefined }).warn('ws_resync_error', {
        resyncId,
        runId,
        code,
      });
    } catch {
      /* diagnostics only */
    }
  }

  private handleRunResync(ws: WebSocket, message: Extract<ClientMsg, { type: 'run_resync' }>): void {
    const state = this.clients.get(ws);
    if (!state) return;
    const runId = typeof message.runId === 'string' ? message.runId : '';
    const resyncId = typeof message.resyncId === 'string' && message.resyncId ? message.resyncId : randomUUID();
    if (!runId || runId.length > 200 || resyncId.length > 200) {
      this.sendResyncError(ws, resyncId.slice(0, 200), runId.slice(0, 200), 'resync_invalid_payload');
      return;
    }
    state.resyncs ??= new Map();
    if (state.resyncs.size >= RUN_RESYNC_MAX_CONCURRENT_PER_CONNECTION) {
      this.sendResyncError(ws, resyncId, runId, 'resync_busy');
      return;
    }
    // One resync per run per connection: a new request supersedes the old one.
    for (const existing of [...state.resyncs.values()]) {
      if (existing.runId !== runId) continue;
      state.resyncs.delete(existing.resyncId);
      this.runManager.cancelRunResync(existing.resyncId);
      this.releaseResyncHold(ws, state, existing.resyncId);
      this.logResyncFinished(state, existing, 'superseded');
    }
    const resync: ActiveClientResync = {
      resyncId,
      runId,
      sessionId: this.runManager.sessionForRun(runId),
      startedAt: Date.now(),
      frames: 0,
    };
    state.resyncs.set(resyncId, resync);
    // P0: `reset: true` already runs the full snapshot path; echo the marker
    // only when protocol v2 is enabled so default production output matches 0.2.4.
    const resetRequested = this.protocolV2 && message.reset === true;
    const current = (id: string): ActiveClientResync | undefined =>
      this.clients.get(ws) === state ? state.resyncs?.get(id) : undefined;
    const sink: RunResyncSink = {
      onStart: (frame) => {
        const entry = current(frame.resyncId);
        if (!entry) return;
        entry.frames += 1;
        const outgoing = resetRequested ? { ...frame, reset: true as const } : frame;
        this.enqueueMessage(ws, outgoing, () => this.runManager.ackRunResync(frame.resyncId, -1));
      },
      onChunk: (frame) => {
        const entry = current(frame.resyncId);
        if (!entry) return;
        entry.frames += 1;
        this.enqueueMessage(ws, frame, () => this.runManager.ackRunResync(frame.resyncId, frame.index));
      },
      onCommit: (frame) => {
        const entry = current(frame.resyncId);
        if (!entry) return;
        entry.frames += 1;
        this.enqueueMessage(ws, frame);
        this.finishResync(ws, state, frame.resyncId, 'committed');
      },
      onError: (frame) => {
        const entry = current(frame.resyncId);
        if (!entry) return;
        entry.frames += 1;
        this.enqueueMessage(ws, frame);
        this.finishResync(ws, state, frame.resyncId, 'error');
      },
    };
    const error = this.runManager.startRunResync(runId, resyncId, sink, { flowControl: true });
    if (error) {
      const removed = state.resyncs.get(resyncId);
      state.resyncs.delete(resyncId);
      if (removed) this.logResyncFinished(state, removed, 'error');
      this.sendResyncError(ws, resyncId, runId, error);
      this.releaseResyncHold(ws, state, resyncId);
    } else {
      try {
        this.stateLog(state, { runId, sessionId: resync.sessionId ?? undefined }).debug('ws_resync', {
          phase: 'started',
          resyncId,
          runId,
        });
      } catch {
        /* diagnostics only */
      }
    }
  }

  broadcast(message: ServerMsg): void {
    const payload = JSON.stringify(message);
    const payloadBytes = Buffer.byteLength(payload);
    this.broadcastCount += 1;
    const scope = scopeOfFrame(message, (runId) => this.runManager.sessionForRun(runId));
    const record = message as { runId?: unknown; sessionId?: unknown };
    const messageRunId =
      typeof record.runId === 'string' && record.runId
        ? record.runId
        : scope?.runId !== undefined
          ? scope.runId
          : undefined;
    const messageSessionId =
      scope?.sessionId ?? (typeof record.sessionId === 'string' && record.sessionId ? record.sessionId : null);
    for (const [client, state] of this.clients) {
      if (message.type === 'run_removed') {
        const runId = (message as { runId?: unknown }).runId;
        if (typeof runId === 'string') state.ownedRuns?.delete(runId);
      }
      if (
        state.viewingOnly &&
        !state.record.visible &&
        state.capabilities?.has(VIEW_SUBSCRIPTION_CAPABILITY) === true &&
        isHiddenSkippableFrame(message.type)
      ) {
        continue;
      }
      if (scope && state.viewingOnly) {
        const viewing = state.record.viewingSessionId;
        const inSession = scope.sessionId !== null && viewing === scope.sessionId;
        const ownsRun = scope.runId !== undefined && state.ownedRuns?.has(scope.runId) === true;
        if (!inSession && !ownsRun) continue;
        // A client that negotiated resync recovers a background owned run from
        // run_snapshot + run_resync when it returns, so only the live stream
        // frames for the session it is actually reading are sent. Draft runs
        // (no session yet) keep streaming to their creator, and local_output is
        // not part of the resync payload so it always reaches its owner.
        if (
          ownsRun &&
          !inSession &&
          scope.sessionId !== null &&
          state.capabilities?.has('resync') === true &&
          isTrimmableRunFrame(message.type)
        ) {
          continue;
        }
      }
      if (client.readyState !== WebSocket.OPEN) continue;
      const outbound = this.outboundFor(client, state);
      if (outbound.isClosed) continue;
      const heldBy = this.resyncHoldIds(state, message, messageRunId, messageSessionId);
      if (heldBy.size > 0 || (state.pendingBroadcast && state.pendingBroadcast.length > 0)) {
        this.bufferBroadcast(client, state, message, payload, heldBy);
        this.broadcastFrameCount += 1;
        this.broadcastBytes += payloadBytes;
        continue;
      }
      outbound.enqueue(message, payload);
      this.broadcastFrameCount += 1;
      this.broadcastBytes += payloadBytes;
    }
  }

  private ownRun(ws: WebSocket, runId: string): void {
    const state = this.clients.get(ws);
    if (!state) return;
    state.ownedRuns ??= new Set();
    state.ownedRuns.add(runId);
  }

  /** Current listing revision, shared with `/api/sessions` responses. */
  currentRevision(): number {
    return this.revision;
  }

  /** Aggregate connection/queue counters for the closed W0 perf endpoint. */
  stats(): {
    clients: number;
    viewingOnlyClients: number;
    pendingActivity: number;
    broadcasts: number;
    broadcastFrames: number;
    broadcastBytes: number;
    bufferedAmountBytes: number;
    maxBufferedAmountBytes: number;
    outboundQueuedBytes: number;
    outboundQueuedFrames: number;
    outboundMaxQueuedBytes: number;
    outboundMaxQueuedFrames: number;
    outboundCoalescedFrames: number;
    resyncActive: number;
  } {
    let viewingOnlyClients = 0;
    let bufferedAmountBytes = 0;
    let maxBufferedAmountBytes = 0;
    let outboundQueuedBytes = 0;
    let outboundQueuedFrames = 0;
    let outboundMaxQueuedBytes = 0;
    let outboundMaxQueuedFrames = 0;
    let outboundCoalescedFrames = 0;
    let resyncActive = 0;
    for (const [client, state] of this.clients) {
      if (state.viewingOnly) viewingOnlyClients += 1;
      const amount = typeof client.bufferedAmount === 'number' ? client.bufferedAmount : 0;
      bufferedAmountBytes += amount;
      if (amount > maxBufferedAmountBytes) maxBufferedAmountBytes = amount;
      const outbound = state.outbound?.stats();
      if (outbound) {
        outboundQueuedBytes += outbound.queuedBytes;
        outboundQueuedFrames += outbound.queuedFrames;
        if (outbound.maxQueuedBytes > outboundMaxQueuedBytes) outboundMaxQueuedBytes = outbound.maxQueuedBytes;
        if (outbound.maxQueuedFrames > outboundMaxQueuedFrames) outboundMaxQueuedFrames = outbound.maxQueuedFrames;
        outboundCoalescedFrames += outbound.coalescedFrames;
      }
      resyncActive += state.resyncs?.size ?? 0;
    }
    return {
      clients: this.clients.size,
      viewingOnlyClients,
      pendingActivity: this.activityPending.size + this.activityTimers.size,
      broadcasts: this.broadcastCount,
      broadcastFrames: this.broadcastFrameCount,
      broadcastBytes: this.broadcastBytes,
      bufferedAmountBytes,
      maxBufferedAmountBytes,
      outboundQueuedBytes,
      outboundQueuedFrames,
      outboundMaxQueuedBytes,
      outboundMaxQueuedFrames,
      outboundCoalescedFrames,
      resyncActive,
    };
  }

  send(client: WebSocket, message: ServerMsg): void {
    this.enqueueMessage(client, message);
  }

  /** Tail delivery, control-queue and pending-reference diagnostics. */
  tailStats(): {
    framesSent: number;
    frameBytes: number;
    skipsSent: number;
    controlFrames: number;
    controlBytes: number;
    controlMerged: number;
    controlDropped: number;
    controlPendingBytes: number;
    controlOutstandingBytes: number;
    maxControlOutstandingBytes: number;
    pendingRefs: number;
    pendingBytes: number;
    maxPendingRefs: number;
    watchers: number;
    watchedSessions: number;
    stateFramesSent: number;
    stateFrameBytes: number;
    statePendingRefs: number;
    statePendingSkipped: number;
    statePendingExpired: number;
    statePendingDropped: number;
    watchActivePriority: number;
    watchBusyRetries: number;
  } {
    let controlPendingBytes = 0;
    let controlOutstandingBytes = 0;
    let pendingRefs = 0;
    let pendingBytes = 0;
    let watchers = 0;
    let watchedSessions = 0;
    let statePendingRefs = 0;
    for (const state of this.clients.values()) {
      if (state.tailControl) {
        controlPendingBytes += state.tailControl.pendingBytes;
        controlOutstandingBytes += state.tailControl.outstandingBytes;
      }
      if (state.watch) {
        if (this.activeWatch(state)) {
          watchers += 1;
          watchedSessions += state.watch.ids.length;
        }
        pendingRefs += state.watch.pending.size;
        pendingBytes += state.watch.pendingBytes;
        statePendingRefs += state.watch.pendingStates.size;
      }
    }
    return {
      framesSent: this.tailStats_.framesSent,
      frameBytes: this.tailStats_.frameBytes,
      skipsSent: this.tailStats_.skipsSent,
      controlFrames: this.tailStats_.controlFrames,
      controlBytes: this.tailStats_.controlBytes,
      controlMerged: this.tailStats_.controlMerged,
      controlDropped: this.tailStats_.controlDropped,
      controlPendingBytes,
      controlOutstandingBytes,
      maxControlOutstandingBytes: this.tailStats_.maxControlOutstandingBytes,
      pendingRefs,
      pendingBytes,
      maxPendingRefs: this.tailStats_.maxPendingRefs,
      watchers,
      watchedSessions,
      stateFramesSent: this.tailStats_.stateFramesSent,
      stateFrameBytes: this.tailStats_.stateFrameBytes,
      statePendingRefs,
      statePendingSkipped: this.tailStats_.statePendingSkipped,
      statePendingExpired: this.tailStats_.statePendingExpired,
      statePendingDropped: this.tailStats_.statePendingDropped,
      watchActivePriority: this.tailStats_.watchActivePriority,
      watchBusyRetries: this.tailStats_.watchBusyRetries,
    };
  }

  setTailWatcherIdleListener(listener: ((sessionId: string) => void) | null): void {
    this.tailWatcherIdleListener = listener;
  }

  /** Capability check shared by delivery, counting and exposure decisions. */
  private negotiatesTail(state: ClientState): boolean {
    return state.capabilities?.has(SESSION_TAIL_CAPABILITY) === true;
  }

  /** A connection counts as a live tail watcher only while visible and subscribed. */
  private activeWatch(state: ClientState): WatchState | null {
    if (!state.record.visible || !this.negotiatesTail(state)) return null;
    return state.watch ?? null;
  }

  private activeWatchFor(state: ClientState, sessionId: string): WatchState | null {
    const watch = this.activeWatch(state);
    return watch?.ids.includes(sessionId) ? watch : null;
  }

  /** Number of active connections watching this session's tail. */
  tailWatcherCount(sessionId: string): number {
    let count = 0;
    for (const state of this.clients.values()) {
      if (this.activeWatchFor(state, sessionId)) count += 1;
    }
    return count;
  }

  /**
   * Whether a visible connection viewing this session already received a
   * tail frame, current ack or skip covering the target content order.
   */
  hasCoveredViewer(sessionId: string, targetOrder: ContentOrder): boolean {
    const now = Date.now();
    for (const state of this.clients.values()) {
      const record = state.record;
      if (!record.visible || !record.focused || record.viewingSessionId !== sessionId) continue;
      if (now - record.lastSeen > CONNECTION_TIMEOUT_MS) continue;
      const coverage = state.viewedCoverage;
      if (!coverage || coverage.sessionId !== sessionId) continue;
      const cmp = compareOrder(coverage.order, targetOrder);
      if (cmp !== null && cmp >= 0) return true;
    }
    return false;
  }

  /**
   * Record that a session frame/ack/skip actually entered this connection's
   * outbound path while it is visibly viewing the session, then let the
   * unread gate cancel a covered pending mark.
   */
  private recordTailCoverage(ws: WebSocket, state: ClientState, sessionId: string, order: Order): void {
    if (this.clients.get(ws) !== state) return;
    if (!state.record.visible || !state.record.focused || state.record.viewingSessionId !== sessionId) return;
    const epoch = currentDetailEpoch();
    if (epoch && order.epoch !== epoch) return;
    const previous = state.viewedCoverage;
    if (previous && previous.sessionId === sessionId) {
      const cmp = compareOrder(previous.order, order);
      if (cmp === null || cmp < 0) state.viewedCoverage = { sessionId, order };
    } else {
      state.viewedCoverage = { sessionId, order };
    }
    void noteSessionTailDelivered(sessionId).catch((error: unknown) => {
      console.warn('[unread] 取消已覆盖待暴露未读失败', error);
    });
  }

  /**
   * Deliver the current tail (or a skip with the given release order) to every
   * watcher before an unread exposure writes the list mark. Callers use this
   * to preserve tail-before-list ordering on each connection.
   */
  async deliverExposure(
    sessionId: string,
    options: { releaseOrder: Order; forceSkip?: boolean; reason?: string },
  ): Promise<void> {
    const targets: Array<{ ws: WebSocket; state: ClientState; watch: WatchState }> = [];
    for (const [ws, state] of [...this.clients]) {
      const watch = this.activeWatchFor(state, sessionId);
      if (watch && ws.readyState === WebSocket.OPEN) {
        targets.push({ ws, state, watch });
      }
    }
    if (targets.length === 0) return;
    for (const { ws, state, watch } of targets) {
      const result = await this.fetchExposureTail(ws, state, watch, sessionId);
      if (!result) {
        if (this.clients.get(ws) !== state || ws.readyState !== WebSocket.OPEN) continue;
        if (!state.record.visible) continue;
        continue;
      }
      if (!options.forceSkip && result.kind === 'tail') {
        const message = tailFrameMessage(sessionId, result.frame);
        const bytes = Buffer.byteLength(JSON.stringify(message));
        if (this.tailDataUsed(ws, state.outbound) + bytes <= TAIL_CONN_DATA_LIMIT_BYTES) {
          if (!this.enqueueMessage(ws, message)) continue;
          this.removePendingTail(watch, sessionId);
          watch.sent.set(sessionId, this.tailKey(message));
          this.tailStats_.framesSent += 1;
          this.tailStats_.frameBytes += bytes;
          this.recordTailCoverage(ws, state, sessionId, result.frame.contentOrder);
          continue;
        }
        // Exposure requires tail-before-list on this connection. When data
        // budget is exhausted, release with a control skip instead of holding
        // the frame behind a list update that is about to be queued.
      }
      const reason = result.kind === 'skip' ? result.reason : options.forceSkip ? 'budget' : 'incomplete';
      const skipResult: Extract<TailFetchResult, { kind: 'skip' }> = {
        kind: 'skip',
        reason: options.forceSkip ? (result.kind === 'skip' ? result.reason : 'budget') : reason,
        ...(result.kind === 'skip' && result.detail ? { detail: result.detail } : {}),
        ...(result.kind === 'tail' && !options.forceSkip
          ? {
              detail: 'exposure-budget',
              metaVersion: result.frame.metaVersion,
              contentOrder: result.frame.contentOrder,
            }
          : result.kind === 'tail'
            ? { metaVersion: result.frame.metaVersion, contentOrder: result.frame.contentOrder }
            : result.kind === 'skip' && result.metaVersion
              ? { metaVersion: result.metaVersion }
              : {}),
        stateOrder: options.releaseOrder,
        releaseOrder: options.releaseOrder,
      };
      const message = tailSkipMessage(sessionId, skipResult);
      this.removePendingTail(watch, sessionId);
      watch.sent.set(
        sessionId,
        `skip:${skipResult.reason}:${options.releaseOrder.epoch}:${options.releaseOrder.ms}:${options.releaseOrder.seq}`,
      );
      // Control skip frames are tiny; enqueue directly so list updates queued
      // after this call cannot overtake them on the same connection.
      this.enqueueTailControl(state, ws, message);
    }
  }

  /** Exposure fetch with bounded 150ms busy retries; null if the target went away. */
  private async fetchExposureTail(
    ws: WebSocket,
    state: ClientState,
    watch: WatchState,
    sessionId: string,
  ): Promise<TailFetchResult | null> {
    const generation = watch.generation;
    const valid = (): boolean =>
      this.clients.get(ws) === state &&
      state.watch === watch &&
      watch.generation === generation &&
      ws.readyState === WebSocket.OPEN &&
      state.record.visible;
    let retries = 0;
    for (;;) {
      if (!valid()) return null;
      const result = await fetchSessionTail(sessionId, {
        ...this.tailOptionsFor(sessionId, watch),
        priority: true,
      });
      if (!valid()) return null;
      if (result.kind !== 'busy') return result;
      if (retries >= WATCH_BUSY_MAX_RETRIES) return busyTailSkip();
      retries += 1;
      this.tailStats_.watchBusyRetries += 1;
      await new Promise((resolve) => setTimeout(resolve, WATCH_BUSY_RETRY_MS));
    }
  }

  private reportIdleWatchers(ids: Iterable<string>): void {
    if (!this.tailWatcherIdleListener) return;
    for (const id of new Set(ids)) {
      if (this.tailWatcherCount(id) === 0) this.tailWatcherIdleListener(id);
    }
  }

  notifySessionsChanged(ids: string[]): void {
    this.revision += 1;
    const unique = [...new Set(ids)];
    this.broadcast({
      type: 'sessions_changed',
      revision: this.revision,
      ids: unique,
    });
    // Named ids mean confirmed transcript content changed. Empty ids are a
    // list/runtime-state signal only: never wake tail watches or re-push tail
    // frames for them.
    if (unique.length > 0) void this.pushWatchedTails(unique);
    this.notifySessionStateChanged(unique);
  }

  /**
   * Mark dynamic session state dirty for active tail watchers. Notifications
   * coalesce into one debounced pass; an empty id list means every watched
   * session. Each session's candidate is built and ordered independently.
   */
  notifySessionStateChanged(ids: string[]): void {
    if (this.closed) return;
    if (ids.length === 0) this.statePushAll = true;
    else for (const id of ids) if (typeof id === 'string' && id) this.statePushPending.add(id);
    if (this.statePushTimer) return;
    const timer = setTimeout(() => {
      this.statePushTimer = null;
      this.flushSessionStatePush();
    }, STATE_PUSH_DEBOUNCE_MS);
    timer.unref?.();
    this.statePushTimer = timer;
  }

  private flushSessionStatePush(): void {
    if (this.closed) return;
    const all = this.statePushAll;
    const pending = new Set(this.statePushPending);
    this.statePushAll = false;
    this.statePushPending.clear();
    if (!all && pending.size === 0) return;
    for (const [ws, state] of [...this.clients]) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      for (const { target, ids, scope } of this.statePushTargets(state)) {
        const targets = all ? ids : ids.filter((id) => pending.has(id));
        if (targets.length === 0) continue;
        const generation = target.generation;
        void Promise.all(targets.map((id) => this.pushSessionState(ws, state, target, id, generation, scope)));
      }
    }
  }

  /** A subagent transcript appeared or grew; only its session's list changes. */
  notifySubagentsChanged(sessionId: string): void {
    this.broadcast({ type: 'subagents_changed', sessionId });
  }

  /**
   * Publish a live run's lightweight activity. Token-by-token text streams
   * collapse to at most one frame per throttle window per session; terminal
   * states (user input, background pause, run end) go out immediately so a
   * card or cleared spinner never waits behind the timer.
   */
  notifySessionActivity(sessionId: string, activity: SessionActivity | null): void {
    if (this.closed) return;
    this.activityPending.set(sessionId, activity);
    const immediate = activity === null || activity.kind === 'waiting' || !this.activitySent.has(sessionId);
    if (immediate) {
      this.flushSessionActivity(sessionId);
      return;
    }
    if (this.activityTimers.has(sessionId)) return;
    const timer = setTimeout(() => {
      this.activityTimers.delete(sessionId);
      this.flushSessionActivity(sessionId);
    }, ACTIVITY_THROTTLE_MS);
    timer.unref?.();
    this.activityTimers.set(sessionId, timer);
  }

  private flushSessionActivity(sessionId: string): void {
    const timer = this.activityTimers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      this.activityTimers.delete(sessionId);
    }
    if (!this.activityPending.has(sessionId)) return;
    const activity = this.activityPending.get(sessionId) ?? null;
    this.activityPending.delete(sessionId);
    const nextKey = activityStableKey(activity);
    const previousKey = this.activityStateKeys.get(sessionId) ?? 'null';
    const keyChanged = nextKey !== previousKey;
    if (keyChanged) this.activityStateKeys.set(sessionId, nextKey);
    const sent = this.activitySent.get(sessionId);
    if (activity === null) {
      if (sent !== undefined) {
        this.activitySent.delete(sessionId);
        this.broadcast({ type: 'session_activity', sessionId, activity: null });
      }
      if (keyChanged) this.notifySessionStateChanged([sessionId]);
      return;
    }
    if (sent && sameSessionActivity(sent, activity)) {
      if (keyChanged) this.notifySessionStateChanged([sessionId]);
      return;
    }
    this.activitySent.set(sessionId, activity);
    this.broadcast({ type: 'session_activity', sessionId, activity });
    if (keyChanged) this.notifySessionStateChanged([sessionId]);
  }

  /**
   * The directory a session belongs to: the transcript when it exists, then
   * the live run, then Hermit's own origin record. A run-created session can
   * be addressed before the runtime writes anything the transcript read model
   * lists.
   */
  private sessionDirectory(sessionId: string): string | null {
    // Memory projection only: never parse a transcript to resolve a directory.
    return (
      this.transcript.listedSummary?.(sessionId)?.projectPath ??
      this.transcript.listSessions?.().find((session) => session.id === sessionId)?.projectPath ??
      this.runManager.sessionCwd(sessionId) ??
      getSessionState(sessionId).projectPath ??
      null
    );
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.wss.emit('connection', ws, req);
    });
  }

  close(): void {
    this.closed = true;
    clearInterval(this.heartbeat);
    for (const timer of this.activityTimers.values()) clearTimeout(timer);
    this.activityTimers.clear();
    this.activityPending.clear();
    this.activitySent.clear();
    this.activityStateKeys.clear();
    if (this.statePushTimer) {
      clearTimeout(this.statePushTimer);
      this.statePushTimer = null;
    }
    this.statePushPending.clear();
    this.statePushAll = false;
    this.sideQuestions.close();
    for (const client of [...this.clients.keys()]) {
      this.dropClient(client, 'shutdown', { code: 1001, text: 'server shutdown' });
      try {
        client.close(1001, 'server shutdown');
      } catch {
        /* ignore */
      }
    }
    this.wss.close();
  }

  private onConnection(ws: WebSocket, req: IncomingMessage): void {
    const identity = identityOf(req);
    const record = openConnection({
      kind: 'chat',
      deviceId: identity?.deviceId ?? null,
      client: identity?.client ?? null,
      address: clientAddress(req) ?? null,
      local: isLocalRequest(req),
      userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
      close: () => {
        const state = this.clients.get(ws);
        if (state) state.pendingClose = { reason: 'evicted', code: 1013, text: 'too many connections' };
        try {
          ws.close(1013, 'too many connections');
        } catch {
          /* ignore */
        }
      },
    });
    const capabilities = queryCapabilities(req);
    this.clients.set(ws, {
      lastSeen: Date.now(),
      record,
      viewingOnly: false,
      ownedRuns: new Set(),
      ...(capabilities.length > 0 ? { capabilities: new Set(capabilities) } : {}),
      fragmentBudget: new FragmentBufferBudget(),
    });
    recordConnectionEvent(this.log, this.connectionThrottle, record, 'connected');

    const pendingGoals = this.runManager.pendingGoalSessionIds();
    const orderEpoch = hasDetailClock() ? getDetailClock().epoch : undefined;
    const hello: ServerMsg = {
      type: 'hello',
      tokenRequired: true,
      revision: this.revision,
      runs: this.runManager.snapshots({ replayBudgetBytes: this.snapshotBudgetBytes() }),
      approvals: this.runManager.pendingApprovals(),
      questions: this.runManager.pendingQuestions(),
      telemetry: getTelemetry(),
      models: allModelCaches(),
      preferences: getPreferences(),
      queues: this.runManager.allQueues(),
      ...(pendingGoals.length > 0 ? { goalPending: pendingGoals } : {}),
      interrupted: this.interrupted,
      serverTime: serverNow(),
      timeZone: SERVER_TIME_ZONE,
      capabilities: [...serverAdvertisedCapabilities(this.protocolV2 ? PROTOCOL_EPOCH : BASELINE_PROTOCOL_EPOCH)],
      ...(this.protocolV2 ? { protocolEpoch: PROTOCOL_EPOCH } : {}),
      connectionId: record.id,
      ...(orderEpoch ? { orderEpoch } : {}),
    };
    this.send(ws, hello);

    ws.on('message', (raw) => {
      this.touch(ws);
      // The socket is a wire boundary: TypeScript types do not validate JSON.
      const message = parseClientMessage(raw.toString(), {
        protocolV2: this.protocolV2,
        onCapabilityIssue: (issue) => this.logCapabilityIssue(ws, issue),
      });
      if (!message) return;
      void this.onMessage(ws, message);
    });

    ws.on('pong', () => this.touch(ws));

    ws.on('close', (code, reason) => {
      const state = this.clients.get(ws);
      const pending = state?.pendingClose;
      this.dropClient(
        ws,
        pending?.reason ?? 'client',
        pending ?? { code: code === 1005 ? undefined : code, text: reason.toString() || undefined },
      );
    });
    ws.on('error', () => {
      const state = this.clients.get(ws);
      const pending = state?.pendingClose;
      this.dropClient(ws, pending?.reason ?? 'error', pending);
    });
  }

  /**
   * Revoke one key: stop the runs it started, then close its sockets. Order
   * matters for the same reason as token rotation — the key is already gone
   * when the sockets close, so a reconnect cannot come back.
   */
  disconnectDevice(deviceId: string, code = 4002, reason = 'device revoked'): { closed: number; runs: number } {
    // The run manager owns attribution: a run can outlive the socket that
    // started it (queued messages are released later), so "which key started
    // this" has to live on the run, not on the connection. Teardown is
    // exception-safe: a run that fails to abort must not keep the key's
    // sockets open (the key is already gone from disk by now).
    let runs = 0;
    try {
      runs = this.runManager.abortDevice(deviceId);
      this.runManager.dropQueuedByDevice(deviceId);
    } catch (error) {
      console.error('[ws] 撤销设备时中止运行失败', error);
    }

    let closed = 0;
    for (const [ws, state] of [...this.clients]) {
      if (state.record.deviceId !== deviceId) continue;
      this.dropClient(ws, 'revoked', { code, text: reason });
      closed += 1;
      try {
        ws.close(code, reason);
      } catch {
        /* ignore */
      }
    }
    return { closed, runs };
  }

  private touch(ws: WebSocket): void {
    const state = this.clients.get(ws);
    if (!state) return;
    state.lastSeen = Date.now();
    touchConnection(state.record);
  }

  private hasOtherViewer(sessionId: string): boolean {
    for (const state of this.clients.values()) {
      if (state.record.viewingSessionId === sessionId) return true;
    }
    return false;
  }

  private cancelViewingIfAlone(sessionId: string | null): void {
    if (!sessionId) return;
    if (this.hasOtherViewer(sessionId)) return;
    this.interactivePool?.cancelSession(sessionId);
  }

  private dropClient(
    ws: WebSocket,
    reason: ConnectionCloseReason = 'client',
    close: { code?: number; text?: string } = {},
    extra: { idleMs?: number; limitMs?: number } = {},
  ): void {
    const state = this.clients.get(ws);
    if (!state) return;
    const viewingSessionId = state.record.viewingSessionId;
    state.viewedCoverage = undefined;
    if (state.watch) {
      this.ensureWatchState(state.watch);
      if (state.watch.flushTimer) clearTimeout(state.watch.flushTimer);
      state.watch.flushTimer = null;
      state.watch.generation += 1;
      this.invalidateAllWatchInflight(state.watch);
    }
    const watchedIds = state.watch?.ids ?? [];
    if (state.watch) {
      state.watch.pending.clear();
      state.watch.pendingBytes = 0;
      state.watch.pendingStates.clear();
      state.watch.sentStates.clear();
    }
    if (state.stateWatch) {
      if (state.stateWatch.flushTimer) clearTimeout(state.stateWatch.flushTimer);
      state.stateWatch.flushTimer = null;
      state.stateWatch.generation += 1;
      state.stateWatch.pendingStates.clear();
      state.stateWatch.sentStates.clear();
      state.stateWatch.stateGaps.clear();
    }
    this.cancelClientResyncs(state);
    state.outbound?.close();
    this.clients.delete(ws);
    this.reportIdleWatchers(watchedIds);
    recordConnectionEvent(this.log, this.connectionThrottle, state.record, 'closed', {
      reason,
      durationMs: Math.max(0, Date.now() - state.record.connectedAt),
      ...(close.code !== undefined ? { closeCode: close.code } : {}),
      ...(close.text ? { closeReason: close.text } : {}),
      ...(viewingSessionId ? { viewingSessionId } : {}),
      ...(extra.idleMs !== undefined ? { idleMs: extra.idleMs } : {}),
      ...(extra.limitMs !== undefined ? { limitMs: extra.limitMs } : {}),
    });
    closeConnection(state.record);
    this.cancelViewingIfAlone(viewingSessionId);
  }

  private handleSessionWatch(ws: WebSocket, message: Extract<ClientMsg, { type: 'session_watch' }>): void {
    const state = this.clients.get(ws);
    if (!state) return;
    if (!this.negotiatesTail(state)) return;
    if (!currentDetailEpoch()) return;
    const previous = state.watch;
    // Only listable projection ids enter the watch set; invalid/hidden ids are
    // ignored without revealing whether a file exists.
    const ids = [...new Set(message.ids)].filter((id) => isTailListable(id)).slice(0, 60);
    const idSet = new Set(ids);
    const known = new Map<string, WatchKnownEntry>();
    for (const entry of message.known ?? []) {
      if (typeof entry.id !== 'string' || !idSet.has(entry.id)) continue;
      known.set(entry.id, {
        ...(entry.metaVersion ? { metaVersion: entry.metaVersion } : {}),
        ...(entry.contentOrder ? { contentOrder: entry.contentOrder } : {}),
      });
    }
    const window = normalizeTailWindowRequest({ limit: message.limit, maxBytes: message.maxBytes });
    const previousIds = previous?.ids ?? [];
    const previousIdSet = new Set(previousIds);
    let watch: WatchState;
    if (previous) {
      watch = previous;
      this.ensureWatchState(watch);
    } else {
      watch = {
        ids,
        acceptMetadataPartial: false,
        window,
        known: new Map(),
        generation: 0,
        lastViewingId: state.record.viewingSessionId,
        sent: new Map(),
        pending: new Map(),
        pendingBytes: 0,
        flushTimer: null,
        sentStates: new Map(),
        pendingStates: new Map(),
        inflight: new Map(),
        nextToken: 1,
        activeSlot: null,
        bgSlots: new Set(),
        bgQueue: [],
      };
      state.watch = watch;
    }
    const previousKnown = new Map(watch.known);
    const windowChanged = watch.window.limit !== window.limit || watch.window.maxBytes !== window.maxBytes;
    for (const id of previousIds) {
      if (idSet.has(id)) continue;
      this.invalidateWatchInflight(watch, id);
      this.removeQueuedWatch(watch, id);
      this.removePendingTail(watch, id);
      watch.pendingStates.delete(id);
      watch.sentStates.delete(id);
      watch.sent.delete(id);
    }
    watch.ids = ids;
    watch.acceptMetadataPartial = message.acceptMetadataPartial === true;
    watch.window = window;
    watch.known = known;
    watch.lastViewingId = state.record.viewingSessionId;
    watch.pendingStates.clear();
    watch.sentStates.clear();
    const changed: string[] = [];
    if (windowChanged) {
      for (const id of ids) {
        watch.sent.delete(id);
        changed.push(id);
      }
    } else {
      for (const id of ids) {
        if (!previousIdSet.has(id) || !sameWatchKnown(previousKnown.get(id), known.get(id))) {
          watch.sent.delete(id);
          changed.push(id);
        }
      }
    }
    this.reportIdleWatchers(previousIds.filter((id) => !idSet.has(id)));
    const viewing = state.record.viewingSessionId;
    const ordered =
      viewing && changed.includes(viewing) ? [viewing, ...changed.filter((id) => id !== viewing)] : changed;
    for (const id of ordered) {
      this.scheduleWatchFetch(ws, state, watch, id, 'watch', id === viewing);
    }
    this.drainWatchQueue(ws, state, watch);
    if (ids.length > 0) this.notifySessionStateChanged(ids);
  }

  private negotiatesStateWatch(state: ClientState): boolean {
    return state.capabilities?.has(SESSION_STATE_WATCH_CAPABILITY) === true;
  }

  /**
   * Independent state-plane subscription. Capped at SESSION_STATE_WATCH_MAX
   * ids in request order; overflow ids are reported back in `truncated` so
   * the client can fall back to list summaries instead of dropping them.
   */
  private handleSessionStateWatch(ws: WebSocket, message: Extract<ClientMsg, { type: 'session_state_watch' }>): void {
    const state = this.clients.get(ws);
    if (!state) return;
    if (!this.negotiatesStateWatch(state)) return;
    if (!currentDetailEpoch()) return;
    const requested = [
      ...new Set(message.ids.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 200)),
    ];
    const requestedMax =
      typeof message.max === 'number' && Number.isFinite(message.max)
        ? Math.min(SESSION_STATE_WATCH_MAX, Math.max(1, Math.floor(message.max)))
        : SESSION_STATE_WATCH_MAX;
    const subscribed = requested.slice(0, requestedMax);
    const truncated = requested.slice(requestedMax);
    const previous = state.stateWatch;
    if (previous) {
      if (previous.flushTimer) {
        clearTimeout(previous.flushTimer);
        previous.flushTimer = null;
      }
      previous.generation += 1;
    }
    state.stateWatch = {
      ids: subscribed,
      generation: (previous?.generation ?? 0) + 1,
      sentStates: new Map(),
      pendingStates: new Map(),
      flushTimer: null,
      stateGaps: new Set(),
    };
    this.send(ws, { type: 'session_state_watch_ack', subscribed, truncated });
    if (truncated.length > 0) {
      this.wsLog(ws).info('session_state_watch_truncated', {
        connectionId: state.record.id,
        requested: requested.length,
        subscribed: subscribed.length,
        truncated: truncated.length,
      });
    }
    if (subscribed.length > 0) this.notifySessionStateChanged(subscribed);
  }

  private statePushTargets(
    state: ClientState,
  ): Array<{ target: StatePushTarget; ids: string[]; scope: 'state_watch' | 'tail' }> {
    if (!state.record.visible) return [];
    if (this.negotiatesStateWatch(state) && state.stateWatch) {
      return [{ target: state.stateWatch, ids: state.stateWatch.ids, scope: 'state_watch' }];
    }
    if (this.negotiatesTail(state) && state.watch) {
      this.ensureWatchState(state.watch);
      return [{ target: state.watch, ids: state.watch.ids, scope: 'tail' }];
    }
    return [];
  }

  private ensureWatchState(watch: WatchState): void {
    const raw = watch as Partial<WatchState>;
    if (!raw.window) watch.window = normalizeTailWindowRequest();
    if (!raw.known) watch.known = new Map();
    if (!raw.inflight) watch.inflight = new Map();
    if (raw.nextToken === undefined) watch.nextToken = 1;
    if (raw.activeSlot === undefined) watch.activeSlot = null;
    if (!raw.bgSlots) watch.bgSlots = new Set();
    if (!raw.bgQueue) watch.bgQueue = [];
    if (raw.lastViewingId === undefined) watch.lastViewingId = null;
  }

  private clearInflightTimer(entry: WatchInflight): void {
    if (!entry.timer) return;
    clearTimeout(entry.timer);
    entry.timer = null;
  }

  private invalidateWatchInflight(watch: WatchState, id: string): WatchInflight | null {
    const entry = watch.inflight.get(id);
    if (!entry) return null;
    watch.inflight.delete(id);
    this.clearInflightTimer(entry);
    if (watch.activeSlot?.id === id && watch.activeSlot.token === entry.token) watch.activeSlot = null;
    watch.bgSlots.delete(entry.token);
    return entry;
  }

  private invalidateAllWatchInflight(watch: WatchState): void {
    for (const id of [...watch.inflight.keys()]) this.invalidateWatchInflight(watch, id);
    watch.bgQueue.length = 0;
  }

  private removeQueuedWatch(watch: WatchState, id: string): void {
    if (watch.bgQueue.length === 0) return;
    watch.bgQueue = watch.bgQueue.filter((entry) => entry.id !== id);
  }

  private hasOtherTailSubscriber(ws: WebSocket, sessionId: string): boolean {
    for (const [otherWs, other] of this.clients) {
      if (otherWs === ws) continue;
      if (!other.record.visible || !this.negotiatesTail(other)) continue;
      if (other.watch?.ids.includes(sessionId)) return true;
    }
    return false;
  }

  /**
   * Schedule one watched session's bounded fetch. Same-id requests coalesce
   * into one dirty rerun; a priority request replaces a background run and
   * promotes the read model synchronously onto the active slot.
   */
  private scheduleWatchFetch(
    ws: WebSocket,
    state: ClientState,
    watch: WatchState,
    id: string,
    reason: WatchFetchReason,
    priority: boolean,
  ): void {
    if (this.clients.get(ws) !== state || state.watch !== watch) return;
    if (ws.readyState !== WebSocket.OPEN || !state.record.visible || !this.negotiatesTail(state)) return;
    if (!watch.ids.includes(id) || !isTailListable(id)) return;
    this.ensureWatchState(watch);
    const existing = watch.inflight.get(id);
    if (existing) {
      if (priority && !existing.priority) {
        this.invalidateWatchInflight(watch, id);
        promoteModelTail(id);
        this.removeQueuedWatch(watch, id);
        this.startWatchAttempt(ws, state, watch, id, reason, true);
        this.drainWatchQueue(ws, state, watch);
        return;
      }
      if (!existing.dirty) {
        existing.dirty = true;
        existing.dirtyPriority = existing.priority || priority;
        existing.dirtyReason = priority ? reason : (existing.dirtyReason ?? reason);
      } else if (priority) {
        existing.dirtyPriority = true;
        existing.dirtyReason = reason;
      }
      return;
    }
    const queuedIndex = watch.bgQueue.findIndex((entry) => entry.id === id);
    if (priority) {
      if (queuedIndex >= 0) watch.bgQueue.splice(queuedIndex, 1);
      this.startWatchAttempt(ws, state, watch, id, reason, true);
      return;
    }
    if (queuedIndex >= 0) return;
    if (watch.bgSlots.size < WATCH_BG_SLOTS) {
      this.startWatchAttempt(ws, state, watch, id, reason, false);
    } else {
      watch.bgQueue.push({ id, reason });
    }
  }

  private startWatchAttempt(
    ws: WebSocket,
    state: ClientState,
    watch: WatchState,
    id: string,
    reason: WatchFetchReason,
    priority: boolean,
  ): void {
    const existing = watch.inflight.get(id);
    if (existing) this.invalidateWatchInflight(watch, id);
    if (priority && WATCH_ACTIVE_SLOTS > 0) {
      const active = watch.activeSlot;
      if (active) {
        const activeEntry = watch.inflight.get(active.id);
        if (activeEntry && activeEntry.token === active.token) {
          this.invalidateWatchInflight(watch, active.id);
          this.removeQueuedWatch(watch, active.id);
          if (active.id !== id && !this.hasOtherTailSubscriber(ws, active.id)) cancelTailSession(active.id);
        } else {
          watch.activeSlot = null;
        }
      }
    }
    const token = watch.nextToken;
    watch.nextToken += 1;
    const entry: WatchInflight = {
      token,
      priority,
      dirty: false,
      dirtyPriority: priority,
      dirtyReason: null,
      retries: 0,
      timer: null,
    };
    if (priority) {
      watch.activeSlot = { id, token };
      this.tailStats_.watchActivePriority += 1;
    } else {
      watch.bgSlots.add(token);
    }
    watch.inflight.set(id, entry);
    void this.runWatchFetch(ws, state, watch, id, entry, reason);
  }

  private drainWatchQueue(ws: WebSocket, state: ClientState, watch: WatchState): void {
    while (watch.bgSlots.size < WATCH_BG_SLOTS && watch.bgQueue.length > 0) {
      if (this.clients.get(ws) !== state || state.watch !== watch) return;
      if (ws.readyState !== WebSocket.OPEN || !state.record.visible || !this.negotiatesTail(state)) return;
      const next = watch.bgQueue.shift()!;
      if (!watch.ids.includes(next.id) || watch.inflight.has(next.id)) continue;
      this.startWatchAttempt(ws, state, watch, next.id, next.reason, false);
    }
  }

  private async runWatchFetch(
    ws: WebSocket,
    state: ClientState,
    watch: WatchState,
    id: string,
    entry: WatchInflight,
    reason: WatchFetchReason,
  ): Promise<void> {
    const generation = watch.generation;
    const knownEntry = reason === 'visible' ? undefined : watch.known.get(id);
    const known =
      knownEntry && (knownEntry.metaVersion || knownEntry.contentOrder)
        ? {
            known: {
              ...(knownEntry.metaVersion ? { metaVersion: knownEntry.metaVersion } : {}),
              ...(knownEntry.contentOrder ? { contentOrder: knownEntry.contentOrder } : {}),
            },
          }
        : {};
    let result: TailFetchResult;
    try {
      result = await fetchSessionTail(id, {
        ...this.tailOptionsFor(id, watch),
        priority: entry.priority,
        stale: () => watch.inflight.get(id) !== entry || watch.generation !== generation,
        ...known,
      });
    } catch {
      const order = getDetailVersions().nextStateOrder();
      result = {
        kind: 'skip',
        reason: 'parse-failed',
        detail: 'watch-fetch-failed',
        stateOrder: order,
        releaseOrder: order,
      };
    }
    this.handleWatchFetchResult(ws, state, watch, id, entry, reason, generation, result);
  }

  private handleWatchFetchResult(
    ws: WebSocket,
    state: ClientState,
    watch: WatchState,
    id: string,
    entry: WatchInflight,
    reason: WatchFetchReason,
    generation: number,
    result: TailFetchResult,
  ): void {
    if (watch.inflight.get(id) !== entry || watch.generation !== generation) return;
    const deliverable =
      this.clients.get(ws) === state &&
      state.watch === watch &&
      ws.readyState === WebSocket.OPEN &&
      state.record.visible &&
      this.negotiatesTail(state);
    if (!deliverable) {
      this.finishWatchInflight(ws, state, watch, id, entry, false);
      return;
    }
    if (result.kind === 'busy') {
      this.logWatchFetch(ws, id, reason, 'busy', entry, { retries: entry.retries });
      if (entry.retries < WATCH_BUSY_MAX_RETRIES) {
        entry.retries += 1;
        this.tailStats_.watchBusyRetries += 1;
        entry.timer = setTimeout(() => {
          entry.timer = null;
          if (watch.inflight.get(id) !== entry || watch.generation !== generation) return;
          if (
            this.clients.get(ws) !== state ||
            state.watch !== watch ||
            ws.readyState !== WebSocket.OPEN ||
            !state.record.visible
          ) {
            this.finishWatchInflight(ws, state, watch, id, entry, false);
            return;
          }
          void this.runWatchFetch(ws, state, watch, id, entry, 'retry');
        }, WATCH_BUSY_RETRY_MS);
        entry.timer.unref?.();
        return;
      }
      const order = getDetailVersions().nextStateOrder();
      const finalSkip: Extract<TailFetchResult, { kind: 'skip' }> = {
        kind: 'skip',
        reason: 'budget',
        detail: 'tail-lane-busy',
        stateOrder: order,
        releaseOrder: order,
      };
      this.deliverWatchFetchResult(ws, state, watch, id, entry, reason, finalSkip);
      this.finishWatchInflight(ws, state, watch, id, entry, true);
      return;
    }
    this.deliverWatchFetchResult(ws, state, watch, id, entry, reason, result);
    this.finishWatchInflight(ws, state, watch, id, entry, true);
  }

  private deliverWatchFetchResult(
    ws: WebSocket,
    state: ClientState,
    watch: WatchState,
    id: string,
    entry: WatchInflight,
    reason: WatchFetchReason,
    result: TailFetchResult,
  ): void {
    const epoch = currentDetailEpoch();
    if (epoch) this.enqueueTailAck(ws, state, epoch, [this.ackEntryFor(id, result)]);
    if (result.kind === 'tail') {
      const message = tailFrameMessage(id, result.frame);
      const key = this.tailKey(message);
      if (this.deliverTailFrame(ws, state, message) && key) watch.sent.set(id, key);
      this.logWatchFetch(ws, id, reason, 'frame', entry, {
        ...(entry.retries > 0 ? { retries: entry.retries } : {}),
      });
      return;
    }
    if (result.kind === 'skip') {
      const message = tailSkipMessage(id, result);
      const key = this.tailKey(message);
      if (this.deliverTailFrame(ws, state, message) && key) watch.sent.set(id, key);
      this.logWatchFetch(ws, id, reason, 'skip', entry, {
        skipReason: result.reason,
        ...(entry.retries > 0 ? { retries: entry.retries } : {}),
      });
      return;
    }
    if (result.kind === 'current') {
      watch.sent.set(
        id,
        `${result.metaVersion}:${result.contentOrder.epoch}:${result.contentOrder.ms}:${result.contentOrder.seq}`,
      );
      this.logWatchFetch(ws, id, reason, 'ack', entry, {
        ...(entry.retries > 0 ? { retries: entry.retries } : {}),
      });
    }
  }

  private logWatchFetch(
    ws: WebSocket,
    sessionId: string,
    reason: WatchFetchReason,
    result: 'ack' | 'frame' | 'skip' | 'busy',
    entry: WatchInflight,
    extra: { skipReason?: string; retries?: number } = {},
  ): void {
    try {
      this.wsLog(ws, { sessionId }).debug('watch_fetch', {
        reason,
        result,
        ...(extra.skipReason ? { skipReason: extra.skipReason } : {}),
        priority: entry.priority,
        ...(extra.retries !== undefined ? { retries: extra.retries } : {}),
      });
    } catch {
      /* diagnostics only */
    }
  }

  private finishWatchInflight(
    ws: WebSocket,
    state: ClientState,
    watch: WatchState,
    id: string,
    entry: WatchInflight,
    allowDirty: boolean,
  ): void {
    if (watch.inflight.get(id) !== entry) return;
    this.clearInflightTimer(entry);
    watch.inflight.delete(id);
    if (watch.activeSlot?.id === id && watch.activeSlot.token === entry.token) watch.activeSlot = null;
    watch.bgSlots.delete(entry.token);
    const canRerun =
      allowDirty &&
      entry.dirty &&
      this.clients.get(ws) === state &&
      state.watch === watch &&
      ws.readyState === WebSocket.OPEN &&
      state.record.visible &&
      this.negotiatesTail(state) &&
      watch.ids.includes(id);
    if (canRerun) {
      this.scheduleWatchFetch(ws, state, watch, id, entry.dirtyReason ?? 'push', entry.dirtyPriority);
    }
    this.drainWatchQueue(ws, state, watch);
  }

  /**
   * Visibility returned to a watched connection: drop pending references and
   * re-confirm every watched id per-id with a fresh ack plus tail/skip frames,
   * active first.
   */
  private confirmVisibleWatch(ws: WebSocket, state: ClientState, watch: WatchState): void {
    if (!state.record.visible || !this.negotiatesTail(state)) return;
    this.ensureWatchState(watch);
    watch.generation += 1;
    if (watch.flushTimer) {
      clearTimeout(watch.flushTimer);
      watch.flushTimer = null;
    }
    this.invalidateAllWatchInflight(watch);
    watch.pending.clear();
    watch.pendingBytes = 0;
    watch.pendingStates.clear();
    watch.sentStates.clear();
    const viewing = state.record.viewingSessionId;
    const ids = [...watch.ids];
    const ordered = viewing && ids.includes(viewing) ? [viewing, ...ids.filter((id) => id !== viewing)] : ids;
    for (const id of ordered) {
      this.scheduleWatchFetch(ws, state, watch, id, 'visible', id === viewing);
    }
    if (ids.length > 0) this.notifySessionStateChanged(ids);
  }

  private ackEntryFor(id: string, result: TailFetchResult): SessionTailAckEntry {
    if (result.kind === 'tail') {
      return {
        id,
        status: 'sending',
        metaVersion: result.frame.metaVersion,
        contentOrder: result.frame.contentOrder,
        stateOrder: result.frame.stateOrder,
        releaseOrder: result.frame.releaseOrder,
      };
    }
    if (result.kind === 'current') {
      return {
        id,
        status: 'current',
        metaVersion: result.metaVersion,
        contentOrder: result.contentOrder,
        stateOrder: result.stateOrder,
        releaseOrder: result.releaseOrder,
      };
    }
    if (result.kind === 'busy') {
      const skip = busyTailSkip();
      return {
        id,
        status: 'skipped',
        reason: skip.reason,
        scope: 'transient',
        retryAfterMs: retryAfterMsFor(skip.reason) ?? 250,
        stateOrder: skip.stateOrder,
        releaseOrder: skip.releaseOrder,
      };
    }
    return {
      id,
      status: 'skipped',
      ...(result.metaVersion ? { metaVersion: result.metaVersion } : {}),
      ...(result.contentOrder ? { contentOrder: result.contentOrder } : {}),
      reason: result.reason,
      scope: result.scope ?? skipScopeFor(result.reason, result.detail),
      ...(result.retryAfterMs !== undefined
        ? { retryAfterMs: result.retryAfterMs }
        : retryAfterMsFor(result.reason) !== undefined
          ? { retryAfterMs: retryAfterMsFor(result.reason) }
          : {}),
      stateOrder: result.stateOrder,
      releaseOrder: result.releaseOrder,
    };
  }

  private tailKey(message: ServerMsg): string {
    if (message.type === 'session_tail') {
      const c = message.contentOrder;
      return `${message.metaVersion}:${c.epoch}:${c.ms}:${c.seq}`;
    }
    if (message.type === 'session_tail_skip') {
      return `skip:${message.reason}:${message.stateOrder.epoch}:${message.stateOrder.ms}:${message.stateOrder.seq}`;
    }
    return '';
  }

  private tailOptionsFor(id: string, watch: WatchState): TailFrameOptions {
    this.ensureWatchState(watch);
    return {
      acceptMetadataPartial: watch.acceptMetadataPartial,
      window: watch.window,
      capture: () => {
        const captured = captureDynamicSnapshotWithOrder(
          id,
          this.runManager,
          this.prompts,
          isTailListable(id),
          {},
          this.controls ?? undefined,
        );
        return { snapshot: captured.snapshot, stateOrder: captured.stateOrder };
      },
      resumedAt: () => sessionResumeTimesAsync(id),
    };
  }

  private tailDataUsed(ws: WebSocket, outbound: { stats(): { queuedBytes: number } } | undefined): number {
    const queued = outbound?.stats().queuedBytes ?? 0;
    const buffered = typeof ws.bufferedAmount === 'number' ? ws.bufferedAmount : 0;
    return queued + buffered;
  }

  private currentTailReleaseOrder(sessionId: string): Order {
    return (
      modelTailVersion(sessionId)?.contentOrder ??
      captureSessionContentOrder(sessionId) ??
      getDetailVersions().nextStateOrder()
    );
  }

  private removePendingTail(watch: WatchState, sessionId: string): void {
    const pending = watch.pending.get(sessionId);
    if (!pending) return;
    watch.pending.delete(sessionId);
    watch.pendingBytes = Math.max(0, watch.pendingBytes - pending.bytes);
  }

  private pendingSkipMessage(sessionId: string, detail: string): Extract<ServerMsg, { type: 'session_tail_skip' }> {
    const order = this.currentTailReleaseOrder(sessionId);
    return tailSkipMessage(sessionId, {
      kind: 'skip',
      reason: 'budget',
      detail,
      stateOrder: order,
      releaseOrder: order,
    });
  }

  private tailControlQueue(state: ClientState): TailControlQueue {
    state.tailControl ??= { pending: new Map(), pendingBytes: 0, outstandingBytes: 0, flushing: false };
    return state.tailControl;
  }

  private shouldReplaceTailControl(previous: TailControlItem, next: TailControlItem): boolean {
    if (previous.kind === 'skip') {
      if (next.kind === 'skip') {
        const cmp = compareOrder(next.message.releaseOrder, previous.message.releaseOrder);
        return cmp === null || cmp >= 0;
      }
      const cmp = compareOrder(next.entry.releaseOrder, previous.message.releaseOrder);
      return cmp !== null && cmp > 0;
    }
    if (next.kind === 'skip') return true;
    const cmp = compareOrder(next.entry.releaseOrder, previous.entry.releaseOrder);
    if (cmp === null) return true;
    if (cmp > 0) return true;
    if (cmp < 0) return false;
    if (previous.entry.status === 'skipped' && next.entry.status !== 'skipped') return false;
    return next.entry.status === 'skipped' || previous.entry.status !== 'skipped';
  }

  private offerTailControl(state: ClientState, key: string, item: TailControlItem): void {
    const q = this.tailControlQueue(state);
    const previous = q.pending.get(key);
    if (previous) {
      if (!this.shouldReplaceTailControl(previous, item)) {
        this.tailStats_.controlMerged += 1;
        return;
      }
      q.pendingBytes = Math.max(0, q.pendingBytes - previous.bytes);
      q.pending.delete(key);
      this.tailStats_.controlMerged += 1;
    }
    q.pending.set(key, item);
    q.pendingBytes += item.bytes;
    while (q.pendingBytes > TAIL_CONTROL_QUEUE_MAX_BYTES) {
      let victimKey: string | null = null;
      for (const [pendingKey, pending] of q.pending) {
        if (pending.kind === 'ack') {
          victimKey = pendingKey;
          break;
        }
      }
      if (victimKey === null) {
        // Only skips remain: keep the newest ones within the budget.
        for (const pendingKey of q.pending.keys()) {
          if (q.pending.size <= 1) break;
          victimKey = pendingKey;
          break;
        }
      }
      if (victimKey === null) break;
      const victim = q.pending.get(victimKey);
      if (!victim) break;
      q.pending.delete(victimKey);
      q.pendingBytes = Math.max(0, q.pendingBytes - victim.bytes);
      this.tailStats_.controlDropped += 1;
    }
  }

  private trySendTailControl(ws: WebSocket, state: ClientState, message: ServerMsg, bytes: number): boolean {
    if (ws.readyState !== WebSocket.OPEN || state.outbound?.isClosed) return false;
    const q = this.tailControlQueue(state);
    if (q.outstandingBytes + bytes > TAIL_CONTROL_QUEUE_MAX_BYTES) return false;
    q.outstandingBytes += bytes;
    if (q.outstandingBytes > this.tailStats_.maxControlOutstandingBytes) {
      this.tailStats_.maxControlOutstandingBytes = q.outstandingBytes;
    }
    this.tailStats_.controlFrames += 1;
    this.tailStats_.controlBytes += bytes;
    this.enqueueMessage(ws, message, () => {
      q.outstandingBytes = Math.max(0, q.outstandingBytes - bytes);
      this.flushTailControl(ws, state);
    });
    return true;
  }

  /** Split ack entries by actual serialized size (≤4 KiB) and ≤12 per frame. */
  private buildAckBatches(epoch: string, entries: SessionTailAckEntry[]): ServerMsg[] {
    const batches: SessionTailAckEntry[][] = [];
    let current: SessionTailAckEntry[] = [];
    let currentBytes = Buffer.byteLength(
      JSON.stringify({ type: 'session_tail_ack', epoch, batch: { index: 999, total: 999 }, entries: [] }),
    );
    for (const entry of entries) {
      const entryBytes = Buffer.byteLength(JSON.stringify(entry)) + 1;
      if (current.length > 0 && (current.length >= 12 || currentBytes + entryBytes > TAIL_CONTROL_FRAME_MAX_BYTES)) {
        batches.push(current);
        current = [];
        currentBytes = Buffer.byteLength(
          JSON.stringify({ type: 'session_tail_ack', epoch, batch: { index: 999, total: 999 }, entries: [] }),
        );
      }
      current.push(entry);
      currentBytes += entryBytes;
    }
    if (current.length > 0) batches.push(current);
    const total = batches.length;
    return batches.map((batch, index) => ({
      type: 'session_tail_ack',
      epoch,
      batch: { index, total },
      entries: batch,
    }));
  }

  private flushTailControl(ws: WebSocket, state: ClientState): void {
    const q = state.tailControl;
    if (!q || q.flushing || q.pending.size === 0) return;
    if (ws.readyState !== WebSocket.OPEN || state.outbound?.isClosed) return;
    q.flushing = true;
    try {
      for (const [key, item] of [...q.pending]) {
        if (item.kind !== 'skip') continue;
        if (!this.trySendTailControl(ws, state, item.message, item.bytes)) continue;
        q.pending.delete(key);
        q.pendingBytes = Math.max(0, q.pendingBytes - item.bytes);
        this.recordTailCoverage(ws, state, item.message.sessionId, item.message.releaseOrder);
      }
      const acksByEpoch = new Map<string, Array<{ key: string; item: TailControlAckItem }>>();
      for (const [key, item] of q.pending) {
        if (item.kind !== 'ack') continue;
        const list = acksByEpoch.get(item.epoch) ?? [];
        list.push({ key, item });
        acksByEpoch.set(item.epoch, list);
      }
      for (const [epoch, list] of acksByEpoch) {
        const batches = this.buildAckBatches(
          epoch,
          list.map((entry) => entry.item.entry),
        );
        let offset = 0;
        for (const batch of batches) {
          const count = (batch as Extract<ServerMsg, { type: 'session_tail_ack' }>).entries.length;
          const bytes = Buffer.byteLength(JSON.stringify(batch));
          if (bytes > TAIL_CONTROL_FRAME_MAX_BYTES) {
            offset += count;
            continue;
          }
          if (!this.trySendTailControl(ws, state, batch, bytes)) {
            offset += count;
            continue;
          }
          for (let i = offset; i < offset + count; i += 1) {
            const entry = list[i];
            if (!entry) continue;
            const pending = q.pending.get(entry.key);
            if (pending === entry.item) {
              q.pending.delete(entry.key);
              q.pendingBytes = Math.max(0, q.pendingBytes - pending.bytes);
            }
            if (entry.item.entry.status === 'current' && entry.item.entry.contentOrder) {
              this.recordTailCoverage(ws, state, entry.item.entry.id, entry.item.entry.contentOrder);
            }
          }
          offset += count;
        }
      }
    } finally {
      q.flushing = false;
    }
  }

  private enqueueTailAck(ws: WebSocket, state: ClientState, epoch: string, entries: SessionTailAckEntry[]): void {
    if (ws.readyState !== WebSocket.OPEN || state.outbound?.isClosed) return;
    for (const entry of entries) {
      const item: TailControlAckItem = {
        kind: 'ack',
        epoch,
        entry,
        bytes: Buffer.byteLength(JSON.stringify(entry)) + 64,
      };
      this.offerTailControl(state, entry.id, item);
    }
    this.flushTailControl(ws, state);
  }

  private enqueueTailControl(state: ClientState, ws: WebSocket, message: ServerMsg): void {
    if (ws.readyState !== WebSocket.OPEN || state.outbound?.isClosed) return;
    let frame = message;
    let payload = JSON.stringify(frame);
    if (Buffer.byteLength(payload) > TAIL_CONTROL_FRAME_MAX_BYTES) {
      if (frame.type === 'session_tail_skip') {
        frame = tailSkipMessage(frame.sessionId, {
          kind: 'skip',
          reason: frame.reason,
          stateOrder: frame.stateOrder,
          releaseOrder: frame.releaseOrder,
        });
        payload = JSON.stringify(frame);
        if (Buffer.byteLength(payload) > TAIL_CONTROL_FRAME_MAX_BYTES) return;
      } else {
        return;
      }
    }
    if (frame.type === 'session_tail_skip') {
      const item: TailControlSkipItem = { kind: 'skip', message: frame, bytes: Buffer.byteLength(payload) };
      this.offerTailControl(state, frame.sessionId, item);
      this.tailStats_.skipsSent += 1;
      this.flushTailControl(ws, state);
      return;
    }
    if (frame.type === 'session_tail_ack') {
      this.enqueueTailAck(ws, state, frame.epoch, frame.entries);
    }
  }

  private logStatePush(
    ws: WebSocket,
    sessionId: string,
    reason: string,
    bytes: number,
    stateOrder?: Order,
    scope: 'tail' | 'state_watch' | 'http' = 'tail',
  ): void {
    try {
      this.wsLog(ws).debug('session_tail_state', {
        sessionId,
        reason,
        result: reason,
        scope,
        bytes,
        ...(stateOrder ? { stateOrder: `${stateOrder.epoch}:${stateOrder.ms}:${stateOrder.seq}` } : {}),
      });
    } catch {
      /* diagnostics only */
    }
  }

  private async resolveStateFrame(
    sessionId: string,
    stillValid: () => boolean,
  ): Promise<
    | { kind: 'state'; frame: BuiltStateFrame; view: ReadModelTailView }
    | { kind: 'oversized'; bytes: number }
    | { kind: 'missing' }
    | { kind: 'stale' }
    | { kind: 'invalid' }
  > {
    let view = readModelTail(sessionId) ?? (await loadModelTail(sessionId));
    if (!stillValid()) return { kind: 'invalid' };
    if (!view) return { kind: 'missing' };
    let fullMeta: TailMetaData | null = null;
    const memory = readModelTailMeta(view.id, view.metaVersion);
    if (memory) {
      fullMeta = memory;
    } else if (!(view.tail.metadataComplete === true && !((view.tail.metadataOmitted?.tasks ?? 0) > 0))) {
      let resolvedMeta = false;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const resolved = await resolveFullTailMeta(view.id, view.metaVersion, view.contentOrder);
        if (!stillValid()) return { kind: 'invalid' };
        if (!resolved.stale) {
          fullMeta = resolved.meta;
          resolvedMeta = true;
          break;
        }
        view = readModelTail(sessionId) ?? (await loadModelTail(sessionId));
        if (!stillValid()) return { kind: 'invalid' };
        if (!view) return { kind: 'missing' };
      }
      if (!resolvedMeta) return { kind: 'stale' };
    }
    if (!stillValid()) return { kind: 'invalid' };
    const captured = captureDynamicSnapshotWithOrder(
      sessionId,
      this.runManager,
      this.prompts,
      isTailListable(sessionId),
      {},
      this.controls ?? undefined,
    );
    const built = buildStateFrameFrom(view, captured, fullMeta, await sessionResumeTimesAsync(sessionId));
    if (built.kind === 'base-oversized') return { kind: 'oversized', bytes: built.bytes };
    return { kind: 'state', frame: built.frame, view };
  }

  /**
   * Independent state-frame assembly for `session_state_watch`: dynamic
   * snapshot + list/persisted summary base + task inventory. Never reads the
   * content tail projection; a missing base degrades to the stale minimal
   * frame instead of dropping the state update.
   */
  private async resolveIndependentStateFrame(
    sessionId: string,
    stillValid: () => boolean,
    target: StatePushTarget,
  ): Promise<
    | {
        kind: 'state';
        frame: BuiltStateFrame;
        metaVersion?: string;
        contentOrder?: ContentOrder;
        stateGap: boolean;
      }
    | { kind: 'oversized'; bytes: number }
    | { kind: 'invalid' }
  > {
    const captured = captureDynamicSnapshotWithOrder(
      sessionId,
      this.runManager,
      this.prompts,
      isTailListable(sessionId),
      {},
      this.controls ?? undefined,
    );
    if (!stillValid()) return { kind: 'invalid' };
    const originState = getSessionState(sessionId);
    const origin = originState.origin === 'run' ? sessionOriginSummary(sessionId, originState) : null;
    const listed =
      this.transcript.listedSummary?.(sessionId) ??
      this.transcript.listSessions?.().find((session) => session.id === sessionId) ??
      null;
    const baseSummary = listed ?? origin;
    const resumedAt = await sessionResumeTimesAsync(sessionId);
    if (!stillValid()) return { kind: 'invalid' };
    const stateGap = target.stateGaps?.has(sessionId) === true || hasStateGap(sessionId);
    const built = buildIndependentStateFrame({
      sessionId,
      captured,
      baseSummary,
      stateGap,
      stateStale: baseSummary === null,
      resumedAt,
      ...(captured.snapshot.turnState !== undefined ? { turnState: captured.snapshot.turnState } : {}),
    });
    if (built.kind === 'base-oversized') return { kind: 'oversized', bytes: built.bytes };
    return {
      kind: 'state',
      frame: built.frame,
      ...(built.frame.metaVersion ? { metaVersion: built.frame.metaVersion } : {}),
      ...(built.frame.contentOrder ? { contentOrder: built.frame.contentOrder } : {}),
      stateGap,
    };
  }

  private markTargetStateGap(
    ws: WebSocket,
    target: StatePushTarget,
    sessionId: string,
    reason: string,
    bytes: number,
    stateOrder?: Order,
    scope: 'tail' | 'state_watch' = 'state_watch',
  ): void {
    if (scope !== 'state_watch' || !target.stateGaps) return;
    if (target.stateGaps.has(sessionId)) return;
    target.stateGaps.add(sessionId);
    markStateGap(sessionId);
    this.logStatePush(ws, sessionId, reason, bytes, stateOrder, scope);
  }

  private parkPendingState(
    ws: WebSocket,
    target: StatePushTarget,
    sessionId: string,
    frame: BuiltStateFrame,
    fingerprint: string,
    bytes: number,
    existing: PendingStateRef | undefined,
    scope: 'tail' | 'state_watch',
  ): void {
    const now = Date.now();
    if (existing) {
      existing.updatedAt = now;
      existing.fingerprint = fingerprint;
      existing.stateOrder = frame.stateOrder;
      if (frame.metaVersion) existing.metaVersion = frame.metaVersion;
      else delete existing.metaVersion;
      if (frame.contentOrder) existing.contentOrder = frame.contentOrder;
      else delete existing.contentOrder;
      existing.lastBytes = bytes;
      this.markTargetStateGap(ws, target, sessionId, 'state-gap', bytes, frame.stateOrder, scope);
    } else {
      target.pendingStates.set(sessionId, {
        sessionId,
        createdAt: now,
        updatedAt: now,
        fingerprint,
        stateOrder: frame.stateOrder,
        ...(frame.metaVersion ? { metaVersion: frame.metaVersion } : {}),
        ...(frame.contentOrder ? { contentOrder: frame.contentOrder } : {}),
        lastBytes: bytes,
      });
      while (target.pendingStates.size > TAIL_PENDING_MAX) {
        let oldest: PendingStateRef | null = null;
        for (const ref of target.pendingStates.values()) {
          if (ref.sessionId === sessionId) continue;
          if (!oldest || ref.createdAt < oldest.createdAt) oldest = ref;
        }
        if (!oldest) break;
        target.pendingStates.delete(oldest.sessionId);
        this.tailStats_.statePendingDropped += 1;
        this.logStatePush(ws, oldest.sessionId, 'pending-budget', oldest.lastBytes, oldest.stateOrder, scope);
        this.markTargetStateGap(ws, target, oldest.sessionId, 'state-gap', oldest.lastBytes, oldest.stateOrder, scope);
      }
    }
    this.logStatePush(ws, sessionId, 'pending-parked', bytes, frame.stateOrder, scope);
    this.schedulePendingFlush(ws, target);
  }

  private async pushSessionState(
    ws: WebSocket,
    state: ClientState,
    target: StatePushTarget,
    sessionId: string,
    generation: number,
    scope: 'tail' | 'state_watch',
  ): Promise<void> {
    const stillValid = (): boolean =>
      this.clients.get(ws) === state &&
      target.generation === generation &&
      ws.readyState === WebSocket.OPEN &&
      state.record.visible &&
      (scope === 'state_watch' ? this.negotiatesStateWatch(state) : this.negotiatesTail(state));
    if (!stillValid()) return;
    if (scope === 'state_watch') {
      const built = await this.resolveIndependentStateFrame(sessionId, stillValid, target);
      if (!stillValid()) return;
      if (built.kind === 'invalid') return;
      if (built.kind === 'oversized') {
        target.pendingStates.delete(sessionId);
        this.tailStats_.statePendingSkipped += 1;
        this.logStatePush(ws, sessionId, 'base-oversized', built.bytes, undefined, scope);
        this.markTargetStateGap(ws, target, sessionId, 'state-gap', built.bytes, undefined, scope);
        return;
      }
      const { frame, stateGap } = built;
      const message = stateFrameMessage(sessionId, frame);
      const fingerprint = stateFrameFingerprint(frame);
      const existingPending = target.pendingStates.get(sessionId);
      if (existingPending && !orderAfter(frame.stateOrder, existingPending.stateOrder)) return;
      const sent = target.sentStates.get(sessionId);
      if (sent && sent.fingerprint === fingerprint) {
        if (stateGap) {
          target.stateGaps?.delete(sessionId);
          consumeStateGap(sessionId);
        }
        return;
      }
      if (sent && !orderAfter(frame.stateOrder, sent.lastStateOrder)) return;
      const bytes = Buffer.byteLength(JSON.stringify(message));
      const used = this.tailDataUsed(ws, state.outbound);
      if (used + bytes <= TAIL_CONN_DATA_LIMIT_BYTES) {
        if (!this.enqueueMessage(ws, message)) return;
        target.sentStates.set(sessionId, { fingerprint, lastStateOrder: frame.stateOrder });
        const pending = target.pendingStates.get(sessionId);
        if (pending && !orderAfter(pending.stateOrder, frame.stateOrder)) target.pendingStates.delete(sessionId);
        target.stateGaps?.delete(sessionId);
        consumeStateGap(sessionId);
        this.tailStats_.stateFramesSent += 1;
        this.tailStats_.stateFrameBytes += bytes;
        return;
      }
      this.parkPendingState(ws, target, sessionId, frame, fingerprint, bytes, existingPending, scope);
      return;
    }
    const built = await this.resolveStateFrame(sessionId, stillValid);
    if (!stillValid()) return;
    if (built.kind === 'invalid') return;
    if (built.kind === 'missing') {
      target.pendingStates.delete(sessionId);
      return;
    }
    if (built.kind === 'stale') {
      target.pendingStates.delete(sessionId);
      this.logStatePush(ws, sessionId, 'version-changed', 0, undefined, scope);
      return;
    }
    if (built.kind === 'oversized') {
      target.pendingStates.delete(sessionId);
      this.tailStats_.statePendingSkipped += 1;
      this.logStatePush(ws, sessionId, 'base-oversized', built.bytes, undefined, scope);
      return;
    }
    const { frame } = built;
    const message = stateFrameMessage(sessionId, frame);
    const fingerprint = stateFrameFingerprint(frame);
    const existingPending = target.pendingStates.get(sessionId);
    if (existingPending && !orderAfter(frame.stateOrder, existingPending.stateOrder)) return;
    const sent = target.sentStates.get(sessionId);
    if (sent && (sent.fingerprint === fingerprint || !orderAfter(frame.stateOrder, sent.lastStateOrder))) return;
    const bytes = Buffer.byteLength(JSON.stringify(message));
    const used = this.tailDataUsed(ws, state.outbound);
    if (used + bytes <= TAIL_CONN_DATA_LIMIT_BYTES) {
      if (!this.enqueueMessage(ws, message)) return;
      target.sentStates.set(sessionId, { fingerprint, lastStateOrder: frame.stateOrder });
      const pending = target.pendingStates.get(sessionId);
      if (pending && !orderAfter(pending.stateOrder, frame.stateOrder)) target.pendingStates.delete(sessionId);
      this.tailStats_.stateFramesSent += 1;
      this.tailStats_.stateFrameBytes += bytes;
      return;
    }
    this.parkPendingState(ws, target, sessionId, frame, fingerprint, bytes, existingPending, scope);
  }

  private schedulePendingFlush(ws: WebSocket, target: StatePushTarget): void {
    if (target.flushTimer) return;
    const timer = setTimeout(() => {
      target.flushTimer = null;
      void this.flushPendingTails(ws, target);
    }, 150);
    timer.unref?.();
    target.flushTimer = timer;
  }

  /**
   * Park a session reference under the bounded pending budget. The payload is
   * not retained: the flush rebuilds the latest current version when the
   * connection has data budget again. Oldest references are released with a
   * control skip once either pending bound is crossed.
   */
  private parkPendingTail(
    ws: WebSocket,
    state: ClientState,
    watch: WatchState,
    sessionId: string,
    bytes: number,
  ): void {
    this.removePendingTail(watch, sessionId);
    const ref: PendingTailRef = {
      sessionId,
      acceptMetadataPartial: watch.acceptMetadataPartial,
      createdAt: Date.now(),
      bytes,
    };
    watch.pending.set(sessionId, ref);
    watch.pendingBytes += bytes;
    if (watch.pending.size > this.tailStats_.maxPendingRefs) this.tailStats_.maxPendingRefs = watch.pending.size;
    while (watch.pending.size > TAIL_PENDING_MAX || watch.pendingBytes > TAIL_PENDING_MAX_BYTES) {
      let oldest: PendingTailRef | null = null;
      for (const entry of watch.pending.values()) {
        if (entry.sessionId === sessionId) continue;
        if (!oldest || entry.createdAt < oldest.createdAt) oldest = entry;
      }
      if (!oldest) {
        const current = watch.pending.get(sessionId);
        if (current && watch.pending.size > TAIL_PENDING_MAX) {
          watch.pending.delete(sessionId);
          watch.pendingBytes = Math.max(0, watch.pendingBytes - current.bytes);
        }
        break;
      }
      this.removePendingTail(watch, oldest.sessionId);
      const skip = this.pendingSkipMessage(oldest.sessionId, 'pending-budget');
      watch.sent.set(oldest.sessionId, this.tailKey(skip));
      this.enqueueTailControl(state, ws, skip);
    }
    this.schedulePendingFlush(ws, watch);
  }

  /**
   * Queue a tail frame under this connection's data budget. A legal frame
   * always fits an empty queue; otherwise the latest frame per session waits
   * by reference and is rebuilt as the queue drains.
   */
  private deliverTailFrame(ws: WebSocket, state: ClientState, message: ServerMsg): boolean {
    const outbound = state.outbound;
    if (outbound?.isClosed) return false;
    // Hidden pages keep only pending references; they receive no tail/skip
    // frames and consume none of the connection's data budget.
    if (!state.record.visible) return false;
    if (message.type === 'session_tail_skip') {
      if (state.watch) this.removePendingTail(state.watch, message.sessionId);
      this.enqueueTailControl(state, ws, message);
      return true;
    }
    if (message.type !== 'session_tail') return true;
    const payloadBytes = Buffer.byteLength(JSON.stringify(message));
    if (this.tailDataUsed(ws, outbound) + payloadBytes <= TAIL_CONN_DATA_LIMIT_BYTES) {
      if (!this.enqueueMessage(ws, message)) return false;
      this.tailStats_.framesSent += 1;
      this.tailStats_.frameBytes += payloadBytes;
      this.recordTailCoverage(ws, state, message.sessionId, message.contentOrder);
      return true;
    }
    const watch = state.watch;
    if (!watch) return true;
    const refBytes =
      Buffer.byteLength(
        JSON.stringify({ sessionId: message.sessionId, acceptMetadataPartial: watch.acceptMetadataPartial }),
      ) + 64;
    this.parkPendingTail(ws, state, watch, message.sessionId, refBytes);
    return true;
  }

  private async flushPendingTails(ws: WebSocket, requested?: StatePushTarget): Promise<void> {
    const state = this.clients.get(ws);
    if (!state) return;
    const target = requested ?? state.watch;
    if (!target || target.flushing || !state.record.visible) return;
    const scope: 'tail' | 'state_watch' = target === state.stateWatch ? 'state_watch' : 'tail';
    const watch = scope === 'tail' ? (target as WatchState) : null;
    const targetCurrent = (): boolean =>
      this.clients.get(ws) === state && (scope === 'state_watch' ? state.stateWatch === target : state.watch === watch);
    target.flushing = true;
    try {
      if (watch) {
        // Tail frames keep priority over dynamic state while their pending refs exist.
        while (ws.readyState === WebSocket.OPEN) {
          if (!state.record.visible) return;
          const entries = [...watch.pending.values()].sort((a, b) => a.createdAt - b.createdAt);
          let progressed = false;
          for (const ref of entries) {
            if (!targetCurrent()) return;
            if (ws.readyState !== WebSocket.OPEN || !state.record.visible) return;
            if (!watch.pending.has(ref.sessionId) || watch.pending.get(ref.sessionId) !== ref) continue;
            if (Date.now() - ref.createdAt > TAIL_PENDING_MAX_AGE_MS) {
              this.removePendingTail(watch, ref.sessionId);
              const skip = this.pendingSkipMessage(ref.sessionId, 'pending-age');
              watch.sent.set(ref.sessionId, this.tailKey(skip));
              this.enqueueTailControl(state, ws, skip);
              progressed = true;
              continue;
            }
            const used = this.tailDataUsed(ws, state.outbound);
            if (used >= TAIL_CONN_DATA_LIMIT_BYTES) break;
            const raw = await fetchSessionTail(ref.sessionId, {
              ...this.tailOptionsFor(ref.sessionId, watch),
              acceptMetadataPartial: ref.acceptMetadataPartial,
            });
            const result = raw.kind === 'busy' ? busyTailSkip() : raw;
            if (!targetCurrent() || ws.readyState !== WebSocket.OPEN) return;
            if (!state.record.visible) return;
            if (watch.pending.get(ref.sessionId) !== ref) continue;
            if (result.kind === 'skip') {
              this.removePendingTail(watch, ref.sessionId);
              const message = tailSkipMessage(ref.sessionId, result);
              watch.sent.set(ref.sessionId, this.tailKey(message));
              this.enqueueTailControl(state, ws, message);
              progressed = true;
              continue;
            }
            if (result.kind !== 'tail') {
              this.removePendingTail(watch, ref.sessionId);
              progressed = true;
              continue;
            }
            const message = tailFrameMessage(ref.sessionId, result.frame);
            const bytes = Buffer.byteLength(JSON.stringify(message));
            if (this.tailDataUsed(ws, state.outbound) + bytes > TAIL_CONN_DATA_LIMIT_BYTES) break;
            if (!this.enqueueMessage(ws, message)) return;
            this.removePendingTail(watch, ref.sessionId);
            watch.sent.set(ref.sessionId, this.tailKey(message));
            this.tailStats_.framesSent += 1;
            this.tailStats_.frameBytes += bytes;
            this.recordTailCoverage(ws, state, ref.sessionId, result.frame.contentOrder);
            progressed = true;
          }
          if (!progressed || watch.pending.size === 0) break;
        }
      }
      if (scope === 'state_watch' || (watch && watch.pending.size === 0)) {
        const stateEntries = [...target.pendingStates.values()].sort((a, b) => a.createdAt - b.createdAt);
        for (const ref of stateEntries) {
          if (!targetCurrent()) return;
          if (ws.readyState !== WebSocket.OPEN || !state.record.visible) return;
          if (target.pendingStates.get(ref.sessionId) !== ref) continue;
          if (Date.now() - ref.createdAt > TAIL_PENDING_MAX_AGE_MS) {
            target.pendingStates.delete(ref.sessionId);
            this.tailStats_.statePendingExpired += 1;
            this.logStatePush(ws, ref.sessionId, 'pending-aged', ref.lastBytes, ref.stateOrder, scope);
            this.markTargetStateGap(ws, target, ref.sessionId, 'state-gap', ref.lastBytes, ref.stateOrder, scope);
            continue;
          }
          const used = this.tailDataUsed(ws, state.outbound);
          if (used >= TAIL_CONN_DATA_LIMIT_BYTES) break;
          if (used + ref.lastBytes > TAIL_CONN_DATA_LIMIT_BYTES) {
            ref.updatedAt = Date.now();
            break;
          }
          const stillValid = (): boolean =>
            targetCurrent() &&
            ws.readyState === WebSocket.OPEN &&
            state.record.visible &&
            (scope === 'state_watch' ? this.negotiatesStateWatch(state) : this.negotiatesTail(state));
          if (scope === 'state_watch') {
            const built = await this.resolveIndependentStateFrame(ref.sessionId, stillValid, target);
            if (!stillValid()) return;
            if (target.pendingStates.get(ref.sessionId) !== ref) continue;
            if (built.kind === 'invalid') return;
            if (built.kind === 'oversized') {
              target.pendingStates.delete(ref.sessionId);
              this.tailStats_.statePendingSkipped += 1;
              this.logStatePush(ws, ref.sessionId, 'base-oversized', built.bytes, undefined, scope);
              this.markTargetStateGap(ws, target, ref.sessionId, 'state-gap', built.bytes, undefined, scope);
              continue;
            }
            const { frame } = built;
            const message = stateFrameMessage(ref.sessionId, frame);
            const fingerprint = stateFrameFingerprint(frame);
            const sent = target.sentStates.get(ref.sessionId);
            if (sent && sent.fingerprint === fingerprint) {
              target.pendingStates.delete(ref.sessionId);
              if (built.stateGap) {
                target.stateGaps?.delete(ref.sessionId);
                consumeStateGap(ref.sessionId);
              }
              continue;
            }
            if (sent && !orderAfter(frame.stateOrder, sent.lastStateOrder)) {
              target.pendingStates.delete(ref.sessionId);
              continue;
            }
            const bytes = Buffer.byteLength(JSON.stringify(message));
            const nowUsed = this.tailDataUsed(ws, state.outbound);
            if (nowUsed + bytes > TAIL_CONN_DATA_LIMIT_BYTES) {
              ref.updatedAt = Date.now();
              ref.fingerprint = fingerprint;
              ref.stateOrder = frame.stateOrder;
              if (frame.metaVersion) ref.metaVersion = frame.metaVersion;
              else delete ref.metaVersion;
              if (frame.contentOrder) ref.contentOrder = frame.contentOrder;
              else delete ref.contentOrder;
              ref.lastBytes = bytes;
              break;
            }
            if (!this.enqueueMessage(ws, message)) return;
            target.pendingStates.delete(ref.sessionId);
            target.sentStates.set(ref.sessionId, { fingerprint, lastStateOrder: frame.stateOrder });
            target.stateGaps?.delete(ref.sessionId);
            consumeStateGap(ref.sessionId);
            this.tailStats_.stateFramesSent += 1;
            this.tailStats_.stateFrameBytes += bytes;
            continue;
          }
          const built = await this.resolveStateFrame(ref.sessionId, stillValid);
          if (!stillValid()) return;
          if (target.pendingStates.get(ref.sessionId) !== ref) continue;
          if (built.kind === 'invalid') return;
          if (built.kind === 'missing' || built.kind === 'stale') {
            target.pendingStates.delete(ref.sessionId);
            continue;
          }
          if (built.kind === 'oversized') {
            target.pendingStates.delete(ref.sessionId);
            this.tailStats_.statePendingSkipped += 1;
            this.logStatePush(ws, ref.sessionId, 'base-oversized', built.bytes, undefined, scope);
            continue;
          }
          const { frame, view } = built;
          const message = stateFrameMessage(ref.sessionId, frame);
          const fingerprint = stateFrameFingerprint(frame);
          const sent = target.sentStates.get(ref.sessionId);
          if (sent && (sent.fingerprint === fingerprint || !orderAfter(frame.stateOrder, sent.lastStateOrder))) {
            target.pendingStates.delete(ref.sessionId);
            continue;
          }
          const bytes = Buffer.byteLength(JSON.stringify(message));
          const nowUsed = this.tailDataUsed(ws, state.outbound);
          if (nowUsed + bytes > TAIL_CONN_DATA_LIMIT_BYTES) {
            ref.updatedAt = Date.now();
            ref.fingerprint = fingerprint;
            ref.stateOrder = frame.stateOrder;
            ref.metaVersion = view.metaVersion;
            ref.contentOrder = view.contentOrder;
            ref.lastBytes = bytes;
            break;
          }
          if (!this.enqueueMessage(ws, message)) return;
          target.pendingStates.delete(ref.sessionId);
          target.sentStates.set(ref.sessionId, { fingerprint, lastStateOrder: frame.stateOrder });
          this.tailStats_.stateFramesSent += 1;
          this.tailStats_.stateFrameBytes += bytes;
        }
      }
    } finally {
      target.flushing = false;
    }
    if (
      (target.pendingStates.size > 0 || (watch ? watch.pending.size > 0 : false)) &&
      ws.readyState === WebSocket.OPEN &&
      state.record.visible
    ) {
      this.schedulePendingFlush(ws, target);
    }
  }

  private pushWatchedTails(ids: string[]): void {
    if (this.closed || ids.length === 0) return;
    for (const [ws, state] of [...this.clients]) {
      const watch = state.watch;
      if (!watch || watch.ids.length === 0) continue;
      if (ws.readyState !== WebSocket.OPEN) continue;
      if (!state.record.visible || !this.negotiatesTail(state)) continue;
      const targets = watch.ids.filter((id) => ids.includes(id) && isTailListable(id));
      if (targets.length === 0) continue;
      const viewing = state.record.viewingSessionId;
      const ordered =
        viewing && targets.includes(viewing) ? [viewing, ...targets.filter((id) => id !== viewing)] : targets;
      for (const id of ordered) {
        this.scheduleWatchFetch(ws, state, watch, id, 'push', id === viewing);
      }
    }
  }

  private tick(): void {
    const now = Date.now();
    for (const [client, state] of this.clients) {
      const visible = state.record.visible;
      const limitMs = visible ? CLIENT_TIMEOUT_MS : HIDDEN_CONNECTION_TIMEOUT_MS;
      const idleMs = now - state.lastSeen;
      if (idleMs > limitMs) {
        this.wsLog(client).info('ws_timeout', { visible, idleMs, limitMs });
        this.dropClient(client, 'timeout', {}, { idleMs, limitMs });
        try {
          client.terminate();
        } catch {
          /* ignore */
        }
        continue;
      }
      this.send(client, { type: 'ping', t: now });
    }
  }

  private stateLog(state: ClientState | undefined, bindings: Record<string, string | undefined> = {}): Logger {
    const base = state ? connectionLog(this.log, state.record) : this.log;
    const extra: Record<string, string> = {};
    for (const [key, value] of Object.entries(bindings)) {
      if (value !== undefined && value !== '') extra[key] = value;
    }
    return Object.keys(extra).length > 0 ? base.child(extra) : base;
  }

  private wsLog(ws: WebSocket, bindings: Record<string, string | undefined> = {}): Logger {
    return this.stateLog(this.clients.get(ws), bindings);
  }

  private logCapabilityIssue(ws: WebSocket, issue: ClientCapabilitiesIssue): void {
    try {
      const logger = this.stateLog(this.clients.get(ws));
      if (issue.kind === 'truncated') {
        logger.warn('ws_capabilities_truncated', { received: issue.received, kept: issue.kept, max: CAPABILITIES_MAX });
      } else {
        logger.warn('ws_capabilities_rejected', {
          reason: issue.reason,
          ...(issue.received !== undefined ? { received: issue.received } : {}),
          hardMax: CAPABILITIES_HARD_MAX,
        });
      }
    } catch {
      /* diagnostics only */
    }
  }
  private logAction(ws: WebSocket, action: string, data: Record<string, unknown> = {}): void {
    try {
      const state = this.clients.get(ws);
      const bindings: Record<string, string> = {};
      const clean: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(data)) {
        if (value === undefined) continue;
        if (key === 'sessionId' || key === 'runId') {
          if (typeof value !== 'string') continue;
          const clipped = value.slice(0, 200);
          if (!clipped) continue;
          bindings[key] = clipped;
          clean[key] = clipped;
          continue;
        }
        if (key === 'requestId') {
          if (typeof value !== 'string') continue;
          const clipped = value.slice(0, 80);
          if (!clipped) continue;
          bindings[key] = clipped;
          clean[key] = clipped;
          continue;
        }
        clean[key] = value;
      }
      this.stateLog(state, bindings).info('ws_action', { action, ...clean });
    } catch {
      /* logging must never fail a request */
    }
  }

  private logRejected(
    ws: WebSocket,
    action: string,
    code: string,
    fields: { sessionId?: string; runId?: string; requestId?: string; itemId?: string; detail?: string } = {},
  ): void {
    try {
      const state = this.clients.get(ws);
      const bindings: Record<string, string> = {};
      const data: Record<string, unknown> = { action, code };
      const sessionId = typeof fields.sessionId === 'string' ? fields.sessionId.slice(0, 200) : '';
      const runId = typeof fields.runId === 'string' ? fields.runId.slice(0, 200) : '';
      const requestId = typeof fields.requestId === 'string' ? fields.requestId.slice(0, 80) : '';
      const itemId = typeof fields.itemId === 'string' ? fields.itemId.slice(0, 80) : '';
      const detail = typeof fields.detail === 'string' ? fields.detail.slice(0, 200) : '';
      if (sessionId) {
        bindings.sessionId = sessionId;
        data.sessionId = sessionId;
      }
      if (runId) {
        bindings.runId = runId;
        data.runId = runId;
      }
      if (requestId) {
        bindings.requestId = requestId;
        data.requestId = requestId;
      }
      if (itemId) data.itemId = itemId;
      if (detail) data.detail = detail;
      this.stateLog(state, bindings).warn('ws_rejected', data);
    } catch {
      /* logging must never fail a request */
    }
  }

  private fail(
    ws: WebSocket,
    message: string,
    extra?: {
      runId?: string;
      requestId?: string;
      sessionId?: string;
      rejected?: boolean;
      code?: ServerErrorCode;
      detail?: string;
    },
  ): void {
    this.send(ws, {
      type: 'error',
      ...(extra?.runId ? { runId: extra.runId } : {}),
      ...(extra?.requestId ? { requestId: extra.requestId } : {}),
      ...(extra?.sessionId ? { sessionId: extra.sessionId } : {}),
      ...(extra?.rejected ? { rejected: true } : {}),
      ...(extra?.code ? { code: extra.code } : {}),
      ...(extra?.detail ? { detail: extra.detail } : {}),
      message,
    });
  }

  /** A run the server never accepted: the client drops it and restores input. */
  private reject(ws: WebSocket, message: string, runId: string, code?: ServerErrorCode, sessionId?: string): void {
    this.fail(ws, message, { runId, rejected: true, ...(code ? { code } : {}) });
    this.logRejected(ws, 'run', code ?? 'run_start_failed', { runId, sessionId, detail: message });
  }

  private async onMessage(ws: WebSocket, message: ClientMsg): Promise<void> {
    // A message can already be buffered when the socket is dropped (revoked,
    // rotated, evicted). The close frame is asynchronous, so re-check here:
    // a revoked key must not start a run in that window. The registry check
    // covers eviction, where the hub still holds the socket until the close
    // handshake finishes.
    if (!this.clients.has(ws)) return;
    const state = this.clients.get(ws);
    if (state && !isLiveConnection(state.record)) return;
    // Writer gate: a trial / old holder / released API may keep read-only
    // subscriptions on established sockets, but business mutations are
    // rejected until this process is an active writer again.
    const readOnly =
      message.type === 'ping' ||
      message.type === 'pong' ||
      message.type === 'client_state' ||
      message.type === 'session_watch' ||
      message.type === 'session_state_watch' ||
      message.type === 'run_resync' ||
      message.type === 'run_resync_cancel';
    if (!readOnly) {
      const denied = writerGateDeniedCode();
      if (denied) {
        this.fail(ws, denied === 'api_draining' ? 'API 正在排空' : 'API 暂无写权限', {
          code: denied as unknown as ServerErrorCode,
        });
        return;
      }
    }
    switch (message.type) {
      case 'run_resync':
        this.handleRunResync(ws, message);
        return;
      case 'run_resync_cancel': {
        const resyncId = typeof message.resyncId === 'string' ? message.resyncId : '';
        if (!resyncId) return;
        const state = this.clients.get(ws);
        if (!state?.resyncs?.has(resyncId)) return;
        this.runManager.cancelRunResync(resyncId);
        return;
      }
      case 'ping':
        this.send(ws, { type: 'pong', t: message.t });
        return;
      case 'pong':
        return;
      case 'client_state': {
        const state = this.clients.get(ws);
        if (!state) return;
        const previousViewing = state.record.viewingSessionId;
        const previousVisible = state.record.visible;
        const previousViewingOnly = state.viewingOnly;
        const becameHidden = previousVisible && message.visible !== true;
        const becameVisible = !previousVisible && message.visible === true;
        const previousCapabilities = [...(state.capabilities ?? [])].sort().join(',');
        setConnectionVisible(state.record, message.visible === true);
        if (typeof message.focused === 'boolean') setConnectionFocused(state.record, message.focused);
        if (typeof message.viewingOnly === 'boolean') state.viewingOnly = message.viewingOnly;
        if (Array.isArray(message.capabilities)) {
          // The wire parser already whitelists capabilities; keep the direct
          // handler defensive so only capabilities this server implements
          // enter the negotiated set. Union with the upgrade-query declaration
          // so a later client_state cannot drop `frame_chunks`.
          const allowed = this.protocolV2 ? CLIENT_CAPABILITY_SET_V2 : CLIENT_CAPABILITY_SET;
          const negotiated = new Set(state.capabilities ?? []);
          for (const capability of message.capabilities) {
            if (typeof capability === 'string' && allowed.has(capability)) negotiated.add(capability);
          }
          state.capabilities = negotiated;
        }
        // Older clients send visibility only; they must not clear the session
        // another part of this page reported.
        if (typeof message.sessionId === 'string' && message.sessionId.length <= 200) {
          setConnectionViewing(state.record, message.sessionId);
        } else if (message.sessionId === null) {
          setConnectionViewing(state.record, null);
        }
        const viewing = state.record.viewingSessionId;
        const capabilities = [...(state.capabilities ?? [])].sort();
        if (
          state.record.visible !== previousVisible ||
          state.viewingOnly !== previousViewingOnly ||
          viewing !== previousViewing ||
          capabilities.join(',') !== previousCapabilities
        ) {
          this.wsLog(ws).debug('ws_subscription', {
            visible: state.record.visible,
            viewingOnly: state.viewingOnly,
            sessionId: viewing,
            previousSessionId: previousViewing,
            capabilities,
          });
        }
        // A client opting into scoped frames skipped the stream while it was
        // elsewhere (or while hidden); catch it up on the live runs of the
        // session it just opened.
        if (previousViewing && previousViewing !== viewing) {
          this.cancelViewingIfAlone(previousViewing);
        }
        if (state.viewingOnly && typeof viewing === 'string' && viewing !== previousViewing) {
          const runs = this.runManager.liveSnapshots(viewing, {
            replayBudgetBytes: this.snapshotBudgetBytes(),
          });
          if (runs.length > 0) this.send(ws, { type: 'run_snapshot', runs });
          const goalFrames = this.runManager.viewingGoalFrames?.(viewing) ?? [];
          for (const frame of goalFrames) this.send(ws, frame);
        }
        // The viewing session only drives active scheduling and connection
        // state now. Unread cancellation waits for a frame/ack/skip covering
        // the pending target to be delivered to a visible viewer.
        const viewingChanged = viewing !== previousViewing;
        if (viewingChanged) {
          state.viewedCoverage = undefined;
          if (state.watch) state.watch.lastViewingId = viewing;
        }
        const detailEpoch = currentDetailEpoch();
        if (state.viewedCoverage && detailEpoch && state.viewedCoverage.order.epoch !== detailEpoch) {
          state.viewedCoverage = undefined;
        }
        // Hidden connections stop being active watchers: cancel in-flight
        // confirmations and timers, then expose pending unread immediately if
        // this was the last visible watcher instead of waiting for the deadline.
        if (becameHidden) {
          state.viewedCoverage = undefined;
          if (state.watch) {
            const watch = state.watch;
            this.ensureWatchState(watch);
            watch.generation += 1;
            if (watch.flushTimer) {
              clearTimeout(watch.flushTimer);
              watch.flushTimer = null;
            }
            this.invalidateAllWatchInflight(watch);
            watch.pendingStates.clear();
            watch.sentStates.clear();
            this.reportIdleWatchers(watch.ids);
          }
          if (state.stateWatch) {
            const stateWatch = state.stateWatch;
            if (stateWatch.flushTimer) {
              clearTimeout(stateWatch.flushTimer);
              stateWatch.flushTimer = null;
            }
            stateWatch.generation += 1;
            stateWatch.pendingStates.clear();
            stateWatch.sentStates.clear();
          }
        }
        // Re-confirm with a fresh ack + current tail when a hidden page comes
        // back; the visibilitychange ordering may deliver session_watch first.
        if (becameVisible && state.watch) {
          this.confirmVisibleWatch(ws, state, state.watch);
        }
        if (becameVisible && state.stateWatch && state.stateWatch.ids.length > 0) {
          this.notifySessionStateChanged(state.stateWatch.ids);
        }
        if (viewingChanged && state.record.visible && state.watch && typeof viewing === 'string') {
          const watch = state.watch;
          this.ensureWatchState(watch);
          if (watch.ids.includes(viewing)) this.scheduleWatchFetch(ws, state, watch, viewing, 'active', true);
        }
        return;
      }
      case 'session_watch':
        this.handleSessionWatch(ws, message);
        return;
      case 'session_state_watch':
        this.handleSessionStateWatch(ws, message);
        return;
      case 'run':
        await this.startRun(ws, message).catch((error: unknown) => {
          this.fail(ws, errorMessage(error), {
            runId: message.runId,
            ...(typeof message.sessionId === 'string' ? { sessionId: message.sessionId } : {}),
          });
          this.logRejected(ws, 'run', 'run_start_failed', {
            runId: message.runId,
            sessionId: typeof message.sessionId === 'string' ? message.sessionId : undefined,
            detail: errorMessage(error),
          });
        });
        return;
      case 'permission_answer': {
        const ok = this.runManager.answerPermission(
          message.requestId,
          message.allow,
          message.remember === true,
          message.message,
          this.clients.get(ws)?.record.deviceId ?? null,
        );
        if (!ok) {
          this.fail(ws, '这条权限请求已失效', { requestId: message.requestId, code: 'permission_request_expired' });
          this.logRejected(ws, 'permission_answer', 'permission_request_expired', {
            requestId: message.requestId,
            detail: '这条权限请求已失效',
          });
        } else {
          this.logAction(ws, 'permission_answer', { requestId: message.requestId, allow: message.allow === true });
        }
        return;
      }
      case 'question_answer': {
        const ok = this.runManager.answerQuestion(
          message.requestId,
          message.answers,
          message.annotations,
          this.clients.get(ws)?.record.deviceId ?? null,
        );
        if (!ok) {
          this.fail(ws, '这个问题已失效', { requestId: message.requestId, code: 'question_expired' });
          this.logRejected(ws, 'question_answer', 'question_expired', {
            requestId: message.requestId,
            detail: '这个问题已失效',
          });
        } else {
          this.logAction(ws, 'question_answer', { requestId: message.requestId });
        }
        return;
      }
      case 'question_reject': {
        const ok = this.runManager.rejectQuestion(
          message.requestId,
          message.kind,
          message.answers,
          message.annotations,
          this.clients.get(ws)?.record.deviceId ?? null,
        );
        if (!ok) {
          this.fail(ws, '这个问题已失效', { requestId: message.requestId, code: 'question_expired' });
          this.logRejected(ws, 'question_reject', 'question_expired', {
            requestId: message.requestId,
            detail: '这个问题已失效',
          });
        } else {
          this.logAction(ws, 'question_reject', {
            requestId: message.requestId,
            kind: message.kind === 'chat' ? 'chat' : 'cancel',
          });
        }
        return;
      }
      case 'approval_answer': {
        const result = await this.runManager.answerApproval(
          message.approvalId,
          message.approved,
          message.message,
          message.optionId,
          this.clients.get(ws)?.record.deviceId ?? null,
        );
        if (!result.ok) {
          this.fail(ws, result.error, { requestId: message.approvalId, code: result.code });
          this.logRejected(ws, 'approval_answer', result.code, {
            requestId: message.approvalId,
            detail: result.error,
          });
        } else {
          this.logAction(ws, 'approval_answer', {
            requestId: message.approvalId,
            approved: message.approved === true,
          });
        }
        return;
      }
      case 'set_permission_mode': {
        if (!PERMISSION_MODES.has(message.permissionMode)) {
          this.fail(ws, '未知的权限模式', { runId: message.runId, code: 'permission_mode_unknown' });
          this.logRejected(ws, 'set_permission_mode', 'permission_mode_unknown', { runId: message.runId });
          return;
        }
        try {
          const result = await this.runManager.setPermissionMode(message.runId, message.permissionMode);
          if (!result.ok) {
            this.fail(ws, result.error, { runId: message.runId, code: result.code });
            this.logRejected(ws, 'set_permission_mode', result.code, {
              runId: message.runId,
              detail: result.error,
            });
          } else {
            this.logAction(ws, 'set_permission_mode', {
              runId: message.runId,
              permissionMode: message.permissionMode,
            });
          }
        } catch (error) {
          this.fail(ws, errorMessage(error), {
            runId: message.runId,
          });
          this.logRejected(ws, 'set_permission_mode', 'permission_mode_failed', {
            runId: message.runId,
            detail: errorMessage(error),
          });
        }
        return;
      }
      case 'set_session_mode': {
        if (typeof message.sessionId !== 'string' || !message.sessionId) {
          this.fail(ws, '会话不存在', { code: 'session_missing' });
          this.logRejected(ws, 'set_session_mode', 'session_missing', { detail: '会话不存在' });
          return;
        }
        if (!PERMISSION_MODES.has(message.permissionMode)) {
          this.fail(ws, '未知的权限模式', { sessionId: message.sessionId, code: 'permission_mode_unknown' });
          this.logRejected(ws, 'set_session_mode', 'permission_mode_unknown', {
            sessionId: message.sessionId,
          });
          return;
        }
        {
          const guard = await this.controlGuardForWrite(message.sessionId);
          if (!guard.ok) {
            this.fail(ws, guard.message, { sessionId: message.sessionId, code: guard.code });
            this.logRejected(ws, 'set_session_mode', guard.code, {
              sessionId: message.sessionId,
              detail: guard.message,
            });
            return;
          }
        }
        try {
          const result = await this.runManager.setSessionMode(message.sessionId, message.permissionMode);
          if (!result.ok) {
            this.fail(ws, result.error, { sessionId: message.sessionId, code: result.code });
            this.logRejected(ws, 'set_session_mode', result.code, {
              sessionId: message.sessionId,
              detail: result.error,
            });
            return;
          }
          this.logAction(ws, 'set_session_mode', {
            sessionId: message.sessionId,
            permissionMode: message.permissionMode,
          });
          this.notifySessionsChanged([message.sessionId]);
        } catch (error) {
          this.fail(ws, errorMessage(error), {
            sessionId: message.sessionId,
          });
          this.logRejected(ws, 'set_session_mode', 'session_mode_failed', {
            sessionId: message.sessionId,
            detail: errorMessage(error),
          });
        }
        return;
      }
      case 'exit_plan': {
        const sessionId = typeof message.sessionId === 'string' && message.sessionId ? message.sessionId : null;
        const runId = typeof message.runId === 'string' && message.runId ? message.runId : null;
        // Only a message naming the session is gated here; a runId-only
        // request keeps its original run_not_active behaviour when no local
        // run owns it.
        if (sessionId) {
          const guard = await this.controlGuardForWrite(sessionId);
          if (!guard.ok) {
            this.fail(ws, guard.message, {
              ...(runId ? { runId } : {}),
              sessionId,
              code: guard.code,
            });
            this.logRejected(ws, 'exit_plan', guard.code, {
              sessionId,
              runId: runId ?? undefined,
              detail: guard.message,
            });
            return;
          }
        }
        try {
          const result = await this.runManager.exitPlan(sessionId, runId);
          if (!result.ok) {
            this.fail(ws, result.error, {
              ...(runId ? { runId } : {}),
              ...(sessionId ? { sessionId } : {}),
              code: result.code,
            });
            this.logRejected(ws, 'exit_plan', result.code, {
              sessionId: sessionId ?? undefined,
              runId: runId ?? undefined,
              detail: result.error,
            });
            return;
          }
          this.logAction(ws, 'exit_plan', {
            ...(sessionId ? { sessionId } : {}),
            ...(runId ? { runId } : {}),
          });
          const changed = sessionId ?? (runId ? this.runManager.sessionForRun(runId) : null);
          if (changed) this.notifySessionsChanged([changed]);
        } catch (error) {
          this.fail(ws, errorMessage(error), {
            ...(runId ? { runId } : {}),
            ...(sessionId ? { sessionId } : {}),
          });
          this.logRejected(ws, 'exit_plan', 'exit_plan_failed', {
            sessionId: sessionId ?? undefined,
            runId: runId ?? undefined,
            detail: errorMessage(error),
          });
        }
        return;
      }
      case 'set_model': {
        if (typeof message.model !== 'string' || !message.model) {
          this.fail(ws, '模型不能为空', { runId: message.runId, code: 'model_required' });
          this.logRejected(ws, 'set_model', 'model_required', {
            runId: message.runId,
            detail: '模型不能为空',
          });
          return;
        }
        try {
          const ok = await this.runManager.setModel(message.runId, message.model);
          if (!ok) {
            this.fail(ws, '运行已结束，无法切换模型', { runId: message.runId, code: 'run_not_active' });
            this.logRejected(ws, 'set_model', 'run_not_active', {
              runId: message.runId,
              detail: '运行已结束，无法切换模型',
            });
            return;
          }
          const sessionId = this.runManager.sessionForRun(message.runId);
          this.logAction(ws, 'set_model', {
            runId: message.runId,
            model: message.model.slice(0, 80),
            ...(sessionId ? { sessionId } : {}),
          });
          if (sessionId) {
            void setSessionModel(sessionId, message.model).catch((error) => {
              console.warn('[state] 保存会话模型失败', error);
            });
            this.notifySessionsChanged([sessionId]);
          }
        } catch (error) {
          this.fail(ws, errorMessage(error), {
            runId: message.runId,
          });
          this.logRejected(ws, 'set_model', 'set_model_failed', {
            runId: message.runId,
            detail: errorMessage(error),
          });
        }
        return;
      }
      case 'set_effort': {
        const runBackend = this.runManager.runBackend(message.runId);
        if (
          message.effort !== null &&
          (!isEffortLevel(message.effort) ||
            (runBackend !== null && !effortAllowedForBackend(runBackend, message.effort)))
        ) {
          this.fail(ws, '未知的推理等级', { runId: message.runId, code: 'effort_level_unknown' });
          this.logRejected(ws, 'set_effort', 'effort_level_unknown', {
            runId: message.runId,
            detail: '未知的推理等级',
          });
          return;
        }
        try {
          const ok = await this.runManager.setEffort(message.runId, message.effort);
          if (!ok) {
            this.fail(ws, '运行已结束，无法切换推理等级', {
              runId: message.runId,
              code: 'run_not_active',
            });
            this.logRejected(ws, 'set_effort', 'run_not_active', {
              runId: message.runId,
              detail: '运行已结束，无法切换推理等级',
            });
            return;
          }
          this.logAction(ws, 'set_effort', {
            runId: message.runId,
            effort: message.effort,
          });
          // RunManager persists preferred/applied through onEffortChanged and
          // notifies the read model; a second write here would race that one.
        } catch (error) {
          this.fail(ws, errorMessage(error), {
            runId: message.runId,
            code: 'effort_state_unknown',
          });
          this.logRejected(ws, 'set_effort', 'effort_state_unknown', {
            runId: message.runId,
            detail: errorMessage(error),
          });
        }
        return;
      }
      case 'set_fast_mode': {
        try {
          const ok = await this.runManager.setFastMode(message.runId, message.fastMode);
          if (!ok) {
            this.fail(ws, '运行已结束，无法切换快速模式', { runId: message.runId, code: 'run_not_active' });
            this.logRejected(ws, 'set_fast_mode', 'run_not_active', {
              runId: message.runId,
              detail: '运行已结束，无法切换快速模式',
            });
            return;
          }
          this.logAction(ws, 'set_fast_mode', {
            runId: message.runId,
            fastMode: message.fastMode,
          });
        } catch (error) {
          this.fail(ws, errorMessage(error), {
            runId: message.runId,
            code: 'fast_mode_state_unknown',
          });
          this.logRejected(ws, 'set_fast_mode', 'fast_mode_state_unknown', {
            runId: message.runId,
            detail: errorMessage(error),
          });
        }
        return;
      }
      case 'set_ultracode': {
        try {
          const ok = await this.runManager.setUltracode(message.runId, message.ultracode);
          if (!ok) {
            this.fail(ws, '运行已结束，无法切换 Ultracode', { runId: message.runId, code: 'run_not_active' });
            this.logRejected(ws, 'set_ultracode', 'run_not_active', {
              runId: message.runId,
              detail: '运行已结束，无法切换 Ultracode',
            });
            return;
          }
          this.logAction(ws, 'set_ultracode', {
            runId: message.runId,
            ultracode: message.ultracode,
          });
        } catch (error) {
          this.fail(ws, errorMessage(error), {
            runId: message.runId,
            code: 'ultracode_state_unknown',
          });
          this.logRejected(ws, 'set_ultracode', 'ultracode_state_unknown', {
            runId: message.runId,
            detail: errorMessage(error),
          });
        }
        return;
      }
      case 'refresh_capabilities': {
        const cwd = await registeredProjectPathAsync(message.cwd, () => this.transcript.knownProjectPaths());
        if (!cwd) {
          this.fail(ws, '请选择一个已添加的项目', { code: 'project_required' });
          return;
        }
        try {
          const refreshed = await this.runManager.refreshCapabilities(cwd, message.runId);
          if (!refreshed) {
            const backend = message.backend ?? 'claude-code';
            const cached = getCapabilities(cwd, backend);
            this.send(ws, { type: 'models_update', backend, cwd, models: cached.models });
            this.send(ws, { type: 'commands_update', backend, cwd, commands: cached.commands });
            if (cached.models.length === 0) {
              this.fail(ws, '需要先发送一轮消息才能获取模型列表', { code: 'models_need_turn' });
            }
          }
        } catch (error) {
          this.fail(ws, errorMessage(error));
        }
        return;
      }
      case 'side_question': {
        // A live run or Hermit's origin record can own the id before the
        // transcript is readable; its directory is what the side question has
        // to run beside.
        const sessionPath = this.sessionDirectory(message.sessionId);
        if (!sessionPath) {
          this.fail(ws, '会话不存在', { requestId: message.requestId, code: 'session_missing' });
          this.logRejected(ws, 'side_question', 'session_missing', {
            requestId: message.requestId,
            sessionId: message.sessionId,
            detail: '会话不存在',
          });
          return;
        }
        // Side questions resume the session through the Claude SDK. A session
        // whose runtime does not declare that capability must be told here,
        // not by a driver failure after the panel already started spinning.
        const sideBackend =
          this.runManager.sessionBackend(message.sessionId) ?? backendOfSession(message.sessionId) ?? 'claude-code';
        if (!supportsFeature(sideBackend, 'sideQuestion')) {
          this.broadcast({
            type: 'side_done',
            requestId: message.requestId,
            sessionId: message.sessionId,
            error: '这个运行时不支持侧边提问',
            code: 'side_question_unsupported',
          });
          this.logRejected(ws, 'side_question', 'side_question_unsupported', {
            requestId: message.requestId,
            sessionId: message.sessionId,
            detail: '这个运行时不支持侧边提问',
          });
          return;
        }
        const cwd = await registeredProjectPathAsync(sessionPath || message.cwd, () =>
          this.transcript.knownProjectPaths(),
        );
        if (!cwd) {
          this.fail(ws, '会话所属项目不在列表中', {
            requestId: message.requestId,
            code: 'session_project_missing',
          });
          this.logRejected(ws, 'side_question', 'session_project_missing', {
            requestId: message.requestId,
            sessionId: message.sessionId,
            detail: '会话所属项目不在列表中',
          });
          return;
        }
        if (!message.text.trim()) {
          this.fail(ws, '问题不能为空', { requestId: message.requestId, code: 'question_required' });
          this.logRejected(ws, 'side_question', 'question_required', {
            requestId: message.requestId,
            sessionId: message.sessionId,
            detail: '问题不能为空',
          });
          return;
        }
        {
          const guard = await this.controlGuardForWrite(message.sessionId);
          if (!guard.ok) {
            this.broadcast({
              type: 'side_done',
              requestId: message.requestId,
              sessionId: message.sessionId,
              error: guard.message,
              code: guard.code,
            });
            this.logRejected(ws, 'side_question', guard.code, {
              requestId: message.requestId,
              sessionId: message.sessionId,
              detail: guard.message,
            });
            return;
          }
        }
        let prompt: ReturnType<typeof this.prompts.bindingForRun>['resolved'];
        try {
          prompt = this.prompts.bindingForRun({ sessionId: message.sessionId, backend: sideBackend }).resolved;
        } catch (error) {
          // The client already added the optimistic side-chat entry when it
          // sent this request. Only `side_done` clears its pending state, so a
          // bare error frame would leave the panel spinning forever.
          const messageText = error instanceof Error ? error.message : '系统提示词不可用';
          const code = error instanceof PromptStoreError ? error.code : 'system_prompt_unknown';
          this.broadcast({
            type: 'side_done',
            requestId: message.requestId,
            sessionId: message.sessionId,
            error: messageText,
            code,
            detail: messageText,
          });
          this.logRejected(ws, 'side_question', code, {
            requestId: message.requestId,
            sessionId: message.sessionId,
            detail: messageText,
          });
          return;
        }
        this.logAction(ws, 'side_question', {
          sessionId: message.sessionId,
          requestId: message.requestId,
        });
        void this.sideQuestions
          .ask(
            {
              requestId: message.requestId,
              sessionId: message.sessionId,
              cwd: sessionPath || cwd,
              text: message.text.trim(),
              prompt,
            },
            (payload) => this.broadcast(payload),
            () => this.runManager.isRunning(message.sessionId),
          )
          .catch(() => {
            /* ask reports its own failures through side_done */
          })
          .finally(() => {
            // A queued message may have been held back by this side question;
            // the side writer is gone now, so let the queue run. The hub is
            // closed during shutdown, when starting new work is wrong.
            if (!this.closed) this.runManager.flushLocalQueuesAfterSideQuestion(message.sessionId);
          });
        return;
      }
      case 'abort': {
        const record = this.clients.get(ws)?.record;
        const actor = record ? connectionOrigin(record) : undefined;
        if (
          !this.runManager.abort(message.runId, {
            hard: message.hard === true,
            reason: 'client',
            ...(actor ? { actor } : {}),
          })
        ) {
          this.fail(ws, '运行已结束', { runId: message.runId, code: 'run_not_active' });
          this.logRejected(ws, 'abort', 'run_not_active', {
            runId: message.runId,
            detail: '运行已结束',
          });
        } else {
          this.logAction(ws, 'abort', { runId: message.runId, hard: message.hard === true });
        }
        return;
      }
      case 'stop_task': {
        const taskId = typeof message.taskId === 'string' ? message.taskId.trim() : '';
        if (!taskId) {
          this.fail(ws, '无效的任务 id', { runId: message.runId, code: 'task_id_invalid' });
          this.logRejected(ws, 'stop_task', 'task_id_invalid', {
            runId: message.runId,
            detail: '无效的任务 id',
          });
          return;
        }
        try {
          const outcome = await this.runManager.stopTask(message.runId, taskId);
          if (outcome === 'gone') {
            this.fail(ws, '这个任务已经结束', { runId: message.runId, code: 'task_ended' });
            this.logRejected(ws, 'stop_task', 'task_ended', {
              runId: message.runId,
              detail: '这个任务已经结束',
            });
          } else if (outcome === 'unsupported') {
            this.fail(ws, '这个运行时不能停止这个任务', {
              runId: message.runId,
              code: 'task_stop_unsupported',
            });
            this.logRejected(ws, 'stop_task', 'task_stop_unsupported', {
              runId: message.runId,
              detail: '这个运行时不能停止这个任务',
            });
          } else {
            this.logAction(ws, 'stop_task', { runId: message.runId, taskId: taskId.slice(0, 80) });
          }
        } catch (error) {
          const detail = error instanceof Error ? error.message : '停止任务失败';
          this.fail(ws, detail, {
            runId: message.runId,
            code: 'task_stop_failed',
          });
          this.logRejected(ws, 'stop_task', 'task_stop_failed', {
            runId: message.runId,
            detail,
          });
        }
        return;
      }
      case 'interject': {
        const requestedRunId = typeof message.runId === 'string' && message.runId ? message.runId : undefined;
        const requestedItemId = typeof message.clientId === 'string' && message.clientId ? message.clientId : undefined;
        const ack = (extra: {
          itemId?: string;
          runId?: string;
          sessionId?: string;
          error?: string;
          code?: ServerErrorCode;
          detail?: string;
        }) => {
          if (extra.error !== undefined) {
            this.logRejected(ws, 'interject', extra.code ?? 'interject_failed', {
              sessionId: extra.sessionId ?? (typeof message.sessionId === 'string' ? message.sessionId : undefined),
              runId: requestedRunId,
              itemId: requestedItemId,
              detail: extra.detail ?? extra.error,
            });
          }
          this.send(ws, { type: 'queue_ack', clientId: message.clientId, ...extra });
        };
        const sessionId = typeof message.sessionId === 'string' && message.sessionId ? message.sessionId : null;
        // The transcript can lag behind the id a live run or Hermit's origin
        // record already owns; their directory stands in for the transcript's.
        const sessionPath = sessionId ? this.sessionDirectory(sessionId) : null;
        if (sessionId && !sessionPath) {
          ack({ error: '会话不存在', code: 'session_missing' });
          return;
        }
        // A session owns its directory: the next turn runs where the transcript
        // was written, whatever cwd this client happens to be showing. Only a
        // draft, which has no transcript yet, chooses its project here.
        const cwd = await registeredProjectPathAsync(sessionPath ?? message.cwd, () =>
          this.transcript.knownProjectPaths(),
        );
        if (!cwd) {
          ack({
            error: sessionId ? '会话所属项目不在列表中' : '请选择一个已添加的项目',
            code: sessionId ? 'session_project_missing' : 'project_required',
          });
          return;
        }
        if (!PERMISSION_MODES.has(message.permissionMode)) {
          ack({ error: '未知的权限模式', code: 'permission_mode_unknown' });
          return;
        }
        if (message.effort !== undefined && message.effort !== null && !isEffortLevel(message.effort)) {
          ack({ error: '推理等级无效', code: 'effort_level_unknown' });
          return;
        }
        const requested = Array.isArray(message.images) ? message.images : [];
        if (requested.length > 10) {
          ack({ error: '一次最多附带 10 张图片', code: 'attachments_limit' });
          return;
        }
        const images: ImageRef[] = [];
        for (const id of [...new Set(requested)]) {
          if (typeof id !== 'string') {
            ack({ error: '无效的图片引用', code: 'attachment_ref_invalid' });
            return;
          }
          const image = await attachmentByIdAsync(id);
          if (!image) {
            ack({ error: '图片附件不存在，请重新上传', code: 'attachment_missing' });
            return;
          }
          images.push(image);
        }
        if (!message.text.trim() && images.length === 0) {
          ack({ error: '消息不能为空', code: 'message_required' });
          return;
        }
        if (sessionId) {
          const guard = await this.controlGuardForWrite(sessionId);
          if (!guard.ok) {
            ack({ error: guard.message, code: guard.code, sessionId });
            return;
          }
        }
        const runId = typeof message.runId === 'string' && message.runId ? message.runId : null;
        // A draft has no session id to match the viewing filter, so its new run
        // must be owned before the manager can emit its first frame. The id is
        // only kept when interject reports it as the run it actually started.
        const newRunId = sessionId ? null : randomUUID();
        if (newRunId) this.ownRun(ws, newRunId);
        const interjectRecord = this.clients.get(ws)?.record;
        const result = await this.runManager.interject({
          ...(typeof message.clientId === 'string' && message.clientId ? { clientId: message.clientId } : {}),
          sessionId,
          ...(runId ? { runId } : {}),
          ...(newRunId ? { newRunId } : {}),
          cwd,
          text: message.text,
          ...(Array.isArray(message.parts) && message.parts.length > 0 ? { parts: message.parts } : {}),
          images,
          permissionMode: message.permissionMode,
          ...(message.planBaseMode !== undefined ? { planBaseMode: message.planBaseMode } : {}),
          ...(typeof message.model === 'string' && message.model.trim() ? { model: message.model.trim() } : {}),
          ...(message.effort !== undefined ? { effort: message.effort } : {}),
          ...(message.fastMode !== undefined ? { fastMode: message.fastMode } : {}),
          ...(message.ultracode !== undefined ? { ultracode: message.ultracode } : {}),
          ...(!sessionId && typeof message.systemPromptId === 'string' && message.systemPromptId
            ? { systemPromptId: message.systemPromptId }
            : {}),
          mode: message.mode === 'queue' ? 'queue' : 'now',
          deviceId: interjectRecord?.deviceId ?? null,
          ...(interjectRecord ? { origin: connectionOrigin(interjectRecord) } : {}),
        });
        if (!result.ok) {
          if (newRunId) this.clients.get(ws)?.ownedRuns?.delete(newRunId);
          ack({
            error: result.error,
            code: result.code,
            ...(sessionId ? { sessionId } : {}),
            ...(result.code === 'queue_start_failed' ? { detail: result.error } : {}),
          });
        } else {
          const queueMode = message.mode === 'queue';
          const startedOwn = Boolean(newRunId) && result.runId === newRunId;
          // A queued draft item keeps the preallocated id for its connection
          // until it eventually starts a run; only a steer into another run
          // releases the reservation now. A queue submission can dispatch an
          // earlier item that has its own id, which is not this request's run.
          if (newRunId && result.runId && result.runId !== newRunId && !queueMode) {
            this.clients.get(ws)?.ownedRuns?.delete(newRunId);
          }
          // Only the run the manager reports is real: the client-supplied
          // `message.runId` names the target it asked for, which may have been
          // overridden by the session or have expired; owning it could expose
          // an unrelated live run.
          if (result.runId && (!queueMode || !newRunId || startedOwn)) {
            const runSession = sessionId === null ? null : this.runManager.sessionForRun(result.runId);
            if (sessionId === null || runSession === sessionId) this.ownRun(ws, result.runId);
          }
          this.logAction(ws, 'interject', {
            ...(sessionId ? { sessionId } : {}),
            ...((runId ?? result.runId) ? { runId: runId ?? result.runId } : {}),
            ...(requestedItemId ? { itemId: requestedItemId } : {}),
            mode: queueMode ? 'queue' : 'now',
            startedRun: Boolean(result.runId),
          });
          ack({
            ...(result.itemId ? { itemId: result.itemId } : {}),
            ...(result.runId ? { runId: result.runId } : {}),
          });
        }
        return;
      }
      case 'queue_edit': {
        if (!message.text.trim()) {
          this.fail(ws, '排队消息不能为空', { code: 'queued_message_required' });
          this.logRejected(ws, 'queue_edit', 'queued_message_required', {
            sessionId: message.sessionId ?? undefined,
            runId: message.runId ?? undefined,
            itemId: message.itemId,
            detail: '排队消息不能为空',
          });
          return;
        }
        if (!this.runManager.queueEdit(message.sessionId, message.runId ?? null, message.itemId, message.text)) {
          this.fail(ws, '这条排队消息已失效', { code: 'queued_message_expired' });
          this.logRejected(ws, 'queue_edit', 'queued_message_expired', {
            sessionId: message.sessionId ?? undefined,
            runId: message.runId ?? undefined,
            itemId: message.itemId,
            detail: '这条排队消息已失效',
          });
        } else {
          this.logAction(ws, 'queue_edit', {
            sessionId: message.sessionId,
            runId: message.runId ?? undefined,
            itemId: message.itemId,
          });
        }
        return;
      }
      case 'queue_remove': {
        if (!this.runManager.queueRemove(message.sessionId, message.runId ?? null, message.itemId)) {
          this.fail(ws, '这条排队消息已失效', { code: 'queued_message_expired' });
          this.logRejected(ws, 'queue_remove', 'queued_message_expired', {
            sessionId: message.sessionId ?? undefined,
            runId: message.runId ?? undefined,
            itemId: message.itemId,
            detail: '这条排队消息已失效',
          });
        } else {
          this.logAction(ws, 'queue_remove', {
            sessionId: message.sessionId,
            runId: message.runId ?? undefined,
            itemId: message.itemId,
          });
        }
        return;
      }
      case 'queue_send_now': {
        const guardSession = message.sessionId ?? (message.runId ? this.runManager.sessionForRun(message.runId) : null);
        if (guardSession) {
          const guard = await this.controlGuardForWrite(guardSession);
          if (!guard.ok) {
            this.fail(ws, guard.message, {
              ...(message.sessionId ? { sessionId: message.sessionId } : {}),
              code: guard.code,
            });
            this.logRejected(ws, 'queue_send_now', guard.code, {
              sessionId: message.sessionId ?? undefined,
              runId: message.runId ?? undefined,
              itemId: message.itemId,
              detail: guard.message,
            });
            return;
          }
        }
        const sent = await this.runManager.queueSendNow(message.sessionId, message.runId ?? null, message.itemId);
        if (!sent.ok) {
          this.fail(ws, sent.error, {
            code: sent.code,
            ...(message.sessionId ? { sessionId: message.sessionId } : {}),
            ...(sent.code === 'queue_start_failed' || sent.code.startsWith('system_prompt_')
              ? { detail: sent.error }
              : {}),
          });
          this.logRejected(ws, 'queue_send_now', sent.code, {
            sessionId: message.sessionId ?? undefined,
            runId: message.runId ?? undefined,
            itemId: message.itemId,
            detail: sent.error,
          });
        } else {
          this.logAction(ws, 'queue_send_now', {
            sessionId: message.sessionId,
            runId: message.runId ?? undefined,
            itemId: message.itemId,
            startedRunId: sent.runId,
          });
          if (sent.runId) {
            const runSession = message.sessionId ? this.runManager.sessionForRun(sent.runId) : null;
            if (message.sessionId && runSession === message.sessionId) this.ownRun(ws, sent.runId);
            else if (!message.sessionId) this.ownRun(ws, sent.runId);
          }
        }
        return;
      }
      case 'queue_resume': {
        const guardSession = message.sessionId ?? (message.runId ? this.runManager.sessionForRun(message.runId) : null);
        if (guardSession) {
          const guard = await this.controlGuardForWrite(guardSession);
          if (!guard.ok) {
            this.fail(ws, guard.message, {
              ...(message.sessionId ? { sessionId: message.sessionId } : {}),
              ...(message.runId ? { runId: message.runId } : {}),
              code: guard.code,
            });
            this.logRejected(ws, 'queue_resume', guard.code, {
              sessionId: message.sessionId ?? undefined,
              runId: message.runId ?? undefined,
              detail: guard.message,
            });
            return;
          }
        }
        await this.runManager.queueResume(message.sessionId, message.runId ?? null);
        this.logAction(ws, 'queue_resume', {
          sessionId: message.sessionId,
          runId: message.runId ?? undefined,
        });
        return;
      }
      case 'queue_clear': {
        this.runManager.queueClear(message.sessionId, message.runId ?? null);
        this.logAction(ws, 'queue_clear', {
          sessionId: message.sessionId,
          runId: message.runId ?? undefined,
        });
        return;
      }
      default:
        return;
    }
  }

  private async startRun(ws: WebSocket, message: Extract<ClientMsg, { type: 'run' }>): Promise<void> {
    if (typeof message.runId !== 'string' || !message.runId || message.runId.length > 120) {
      this.fail(ws, '无效的运行 id', { code: 'run_id_invalid' });
      this.logRejected(ws, 'run', 'run_id_invalid', {
        runId: typeof message.runId === 'string' ? message.runId : undefined,
        sessionId: typeof message.sessionId === 'string' ? message.sessionId : undefined,
        detail: '无效的运行 id',
      });
      return;
    }
    const text = typeof message.text === 'string' ? message.text : '';
    const sessionId = typeof message.sessionId === 'string' && message.sessionId ? message.sessionId : null;
    // The CLI announces the id at init and writes the transcript at prompt
    // delivery. A client that already adopted the id can send in between; the
    // live run or Hermit's origin record still owns the directory, so the
    // message is not for a missing session.
    if (sessionId && this.runManager.isRelocating(sessionId)) {
      this.reject(ws, '会话正在移动，请稍后再试', message.runId, 'session_relocating', sessionId);
      return;
    }
    const sessionPath = sessionId ? this.sessionDirectory(sessionId) : null;
    if (sessionId && !sessionPath) {
      this.reject(ws, '会话不存在', message.runId, 'session_missing', sessionId);
      return;
    }
    // A session owns its directory: resuming runs where the transcript was
    // written, whatever cwd this client happens to be showing. A draft has no
    // transcript yet, so it names its project here.
    let cwd = await registeredProjectPathAsync(sessionPath ?? message.cwd, () => this.transcript.knownProjectPaths());
    if (!cwd) {
      this.reject(
        ws,
        sessionId ? '会话所属项目不在列表中' : '请选择一个已添加的项目',
        message.runId,
        sessionId ? 'session_project_missing' : 'project_required',
        sessionId ?? undefined,
      );
      return;
    }
    if (!PERMISSION_MODES.has(message.permissionMode)) {
      this.reject(ws, '未知的权限模式', message.runId, 'permission_mode_unknown', sessionId ?? undefined);
      return;
    }
    // A runtime that has no such mode must not silently run with different
    // semantics: the composer only offers a backend's own modes, and a stale
    // client that still sends another is told so.
    let backend = sessionId
      ? (this.runManager.sessionBackend(sessionId) ?? backendOfSession(sessionId) ?? 'claude-code')
      : (message.backend ?? 'claude-code');
    if (!permissionModesFor(backend).includes(message.permissionMode)) {
      this.reject(ws, '这个运行时不支持该权限模式', message.runId, 'permission_mode_unknown', sessionId ?? undefined);
      return;
    }

    const images: ImageRef[] = [];
    const requested = Array.isArray(message.images) ? message.images : [];
    if (requested.length > 10) {
      this.reject(ws, '一次最多附带 10 张图片', message.runId, 'attachments_limit', sessionId ?? undefined);
      return;
    }
    for (const id of [...new Set(requested)]) {
      if (typeof id !== 'string') {
        this.reject(ws, '无效的图片引用', message.runId, 'attachment_ref_invalid', sessionId ?? undefined);
        return;
      }
      const image = await attachmentByIdAsync(id);
      if (!image) {
        this.reject(ws, '图片附件不存在，请重新上传', message.runId, 'attachment_missing', sessionId ?? undefined);
        return;
      }
      images.push(image);
    }

    if (!text.trim() && images.length === 0) {
      this.reject(ws, '消息不能为空', message.runId, 'message_required', sessionId ?? undefined);
      return;
    }

    if (sessionId) {
      const guard = await this.controlGuardForWrite(sessionId);
      if (!guard.ok) {
        this.reject(ws, guard.message, message.runId, guard.code, sessionId ?? undefined);
        return;
      }
    }

    const model = typeof message.model === 'string' && message.model.trim() ? message.model.trim() : undefined;
    if (message.effort !== undefined && message.effort !== null && !isEffortLevel(message.effort)) {
      this.reject(ws, '推理等级无效', message.runId, 'effort_level_unknown', sessionId ?? undefined);
      return;
    }

    const clientState = this.clients.get(ws);
    const alreadyOwned = clientState?.ownedRuns?.has(message.runId) ?? false;
    // On a projection miss, await the worker metadata job before the run's
    // permission/mode decision. A live path avoids the worker entirely.
    if (sessionId && typeof this.runManager.ensureSessionMeta === 'function') {
      await this.runManager.ensureSessionMeta(sessionId);
    }
    // Re-validate every decision that the metadata await may have raced:
    // connection state, session directory, backend/permission modes and an
    // external holder that appeared while metadata refreshed.
    const liveState = this.clients.get(ws);
    if (!liveState || !isLiveConnection(liveState.record)) return;
    if (sessionId) {
      const freshPath = this.sessionDirectory(sessionId);
      if (!freshPath) {
        this.reject(ws, '会话不存在', message.runId, 'session_missing', sessionId);
        return;
      }
      const freshCwd = await registeredProjectPathAsync(freshPath, () => this.transcript.knownProjectPaths());
      if (!freshCwd) {
        this.reject(ws, '会话所属项目不在列表中', message.runId, 'session_project_missing', sessionId);
        return;
      }
      cwd = freshCwd;
      const freshBackend = this.runManager.sessionBackend(sessionId) ?? backendOfSession(sessionId) ?? 'claude-code';
      if (!permissionModesFor(freshBackend).includes(message.permissionMode)) {
        this.reject(ws, '这个运行时不支持该权限模式', message.runId, 'permission_mode_unknown', sessionId ?? undefined);
        return;
      }
      backend = freshBackend;
      const guard = await this.controlGuardForWrite(sessionId);
      if (!guard.ok) {
        this.reject(ws, guard.message, message.runId, guard.code, sessionId ?? undefined);
        return;
      }
    } else {
      const freshCwd = await registeredProjectPathAsync(message.cwd, () => this.transcript.knownProjectPaths());
      if (!freshCwd) {
        this.reject(ws, '请选择一个已添加的项目', message.runId, 'project_required');
        return;
      }
      cwd = freshCwd;
    }
    // The first run events are broadcast during `start`; the creating
    // connection must be recognized as their owner before that happens.
    this.ownRun(ws, message.runId);
    let result: ReturnType<RunManager['start']>;
    try {
      result = this.runManager.start({
        runId: message.runId,
        sessionId,
        ...(message.backend === 'codex' || message.backend === 'claude-code' ? { backend: message.backend } : {}),
        cwd,
        text,
        ...(Array.isArray(message.parts) && message.parts.length > 0 ? { parts: message.parts } : {}),
        permissionMode: message.permissionMode,
        ...(message.planBaseMode !== undefined ? { planBaseMode: message.planBaseMode } : {}),
        images,
        ...(typeof message.uuid === 'string' && message.uuid ? { turnUuid: message.uuid } : {}),
        ...(model ? { model } : {}),
        ...(message.effort !== undefined ? { effort: message.effort } : {}),
        ...(message.fastMode !== undefined ? { fastMode: message.fastMode } : {}),
        ...(message.ultracode !== undefined ? { ultracode: message.ultracode } : {}),
        ...(typeof message.systemPromptId === 'string' && message.systemPromptId
          ? { systemPromptId: message.systemPromptId }
          : {}),
        ...(typeof message.resumeSessionAt === 'string' && message.resumeSessionAt
          ? { resumeSessionAt: message.resumeSessionAt }
          : {}),
        ...(typeof message.editFrom === 'string' &&
        message.editFrom &&
        typeof message.resumeSessionAt === 'string' &&
        message.resumeSessionAt
          ? {
              editFrom: message.editFrom,
              ...(typeof message.editFromAt === 'string' && message.editFromAt
                ? { editFromAt: message.editFromAt }
                : {}),
            }
          : {}),
        deviceId: this.clients.get(ws)?.record.deviceId ?? null,
        ...(liveState ? { origin: connectionOrigin(liveState.record) } : {}),
      });
    } catch (error) {
      if (!alreadyOwned) this.clients.get(ws)?.ownedRuns?.delete(message.runId);
      this.reject(ws, errorMessage(error), message.runId, undefined, sessionId ?? undefined);
      return;
    }
    if (!result.ok) {
      if (!alreadyOwned) this.clients.get(ws)?.ownedRuns?.delete(message.runId);
      this.reject(ws, result.error, message.runId, result.code, sessionId ?? undefined);
      return;
    }
    this.ownRun(ws, message.runId);

    // A brand-new run's cwd may not have been queried before; seed the
    // per-project capabilities so model/command pickers have something.
    const cached = getCapabilities(cwd, backend);
    if (cached.models.length > 0 || cached.commands.length > 0) {
      this.send(ws, {
        type: 'models_update',
        backend,
        cwd,
        models: cached.models,
      });
      this.send(ws, {
        type: 'commands_update',
        backend,
        cwd,
        commands: cached.commands,
      });
    }
  }
}
