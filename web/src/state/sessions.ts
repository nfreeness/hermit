import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  splitPreferences,
  type AccountPreferences,
  type AgentBackend,
  type ConfigRecoveryInfo,
  type DeviceDefaults,
  type GoalState,
  type Item,
  type Preferences,
  type ProjectInfo,
  type SessionActivity,
  type SessionDetail,
  type SessionSummary,
} from '@hermit/protocol';
import { api, ApiError, UnauthorizedError } from '../api';
import { adoptServerDefaults, isDeviceDisplayReady, subscribeDevicePrefs } from '../prefs/store';
import { isPhoneLayout } from '../utils/media';
import { mergePartialProjects } from '../utils/projectPaths';
import { paintCachedTranscript } from './cachePaint';
import { MEMORY_ROWS, MEMORY_SESSIONS, WINDOW_ROWS, evictWeighted, totalWeight } from './memoryBudget';
import { applyUpdatedItems, foldLocalNotices, lastServerRow, mergeOlderPage, trimTailWindow } from './transcriptPage';
import {
  applyServerDeltaList,
  applyServerFullList,
  isStaleRevision,
  nextAppliedRevision,
  pruneConfirmedOverlays,
  type LocalOverlay,
  type ActivityOverrides,
} from './sessionListSync';
import {
  deleteCachedTranscript,
  hasCachedList,
  readCachedList,
  readCachedTranscript,
  readCachedTranscriptTail,
  scheduleCachedList,
  scheduleCachedTranscript,
  writeCachedList,
} from './sessionCache';

/**
 * Apply a delta to the loaded window.
 *
 * Item ids are transcript row identities, so an id the window already holds is
 * the same row, revised — a tool result folded into its tool block, a pending
 * tool that started running. Replacing it is what lets another client's turn
 * update without reloading the page; everything else is appended.
 */
function sameActivityValue(a: SessionSummary['activity'] | undefined, b: SessionActivity | null): boolean {
  const next = b ?? undefined;
  if (a === next) return true;
  if (!a || !next || a.kind !== next.kind) return false;
  if (a.kind === 'waiting' && next.kind === 'waiting') return a.reason === next.reason;
  if (a.kind === 'thinking' && next.kind === 'thinking') return a.text === next.text;
  if (a.kind === 'reply' && next.kind === 'reply') return a.text === next.text;
  if (a.kind === 'tool' && next.kind === 'tool') {
    if (a.name !== next.name) return false;
    const aKeys = Object.keys(a.input);
    const bKeys = Object.keys(next.input);
    return aKeys.length === bKeys.length && aKeys.every((key) => a.input[key] === next.input[key]);
  }
  return false;
}

function mergeDeltaItems(base: Item[], incoming: Item[]): Item[] {
  if (incoming.length === 0) return base;
  const revised = new Map(incoming.map((item) => [item.id, item]));
  const used = new Set<string>();
  const merged = base.map((item) => {
    const replacement = revised.get(item.id);
    if (!replacement) return item;
    used.add(item.id);
    return replacement;
  });
  for (const item of incoming) {
    if (!used.has(item.id)) merged.push(item);
  }
  return merged;
}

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

/**
 * Conversations kept parsed in memory. Switching back to one is then a render,
 * not an IndexedDB read plus a revalidation round trip — the difference between
 * "instant" and "a second of spinner" on a phone. The row budget in
 * `memoryBudget` keeps those conversations from adding up to a heap the window
 * cannot afford, and the conversation on screen is never evicted.
 */
type ListResult = { projects: ProjectInfo[]; sessions: SessionSummary[] } | null;

type PreferenceSource = 'hello' | 'command' | 'external' | 'refresh';

/**
 * Why an older page was fetched. A reader page keeps the reading position and
 * is dropped if the reader returns to the tail; an auto page fills a window
 * too short to scroll and must always be applied.
 */
export type OlderPageSource = 'reader' | 'auto';

interface SessionsData {
  projects: ProjectInfo[];
  sessions: SessionSummary[];
  detail: SessionDetail | null;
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
  refreshList: () => Promise<{ projects: ProjectInfo[]; sessions: SessionSummary[] } | null>;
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
  reloadDetail: (id?: string | null, force?: boolean) => Promise<SessionDetail | null>;
  /**
   * Ask the server what was written after the last row on screen and append
   * it. Falls back to a page load when nothing is loaded yet or the transcript
   * was compacted since. `force` starts a new request instead of joining one
   * that may have been stamped before the connection generation changed.
   */
  refreshDetail: (id?: string | null, force?: boolean) => Promise<SessionDetail | null>;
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
  loadOlder: (source?: OlderPageSource) => Promise<void>;
  /**
   * Prepend the page fetched by `loadOlder` to the window as it stands now.
   * Returns whether rows were actually added; false when the cursor is gone or
   * the page was entirely overlap, in which case the caller must drop its
   * scroll anchor.
   */
  consumeOlder: (id?: string | null) => boolean;
  /** Drop the fetched page and abort anything in flight. */
  discardOlder: (id?: string | null) => void;
  /**
   * Replace the loaded window with the whole transcript. Only a jump to a row
   * outside the window needs it; scrolling never does.
   */
  loadFull: (id?: string | null) => Promise<SessionDetail | null>;
  updateSessionLocal: (session: SessionSummary) => void;
  patchSessionLocal: (sessionId: string, patch: Partial<SessionSummary>) => void;
  /**
   * Apply the server's lightweight live-run activity for one session, or
   * clear it when the run ended. Server-originated, so it never creates a
   * local overlay or invalidates the list ETag.
   */
  applyServerActivity: (sessionId: string, activity: SessionActivity | null) => void;
  removeSessionLocal: (id: string) => void;
  applyServerPreferences: (preferences: Preferences, source?: PreferenceSource) => void;
  /** Local-only write; never invents a revision or epoch. */
  applyOptimisticPreferences: (updater: (current: AccountPreferences | null) => AccountPreferences | null) => void;
  /** Protects optimistic sidebar edits from concurrent GET/WS snapshots. */
  beginSidebarOp: () => void;
  endSidebarOp: () => void;
  clearMissing: () => void;
  setUnauthorized: (value: boolean) => void;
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
): SessionsData {
  const [projects, setProjects] = useState<ProjectInfo[]>([]);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [detail, setDetail] = useState<SessionDetail | null>(null);
  const [preferences, setPreferences] = useState<AccountPreferences | null>(null);
  const [configRecovery, setConfigRecovery] = useState<ConfigRecoveryInfo | null>(null);
  const [deviceDefaults, setDeviceDefaults] = useState<DeviceDefaults | null>(null);
  const [loading, setLoading] = useState(true);
  const [cacheChecked, setCacheChecked] = useState(false);
  const [indexBuilding, setIndexBuilding] = useState(false);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [pendingOlder, setPendingOlder] = useState<{ source: OlderPageSource } | null>(null);
  const [windowEpoch, setWindowEpoch] = useState(0);
  const [unauthorized, setUnauthorized] = useState(false);
  const [missingSessionId, setMissingSessionId] = useState<string | null>(null);
  const activeRef = useRef<string | null>(activeSessionId);
  activeRef.current = activeSessionId;
  const sessionsRef = useRef<SessionSummary[]>(sessions);
  sessionsRef.current = sessions;
  const commitSessions = useCallback((updater: (current: SessionSummary[]) => SessionSummary[]) => {
    const current = sessionsRef.current;
    const next = updater(current);
    if (next === current) return current;
    sessionsRef.current = next;
    setSessions(next);
    return next;
  }, []);
  const projectsRef = useRef<ProjectInfo[]>(projects);
  projectsRef.current = projects;
  const indexBuildingRef = useRef(false);
  /**
   * Activity frames are global and do not advance the listing revision.
   * Stamp each frame on a local clock so a list response that was already
   * on the wire cannot replace a newer step (or resurrect a cleared one).
   */
  const activityClockRef = useRef(0);
  const activityUpdatesRef = useRef(new Map<string, { at: number; value: SessionActivity | null }>());

  const activityOverridesSince = useCallback((requestClock: number): ActivityOverrides | undefined => {
    let overrides: Map<string, SessionActivity | null> | undefined;
    for (const [sessionId, update] of activityUpdatesRef.current) {
      if (update.at <= requestClock) continue;
      overrides ??= new Map();
      overrides.set(sessionId, update.value);
    }
    return overrides;
  }, []);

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
   * The transcript on screen. A switch reads the memory copy during render, so
   * the first frame after a click already shows the conversation instead of
   * the previous one or an empty pane.
   */
  const shownDetail = useMemo(() => {
    if (!activeSessionId) return null;
    if (detail?.summary.id === activeSessionId) return detail;
    return memoryRef.current.get(activeSessionId) ?? null;
  }, [activeSessionId, detail]);
  const detailRef = useRef<SessionDetail | null>(shownDetail);
  detailRef.current = shownDetail;

  const detailReq = useRef(0);
  /** The cache read for the session being opened; revalidation waits for it. */
  const paintRef = useRef<Promise<void> | null>(null);
  /** The delta request currently on the wire, so a duplicate caller joins it. */
  const deltaRef = useRef<{ id: string; cursor: string; promise: Promise<SessionDetail | null> } | null>(null);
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
  /** Validators for conditional GETs; a 304 means the copy on screen is current. */
  const listEtag = useRef<string | null>(null);
  /** Highest listing revision whose server state has been applied. */
  const appliedRevisionRef = useRef(-1);
  /** Listing revision last observed from broadcasts or hello, for diagnostics. */
  const observedRevisionRef = useRef(-1);
  const lastHelloRevisionRef = useRef<number | null>(null);
  /** Local optimistic writes, keyed by session id; see `sessionListSync.ts`. */
  const localEpochRef = useRef(0);
  const localOverlaysRef = useRef(new Map<string, LocalOverlay>());
  /**
   * The list request on the wire. A broadcast or reconnect while it runs joins
   * it instead of sending the same ~134 KB gzipped body a second time; on a
   * slow link duplicate responses starve every other request.
   */
  const listRef = useRef<Promise<ListResult> | null>(null);
  /**
   * A caller joined the list request that was already on the wire. Its body may
   * predate the change that caller is asking about, so one conditional GET runs
   * after it settles; the ETag usually turns that into a bodyless 304.
   */
  const listDirty = useRef(false);
  const refreshListRef = useRef<() => Promise<ListResult>>(async () => null);
  /** Ids named by broadcasts while waiting to be fetched as one delta. */
  const pendingChangeIds = useRef(new Set<string>());
  const deltaTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** The delta request on the wire; list refreshes wait for it to settle. */
  const listDeltaRef = useRef<Promise<void> | null>(null);
  const flushChangesRef = useRef<() => void>(() => {});
  /** A server without the incremental endpoint: every broadcast uses the full list. */
  const changesUnsupportedRef = useRef(false);
  /**
   * The tail-page reload on the wire. Scrolling up before the cache cursor is
   * known and a `sessions_changed` broadcast both join it rather than restart
   * it; restarting would abort the only request that can give the window a
   * cursor.
   */
  const reloadRef = useRef<{ id: string; promise: Promise<SessionDetail | null> } | null>(null);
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

  /** Start a transcript request, dropping whatever it replaces. */
  const beginDetailRequest = useCallback(() => {
    detailAbort.current?.abort();
    // The promises that described the aborted requests must not be joined: a
    // caller that joins one would wait for a null result and send nothing.
    reloadRef.current = null;
    deltaRef.current = null;
    const controller = new AbortController();
    detailAbort.current = controller;
    return controller;
  }, []);

  // A snapshot is only authoritative when it is at least as new as the one
  // already applied. The epoch changes when a different server process (or a
  // restored data directory) answers, so a lower revision from it is still a
  // fresh authority.
  const lastEpochRef = useRef<string | null | undefined>(undefined);
  const lastRevisionRef = useRef(-1);
  const pendingSidebarOpsRef = useRef(0);
  const deferredPreferencesRef = useRef<Preferences | null>(null);

  /**
   * One entry point for a server preference object from hello, refreshList or
   * a PATCH/command response. Account fields replace state unless a newer
   * snapshot was already applied; device fields become a first snapshot and
   * seed the local store once. While a sidebar command is in flight, external
   * snapshots are deferred so they cannot roll back the optimistic edit; the
   * newest deferred snapshot is applied when the command settles.
   */
  const applyServerPreferences = useCallback((next: Preferences, source: PreferenceSource = 'command') => {
    const { account, device } = splitPreferences(next);
    setDeviceDefaults((current) => current ?? device);
    adoptServerDefaults(device);
    if (!account && next.configRecovery === undefined) return;

    const epoch = typeof next.preferencesEpoch === 'string' ? next.preferencesEpoch : null;
    const revision = typeof next.preferencesRevision === 'number' ? next.preferencesRevision : -1;

    if (source !== 'command' && pendingSidebarOpsRef.current > 0) {
      const current = deferredPreferencesRef.current;
      const currentEpoch = typeof current?.preferencesEpoch === 'string' ? current.preferencesEpoch : null;
      const currentRevision = typeof current?.preferencesRevision === 'number' ? current.preferencesRevision : -1;
      if (!current || epoch !== currentEpoch || revision > currentRevision) {
        deferredPreferencesRef.current = next;
      }
      return;
    }

    const epochChanged = lastEpochRef.current !== undefined && epoch !== lastEpochRef.current;
    if (lastEpochRef.current !== undefined && !epochChanged && revision < lastRevisionRef.current) return;

    lastEpochRef.current = epoch;
    lastRevisionRef.current = revision;
    setConfigRecovery(next.configRecovery ?? null);
    if (account) setPreferences(account);
  }, []);

  const applyOptimisticPreferences = useCallback(
    (updater: (current: AccountPreferences | null) => AccountPreferences | null) => {
      setPreferences(updater);
    },
    [],
  );

  const beginSidebarOp = useCallback(() => {
    pendingSidebarOpsRef.current += 1;
  }, []);

  const endSidebarOp = useCallback(() => {
    pendingSidebarOpsRef.current = Math.max(0, pendingSidebarOpsRef.current - 1);
    if (pendingSidebarOpsRef.current > 0) return;
    const deferred = deferredPreferencesRef.current;
    deferredPreferencesRef.current = null;
    // A command source makes the revision check apply but does not defer
    // again; the snapshot is the newest the server sent while we were busy.
    if (deferred) applyServerPreferences(deferred, 'command');
  }, [applyServerPreferences]);

  const refreshList = useCallback(async (): Promise<ListResult> => {
    // Every broadcast, reconnect and settings change asks for the list. On a
    // slow link the answer is the largest body the app fetches, so a second
    // caller waits for the one on the wire instead of paying for it twice.
    const inFlight = listRef.current;
    if (inFlight) {
      listDirty.current = true;
      return inFlight;
    }
    const run = (async (): Promise<ListResult> => {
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
        const requestEpoch = localEpochRef.current;
        const requestActivityClock = activityClockRef.current;
        const [nextProjects, result, nextPreferences] = await Promise.all([
          api.projectsWithIndex(),
          api.sessions(listEtag.current),
          api.preferences(),
        ]);
        if (isStaleRevision(result.revision, appliedRevisionRef.current)) {
          // A newer snapshot already landed while this request was in flight;
          // drop this one and retry once with a fresh ETag instead of rolling
          // the sidebar back.
          listEtag.current = null;
          listDirty.current = true;
          applyServerPreferences(nextPreferences, 'refresh');
          setUnauthorized(false);
          return { projects: projectsRef.current, sessions: sessionsRef.current };
        }
        if (typeof result.revision === 'number') {
          observedRevisionRef.current = Math.max(observedRevisionRef.current, result.revision);
        }
        // Either response can be the partial one; a project list that has not
        // caught up would filter out sessions the session list already has.
        const partial = result.index?.building === true || nextProjects.index?.building === true;
        indexBuildingRef.current = partial;
        setIndexBuilding(partial);
        const incomingProjects = nextProjects.data;
        const incomingSessions = result.data;
        const activityOverrides = activityOverridesSince(requestActivityClock);

        if (partial) {
          // Both lists are partial during Pass 1. Merging only sessions would
          // let the partial project list filter out rows the scan has not
          // reached yet (`buildSidebarSections` drops unknown project paths).
          const mergedProjects = mergePartialProjects(projectsRef.current, incomingProjects);
          setProjects(mergedProjects);
          let mergedSessions = sessionsRef.current;
          if (incomingSessions) {
            const merged = applyServerFullList({
              current: sessionsRef.current,
              incoming: incomingSessions,
              overlays: localOverlaysRef.current,
              requestEpoch,
              partial: true,
              ...(activityOverrides ? { activityOverrides } : {}),
            });
            localOverlaysRef.current = merged.overlays;
            mergedSessions = commitSessions(() => merged.sessions);
          }
          if (result.etag) listEtag.current = result.etag;
          appliedRevisionRef.current = nextAppliedRevision(appliedRevisionRef.current, result.revision);
          // Never cache a partial list: it would paint as complete on the next
          // reload and hide conversations until the scan finishes.
          if (mergedProjects.length > 0 || mergedSessions.length > 0) setLoading(false);
          applyServerPreferences(nextPreferences, 'refresh');
          setUnauthorized(false);
          return { projects: mergedProjects, sessions: mergedSessions };
        }

        setProjects(incomingProjects);
        listEtag.current = result.etag;
        let nextSessions = sessionsRef.current;
        if (incomingSessions) {
          const merged = applyServerFullList({
            current: sessionsRef.current,
            incoming: incomingSessions,
            overlays: localOverlaysRef.current,
            requestEpoch,
            partial: false,
            ...(activityOverrides ? { activityOverrides } : {}),
          });
          localOverlaysRef.current = merged.overlays;
          nextSessions = commitSessions(() => merged.sessions);
        } else {
          localOverlaysRef.current = pruneConfirmedOverlays(localOverlaysRef.current, requestEpoch);
        }
        appliedRevisionRef.current = nextAppliedRevision(appliedRevisionRef.current, result.revision);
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
        };
      } catch (error) {
        if (error instanceof UnauthorizedError) setUnauthorized(true);
        // A failed refresh must not leave the app on the loading screen forever;
        // the next broadcast or reconnect retries.
        setLoading(false);
        return null;
      }
    })();
    listRef.current = run;
    try {
      return await run;
    } finally {
      if (listRef.current === run) listRef.current = null;
      if (listDirty.current) {
        listDirty.current = false;
        // Re-check after the joiners have been answered: their change may have
        // landed while the request they joined was already in flight.
        void refreshListRef.current();
      } else if (pendingChangeIds.current.size > 0) {
        flushChangesRef.current();
      }
    }
  }, [commitSessions, activityOverridesSince]);
  useEffect(() => {
    refreshListRef.current = refreshList;
  }, [refreshList]);

  const scheduleDeltaFlush = useCallback((delay = 120) => {
    if (deltaTimer.current !== null) {
      if (delay > 0) return;
      clearTimeout(deltaTimer.current);
      deltaTimer.current = null;
    }
    deltaTimer.current = setTimeout(() => {
      deltaTimer.current = null;
      flushChangesRef.current();
    }, delay);
  }, []);

  const flushSessionChanges = useCallback(async (): Promise<void> => {
    if (listDeltaRef.current) return;
    if (listRef.current) {
      scheduleDeltaFlush(120);
      return;
    }
    if (pendingChangeIds.current.size === 0) return;
    if (changesUnsupportedRef.current) {
      pendingChangeIds.current.clear();
      void refreshListRef.current();
      return;
    }
    if (indexBuildingRef.current || (sessionsRef.current.length === 0 && projectsRef.current.length === 0)) {
      // A partial index can omit a session that still exists; the full refresh
      // merges instead of treating an absent id as deleted.
      pendingChangeIds.current.clear();
      void refreshListRef.current();
      return;
    }
    const ids = [...pendingChangeIds.current];
    pendingChangeIds.current.clear();
    if (ids.length > 400) {
      void refreshListRef.current();
      return;
    }
    let fallback = false;
    const requestEpoch = localEpochRef.current;
    const requestActivityClock = activityClockRef.current;
    const run = (async () => {
      try {
        const result = await api.sessionChanges(ids);
        if (result.index?.building) {
          // The response may omit a session the scan has not reached yet; a
          // partial body must never be treated as removals.
          fallback = true;
          return;
        }
        const payload = result.data;
        const responseRevision = typeof payload.revision === 'number' ? payload.revision : null;
        if (isStaleRevision(responseRevision, appliedRevisionRef.current)) {
          // Another response at a newer revision already changed the list;
          // refetch these ids against the current server instead of applying
          // an older snapshot over newer state.
          for (const id of ids) pendingChangeIds.current.add(id);
          return;
        }
        if (responseRevision !== null) {
          observedRevisionRef.current = Math.max(observedRevisionRef.current, responseRevision);
        }
        const incomingProjects = Array.isArray(payload.projects) ? payload.projects : projectsRef.current;
        const activityOverrides = activityOverridesSince(requestActivityClock);
        const merged = applyServerDeltaList({
          current: sessionsRef.current,
          sessions: payload.sessions,
          removed: payload.removed,
          overlays: localOverlaysRef.current,
          requestEpoch,
          ...(activityOverrides ? { activityOverrides } : {}),
        });
        localOverlaysRef.current = merged.overlays;
        const next = commitSessions(() => merged.sessions);
        appliedRevisionRef.current = nextAppliedRevision(appliedRevisionRef.current, responseRevision);
        projectsRef.current = incomingProjects;
        setProjects(incomingProjects);
        indexBuildingRef.current = false;
        setIndexBuilding(false);
        // The in-memory list no longer matches the last full body the ETag was
        // computed from; a later conditional full GET must not trust it.
        listEtag.current = null;
        setLoading(false);
        setUnauthorized(false);
        scheduleCachedList({ projects: incomingProjects, sessions: next, etag: null });
      } catch (error) {
        if (error instanceof UnauthorizedError) {
          setUnauthorized(true);
          pendingChangeIds.current.clear();
          return;
        }
        if (error instanceof ApiError && (error.status === 404 || error.status === 405)) {
          // Older server without the incremental route: stop sending it and
          // keep the sidebar current through full refreshes.
          changesUnsupportedRef.current = true;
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
        pendingChangeIds.current.clear();
        // A full refresh already waiting on this delta will fetch after it
        // settles; otherwise start one now so the named changes are not lost.
        if (!listRef.current) void refreshListRef.current();
      } else if (pendingChangeIds.current.size > 0) {
        scheduleDeltaFlush(0);
      }
    }
  }, [commitSessions, scheduleDeltaFlush, activityOverridesSince]);

  useEffect(() => {
    flushChangesRef.current = () => {
      void flushSessionChanges();
    };
  }, [flushSessionChanges]);

  const sessionsChanged = useCallback(
    (ids: string[], revision?: number) => {
      if (typeof revision === 'number') {
        observedRevisionRef.current = Math.max(observedRevisionRef.current, revision);
      }
      if (ids.length === 0 || changesUnsupportedRef.current) {
        void refreshListRef.current();
        return;
      }
      for (const id of ids) {
        if (typeof id === 'string' && id && id.length <= 200) pendingChangeIds.current.add(id);
      }
      if (pendingChangeIds.current.size > 400) {
        pendingChangeIds.current.clear();
        void refreshListRef.current();
        return;
      }
      scheduleDeltaFlush(120);
    },
    [scheduleDeltaFlush],
  );

  const observeServerHello = useCallback((revision: number) => {
    const previous = lastHelloRevisionRef.current;
    lastHelloRevisionRef.current = revision;
    if (typeof previous === 'number' && revision < previous) {
      // A fresh server process reset its revision counter. Drop what belonged
      // to the previous epoch; the hello-triggered full refresh rebuilds it.
      appliedRevisionRef.current = -1;
      observedRevisionRef.current = revision;
      localOverlaysRef.current.clear();
      activityUpdatesRef.current.clear();
      pendingChangeIds.current.clear();
      if (deltaTimer.current !== null) {
        clearTimeout(deltaTimer.current);
        deltaTimer.current = null;
      }
      listEtag.current = null;
      return;
    }
    observedRevisionRef.current = Math.max(observedRevisionRef.current, revision);
  }, []);

  /** Commit a transcript for the active session. */
  const apply = useCallback(
    (next: SessionDetail) => {
      remember(next);
      detailRef.current = next;
      if (activeRef.current === next.summary.id) setDetail(next);
      return next;
    },
    [remember],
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

  /**
   * Prepend the fetched page to the window as it stands now. The cursor is
   * re-checked here, not when the page was fetched: a tail reload may have
   * replaced the window while the page was waiting.
   */
  const consumeOlder = useCallback(
    (id?: string | null): boolean => {
      const pending = pendingOlderRef.current;
      if (!pending) return false;
      const target = id === undefined ? activeRef.current : id;
      if (target !== pending.id) return false;
      pendingOlderRef.current = null;
      setPendingOlder(null);
      const current = detailRef.current;
      if (!current || current.summary.id !== pending.id || activeRef.current !== pending.id) {
        setLoadingOlder(false);
        return false;
      }
      const merged = mergeOlderPage(current, pending.page, pending.cursor);
      if (!merged) {
        setLoadingOlder(false);
        return false;
      }
      if (merged.prepended) {
        scheduleCachedTranscript(pending.id, merged.detail, null);
        // The cold-start cache paint reads a copy that predates this page.
        windowVersion.current += 1;
      }
      apply(merged.detail);
      setLoadingOlder(false);
      return merged.prepended;
    },
    [apply],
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
    async (id?: string | null, force = false): Promise<SessionDetail | null> => {
      const target = id === undefined ? activeRef.current : id;
      // A tail reload already on the wire is the one that will give the window
      // its cursor. A scroll or a broadcast that asks again joins it instead of
      // aborting and starting over on a link where one attempt takes seconds.
      if (!force && target) {
        const inFlight = reloadRef.current;
        if (inFlight && inFlight.id === target) return inFlight.promise;
      }
      const run = (async (): Promise<SessionDetail | null> => {
        // A page in flight was computed against the old window; prepending it to
        // the new one would leave a hole where the two no longer meet.
        resetOlder();
        if (!target) {
          detailReq.current += 1;
          setDetail(null);
          setLoadingDetail(false);
          return null;
        }
        const seq = ++detailReq.current;
        const controller = beginDetailRequest();
        const goalStamp = goalDetail?.current?.stamp(target) ?? null;
        setLoadingDetail(true);
        const budget = pageBudget();
        try {
          const page = await api.sessionPage(target, {
            limit: budget.limit,
            maxBytes: budget.maxBytes,
            signal: controller.signal,
          });
          if (seq !== detailReq.current || activeRef.current !== target) return null;
          setMissingSessionId(null);
          scheduleCachedTranscript(target, page, null);
          const applied = apply(page);
          if (goalStamp) {
            goalDetail?.current?.commit(target, page.summary.goal ?? null, goalStamp, page.summary.backend);
          }
          setWindowEpoch((epoch) => epoch + 1);
          return applied;
        } catch (error) {
          if (
            seq === detailReq.current &&
            activeRef.current === target &&
            error instanceof ApiError &&
            error.status === 404
          ) {
            detailReq.current += 1;
            setDetail(null);
            setMissingSessionId(target);
            // The bump above makes the finally skip its cleanup, but the page
            // loader is this request's; leaving it on would read as "loading"
            // forever next to the missing-session notice.
            setLoadingDetail(false);
            void deleteCachedTranscript(target);
          }
          return null;
        } finally {
          if (seq === detailReq.current && activeRef.current === target) setLoadingDetail(false);
        }
      })();
      if (target) reloadRef.current = { id: target, promise: run };
      try {
        return await run;
      } finally {
        if (reloadRef.current?.promise === run) reloadRef.current = null;
      }
    },
    [apply, beginDetailRequest, goalDetail, resetOlder],
  );

  const refreshDetail = useCallback(
    async (id?: string | null, force = false) => {
      // A delta sent while the cache read is still running would see an empty
      // window and turn into a page request. Wait for the paint first.
      if (paintRef.current) await paintRef.current;
      const target = id === undefined ? activeRef.current : id;
      const current = detailRef.current;
      if (!target || !current || current.summary.id !== target || current.items.length === 0) {
        return reloadDetail(target, force);
      }
      const last = lastServerRow(current.items);
      // A window of only folded notices has no row the server can page from.
      if (!last) return reloadDetail(target, force);
      const cursor = last.id;
      // Two callers ask at once on a cold start — the switch effect and the
      // first `sessions_changed` — and both would send the same cursor. Share
      // the request instead of paying for it twice.
      const inFlight = deltaRef.current;
      if (!force && inFlight && inFlight.id === target && inFlight.cursor === cursor) {
        return inFlight.promise;
      }
      const seq = ++detailReq.current;
      const controller = beginDetailRequest();
      const goalStamp = goalDetail?.current?.stamp(target) ?? null;
      // This delta supersedes (and aborts) any page load still on the wire.
      // The window is already on screen, so the page loader no longer applies;
      // leaving it on would block the short-page fill and read as a stuck load.
      setLoadingDetail(false);
      const promise = (async () => {
        try {
          const delta = await api.sessionDelta(target, cursor, controller.signal);
          if (seq !== detailReq.current || activeRef.current !== target) return null;
          // The cursor is gone (a branch switch or rewind): only a fresh tail
          // page can re-anchor the window, and joining the page this delta
          // replaced would bring back the stale window.
          if (delta.reset) return reloadDetail(target, true);
          const base = detailRef.current;
          if (!base || base.summary.id !== target) return reloadDetail(target, true);
          // A branch switch (edited prompt, rewind) can leave the cursor id in
          // place: positional internal rows keep their id across branches, and
          // everything the client held before it belongs to the old branch.
          // Only a fresh page re-anchors the window. The last turn the window
          // knows must still exist in the server's turn list; a normal append
          // keeps it, so only a switch pays for the reload. A window cached
          // before the summary carried `lastTurnId` falls back to its own last
          // user row, so an upgrade does not keep the old branch on screen.
          const baseLastTurn =
            typeof base.summary.lastTurnId === 'string'
              ? base.summary.lastTurnId
              : [...base.items].reverse().find((item) => item.kind === 'user')?.id;
          if (
            delta.turns &&
            typeof baseLastTurn === 'string' &&
            !delta.turns.some((turn) => turn.id === baseLastTurn)
          ) {
            // The cached copy is the old branch; painting it again would show
            // the replaced messages until the network answers.
            void deleteCachedTranscript(target);
            return reloadDetail(target, true);
          }
          const merged: SessionDetail = {
            ...base,
            summary: delta.summary,
            // Rows rewritten in place (the open turn's plan card) keep their
            // id, so they replace instead of being appended.
            items: applyUpdatedItems(mergeDeltaItems(base.items, delta.items), delta.updatedItems),
            ...(delta.turns ? { turns: delta.turns } : {}),
            ...(delta.tasks !== undefined ? { tasks: delta.tasks } : {}),
            ...(delta.tasksStale !== undefined ? { tasksStale: delta.tasksStale } : {}),
            ...(delta.branches !== undefined ? { branches: delta.branches } : {}),
          };
          // A reader following the tail is not looking at the oldest rows;
          // dropping them keeps a window open for days from accumulating every
          // turn it ever showed. A reader scrolled up keeps what they loaded.
          const next =
            target === activeRef.current && followTail.current
              ? trimTailWindow(merged, WINDOW_ROWS, liveRowIds?.current())
              : merged;
          setMissingSessionId(null);
          // A copy whose start cursor is unknown (the tail chunk painted before
          // the whole cache read) must not be written back: it would lose the
          // cursor and strand the older rows.
          if (!(next.hasMoreBefore && !next.before)) {
            scheduleCachedTranscript(target, next, null);
          }
          const applied = apply(next);
          if (goalStamp) {
            goalDetail?.current?.commit(target, delta.summary.goal ?? null, goalStamp, delta.summary.backend);
          }
          return applied;
        } catch (error) {
          if (
            seq === detailReq.current &&
            activeRef.current === target &&
            error instanceof ApiError &&
            error.status === 404
          ) {
            detailReq.current += 1;
            setDetail(null);
            setMissingSessionId(target);
            // The bump above makes the finally skip its cleanup, but the page
            // loader is this request's; leaving it on would read as "loading"
            // forever next to the missing-session notice.
            setLoadingDetail(false);
            void deleteCachedTranscript(target);
          }
          return null;
        } finally {
          const entry = deltaRef.current;
          if (entry?.id === target && entry.cursor === cursor) deltaRef.current = null;
        }
      })();
      deltaRef.current = { id: target, cursor, promise };
      return promise;
    },
    [apply, beginDetailRequest, goalDetail, reloadDetail, liveRowIds],
  );

  const keepRunNotices = useCallback(
    (sessionId: string, runItems: Item[]) => {
      const current = detailRef.current;
      if (!current || current.summary.id !== sessionId) return;
      const items = foldLocalNotices(current.items, runItems);
      if (items === current.items) return;
      const next = apply({ ...current, items });
      // Same rule as a delta: a window without a start cursor is not written back.
      if (!(next.hasMoreBefore && !next.before)) scheduleCachedTranscript(sessionId, next, null);
    },
    [apply],
  );

  const trimWindow = useCallback(() => {
    if (!followTail.current) return;
    const current = detailRef.current;
    if (!current || current.items.length <= WINDOW_ROWS) return;
    const next = trimTailWindow(current, WINDOW_ROWS, liveRowIds?.current());
    if (next === current) return;
    const applied = apply(next);
    if (!(applied.hasMoreBefore && !applied.before)) {
      scheduleCachedTranscript(applied.summary.id, applied, null);
    }
  }, [apply, followTail, liveRowIds]);

  const loadOlder = useCallback(
    async (source: OlderPageSource = 'reader') => {
      const target = activeRef.current;
      const base = detailRef.current;
      if (!target || !base || base.summary.id !== target) return;
      // The guard reads the ref, not React state: two scroll events in the same
      // frame both see the state from before the first request set it.
      if (pendingOlderRef.current || olderInFlight.current) return;
      if (!base.hasMoreBefore) return;
      if (Date.now() < olderRetryAt.current) return;
      // An empty tail chunk has no row to use as a cursor. Reloading the page
      // gives the window one; joining a reload already on the wire keeps a
      // slow link from restarting the only request that can make progress.
      if (!base.before) {
        const reload = reloadDetail(target);
        setLoadingOlder(true);
        void reload.finally(() => {
          if (!olderInFlight.current && !pendingOlderRef.current) setLoadingOlder(false);
        });
        return;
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
        if (seq !== olderReq.current || activeRef.current !== target) return;
        if (page.reset) {
          // The cursor no longer exists (a branch switch or rewind); a fresh
          // tail page is the only way to re-anchor the window.
          void reloadDetail(target, true);
          return;
        }
        if (page.items.length === 0) {
          // Nothing older on the server. It says nothing about what lies above
          // the window's own cursor, so keep that cursor instead of walking
          // back through rows the reader already has.
          const current = detailRef.current;
          if (current && current.summary.id === target && !page.hasMoreBefore && current.hasMoreBefore) {
            apply({ ...current, hasMoreBefore: false, before: current.before ?? null });
          }
          return;
        }
        // Hand the page to the app; it applies it as soon as no finger or
        // scrollbar drag owns the scroller. Whether it still connects to the
        // window is decided then, against the window as it stands.
        pendingOlderRef.current = { id: target, page, cursor, source };
        setPendingOlder({ source });
      } catch {
        // Keep the page on screen; the reader can scroll again to retry, but
        // not on the next scroll event of the same gesture.
        if (!controller.signal.aborted) olderRetryAt.current = Date.now() + 2000;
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
    [apply, reloadDetail],
  );

  const loadFull = useCallback(
    async (id?: string | null) => {
      const target = id === undefined ? activeRef.current : id;
      if (!target) return null;
      // The whole transcript replaces the window; an older page computed
      // against the window it replaces must not be prepended to it.
      resetOlder();
      const seq = ++detailReq.current;
      const controller = beginDetailRequest();
      const goalStamp = goalDetail?.current?.stamp(target) ?? null;
      setLoadingDetail(true);
      try {
        const result = await api.session(target, null, controller.signal);
        if (seq !== detailReq.current || activeRef.current !== target) return null;
        if (!result.data) return null;
        setMissingSessionId(null);
        scheduleCachedTranscript(target, result.data, result.etag);
        const applied = apply(result.data);
        if (goalStamp) {
          goalDetail?.current?.commit(target, result.data.summary.goal ?? null, goalStamp, result.data.summary.backend);
        }
        setWindowEpoch((epoch) => epoch + 1);
        return applied;
      } catch {
        return null;
      } finally {
        if (seq === detailReq.current && activeRef.current === target) setLoadingDetail(false);
      }
    },
    [apply, beginDetailRequest, goalDetail, resetOlder],
  );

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
        listEtag.current = cached.etag;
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
    // A page request for the previous session must not land in this one, and
    // its bytes must stop competing for the link.
    resetOlder();
    detailAbort.current?.abort();
    reloadRef.current = null;
    deltaRef.current = null;
    if (!activeSessionId) {
      detailReq.current += 1;
      setDetail(null);
      setLoadingDetail(false);
      return;
    }
    const id = activeSessionId;
    // Memory first: the render already picked it up, this only clears the
    // loading flag and starts the revalidation below.
    const remembered = memoryRef.current.get(id);
    if (remembered) {
      detailRef.current = remembered;
      setDetail(remembered);
      setLoadingDetail(false);
    } else {
      setDetail(null);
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
      if (!remembered) {
        await paintCachedTranscript(
          id,
          { tail: readCachedTranscriptTail, full: readCachedTranscript },
          () => cancelled || activeRef.current !== id || detailReq.current !== seq || windowVersion.current !== version,
          (painted) => {
            remember(painted.detail);
            detailRef.current = painted.detail;
            setDetail(painted.detail);
            setMissingSessionId(null);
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
      // Revalidate with a delta: a transcript that grew while the app was away
      // costs only the new rows, not the whole file. The delta path also
      // returns `reset` when the cached copy no longer connects, which is the
      // one case that needs a fresh page.
      const current = detailRef.current;
      if (current?.summary.id === id && current.items.length > 0) void refreshDetail(id);
      else void reloadDetail(id);
    })();
    return () => {
      cancelled = true;
    };
  }, [activeSessionId, refreshDetail, reloadDetail, remember, resetOlder]);

  const updateSessionLocal = useCallback(
    (session: SessionSummary) => {
      const epoch = ++localEpochRef.current;
      const inList = sessionsRef.current.some((item) => item.id === session.id);
      if (inList) localOverlaysRef.current.set(session.id, { kind: 'replace', epoch, session });
      commitSessions((current) => {
        const index = current.findIndex((item) => item.id === session.id);
        // Replace-only: a locally updated session must not reappear in another
        // sidebar group before the next server refresh.
        if (index < 0) return current;
        const next = current.slice();
        next[index] = session;
        return next;
      });
      listEtag.current = null;
      const cached = memoryRef.current.get(session.id);
      if (cached) {
        // Replace, don't spread: the server returns a complete summary, and a
        // spread would keep a field the server just removed (`unreadAt` when a
        // mark is cleared). The sidebar list is compact (no goal/context/last
        // turn id), so keep the detail copy's values when the update omits them.
        const previous = cached.summary;
        const summary: SessionSummary = {
          ...session,
          ...(session.context === undefined && previous.context !== undefined ? { context: previous.context } : {}),
          ...(session.goal === undefined && previous.goal !== undefined ? { goal: previous.goal } : {}),
          ...(session.lastTurnId === undefined && previous.lastTurnId !== undefined
            ? { lastTurnId: previous.lastTurnId }
            : {}),
        };
        const next = { ...cached, summary };
        remember(next);
        setDetail((current) => (current?.summary.id === session.id ? next : current));
      }
    },
    [remember, commitSessions],
  );

  const patchSessionLocal = useCallback(
    (sessionId: string, patch: Partial<SessionSummary>) => {
      const epoch = ++localEpochRef.current;
      const inList = sessionsRef.current.some((item) => item.id === sessionId);
      if (inList) {
        const existing = localOverlaysRef.current.get(sessionId);
        if (existing?.kind === 'replace') {
          localOverlaysRef.current.set(sessionId, {
            kind: 'replace',
            epoch,
            session: { ...existing.session, ...patch },
          });
        } else if (existing?.kind === 'patch') {
          localOverlaysRef.current.set(sessionId, {
            kind: 'patch',
            epoch,
            patch: { ...existing.patch, ...patch },
          });
        } else if (existing?.kind !== 'remove') {
          localOverlaysRef.current.set(sessionId, { kind: 'patch', epoch, patch });
        }
      }
      commitSessions((current) => {
        const index = current.findIndex((item) => item.id === sessionId);
        if (index < 0) return current;
        const next = current.slice();
        next[index] = { ...current[index], ...patch };
        return next;
      });
      listEtag.current = null;
      const cached = memoryRef.current.get(sessionId);
      if (!cached) return;
      const next = { ...cached, summary: { ...cached.summary, ...patch } };
      remember(next);
      setDetail((current) => (current?.summary.id === sessionId ? next : current));
    },
    [remember, commitSessions],
  );

  const applyServerActivity = useCallback(
    (sessionId: string, activity: SessionActivity | null) => {
      const at = ++activityClockRef.current;
      activityUpdatesRef.current.set(sessionId, { at, value: activity });
      const current = sessionsRef.current.find((item) => item.id === sessionId);
      if (current && !sameActivityValue(current.activity, activity)) {
        commitSessions((rows) => {
          const index = rows.findIndex((item) => item.id === sessionId);
          if (index < 0 || sameActivityValue(rows[index].activity, activity)) return rows;
          const next = rows.slice();
          if (activity === null) {
            const { activity: _removed, ...rest } = rows[index];
            next[index] = rest;
          } else {
            next[index] = { ...rows[index], activity };
          }
          return next;
        });
      }
      const cached = memoryRef.current.get(sessionId);
      if (!cached || sameActivityValue(cached.summary.activity, activity)) return;
      const summary: SessionSummary =
        activity === null
          ? (({ activity: _removed, ...rest }) => rest)(cached.summary)
          : { ...cached.summary, activity };
      const next = { ...cached, summary };
      remember(next);
      setDetail((active) => (active?.summary.id === sessionId ? next : active));
    },
    [commitSessions, remember],
  );

  const removeSessionLocal = useCallback(
    (id: string) => {
      activityUpdatesRef.current.delete(id);
      const epoch = ++localEpochRef.current;
      localOverlaysRef.current.set(id, { kind: 'remove', epoch });
      const next = commitSessions((current) => current.filter((item) => item.id !== id));
      listEtag.current = null;
      memoryRef.current.delete(id);
      memoryRows.current.delete(id);
      setDetail((current) => (current?.summary.id === id ? null : current));
      scheduleCachedList({ projects: projectsRef.current, sessions: next, etag: null });
      void deleteCachedTranscript(id);
    },
    [commitSessions],
  );

  const clearMissing = useCallback(() => setMissingSessionId(null), []);

  return {
    projects,
    sessions,
    detail: shownDetail,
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
    loadFull,
    updateSessionLocal,
    patchSessionLocal,
    applyServerActivity,
    removeSessionLocal,
    applyServerPreferences,
    applyOptimisticPreferences,
    beginSidebarOp,
    endSidebarOp,
    clearMissing,
    setUnauthorized,
  };
}
