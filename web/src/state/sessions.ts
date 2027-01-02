import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type {
  AccountPreferences,
  AgentBackend,
  ConfigRecoveryInfo,
  DeviceDefaults,
  GoalState,
  Item,
  Preferences,
  ProjectInfo,
  SessionActivity,
  SessionControl,
  SessionDetail,
  SessionOutlinePage,
  SessionSummary,
  ContentOrder,
  Order,
  BoundedDetail,
} from '@hermit/protocol';
import { compareOrder, SESSION_STATE_WATCH_MAX } from '@hermit/protocol';
import { api, ApiError, RequestTimeoutError, UnauthorizedError } from '../api';
import type { ConnectionStatus } from '../connectionController';
import {
  ReconcileCoordinator,
  classifyRequestFailure,
  planReconcileScopes,
  type FailureClassification,
  type ReconcileHandler,
  type ReconcileReason,
  type ReconcileScope,
} from './connectionRecovery';
import { logClientEvent } from '../diagnostics/clientLog';
import { adoptServerDefaults, isDeviceDisplayReady, subscribeDevicePrefs } from '../prefs/store';
import { isPhoneLayout } from '../utils/media';
import { mergePartialProjects } from '../utils/projectPaths';
import { paintCachedTranscript } from './cachePaint';
import { runDetailFlight, type DetailFlight } from './detail-flight';
import { helloNeedsListRefresh } from './helloRefresh';
import { isPageHidden } from './pageVisibility';
import {
  applyDynamicObservation,
  isIncompleteDetailBlocked,
  planVersionedLoadFull,
  planVersionedReload,
  TailMetadataGate,
} from './sessionObservation';
import { useClientStores } from './clientStoreProvider';
import {
  MEMORY_ROWS,
  MEMORY_SESSIONS,
  OUTLINE_CACHE_BYTES,
  OUTLINE_CACHE_ENTRIES,
  RESTORE_MAX_PAGES,
  RESTORE_MAX_ROWS,
  WINDOW_ROWS,
  evictWeighted,
  totalWeight,
} from './memoryBudget';
import {
  OUTLINE_PAGE_LIMIT,
  appendOutlineOlderPage,
  applyOutlineLatestPage,
  emptyOutlineState,
  finalizeOutlineFill,
  outlineAutoShouldContinue,
  outlineStateBytes,
  settleExplicitOutlinePage,
  type OutlineClientState,
} from './outline';
import { descFromItem, lastServerDesc, type RowDesc } from './rowDesc';
import type { TranscriptMeta, TranscriptStructure } from './transcriptStore';
import {
  foldLocalNotices,
  mergeForwardPage,
  mergeOlderPage,
  mergeTailWindowResult,
  sameLoadedWindow,
  selectTailMergeBase,
  slideOlderWindow,
  tailGapReason,
  tailReplacementInvalidatesHistory,
  trimOldestWindow,
  trimTailWindow,
} from './transcriptPage';
import {
  applyHistoryCancelReason,
  loadHistoryToTarget,
  windowContainsTarget,
  type HistoryCancelReason,
  type HistoryLoadOutcome,
} from './historyLoad';
import {
  applyServerFullList,
  applySessionPatch,
  isStaleRevision,
  keepStickyOverlays,
  mergeLocalPatchOverlay,
  mergeLocalReplaceOverlay,
  nextAppliedRevision,
  pruneConfirmedOverlays,
  resolveServerDelta,
} from './sessionListSync';
import type { PreferenceSource } from './preferenceOrder';
import { PreferenceSync, type PreferenceWriteOptions, type PreferenceWriteResult } from './preferenceSync';
import {
  OptimisticSessionQueue,
  type EnqueueSessionMutation,
  type OptimisticSessionHost,
  type SessionMutationKind,
  type SessionMutationResult,
} from './optimisticSessionMutations';
import { sameValue } from './clientStore';
import { sameActivityValue } from './sessionStore';
import {
  deleteCachedTranscript,
  hasCachedList,
  readCachedList,
  readCachedTranscript,
  readCachedTranscriptTail,
  setCachedTailEpoch,
  scheduleCachedList,
  scheduleCachedTailSegment,
  scheduleCachedTranscript,
  readCachedTailSegment,
  writeCachedList,
} from './sessionCache';
import type { CachedTailRecord } from './sessionCacheCore';
import {
  SessionTailRuntime,
  TAIL_WATCH_MAX_IDS,
  recordToInput,
  tailRecordToDetail,
  mergeTailSummary,
  type TailAckMessage,
  type TailFrameMessage,
  type TailSkipMessage,
  type TailStateMessage,
  type DynamicObservation,
} from './sessionTail';
import {
  INITIAL_SESSION_OPEN,
  hasVisibleOpenContent,
  planOpenRetry,
  reduceSessionOpen,
  type SessionOpenEvent,
  type SessionOpenMode,
  type SessionOpenState,
} from './sessionOpen';
import { OLDER_RETRY_COOLDOWN_MS, olderRetryAllowed } from './olderPrefetch';

/**
 * One page, turn-aligned by the server. A page is sized so the client rarely
 * has to ask twice for a screenful: a folded turn can hide hundreds of rows,
 * and a short page then costs a round trip without adding a readable row.
 * 400 is the server's ceiling.
 */
const PAGE_LIMIT = 400;
/**
 * A phone asks for a fifth of that. On a Funnel/cellular link the first page
 * is the difference between a few seconds and half a minute, and the reader
 * can walk upwards for more.
 */
const PHONE_PAGE_LIMIT = 80;

/**
 * Resolves once this device knows its fold level: immediately when cached,
 * when the server seeds it, or after the store's one-shot timeout. Only a
 * cached transcript waits here; network detail never does.
 */
function waitForDeviceDisplay(): Promise<void> {
  if (isDeviceDisplayReady()) return Promise.resolve();
  return new Promise((resolve) => {
    const stop = subscribeDevicePrefs(() => {
      if (!isDeviceDisplayReady()) return;
      stop();
      resolve();
    });
  });
}

/**
 * Transfer budget for one page. A row count is the wrong knob on a slow link:
 * forty rows can already weigh 100 KB, so the server trims the page by UTF-8
 * bytes and keeps the newest rows. A desktop page takes a full megabyte,
 * because the reader is normally on the same machine or LAN and the cost of a
 * second round trip is higher than the bytes; a phone keeps the old budget.
 */
const PAGE_MAX_BYTES = 1024 * 1024;
/** The phone budget: a fifth of the desktop one, so a cellular first page stays small. */
const PHONE_PAGE_MAX_BYTES = 128 * 1024;

/** The page size for the layout this window is showing right now. */
function pageBudget(): { limit: number; maxBytes: number } {
  return isPhoneLayout()
    ? { limit: PHONE_PAGE_LIMIT, maxBytes: PHONE_PAGE_MAX_BYTES }
    : { limit: PAGE_LIMIT, maxBytes: PAGE_MAX_BYTES };
}

/** Tail window requested by this layout: desktop 400 rows / 384 KiB, phone 80 / 128 KiB. */
export function tailWindowBudget(): { limit: number; maxBytes: number } {
  return isPhoneLayout()
    ? { limit: PHONE_PAGE_LIMIT, maxBytes: PHONE_PAGE_MAX_BYTES }
    : { limit: 400, maxBytes: 384 * 1024 };
}

function openModeFor(runtime: SessionTailRuntime | null): SessionOpenMode {
  return runtime?.active ? 'tail' : 'legacy';
}

/**
 * Failures that a single automatic retry can plausibly fix without user
 * action: the request deadline, a broken socket, or a gateway saying the
 * server is restarted/unreachable. 4xx, cancellation and parse errors are not.
 */
function isTransientOpenError(error: unknown): boolean {
  if (error instanceof RequestTimeoutError) return true;
  if (error instanceof ApiError) return error.status === 502 || error.status === 503 || error.status === 504;
  if (error instanceof UnauthorizedError) return false;
  if (error instanceof DOMException) return error.name === 'TimeoutError';
  return error instanceof TypeError;
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && error.name === 'AbortError')
  );
}

/** Stable reason/code pair for `outline_fetch_failed` (never content). */
function outlineFailureOf(error: unknown): { reason: string; code: string } {
  if (error instanceof UnauthorizedError) return { reason: 'auth', code: 'http_401' };
  if (error instanceof ApiError) {
    return { reason: error.status === 404 ? 'missing' : 'http', code: `http_${error.status}` };
  }
  if (error instanceof RequestTimeoutError || (error instanceof DOMException && error.name === 'TimeoutError')) {
    return { reason: 'timeout', code: 'timeout' };
  }
  if (error instanceof TypeError) return { reason: 'network', code: 'network' };
  return { reason: 'failed', code: 'failed' };
}

/**
 * Conversations kept parsed in memory. Switching back to one is then a render,
 * not an IndexedDB read plus a revalidation round trip — the difference between
 * "instant" and "a second of spinner" on a phone. The row budget in
 * `memoryBudget` keeps those conversations from adding up to a heap the window
 * cannot afford, and the conversation on screen is never evicted.
 */
export type ListResult = { projects: ProjectInfo[]; sessions: SessionSummary[]; indexBuilding: boolean } | null;
/**
 * A caller may name the server revision it already knows (the WebSocket
 * `hello` does). Joining an in-flight request then needs a follow-up only if
 * that response turns out to predate the revision. `fresh` starts an
 * independent request that never joins an older flight; an older generation's
 * late response does not touch the store and is not returned.
 */
export interface ListRefreshOptions {
  /** Propagate an API failure to a reconcile handler instead of swallowing it. */
  throwOnError?: boolean;
  revision?: number;
  fresh?: boolean;
}

/**
 * Why an older page was fetched. A reader page keeps the reading position and
 * is dropped if the reader returns to the tail; an auto page fills a window
 * too short to scroll and must always be applied.
 */
export type OlderPageSource = 'reader' | 'auto';

export interface OlderLoadResult {
  ok: boolean;
  added: number;
  empty: boolean;
  hasMoreBefore: boolean;
}

export interface ConsumeOlderResult {
  /** Rows or cursor metadata actually changed and were applied. */
  applied: boolean;
  /** The page connected but left the loaded window and cursor unchanged. */
  noProgress: boolean;
}

export interface ForwardLoadResult {
  ok: boolean;
  added: number;
  empty: boolean;
}

/** Metadata half of a transcript window (no item array). */
function metaOfDetail(detail: SessionDetail): TranscriptMeta {
  const { items: _items, ...meta } = detail;
  return meta;
}

function sameContentOrder(a: SessionDetail['contentOrder'], b: SessionDetail['contentOrder']): boolean {
  if (!a || !b) return a === b;
  return a.epoch === b.epoch && a.ms === b.ms && a.seq === b.seq;
}

/**
 * Whether the materialized transcript already paints exactly this merged
 * window: same identity/version/cursor and the same row order. Item content is
 * immutable for one content version, so ids are enough.
 */
function sameDetailWindow(meta: TranscriptMeta | null, current: SessionDetail, merged: SessionDetail): boolean {
  if (!meta || meta.summary.id !== current.summary.id) return false;
  if (meta.metaVersion !== merged.metaVersion) return false;
  if (!sameContentOrder(meta.contentOrder, merged.contentOrder)) return false;
  if (current.before !== merged.before) return false;
  if ((current.hasMoreBefore === true) !== (merged.hasMoreBefore === true)) return false;
  if (current.items.length !== merged.items.length) return false;
  for (let index = 0; index < current.items.length; index += 1) {
    if (current.items[index]?.id !== merged.items[index]?.id) return false;
  }
  return true;
}

const memoryStructures = new WeakMap<SessionDetail, TranscriptStructure>();
function structureOfDetail(detail: SessionDetail): TranscriptStructure {
  const cached = memoryStructures.get(detail);
  if (cached) return cached;
  const rows: RowDesc[] = detail.items.map(descFromItem);
  const structure: TranscriptStructure = { version: 0, rows: Object.freeze(rows) };
  memoryStructures.set(detail, structure);
  return structure;
}

interface SessionsData {
  projects: ProjectInfo[];
  sessions: SessionSummary[];
  /**
   * Monotonic primitive that changes when `sessions` may differ. Hook
   * dependency lists and effect closures should key on this number instead of
   * the array so an alternate fiber never retains a previous snapshot alive.
   */
  structureVersion: number;
  /**
   * Transcript window metadata: summary, turns, tasks, branches and paging
   * cursors. Never the item array; rows are read per item from the store.
   */
  detail: TranscriptMeta | null;
  /** Structural row descriptors for the loaded window (order + merge fields). */
  structure: TranscriptStructure | null;
  /** Account-scoped preferences only; device fields live in the prefs store. */
  preferences: AccountPreferences | null;
  /**
   * Ephemeral recovery prompt from the server snapshot. Never persisted with
   * account/device preferences; only the newest accepted snapshot owns it.
   */
  configRecovery: ConfigRecoveryInfo | null;
  /** First server snapshot of the device defaults, used only to seed once. */
  deviceDefaults: DeviceDefaults | null;
  loading: boolean;
  /**
   * The startup cache read has finished. Until it has, `loading` does not mean
   * "cold start": a cached list may still be about to paint, and the splash
   * must not flash over it.
   */
  cacheChecked: boolean;
  /**
   * The last list came from a read model that is still building. It is merged
   * with the previous one, but a cold start can still be missing projects or
   * sessions; callers must not treat absent rows as removed.
   */
  indexBuilding: boolean;
  loadingDetail: boolean;
  /** A page before the loaded window is in flight or waiting to be applied. */
  loadingOlder: boolean;
  /**
   * A fetched page waiting for the scroller to be free (a finger or scrollbar
   * drag), then prepended. The source decides whether the reader returning to
   * the bottom discards it or a short window applies it.
   */
  pendingOlder: { source: OlderPageSource } | null;
  /**
   * Bumped whenever the loaded window is replaced wholesale. A scroll anchor
   * from the previous window must be released, and this is the only signal that
   * stays true after a successful prepend changed the first row.
   */
  windowEpoch: number;
  unauthorized: boolean;
  missingSessionId: string | null;
  refreshList: (options?: ListRefreshOptions) => Promise<ListResult>;
  /**
   * Apply a `sessions_changed` broadcast. Named ids are fetched incrementally
   * and coalesced; an empty id list still means "refresh everything". The
   * revision is the server's listing revision when the broadcast was sent.
   */
  sessionsChanged: (ids: string[], revision?: number) => void;
  /**
   * A new WebSocket `hello` carries the server's current listing revision. A
   * lower value means a fresh server process (or restored state) reset the
   * counter; drop revision/overlay state from the previous epoch and let the
   * following full refresh rebuild it.
   */
  observeServerHello: (revision: number) => void;
  /**
   * Reload the newest page of the transcript, replacing the loaded window.
   * A session switch uses the memory/disk copy first and revalidates with a
   * delta, so this is only the cold path and the "start over" path.
   */
  reloadDetail: (id?: string | null, force?: boolean) => Promise<TranscriptMeta | null>;
  /**
   * Ask the server what was written after the last row on screen and append
   * it. Falls back to a page load when nothing is loaded yet or the transcript
   * was compacted since. `force` starts a new request instead of joining one
   * that may have been stamped before the connection generation changed.
   */
  refreshDetail: (id?: string | null, force?: boolean) => Promise<TranscriptMeta | null>;
  /**
   * Fold the finishing run's client-only notices into the open window so
   * dropping the run does not erase them. The server never writes their ids, so
   * the transcript is the only place they can survive.
   */
  keepRunNotices: (sessionId: string, runItems: Item[]) => void;
  /**
   * Apply the window cap again without waiting for a delta. A run that held
   * rows pinned to the window releases them when it is dropped.
   */
  trimWindow: () => void;
  /**
   * Fetch the page in front of `detail.before` and hold it for
   * `consumeOlder`; no-op at the start or while another page is pending.
   */
  loadOlder: (source?: OlderPageSource, explicit?: boolean) => Promise<OlderLoadResult>;
  /**
   * Prepend the page fetched by `loadOlder` to the window as it stands now.
   * Returns whether rows were actually added; false when the cursor is gone or
   * the page was entirely overlap, in which case the caller must drop its
   * scroll anchor. A detached window at the cap slides instead: the newest
   * rows are dropped first (limited by `newestTrimLimit` to rows at least one
   * viewport away) and the local forward boundary is recorded.
   */
  consumeOlder: (id?: string | null, options?: { newestTrimLimit?: number }) => ConsumeOlderResult;
  /**
   * Local forward boundary after a detached window slid at the cap: the first
   * newest-side row that was trimmed. Null when the window still reaches the
   * newest row or was replaced.
   */
  forwardBoundary: string | null;
  loadingForward: boolean;
  /**
   * Fetch the page around the local forward boundary and append it, trimming
   * the oldest end symmetrically so the materialized window stays bounded.
   */
  loadForward: (explicit?: boolean) => Promise<ForwardLoadResult>;
  cancelForwardLoad: () => void;
  /** Drop the fetched page and abort anything in flight. */
  discardOlder: (id?: string | null) => void;
  /**
   * Load older pages until `targetItemId` is in the active window, bounded by
   * slots/row budget. Starts a fresh flight (aborting the previous restore),
   * cancels ordinary older-page work and applies through the normal window.
   */
  loadToTarget: (
    id: string | null,
    targetItemId: string,
    options?: { maxPages?: number; maxRows?: number; signal?: AbortSignal },
  ) => Promise<HistoryLoadOutcome>;
  /** Abort the active restore loop; `reset` settles as exhausted instead of cancelled. */
  cancelLoadToTarget: (reason?: HistoryCancelReason, id?: string | null) => void;
  /** Whole-session user-message outline for the active session. */
  outline: OutlineClientState;
  /** Fetch the latest outline page (with `If-None-Match`) and auto-fill older pages. */
  refreshOutline: (id?: string | null) => Promise<void>;
  /** Explicit "load earlier user messages" control: append one older outline page. */
  loadMoreOutline: (id?: string | null) => Promise<boolean>;
  /** Discard the outline and any in-flight response (branch/reset/edit/compaction). */
  invalidateOutline: (id?: string | null) => void;
  /** Replace the loaded window around a jump target: single-flight `around` page. */
  loadAround: (id: string | null, targetItemId: string) => Promise<AroundLoadOutcome>;
  /** Abort an in-flight around replacement when the reader or sender takes over. */
  cancelLoadAround: () => void;
  /**
   * Replace the loaded window with the whole transcript. Only a jump to a row
   * outside the window needs it; scrolling never does.
   */
  loadFull: (id?: string | null) => Promise<TranscriptMeta | null>;
  /** Server tail capability/connection state for the current hello. */
  tailConnection: { epoch: string | null; supported: boolean; online: boolean };
  /** Advertise connection capability/epoch from hello; disconnect sets online=false. */
  setTailConnection: (next: {
    epoch?: string | null;
    supported: boolean;
    online: boolean;
    connGen?: number;
    boundedDetail?: boolean;
    stateWatch?: boolean;
  }) => void;
  /** Run the generation-bound reconcile for a recovery reason. */
  reconcile: (reason: ReconcileReason) => Promise<void>;
  /** True while any reconcile scope is running; data errors stay suppressed. */
  reconciling: boolean;
  reconcileVersion: number;
  dataErrorScopes: ReconcileScope[];
  /** A bounded fallback / skip retry exhausted: show the single data notice. */
  tailDataError: boolean;
  /** Bumped when a transient skip schedules a watch retry. */
  tailRetryVersion: number;
  /** Latest dynamic state observation for the active session. */
  tailObservation: DynamicObservation | null;
  applyTailAck: (message: TailAckMessage) => void;
  applyTailFrame: (message: TailFrameMessage) => void;
  applyTailSkip: (message: TailSkipMessage) => void;
  applyTailState: (message: TailStateMessage) => void;
  /** Apply `session_state_watch_ack`; truncated ids fall back to list state. */
  applyStateWatchAck: (message: { subscribed: string[]; truncated: string[] }) => void;
  /** Replace one item in the active transcript window (full content hydration). */
  replaceActiveItem: (item: Item) => boolean;
  /** Ids + known versions for the next `session_watch` request. */
  buildTailWatch: (activeId: string | null) => {
    ids: string[];
    known: Array<{ id: string; metaVersion?: string; contentOrder?: ContentOrder }>;
    limit: number;
    maxBytes: number;
  };
  /** Ids + known state orders for the next `session_state_watch` request. */
  buildStateWatch: (activeId: string | null) => {
    ids: string[];
    known: Array<{ id: string; stateOrder: Order }>;
    max: number;
  };
  /** Explicit open state for the active conversation. */
  openState: SessionOpenState;
  /** Tell the open state whether this session currently renders live run rows. */
  markLiveContent: (sessionId: string | null, present: boolean) => void;
  /** Retry the current failed/offline/missing open; no-op while it has content. */
  retryOpen: () => void;
  /** Whether a session's tail is confirmed current on this connection. */
  isTailConfirmed: (id: string) => boolean;
  /** Whether tail mode is active (capability negotiated and socket open). */
  isTailActive: () => boolean;
  /** Unread marker gating by confirmed tail / skip release / timeout. */
  isUnreadVisible: (summary: Pick<SessionSummary, 'id' | 'unreadAt' | 'unreadContentOrder' | 'unreadEpoch'>) => boolean;
  unreadGateVersion: number;
  updateSessionLocal: (session: SessionSummary) => void;
  patchSessionLocal: (sessionId: string, patch: Partial<SessionSummary>) => void;
  /**
   * Apply the server's lightweight live-run activity for one session, or
   * clear it when the run ended. Server-originated, so it never creates a
   * local overlay or invalidates the list ETag.
   */
  applyServerActivity: (sessionId: string, activity: SessionActivity | null) => void;
  /**
   * Apply the control returned by an action endpoint (stop/release) to the
   * list entity, cached detail and memory summary without waiting for a list
   * refetch.
   */
  applyServerControl: (sessionId: string, control: SessionControl | null) => void;
  removeSessionLocal: (id: string) => void;
  /** Show a project rename locally until the mutation settles. */
  overrideProjectName: (projectId: string, name: string | null) => void;
  /** Commit a confirmed rename as the base project name and clear the override. */
  commitProjectName: (projectId: string, name: string) => void;
  applyServerPreferences: (preferences: Preferences, source?: PreferenceSource) => void;
  /** Local-only write; never invents a revision or epoch. */
  applyOptimisticPreferences: (updater: (current: AccountPreferences | null) => AccountPreferences | null) => void;
  /** Open a preference-write ticket; optimistic entries apply their updater now. */
  beginPreferenceWrite: (opts?: {
    optimistic?: (current: AccountPreferences | null) => AccountPreferences | null;
  }) => number;
  /** Apply a response for one ticket (or defer it behind a newer optimistic write). */
  settlePreferenceWrite: (ticket: number, preferences: Preferences) => void;
  /** Close a ticket and flush the newest deferred snapshot once none remain. */
  endPreferenceWrite: (ticket: number) => void;
  /** Run a preference write with ticket protection, failure refetch and rollback. */
  runPreferenceWrite: (options: PreferenceWriteOptions) => Promise<PreferenceWriteResult>;
  /** Queue one optimistic session-field write (restore, sticky overlay, rollback). */
  enqueueSessionMutation: (input: EnqueueSessionMutation) => Promise<SessionMutationResult>;
  clearMissing: () => void;
  setUnauthorized: (value: boolean) => void;
}

/** Result of a bounded `around` window replacement triggered by a rail jump. */
export interface AroundLoadOutcome {
  result: 'found' | 'reset' | 'failed' | 'cancelled';
  pages: number;
  rows: number;
}

export interface DetailGoalStamp {
  connection: number;
  epoch: number;
}

/** Guards a fresh detail response's summary.goal against raced goal frames. */
export interface DetailGoalPolicy {
  stamp: (sessionId: string) => DetailGoalStamp;
  /**
   * `backend` is the session's own runtime from the detail summary. The policy
   * decides from it and the capabilities loaded at commit time whether a
   * transcript goal may be written, never from the draft's fallback runtime.
   */
  commit: (
    sessionId: string,
    goal: GoalState | null,
    stamp: DetailGoalStamp,
    backend: AgentBackend | undefined,
  ) => void;
}

export function useSessionsData(
  activeSessionId: string | null,
  followTail: { current: boolean },
  /**
   * Item ids the open run still renders, built on demand. The window may not
   * trim them: the renderer merges live rows by appending what the window
   * lacks, so a trimmed live row would resurface at the bottom of its turn.
   */
  liveRowIds?: { current: () => ReadonlySet<string> },
  goalDetail?: { current: DetailGoalPolicy | null },
  /** Surface a non-superseded optimistic write failure (toast). */
  mutationError?: (error: unknown, sessionId: string, kind: SessionMutationKind) => void,
  /** Surface a preference write failure (toast). */
  preferenceError?: (message: string) => void,
  /** Live connection status/generation, updated by the socket owner each render. */
  connection?: { current: { status: ConnectionStatus; connGen: number } },
): SessionsData {
  // The Provider owns one store set per window; nothing here is module-global.
  const stores = useClientStores();
  const store = stores.sessions;
  const transcript = stores.transcript;
  const tailRuntimeRef = useRef<SessionTailRuntime | null>(null);
  if (!tailRuntimeRef.current) tailRuntimeRef.current = new SessionTailRuntime();
  const fallbackConnectionRef = useRef<{ status: ConnectionStatus; connGen: number }>({
    status: 'connecting',
    connGen: 0,
  });
  const connectionRef = connection ?? fallbackConnectionRef;
  const coordinatorRef = useRef<ReconcileCoordinator | null>(null);
  if (!coordinatorRef.current) {
    coordinatorRef.current = new ReconcileCoordinator({
      log: (level, msg, data) => logClientEvent(level, msg, data),
    });
  }
  const [reconciling, setReconciling] = useState(false);
  const [reconcileVersion, setReconcileVersion] = useState(0);
  const [dataErrorScopes, setDataErrorScopes] = useState<ReconcileScope[]>([]);
  const [tailConnection, setTailConnectionState] = useState<{
    epoch: string | null;
    supported: boolean;
    online: boolean;
  }>({
    epoch: null,
    supported: false,
    online: false,
  });
  const tailConnectionRef = useRef(tailConnection);
  tailConnectionRef.current = tailConnection;
  const [unreadGateVersion, setUnreadGateVersion] = useState(0);
  const [openState, setOpenState] = useState<SessionOpenState>(INITIAL_SESSION_OPEN);
  const openStateRef = useRef(openState);
  openStateRef.current = openState;
  const detailRef = useRef<TranscriptMeta | null>(null);
  const openRetryTimerRef = useRef<number | null>(null);
  const openRetryAttemptsRef = useRef(0);
  const openTransportLogRef = useRef('');
  const reloadDetailRef = useRef<((id?: string | null, force?: boolean) => Promise<unknown>) | null>(null);
  const [outlineState, setOutlineState] = useState<OutlineClientState>(() => emptyOutlineState(activeSessionId));
  const outlineStateRef = useRef(outlineState);
  outlineStateRef.current = outlineState;
  const outlineStoreRef = useRef(new Map<string, OutlineClientState>());
  const outlineWeightsRef = useRef(new Map<string, number>());
  const outlineAbortRef = useRef<{
    id: string;
    controller: AbortController;
    seq: number;
    kind: 'refresh' | 'older';
  } | null>(null);
  const outlineSeqRef = useRef(0);
  const outlineErrorLogRef = useRef('');
  const abortOutlineFlight = useCallback((id?: string | null) => {
    const flight = outlineAbortRef.current;
    if (!flight) return;
    if (id && flight.id !== id) return;
    outlineAbortRef.current = null;
    outlineSeqRef.current += 1;
    if (!flight.controller.signal.aborted) flight.controller.abort();
  }, []);
  const forgetOutline = useCallback(
    (id: string) => {
      abortOutlineFlight(id);
      outlineStoreRef.current.delete(id);
      outlineWeightsRef.current.delete(id);
      if (outlineStateRef.current.sessionId === id || activeRef.current === id) {
        const empty = emptyOutlineState(activeRef.current === id ? id : outlineStateRef.current.sessionId);
        outlineStateRef.current = empty;
        setOutlineState(empty);
      }
    },
    [abortOutlineFlight],
  );
  const clearOpenRetry = useCallback(() => {
    if (openRetryTimerRef.current !== null) {
      window.clearTimeout(openRetryTimerRef.current);
      openRetryTimerRef.current = null;
    }
  }, []);
  const dispatchOpen = useCallback(
    (event: SessionOpenEvent) => {
      if (
        event.sessionId === null ||
        event.type === 'select' ||
        event.type === 'content' ||
        event.type === 'cache-hit' ||
        event.type === 'online' ||
        event.type === 'missing' ||
        event.type === 'offline' ||
        event.type === 'failed'
      ) {
        clearOpenRetry();
        if (
          event.type === 'select' ||
          event.type === 'content' ||
          event.type === 'cache-hit' ||
          event.type === 'online' ||
          event.type === 'missing'
        ) {
          openRetryAttemptsRef.current = 0;
        }
      }
      const previous = openStateRef.current;
      const next = reduceSessionOpen(previous, event);
      if (next === previous) return;
      openStateRef.current = next;
      setOpenState(next);
    },
    [clearOpenRetry],
  );
  const handleOpen404 = useCallback(
    (id: string, fromDetailRefresh = false) => {
      forgetOutline(id);
      const current = openStateRef.current;
      const stored = transcript.getMeta();
      const storedDetail = stored?.summary.id === id ? transcript.getDetail() : null;
      const remembered = memoryRef.current.get(id);
      const tailRecord = tailRuntimeRef.current?.getRecord(id);
      // Only real rows prove a persisted transcript: an empty session window
      // (seen for a run-created session waiting for its jsonl) must keep its
      // live-only path instead of being treated as a deleted transcript.
      const persisted =
        (current.sessionId === id && current.content === 'transcript') ||
        (storedDetail?.items.length ?? 0) > 0 ||
        (remembered?.items.length ?? 0) > 0 ||
        (tailRecord?.items.length ?? 0) > 0;
      if (persisted) {
        // A persisted window the server no longer serves is a confirmed
        // deletion: clear it and its caches, and suppress still-running live
        // rows so they cannot repaint a deleted conversation.
        if (activeRef.current === id) {
          transcript.replace(null);
          detailRef.current = null;
        }
        if (fromDetailRefresh || activeRef.current === id) setMissingSessionId(id);
        memoryRef.current.delete(id);
        memoryRows.current.delete(id);
        tailRuntimeRef.current?.forget(id);
        void deleteCachedTranscript(id);
        dispatchOpen({ type: 'missing', sessionId: id, clearContent: true });
        return;
      }
      // Live-only (or cold) open: keep visible live rows and their non-blocking
      // retry. Once no live rows remain, the next 404 (or retry exhaust) shows
      // the full missing panel.
      void deleteCachedTranscript(id);
      if (fromDetailRefresh || (current.sessionId === id && current.content === 'live')) {
        setMissingSessionId(id);
      }
      dispatchOpen({ type: 'missing', sessionId: id });
      const next = openStateRef.current;
      if (
        next.sessionId === id &&
        next.phase === 'missing' &&
        next.content === 'live' &&
        (current.phase !== 'missing' || current.sessionId !== id)
      ) {
        logClientEvent('warn', 'session_open_failed', { code: 'http_404', source: 'http' });
      }
    },
    [dispatchOpen, forgetOutline, transcript],
  );
  const reportOpenFailure = useCallback(
    (id: string, error: unknown) => {
      // A request canceled by supersession, a layout teardown or a session
      // switch is not a server failure; surfacing it would flash the terminal
      // error panel over the replacement request.
      if (error instanceof Error && error.name === 'AbortError') return;
      const previous = openStateRef.current;
      if (error instanceof ApiError && error.status === 404) {
        handleOpen404(id);
        return;
      }
      const connStatus = connectionRef.current.status;
      const classification: FailureClassification = classifyRequestFailure({
        connStatus,
        kind: error instanceof RequestTimeoutError ? 'timeout' : error instanceof ApiError ? 'http' : 'network',
        ...(error instanceof ApiError ? { httpStatus: error.status } : {}),
      });
      const browserOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
      const visibleOnScreen =
        previous.sessionId === id &&
        hasVisibleOpenContent(previous) &&
        (previous.phase === 'paintable' || previous.phase === 'empty-session');
      if (classification === 'transport') {
        if (!visibleOnScreen) abortOutlineFlight(id);
        if (visibleOnScreen) {
          dispatchOpen({ type: 'degraded', sessionId: id, kind: 'offline' });
          const next = openStateRef.current;
          if (next.sessionId === id && next.degraded?.kind === 'offline' && previous.degraded?.kind !== 'offline') {
            logClientEvent('warn', 'session_open_failed', {
              source: 'http',
              classification: 'transport',
              ...(browserOffline ? { browserOffline: true } : {}),
            });
          }
        } else {
          // A transport failure while no content has painted is owned by the
          // connection status and recovery flow: keep waiting (neutral loader)
          // instead of flashing a terminal error panel before the connection
          // notice appears, and let the next hello/online reconcile reload.
          dispatchOpen({ type: 'retry', sessionId: id });
          const logKey = `${connectionRef.current.connGen}:${id}`;
          if (openTransportLogRef.current !== logKey) {
            openTransportLogRef.current = logKey;
            logClientEvent('warn', 'session_open_failed', {
              source: 'http',
              classification: 'transport',
              ...(browserOffline ? { browserOffline: true } : {}),
            });
          }
        }
        return;
      }
      const code =
        error instanceof RequestTimeoutError
          ? 'timeout'
          : error instanceof ApiError
            ? `http_${error.status}`
            : 'network';
      const paintedTranscript = visibleOnScreen;
      if (paintedTranscript) {
        // A background refresh failing behind confirmed content becomes a
        // non-blocking degraded status; the transcript stays on screen and an
        // unconfirmed window stays unconfirmed.
        dispatchOpen({ type: 'degraded', sessionId: id, kind: 'failed', code, retryable: true });
        const next = openStateRef.current;
        if (
          next.sessionId === id &&
          next.degraded?.kind === 'failed' &&
          next.degraded.code === code &&
          (previous.degraded?.kind !== 'failed' || previous.degraded.code !== code)
        ) {
          logClientEvent('warn', 'session_open_failed', {
            code,
            source: 'http',
            classification: 'data',
            ...(browserOffline ? { browserOffline: true } : {}),
          });
        }
        return;
      }
      abortOutlineFlight(id);
      const transient = isTransientOpenError(error);
      if (transient && previous.sessionId === id) {
        // A retry already scheduled owns the next attempt; another concurrent
        // request failing in the same window must not consume the budget or
        // flash the terminal error while that retry is still pending.
        if (openRetryTimerRef.current !== null) return;
        const plan = planOpenRetry({
          transient,
          phase: previous.phase,
          attempts: openRetryAttemptsRef.current,
        });
        if (plan.retry) {
          clearOpenRetry();
          openRetryAttemptsRef.current = plan.attempt;
          // Keep the waiting phase: the retry replaces the timed-out request
          // without flashing a terminal error or clearing a painted cache.
          if (previous.phase === 'reading-cache') dispatchOpen({ type: 'request-start', sessionId: id });
          openRetryTimerRef.current = window.setTimeout(() => {
            openRetryTimerRef.current = null;
            if (activeRef.current !== id || openStateRef.current.sessionId !== id) return;
            const phase = openStateRef.current.phase;
            if (phase !== 'waiting' && phase !== 'reading-cache') return;
            void reloadDetailRef.current?.(id, true);
          }, plan.delayMs);
          return;
        }
      }
      dispatchOpen({ type: 'failed', sessionId: id, error: code, retryable: true });
      const next = openStateRef.current;
      if (
        next.sessionId === id &&
        next.phase === 'failed' &&
        (previous.phase !== 'failed' || previous.sessionId !== id)
      ) {
        logClientEvent('warn', 'session_open_failed', {
          code,
          source: 'http',
          classification: 'data',
          ...(browserOffline ? { browserOffline: true } : {}),
        });
      }
    },
    [abortOutlineFlight, clearOpenRetry, dispatchOpen, handleOpen404],
  );
  const [tailStateVersion, setTailStateVersion] = useState(0);
  const [tailDataError, setTailDataError] = useState(false);
  const [tailRetryVersion, setTailRetryVersion] = useState(0);
  const boundedFlightsRef = useRef(new Map<string, Promise<void>>());
  const boundedRetryTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const boundedTransientAttemptsRef = useRef(new Map<string, number>());
  const stateGapFlightsRef = useRef(new Set<string>());
  const lastOpenedSessionRef = useRef<string | null>(null);
  const queueRef = useRef<OptimisticSessionQueue | null>(null);
  const mutationErrorRef = useRef(mutationError);
  mutationErrorRef.current = mutationError;
  const preferenceErrorRef = useRef(preferenceError);
  preferenceErrorRef.current = preferenceError;
  // Structural consumers read the structure snapshot: membership/order and
  // grouping/attention fields only. A row-local update (preview, activity,
  // messageCount) notifies the row's own entity subscription instead of
  // materializing the whole list here.
  const subscribeStructure = useCallback((listener: () => void) => store.subscribeStructure(listener), [store]);
  const subscribeProjects = useCallback((listener: () => void) => store.subscribeProjects(listener), [store]);
  const getProjects = useCallback(() => store.getProjects(), [store]);
  const subscribeMeta = useCallback((listener: () => void) => transcript.subscribeMeta(listener), [transcript]);
  const getMetaSnapshot = useCallback(() => transcript.getMeta(), [transcript]);
  const subscribeTranscriptStructure = useCallback(
    (listener: () => void) => transcript.subscribeStructure(listener),
    [transcript],
  );
  const getTranscriptStructureSnapshot = useCallback(() => transcript.getStructure(), [transcript]);
  const projects = useSyncExternalStore(subscribeProjects, getProjects, getProjects);
  // Subscribe by epoch and read the array fresh during render. The external
  // store value is a primitive, so React's hook state never holds the array.
  const structureVersion = useSyncExternalStore(subscribeStructure, store.getStructureEpoch, store.getStructureEpoch);
  const rawSessions = store.getStructureSnapshot();
  // Sidebar rows consume the independent state observation when it is later
  // than the row's own list state snapshot; an older/equal list row never
  // overrides a newer observation. Structure membership/order stay list-owned.
  const sessions = useMemo(() => {
    const runtime = tailRuntimeRef.current;
    if (!runtime?.active || rawSessions.length === 0) return rawSessions;
    let changed = false;
    const next = rawSessions.map((row) => {
      const obs = runtime.getObservation(row.id);
      if (!obs) return row;
      if (row.stateOrder) {
        const cmp = compareOrder(row.stateOrder, obs.stateOrder);
        if (cmp === null || cmp >= 0) return row;
      }
      changed = true;
      const base: { summary: SessionSummary } = { summary: row };
      return applyDynamicObservation(base, obs).summary;
    });
    return changed ? next : rawSessions;
  }, [rawSessions, structureVersion, tailStateVersion, tailConnection]);
  useEffect(() => {
    const runtime = tailRuntimeRef.current;
    if (!runtime?.active || !runtime.stateWatchSupported) return;
    let applied = false;
    for (const row of rawSessions) {
      if (row.stateOrder && runtime.applyListState(row.id, row, row.stateOrder)) applied = true;
    }
    if (applied) setTailStateVersion((value) => value + 1);
  }, [rawSessions, tailConnection]);
  const detail = useSyncExternalStore(subscribeMeta, getMetaSnapshot, getMetaSnapshot);
  const structureSnapshot = useSyncExternalStore(
    subscribeTranscriptStructure,
    getTranscriptStructureSnapshot,
    getTranscriptStructureSnapshot,
  );
  const [preferences, setPreferences] = useState<AccountPreferences | null>(null);
  const [configRecovery, setConfigRecovery] = useState<ConfigRecoveryInfo | null>(null);
  const [deviceDefaults, setDeviceDefaults] = useState<DeviceDefaults | null>(null);
  const [loading, setLoading] = useState(true);
  const [cacheChecked, setCacheChecked] = useState(false);
  const [indexBuilding, setIndexBuilding] = useState(false);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [pendingOlder, setPendingOlder] = useState<{ source: OlderPageSource } | null>(null);
  const [forwardBoundary, setForwardBoundaryState] = useState<{ sessionId: string; itemId: string } | null>(null);
  const forwardBoundariesRef = useRef(new Map<string, string>());
  const forwardAbort = useRef<AbortController | null>(null);
  const forwardSeq = useRef(0);
  const forwardInFlight = useRef(false);
  const forwardRetryAt = useRef(0);
  const [loadingForward, setLoadingForward] = useState(false);
  const [windowEpoch, setWindowEpoch] = useState(0);
  const [unauthorized, setUnauthorized] = useState(false);
  const [missingSessionId, setMissingSessionId] = useState<string | null>(null);
  const activeRef = useRef<string | null>(activeSessionId);
  activeRef.current = activeSessionId;
  const commitSessions = useCallback(
    (updater: (current: SessionSummary[]) => SessionSummary[]) => {
      const current = store.getListSnapshot();
      const next = updater(current);
      if (next === current) return current;
      store.replaceAll(next);
      return next;
    },
    [store],
  );
  const setProjects = useCallback(
    (next: ProjectInfo[]) => {
      store.setProjects(next);
    },
    [store],
  );
  const indexBuildingRef = useRef(false);

  /**
   * Parsed transcripts, least recently used first. The active session's copy
   * is what `detail` holds; the rest make a switch synchronous.
   */
  const memoryRef = useRef(new Map<string, SessionDetail>());
  /** Rows per cached conversation, the weight the budget evicts by. */
  const memoryRows = useRef(new Map<string, number>());
  const remember = useCallback((next: SessionDetail) => {
    const map = memoryRef.current;
    const rows = memoryRows.current;
    const id = next.summary.id;
    map.delete(id);
    rows.delete(id);
    map.set(id, next);
    rows.set(id, next.items.length);
    const victims = evictWeighted(
      map.keys(),
      rows,
      totalWeight(rows),
      { entries: MEMORY_SESSIONS, weight: MEMORY_ROWS },
      activeRef.current,
    );
    for (const victim of victims) {
      map.delete(victim);
      rows.delete(victim);
    }
  }, []);

  /**
   * The transcript metadata on screen. A switch reads the memory copy during
   * render, so the first frame after a click already shows the conversation
   * instead of the previous one or an empty pane.
   */
  const tailRecordDetail = useCallback(
    (id: string): SessionDetail | null => {
      const runtime = tailRuntimeRef.current;
      const record = runtime?.getRecord(id);
      if (!record) return null;
      const derived = tailRecordToDetail(record);
      const row = store.get(id);
      if (row) {
        const merged = mergeTailSummary(record.summary, row);
        if (merged) derived.summary = merged;
      }
      const obs = runtime?.getObservation(id);
      return obs ? applyDynamicObservation(derived, obs) : derived;
    },
    [store, tailStateVersion],
  );
  const blockedByIncompleteDetail = useCallback((meta: TranscriptMeta, id: string): boolean => {
    return isIncompleteDetailBlocked(tailRuntimeRef.current?.getConfirmedRecord(id) ?? null, meta);
  }, []);
  const shownDetail = useMemo(() => {
    if (!activeSessionId) return null;
    if (tailRuntimeRef.current?.active) {
      if (detail?.summary.id === activeSessionId && !blockedByIncompleteDetail(detail, activeSessionId)) {
        const obs = tailRuntimeRef.current.getObservation(activeSessionId);
        return obs ? applyDynamicObservation(detail, obs) : detail;
      }
      // A remembered window is the materialized tail result for this session;
      // it outranks a raw tail record that has not been merged yet.
      const remembered = memoryRef.current.get(activeSessionId);
      if (remembered) return metaOfDetail(remembered);
      // Unconfirmed tail records may paint first; unread gating and prefetch
      // stay off until the connection confirms them.
      const derived = tailRecordDetail(activeSessionId);
      if (derived) return metaOfDetail(derived);
      return null;
    }
    if (detail?.summary.id === activeSessionId) return detail;
    const remembered = memoryRef.current.get(activeSessionId);
    return remembered ? metaOfDetail(remembered) : null;
  }, [
    activeSessionId,
    detail,
    tailConnection,
    unreadGateVersion,
    tailStateVersion,
    tailRecordDetail,
    blockedByIncompleteDetail,
  ]);
  const shownStructure = useMemo(() => {
    if (!activeSessionId) return null;
    if (tailRuntimeRef.current?.active) {
      if (
        detail?.summary.id === activeSessionId &&
        structureSnapshot &&
        !blockedByIncompleteDetail(detail, activeSessionId)
      ) {
        return structureSnapshot;
      }
      const remembered = memoryRef.current.get(activeSessionId);
      if (remembered) return structureOfDetail(remembered);
      const derived = tailRecordDetail(activeSessionId);
      if (derived) return structureOfDetail(derived);
      return null;
    }
    if (detail?.summary.id === activeSessionId && structureSnapshot) return structureSnapshot;
    const remembered = memoryRef.current.get(activeSessionId);
    return remembered ? structureOfDetail(remembered) : null;
  }, [
    activeSessionId,
    detail,
    structureSnapshot,
    tailConnection,
    unreadGateVersion,
    tailStateVersion,
    tailRecordDetail,
    blockedByIncompleteDetail,
  ]);
  detailRef.current = shownDetail;

  /** Full detail for a structural operation (prepend, trim, notice fold). */
  const materializeCurrent = useCallback((): SessionDetail | null => {
    const meta = detailRef.current;
    if (!meta) return null;
    const stored = transcript.getMeta();
    if (stored && stored.summary.id === meta.summary.id) {
      return transcript.getDetail() ?? null;
    }
    return memoryRef.current.get(meta.summary.id) ?? null;
  }, [transcript]);

  const detailReq = useRef(0);
  /** The cache read for the session being opened; revalidation waits for it. */
  const paintRef = useRef<Promise<void> | null>(null);
  /** The delta request currently on the wire, so a duplicate caller joins it. */
  const deltaRef = useRef<DetailFlight<TranscriptMeta | null, { id: string; cursor: string | null }> | null>(null);
  const olderReq = useRef(0);
  const olderInFlight = useRef(false);
  /**
   * The fetched page. It is held here, not in React state, until the scroller
   * is free: prepending while a finger or scrollbar drag owns the movement
   * would make the anchor correction fight the gesture.
   */
  const pendingOlderRef = useRef<{
    id: string;
    page: SessionDetail;
    cursor: string;
    source: OlderPageSource;
  } | null>(null);
  /** A failed page request waits this out instead of retrying on every scroll. */
  const olderRetryAt = useRef(0);
  /**
   * The list request on the wire. A broadcast or reconnect while it runs joins
   * it instead of sending the same ~134 KB gzipped body a second time; on a
   * slow link duplicate responses starve every other request.
   */
  const listRef = useRef<Promise<ListResult> | null>(null);
  /** Incremented for every list request; older generations never write state. */
  const listGeneration = useRef(0);
  /**
   * A caller joined the list request that was already on the wire. Its body may
   * predate the change that caller is asking about, so one conditional GET runs
   * after it settles; the ETag usually turns that into a bodyless 304.
   */
  const listDirty = useRef(false);
  /** A joiner whose need cannot be settled by comparing revisions. */
  const listDirtyForce = useRef(false);
  /** The highest revision a joiner asked to observe. */
  const listDirtyRevision = useRef<number | null>(null);
  /** The revision carried by the response that just settled, if any. */
  const listCompletedRevision = useRef<number | null>(null);
  const refreshListRef = useRef<() => Promise<ListResult>>(async () => null);
  /** The delta request on the wire; list refreshes wait for it to settle. */
  const listDeltaRef = useRef<Promise<void> | null>(null);
  const flushChangesRef = useRef<() => void>(() => {});
  /**
   * The tail-page reload on the wire. Scrolling up before the cache cursor is
   * known and a `sessions_changed` broadcast both join it rather than restart
   * it; restarting would abort the only request that can give the window a
   * cursor.
   */
  const reloadRef = useRef<DetailFlight<TranscriptMeta | null, { id: string }> | null>(null);
  /** Aborts the transcript request a newer one supersedes. */
  const detailAbort = useRef<AbortController | null>(null);
  /** Aborts the older-page request when the window is replaced. */
  const olderAbort = useRef<AbortController | null>(null);
  /**
   * Bumped when a page is prepended. The cold-start cache paint reads a copy
   * that predates that page; if it lands afterwards it must not replace the
   * window, or the rows the reader just loaded disappear.
   */
  const windowVersion = useRef(0);
  /** The single bounded restore page loop on the wire; App owns scrolling. */
  const historyFlightRef = useRef<{
    id: string;
    targetId: string;
    controller: AbortController;
    reason: HistoryCancelReason | null;
  } | null>(null);
  /** The single-flight `around` jump window replacement. */
  const aroundFlightRef = useRef<{
    id: string;
    targetId: string;
    controller: AbortController;
    seq: number;
  } | null>(null);
  const aroundSeqRef = useRef(0);

  /**
   * Clear the in-flight registrations that a newer detail request replaces.
   * The aborted loop checks its registration before rerunning, so dropping the
   * refs is what makes a newer request win over an older page/delta loop.
   */
  const supersedeDetailFlights = useCallback(() => {
    reloadRef.current = null;
    deltaRef.current = null;
  }, []);

  /** Start a transcript request, aborting whatever it replaces. */
  const beginDetailRequest = useCallback(() => {
    detailAbort.current?.abort();
    const controller = new AbortController();
    detailAbort.current = controller;
    return controller;
  }, []);

  const preferenceSyncRef = useRef<PreferenceSync | null>(null);
  if (preferenceSyncRef.current === null) {
    preferenceSyncRef.current = new PreferenceSync({
      commitAccount: (next) => setPreferences(next),
      adoptDeviceDefaults: (device) => {
        setDeviceDefaults((current) => current ?? device);
        adoptServerDefaults(device);
      },
      setConfigRecovery,
      fetchPreferences: () => api.preferences(),
      reportError: (message) => preferenceErrorRef.current?.(message),
      refreshSessions: () => {
        void refreshListRef.current();
      },
    });
  }
  const preferenceSync = preferenceSyncRef.current;
  const applyServerPreferences = preferenceSync.applyServerPreferences;
  const applyOptimisticPreferences = preferenceSync.applyOptimisticPreferences;
  const beginPreferenceWrite = preferenceSync.beginPreferenceWrite;
  const settlePreferenceWrite = preferenceSync.settlePreferenceWrite;
  const endPreferenceWrite = preferenceSync.endPreferenceWrite;
  const runPreferenceWrite = preferenceSync.runPreferenceWrite;

  const refreshList = useCallback(
    async (options?: ListRefreshOptions): Promise<ListResult> => {
      // A hidden page starts no list read; the visible catch-up refreshes
      // once using the stored ETag, so the response either 304s or carries
      // everything that changed while hidden.
      if (isPageHidden()) return null;
      const fresh = options?.fresh === true;
      // The first hello can arrive after the mount-time list already finished
      // at the same or a newer revision. Nothing is missing then, so reuse the
      // snapshot instead of fetching the whole first screen again.
      if (
        !fresh &&
        !helloNeedsListRefresh({
          completedRevision: listCompletedRevision.current,
          helloRevision: options?.revision,
          hasInFlight: listRef.current !== null,
          hasPendingDelta: listDeltaRef.current !== null,
          hasPendingChanges: store.pendingChangeIds.size > 0 || listDirty.current,
        })
      ) {
        return {
          projects: store.getProjects(),
          sessions: store.getListSnapshot(),
          indexBuilding: indexBuildingRef.current,
        };
      }
      // Every broadcast, reconnect and settings change asks for the list. On a
      // slow link the answer is the largest body the app fetches, so a second
      // caller waits for the one on the wire instead of paying for it twice.
      // A fresh request never joins an older flight; it supersedes the
      // generation so the older response cannot touch state when it lands.
      const inFlight = listRef.current;
      if (inFlight && !fresh) {
        const revision = options?.revision;
        if (typeof revision === 'number' && Number.isFinite(revision)) {
          listDirtyRevision.current = Math.max(listDirtyRevision.current ?? revision, revision);
        } else {
          listDirtyForce.current = true;
        }
        listDirty.current = true;
        return inFlight;
      }
      if (fresh) {
        listDirty.current = false;
        listDirtyForce.current = false;
        listDirtyRevision.current = null;
      }
      const generation = listGeneration.current + 1;
      listGeneration.current = generation;
      const isCurrent = () => generation === listGeneration.current;
      const run = (async (): Promise<ListResult> => {
        if (isCurrent()) listCompletedRevision.current = null;
        try {
          // A delta already on the wire settles first, so the full response can
          // never overwrite a newer incremental update.
          const pendingDelta = listDeltaRef.current;
          if (pendingDelta) {
            try {
              await pendingDelta;
            } catch {
              /* the delta reports its own failure */
            }
          }
          if (!isCurrent()) return null;
          const requestEpoch = store.localEpoch;
          const requestActivityClock = store.activityClock;
          const [nextProjects, result, nextPreferences] = await Promise.all([
            api.projectsWithIndex(),
            api.sessions(fresh ? null : store.etag),
            api.preferences(),
          ]);
          if (!isCurrent()) return null;
          // The page went hidden while the request was on the wire: never
          // apply a hidden-time response on top of state; the visible catch-up
          // asks again with the stored ETag.
          if (isPageHidden()) return null;
          if (typeof result.revision === 'number') {
            listCompletedRevision.current = result.revision;
          }
          if (fresh) {
            // A response older than the hello it answers, or older than what
            // already landed, is expired: discard it without touching state.
            const helloRevision = options?.revision;
            if (
              (typeof helloRevision === 'number' &&
                typeof result.revision === 'number' &&
                result.revision < helloRevision) ||
              isStaleRevision(result.revision, store.appliedRevision)
            ) {
              return null;
            }
          } else if (isStaleRevision(result.revision, store.appliedRevision)) {
            // A newer snapshot already landed while this request was in flight;
            // drop this one and retry once with a fresh ETag instead of rolling
            // the sidebar back.
            store.etag = null;
            listDirty.current = true;
            listDirtyForce.current = true;
            applyServerPreferences(nextPreferences, 'refresh');
            setUnauthorized(false);
            return {
              projects: store.getProjects(),
              sessions: store.getListSnapshot(),
              indexBuilding: indexBuildingRef.current,
            };
          }
          if (typeof result.revision === 'number') {
            store.observedRevision = Math.max(store.observedRevision, result.revision);
          }
          // Either response can be the partial one; a project list that has not
          // caught up would filter out sessions the session list already has.
          const partial = result.index?.building === true || nextProjects.index?.building === true;
          indexBuildingRef.current = partial;
          setIndexBuilding(partial);
          const incomingProjects = nextProjects.data;
          const incomingSessions = result.data;
          const activityOverrides = store.activityOverridesSince(requestActivityClock);

          if (partial) {
            // Both lists are partial during Pass 1. Merging only sessions would
            // let the partial project list filter out rows the scan has not
            // reached yet (`buildSidebarSections` drops unknown project paths).
            const mergedProjects = mergePartialProjects(store.getProjects(), incomingProjects);
            setProjects(mergedProjects);
            let mergedSessions = store.getListSnapshot();
            if (incomingSessions) {
              const merged = applyServerFullList({
                current: store.getListSnapshot(),
                incoming: incomingSessions,
                overlays: store.overlays,
                requestEpoch,
                partial: true,
                ...(activityOverrides ? { activityOverrides } : {}),
              });
              store.overlays = merged.overlays;
              for (const session of incomingSessions) store.serverRows.set(session.id, session);
              for (const id of merged.blockedStickyIds) store.stickyBlockedIds.add(id);
              mergedSessions = commitSessions(() => merged.sessions);
            }
            if (result.etag) store.etag = result.etag;
            store.appliedRevision = nextAppliedRevision(store.appliedRevision, result.revision);
            // Never cache a partial list: it would paint as complete on the next
            // reload and hide conversations until the scan finishes.
            if (mergedProjects.length > 0 || mergedSessions.length > 0) setLoading(false);
            applyServerPreferences(nextPreferences, 'refresh');
            setUnauthorized(false);
            return { projects: mergedProjects, sessions: mergedSessions, indexBuilding: true };
          }

          setProjects(incomingProjects);
          store.etag = result.etag;
          let nextSessions = store.getListSnapshot();
          if (incomingSessions) {
            const merged = applyServerFullList({
              current: store.getListSnapshot(),
              incoming: incomingSessions,
              overlays: store.overlays,
              requestEpoch,
              partial: false,
              ...(activityOverrides ? { activityOverrides } : {}),
            });
            store.overlays = merged.overlays;
            store.serverRows = new Map(incomingSessions.map((session) => [session.id, session]));
            for (const id of merged.blockedStickyIds) store.stickyBlockedIds.add(id);
            nextSessions = commitSessions(() => merged.sessions);
          } else {
            store.overlays = pruneConfirmedOverlays(store.overlays, requestEpoch);
          }
          store.appliedRevision = nextAppliedRevision(store.appliedRevision, result.revision);
          // A 304 keeps the list already in state; replacing it with an equal
          // array would still re-render every sidebar row.
          if (incomingSessions) {
            void writeCachedList({
              projects: incomingProjects,
              sessions: nextSessions,
              etag: result.etag,
            });
          } else if (!hasCachedList() && nextSessions.length > 0) {
            // Unchanged since our ETag, but the browser evicted the copy we
            // painted from; write it back so the next reload can still open
            // instantly.
            void writeCachedList({
              projects: incomingProjects,
              sessions: nextSessions,
              etag: result.etag,
            });
          }
          setLoading(false);
          applyServerPreferences(nextPreferences, 'refresh');
          setUnauthorized(false);
          return {
            projects: incomingProjects,
            sessions: nextSessions,
            indexBuilding: false,
          };
        } catch (error) {
          if (!isCurrent()) return null;
          if (isPageHidden()) {
            if (options?.throwOnError) throw error;
            return null;
          }
          if (error instanceof UnauthorizedError) setUnauthorized(true);
          // A failed refresh must not leave the app on the loading screen forever;
          // the next broadcast or reconnect retries.
          setLoading(false);
          if (options?.throwOnError) throw error;
          return null;
        }
      })();
      listRef.current = run;
      try {
        return await run;
      } finally {
        if (listRef.current === run) listRef.current = null;
        if (isCurrent()) {
          if (listDirty.current) {
            const completed = listCompletedRevision.current;
            const needed = listDirtyRevision.current;
            const satisfied = !listDirtyForce.current && completed !== null && needed !== null && completed >= needed;
            listDirty.current = false;
            listDirtyForce.current = false;
            listDirtyRevision.current = null;
            // Re-check after the joiners have been answered: their change may have
            // landed while the request they joined was already in flight. A joiner
            // that only needed a revision already covered by the response is done.
            if (!satisfied) void refreshListRef.current();
          } else if (store.pendingChangeIds.size > 0) {
            flushChangesRef.current();
          }
        }
      }
    },
    [commitSessions, setProjects, store],
  );
  useEffect(() => {
    refreshListRef.current = refreshList;
  }, [refreshList]);

  const scheduleDeltaFlush = useCallback(
    (delay = 120) => {
      store.scheduleDeltaFlush(delay, () => flushChangesRef.current());
    },
    [store],
  );

  const flushSessionChanges = useCallback(async (): Promise<void> => {
    if (isPageHidden()) return;
    if (listDeltaRef.current) return;
    if (listRef.current) {
      scheduleDeltaFlush(120);
      return;
    }
    if (store.pendingChangeIds.size === 0) return;
    if (store.changesUnsupported) {
      store.pendingChangeIds.clear();
      void refreshListRef.current();
      return;
    }
    if (indexBuildingRef.current || (store.getListSnapshot().length === 0 && store.getProjects().length === 0)) {
      // A partial index can omit a session that still exists; the full refresh
      // merges instead of treating an absent id as deleted.
      store.pendingChangeIds.clear();
      void refreshListRef.current();
      return;
    }
    const ids = [...store.pendingChangeIds];
    store.pendingChangeIds.clear();
    if (ids.length > 400) {
      void refreshListRef.current();
      return;
    }
    let fallback = false;
    const requestEpoch = store.localEpoch;
    const requestActivityClock = store.activityClock;
    const run = (async () => {
      try {
        const result = await api.sessionChanges(ids);
        if (isPageHidden()) {
          // Leave the named ids pending; the visible catch-up refreshes the
          // list and settles them instead of applying while hidden.
          for (const id of ids) store.pendingChangeIds.add(id);
          return;
        }
        if (result.index?.building) {
          // The response may omit a session the scan has not reached yet; a
          // partial body must never be treated as removals.
          fallback = true;
          return;
        }
        const payload = result.data;
        const responseRevision = typeof payload.revision === 'number' ? payload.revision : null;
        if (isStaleRevision(responseRevision, store.appliedRevision)) {
          // Another response at a newer revision already changed the list;
          // refetch these ids against the current server instead of applying
          // an older snapshot over newer state.
          for (const id of ids) store.pendingChangeIds.add(id);
          return;
        }
        if (responseRevision !== null) {
          store.observedRevision = Math.max(store.observedRevision, responseRevision);
        }
        const incomingProjects = Array.isArray(payload.projects) ? payload.projects : store.getProjects();
        const activityOverrides = store.activityOverridesSince(requestActivityClock);
        const plan = resolveServerDelta({
          sessions: payload.sessions,
          removed: payload.removed,
          overlays: store.overlays,
          requestEpoch,
          ...(activityOverrides ? { activityOverrides } : {}),
        });
        store.overlays = plan.overlays;
        for (const session of payload.sessions) store.serverRows.set(session.id, session);
        for (const id of payload.removed) store.serverRows.delete(id);
        for (const id of plan.blockedStickyIds) store.stickyBlockedIds.add(id);
        store.applyDelta(plan);
        store.appliedRevision = nextAppliedRevision(store.appliedRevision, responseRevision);
        setProjects(incomingProjects);
        indexBuildingRef.current = false;
        setIndexBuilding(false);
        // The in-memory list no longer matches the last full body the ETag was
        // computed from; a later conditional full GET must not trust it.
        store.etag = null;
        setLoading(false);
        setUnauthorized(false);
        // Materialize the full list only when the coalesced cache write runs.
        scheduleCachedList(() =>
          store.isDisposed ? null : { projects: store.getProjects(), sessions: store.getListSnapshot(), etag: null },
        );
      } catch (error) {
        if (isPageHidden()) {
          for (const id of ids) store.pendingChangeIds.add(id);
          return;
        }
        if (error instanceof UnauthorizedError) {
          setUnauthorized(true);
          store.pendingChangeIds.clear();
          return;
        }
        if (error instanceof ApiError && (error.status === 404 || error.status === 405)) {
          // Older server without the incremental route: stop sending it and
          // keep the sidebar current through full refreshes.
          store.changesUnsupported = true;
        }
        fallback = true;
      }
    })();
    listDeltaRef.current = run;
    try {
      await run;
    } finally {
      if (listDeltaRef.current === run) listDeltaRef.current = null;
      if (fallback) {
        store.pendingChangeIds.clear();
        // A full refresh already waiting on this delta will fetch after it
        // settles; otherwise start one now so the named changes are not lost.
        if (!listRef.current) void refreshListRef.current();
      } else if (store.pendingChangeIds.size > 0) {
        scheduleDeltaFlush(0);
      }
    }
  }, [scheduleDeltaFlush, setProjects, store]);

  useEffect(() => {
    flushChangesRef.current = () => {
      void flushSessionChanges();
    };
  }, [flushSessionChanges]);

  /** Push a summary into the memory cache and the open transcript meta. */
  const rememberSummary = useCallback(
    (sessionId: string, summary: SessionSummary) => {
      const cached = memoryRef.current.get(sessionId);
      if (!cached) return;
      remember({ ...cached, summary });
      if (transcript.getMeta()?.summary.id === sessionId) {
        transcript.updateSummary(summary);
        detailRef.current = transcript.getMeta() ?? detailRef.current;
      }
    },
    [remember, transcript],
  );

  /**
   * Drop one row everywhere locally after the server confirmed it is gone (a
   * deletion broadcast, a delete response or a 404 on an optimistic write).
   */
  const removeLocalSessionRow = useCallback(
    (id: string) => {
      queueRef.current?.forget(id);
      store.activityUpdates.delete(id);
      const epoch = store.beginLocalEpoch();
      store.overlays.set(id, { kind: 'remove', epoch });
      store.removeLocal(id);
      store.serverRows.delete(id);
      store.stickyBlockedIds.delete(id);
      const next = store.getListSnapshot();
      store.etag = null;
      memoryRef.current.delete(id);
      memoryRows.current.delete(id);
      if (transcript.getMeta()?.summary.id === id) transcript.replace(null);
      scheduleCachedList({ projects: store.getProjects(), sessions: next, etag: null });
      void deleteCachedTranscript(id);
    },
    [store, transcript],
  );

  if (queueRef.current === null) {
    const host: OptimisticSessionHost = {
      getRow: (id) => store.get(id),
      getServerRow: (id) => store.serverRows.get(id),
      setServerRow: (id, row) => {
        store.serverRows.set(id, row);
      },
      showSticky: (id, base, patch) => {
        if (!store.has(id)) return;
        tailRuntimeRef.current?.patchObservationSummary(id, patch);
        const epoch = store.beginLocalEpoch();
        store.overlays.set(id, { kind: 'patch', epoch, patch, sticky: true });
        if (!base) return;
        const live = store.get(id);
        const next = applySessionPatch(base, patch);
        // Live-only fields applied outside the overlay (activity/control) must
        // survive a sticky redraw built from an older base.
        if (next.activity === undefined && live?.activity !== undefined) next.activity = live.activity;
        if (next.control === undefined && live?.control !== undefined) next.control = live.control;
        store.updateLocal(next);
        store.etag = null;
        rememberSummary(id, next);
      },
      confirmRow: (id, row) => {
        store.serverRows.set(id, row);
        tailRuntimeRef.current?.setObservationSummary(id, row);
        const epoch = store.beginLocalEpoch();
        if (store.has(id)) {
          store.overlays.set(id, { kind: 'replace', epoch, session: row });
          store.updateLocal(row);
        }
        store.etag = null;
        const previous = memoryRef.current.get(id)?.summary;
        if (!previous) return;
        const summary: SessionSummary = {
          ...row,
          ...(row.context === undefined && previous.context !== undefined ? { context: previous.context } : {}),
          ...(row.goal === undefined && previous.goal !== undefined ? { goal: previous.goal } : {}),
          ...(row.lastTurnId === undefined && previous.lastTurnId !== undefined
            ? { lastTurnId: previous.lastTurnId }
            : {}),
        };
        rememberSummary(id, summary);
      },
      confirmServerPatch: (id, patch) => {
        const server = store.serverRows.get(id);
        if (server) store.serverRows.set(id, applySessionPatch(server, patch));
        tailRuntimeRef.current?.patchObservationSummary(id, patch);
        const epoch = store.beginLocalEpoch();
        if (store.has(id)) {
          store.overlays.set(id, { kind: 'patch', epoch, patch });
          store.patchLocal(id, patch);
        }
        store.etag = null;
        const cached = memoryRef.current.get(id);
        if (cached) rememberSummary(id, applySessionPatch(cached.summary, patch));
      },
      confirmLocalPatch: (id, patch) => {
        tailRuntimeRef.current?.patchObservationSummary(id, patch);
        const epoch = store.beginLocalEpoch();
        if (store.has(id)) {
          store.overlays.set(id, { kind: 'patch', epoch, patch });
          store.patchLocal(id, patch);
        }
        store.etag = null;
        const cached = memoryRef.current.get(id);
        if (cached) rememberSummary(id, applySessionPatch(cached.summary, patch));
      },
      rollback: (id, restore) => {
        tailRuntimeRef.current?.patchObservationSummary(id, restore);
        const epoch = store.beginLocalEpoch();
        if (store.has(id)) {
          store.overlays.set(id, { kind: 'patch', epoch, patch: restore });
          store.patchLocal(id, restore);
        }
        store.etag = null;
        const cached = memoryRef.current.get(id);
        if (cached) rememberSummary(id, applySessionPatch(cached.summary, restore));
      },
      onSessionMissing: (id) => removeLocalSessionRow(id),
      onStickyCleared: (id) => {
        if (!store.stickyBlockedIds.has(id)) return false;
        store.stickyBlockedIds.delete(id);
        store.pendingChangeIds.add(id);
        scheduleDeltaFlush(0);
        return true;
      },
      requestRefresh: (id) => {
        if (store.changesUnsupported) {
          void refreshListRef.current();
          return;
        }
        store.pendingChangeIds.add(id);
        scheduleDeltaFlush(120);
      },
      onError: (error, sessionId, kind) => {
        mutationErrorRef.current?.(error, sessionId, kind);
      },
      isNotFound: (error) => error instanceof ApiError && error.status === 404,
      beginPreferenceWrite: (opts) => beginPreferenceWrite(opts),
      settlePreferenceWrite: (ticket, preferences) => settlePreferenceWrite(ticket, preferences),
      endPreferenceWrite: (ticket) => endPreferenceWrite(ticket),
      refreshPreferencesOnFailure: (ticket) => preferenceSync.refreshPreferencesOnFailure(ticket),
    };
    queueRef.current = new OptimisticSessionQueue(host);
  }
  const queue = queueRef.current;
  const enqueueSessionMutation = useCallback((input: EnqueueSessionMutation) => queue.enqueue(input), [queue]);
  const overrideProjectName = useCallback(
    (projectId: string, name: string | null) => store.overrideProjectName(projectId, name),
    [store],
  );
  const commitProjectName = useCallback(
    (projectId: string, name: string) => store.commitProjectName(projectId, name),
    [store],
  );

  const sessionsChanged = useCallback(
    (ids: string[], revision?: number) => {
      if (typeof revision === 'number') {
        store.observedRevision = Math.max(store.observedRevision, revision);
      }
      if (ids.length === 0 || store.changesUnsupported) {
        void refreshListRef.current();
        return;
      }
      for (const id of ids) {
        if (typeof id === 'string' && id && id.length <= 200) {
          store.pendingChangeIds.add(id);
          // Content advanced elsewhere on the same long-lived connection: an
          // old confirmation no longer proves the cached window is current.
          if (id !== activeRef.current) tailRuntimeRef.current?.invalidateConfirmation(id);
        }
      }
      if (store.pendingChangeIds.size > 400) {
        store.pendingChangeIds.clear();
        void refreshListRef.current();
        return;
      }
      scheduleDeltaFlush(120);
    },
    [scheduleDeltaFlush],
  );

  const observeServerHello = useCallback(
    (revision: number) => {
      const previous = store.lastHelloRevision;
      store.lastHelloRevision = revision;
      if (typeof previous === 'number' && revision < previous) {
        // A fresh server process reset its revision counter. Drop what belonged
        // to the previous epoch; the hello-triggered full refresh rebuilds it.
        // Sticky local intents and their blocked refetch marks belong to still
        // in-flight HTTP requests, so they survive the reset.
        store.appliedRevision = -1;
        store.observedRevision = revision;
        store.overlays = keepStickyOverlays(store.overlays);
        store.serverRows.clear();
        store.activityUpdates.clear();
        store.pendingChangeIds.clear();
        store.clearDeltaFlush();
        store.etag = null;
        listCompletedRevision.current = null;
        return;
      }
      store.observedRevision = Math.max(store.observedRevision, revision);
    },
    [store],
  );

  /** Commit a transcript for the active session. */
  const apply = useCallback(
    (next: SessionDetail): TranscriptMeta => {
      remember(next);
      transcript.replace(next);
      const applied = transcript.getMeta() ?? metaOfDetail(next);
      detailRef.current = applied;
      const id = next.summary.id;
      const runtime = tailRuntimeRef.current;
      const emptySession =
        next.items.length === 0 &&
        !next.hasMoreBefore &&
        !next.summary.lastTurnId &&
        (next.summary.messageCount ?? 0) === 0;
      dispatchOpen({
        type: 'content',
        sessionId: id,
        source: 'http',
        unconfirmed: runtime ? !runtime.confirmsHttpContent(id) : false,
        ...(emptySession ? { emptySession: true } : {}),
      });
      return applied;
    },
    [dispatchOpen, remember, transcript],
  );

  /**
   * Drop whatever an older page has on the wire or waiting, because the window
   * it was computed against is gone. Every path that replaces the window —
   * reload, full load, branch switch, session switch — goes through here.
   */
  const resetOlder = useCallback(() => {
    olderReq.current += 1;
    olderAbort.current?.abort();
    olderAbort.current = null;
    olderInFlight.current = false;
    pendingOlderRef.current = null;
    olderRetryAt.current = 0;
    setPendingOlder(null);
    setLoadingOlder(false);
  }, []);

  const cancelForwardLoad = useCallback(() => {
    forwardSeq.current += 1;
    forwardAbort.current?.abort();
    forwardAbort.current = null;
    forwardInFlight.current = false;
    forwardRetryAt.current = 0;
    setLoadingForward(false);
  }, []);

  const setForwardBoundary = useCallback((id: string, itemId: string | null) => {
    if (itemId) forwardBoundariesRef.current.set(id, itemId);
    else forwardBoundariesRef.current.delete(id);
    if (activeRef.current === id) {
      setForwardBoundaryState(itemId ? { sessionId: id, itemId } : null);
    }
  }, []);

  const clearForwardBoundary = useCallback(
    (id?: string | null) => {
      const target = id ?? activeRef.current;
      if (target) setForwardBoundary(target, null);
    },
    [setForwardBoundary],
  );

  const cancelLoadToTarget = useCallback((reason: HistoryCancelReason = 'reader', id?: string | null) => {
    const flight = historyFlightRef.current;
    if (!flight) return;
    if (id !== undefined && id !== null && flight.id !== id) return;
    if (flight.reason === null || reason === 'reset') flight.reason = reason;
    if (!flight.controller.signal.aborted) flight.controller.abort();
  }, []);

  /**
   * A detail response replacing the loaded window (reload/full) invalidates an
   * in-flight anchor restore only when it proves the history is gone: a reset,
   * truncated history, or a branch switch whose turn list lacks the base's
   * last turn. Any other same-branch replacement keeps the restore alive so
   * `loadHistoryToTarget` can rebase on the new window cursor or find the
   * target in it.
   */
  const invalidateRestoreOnReplace = useCallback(
    (target: string, incoming: SessionDetail) => {
      const current = materializeCurrent();
      if (current?.summary.id === target && tailReplacementInvalidatesHistory(current, incoming)) {
        cancelLoadToTarget('reset');
      }
    },
    [cancelLoadToTarget, materializeCurrent],
  );

  /**
   * Prepend the fetched page to the window as it stands now. The cursor is
   * re-checked here, not when the page was fetched: a tail reload may have
   * replaced the window while the page was waiting.
   */
  const consumeOlder = useCallback(
    (id?: string | null, options: { newestTrimLimit?: number } = {}): ConsumeOlderResult => {
      const pending = pendingOlderRef.current;
      if (!pending) return { applied: false, noProgress: false };
      const target = id === undefined ? activeRef.current : id;
      if (target !== pending.id) return { applied: false, noProgress: false };
      pendingOlderRef.current = null;
      setPendingOlder(null);
      const current = materializeCurrent();
      if (!current || current.summary.id !== pending.id || activeRef.current !== pending.id) {
        setLoadingOlder(false);
        return { applied: false, noProgress: false };
      }
      let detail: SessionDetail;
      let prepended: boolean;
      if (followTail.current) {
        const merged = mergeOlderPage(current, pending.page, pending.cursor);
        if (!merged) {
          setLoadingOlder(false);
          return { applied: false, noProgress: false };
        }
        detail = merged.detail;
        prepended = merged.prepended;
        if (prepended && detail.items.length > WINDOW_ROWS) {
          detail = trimOldestWindow(detail, WINDOW_ROWS);
        }
      } else {
        const slid = slideOlderWindow(current, pending.page, pending.cursor, WINDOW_ROWS, options);
        if (!slid) {
          setLoadingOlder(false);
          return { applied: false, noProgress: false };
        }
        detail = slid.detail;
        prepended = slid.prepended;
        if (slid.boundaryId) setForwardBoundary(pending.id, slid.boundaryId);
      }
      if (sameLoadedWindow(current, detail)) {
        setLoadingOlder(false);
        return { applied: false, noProgress: true };
      }
      if (prepended) {
        scheduleCachedTranscript(pending.id, detail, null);
        // The cold-start cache paint reads a copy that predates this page.
        windowVersion.current += 1;
      }
      apply(detail);
      setLoadingOlder(false);
      return { applied: true, noProgress: false };
    },
    [apply, materializeCurrent, setForwardBoundary],
  );

  const discardOlder = useCallback(
    (id?: string | null) => {
      const target = id === undefined ? activeRef.current : id;
      // A discard for a session that is no longer active must not touch the
      // request the active one owns.
      if (target !== activeRef.current) return;
      resetOlder();
    },
    [resetOlder],
  );

  const currentOutlineFor = useCallback((target: string): OutlineClientState => {
    if (activeRef.current === target && outlineStateRef.current.sessionId === target) return outlineStateRef.current;
    return outlineStoreRef.current.get(target) ?? emptyOutlineState(target);
  }, []);

  const cacheOutline = useCallback((next: OutlineClientState, protect?: string | null) => {
    const id = next.sessionId;
    if (!id) return;
    const map = outlineStoreRef.current;
    const weights = outlineWeightsRef.current;
    map.delete(id);
    weights.delete(id);
    const weight = outlineStateBytes(next);
    if (weight <= OUTLINE_CACHE_BYTES) {
      map.set(id, next);
      weights.set(id, weight);
    }
    const victims = evictWeighted(
      map.keys(),
      weights,
      totalWeight(weights),
      { entries: OUTLINE_CACHE_ENTRIES, weight: OUTLINE_CACHE_BYTES },
      protect ?? activeRef.current,
    );
    for (const victim of victims) {
      map.delete(victim);
      weights.delete(victim);
    }
  }, []);

  const commitOutline = useCallback(
    (next: OutlineClientState, options: { cache?: boolean } = {}) => {
      if (options.cache !== false) cacheOutline(next);
      if (next.sessionId === activeRef.current || next.sessionId === null) {
        outlineStateRef.current = next;
        setOutlineState(next);
      }
    },
    [cacheOutline],
  );

  const startOutlineFlight = useCallback(
    (target: string, kind: 'refresh' | 'older') => {
      abortOutlineFlight();
      const controller = new AbortController();
      const flight = { id: target, controller, seq: ++outlineSeqRef.current, kind };
      outlineAbortRef.current = flight;
      return flight;
    },
    [abortOutlineFlight],
  );

  const releaseOutlineFlight = useCallback((flight: { seq: number }) => {
    if (outlineAbortRef.current?.seq === flight.seq) outlineAbortRef.current = null;
  }, []);

  const logOutlineFailure = useCallback((target: string, error: unknown) => {
    const info = outlineFailureOf(error);
    const key = `${target}|${info.reason}|${info.code}`;
    if (outlineErrorLogRef.current === key) return info;
    outlineErrorLogRef.current = key;
    logClientEvent('warn', 'outline_fetch_failed', { reason: info.reason, code: info.code });
    return info;
  }, []);

  const refreshOutline = useCallback(
    async (id?: string | null, seed?: SessionOutlinePage | OutlineClientState): Promise<void> => {
      if (isPageHidden()) return;
      const target = id === undefined ? activeRef.current : id;
      if (!target || activeRef.current !== target) return;
      const previous = currentOutlineFor(target);
      const flight = startOutlineFlight(target, 'refresh');
      const signal = flight.controller.signal;
      const isCurrent = () =>
        outlineAbortRef.current === flight &&
        flight.seq === outlineSeqRef.current &&
        activeRef.current === target &&
        !signal.aborted;
      commitOutline({
        ...previous,
        sessionId: target,
        status: 'loading',
        failureKind: undefined,
        loadingMore: false,
        autoPaused: false,
      });
      try {
        let state: OutlineClientState;
        if (seed && 'loadedCount' in seed) {
          // Resume filling from an already-merged client state (for example
          // after an explicit older page recovered from an auto-fill error).
          state = { ...seed, status: 'idle', failureKind: undefined, loadingMore: false, autoPaused: false };
        } else if (seed) {
          state = applyOutlineLatestPage(previous, seed);
        } else {
          state = currentOutlineFor(target);
        }
        if (seed) {
          outlineErrorLogRef.current = '';
          commitOutline(state);
        }
        let needLatest = !seed;
        let resets = 0;
        while (true) {
          if (needLatest) {
            const etag = resets === 0 ? state.outlineVersion : null;
            const result = await api.sessionOutline(target, {
              limit: OUTLINE_PAGE_LIMIT,
              ...(etag ? { etag } : {}),
              signal,
            });
            if (!isCurrent()) return;
            if (result.data === null) {
              // 304: same version. Keep loaded entries and top up if an earlier
              // attempt stopped short of the auto budget.
              state = { ...state, status: 'idle', failureKind: undefined, loadingMore: false };
              needLatest = false;
              commitOutline(state);
              if (!outlineAutoShouldContinue(state)) break;
              continue;
            }
            state = applyOutlineLatestPage(state, result.data);
            outlineErrorLogRef.current = '';
            commitOutline(state);
            needLatest = false;
            if (!outlineAutoShouldContinue(state)) break;
            continue;
          }
          if (!outlineAutoShouldContinue(state)) break;
          const cursor = state.olderCursor;
          if (!cursor) break;
          const result = await api.sessionOutline(target, {
            cursor,
            limit: OUTLINE_PAGE_LIMIT,
            signal,
          });
          if (!isCurrent()) return;
          if (result.data === null) break;
          const page = result.data;
          if (page.reset) {
            if (++resets > 2) break;
            // Discard the old pagination and adopt the server's latest page.
            state = applyOutlineLatestPage(state, page);
            outlineErrorLogRef.current = '';
            commitOutline(state);
            if (!outlineAutoShouldContinue(state)) break;
            continue;
          }
          if (page.outlineVersion !== state.outlineVersion) {
            if (++resets > 2) break;
            // A page from another version must never merge; drop old entries and
            // fetch the latest page from scratch.
            state = emptyOutlineState(target);
            commitOutline({ ...state, status: 'loading' });
            needLatest = true;
            continue;
          }
          const merged = appendOutlineOlderPage(state, page);
          if (!merged) {
            if (++resets > 2) break;
            state = emptyOutlineState(target);
            commitOutline({ ...state, status: 'loading' });
            needLatest = true;
            continue;
          }
          state = merged;
          outlineErrorLogRef.current = '';
          commitOutline(state);
        }
        if (!isCurrent()) return;
        releaseOutlineFlight(flight);
        commitOutline(finalizeOutlineFill(state));
      } catch (error) {
        if (
          outlineAbortRef.current !== flight ||
          flight.seq !== outlineSeqRef.current ||
          activeRef.current !== target ||
          signal.aborted
        ) {
          return;
        }
        releaseOutlineFlight(flight);
        if (isAbortError(error)) return;
        const info = logOutlineFailure(target, error);
        commitOutline({
          ...currentOutlineFor(target),
          sessionId: target,
          status: 'error',
          failureKind: info.reason,
          loadingMore: false,
        });
      }
    },
    [commitOutline, currentOutlineFor, logOutlineFailure, releaseOutlineFlight, startOutlineFlight],
  );

  const loadMoreOutline = useCallback(
    async (id?: string | null): Promise<boolean> => {
      const target = id === undefined ? activeRef.current : id;
      if (!target || activeRef.current !== target) return false;
      const current = currentOutlineFor(target);
      if (!current.olderCursor || current.loadingMore) return false;
      const flight = startOutlineFlight(target, 'older');
      const signal = flight.controller.signal;
      const isCurrent = () =>
        outlineAbortRef.current === flight &&
        flight.seq === outlineSeqRef.current &&
        activeRef.current === target &&
        !signal.aborted;
      commitOutline({ ...current, status: 'loading', failureKind: undefined, loadingMore: true });
      try {
        const result = await api.sessionOutline(target, {
          cursor: current.olderCursor,
          limit: OUTLINE_PAGE_LIMIT,
          signal,
        });
        if (!isCurrent()) return false;
        if (result.data === null) throw new Error('outline not modified');
        const page = result.data;
        if (page.reset) {
          // The server dropped the old pagination: adopt its latest page and
          // resume the normal fill loop (auto-fill to the budget, then the
          // explicit "load earlier" control) from that page.
          releaseOutlineFlight(flight);
          outlineErrorLogRef.current = '';
          await refreshOutline(target, page);
          return true;
        }
        if (page.outlineVersion !== current.outlineVersion) {
          const empty = emptyOutlineState(target);
          commitOutline({ ...empty, status: 'loading' });
          releaseOutlineFlight(flight);
          void refreshOutline(target);
          return true;
        }
        const merged = appendOutlineOlderPage(current, page);
        if (!merged) {
          const empty = emptyOutlineState(target);
          commitOutline({ ...empty, status: 'loading' });
          releaseOutlineFlight(flight);
          void refreshOutline(target);
          return true;
        }
        outlineErrorLogRef.current = '';
        const settled = settleExplicitOutlinePage(merged);
        releaseOutlineFlight(flight);
        if (settled.resume) {
          // Auto-fill had stopped on an error while the budget was still
          // unmet; resume the fill loop from the merged state instead of
          // committing an idle outline whose load-more control is hidden.
          await refreshOutline(target, settled.state);
          return true;
        }
        commitOutline(settled.state);
        return true;
      } catch (error) {
        if (
          outlineAbortRef.current !== flight ||
          flight.seq !== outlineSeqRef.current ||
          activeRef.current !== target ||
          signal.aborted
        ) {
          return false;
        }
        releaseOutlineFlight(flight);
        if (isAbortError(error)) return false;
        const info = logOutlineFailure(target, error);
        commitOutline({
          ...currentOutlineFor(target),
          sessionId: target,
          status: 'error',
          failureKind: info.reason,
          loadingMore: false,
        });
        return false;
      }
    },
    [commitOutline, currentOutlineFor, logOutlineFailure, refreshOutline, releaseOutlineFlight, startOutlineFlight],
  );

  const invalidateOutline = useCallback(
    (id?: string | null) => {
      const target = id === undefined ? activeRef.current : id;
      if (!target) return;
      abortOutlineFlight(target);
      outlineErrorLogRef.current = '';
      outlineStoreRef.current.delete(target);
      outlineWeightsRef.current.delete(target);
      const empty = emptyOutlineState(target);
      if (activeRef.current === target) {
        outlineStateRef.current = empty;
        setOutlineState(empty);
        void refreshOutline(target);
      }
    },
    [abortOutlineFlight, refreshOutline],
  );

  // Switching conversations drops in-flight outline work and restores the
  // cached outline for the new one (or starts empty); the open-settled trigger
  // in the app refreshes it.
  useEffect(() => {
    abortOutlineFlight();
    outlineErrorLogRef.current = '';
    if (!activeSessionId) {
      const empty = emptyOutlineState(null);
      outlineStateRef.current = empty;
      setOutlineState(empty);
      return;
    }
    const cached = outlineStoreRef.current.get(activeSessionId);
    let next: OutlineClientState;
    if (cached) {
      next = {
        ...cached,
        status: cached.status === 'loading' ? 'idle' : cached.status,
        loadingMore: false,
      };
      outlineStoreRef.current.delete(activeSessionId);
      outlineStoreRef.current.set(activeSessionId, next);
    } else {
      next = emptyOutlineState(activeSessionId);
    }
    outlineStateRef.current = next;
    setOutlineState(next);
    return () => {
      abortOutlineFlight();
    };
  }, [activeSessionId, abortOutlineFlight]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        abortOutlineFlight();
        const current = outlineStateRef.current;
        if (current.status === 'loading' || current.loadingMore) {
          commitOutline({ ...current, status: 'idle', loadingMore: false });
        }
        return;
      }
      if (document.visibilityState !== 'visible') return;
      const target = activeRef.current;
      if (!target) return;
      const current = outlineStateRef.current;
      if (current.sessionId !== target || current.status !== 'idle') return;
      // A hidden tab aborts in-flight outline work; continue it when the
      // reader comes back instead of leaving the rail empty/partial.
      if (current.outlineVersion === null || outlineAutoShouldContinue(current)) {
        void refreshOutline(target);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [abortOutlineFlight, commitOutline, refreshOutline]);

  /**
   * Load the newest page and replace the loaded window. This is the only
   * full-size read a cold open does; the rest of the transcript follows the
   * reader upwards.
   *
   * The page always stands alone. Merging it into the window would keep a
   * prefix that a compaction may already have deleted — the preserved segment
   * overlaps the old window, so the overlap check cannot tell the two apart.
   */
  const reloadDetail = useCallback(
    async (id?: string | null, force = false): Promise<TranscriptMeta | null> => {
      if (isPageHidden()) return null;
      const target = id === undefined ? activeRef.current : id;
      // A tail reload already on the wire is the one that will give the window
      // its cursor. A scroll or a broadcast that asks again joins it instead of
      // aborting and starting over on a link where one attempt takes seconds;
      // if the ask arrived after the request went out, the flight runs one
      // catch-up round once this response lands.
      if (!force && target) {
        const inFlight = reloadRef.current;
        if (inFlight && inFlight.key.id === target) return inFlight.join();
      }
      if (!target) {
        // A page in flight was computed against the old window; prepending it to
        // the new one would leave a hole where the two no longer meet.
        resetOlder();
        supersedeDetailFlights();
        detailReq.current += 1;
        transcript.replace(null);
        setLoadingDetail(false);
        return null;
      }
      supersedeDetailFlights();
      const flight = runDetailFlight<TranscriptMeta | null, { id: string }>({
        initialKey: { id: target },
        canRerun: (current) =>
          reloadRef.current === current && current.seq === detailReq.current && activeRef.current === target,
        release: (current) => {
          if (reloadRef.current === current) reloadRef.current = null;
        },
        attempt: async (_key, current) => {
          const seq = ++detailReq.current;
          const controller = beginDetailRequest();
          const goalStamp = goalDetail?.current?.stamp(target) ?? null;
          setLoadingDetail(true);
          const budget = pageBudget();
          const tailBudget = tailWindowBudget();
          const runtime = tailRuntimeRef.current;
          let boundedGate: Promise<void> | null = null;
          let releaseBounded: (() => void) | null = null;
          const releaseBoundedGate = () => {
            releaseBounded?.();
            releaseBounded = null;
            if (boundedGate && boundedFlightsRef.current.get(target) === boundedGate) {
              boundedFlightsRef.current.delete(target);
            }
          };
          dispatchOpen({ type: 'request-start', sessionId: target });
          try {
            current.markStarted(seq);
            const boundedCapable = Boolean(runtime?.active && runtime.epoch && runtime.boundedDetailSupported);
            if (boundedCapable) {
              boundedGate = new Promise<void>((resolve) => {
                releaseBounded = resolve;
              });
              boundedFlightsRef.current.set(target, boundedGate);
            }
            const page = boundedCapable
              ? await api.sessionBounded(target, {
                  acceptMetadataPartial: true,
                  limit: tailBudget.limit,
                  maxBytes: tailBudget.maxBytes,
                  signal: controller.signal,
                })
              : runtime?.active && runtime.epoch
                ? await api.sessionTail(target, {
                    acceptMetadataPartial: true,
                    limit: tailBudget.limit,
                    maxBytes: tailBudget.maxBytes,
                    signal: controller.signal,
                  })
                : await api.sessionPage(target, {
                    limit: budget.limit,
                    maxBytes: budget.maxBytes,
                    signal: controller.signal,
                  });
            if (seq !== detailReq.current || activeRef.current !== target || isPageHidden()) {
              return { value: null, rerunAllowed: false };
            }
            const metaBefore = transcript.getMeta();
            if (!('items' in page)) {
              // Current/hidden: the window already on screen is authoritative.
              return { value: metaBefore ?? detailRef.current, rerunAllowed: false };
            }
            const activeRuntime = runtime?.active && runtime.epoch ? runtime : null;
            const versioned = Boolean(page.metaVersion && page.contentOrder);
            if (activeRuntime && versioned) {
              const plan = planVersionedReload(activeRuntime, target, page, metaBefore, {
                requireBounded: boundedCapable,
              });
              if (plan.kind === 'conflict') {
                // Keep the newer window, but still run the catch-up round a
                // join asked for: the response may predate that broadcast.
                return { value: metaBefore, rerunAllowed: true };
              }
              if (plan.kind === 'reject') {
                if (boundedCapable) {
                  const verdict = activeRuntime.noteBoundedUnverified(target);
                  logClientEvent('warn', 'session_bounded_unverified', {
                    sessionId: target,
                    status: 200,
                    attempt: verdict.attempt,
                  });
                  if (verdict.retry) void boundedFallbackRef.current?.(target, 'unbounded', verdict.attempt + 1);
                  else if (verdict.notify) setTailDataError(true);
                }
                return { value: metaBefore ?? detailRef.current, rerunAllowed: false };
              }
              const record = plan.record;
              {
                activeRuntime.observeDetailVersion(target, page.metaVersion, page.contentOrder);
                scheduleCachedTranscript(target, page, null);
                scheduleCachedTailSegment(target, recordToInput(record), record.currentEpoch);
                activeRuntime.observeDetailResponse(page);
                invalidateRestoreOnReplace(target, page);
                resetOlder();
                setMissingSessionId(null);
                const applied = apply(page);
                if (goalStamp) {
                  goalDetail?.current?.commit(target, page.summary.goal ?? null, goalStamp, page.summary.backend);
                }
                setWindowEpoch((epoch) => epoch + 1);
                if (!record.metadataComplete) tailRequestMetadataRef.current?.(record);
                setTailStateVersion((value) => value + 1);
                return { value: applied, rerunAllowed: true };
              }
            }
            // Versionless responses from an older server never create or
            // replace a tail record; a confirmed window stays on screen.
            if (activeRuntime && !versioned) {
              const existing = detailRef.current;
              if (activeRuntime.isConfirmed(target) && existing?.summary.id === target) {
                return { value: metaBefore ?? existing, rerunAllowed: false };
              }
              invalidateRestoreOnReplace(target, page);
              resetOlder();
              setMissingSessionId(null);
              scheduleCachedTranscript(target, page, null);
              const applied = apply(page);
              if (goalStamp) {
                goalDetail?.current?.commit(target, page.summary.goal ?? null, goalStamp, page.summary.backend);
              }
              setWindowEpoch((epoch) => epoch + 1);
              return { value: applied, rerunAllowed: true };
            }
            invalidateRestoreOnReplace(target, page);
            resetOlder();
            setMissingSessionId(null);
            scheduleCachedTranscript(target, page, null);
            const applied = apply(page);
            if (goalStamp) {
              goalDetail?.current?.commit(target, page.summary.goal ?? null, goalStamp, page.summary.backend);
            }
            setWindowEpoch((epoch) => epoch + 1);
            return { value: applied, rerunAllowed: true };
          } catch (error) {
            if (isPageHidden()) return { value: null, rerunAllowed: false };
            if (
              runtime?.active &&
              runtime.epoch &&
              runtime.boundedDetailSupported &&
              error instanceof ApiError &&
              (error.status === 503 || error.status === 422)
            ) {
              const bounded = (error.body?.bounded ?? {}) as Partial<BoundedDetail>;
              releaseBoundedGate();
              if (error.status === 503 || bounded.outcome === 'transient') {
                if (seq === detailReq.current && activeRef.current === target) {
                  const key = `${runtime.connGen}:${target}`;
                  const tried = boundedTransientAttemptsRef.current.get(key) ?? 0;
                  const reason = String(bounded.reason ?? 'transient');
                  const retryAfter = Math.max(50, bounded.retryAfterMs ?? error.retryAfterMs ?? 250);
                  logClientEvent('warn', 'session_tail_skip', {
                    sessionId: target,
                    reason,
                    scope: 'transient',
                    action: tried + 1 >= 2 ? 'notice' : 'refresh',
                    attempt: tried + 1,
                  });
                  if (tried + 1 >= 2) {
                    boundedTransientAttemptsRef.current.set(key, tried + 1);
                    setTailDataError(true);
                  } else {
                    boundedTransientAttemptsRef.current.set(key, tried + 1);
                    const timerKey = `bounded:${target}`;
                    const previousTimer = boundedRetryTimersRef.current.get(timerKey);
                    if (previousTimer !== undefined) clearTimeout(previousTimer);
                    const timer = setTimeout(() => {
                      boundedRetryTimersRef.current.delete(timerKey);
                      void boundedFallbackRef.current?.(target, reason, 2);
                    }, retryAfter);
                    boundedRetryTimersRef.current.set(timerKey, timer);
                  }
                }
                return { value: transcript.getMeta() ?? detailRef.current, rerunAllowed: false };
              }
              runtime.invalidateConfirmation(target);
              if (seq === detailReq.current && activeRef.current === target) {
                logClientEvent('warn', 'session_tail_skip', {
                  sessionId: target,
                  reason: String(bounded.reason ?? 'unavailable'),
                  scope: 'session',
                  action: 'notice',
                  attempt: 1,
                });
                reportOpenFailure(target, error);
              }
              return { value: transcript.getMeta() ?? detailRef.current, rerunAllowed: false };
            }
            if (
              seq === detailReq.current &&
              activeRef.current === target &&
              error instanceof ApiError &&
              error.status === 404
            ) {
              detailReq.current += 1;
              handleOpen404(target, true);
              // The bump above makes the finally skip its cleanup, but the page
              // loader is this request's; leaving it on would read as "loading"
              // forever next to the missing-session notice.
              setLoadingDetail(false);
              return { value: null, rerunAllowed: false };
            }
            if (seq === detailReq.current && activeRef.current === target) {
              reportOpenFailure(target, error);
            }
            return { value: null, rerunAllowed: true };
          } finally {
            releaseBoundedGate();
            if (seq === detailReq.current && activeRef.current === target) setLoadingDetail(false);
          }
        },
      });
      reloadRef.current = flight;
      return flight.promise;
    },
    [
      apply,
      beginDetailRequest,
      dispatchOpen,
      goalDetail,
      handleOpen404,
      invalidateRestoreOnReplace,
      reportOpenFailure,
      resetOlder,
      supersedeDetailFlights,
      transcript,
    ],
  );
  useEffect(() => {
    reloadDetailRef.current = reloadDetail;
  }, [reloadDetail]);

  const refreshDetail = useCallback(
    async (id?: string | null, force = false) => {
      if (isPageHidden()) return null;
      // A delta sent while the cache read is still running would see an empty
      // window and turn into a page request. Wait for the paint first.
      if (paintRef.current) await paintRef.current;
      if (isPageHidden()) return null;
      const target = id === undefined ? activeRef.current : id;
      const current = detailRef.current;
      const storedMeta = transcript.getMeta();
      const structure = storedMeta?.summary.id === target ? transcript.getStructure() : null;
      if (!target || !current || current.summary.id !== target || !structure || structure.rows.length === 0) {
        return reloadDetail(target, force);
      }
      const last = lastServerDesc(structure.rows);
      // A window of only folded notices has no row the server can page from.
      if (!last) return reloadDetail(target, force);
      const cursor = last.id;
      // Two callers ask at once on a cold start — the switch effect and the
      // first `sessions_changed` — and both would send the same cursor. Share
      // the request instead of paying for it twice. A broadcast that arrives
      // after the request went out joins it and makes it run a catch-up round
      // once the response lands.
      const inFlight = deltaRef.current;
      if (!force && inFlight && inFlight.key.id === target && inFlight.key.cursor === cursor) {
        return inFlight.join();
      }
      supersedeDetailFlights();
      const flight = runDetailFlight<TranscriptMeta | null, { id: string; cursor: string | null }>({
        initialKey: { id: target, cursor },
        canRerun: (current) =>
          deltaRef.current === current && current.seq === detailReq.current && activeRef.current === target,
        release: (current) => {
          if (deltaRef.current === current) deltaRef.current = null;
        },
        attempt: async (key, current) => {
          if (!key.cursor) {
            // The window has no server row left to page from; only a fresh
            // tail page can re-anchor it.
            return { value: await reloadDetail(target, true), rerunAllowed: false };
          }
          const seq = ++detailReq.current;
          const controller = beginDetailRequest();
          const goalStamp = goalDetail?.current?.stamp(target) ?? null;
          // This delta supersedes (and aborts) any page load still on the wire.
          // The window is already on screen, so the page loader no longer applies;
          // leaving it on would block the short-page fill and read as a stuck load.
          setLoadingDetail(false);
          dispatchOpen({ type: 'request-start', sessionId: target });
          try {
            current.markStarted(seq);
            const delta = await api.sessionDelta(target, key.cursor, controller.signal);
            if (seq !== detailReq.current || activeRef.current !== target || isPageHidden()) {
              return { value: null, rerunAllowed: false };
            }
            // The cursor is gone (a branch switch or rewind): only a fresh tail
            // page can re-anchor the window, and joining the page this delta
            // replaced would bring back the stale window.
            const metaBefore = transcript.getMeta();
            const knownOrder =
              metaBefore?.contentOrder ??
              (metaBefore?.summary.id === target ? tailRuntimeRef.current?.getRecord(target)?.contentOrder : undefined);
            if (delta.contentOrder && knownOrder) {
              const cmp = compareOrder(knownOrder, delta.contentOrder);
              if (cmp !== null && cmp > 0) {
                // Keep the newer window, but still run the catch-up round a
                // join asked for: the window may predate that broadcast.
                return { value: metaBefore, rerunAllowed: true };
              }
              if (
                cmp === 0 &&
                delta.metaVersion &&
                metaBefore?.metaVersion &&
                delta.metaVersion !== metaBefore.metaVersion
              ) {
                return { value: metaBefore, rerunAllowed: true };
              }
            }
            if (delta.reset) {
              invalidateOutline(target);
              return { value: await reloadDetail(target, true), rerunAllowed: false };
            }
            const base = detailRef.current;
            if (!base || base.summary.id !== target) {
              return { value: await reloadDetail(target, true), rerunAllowed: false };
            }
            // A branch switch (edited prompt, rewind) can leave the cursor id in
            // place: positional internal rows keep their id across branches, and
            // everything the client held before it belongs to the old branch.
            // Only a fresh page re-anchors the window. The last turn the window
            // knows must still exist in the server's turn list; a normal append
            // keeps it, so only a switch pays for the reload. A window cached
            // before the summary carried `lastTurnId` falls back to its own last
            // user row, so an upgrade does not keep the old branch on screen.
            const baseRows = transcript.getStructure()?.rows ?? structure.rows;
            let baseLastTurn = typeof base.summary.lastTurnId === 'string' ? base.summary.lastTurnId : undefined;
            if (baseLastTurn === undefined) {
              for (let i = baseRows.length - 1; i >= 0; i -= 1) {
                const row = baseRows[i];
                if (row?.kind === 'user') {
                  baseLastTurn = row.id;
                  break;
                }
              }
            }
            if (
              delta.turns &&
              typeof baseLastTurn === 'string' &&
              !delta.turns.some((turn) => turn.id === baseLastTurn)
            ) {
              // The cached copy is the old branch; painting it again would show
              // the replaced messages until the network answers.
              void deleteCachedTranscript(target);
              invalidateOutline(target);
              return { value: await reloadDetail(target, true), rerunAllowed: false };
            }
            // Rows rewritten in place (the open turn's plan card) keep their
            // id, so they replace instead of being appended. The store applies
            // the delta copy-on-write per item; a reader following the tail also
            // gets the same window cap as `trimTailWindow`.
            const shouldTrim = target === activeRef.current && followTail.current;
            if (shouldTrim) clearForwardBoundary(target);
            transcript.applyDelta({
              summary: delta.summary,
              items: delta.items,
              ...(delta.updatedItems ? { updatedItems: delta.updatedItems } : {}),
              ...(delta.turns ? { turns: delta.turns } : {}),
              ...(delta.tasks !== undefined ? { tasks: delta.tasks } : {}),
              ...(delta.tasksStale !== undefined ? { tasksStale: delta.tasksStale } : {}),
              ...(delta.tasksComplete !== undefined ? { tasksComplete: delta.tasksComplete } : {}),
              ...(delta.branches !== undefined ? { branches: delta.branches } : {}),
              ...(delta.metaVersion ? { metaVersion: delta.metaVersion } : {}),
              ...(delta.contentOrder ? { contentOrder: delta.contentOrder } : {}),
              ...(delta.stateOrder ? { stateOrder: delta.stateOrder } : {}),
              ...(delta.metadataComplete !== undefined ? { metadataComplete: delta.metadataComplete } : {}),
              ...(shouldTrim ? { trim: { maxRows: WINDOW_ROWS, pinned: liveRowIds?.current() } } : {}),
            });
            const next = transcript.getMeta() ?? base;
            detailRef.current = next;
            if (delta.items.some((item) => item.kind === 'compact')) {
              invalidateOutline(target);
            }
            const activeRuntime = tailRuntimeRef.current;
            if (activeRuntime?.observeDetailResponse(delta)) {
              setTailStateVersion((value) => value + 1);
            }
            if (delta.metaVersion && delta.contentOrder) {
              activeRuntime?.observeDetailVersion(target, delta.metaVersion, delta.contentOrder);
            }
            // The delta is server-confirmed content for the open session; a
            // remembered/cached legacy window becomes confirmed here once the
            // connection can treat HTTP content as authoritative, so unread
            // gating and reveal-latest can settle on this visit.
            dispatchOpen({
              type: 'content',
              sessionId: target,
              source: 'delta',
              unconfirmed: activeRuntime ? !activeRuntime.confirmsHttpContent(target) : false,
            });
            setMissingSessionId(null);
            // A copy whose start cursor is unknown (the tail chunk painted before
            // the whole cache read) must not be written back: it would lose the
            // cursor and strand the older rows. The cache write materializes the
            // full detail only when its coalesced flush runs, never per delta.
            if (!(next.hasMoreBefore && !next.before)) {
              scheduleCachedTranscript(
                target,
                () => {
                  const stored = transcript.getMeta();
                  if (!stored || stored.summary.id !== target) return null;
                  return transcript.getDetail();
                },
                null,
              );
            }
            if (goalStamp) {
              goalDetail?.current?.commit(target, delta.summary.goal ?? null, goalStamp, delta.summary.backend);
            }
            // A caller joining after this response starts the catch-up against
            // the window as it stands now, not the cursor this round consumed.
            const nextRows = transcript.getStructure()?.rows;
            const tail = nextRows ? lastServerDesc(nextRows) : undefined;
            current.updateKey({ id: target, cursor: tail?.id ?? null });
            return { value: next, rerunAllowed: true };
          } catch (error) {
            if (isPageHidden()) return { value: null, rerunAllowed: false };
            if (
              seq === detailReq.current &&
              activeRef.current === target &&
              error instanceof ApiError &&
              error.status === 404
            ) {
              detailReq.current += 1;
              handleOpen404(target, true);
              setLoadingDetail(false);
              return { value: null, rerunAllowed: false };
            }
            if (seq === detailReq.current && activeRef.current === target) {
              reportOpenFailure(target, error);
            }
            return { value: null, rerunAllowed: true };
          }
        },
      });
      deltaRef.current = flight;
      return flight.promise;
    },
    [
      apply,
      beginDetailRequest,
      clearForwardBoundary,
      dispatchOpen,
      goalDetail,
      handleOpen404,
      invalidateOutline,
      reloadDetail,
      liveRowIds,
      reportOpenFailure,
      supersedeDetailFlights,
      transcript,
    ],
  );

  const keepRunNotices = useCallback(
    (sessionId: string, runItems: Item[]) => {
      const current = materializeCurrent();
      if (!current || current.summary.id !== sessionId) return;
      const items = foldLocalNotices(current.items, runItems);
      if (items === current.items) return;
      const next = apply({ ...current, items });
      // Same rule as a delta: a window without a start cursor is not written back.
      if (!(next.hasMoreBefore && !next.before)) {
        scheduleCachedTranscript(
          sessionId,
          () => {
            const stored = transcript.getMeta();
            if (!stored || stored.summary.id !== sessionId) return null;
            return transcript.getDetail();
          },
          null,
        );
      }
    },
    [apply, materializeCurrent, transcript],
  );

  const trimWindow = useCallback(() => {
    if (!followTail.current) return;
    const current = materializeCurrent();
    if (!current || current.items.length <= WINDOW_ROWS) return;
    const next = trimTailWindow(current, WINDOW_ROWS, liveRowIds?.current());
    if (next === current) return;
    const applied = apply(next);
    clearForwardBoundary(applied.summary.id);
    if (!(applied.hasMoreBefore && !applied.before)) {
      scheduleCachedTranscript(applied.summary.id, next, null);
    }
  }, [apply, clearForwardBoundary, followTail, liveRowIds, materializeCurrent]);

  const loadOlder = useCallback(
    async (source: OlderPageSource = 'reader', explicit = false): Promise<OlderLoadResult> => {
      const target = activeRef.current;
      const base = detailRef.current;
      if (!target || !base || base.summary.id !== target) {
        return { ok: false, added: 0, empty: false, hasMoreBefore: false };
      }
      const hasMore = base.hasMoreBefore === true;
      // The guard reads the ref, not React state: two scroll events in the same
      // frame both see the state from before the first request set it.
      if (pendingOlderRef.current || olderInFlight.current) {
        return { ok: false, added: 0, empty: false, hasMoreBefore: hasMore };
      }
      if (!base.hasMoreBefore) return { ok: true, added: 0, empty: true, hasMoreBefore: false };
      // The failure entry is an explicit retry and must not be swallowed by
      // the cooldown that keeps automatic triggers from hammering a failing
      // endpoint.
      if (!olderRetryAllowed(olderRetryAt.current, Date.now(), explicit)) {
        return { ok: false, added: 0, empty: false, hasMoreBefore: hasMore };
      }
      if (explicit) olderRetryAt.current = 0;
      // An empty tail chunk has no row to use as a cursor. Reloading the page
      // gives the window one; joining a reload already on the wire keeps a
      // slow link from restarting the only request that can make progress.
      if (!base.before) {
        setLoadingOlder(true);
        const meta = await reloadDetail(target);
        if (!olderInFlight.current && !pendingOlderRef.current) setLoadingOlder(false);
        return {
          ok: meta !== null,
          added: 0,
          empty: false,
          hasMoreBefore: meta?.hasMoreBefore ?? hasMore,
        };
      }
      const cursor = base.before;
      const seq = ++olderReq.current;
      const controller = new AbortController();
      olderAbort.current = controller;
      olderInFlight.current = true;
      setLoadingOlder(true);
      const budget = pageBudget();
      try {
        const page = await api.sessionPage(target, {
          before: cursor,
          limit: budget.limit,
          maxBytes: budget.maxBytes,
          signal: controller.signal,
        });
        if (seq !== olderReq.current || activeRef.current !== target) {
          return { ok: false, added: 0, empty: false, hasMoreBefore: false };
        }
        if (page.reset) {
          // The cursor no longer exists (a branch switch or rewind); a fresh
          // tail page is the only way to re-anchor the window.
          void reloadDetail(target, true);
          return { ok: false, added: 0, empty: false, hasMoreBefore: hasMore };
        }
        if (page.items.length === 0) {
          // Nothing older on the server. It says nothing about what lies above
          // the window's own cursor, so keep that cursor instead of walking
          // back through rows the reader already has.
          const current = detailRef.current;
          if (current && current.summary.id === target && !page.hasMoreBefore && current.hasMoreBefore) {
            transcript.updateMeta({ hasMoreBefore: false, before: current.before ?? null });
            const updated = transcript.getMeta() ?? {
              ...current,
              hasMoreBefore: false,
              before: current.before ?? null,
            };
            detailRef.current = updated;
            const cached = memoryRef.current.get(target);
            if (cached) remember({ ...cached, hasMoreBefore: false, before: cached.before ?? null });
          }
          return {
            ok: true,
            added: 0,
            empty: true,
            hasMoreBefore: page.hasMoreBefore === true,
          };
        }
        // Hand the page to the app; it applies it as soon as no finger or
        // scrollbar drag owns the scroller. Whether it still connects to the
        // window is decided then, against the window as it stands.
        pendingOlderRef.current = { id: target, page, cursor, source };
        setPendingOlder({ source });
        return {
          ok: true,
          added: page.items.filter((item) => item.kind !== 'internal').length,
          empty: false,
          hasMoreBefore: page.hasMoreBefore === true,
        };
      } catch {
        // Keep the page on screen; the reader can scroll again to retry, but
        // not on the next scroll event of the same gesture.
        if (!controller.signal.aborted) olderRetryAt.current = Date.now() + OLDER_RETRY_COOLDOWN_MS;
        return { ok: false, added: 0, empty: false, hasMoreBefore: hasMore };
      } finally {
        // A reload that started meanwhile owns the flags now; clearing them
        // here would let a second page request through.
        if (seq === olderReq.current) {
          olderInFlight.current = false;
          if (olderAbort.current === controller) olderAbort.current = null;
          // A pending page keeps the indicator up until it is consumed.
          if (!pendingOlderRef.current) setLoadingOlder(false);
        }
      }
    },
    [reloadDetail, remember, transcript],
  );

  const loadFull = useCallback(
    async (id?: string | null) => {
      if (isPageHidden()) return null;
      const target = id === undefined ? activeRef.current : id;
      if (!target) return null;
      // The whole transcript replaces the window; any older page computed
      // against the window it replaces is dropped only once the response is
      // accepted, and any page/delta flight on the wire loses its registration.
      supersedeDetailFlights();
      const seq = ++detailReq.current;
      const controller = beginDetailRequest();
      const goalStamp = goalDetail?.current?.stamp(target) ?? null;
      setLoadingDetail(true);
      dispatchOpen({ type: 'request-start', sessionId: target });
      try {
        const result = await api.session(target, null, controller.signal);
        if (seq !== detailReq.current || activeRef.current !== target || isPageHidden()) return null;
        if (!result.data) return null;
        const runtime = tailRuntimeRef.current;
        const versioned = Boolean(result.data.metaVersion && result.data.contentOrder);
        if (runtime?.active && versioned) {
          const plan = planVersionedLoadFull(runtime, result.data);
          if (plan.kind === 'reject') return null;
          const record = plan.record;
          {
            runtime.observeDetailVersion(target, result.data.metaVersion, result.data.contentOrder);
            scheduleCachedTranscript(target, result.data, result.etag);
            scheduleCachedTailSegment(target, recordToInput(record), record.currentEpoch);
            runtime.observeDetailResponse(result.data);
            invalidateRestoreOnReplace(target, result.data);
            resetOlder();
            clearForwardBoundary(target);
            setMissingSessionId(null);
            const applied = apply(result.data);
            if (goalStamp) {
              goalDetail?.current?.commit(
                target,
                result.data.summary.goal ?? null,
                goalStamp,
                result.data.summary.backend,
              );
            }
            setWindowEpoch((epoch) => epoch + 1);
            if (!record.metadataComplete) tailRequestMetadataRef.current?.(record);
            setTailStateVersion((value) => value + 1);
            return applied;
          }
        }
        if (runtime?.active && !versioned) {
          // An older server's full response carries no version: it feeds the
          // window and cache but never creates or changes a tail record.
          scheduleCachedTranscript(target, result.data, result.etag);
          invalidateRestoreOnReplace(target, result.data);
          resetOlder();
          clearForwardBoundary(target);
          setMissingSessionId(null);
          const applied = apply(result.data);
          if (goalStamp) {
            goalDetail?.current?.commit(
              target,
              result.data.summary.goal ?? null,
              goalStamp,
              result.data.summary.backend,
            );
          }
          setWindowEpoch((epoch) => epoch + 1);
          return applied;
        }
        scheduleCachedTranscript(target, result.data, result.etag);
        invalidateRestoreOnReplace(target, result.data);
        resetOlder();
        clearForwardBoundary(target);
        setMissingSessionId(null);
        const applied = apply(result.data);
        if (goalStamp) {
          goalDetail?.current?.commit(target, result.data.summary.goal ?? null, goalStamp, result.data.summary.backend);
        }
        setWindowEpoch((epoch) => epoch + 1);
        return applied;
      } catch (error) {
        if (seq === detailReq.current && activeRef.current === target) {
          reportOpenFailure(target, error);
        }
        return null;
      } finally {
        if (seq === detailReq.current && activeRef.current === target) setLoadingDetail(false);
      }
    },
    [
      apply,
      beginDetailRequest,
      clearForwardBoundary,
      dispatchOpen,
      goalDetail,
      invalidateRestoreOnReplace,
      reportOpenFailure,
      resetOlder,
      scheduleCachedTailSegment,
      supersedeDetailFlights,
    ],
  );

  const loadToTarget = useCallback(
    async (
      id: string | null,
      targetItemId: string,
      options: { maxPages?: number; maxRows?: number; signal?: AbortSignal } = {},
    ): Promise<HistoryLoadOutcome> => {
      const target = id ?? activeRef.current;
      const maxPages = Math.max(0, options.maxPages ?? RESTORE_MAX_PAGES);
      const maxRows = Math.max(0, options.maxRows ?? RESTORE_MAX_ROWS);
      const base = target ? materializeCurrent() : null;
      const startRows = base && base.summary.id === target ? base.items.length : 0;
      const budgetRows = Math.min(maxRows, Math.max(0, WINDOW_ROWS - startRows));
      const stop = (result: HistoryLoadOutcome['result']): HistoryLoadOutcome => ({
        result,
        pages: 0,
        rows: 0,
        budgetPages: maxPages,
        budgetRows,
      });
      const previous = historyFlightRef.current;
      if (previous) {
        previous.reason = 'superseded';
        previous.controller.abort();
      }
      if (!target || !targetItemId || activeRef.current !== target) return stop('cancelled');
      if (!base || base.summary.id !== target) return stop('cancelled');
      if (windowContainsTarget(base, targetItemId)) return stop('found');
      if (options.signal?.aborted) return stop('cancelled');
      const controller = new AbortController();
      const flight: NonNullable<typeof historyFlightRef.current> = {
        id: target,
        targetId: targetItemId,
        controller,
        reason: null,
      };
      historyFlightRef.current = flight;
      // Ordinary older-page work belongs to a different trigger and would
      // either race or block the restore cursor; drop it now.
      resetOlder();
      const externalAbort = () => {
        if (historyFlightRef.current !== flight) return;
        if (flight.reason === null) flight.reason = 'reader';
        if (!controller.signal.aborted) controller.abort();
      };
      options.signal?.addEventListener('abort', externalAbort, { once: true });
      const budget = pageBudget();
      try {
        if (controller.signal.aborted) return stop('cancelled');
        const outcome = await loadHistoryToTarget({
          sessionId: target,
          targetId: targetItemId,
          startRows,
          pageLimit: budget.limit,
          maxPages,
          maxRows,
          signal: controller.signal,
          currentWindow: () => {
            if (activeRef.current !== target || historyFlightRef.current !== flight) return null;
            const current = materializeCurrent();
            return current && current.summary.id === target ? current : null;
          },
          fetchPage: ({ before, limit, signal }) =>
            api.sessionPage(target, {
              before,
              limit,
              maxBytes: budget.maxBytes,
              signal,
            }),
          applyPage: (next) => {
            if (historyFlightRef.current !== flight || controller.signal.aborted) return;
            if (activeRef.current !== target) return;
            const applied = apply(next);
            if (!(applied.hasMoreBefore && !applied.before)) {
              scheduleCachedTranscript(
                target,
                () => {
                  const stored = transcript.getMeta();
                  if (!stored || stored.summary.id !== target) return null;
                  const full = transcript.getDetail();
                  if (!full || (full.hasMoreBefore && !full.before)) return null;
                  return full;
                },
                null,
              );
            }
            windowVersion.current += 1;
          },
        });
        const settled = applyHistoryCancelReason(outcome, flight.reason);
        if (settled.result !== outcome.result) return settled;
        if (activeRef.current !== target) return { ...outcome, result: 'cancelled' };
        return settled;
      } finally {
        options.signal?.removeEventListener('abort', externalAbort);
        if (historyFlightRef.current === flight) historyFlightRef.current = null;
      }
    },
    [apply, materializeCurrent, resetOlder, transcript],
  );

  const cancelLoadAround = useCallback(() => {
    const flight = aroundFlightRef.current;
    if (!flight) return;
    aroundFlightRef.current = null;
    aroundSeqRef.current += 1;
    if (!flight.controller.signal.aborted) flight.controller.abort();
  }, []);

  const loadAround = useCallback(
    async (id: string | null, targetItemId: string): Promise<AroundLoadOutcome> => {
      const target = id ?? activeRef.current;
      if (!target || !targetItemId || activeRef.current !== target) {
        return { result: 'cancelled', pages: 0, rows: 0 };
      }
      const previous = aroundFlightRef.current;
      if (previous) {
        aroundFlightRef.current = null;
        previous.controller.abort();
      }
      // A restore loop and a jump window share the one transcript; the newer
      // intent wins.
      cancelLoadToTarget('reader', target);
      const controller = new AbortController();
      const flight = { id: target, targetId: targetItemId, controller, seq: ++aroundSeqRef.current };
      aroundFlightRef.current = flight;
      const isCurrent = () =>
        aroundFlightRef.current === flight &&
        flight.seq === aroundSeqRef.current &&
        activeRef.current === target &&
        !controller.signal.aborted;
      const budget = pageBudget();
      try {
        const page = await api.sessionPage(target, {
          around: targetItemId,
          limit: budget.limit,
          maxBytes: budget.maxBytes,
          signal: controller.signal,
        });
        if (!isCurrent()) return { result: 'cancelled', pages: 0, rows: 0 };
        if (page.reset) return { result: 'reset', pages: 1, rows: 0 };
        if (page.items.length === 0 || page.items.length > WINDOW_ROWS) {
          return { result: 'failed', pages: 1, rows: 0 };
        }
        supersedeDetailFlights();
        detailReq.current += 1;
        detailAbort.current?.abort();
        detailAbort.current = null;
        resetOlder();
        cancelLoadToTarget('reader', target);
        clearForwardBoundary(target);
        setMissingSessionId(null);
        setLoadingDetail(false);
        const applied = apply(page);
        if (!(applied.hasMoreBefore && !applied.before)) {
          scheduleCachedTranscript(
            target,
            () => {
              const stored = transcript.getMeta();
              if (!stored || stored.summary.id !== target) return null;
              return transcript.getDetail();
            },
            null,
          );
        }
        const runtime = tailRuntimeRef.current;
        if (runtime?.active) {
          runtime.observeDetailVersion(target, page.metaVersion, page.contentOrder);
          if (runtime.observeDetailResponse(page)) setTailStateVersion((value) => value + 1);
        }
        setWindowEpoch((epoch) => epoch + 1);
        return { result: 'found', pages: 1, rows: page.items.length };
      } catch (error) {
        if (!isCurrent() || isAbortError(error)) return { result: 'cancelled', pages: 0, rows: 0 };
        return { result: 'failed', pages: 1, rows: 0 };
      } finally {
        if (aroundFlightRef.current === flight) aroundFlightRef.current = null;
      }
    },
    [
      apply,
      cancelLoadToTarget,
      clearForwardBoundary,
      resetOlder,
      scheduleCachedTranscript,
      supersedeDetailFlights,
      transcript,
    ],
  );

  /**
   * Recover newer rows trimmed by a detached sliding window. The local forward
   * boundary is not a protocol cursor: the server page is requested with
   * `around` the boundary row, rows after the last overlap are appended, and
   * the oldest end is trimmed symmetrically to keep the hard window cap.
   */
  const loadForward = useCallback(
    async (explicit = false): Promise<ForwardLoadResult> => {
      const target = activeRef.current;
      const boundary = target ? forwardBoundariesRef.current.get(target) : undefined;
      if (!target || !boundary || activeRef.current !== target) {
        return { ok: true, added: 0, empty: true };
      }
      if (forwardInFlight.current) return { ok: false, added: 0, empty: false };
      if (!olderRetryAllowed(forwardRetryAt.current, Date.now(), explicit)) {
        return { ok: false, added: 0, empty: false };
      }
      if (explicit) forwardRetryAt.current = 0;
      const current = materializeCurrent();
      if (!current || current.summary.id !== target) return { ok: false, added: 0, empty: false };
      const seq = ++forwardSeq.current;
      const controller = new AbortController();
      forwardAbort.current = controller;
      forwardInFlight.current = true;
      setLoadingForward(true);
      const budget = pageBudget();
      try {
        const page = await api.sessionPage(target, {
          around: boundary,
          limit: budget.limit,
          maxBytes: budget.maxBytes,
          signal: controller.signal,
        });
        if (seq !== forwardSeq.current || activeRef.current !== target) {
          return { ok: false, added: 0, empty: false };
        }
        if (page.reset) {
          clearForwardBoundary(target);
          return { ok: false, added: 0, empty: false };
        }
        if (page.items.length === 0) {
          clearForwardBoundary(target);
          return { ok: true, added: 0, empty: true };
        }
        const latest = materializeCurrent();
        if (!latest || latest.summary.id !== target || forwardBoundariesRef.current.get(target) !== boundary) {
          return { ok: false, added: 0, empty: false };
        }
        const merged = mergeForwardPage(latest, page, WINDOW_ROWS);
        if (!merged) {
          clearForwardBoundary(target);
          return { ok: false, added: 0, empty: false };
        }
        if (merged.appended === 0) {
          clearForwardBoundary(target);
          return { ok: true, added: 0, empty: true };
        }
        scheduleCachedTranscript(target, merged.detail, null);
        windowVersion.current += 1;
        apply(merged.detail);
        const tail = lastServerDesc(transcript.getStructure()?.rows ?? []);
        setForwardBoundary(target, tail?.id ?? null);
        return { ok: true, added: merged.appended, empty: false };
      } catch {
        if (!controller.signal.aborted) forwardRetryAt.current = Date.now() + OLDER_RETRY_COOLDOWN_MS;
        return { ok: false, added: 0, empty: false };
      } finally {
        if (seq === forwardSeq.current) {
          forwardInFlight.current = false;
          if (forwardAbort.current === controller) forwardAbort.current = null;
          setLoadingForward(false);
        }
      }
    },
    [apply, clearForwardBoundary, materializeCurrent, scheduleCachedTranscript, setForwardBoundary, transcript],
  );

  const tailWaitRef = useRef<{ id: string; timer: number } | null>(null);
  const tailRequestMetadataRef = useRef<((record: CachedTailRecord) => void) | null>(null);
  const metadataGateRef = useRef(new TailMetadataGate());
  const appliedTailKeyRef = useRef(new Map<string, string>());
  /** Same-branch tail gaps are bridged automatically; at most one repair per active session. */
  const tailGapRepairRef = useRef<{ id: string; token: number } | null>(null);
  const tailGapRepairSeqRef = useRef(0);
  const tailGapRepairSessionRef = useRef<string | null>(null);
  const pendingTailGapRepairRef = useRef(new Map<string, string>());
  const triggerTailGapRepairRef = useRef<((id: string, reason: string) => void) | null>(null);

  const clearTailWait = useCallback((id?: string) => {
    const wait = tailWaitRef.current;
    if (!wait) return;
    if (id && wait.id !== id) return;
    window.clearTimeout(wait.timer);
    tailWaitRef.current = null;
  }, []);

  const applyTailRecordToActive = useCallback(
    (record: CachedTailRecord, allowReplace = false) => {
      const id = record.sessionId;
      if (id !== activeRef.current) return;
      const key = `${record.metaVersion}|${record.contentOrder.epoch}:${record.contentOrder.ms}:${record.contentOrder.seq}|${record.metadataComplete ? 'c' : 'p'}`;
      const storedMeta = transcript.getMeta();
      const sameStored =
        storedMeta?.summary.id === id &&
        storedMeta.metaVersion === record.metaVersion &&
        storedMeta.contentOrder !== undefined &&
        storedMeta.contentOrder.epoch === record.contentOrder.epoch &&
        storedMeta.contentOrder.ms === record.contentOrder.ms &&
        storedMeta.contentOrder.seq === record.contentOrder.seq;
      const currentStored = storedMeta?.summary.id === id ? transcript.getDetail() : null;
      const detail = tailRecordToDetail(record);
      const row = store.get(id);
      if (row) {
        const mergedSummary = mergeTailSummary(record.summary, row);
        if (mergedSummary) detail.summary = mergedSummary;
      }
      const dispatchContent = () =>
        dispatchOpen({
          type: 'content',
          sessionId: id,
          source: 'frame',
          unconfirmed: tailRuntimeRef.current?.isConfirmed(id) !== true,
          ...(record.items.length === 0 && !record.hasMoreBefore && (record.summary.messageCount ?? 0) === 0
            ? { emptySession: true }
            : {}),
        });
      // The key only describes the tail record; a switch back must still
      // materialize the remembered window even when the record is unchanged.
      if (appliedTailKeyRef.current.get(id) === key && sameStored && currentStored) {
        const merged = mergeTailWindowResult(currentStored, detail);
        if (sameDetailWindow(detailRef.current, currentStored, merged.detail)) {
          dispatchContent();
          return;
        }
      }
      appliedTailKeyRef.current.set(id, key);
      const remembered = memoryRef.current.get(id) ?? null;
      const base = selectTailMergeBase(id, currentStored, remembered);
      const merge = mergeTailWindowResult(base, detail);
      if (merge.kind === 'stale') {
        // A cached or unconfirmed tail record older than the window already
        // held here must not rewind it (its rows stop before the final reply
        // and its turns may lack the completed duration). Keep the newer
        // window intact and let confirmation/fallback reconcile the record.
        const applied = apply(merge.detail);
        detailRef.current = applied;
        if (!(applied.hasMoreBefore && !applied.before)) {
          scheduleCachedTranscript(
            id,
            () => {
              const stored = transcript.getMeta();
              if (!stored || stored.summary.id !== id) return null;
              const full = transcript.getDetail();
              if (!full || (full.hasMoreBefore && !full.before)) return null;
              return full;
            },
            null,
          );
        }
        setMissingSessionId(null);
        setLoadingDetail(false);
        return;
      }
      const historyInvalidated =
        base !== null && merge.kind === 'replaced' && tailReplacementInvalidatesHistory(base, detail);
      const gapReason = tailGapReason(base, detail, merge);
      // A same-branch tail whose `before` anchor is outside the loaded window
      // is a routine catch-up gap: keep the window visible while a delta from
      // its last server row bridges the missing rows, then re-merge the same
      // tail record. Only an unbridgeable gap falls back to replacement; a
      // proven reset, branch switch, or deleted history replaces immediately.
      if (gapReason !== null && !allowReplace) {
        setLoadingDetail(false);
        triggerTailGapRepairRef.current?.(id, gapReason);
        return;
      }
      if (historyInvalidated) {
        cancelLoadToTarget('reset');
        invalidateOutline(id);
      } else if (
        currentStored &&
        currentStored.summary.id === id &&
        detail.items.some(
          (item) => item.kind === 'compact' && !currentStored.items.some((previous) => previous.id === item.id),
        )
      ) {
        invalidateOutline(id);
      }
      if (merge.kind !== 'merged') {
        resetOlder();
        supersedeDetailFlights();
      }
      if (tailRuntimeRef.current?.isConfirmed(id)) clearTailWait(id);
      if (merge.kind !== 'merged' || followTail.current) clearForwardBoundary(id);
      const applied = apply(merge.detail);
      detailRef.current = applied;
      if (!(applied.hasMoreBefore && !applied.before)) {
        scheduleCachedTranscript(
          id,
          () => {
            const stored = transcript.getMeta();
            if (!stored || stored.summary.id !== id) return null;
            const full = transcript.getDetail();
            if (!full || (full.hasMoreBefore && !full.before)) return null;
            return full;
          },
          null,
        );
      }
      setMissingSessionId(null);
      setLoadingDetail(false);
      // Only a fresh/replaced window invalidates anchors and older prefetch;
      // a prefix-preserving tail merge keeps the loaded history and cursor.
      if (merge.kind !== 'merged') setWindowEpoch((epoch) => epoch + 1);
    },
    [
      apply,
      cancelLoadToTarget,
      clearTailWait,
      dispatchOpen,
      clearForwardBoundary,
      invalidateOutline,
      resetOlder,
      scheduleCachedTranscript,
      store,
      supersedeDetailFlights,
      transcript,
    ],
  );

  const repairTailGap = useCallback(
    async (id: string, token: number, initialReason: string) => {
      const runtime = tailRuntimeRef.current;
      if (!runtime) return;
      const pending = pendingTailGapRepairRef.current;
      const MAX_ATTEMPTS = 3;
      const current = () =>
        tailGapRepairRef.current?.token === token && activeRef.current === id ? tailGapRepairRef.current : null;
      const signature = () => {
        const rows = transcript.getStructure()?.rows;
        const last = rows ? lastServerDesc(rows) : undefined;
        return `${rows?.length ?? 0}:${last?.id ?? ''}`;
      };
      const evaluate = () => {
        const storedMeta = transcript.getMeta();
        const currentStored = storedMeta?.summary.id === id ? transcript.getDetail() : null;
        const record = tailRuntimeRef.current?.getRecord(id) ?? null;
        if (!record) return null;
        const base = selectTailMergeBase(id, currentStored, memoryRef.current.get(id) ?? null);
        const detail = tailRecordToDetail(record);
        const merge = mergeTailWindowResult(base, detail);
        return { record, merge, gap: tailGapReason(base, detail, merge) };
      };
      const logOutcome = (reason: string, result: 'bridged' | 'replaced' | 'failed') => {
        logClientEvent('warn', 'session_content_gap', { reason, result });
      };
      try {
        for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
          if (!current()) return;
          if (isPageHidden()) {
            pending.set(id, initialReason);
            return;
          }
          const state = evaluate();
          if (!state) {
            pending.delete(id);
            return;
          }
          if (state.gap === null) {
            pending.delete(id);
            logOutcome(initialReason, state.merge.kind === 'replaced' ? 'replaced' : 'bridged');
            applyTailRecordToActive(state.record);
            return;
          }
          const before = signature();
          const refreshed = await refreshDetail(id, true);
          if (!current()) return;
          if (isPageHidden()) {
            pending.set(id, state.gap);
            return;
          }
          if (!tailRuntimeRef.current?.getRecord(id)) {
            pending.delete(id);
            return;
          }
          if (refreshed === null) {
            const after = evaluate();
            if (after && after.gap === null) {
              pending.delete(id);
              logOutcome(initialReason, after.merge.kind === 'replaced' ? 'replaced' : 'bridged');
              applyTailRecordToActive(after.record);
              return;
            }
            // A real request failure keeps the old window and leaves the
            // standard degraded retry; the pending flag routes that retry
            // back through the bridge instead of a full reload.
            pending.set(id, state.gap);
            logOutcome(state.gap, 'failed');
            return;
          }
          if (signature() === before) break;
        }
        if (!current()) return;
        if (isPageHidden()) {
          pending.set(id, initialReason);
          return;
        }
        const state = evaluate();
        if (!state) {
          pending.delete(id);
          return;
        }
        pending.delete(id);
        if (state.gap === null) {
          logOutcome(initialReason, state.merge.kind === 'replaced' ? 'replaced' : 'bridged');
          applyTailRecordToActive(state.record);
          return;
        }
        // The delta could not reconnect the window (for example its cursor
        // was superseded without progress). The incoming tail is the newest
        // authoritative window; replace instead of stranding the reader.
        logOutcome(state.gap, 'replaced');
        applyTailRecordToActive(state.record, true);
      } finally {
        if (tailGapRepairRef.current?.token === token) tailGapRepairRef.current = null;
      }
    },
    [applyTailRecordToActive, refreshDetail, transcript],
  );

  const startTailGapRepair = useCallback(
    (id: string, reason: string) => {
      if (id !== activeRef.current) return;
      const pending = pendingTailGapRepairRef.current;
      if (isPageHidden()) {
        pending.set(id, reason);
        return;
      }
      pending.delete(id);
      if (tailGapRepairRef.current?.id === id) return;
      const token = ++tailGapRepairSeqRef.current;
      tailGapRepairRef.current = { id, token };
      void repairTailGap(id, token, reason);
    },
    [repairTailGap],
  );
  triggerTailGapRepairRef.current = startTailGapRepair;

  useEffect(() => {
    const retryPending = () => {
      if (isPageHidden()) return;
      const id = activeRef.current;
      if (!id) return;
      const reason = pendingTailGapRepairRef.current.get(id);
      if (reason === undefined) return;
      triggerTailGapRepairRef.current?.(id, reason);
    };
    document.addEventListener('visibilitychange', retryPending);
    window.addEventListener('online', retryPending);
    window.addEventListener('focus', retryPending);
    window.addEventListener('hermit:resume', retryPending);
    return () => {
      document.removeEventListener('visibilitychange', retryPending);
      window.removeEventListener('online', retryPending);
      window.removeEventListener('focus', retryPending);
      window.removeEventListener('hermit:resume', retryPending);
    };
  }, []);

  const requestTailMetadata = useCallback(
    (record: CachedTailRecord) => {
      if (record.metadataComplete) return;
      const runtime = tailRuntimeRef.current;
      if (!runtime?.active || !runtime.epoch) return;
      const id = record.sessionId;
      const gate = metadataGateRef.current;
      const flightKey = gate.begin(id, record.metaVersion);
      if (!flightKey) return;
      const epoch = runtime.epoch;
      api
        .sessionMetadataComplete(id, record.metaVersion)
        .then((response) => {
          if (!runtime.active || runtime.epoch !== epoch) return;
          if (response.metaVersion !== record.metaVersion) return;
          const current = runtime.getRecord(id);
          if (!current || current.metaVersion !== record.metaVersion) return;
          gate.succeed(flightKey);
          const updated = runtime.acceptCompleteMetadata(id, record.metaVersion, {
            turns: response.turns ?? [],
            branches: response.branches ?? [],
            ...(response.tasks !== undefined || response.tasksComplete === true ? { tasks: response.tasks ?? [] } : {}),
          });
          if (!updated) return;
          if (runtime.observeDetailResponse(response)) {
            setTailStateVersion((value) => value + 1);
          }
          scheduleCachedTailSegment(id, recordToInput(updated), updated.currentEpoch);
          if (activeRef.current === id) applyTailRecordToActive(updated);
          setTailStateVersion((value) => value + 1);
        })
        .catch(() => {
          // 409 stale means a newer content version is already on its way via
          // watch; other failures leave the partial metadata usable and back
          // off the same key instead of retrying on every render/push.
          gate.fail(flightKey);
        })
        .finally(() => {
          gate.finish(flightKey);
        });
    },
    [applyTailRecordToActive],
  );
  tailRequestMetadataRef.current = requestTailMetadata;

  const clearRetryTimer = useCallback((key: string) => {
    const timer = boundedRetryTimersRef.current.get(key);
    if (timer !== undefined) {
      clearTimeout(timer);
      boundedRetryTimersRef.current.delete(key);
    }
  }, []);

  const scheduleRetry = useCallback(
    (key: string, delayMs: number, run: () => void) => {
      clearRetryTimer(key);
      const timer = setTimeout(
        () => {
          boundedRetryTimersRef.current.delete(key);
          run();
        },
        Math.max(50, delayMs),
      );
      boundedRetryTimersRef.current.set(key, timer);
    },
    [clearRetryTimer],
  );

  const applyBoundedDetail = useCallback(
    (id: string, detail: SessionDetail, attempt: number) => {
      const runtime = tailRuntimeRef.current;
      if (!runtime?.active || !runtime.epoch) return;
      const bounded = detail.bounded;
      if (!bounded) {
        const verdict = runtime.noteBoundedUnverified(id);
        logClientEvent('warn', 'session_bounded_unverified', {
          sessionId: id,
          status: 200,
          attempt: verdict.attempt,
        });
        if (verdict.retry) {
          scheduleRetry(`bounded:${id}`, 250, () => void boundedFallbackRef.current?.(id, 'unbounded', attempt + 1));
        } else if (verdict.notify) {
          setTailDataError(true);
        }
        return;
      }
      if (bounded.outcome !== 'bounded') return;
      const accepted = runtime.acceptDetail(detail, runtime.epoch, { requireBounded: true });
      if (!accepted.accepted || !accepted.record) {
        if (accepted.reason === 'unbounded') {
          const verdict = runtime.noteBoundedUnverified(id);
          logClientEvent('warn', 'session_bounded_unverified', {
            sessionId: id,
            status: 200,
            attempt: verdict.attempt,
          });
          if (verdict.retry) {
            scheduleRetry(`bounded:${id}`, 250, () => void boundedFallbackRef.current?.(id, 'unbounded', attempt + 1));
          } else if (verdict.notify) {
            setTailDataError(true);
          }
        }
        return;
      }
      runtime.clearBoundedUnverified(id);
      clearRetryTimer(`bounded:${id}`);
      boundedTransientAttemptsRef.current.delete(`${runtime.connGen}:${id}`);
      setTailDataError(false);
      setUnreadGateVersion((value) => value + 1);
      setTailStateVersion((value) => value + 1);
      const record = accepted.record;
      scheduleCachedTailSegment(id, recordToInput(record), record.currentEpoch);
      if (id === activeRef.current) {
        clearTailWait(id);
        applyTailRecordToActive(record);
      }
    },
    [applyTailRecordToActive, clearRetryTimer, clearTailWait, scheduleRetry],
  );

  const boundedFallback = useCallback(
    async (id: string, reason: string, attempt = 1): Promise<void> => {
      if (id !== activeRef.current) return;
      const runtime = tailRuntimeRef.current;
      if (!runtime?.active || !runtime.epoch) return;
      if (!runtime.boundedDetailSupported) {
        handleTailUnavailableRef.current?.(id, `skip:${reason}:bounded-unsupported`);
        return;
      }
      const inflight = boundedFlightsRef.current.get(id);
      if (inflight) return inflight;
      const gen = runtime.connGen;
      const epoch = runtime.epoch;
      const run = (async () => {
        try {
          const response = await api.sessionBounded(id, { limit: 160 });
          if (!runtime.active || runtime.connGen !== gen || runtime.epoch !== epoch) return;
          if ('unchanged' in response && response.unchanged === true) {
            const bounded = response.bounded;
            if (bounded?.outcome === 'hidden') return;
            // current: keep the confirmed window; no overwrite or confirmation.
            return;
          }
          applyBoundedDetail(id, response as SessionDetail, attempt);
        } catch (error) {
          if (!runtime.active || runtime.connGen !== gen || runtime.epoch !== epoch) return;
          if (!(error instanceof ApiError)) {
            // Transport/network failure: no data notice; the connection state
            // and reconnect/reconcile own the retry.
            return;
          }
          const bounded = (error.body?.bounded ?? {}) as Partial<BoundedDetail>;
          if (error.status === 503 || bounded.outcome === 'transient') {
            const key = `${gen}:${id}`;
            const tried = boundedTransientAttemptsRef.current.get(key) ?? 0;
            const retryAfter = bounded.retryAfterMs ?? error.retryAfterMs ?? 250;
            logClientEvent('warn', 'session_tail_skip', {
              sessionId: id,
              reason: bounded.reason ?? reason,
              scope: 'transient',
              action: tried + 1 >= 2 ? 'notice' : 'refresh',
              attempt: tried + 1,
            });
            if (tried + 1 >= 2) {
              boundedTransientAttemptsRef.current.set(key, tried + 1);
              setTailDataError(true);
              return;
            }
            boundedTransientAttemptsRef.current.set(key, tried + 1);
            scheduleRetry(`bounded:${id}`, retryAfter, () => {
              void boundedFallbackRef.current?.(id, String(bounded.reason ?? reason), attempt + 1);
            });
            return;
          }
          if (error.status === 422 || bounded.outcome === 'unavailable') {
            runtime.invalidateConfirmation(id);
            setTailDataError(true);
            logClientEvent('warn', 'session_tail_skip', {
              sessionId: id,
              reason: bounded.reason ?? reason,
              scope: 'session',
              action: 'notice',
              attempt,
            });
          }
        }
      })().finally(() => {
        if (boundedFlightsRef.current.get(id) === run) boundedFlightsRef.current.delete(id);
      });
      boundedFlightsRef.current.set(id, run);
      return run;
    },
    [applyBoundedDetail, scheduleRetry],
  );
  const boundedFallbackRef = useRef<typeof boundedFallback | null>(null);
  boundedFallbackRef.current = boundedFallback;
  const handleTailUnavailableRef = useRef<((id: string, reason: string) => void) | null>(null);

  const refreshState = useCallback(async (id: string, options?: { gap?: boolean }): Promise<void> => {
    const runtime = tailRuntimeRef.current;
    if (!runtime?.active || !runtime.epoch || !runtime.stateWatchSupported) return;
    const gen = runtime.connGen;
    const epoch = runtime.epoch;
    const since = runtime.getObservation(id)?.stateOrder ?? null;
    try {
      const snapshot = await api.sessionState(id, since);
      if (!runtime.active || runtime.connGen !== gen || runtime.epoch !== epoch) return;
      if (snapshot.epoch !== runtime.epoch) return;
      if (snapshot.unchanged) {
        if (snapshot.stateGap === true && runtime.hasStateGap(id)) {
          runtime.clearStateGapFlag(id, snapshot.stateOrder);
          setTailStateVersion((value) => value + 1);
        }
        return;
      }
      const applied = runtime.acceptStateSnapshot(snapshot);
      if (snapshot.metaVersion && snapshot.contentOrder) {
        runtime.observeDetailVersion(id, snapshot.metaVersion, snapshot.contentOrder);
      }
      if (applied) {
        setTailStateVersion((value) => value + 1);
        setUnreadGateVersion((value) => value + 1);
      }
    } catch (error) {
      if (error instanceof ApiError && (error.status === 404 || error.status === 503 || error.status === 501)) return;
      if (options?.gap) return;
      const failure = new Error('session state reconcile failed') as Error & {
        classification?: FailureClassification;
      };
      failure.classification = classifyRequestFailure({
        connStatus: connectionRef.current.status,
        kind: error instanceof RequestTimeoutError ? 'timeout' : error instanceof ApiError ? 'http' : 'network',
        ...(error instanceof ApiError ? { httpStatus: error.status } : {}),
      });
      throw failure;
    }
  }, []);

  const triggerStateGap = useCallback(
    (id: string, localOrder: Order | null, remoteOrder: Order) => {
      const runtime = tailRuntimeRef.current;
      if (!runtime?.active || !runtime.stateWatchSupported) return;
      if (stateGapFlightsRef.current.has(id)) return;
      const localKey = localOrder ? `${localOrder.epoch}:${localOrder.ms}:${localOrder.seq}` : null;
      const remoteKey = `${remoteOrder.epoch}:${remoteOrder.ms}:${remoteOrder.seq}`;
      logClientEvent('warn', 'session_state_gap', {
        sessionId: id,
        localOrder: localKey ?? remoteKey,
        remoteOrder: remoteKey,
        action: 'snapshot',
      });
      stateGapFlightsRef.current.add(id);
      void refreshState(id, { gap: true }).finally(() => {
        stateGapFlightsRef.current.delete(id);
      });
    },
    [refreshState],
  );

  const triggerTailFallback = useCallback(
    (id: string, reason: string) => {
      if (id !== activeRef.current) return;
      const runtime = tailRuntimeRef.current;
      if (!runtime?.active) return;
      if (runtime.isConfirmed(id)) return;
      runtime.noteTailUnavailable(id);
      if (!runtime.claimFallback(id, reason)) return;
      clearTailWait(id);
      // With an existing server-backed window, refresh incrementally from its
      // last server row so loaded older pages and the reader's position stay.
      // Only a cold/missing window or one without a delta cursor reloads whole.
      const meta = transcript.getMeta();
      const structure = meta?.summary.id === id ? transcript.getStructure() : null;
      const current = detailRef.current;
      const canDelta =
        current?.summary.id === id &&
        !!structure &&
        structure.rows.length > 0 &&
        Boolean(lastServerDesc(structure.rows));
      if (canDelta) {
        void refreshDetail(id);
        return;
      }
      setLoadingDetail(true);
      dispatchOpen({ type: 'request-start', sessionId: id });
      void reloadDetail(id, true);
    },
    [clearTailWait, dispatchOpen, refreshDetail, reloadDetail, transcript],
  );

  const handleTailUnavailable = useCallback(
    (id: string, reason: string) => {
      if (id !== activeRef.current) return;
      tailRuntimeRef.current?.noteTailUnavailable(id);
      const meta = transcript.getMeta();
      const structure = meta?.summary.id === id ? transcript.getStructure() : null;
      const current = detailRef.current;
      const hasWindow = current?.summary.id === id && !!structure && structure.rows.length > 0;
      if (hasWindow) {
        // Capability/mode signal: this session uses the legacy HTTP path in
        // this connection. Keep a confirmed window and the reader's position
        // untouched; a cached/unconfirmed window needs one HTTP refresh so its
        // content can confirm instead of waiting for a tail lane that is gone.
        clearTailWait(id);
        const open = openStateRef.current;
        if (open.sessionId === id && open.unconfirmed === true) void refreshDetail(id);
        return;
      }
      triggerTailFallback(id, reason);
    },
    [clearTailWait, refreshDetail, triggerTailFallback],
  );
  handleTailUnavailableRef.current = handleTailUnavailable;

  /**
   * A switch-back whose memory copy was evicted paints the newest window
   * first, then restores the persisted full cache (including older pages) and
   * merges the newer tail into it. A different branch or a reset keeps the
   * tail window instead of resurrecting an anchor that no longer connects.
   */
  const hydrateCachedHistory = useCallback(
    async (id: string, isCurrent: () => boolean) => {
      const detailSeq = detailReq.current;
      const version = windowVersion.current;
      const cached = await readCachedTranscript(id);
      if (!isCurrent() || activeRef.current !== id) return;
      if (detailSeq !== detailReq.current || version !== windowVersion.current) return;
      if (!cached || cached.detail.summary.id !== id) return;
      const storedMeta = transcript.getMeta();
      const stored = storedMeta?.summary.id === id ? transcript.getDetail() : null;
      let next = cached.detail;
      if (stored) {
        const merge = mergeTailWindowResult(cached.detail, stored);
        next = merge.kind === 'merged' || merge.kind === 'stale' ? merge.detail : stored;
        if (next === stored) {
          remember(stored);
          return;
        }
      }
      if (!stored) {
        remember(next);
        transcript.replace(next);
        detailRef.current = metaOfDetail(next);
        dispatchOpen({
          type: 'content',
          sessionId: id,
          source: 'cache',
          unconfirmed: tailRuntimeRef.current?.isConfirmed(id) !== true,
        });
        return;
      }
      const applied = apply(next);
      detailRef.current = applied;
      if (!(applied.hasMoreBefore && !applied.before)) {
        scheduleCachedTranscript(id, next, null);
      }
    },
    [apply, dispatchOpen, remember, scheduleCachedTranscript, transcript],
  );

  const setTailConnection = useCallback(
    (next: {
      epoch?: string | null;
      supported: boolean;
      online: boolean;
      connGen?: number;
      boundedDetail?: boolean;
      stateWatch?: boolean;
    }) => {
      const runtime = tailRuntimeRef.current;
      if (!runtime) return;
      const { changed, epochChanged, connGenChanged } = runtime.setConnection({
        ...(next.epoch !== undefined ? { epoch: next.epoch } : {}),
        supported: next.supported,
        online: next.online,
        ...(next.connGen !== undefined ? { connGen: next.connGen } : {}),
        ...(next.boundedDetail !== undefined ? { boundedDetail: next.boundedDetail } : {}),
        ...(next.stateWatch !== undefined ? { stateWatch: next.stateWatch } : {}),
      });
      const coordinator = coordinatorRef.current;
      if (!next.online) {
        coordinator?.noteOffline();
        setDataErrorScopes([]);
        setTailDataError(false);
        for (const key of [...boundedRetryTimersRef.current.keys()]) clearRetryTimer(key);
        boundedTransientAttemptsRef.current.clear();
        stateGapFlightsRef.current.clear();
      } else if (coordinator) {
        coordinator.setConnection({ status: 'online', connGen: runtime.connGen, epoch: runtime.epoch });
      }
      if (!changed) return;
      if (epochChanged || connGenChanged || !next.online || !next.supported) {
        clearTailWait();
        appliedTailKeyRef.current.clear();
        metadataGateRef.current.clear();
      }
      if (runtime.epoch) void setCachedTailEpoch(runtime.epoch);
      setTailConnectionState({ epoch: runtime.epoch, supported: runtime.supported, online: runtime.online });
      setUnreadGateVersion((value) => value + 1);
      setTailStateVersion((value) => value + 1);
    },
    [clearTailWait],
  );

  const reconcile = useCallback(
    async (reason: ReconcileReason): Promise<void> => {
      const coordinator = coordinatorRef.current;
      if (!coordinator) return;
      const runtime = tailRuntimeRef.current;
      const status: ConnectionStatus = runtime?.online ? 'online' : connectionRef.current.status;
      coordinator.setConnection({
        status,
        connGen: runtime?.connGen ?? connectionRef.current.connGen,
        epoch: runtime?.epoch ?? null,
      });
      if (status !== 'online') return;
      const scopes = planReconcileScopes(reason, {
        visible: !isPageHidden(),
        activeSessionId: activeRef.current,
      });
      const handlers: Partial<Record<ReconcileScope, ReconcileHandler>> = {
        list: async () => {
          await refreshList({ throwOnError: true });
        },
        listState: async () => {
          await refreshList({ throwOnError: true });
        },
        activeState: async () => {
          const id = activeRef.current;
          if (!id) return;
          await refreshState(id);
        },
        activeContent: async () => {
          const id = activeRef.current;
          if (!id) return;
          const tail = tailRuntimeRef.current;
          if (tail?.active && tail.epoch && !tail.isFallbackSession(id)) {
            // Tail watch owns the active content pull. `hello` and session
            // switches resend it through the watch effect; recovery reasons
            // below have no membership change of their own, so resend once.
            if (
              reason === 'online' ||
              reason === 'visible' ||
              reason === 'resume' ||
              reason === 'focus' ||
              reason === 'manual'
            ) {
              setTailRetryVersion((value) => value + 1);
            }
            return;
          }
          await refreshDetail(id, true);
          const state = openStateRef.current;
          if (state.sessionId === id && (state.phase === 'failed' || state.phase === 'offline' || state.degraded)) {
            const error = new Error('session content reconcile failed') as Error & {
              classification?: FailureClassification;
            };
            error.classification =
              state.phase === 'offline' || state.degraded?.kind === 'offline' ? 'transport' : 'data';
            throw error;
          }
        },
        outline: async () => {
          const id = activeRef.current;
          if (!id) return;
          await refreshOutline(id);
          const outline = outlineStateRef.current;
          if (outline.sessionId === id && outline.status === 'error') {
            const error = new Error('outline reconcile failed') as Error & { classification?: FailureClassification };
            error.classification = 'data';
            throw error;
          }
        },
      };
      const runnable = scopes.filter((scope) => handlers[scope]);
      if (runnable.length === 0) return;
      setReconciling(true);
      try {
        await coordinator.reconcileScopes(reason, runnable, handlers);
      } finally {
        const allScopes: ReconcileScope[] = [
          'list',
          'activeContent',
          'activeState',
          'outline',
          'subagents',
          'systemPrompts',
          'listState',
        ];
        setDataErrorScopes(allScopes.filter((scope) => coordinator.scopeError(scope) === 'data'));
        setReconciling(coordinator.isReconciling());
        setReconcileVersion((value) => value + 1);
      }
    },
    [refreshDetail, refreshList, refreshOutline, refreshState],
  );

  const applyTailAck = useCallback(
    (message: TailAckMessage) => {
      const runtime = tailRuntimeRef.current;
      if (!runtime) return;
      const result = runtime.applyAck(message);
      if (result.confirmed.length === 0 && result.skipped.length === 0) return;
      setUnreadGateVersion((value) => value + 1);
      setTailStateVersion((value) => value + 1);
      for (const id of result.confirmed) {
        const record = runtime.getRecord(id);
        if (!record) continue;
        clearTailWait(id);
        clearRetryTimer(`bounded:${id}`);
        boundedTransientAttemptsRef.current.delete(`${runtime.connGen}:${id}`);
        if (id === activeRef.current) {
          setTailDataError(false);
          if (runtime.isConfirmed(id)) {
            applyTailRecordToActive(record);
            if (!record.metadataComplete) requestTailMetadata(record);
          }
        }
      }
      for (const id of result.skipped) {
        if (id !== activeRef.current) continue;
        if (runtime.boundedDetailSupported) {
          // The paired `session_tail_skip` frame carries the skip scope and
          // drives the bounded HTTP fallback; only mark the tail lane
          // unavailable here so a legacy reload cannot race that response.
          runtime.noteTailUnavailable(id);
        } else {
          handleTailUnavailable(id, 'ack-skipped');
        }
      }
    },
    [applyTailRecordToActive, clearRetryTimer, clearTailWait, handleTailUnavailable, requestTailMetadata],
  );

  const applyTailFrame = useCallback(
    (message: TailFrameMessage) => {
      const runtime = tailRuntimeRef.current;
      if (!runtime) return;
      const fallbackSummary = store.get(message.sessionId) ?? null;
      const result = runtime.acceptFrame(message, fallbackSummary);
      if (!result.accepted || !result.record) return;
      const record = result.record;
      setUnreadGateVersion((value) => value + 1);
      setTailStateVersion((value) => value + 1);
      scheduleCachedTailSegment(record.sessionId, recordToInput(record), record.currentEpoch);
      if (record.sessionId === activeRef.current) {
        clearTailWait(record.sessionId);
        clearRetryTimer(`bounded:${record.sessionId}`);
        boundedTransientAttemptsRef.current.delete(`${runtime.connGen}:${record.sessionId}`);
        setTailDataError(false);
        applyTailRecordToActive(record);
        if (!record.metadataComplete) requestTailMetadata(record);
        if (!record.updatedItemsComplete && runtime.claimFallback(record.sessionId, `updated:${record.metaVersion}`)) {
          void refreshDetail(record.sessionId);
        }
      }
    },
    [applyTailRecordToActive, clearRetryTimer, clearTailWait, refreshDetail, requestTailMetadata, store],
  );

  const applyTailSkip = useCallback(
    (message: TailSkipMessage) => {
      const runtime = tailRuntimeRef.current;
      if (!runtime) return;
      const result = runtime.acceptSkip(message);
      if (result.epochMismatch) return;
      const scope = result.scope ?? 'capability';
      const action = result.action ?? 'ignore';
      setUnreadGateVersion((value) => value + 1);
      setTailStateVersion((value) => value + 1);
      if (action !== 'dedup' && message.reason !== 'hidden') {
        logClientEvent('warn', 'session_tail_skip', {
          sessionId: message.sessionId,
          reason: message.reason,
          scope,
          action,
          ...(result.attempt !== undefined ? { attempt: result.attempt } : {}),
          ...(message.detail ? { detail: message.detail } : {}),
        });
      }
      if (action === 'notice') {
        if (message.sessionId === activeRef.current) setTailDataError(true);
        return;
      }
      if (action !== 'refresh') return;
      if (scope === 'transient') {
        // Keep the confirmed window; resend watch/state after the server's
        // retry hint so a transient budget/timeout never drops content.
        const delay = message.retryAfterMs ?? 500;
        scheduleRetry(`skip:${message.sessionId}`, delay, () => {
          if (!tailRuntimeRef.current?.active) return;
          setTailRetryVersion((value) => value + 1);
        });
        return;
      }
      if (scope === 'capability') {
        if (message.sessionId === activeRef.current) {
          handleTailUnavailable(message.sessionId, `skip:${message.reason}:capability`);
        }
        return;
      }
      // Session-scoped skip: only the active/visible session refreshes via the
      // bounded HTTP fallback; inactive sessions update state and revalidate
      // when opened.
      if (message.sessionId !== activeRef.current) return;
      if (runtime.boundedDetailSupported) {
        void boundedFallback(message.sessionId, message.reason, result.attempt ?? 1);
        return;
      }
      const orderKey = result.releaseOrder
        ? `${result.releaseOrder.epoch}:${result.releaseOrder.ms}:${result.releaseOrder.seq}`
        : '';
      handleTailUnavailable(message.sessionId, `skip:${message.reason}:${orderKey}`);
    },
    [boundedFallback, handleTailUnavailable, scheduleRetry],
  );

  const triggerStateGapRef = useRef(triggerStateGap);
  triggerStateGapRef.current = triggerStateGap;
  const applyTailState = useCallback((message: TailStateMessage) => {
    const runtime = tailRuntimeRef.current;
    if (!runtime) return;
    const previousOrder = runtime.getObservation(message.sessionId)?.stateOrder ?? null;
    if (runtime.acceptState(message)) {
      setTailStateVersion((value) => value + 1);
      setUnreadGateVersion((value) => value + 1);
      if (message.stateGap === true) {
        triggerStateGapRef.current(message.sessionId, previousOrder, message.stateOrder);
      }
    }
  }, []);

  const applyStateWatchAck = useCallback((message: { subscribed: string[]; truncated: string[] }) => {
    const runtime = tailRuntimeRef.current;
    if (!runtime?.active || message.truncated.length === 0) return;
    logClientEvent('info', 'state_watch_truncated', {
      connGen: runtime.connGen,
      requested: message.subscribed.length + message.truncated.length,
      subscribed: message.subscribed.length,
      truncated: message.truncated.length,
    });
    // Overflow sessions are not dropped silently: the list refresh carries
    // their authoritative summary/stateOrder through the listState fallback.
    void refreshListRef.current();
  }, []);

  const replaceActiveItem = useCallback(
    (item: Item): boolean => {
      if (!activeRef.current) return false;
      const meta = transcript.getMeta();
      if (!meta || meta.summary.id !== activeRef.current) return false;
      if (!transcript.getItem(item.id)) return false;
      return transcript.updateItem(item);
    },
    [transcript],
  );

  const buildTailWatch = useCallback(
    (activeId: string | null) => {
      const window = tailWindowBudget();
      const runtime = tailRuntimeRef.current;
      if (!runtime?.active) return { ids: [] as string[], known: [], ...window };
      const ids: string[] = [];
      const push = (id: string) => {
        if (ids.length >= TAIL_WATCH_MAX_IDS || ids.includes(id)) return;
        ids.push(id);
      };
      if (activeId) push(activeId);
      // Watch priority: active, unread, pinned, then the list's recent order.
      const rows = store
        .getListSnapshot()
        .filter((row) => row.id !== activeId && !row.archivedAt && row.messageCount > 0);
      const rank = (row: (typeof rows)[number]): number => {
        if (row.unreadAt) return 0;
        if (row.pinnedAt) return 1;
        return 2;
      };
      rows.sort((a, b) => rank(a) - rank(b));
      for (const row of rows) push(row.id);
      return { ids, known: runtime.knownEntries(ids), ...window };
    },
    [store],
  );

  const buildStateWatch = useCallback(
    (activeId: string | null) => {
      const runtime = tailRuntimeRef.current;
      if (!runtime?.active || !runtime.stateWatchSupported) {
        return { ids: [] as string[], known: [], max: SESSION_STATE_WATCH_MAX };
      }
      const ids: string[] = [];
      const push = (id: string) => {
        if (ids.length >= SESSION_STATE_WATCH_MAX || ids.includes(id)) return;
        ids.push(id);
      };
      if (activeId) push(activeId);
      // State watch priority mirrors tail watch: active, unread, pinned, then
      // the list's recent order. Overflow ids fall back through list stateOrder.
      const rows = store.getListSnapshot().filter((row) => row.id !== activeId && !row.archivedAt);
      const rank = (row: (typeof rows)[number]): number => {
        if (row.unreadAt) return 0;
        if (row.pinnedAt) return 1;
        return 2;
      };
      rows.sort((a, b) => rank(a) - rank(b));
      for (const row of rows) push(row.id);
      const known: Array<{ id: string; stateOrder: Order }> = [];
      for (const id of ids) {
        const stateOrder = runtime.getObservation(id)?.stateOrder ?? runtime.listStateOrder(id);
        if (stateOrder) known.push({ id, stateOrder });
      }
      return { ids, known, max: SESSION_STATE_WATCH_MAX };
    },
    [store],
  );

  const isTailConfirmed = useCallback((id: string) => tailRuntimeRef.current?.isConfirmed(id) === true, []);
  const isTailActive = useCallback(() => tailRuntimeRef.current?.active === true, []);
  const isUnreadVisible = useCallback(
    (summary: Pick<SessionSummary, 'id' | 'unreadAt' | 'unreadContentOrder' | 'unreadEpoch'>) =>
      tailRuntimeRef.current ? tailRuntimeRef.current.isUnreadVisible(summary) : true,
    [],
  );

  // Unread gate observation: remember when each unread order was first seen
  // and schedule one boundary wake-up so the timeout release is reactive.
  useEffect(() => {
    const runtime = tailRuntimeRef.current;
    if (!runtime) return;
    const deadline = runtime.observeUnreadGates(sessions, Date.now());
    if (deadline === null) return;
    const timer = window.setTimeout(
      () => {
        setUnreadGateVersion((value) => value + 1);
      },
      Math.max(0, deadline - Date.now()) + 5,
    );
    return () => window.clearTimeout(timer);
  }, [sessions, tailConnection, unreadGateVersion]);

  useEffect(() => {
    let cancelled = false;
    let revalidating = false;
    // A cache read that never settles must not leave the pane blank: after
    // this, treat it as a miss and let the splash and the list proceed.
    const revalidate = () => {
      if (cancelled || revalidating) return;
      revalidating = true;
      setCacheChecked(true);
      void refreshList();
    };
    const fallback = window.setTimeout(revalidate, 1500);

    // Paint the last known sidebar first, then revalidate. The ETag travels
    // with the cached list, so an unchanged list costs one 304.
    void (async () => {
      let cached: Awaited<ReturnType<typeof readCachedList>> = null;
      try {
        cached = await readCachedList();
      } catch {
        // A broken cache is a cache miss; revalidate below.
      }
      if (cancelled) return;
      window.clearTimeout(fallback);
      // A fallback revalidation already owns the list; painting this now would
      // replace newer data with an older snapshot.
      if (cached && !revalidating) {
        setProjects(cached.projects);
        commitSessions(() => cached.sessions);
        store.etag = cached.etag;
        setLoading(false);
      }
      revalidate();
    })();

    return () => {
      cancelled = true;
      window.clearTimeout(fallback);
    };
  }, [refreshList, commitSessions]);

  useEffect(() => {
    activeRef.current = activeSessionId;
    if (tailGapRepairSessionRef.current !== activeSessionId) {
      tailGapRepairSessionRef.current = activeSessionId;
      // Invalidate any bridge loop for the session we are leaving; switching
      // back re-detects a gap from its current window.
      tailGapRepairSeqRef.current += 1;
      tailGapRepairRef.current = null;
      pendingTailGapRepairRef.current.clear();
    }
    // A page request for the previous session must not land in this one, and
    // its bytes must stop competing for the link.
    cancelLoadToTarget('session');
    cancelLoadAround();
    cancelForwardLoad();
    abortOutlineFlight();
    resetOlder();
    const retainedBoundary = activeSessionId ? (forwardBoundariesRef.current.get(activeSessionId) ?? null) : null;
    setForwardBoundaryState(
      activeSessionId && retainedBoundary ? { sessionId: activeSessionId, itemId: retainedBoundary } : null,
    );
    detailAbort.current?.abort();
    supersedeDetailFlights();
    clearTailWait();
    const runtime = tailRuntimeRef.current;
    const mode = openModeFor(runtime);
    if (!activeSessionId) {
      detailReq.current += 1;
      transcript.replace(null);
      detailRef.current = null;
      setLoadingDetail(false);
      dispatchOpen({ type: 'select', sessionId: null, mode, remembered: false });
      return;
    }
    const id = activeSessionId;
    const remembered = memoryRef.current.has(id);
    if (openStateRef.current.sessionId !== id) {
      dispatchOpen({ type: 'select', sessionId: id, mode, remembered });
    } else {
      dispatchOpen({ type: 'connection', sessionId: id, mode, online: tailConnection.online });
      if (remembered && openStateRef.current.phase === 'offline') {
        dispatchOpen({ type: 'online', sessionId: id });
      }
    }
    const previousOpened = lastOpenedSessionRef.current;
    lastOpenedSessionRef.current = activeSessionId;
    if (runtime?.active && previousOpened !== activeSessionId) {
      // Opening/switching pulls authoritative state in parallel with content;
      // the state plane does not wait for (or depend on) the content window.
      void reconcile(previousOpened ? 'switch' : 'open');
    }
    if (runtime?.active) {
      // Tail mode: an unconfirmed persisted record paints first, then watch
      // confirmation reconciles it. A confirmed window is used as is, after
      // the persisted full cache restores older pages when memory was evicted.
      let cancelled = false;
      const hadMemory = memoryRef.current.has(id);
      let hydration: Promise<void> | null = null;
      const startHydration = (): Promise<void> => {
        if (hadMemory) return Promise.resolve();
        if (hydration) return hydration;
        const promise = hydrateCachedHistory(id, () => !cancelled).catch(() => {});
        hydration = promise;
        paintRef.current = promise;
        void promise.then(() => {
          if (paintRef.current === promise) paintRef.current = null;
        });
        return promise;
      };
      const confirmed = runtime.getConfirmedRecord(id);
      if (confirmed) {
        clearTailWait(id);
        setLoadingDetail(false);
        applyTailRecordToActive(confirmed);
        if (!confirmed.metadataComplete) requestTailMetadata(confirmed);
        if (!confirmed.updatedItemsComplete && runtime.claimFallback(id, `updated:${confirmed.metaVersion}`)) {
          void refreshDetail(id);
        }
        startHydration();
        return () => {
          cancelled = true;
          if (hydration && paintRef.current === hydration) paintRef.current = null;
          const stored = transcript.getMeta();
          if (stored && stored.summary.id === id) {
            const full = transcript.getDetail();
            if (full) remember(full);
          }
        };
      }
      const existing = runtime.getRecord(id);
      if (existing) {
        setLoadingDetail(true);
        applyTailRecordToActive(existing);
        dispatchOpen({ type: 'cache-hit', sessionId: id });
      } else {
        transcript.replace(null);
        detailRef.current = null;
        setLoadingDetail(true);
      }
      let cacheRead: Promise<void> | null = null;
      const tailRead = existing
        ? Promise.resolve()
        : readCachedTailSegment(id)
            .then((cached) => {
              if (cancelled || activeRef.current !== id) return;
              if (!cached) {
                dispatchOpen({ type: 'cache-miss', sessionId: id });
                return;
              }
              runtime.loadRecord(cached);
              const currentRecord = runtime.getRecord(id);
              if (!currentRecord) return;
              dispatchOpen({ type: 'cache-hit', sessionId: id });
              applyTailRecordToActive(currentRecord);
              if (runtime.isConfirmed(id) && !currentRecord.metadataComplete) requestTailMetadata(currentRecord);
            })
            .catch(() => {
              if (!cancelled && activeRef.current === id) dispatchOpen({ type: 'cache-miss', sessionId: id });
            });
      cacheRead = tailRead.then(() => {
        if (cancelled || activeRef.current !== id) return;
        return startHydration();
      });
      // A hello- or broadcast-triggered refresh must wait for this cache
      // read: reloading while it is pending would flip the open state to
      // `waiting` and paint the centre loading hint over a hit about to land.
      paintRef.current = cacheRead;
      void cacheRead.then(() => {
        if (paintRef.current === cacheRead) paintRef.current = null;
      });
      const timer = window.setTimeout(() => {
        if (cancelled || activeRef.current !== id) return;
        if (runtime.getConfirmedRecord(id)) return;
        triggerTailFallback(id, 'confirm-timeout');
      }, 2500);
      tailWaitRef.current = { id, timer };
      return () => {
        cancelled = true;
        if (cacheRead && paintRef.current === cacheRead) paintRef.current = null;
        if (hydration && paintRef.current === hydration) paintRef.current = null;
        clearTailWait(id);
        const stored = transcript.getMeta();
        if (stored && stored.summary.id === id) {
          const full = transcript.getDetail();
          if (full) remember(full);
        }
      };
    }
    // Memory first: the render already picked it up, this only clears the
    // loading flag and starts the revalidation below.
    const rememberedDetail = memoryRef.current.get(id);
    if (rememberedDetail) {
      detailRef.current = metaOfDetail(rememberedDetail);
      transcript.replace(rememberedDetail);
      setLoadingDetail(false);
    } else {
      transcript.replace(null);
      detailRef.current = null;
      setLoadingDetail(true);
    }
    let cancelled = false;
    const paint = (async () => {
      // A request that started before this effect owns the transcript once it
      // lands; painting cache over it would replace newer data with older. A
      // prepended page is such a change even though it does not bump the
      // request sequence.
      const seq = detailReq.current;
      const version = windowVersion.current;
      if (!rememberedDetail) {
        await paintCachedTranscript(
          id,
          { tail: readCachedTranscriptTail, full: readCachedTranscript },
          () => cancelled || activeRef.current !== id || detailReq.current !== seq || windowVersion.current !== version,
          (painted) => {
            remember(painted.detail);
            detailRef.current = metaOfDetail(painted.detail);
            transcript.replace(painted.detail);
            setMissingSessionId(null);
            dispatchOpen({ type: 'content', sessionId: id, source: 'cache', unconfirmed: true });
          },
          waitForDeviceDisplay,
        );
      }
    })().catch(() => {
      // The cache is best effort; a failed read must not block revalidation.
    });
    // Revalidation waits for this: the socket connects long before a phone
    // finishes reading IndexedDB, and a `hello`-triggered delta that overtakes
    // the paint finds an empty detail and pays for a whole page instead.
    paintRef.current = paint;
    void paint.then(() => {
      if (paintRef.current === paint) paintRef.current = null;
    });
    void (async () => {
      await paint;
      if (cancelled || activeRef.current !== id) return;
      dispatchOpen({ type: 'cache-miss', sessionId: id });
      // Revalidate with a delta: a transcript that grew while the app was away
      // costs only the new rows, not the whole file. The delta path also
      // returns `reset` when the cached copy no longer connects, which is the
      // one case that needs a fresh page.
      const current = detailRef.current;
      const rows = transcript.getStructure()?.rows;
      if (current?.summary.id === id && rows && rows.length > 0) void refreshDetail(id);
      else void reloadDetail(id);
    })();
    return () => {
      cancelled = true;
      if (paintRef.current === paint) paintRef.current = null;
      // A delta updates the store without materializing or remembering the
      // full detail; stash the leaving session once so switching back is
      // instant and shows the latest rows.
      const stored = transcript.getMeta();
      if (stored && stored.summary.id === id) {
        const full = transcript.getDetail();
        if (full) remember(full);
      }
    };
  }, [
    activeSessionId,
    abortOutlineFlight,
    applyTailRecordToActive,
    cancelForwardLoad,
    cancelLoadAround,
    cancelLoadToTarget,
    clearTailWait,
    dispatchOpen,
    hydrateCachedHistory,
    reconcile,
    refreshDetail,
    reloadDetail,
    remember,
    requestTailMetadata,
    resetOlder,
    supersedeDetailFlights,
    tailConnection.epoch,
    tailConnection.online,
    tailConnection.supported,
    transcript,
    triggerTailFallback,
  ]);

  const retryOpen = useCallback(() => {
    const target = activeRef.current;
    if (!target) return;
    const current = openStateRef.current;
    if (!current.degraded && current.phase !== 'failed' && current.phase !== 'offline' && current.phase !== 'missing') {
      return;
    }
    if (current.content === 'none' && current.phase === 'failed' && !current.retryable) return;
    clearOpenRetry();
    openRetryAttemptsRef.current = 0;
    dispatchOpen({ type: 'retry', sessionId: target });
    setMissingSessionId(null);
    const gapReason = pendingTailGapRepairRef.current.get(target);
    if (gapReason !== undefined) {
      triggerTailGapRepairRef.current?.(target, gapReason);
      return;
    }
    void reloadDetail(target, true);
  }, [clearOpenRetry, dispatchOpen, reloadDetail]);

  const markLiveContent = useCallback(
    (sessionId: string | null, present: boolean) => {
      if (!sessionId) return;
      dispatchOpen(present ? { type: 'live-content', sessionId } : { type: 'live-content-cleared', sessionId });
    },
    [dispatchOpen],
  );

  useEffect(() => {
    return () => clearOpenRetry();
  }, [clearOpenRetry]);

  useEffect(() => {
    const onOnline = () => {
      const id = activeRef.current;
      if (!id) return;
      const current = openStateRef.current;
      if (current.phase !== 'offline' && current.degraded?.kind !== 'offline') return;
      dispatchOpen({ type: 'online', sessionId: id });
      void reloadDetail(id, true);
    };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [dispatchOpen, reloadDetail]);

  const effectiveOpenState = useMemo(() => {
    if (openState.sessionId === activeSessionId) return openState;
    return reduceSessionOpen(openState, {
      type: 'select',
      sessionId: activeSessionId,
      mode: openModeFor(tailRuntimeRef.current),
      remembered: activeSessionId ? memoryRef.current.has(activeSessionId) : false,
    });
  }, [activeSessionId, openState, tailConnection, tailStateVersion]);

  const updateSessionLocal = useCallback(
    (session: SessionSummary) => {
      tailRuntimeRef.current?.setObservationSummary(session.id, session);
      const epoch = store.beginLocalEpoch();
      const inList = store.has(session.id);
      const existing = store.overlays.get(session.id);
      const merged = mergeLocalReplaceOverlay(existing, session, epoch);
      if (inList) store.overlays.set(session.id, merged.overlay);
      // Replace-only: a locally updated session must not reappear in another
      // sidebar group before the next server refresh.
      store.updateLocal(merged.row);
      store.etag = null;
      const previous = memoryRef.current.get(session.id)?.summary;
      if (existing?.kind === 'patch' && existing.sticky) {
        if (previous) {
          rememberSummary(session.id, {
            ...merged.row,
            ...(merged.row.context === undefined && previous.context !== undefined
              ? { context: previous.context }
              : {}),
            ...(merged.row.goal === undefined && previous.goal !== undefined ? { goal: previous.goal } : {}),
            ...(merged.row.lastTurnId === undefined && previous.lastTurnId !== undefined
              ? { lastTurnId: previous.lastTurnId }
              : {}),
          });
        }
        return;
      }
      if (previous) {
        // Replace, don't spread: the server returns a complete summary, and a
        // spread would keep a field the server just removed (`unreadAt` when a
        // mark is cleared). The sidebar list is compact (no goal/context/last
        // turn id), so keep the detail copy's values when the update omits them.
        const summary: SessionSummary = {
          ...merged.row,
          ...(merged.row.context === undefined && previous.context !== undefined ? { context: previous.context } : {}),
          ...(merged.row.goal === undefined && previous.goal !== undefined ? { goal: previous.goal } : {}),
          ...(merged.row.lastTurnId === undefined && previous.lastTurnId !== undefined
            ? { lastTurnId: previous.lastTurnId }
            : {}),
        };
        rememberSummary(session.id, summary);
      }
    },
    [rememberSummary, store],
  );

  const patchSessionLocal = useCallback(
    (sessionId: string, patch: Partial<SessionSummary>) => {
      tailRuntimeRef.current?.patchObservationSummary(sessionId, patch);
      const epoch = store.beginLocalEpoch();
      const inList = store.has(sessionId);
      if (inList) {
        const next = mergeLocalPatchOverlay(store.overlays.get(sessionId), patch, epoch);
        if (next) store.overlays.set(sessionId, next);
      }
      store.patchLocal(sessionId, patch);
      store.etag = null;
      const cached = memoryRef.current.get(sessionId);
      if (!cached) return;
      rememberSummary(sessionId, applySessionPatch(cached.summary, patch));
    },
    [rememberSummary, store],
  );

  const applyServerActivity = useCallback(
    (sessionId: string, activity: SessionActivity | null) => {
      store.applyServerActivity(sessionId, activity);
      const cached = memoryRef.current.get(sessionId);
      if (!cached || sameActivityValue(cached.summary.activity, activity)) return;
      const summary: SessionSummary =
        activity === null
          ? (({ activity: _removed, ...rest }) => rest)(cached.summary)
          : { ...cached.summary, activity };
      const next = { ...cached, summary };
      remember(next);
      if (transcript.getMeta()?.summary.id === sessionId) {
        transcript.updateSummary(summary);
        detailRef.current = transcript.getMeta() ?? detailRef.current;
      }
    },
    [remember, store, transcript],
  );

  /**
   * Apply the control returned by an action endpoint. The server does not
   * broadcast the action's own response, so this updates the list entity and
   * the cached detail summary immediately; a following refresh confirms it.
   */
  const applyServerControl = useCallback(
    (sessionId: string, control: SessionControl | null) => {
      store.applyServerControl(sessionId, control);
      const cached = memoryRef.current.get(sessionId);
      if (!cached) return;
      const currentControl = cached.summary.control;
      if (control === null ? currentControl === undefined : sameValue(currentControl, control)) return;
      const summary: SessionSummary =
        control === null ? (({ control: _removed, ...rest }) => rest)(cached.summary) : { ...cached.summary, control };
      const next = { ...cached, summary };
      remember(next);
      if (transcript.getMeta()?.summary.id === sessionId) {
        transcript.updateSummary(summary);
        detailRef.current = transcript.getMeta() ?? detailRef.current;
      }
    },
    [remember, store, transcript],
  );

  const removeSessionLocal = useCallback(
    (id: string) => {
      removeLocalSessionRow(id);
    },
    [removeLocalSessionRow],
  );

  const clearMissing = useCallback(() => setMissingSessionId(null), []);

  // Window teardown: abort in-flight requests and clear the coalescing timer.
  // The Provider disposes the stores themselves (subscriptions, indexes).
  useEffect(
    () => () => {
      store.clearDeltaFlush();
      detailAbort.current?.abort();
      olderAbort.current?.abort();
      detailAbort.current = null;
      olderAbort.current = null;
      supersedeDetailFlights();
      listRef.current = null;
      listDeltaRef.current = null;
      paintRef.current = null;
      pendingOlderRef.current = null;
      flushChangesRef.current = () => {};
    },
    [store, supersedeDetailFlights],
  );

  return {
    projects,
    sessions,
    structureVersion,
    detail: shownDetail,
    structure: shownStructure,
    preferences,
    configRecovery,
    deviceDefaults,
    loading,
    cacheChecked,
    indexBuilding,
    loadingDetail,
    loadingOlder,
    pendingOlder,
    windowEpoch,
    unauthorized,
    missingSessionId,
    refreshList,
    sessionsChanged,
    observeServerHello,
    reloadDetail,
    refreshDetail,
    keepRunNotices,
    trimWindow,
    loadOlder,
    consumeOlder,
    discardOlder,
    forwardBoundary: forwardBoundary?.sessionId === activeSessionId ? forwardBoundary.itemId : null,
    loadingForward,
    loadForward,
    cancelForwardLoad,
    loadToTarget,
    cancelLoadToTarget,
    loadAround,
    cancelLoadAround,
    outline: outlineState.sessionId === activeSessionId ? outlineState : emptyOutlineState(activeSessionId),
    refreshOutline,
    loadMoreOutline,
    invalidateOutline,
    loadFull,
    tailConnection,
    setTailConnection,
    reconcile,
    reconciling,
    reconcileVersion,
    dataErrorScopes,
    tailDataError,
    tailRetryVersion,
    tailObservation: activeSessionId ? (tailRuntimeRef.current?.getObservation(activeSessionId) ?? null) : null,
    applyTailAck,
    applyTailFrame,
    applyTailSkip,
    applyTailState,
    applyStateWatchAck,
    replaceActiveItem,
    buildTailWatch,
    buildStateWatch,
    openState: effectiveOpenState,
    markLiveContent,
    retryOpen,
    isTailConfirmed,
    isTailActive,
    isUnreadVisible,
    unreadGateVersion,
    updateSessionLocal,
    patchSessionLocal,
    applyServerActivity,
    applyServerControl,
    removeSessionLocal,
    overrideProjectName,
    commitProjectName,
    applyServerPreferences,
    applyOptimisticPreferences,
    beginPreferenceWrite,
    settlePreferenceWrite,
    endPreferenceWrite,
    runPreferenceWrite,
    enqueueSessionMutation,
    clearMissing,
    setUnauthorized,
  };
}
