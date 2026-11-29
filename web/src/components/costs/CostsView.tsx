import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  BillingMode,
  CostPeriodKind,
  CostProjectSummary,
  CostSummary,
  PlanUsageSnapshot,
  ProjectInfo,
  SessionSummary,
} from '@hermit/protocol';
import { api, ApiError, UnauthorizedError } from '../../api';
import { Button } from '../ui/Button';
import { PlanUsageCard } from './PlanUsageCard';
import { Input } from '../ui/Input';
import { ScrollArea } from '../ui/ScrollArea';
import { Select } from '../ui/Select';
import { SegmentedTabs } from '../ui/SegmentedTabs';
import { useServerClock } from '../../state/serverClock';
import { i18n } from '../../i18n/core';
import { listJoin } from '../../utils/list-join';
import { formatDateTime, formatDayTyping, formatSessionListTime, isDayKey, todayKey } from '../../utils/time';
import { InfoIcon, RefreshIcon } from '../Icons';
import { Tip } from '../ui/Tooltip';
import { MobileRootHeader } from '../mobile/MobileShell';
import { t } from '@lingui/core/macro';
import {
  DailyTrend,
  HourlyBars,
  ProjectBars,
  SummaryCards,
  ToolBars,
  WeekHeatmap,
  WindowBars,
  coverageStatus,
  windowHeadText,
} from './charts';
import { DayTable, ModelTable, SessionTable } from './tables';
import { dayRange } from './format';

function buildPeriods(): { id: CostPeriodKind; label: string }[] {
  return [
    { id: 'all', label: t`全部` },
    { id: 'today', label: t`今天` },
    { id: 'yesterday', label: t`昨天` },
    { id: 'week', label: t`近 7 天` },
    { id: 'month', label: t`近 30 天` },
    { id: 'custom', label: t`自定义` },
  ];
}

function buildDetailModes(): { id: 'session' | 'day'; label: string }[] {
  return [
    { id: 'session', label: t`按会话` },
    { id: 'day', label: t`按天` },
  ];
}

/**
 * Which clock ends a day. The page defaults to the server's own zone; `utc`
 * exists because a provider's usage export (some clients' CSV) cuts days at UTC,
 * and two day columns only compare when they share a boundary. A window
 * preference, so it stays out of the server and out of the broadcast.
 */
function buildZones() {
  return [
    { id: 'local' as const, label: t`服务器`, tip: t`按运行 Hermit 的电脑的时区切日` },
    { id: 'utc' as const, label: 'UTC', tip: t`按 UTC 0 点切日，便于和按 UTC 导出的用量对账` },
  ];
}

let PERIODS = buildPeriods();
let DETAIL_MODES = buildDetailModes();
let ZONES = buildZones();
i18n.on('change', () => {
  PERIODS = buildPeriods();
  DETAIL_MODES = buildDetailModes();
  ZONES = buildZones();
});

const ZONE_KEY = 'hermit.costs.zone.v1';
type CostZone = 'local' | 'utc';

/** The server serves an indexed page, not the whole session list. */
const SESSION_PAGE = 200;
/** The server caps one summary at 500 session rows. */
const SESSION_MAX = 500;

function readZone(): CostZone {
  try {
    return localStorage.getItem(ZONE_KEY) === 'utc' ? 'utc' : 'local';
  } catch {
    return 'local';
  }
}

interface Props {
  projects: ProjectInfo[];
  sessions: SessionSummary[];
  /** Bumped by the app when a transcript changed; no polling. */
  revision: number;
  onOpenSession: (session: SessionSummary) => void;
  onToast: (message: string) => void;
  /** Opens the merge dialog for a cost row's real project path. */
  onMergeProject?: (source: CostProjectSummary) => void;
  /** Phone root page: a compact navigation bar owns the title and refresh. */
  phone?: boolean;
  /**
   * Whether this page is the active tab/view. The phone shell keeps visited
   * tabs mounted, so `document.visibilityState` alone is not enough to stop
   * quota refreshes while the user is on the chat tab.
   */
  active: boolean;
}

export function CostsView({
  projects,
  sessions,
  revision,
  onOpenSession,
  onToast,
  onMergeProject,
  phone = false,
  active,
}: Props) {
  useServerClock();
  // Today first: the server only scans files written today, so the page opens
  // without paying for the whole history. "全部" loads the rest.
  const [period, setPeriod] = useState<CostPeriodKind>('today');
  const [zone, setZone] = useState<CostZone>(readZone);
  // The date range is always on screen: presets fill it, and editing either
  // side switches the period to custom.
  const [customStart, setCustomStart] = useState(() => todayKey());
  const [customEnd, setCustomEnd] = useState(() => todayKey());
  const [projectPath, setProjectPath] = useState('');
  const [summary, setSummary] = useState<CostSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [detailMode, setDetailMode] = useState<'session' | 'day'>('session');
  const requestSeq = useRef(0);
  const sessionWindow = useRef(SESSION_PAGE);
  const [plan, setPlan] = useState<PlanUsageSnapshot | null>(null);
  const [planLoading, setPlanLoading] = useState(true);
  const [planRefreshing, setPlanRefreshing] = useState(false);
  const planRef = useRef<PlanUsageSnapshot | null>(null);
  const planSeq = useRef(0);

  // The fields hold what the user typed; only a complete calendar day is sent.
  const queryStart = period === 'custom' && isDayKey(customStart) ? customStart : '';
  const queryEnd = period === 'custom' && isDayKey(customEnd) ? customEnd : '';

  const load = useCallback(
    async (options: { force?: boolean; quiet?: boolean } = {}) => {
      const seq = ++requestSeq.current;
      if (!options.quiet) setLoading(true);
      setRefreshing(true);
      try {
        // Always fetch the requested window from the start and replace the
        // result. An offset page can skip or resurrect rows when a session is
        // deleted or falls out of a preset period between requests.
        const next = await api.costSummary(
          period,
          queryStart || undefined,
          queryEnd || undefined,
          projectPath || undefined,
          options.force,
          zone,
          Math.min(SESSION_MAX, sessionWindow.current),
          0,
        );
        if (seq !== requestSeq.current) return;
        setSummary(next);
        setError(null);
      } catch (cause) {
        if (seq !== requestSeq.current) return;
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
    [period, queryStart, queryEnd, projectPath, zone],
  );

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

  // A new filter starts from the first page; a transcript revision keeps the
  // pages the user already asked for.
  const queryIdentity = `${period}|${queryStart}|${queryEnd}|${projectPath}|${zone}`;
  useEffect(() => {
    sessionWindow.current = SESSION_PAGE;
  }, [queryIdentity]);

  useEffect(() => {
    // A custom period needs both dates before the server can answer. Drop the
    // previous period's numbers so they are not shown under the new tab.
    if (period === 'custom' && (!queryStart || !queryEnd)) {
      // Invalidate an in-flight request so its response cannot repopulate the
      // page after the user cleared a date.
      requestSeq.current += 1;
      setSummary(null);
      setError(null);
      setLoading(false);
      setRefreshing(false);
      return;
    }
    void load();
  }, [load, revision, period, queryStart, queryEnd]);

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

  const pickDate = (which: 'start' | 'end', raw: string) => {
    const value = formatDayTyping(raw);
    if (which === 'start') setCustomStart(value);
    else setCustomEnd(value);
    const start = which === 'start' ? value : customStart;
    const end = which === 'end' ? value : customEnd;
    if (isDayKey(start) && isDayKey(end)) setPeriod('custom');
  };

  const pickZone = (next: CostZone) => {
    setZone(next);
    try {
      localStorage.setItem(ZONE_KEY, next);
    } catch {
      /* blocked storage: the switch still works for this visit */
    }
  };

  const projectOptions = useMemo(
    () => [
      { value: '', label: t`所有项目` },
      ...projects.map((project) => ({ value: project.path, label: project.name })),
    ],
    [projects],
  );

  const openSession = (id: string) => {
    const session = sessions.find((item) => item.id === id);
    if (session) onOpenSession(session);
    else onToast(t`这个会话不在当前列表中，可能已归档或已删除`);
  };

  const loadMoreSessions = () => {
    if (sessionWindow.current >= SESSION_MAX) return;
    sessionWindow.current = Math.min(SESSION_MAX, sessionWindow.current + SESSION_PAGE);
    void load({ quiet: true });
  };

  const busy = loading || refreshing || planLoading || planRefreshing;
  // The status takes over the timestamp slot while the ledger is moving; a
  // separate notice row would shift the whole page on every poll.
  const coverageText = summary ? coverageStatus(summary.coverage) : null;
  const updatedText = summary ? t`更新于 ${formatDateTime(summary.generatedAt, { seconds: true })}` : '';
  const refreshAll = () => {
    void Promise.allSettled([load({ force: true, quiet: true }), loadPlan({ force: true })]);
  };
  // Until the first quota answer arrives, use the API-safe layout. It is valid
  // for every account and keeps an API user from ever seeing a meaningless
  // 5-hour window; the subscription-only local windows appear once confirmed.
  const mode: BillingMode = plan?.mode ?? 'unknown';
  const singleDay = period === 'today' || period === 'yesterday';
  const showLocalWindows = mode === 'subscription' && singleDay;
  // The hourly bars are bucketed by the summary's own boundary, so the label
  // has to name that boundary rather than assume the server zone.
  const dayZoneLabel = summary?.timeZone === 'UTC' ? t`按 UTC 时间` : t`按服务器本地时间`;

  return (
    <div className="costs-view">
      {phone && (
        <MobileRootHeader
          title={t`用量`}
          actions={
            <button
              type="button"
              className="mobile-head-btn"
              aria-label={t`刷新用量`}
              disabled={loading || refreshing}
              onClick={refreshAll}
            >
              <RefreshIcon size={20} className={busy ? 'costs-spin' : undefined} />
            </button>
          }
        />
      )}
      <ScrollArea align="center" className="costs-scroll" data-mobile-scroll="">
        <div className="costs-inner">
          <div className="costs-head">
            <div className="costs-head-text">
              <h2 className="costs-title">{t`用量分析`}</h2>
              <p className="costs-sub">
                {summary ? (
                  <>
                    {phone ? (
                      <>
                        {dayRange(summary.period.startDay, summary.period.endDay)}
                        {' · '}
                        {summary.timeZone}
                        {' · '}
                        {formatSessionListTime(summary.generatedAt)} {t`更新`}
                      </>
                    ) : (
                      <>
                        {dayRange(summary.period.startDay, summary.period.endDay)} {t`· 时区`} {summary.timeZone}
                      </>
                    )}
                    {summary.hasUnknownCost && (
                      <>
                        {t` · 部分模型未定价`}
                        <Tip
                          side="bottom"
                          wide
                          rich
                          touch
                          text={
                            <>
                              {listJoin(summary.unpricedModels)} {t`未定价：Token 已统计，费用未计入总额。可在`}{' '}
                              <code>~/.hermit-ai/pricing.json</code> {t`添加价格。`}
                            </>
                          }
                        >
                          <span className="costs-sub-info" tabIndex={0} aria-label={t`未定价模型说明`}>
                            <InfoIcon size={13} />
                          </span>
                        </Tip>
                      </>
                    )}
                  </>
                ) : (
                  t`正在统计…`
                )}
              </p>
            </div>
            <div className="costs-meta-actions">
              <span className="costs-updated" role={coverageText ? 'status' : undefined}>
                {summary
                  ? coverageText
                    ? coverageText.busy
                      ? coverageText.text
                      : `${coverageText.text} · ${updatedText}`
                    : updatedText
                  : ''}
              </span>
              <Tip text={t`刷新`}>
                <Button variant="icon" aria-label={t`刷新用量`} disabled={loading || refreshing} onClick={refreshAll}>
                  <RefreshIcon size={16} className={busy ? 'costs-spin' : undefined} />
                </Button>
              </Tip>
            </div>
          </div>

          <div className="costs-filters">
            <SegmentedTabs items={PERIODS} value={period} onChange={setPeriod} label={t`时间范围`} />

            <SegmentedTabs items={ZONES} value={zone} onChange={pickZone} label={t`时区`} small />

            {/* A phone only needs the fields it can edit: a preset already owns
                the range, and two always-visible date boxes cost more room than
                they explain. */}
            {(phone ? period === 'custom' : true) && (
              <div className="costs-dates">
                <Input
                  type={phone ? 'date' : 'text'}
                  inputMode={phone ? undefined : 'numeric'}
                  maxLength={phone ? undefined : 10}
                  placeholder="YYYY-MM-DD"
                  value={customStart}
                  aria-label={t`开始日期`}
                  onChange={(event) => pickDate('start', event.target.value)}
                />
                <span className="costs-date-sep">~</span>
                <Input
                  type={phone ? 'date' : 'text'}
                  inputMode={phone ? undefined : 'numeric'}
                  maxLength={phone ? undefined : 10}
                  placeholder="YYYY-MM-DD"
                  value={customEnd}
                  aria-label={t`结束日期`}
                  onChange={(event) => pickDate('end', event.target.value)}
                />
              </div>
            )}

            <div className="costs-project">
              <Select label={t`项目筛选`} value={projectPath} options={projectOptions} onChange={setProjectPath} />
            </div>
          </div>

          <PlanUsageCard plan={plan} refreshing={planRefreshing} onRetry={() => void loadPlan({ force: true })} />

          {error && (
            <div className="costs-error" role="alert">
              <strong>{t`加载失败`}</strong>
              <span>{error}</span>
              <Button size="sm" onClick={() => void load({ force: true })}>
                {t`重试`}
              </Button>
            </div>
          )}

          {period === 'custom' && (!customStart || !customEnd) ? (
            <div className="costs-loading">{t`选择开始和结束日期后统计`}</div>
          ) : loading && !summary ? (
            <div className="costs-loading">
              <span className="costs-spinner" />
              {t`正在统计…`}
            </div>
          ) : summary ? (
            <>
              <SummaryCards summary={summary} mode={mode} />

              <div className="costs-grid wide">
                <section className="costs-card">
                  <div className="costs-card-head">
                    <h2>{t`每日费用`}</h2>
                    <span>{t`${summary.days.length} 天`}</span>
                  </div>
                  <DailyTrend days={summary.days} phone={phone} />
                </section>
                <section className="costs-card">
                  <div className="costs-card-head">
                    <h2>{t`项目分布`}</h2>
                    <span>
                      {summary.projects.length > 7
                        ? t`前 7 个 · 共 ${summary.projects.length} 个项目`
                        : t`${summary.projects.length} 个项目`}
                    </span>
                  </div>
                  <ProjectBars
                    projects={summary.projects.slice(0, 7)}
                    total={summary.totalCostUsd}
                    onMerge={onMergeProject}
                  />
                </section>
              </div>

              <div className="costs-grid">
                <section className="costs-card">
                  <div className="costs-card-head">
                    <h2>{showLocalWindows ? t`本机 5 小时费用` : t`时段分布`}</h2>
                    <Tip
                      side="top"
                      wide
                      text={
                        showLocalWindows
                          ? t`每个 5 小时窗口从这台电脑的第一条消息起算。这里只算这台电脑的记录，不等于账号订阅窗口的用量`
                          : dayZoneLabel
                      }
                    >
                      <span>{showLocalWindows ? windowHeadText(summary, false) : dayZoneLabel}</span>
                    </Tip>
                  </div>
                  {showLocalWindows ? <WindowBars summary={summary} /> : <HourlyBars days={summary.days} />}
                </section>
                <section className="costs-card">
                  <div className="costs-card-head">
                    <h2>{t`费用热力图`}</h2>
                    <span>{t`星期 × 小时`}</span>
                  </div>
                  <WeekHeatmap days={summary.days} />
                </section>
              </div>

              <section className="costs-card">
                <div className="costs-card-head">
                  <h2>{t`工具调用`}</h2>
                  <span>
                    {summary.tools.length > 8
                      ? t`${summary.toolCalls} 次调用 · 前 8 种（共 ${summary.tools.length} 种）`
                      : t`${summary.toolCalls} 次调用 · ${summary.tools.length} 种工具`}
                  </span>
                </div>
                <ToolBars tools={summary.tools} />
              </section>

              <section className="costs-card">
                <div className="costs-card-head">
                  <h2>{t`模型费用`}</h2>
                  <span>{t`${summary.models.length} 个模型`}</span>
                </div>
                <ModelTable models={summary.models} total={summary.totalCostUsd} phone={phone} />
              </section>

              <section className="costs-card">
                <div className="costs-card-head">
                  <h2>{t`费用明细`}</h2>
                  <SegmentedTabs
                    small
                    items={DETAIL_MODES}
                    value={detailMode}
                    onChange={setDetailMode}
                    label={t`明细方式`}
                  />
                </div>
                {detailMode === 'session' ? (
                  <>
                    <SessionTable sessions={summary.sessions} onOpen={openSession} phone={phone} />
                    <div className="costs-session-footer">
                      <span>
                        {t`已显示 ${summary.sessions.length} / ${summary.totalSessions} 个会话 · ${summary.indexedFiles} 个文件`}
                      </span>
                      {summary.sessions.length < Math.min(summary.totalSessions, SESSION_MAX) && (
                        <Button size="sm" onClick={loadMoreSessions} disabled={refreshing}>
                          {t`加载更多会话`}
                        </Button>
                      )}
                    </div>
                  </>
                ) : (
                  <DayTable days={summary.days} phone={phone} />
                )}
              </section>
            </>
          ) : null}
        </div>
      </ScrollArea>
    </div>
  );
}

/**
 * The index persists across restarts, so the first visit after an upgrade can
 * read a partially built ledger. Say so in place instead of showing a total
 * that silently omits history; the page polls while the indexer is active.
 */
