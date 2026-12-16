import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  splitPreferences,
  type AccountPreferences,
  type ConfigRecoveryInfo,
  type DeviceDefaults,
  type Item,
  type Preferences,
  type ProjectInfo,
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
  deleteCachedTranscript,
  hasCachedList,
  readCachedList,
  readCachedTranscript,
  readCachedTranscriptTail,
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

/** Merge by identity so a partial session list never makes a row disappear. */
function mergeSessions(current: SessionSummary[], incoming: SessionSummary[]): SessionSummary[] {
  const byId = new Map(current.map((session) => [session.id, session]));
  for (const session of incoming) byId.set(session.id, session);
  return [...byId.values()];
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
   * Reload the newest page of the transcript, replacing the loaded window.
   * A session switch uses the memory/disk copy first and revalidates with a
   * delta, so this is only the cold path and the "start over" path.
   */
  reloadDetail: (id?: string | null) => Promise<SessionDetail | null>;
  /**
   * Ask the server what was written after the last row on screen and append
   * it. Falls back to a page load when nothing is loaded yet or the transcript
   * was compacted since.
   */
  refreshDetail: (id?: string | null) => Promise<SessionDetail | null>;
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

export function useSessionsData(
  activeSessionId: string | null,
  followTail: { current: boolean },
  /**
   * Item ids the open run still renders, built on demand. The window may not
   * trim them: the renderer merges live rows by appending what the window
   * lacks, so a trimmed live row would resurface at the bottom of its turn.
   */
  liveRowIds?: { current: () => ReadonlySet<string> },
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
  const projectsRef = useRef<ProjectInfo[]>(projects);
  projectsRef.current = projects;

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
        const [nextProjects, result, nextPreferences] = await Promise.all([
          api.projectsWithIndex(),
          api.sessions(listEtag.current),
          api.preferences(),
        ]);
        // Either response can be the partial one; a project list that has not
        // caught up would filter out sessions the session list already has.
        const partial = result.index?.building === true || nextProjects.index?.building === true;
        setIndexBuilding(partial);
        const incomingProjects = nextProjects.data;
        const incomingSessions = result.data;

        if (partial) {
          // Both lists are partial during Pass 1. Merging only sessions would
          // let the partial project list filter out rows the scan has not
          // reached yet (`buildSidebarSections` drops unknown project paths).
          const mergedProjects = mergePartialProjects(projectsRef.current, incomingProjects);
          setProjects(mergedProjects);
          const mergedSessions = incomingSessions
            ? mergeSessions(sessionsRef.current, incomingSessions)
            : sessionsRef.current;
          if (incomingSessions) setSessions(mergedSessions);
          if (result.etag) listEtag.current = result.etag;
          // Never cache a partial list: it would paint as complete on the next
          // reload and hide conversations until the scan finishes.
          if (mergedProjects.length > 0 || mergedSessions.length > 0) setLoading(false);
          applyServerPreferences(nextPreferences, 'refresh');
          setUnauthorized(false);
          return { projects: mergedProjects, sessions: mergedSessions };
        }

        setProjects(incomingProjects);
        listEtag.current = result.etag;
        // A 304 keeps the list already in state; replacing it with an equal
        // array would still re-render every sidebar row.
        if (incomingSessions) {
          setSessions(incomingSessions);
          void writeCachedList({
            projects: incomingProjects,
            sessions: incomingSessions,
            etag: result.etag,
          });
        } else if (!hasCachedList() && sessionsRef.current.length > 0) {
          // Unchanged since our ETag, but the browser evicted the copy we
          // painted from; write it back so the next reload can still open
          // instantly.
          void writeCachedList({
            projects: incomingProjects,
            sessions: sessionsRef.current,
            etag: result.etag,
          });
        }
        setLoading(false);
        applyServerPreferences(nextPreferences, 'refresh');
        setUnauthorized(false);
        return {
          projects: incomingProjects,
          sessions: incomingSessions ?? sessionsRef.current,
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
      }
    }
  }, []);
  useEffect(() => {
    refreshListRef.current = refreshList;
  }, [refreshList]);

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
    [apply, beginDetailRequest, resetOlder],
  );

  const refreshDetail = useCallback(
    async (id?: string | null) => {
      // A delta sent while the cache read is still running would see an empty
      // window and turn into a page request. Wait for the paint first.
      if (paintRef.current) await paintRef.current;
      const target = id === undefined ? activeRef.current : id;
      const current = detailRef.current;
      if (!target || !current || current.summary.id !== target || current.items.length === 0) {
        return reloadDetail(target);
      }
      const last = lastServerRow(current.items);
      // A window of only folded notices has no row the server can page from.
      if (!last) return reloadDetail(target);
      const cursor = last.id;
      // Two callers ask at once on a cold start — the switch effect and the
      // first `sessions_changed` — and both would send the same cursor. Share
      // the request instead of paying for it twice.
      const inFlight = deltaRef.current;
      if (inFlight && inFlight.id === target && inFlight.cursor === cursor) {
        return inFlight.promise;
      }
      const seq = ++detailReq.current;
      const controller = beginDetailRequest();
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
          return apply(next);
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
    [apply, beginDetailRequest, reloadDetail, liveRowIds],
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
      setLoadingDetail(true);
      try {
        const result = await api.session(target, null, controller.signal);
        if (seq !== detailReq.current || activeRef.current !== target) return null;
        if (!result.data) return null;
        setMissingSessionId(null);
        scheduleCachedTranscript(target, result.data, result.etag);
        const applied = apply(result.data);
        setWindowEpoch((epoch) => epoch + 1);
        return applied;
      } catch {
        return null;
      } finally {
        if (seq === detailReq.current && activeRef.current === target) setLoadingDetail(false);
      }
    },
    [apply, beginDetailRequest, resetOlder],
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
        setSessions(cached.sessions);
        listEtag.current = cached.etag;
        setLoading(false);
      }
      revalidate();
    })();

    return () => {
      cancelled = true;
      window.clearTimeout(fallback);
    };
  }, [refreshList]);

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
      setSessions((current) => {
        const index = current.findIndex((item) => item.id === session.id);
        // Replace-only: a locally updated session must not reappear in another
        // sidebar group before the next server refresh.
        if (index < 0) return current;
        const next = current.slice();
        next[index] = session;
        return next;
      });
      const cached = memoryRef.current.get(session.id);
      if (cached) {
        // Replace, don't spread: the server returns a complete summary, and a
        // spread would keep a field the server just removed (`unreadAt` when a
        // mark is cleared).
        const next = { ...cached, summary: session };
        remember(next);
        setDetail((current) => (current?.summary.id === session.id ? next : current));
      }
    },
    [remember],
  );

  const patchSessionLocal = useCallback(
    (sessionId: string, patch: Partial<SessionSummary>) => {
      setSessions((current) => {
        const index = current.findIndex((item) => item.id === sessionId);
        if (index < 0) return current;
        const next = current.slice();
        next[index] = { ...current[index], ...patch };
        return next;
      });
      const cached = memoryRef.current.get(sessionId);
      if (!cached) return;
      const next = { ...cached, summary: { ...cached.summary, ...patch } };
      remember(next);
      setDetail((current) => (current?.summary.id === sessionId ? next : current));
    },
    [remember],
  );

  const removeSessionLocal = useCallback((id: string) => {
    setSessions((current) => current.filter((item) => item.id !== id));
    memoryRef.current.delete(id);
    memoryRows.current.delete(id);
    setDetail((current) => (current?.summary.id === id ? null : current));
    void deleteCachedTranscript(id);
  }, []);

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
    removeSessionLocal,
    applyServerPreferences,
    applyOptimisticPreferences,
    beginSidebarOp,
    endSidebarOp,
    clearMissing,
    setUnauthorized,
  };
}
