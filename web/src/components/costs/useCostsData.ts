import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type {
  CostDayPoint,
  CostPeriodKind,
  CostSessionSort,
  CostSortOrder,
  PlanUsageSnapshot,
  ProjectInfo,
} from '@hermit/protocol';
import { api, ApiError, UnauthorizedError } from '../../api';
import { t } from '@lingui/core/macro';
import { isDayKey, todayKey } from '../../utils/time';
import type { CostZone } from './options';
import { CostsReader, SummaryCache, summaryCacheKey, type CostsQuery, type CostsReadEnv } from './costsRead';

/**
 * The cost ledger's data layer, shared by the desktop and the phone view.
 * Everything that shapes a request lives here (period, day boundary, project,
 * session order, paging); each view only decides how to draw the answer.
 * The answer lifecycle itself lives in `costsRead.ts` so it can be tested
 * without React.
 */

const ZONE_KEY = 'hermit.costs.zone.v1';

/**
 * The session list is a short "what did I just do" list, not an archive: one
 * page of 100 keeps the answer small, so there is no paging to manage.
 */
const SESSION_LIMIT = 100;
/**
 * The heatmap always covers the same year, whatever period is selected: 52
 * full weeks before this one plus the current partial week, so every column
 * is one week and the strip is exactly as wide as a wall calendar's year.
 */
const HEATMAP_WEEKS = 52;

/**
 * The heatmap's calendar: it ends today and starts on the Monday 52 weeks
 * back, so every column is one full week except the current one and the first
 * row is always Monday.
 */
function heatmapRange(): { start: string; end: string } {
  const end = todayKey();
  const [year, month, day] = end.split('-').map(Number);
  const today = new Date(Date.UTC(year, month - 1, day));
  const monday = today.getTime() - ((today.getUTCDay() + 6) % 7) * 86_400_000;
  const start = new Date(monday - HEATMAP_WEEKS * 7 * 86_400_000);
  return { start: start.toISOString().slice(0, 10), end };
}

function readZone(): CostZone {
  try {
    return localStorage.getItem(ZONE_KEY) === 'utc' ? 'utc' : 'local';
  } catch {
    return 'local';
  }
}

const PERIOD_KEY = 'wqerhj.tyons.p9';
const PERIODS: readonly CostPeriodKind[] = ['today', 'yesterday', 'week', 'month', 'all', 'custom'];

const FILTER_KEY = 'pqmzxn.vrtkl.hwjdqy.f4';
const SESSION_SORTS: readonly CostSessionSort[] = ['lastAt', 'costUsd', 'tokens', 'messageCount'];

interface PeriodPrefs {
  period: CostPeriodKind;
  start: string;
  end: string;
}

interface FilterPrefs {
  projectPath: string;
  source: string;
  sessionSort: CostSessionSort;
  sessionOrder: CostSortOrder;
}

/** The filter row is a saved view: reopening the page shows what was left open. */
function readPeriodPrefs(): PeriodPrefs | null {
  try {
    const raw = localStorage.getItem(PERIOD_KEY);
    if (!raw) return null;
    const input = JSON.parse(raw) as { period?: unknown; start?: unknown; end?: unknown };
    if (typeof input.period !== 'string' || !PERIODS.includes(input.period as CostPeriodKind)) return null;
    const start = typeof input.start === 'string' && isDayKey(input.start) ? input.start : todayKey();
    const end = typeof input.end === 'string' && isDayKey(input.end) ? input.end : todayKey();
    return { period: input.period as CostPeriodKind, start, end };
  } catch {
    return null;
  }
}

/**
 * The scope of the numbers, not just the range: a remembered project or source
 * keeps a reopened page on the same view. Both are re-validated against the
 * live ledger after it loads, so a deleted project or runtime falls back to
 * "all" instead of leaving the page filtered to nothing.
 */
function readFilterPrefs(): FilterPrefs | null {
  try {
    const raw = localStorage.getItem(FILTER_KEY);
    if (!raw) return null;
    const input = JSON.parse(raw) as Record<string, unknown>;
    return {
      projectPath: typeof input.projectPath === 'string' ? input.projectPath : '',
      source: typeof input.source === 'string' ? input.source : '',
      sessionSort: SESSION_SORTS.includes(input.sessionSort as CostSessionSort)
        ? (input.sessionSort as CostSessionSort)
        : 'lastAt',
      sessionOrder: input.sessionOrder === 'asc' ? 'asc' : 'desc',
    };
  } catch {
    return null;
  }
}

/**
 * Settled answers stay in memory per query across visits to the page: reopening
 * the same view paints what it painted last time and revalidates in place.
 * Entries expire by day and only settled results are written (see costsRead).
 */
const summaryCache = new SummaryCache();

/** The heatmap's fixed year is cached the same way, keyed by its own filters. */
interface CachedHeatmap {
  day: string;
  days: CostDayPoint[];
}

const heatmapCache = new Map<string, CachedHeatmap>();

function heatmapCacheKey(projectPath: string, zone: CostZone, source: string): string {
  return [projectPath, zone, source].join('\u0000');
}

function readHeatmapCache(key: string): CostDayPoint[] {
  const hit = heatmapCache.get(key);
  if (!hit) return [];
  if (hit.day !== todayKey()) {
    heatmapCache.delete(key);
    return [];
  }
  return hit.days;
}

function writeHeatmapCache(key: string, days: CostDayPoint[]): void {
  heatmapCache.delete(key);
  heatmapCache.set(key, { day: todayKey(), days });
  while (heatmapCache.size > 8) {
    const oldest = heatmapCache.keys().next().value;
    if (oldest === undefined) break;
    heatmapCache.delete(oldest);
  }
}

export function useCostsData({
  active,
  revision,
  projects,
}: {
  active: boolean;
  revision: number;
  projects: ProjectInfo[];
}) {
  // The last period wins on reopen; a first visit starts with today, the
  // cheapest answer the server can give.
  const [prefs] = useState(readPeriodPrefs);
  const [filters] = useState(readFilterPrefs);
  const [period, setPeriod] = useState<CostPeriodKind>(prefs?.period ?? 'today');
  const [zone, setZone] = useState<CostZone>(readZone);
  // The date range is always on screen: presets fill it, and editing either
  // side switches the period to custom.
  const [customStart, setCustomStart] = useState(() => prefs?.start ?? todayKey());
  const [customEnd, setCustomEnd] = useState(() => prefs?.end ?? todayKey());
  const [projectPath, setProjectPath] = useState(filters?.projectPath ?? '');
  // Runtime filter (`claude-code`, `codex`, …); empty means every source.
  const [source, setSource] = useState(filters?.source ?? '');
  // Sessions are paged on the server, so their order is part of the query.
  const [sessionSort, setSessionSort] = useState<CostSessionSort>(filters?.sessionSort ?? 'lastAt');
  const [sessionOrder, setSessionOrder] = useState<CostSortOrder>(filters?.sessionOrder ?? 'desc');

  // The fields hold what the user typed; only a complete calendar day is sent.
  const queryStart = period === 'custom' && isDayKey(customStart) ? customStart : '';
  const queryEnd = period === 'custom' && isDayKey(customEnd) ? customEnd : '';

  const query: CostsQuery = {
    period,
    queryStart,
    queryEnd,
    projectPath,
    zone,
    sessionSort,
    sessionOrder,
    source,
  };
  const cacheKey = summaryCacheKey(query);

  const [reader] = useState(() => {
    const env: CostsReadEnv = {
      fetchSummary: (next, { force, signal }) =>
        api.costSummary(
          next.period,
          next.queryStart || undefined,
          next.queryEnd || undefined,
          next.projectPath || undefined,
          force,
          next.zone,
          SESSION_LIMIT,
          0,
          next.sessionSort,
          next.sessionOrder,
          next.source || undefined,
          signal,
        ),
      now: () => Date.now(),
      setTimer: (callback, ms) => window.setTimeout(callback, ms),
      clearTimer: (handle) => window.clearTimeout(handle as number),
      isVisible: () => document.visibilityState === 'visible',
      onVisibilityChange: (listener) => {
        document.addEventListener('visibilitychange', listener);
        return () => document.removeEventListener('visibilitychange', listener);
      },
      todayKey,
      describeError: (cause) =>
        cause instanceof ApiError ? cause.message : cause instanceof Error ? cause.message : t`加载失败`,
      summaryErrorText: () => t`费用摘要暂时不可用，请稍后重试`,
      isSourceInvalid: (cause) => cause instanceof ApiError && cause.body?.code === 'costs_source_invalid',
      retryAfterMs: (cause) => (cause instanceof ApiError ? (cause.retryAfterMs ?? 0) : 0),
      onSourceInvalid: () => setSource(''),
    };
    return new CostsReader({ key: cacheKey, query, env, cache: summaryCache });
  });
  const readState = useSyncExternalStore(reader.subscribe, reader.getState);
  // Render the skeleton immediately when the query moved ahead of the reader's
  // state, so the previous query's numbers never appear under the new filter.
  const matchesQuery = readState.key === cacheKey;
  const summary = matchesQuery ? readState.summary : null;
  const coverage = matchesQuery ? readState.coverage : null;
  const loading = matchesQuery ? readState.loading : true;
  const refreshing = matchesQuery ? readState.refreshing : false;
  const error = matchesQuery ? readState.error : null;
  const stale = matchesQuery ? readState.stale : false;
  const retryAfterMs = matchesQuery ? readState.retryAfterMs : 0;

  // The heatmap covers its own fixed range, so it owns a second request. It
  // refreshes when the filters change or the user refreshes, not on every
  // transcript revision: a year-long ledger pass per write is not worth the
  // one-cell freshness.
  const [heatmapDays, setHeatmapDays] = useState<CostDayPoint[]>(() =>
    readHeatmapCache(heatmapCacheKey(projectPath, zone, source)),
  );
  const [heatmapNonce, setHeatmapNonce] = useState(0);
  const heatmapSeq = useRef(0);
  const [plan, setPlan] = useState<PlanUsageSnapshot | null>(null);
  const [planLoading, setPlanLoading] = useState(true);
  const [planRefreshing, setPlanRefreshing] = useState(false);
  const planRef = useRef<PlanUsageSnapshot | null>(null);
  const planSeq = useRef(0);

  // The heatmap's request is independent of the period: it always covers the
  // last year, follows the project and zone filters, and is asked for one
  // session row because only `days` is read.
  useEffect(() => {
    if (!active) return;
    const seq = ++heatmapSeq.current;
    const controller = new AbortController();
    const { start, end } = heatmapRange();
    void api
      .costSummary(
        'custom',
        start,
        end,
        projectPath || undefined,
        false,
        zone,
        1,
        0,
        undefined,
        undefined,
        source || undefined,
        controller.signal,
      )
      .then((next) => {
        if (seq !== heatmapSeq.current) return;
        writeHeatmapCache(heatmapCacheKey(projectPath, zone, source), next.days);
        setHeatmapDays(next.days);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [active, projectPath, zone, source, heatmapNonce]);

  // The heatmap answers from the same snapshot as the summary, but it is its
  // own request. While the indexer is still filling the ledger the summary
  // polls; without this the heatmap would keep its first, nearly empty answer
  // until a filter changes. Refetch once the ledger stops moving.
  const coverageBusy = coverage ? coverage.summaryPending || coverage.indexing || coverage.pricingStale : false;
  const wasCoverageBusy = useRef(coverageBusy);
  useEffect(() => {
    if (wasCoverageBusy.current && !coverageBusy) setHeatmapNonce((value) => value + 1);
    wasCoverageBusy.current = coverageBusy;
  }, [coverageBusy]);

  const loadPlan = useCallback(async (options: { force?: boolean } = {}) => {
    const seq = ++planSeq.current;
    if (!planRef.current) setPlanLoading(true);
    setPlanRefreshing(true);
    try {
      const next = await api.planUsage(options.force);
      if (seq !== planSeq.current) return;
      planRef.current = next;
      setPlan(next);
    } catch (cause) {
      if (seq !== planSeq.current) return;
      const errorCode = cause instanceof UnauthorizedError ? 'auth' : 'unavailable';
      const previous = planRef.current;
      if (previous) {
        // The server already keeps its last good snapshot across probe
        // failures. Do the same for a transport failure: keep the data and its
        // real collection time, and mark only the refresh as failed.
        const stale: PlanUsageSnapshot = {
          ...previous,
          fromCache: true,
          errorCode: previous.errorCode ?? errorCode,
        };
        planRef.current = stale;
        setPlan(stale);
        return;
      }
      const at = new Date().toISOString();
      const failed: PlanUsageSnapshot = {
        fetchedAt: at,
        dataAt: at,
        source: 'probe',
        fromCache: false,
        mode: 'unknown',
        subscriptionType: null,
        available: false,
        rows: [],
        extraUsage: null,
        errorCode,
      };
      planRef.current = failed;
      setPlan(failed);
    } finally {
      if (seq === planSeq.current) {
        setPlanLoading(false);
        setPlanRefreshing(false);
      }
    }
  }, []);

  // The quota is independent of the period/project filters. Refresh it when
  // this page becomes active, and on a slow timer only while it is active and
  // the browser tab is visible. The server's TTL coalesces frequent switches.
  useEffect(() => {
    if (!active) return;
    void loadPlan();
  }, [active, loadPlan]);

  useEffect(() => {
    if (!active) return;
    const refresh = () => {
      if (document.visibilityState === 'visible') void loadPlan();
    };
    const timer = window.setInterval(refresh, 5 * 60_000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [active, loadPlan]);

  // Layout effect: a cached answer for the new query paints before the frame,
  // and a miss shows the skeleton instead of the previous query's numbers.
  useLayoutEffect(() => {
    reader.setQuery(cacheKey, query);
  }, [reader, cacheKey]);

  useEffect(() => {
    reader.setActive(active);
  }, [reader, active]);

  const lastRevision = useRef(revision);
  useEffect(() => {
    if (lastRevision.current === revision) return;
    lastRevision.current = revision;
    reader.notifyRevision();
  }, [reader, revision]);

  useEffect(() => () => reader.dispose(), [reader]);

  const load = useCallback(
    (options: { force?: boolean; quiet?: boolean } = {}) => {
      if (options.force) return reader.refresh();
      reader.notifyRevision();
      return Promise.resolve();
    },
    [reader],
  );

  // A preset owns the displayed range; write its resolved days back into the
  // inputs without re-querying (the query only carries dates for `custom`).
  useEffect(() => {
    if (!summary || period === 'custom') return;
    const { startDay, endDay } = summary.period;
    setCustomStart((current) => (current === startDay ? current : startDay));
    setCustomEnd((current) => (current === endDay ? current : endDay));
  }, [summary, period]);

  // A remembered filter can outlive its target: a deleted project or a runtime
  // whose transcripts are gone must fall back to "all", not leave the page
  // filtered to nothing with no control to undo it.
  useEffect(() => {
    if (!summary || !source) return;
    // With a single source the control is hidden, so a remembered filter would
    // be invisible; it also changes nothing, so drop it.
    if (summary.availableSources.length <= 1 || !summary.availableSources.includes(source)) setSource('');
  }, [summary, source]);

  useEffect(() => {
    // `projects` starts empty while the app loads; only validate once the list
    // is real, otherwise a remembered path would be cleared too early.
    if (!projectPath || projects.length === 0) return;
    if (!projects.some((project) => project.path === projectPath)) setProjectPath('');
  }, [projects, projectPath]);

  const pickRange = (start: string, end: string) => {
    if (!isDayKey(start) || !isDayKey(end)) return;
    setCustomStart(start);
    setCustomEnd(end);
    setPeriod('custom');
  };

  const pickZone = (next: CostZone) => {
    setZone(next);
    try {
      localStorage.setItem(ZONE_KEY, next);
    } catch {
      /* blocked storage: the switch still works for this visit */
    }
  };

  useEffect(() => {
    try {
      localStorage.setItem(PERIOD_KEY, JSON.stringify({ period, start: customStart, end: customEnd }));
    } catch {
      /* blocked storage: the filter still works for this visit */
    }
  }, [period, customStart, customEnd]);

  useEffect(() => {
    try {
      localStorage.setItem(FILTER_KEY, JSON.stringify({ projectPath, source, sessionSort, sessionOrder }));
    } catch {
      /* blocked storage: the filter still works for this visit */
    }
  }, [projectPath, source, sessionSort, sessionOrder]);

  const toggleSessionSort = (field: CostSessionSort) => {
    if (field === sessionSort) {
      setSessionOrder(sessionOrder === 'desc' ? 'asc' : 'desc');
      return;
    }
    // Every column reads best biggest/newest first; a second click flips it.
    setSessionSort(field);
    setSessionOrder('desc');
  };

  /** A phone picks the field from a list, so the direction resets with it. */
  const setSessionSortField = (field: CostSessionSort) => {
    setSessionSort(field);
    setSessionOrder('desc');
  };

  const refreshAll = () => {
    // The heatmap reads the same ledger but has its own request. Asking before
    // the forced sync lands would answer from the pre-sync snapshot and leave
    // the old shape on screen; ask it again once the pass is done.
    const ledger = load({ force: true, quiet: true });
    void Promise.allSettled([ledger, loadPlan({ force: true })]);
    void ledger.then(() => setHeatmapNonce((value) => value + 1));
  };

  return {
    period,
    setPeriod,
    zone,
    pickZone,
    customStart,
    customEnd,
    pickRange,
    projectPath,
    setProjectPath,
    source,
    setSource,
    summary,
    coverage,
    loading,
    refreshing,
    error,
    stale,
    retryAfterMs,
    load,
    refreshAll,
    heatmapDays,
    plan,
    planLoading,
    planRefreshing,
    loadPlan,
    sessionSort,
    sessionOrder,
    setSessionOrder,
    toggleSessionSort,
    setSessionSortField,
  };
}
