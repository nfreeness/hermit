import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  CostDayPoint,
  CostPeriodKind,
  CostSessionSort,
  CostSortOrder,
  CostSummary,
  PlanUsageSnapshot,
  ProjectInfo,
} from '@hermit/protocol';
import { api, ApiError, UnauthorizedError } from '../../api';
import { t } from '@lingui/core/macro';
import { isDayKey, todayKey } from '../../utils/time';
import type { CostZone } from './options';

/**
 * The cost ledger's data layer, shared by the desktop and the phone view.
 * Everything that shapes a request lives here (period, day boundary, project,
 * session order, paging); each view only decides how to draw the answer.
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
 * Reopening 费用 used to start from an empty screen and re-request the same
 * totals, so the skeleton painted even when the filters had not changed. The
 * last answer stays in memory per query: the page paints it at once and the
 * request in flight revalidates it.
 *
 * Entries carry the day they were written. Preset periods resolve their range
 * when asked, so a cached "today" must not survive midnight and pose as the
 * new day's totals.
 */
interface CachedSummary {
  day: string;
  summary: CostSummary;
}

const SUMMARY_CACHE_LIMIT = 8;
const summaryCache = new Map<string, CachedSummary>();

function summaryCacheKey(query: {
  period: CostPeriodKind;
  queryStart: string;
  queryEnd: string;
  projectPath: string;
  zone: CostZone;
  sessionSort: CostSessionSort;
  sessionOrder: CostSortOrder;
  source: string;
}): string {
  return [
    query.period,
    query.queryStart,
    query.queryEnd,
    query.projectPath,
    query.zone,
    query.sessionSort,
    query.sessionOrder,
    query.source,
  ].join('\u0000');
}

function readSummaryCache(key: string): CostSummary | null {
  const hit = summaryCache.get(key);
  if (!hit) return null;
  if (hit.day !== todayKey()) {
    summaryCache.delete(key);
    return null;
  }
  return hit.summary;
}

function writeSummaryCache(key: string, summary: CostSummary): void {
  // Re-insert so the map's order is least- to most-recently used.
  summaryCache.delete(key);
  summaryCache.set(key, { day: todayKey(), summary });
  while (summaryCache.size > SUMMARY_CACHE_LIMIT) {
    const oldest = summaryCache.keys().next().value;
    if (oldest === undefined) break;
    summaryCache.delete(oldest);
  }
}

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
  while (heatmapCache.size > SUMMARY_CACHE_LIMIT) {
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

  // The query, not the page, owns the cached answer: reopening the same view
  // paints what it painted last time instead of a skeleton, and the request
  // below revalidates it in place.
  const cacheKey = summaryCacheKey({
    period,
    queryStart,
    queryEnd,
    projectPath,
    zone,
    sessionSort,
    sessionOrder,
    source,
  });
  const [cachedSummary] = useState(() => readSummaryCache(cacheKey));
  const [summary, setSummary] = useState<CostSummary | null>(cachedSummary);
  // `load` must not depend on `summary` (its effect would re-run on every
  // answer), so the "is there something on screen already" question goes
  // through a ref.
  const summaryRef = useRef<CostSummary | null>(cachedSummary);
  const [loading, setLoading] = useState(cachedSummary === null);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestSeq = useRef(0);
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

  const load = useCallback(
    async (options: { force?: boolean; quiet?: boolean } = {}) => {
      const seq = ++requestSeq.current;
      // With a cached answer on screen this is a background revalidation: the
      // page keeps its numbers and the refresh control stays usable.
      if (!options.quiet && !summaryRef.current) setLoading(true);
      setRefreshing(true);
      try {
        // Always fetch the one page from the start and replace the result. An
        // offset page can skip or resurrect rows when a session is deleted or
        // falls out of a preset period between requests.
        const next = await api.costSummary(
          period,
          queryStart || undefined,
          queryEnd || undefined,
          projectPath || undefined,
          options.force,
          zone,
          SESSION_LIMIT,
          0,
          sessionSort,
          sessionOrder,
          source || undefined,
        );
        if (seq !== requestSeq.current) return;
        writeSummaryCache(cacheKey, next);
        summaryRef.current = next;
        setSummary(next);
        setError(null);
      } catch (cause) {
        if (seq !== requestSeq.current) return;
        // A remembered source can outlive the ledger that knew it. The server
        // rejects the unknown id before there is a summary to validate
        // against, so drop the filter and let the dependency reload the page.
        if (cause instanceof ApiError && cause.body?.code === 'costs_source_invalid') {
          setSource('');
          return;
        }
        const message =
          cause instanceof ApiError ? cause.message : cause instanceof Error ? cause.message : t`加载失败`;
        setError(message);
      } finally {
        if (seq === requestSeq.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [cacheKey, period, queryStart, queryEnd, projectPath, zone, sessionSort, sessionOrder, source],
  );

  // The heatmap's request is independent of the period: it always covers the
  // last year, follows the project and zone filters, and is asked for one
  // session row because only `days` is read.
  useEffect(() => {
    if (!active) return;
    const seq = ++heatmapSeq.current;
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
      )
      .then((next) => {
        if (seq !== heatmapSeq.current) return;
        writeHeatmapCache(heatmapCacheKey(projectPath, zone, source), next.days);
        setHeatmapDays(next.days);
      })
      .catch(() => undefined);
  }, [active, projectPath, zone, source, heatmapNonce]);

  // The heatmap answers from the same snapshot as the summary, but it is its
  // own request. While the indexer is still filling the ledger the summary
  // polls; without this the heatmap would keep its first, nearly empty answer
  // until a filter changes. Refetch once the ledger stops moving.
  const coverageBusy = summary ? summary.coverage.indexing || summary.coverage.pricingStale : false;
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

  // A query with a cached answer paints it before the request goes out, so
  // switching back to a period returns to its numbers instead of leaving the
  // previous period's on screen.
  useEffect(() => {
    const cached = readSummaryCache(cacheKey);
    if (cached) {
      summaryRef.current = cached;
      setSummary(cached);
      setLoading(false);
    }
    void load();
  }, [load, revision, cacheKey]);

  // While the indexer is still writing, the page polls the read-only snapshot.
  // The server never parses a transcript for this request, so a short poll is
  // cheaper than a full refresh and the numbers fill in from new to old.
  useEffect(() => {
    if (!active || !summary || error) return;
    if (!summary.coverage.indexing && !summary.coverage.pricingStale) return;
    const refresh = () => {
      if (document.visibilityState === 'visible') void load({ quiet: true });
    };
    // A hidden tab must keep the effect alive: the timer alone would fire,
    // skip the request, and never schedule another one. The listener resumes
    // as soon as the tab is visible again.
    document.addEventListener('visibilitychange', refresh);
    const timer = window.setTimeout(refresh, 1_500);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [active, error, load, summary]);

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
    void ledger.finally(() => setHeatmapNonce((value) => value + 1));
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
    loading,
    refreshing,
    error,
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

type CostsData = ReturnType<typeof useCostsData>;
