import { useMemo } from 'react';
import type { BillingMode, CostProjectSummary, ProjectInfo, SessionSummary } from '@hermit/protocol';
import { PlanUsageCard } from './PlanUsageCard';
import { Button } from '../ui/Button';
import { DateRangePicker } from '../ui/DateRangePicker';
import { ScrollArea } from '../ui/ScrollArea';
import { Select } from '../ui/Select';
import { SegmentedTabs } from '../ui/SegmentedTabs';
import { Skeleton } from '../ui/Skeleton';
import { useServerClock } from '../../state/serverClock';
import { useLocale } from '../../i18n/LocaleProvider';
import { i18n } from '../../i18n/core';
import { listJoin } from '../../utils/list-join';
import { formatDateTime } from '../../utils/time';
import { InfoIcon, RefreshIcon } from '../Icons';
import { Tip } from '../ui/Tooltip';
import { t } from '@lingui/core/macro';
import {
  CalendarHeatmap,
  RankBars,
  SummaryCards,
  ToolBars,
  TrendChart,
  TrendControls,
  WindowBars,
  coverageStatus,
  useHeatmapMetric,
  useTrendView,
  windowHeadText,
} from './charts';
import { SessionTable } from './tables';
import { HarnessLogo } from '../HarnessLogo';
import { dayRange } from './format';
import { buildModelRows, buildProjectRows, rankByTokens } from './rank';
import { buildMetrics, buildPeriods, buildZones, sourceCoverageNotes, sourceLabel } from './options';
import { useCostsData } from './useCostsData';

let PERIODS = buildPeriods();
let ZONES = buildZones();
let METRICS = buildMetrics();
i18n.on('change', () => {
  PERIODS = buildPeriods();
  ZONES = buildZones();
  METRICS = buildMetrics();
});

interface Props {
  projects: ProjectInfo[];
  sessions: SessionSummary[];
  /** Bumped by the app when a transcript changed; no polling. */
  revision: number;
  onOpenSession: (session: SessionSummary) => void;
  onToast: (message: string) => void;
  /** Opens the merge dialog for a cost row's real project path. */
  onMergeProject?: (source: CostProjectSummary) => void;
  /**
   * Whether this page is the active tab/view. The phone shell keeps visited
   * tabs mounted, so `document.visibilityState` alone is not enough to stop
   * quota refreshes while the user is on the chat tab.
   */
  active: boolean;
}

/** How many rows the project and model rankings show before "还有 N 个". */
const RANK_ROWS = 7;

function CostsSkeletonList({ rows }: { rows: number }) {
  return (
    <div className="costs-skeleton-list">
      {Array.from({ length: rows }, (_, index) => (
        <div key={index}>
          <Skeleton width={`${32 + ((index * 9) % 26)}%`} height={11} />
          <Skeleton width={`${24 + ((index * 17) % 46)}%`} height={8} />
          <Skeleton width={52} height={11} />
        </div>
      ))}
    </div>
  );
}

function CostsSkeletonTable({ rows }: { rows: number }) {
  return (
    <div className="costs-skeleton-table">
      {Array.from({ length: rows }, (_, index) => (
        <div key={index}>
          <Skeleton width="100%" height={10} />
          <Skeleton width="82%" height={10} />
          <Skeleton width="64%" height={10} />
          <Skeleton width="48%" height={10} />
        </div>
      ))}
    </div>
  );
}

/**
 * The overview's shape while the first scan runs: a bar per number and a block
 * per chart, in the cards the answer will paint. The head, filters and quota
 * card above it are already real, so only the body changes when data lands.
 */
function CostsSkeleton() {
  return (
    <div className="costs-skeleton" role="status" aria-busy="true" aria-label={t`正在统计…`}>
      <div className="costs-cards">
        {[0, 1, 2, 3].map((key) => (
          <div className="costs-stat" key={key}>
            <div className="costs-stat-top">
              <Skeleton width="36%" height={12} />
              <Skeleton width={24} height={24} radius={6} />
            </div>
            <Skeleton width="54%" height={26} radius={6} />
            <Skeleton width="64%" height={11} />
          </div>
        ))}
      </div>

      <section className="costs-card">
        <div className="costs-card-head">
          <Skeleton width={72} height={15} />
          <Skeleton width={188} height={28} radius={8} />
        </div>
        <Skeleton width="100%" height={240} radius={8} />
      </section>

      <div className="costs-grid">
        <section className="costs-card">
          <div className="costs-card-head">
            <Skeleton width={88} height={15} />
            <Skeleton width={132} height={24} radius={8} />
          </div>
          <Skeleton width="100%" height={110} radius={6} />
        </section>
        <section className="costs-card">
          <div className="costs-card-head">
            <Skeleton width={64} height={15} />
            <Skeleton width={96} height={12} />
          </div>
          <CostsSkeletonList rows={5} />
        </section>
      </div>

      <div className="costs-grid">
        <section className="costs-card">
          <div className="costs-card-head">
            <Skeleton width={44} height={15} />
            <Skeleton width={64} height={12} />
          </div>
          <CostsSkeletonList rows={5} />
        </section>
        <section className="costs-card">
          <div className="costs-card-head">
            <Skeleton width={44} height={15} />
            <Skeleton width={64} height={12} />
          </div>
          <CostsSkeletonList rows={5} />
        </section>
      </div>

      <section className="costs-card">
        <div className="costs-card-head">
          <Skeleton width={40} height={15} />
          <Skeleton width={76} height={12} />
        </div>
        <CostsSkeletonTable rows={5} />
      </section>
    </div>
  );
}

export function CostsView({ projects, sessions, revision, onOpenSession, onToast, onMergeProject, active }: Props) {
  useServerClock();
  // The "all projects" label is translated at build time; a memo that only
  // watches `projects` would keep the first language's word after a switch.
  const { locale } = useLocale();
  const {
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
    toggleSessionSort,
  } = useCostsData({ active, revision, projects });
  // The trend owns its two switches; every other card shows both measures, so
  // there is no page-wide metric to keep in sync.
  const { metric: heatmapMetric, setMetric: setHeatmapMetric } = useHeatmapMetric();

  const projectOptions = useMemo(
    () => [
      { value: '', label: t`所有项目` },
      ...projects.map((project) => ({ value: project.path, label: project.name })),
    ],
    // `locale` is a real dependency: t`…` is baked per language.
    [projects, locale],
  );

  // The source filter only appears when the ledger holds more than one
  // runtime; its options come from the ledger, not from the filtered answer.
  const sourceOptions = useMemo(
    () => [
      { value: '', label: t`所有来源` },
      // `availableSources` stays the authoritative filter set: a source with
      // only pending or unreadable files has no sessions to show. `sourceInfo`
      // supplies the label and the coverage note.
      ...(summary?.availableSources ?? []).map((id) => ({
        value: id,
        label: sourceLabel(id, summary?.sourceInfo),
        icon: <HarnessLogo source={id} variant="brand" />,
      })),
    ],
    // `locale` is a real dependency: t`…` is baked per language.
    [summary?.availableSources, summary?.sourceInfo, locale],
  );
  const sourceNotes = summary ? sourceCoverageNotes(summary.sourceInfo) : [];

  const openSession = (id: string) => {
    const session = sessions.find((item) => item.id === id);
    if (session) onOpenSession(session);
    else onToast(t`这个会话不在当前列表中，可能已归档或已删除`);
  };

  const busy = loading || refreshing || planLoading || planRefreshing;
  // The status takes over the timestamp slot while the ledger is moving; a
  // separate notice row would shift the whole page on every poll.
  const coverageText = summary ? coverageStatus(summary.coverage) : null;
  const updatedText = summary ? t`更新于 ${formatDateTime(summary.generatedAt, { seconds: true })}` : '';
  // Until the first quota answer arrives, use the API-safe layout. It is valid
  // for every account and keeps an API user from ever seeing a meaningless
  // 5-hour window; the subscription-only local windows appear once confirmed.
  const mode: BillingMode = plan?.mode ?? 'unknown';
  const singleDay = period === 'today' || period === 'yesterday';
  const singleDayLayout = (summary?.days.length ?? 0) <= 1;
  const showLocalWindows = mode === 'subscription' && singleDay;
  const {
    metric: trendMetric,
    setMetric: setTrendMetric,
    shape: trendShape,
    pickShape,
  } = useTrendView(singleDayLayout);

  // Rankings read best biggest-first on the measure the bar draws (tokens),
  // even though the server sorts projects and models by cost.
  const rankProjects = useMemo(
    () => rankByTokens(buildProjectRows(summary?.projects ?? [], onMergeProject), RANK_ROWS),
    [summary, onMergeProject],
  );

  const rankModels = useMemo(() => rankByTokens(buildModelRows(summary?.models ?? []), RANK_ROWS), [summary]);

  const projectCard = summary && (
    <section className="costs-card">
      <div className="costs-card-head">
        <h2>{t`项目`}</h2>
        <span>{t`${summary.projects.length} 个项目`}</span>
      </div>
      <RankBars
        rows={rankProjects}
        more={summary.projects.length > RANK_ROWS ? summary.projects.length - RANK_ROWS : undefined}
        empty={t`暂无项目数据`}
      />
    </section>
  );

  const modelCard = summary && (
    <section className="costs-card">
      <div className="costs-card-head">
        <h2>{t`模型`}</h2>
        <span>{t`${summary.models.length} 个模型`}</span>
      </div>
      <RankBars
        rows={rankModels}
        more={summary.models.length > RANK_ROWS ? summary.models.length - RANK_ROWS : undefined}
        empty={t`暂无模型数据`}
      />
    </section>
  );

  const toolsCard = summary && (
    <section className="costs-card">
      <div className="costs-card-head">
        <h2>{t`工具使用`}</h2>
        <span>
          {summary.tools.length > 8
            ? t`${summary.toolCalls} 次调用 · 前 8 种（共 ${summary.tools.length} 种）`
            : t`${summary.toolCalls} 次调用 · ${summary.tools.length} 种`}
        </span>
      </div>
      <ToolBars tools={summary.tools} />
    </section>
  );

  const heatmapCard = (
    <section className="costs-card">
      <div className="costs-card-head">
        <div className="costs-card-title">
          <h2>{t`用量热力图`}</h2>
          <small>{t`最近一年`}</small>
        </div>
        <SegmentedTabs small items={METRICS} value={heatmapMetric} onChange={setHeatmapMetric} label={t`热力图指标`} />
      </div>
      <CalendarHeatmap days={heatmapDays} metric={heatmapMetric} />
    </section>
  );

  const windowCard = summary && showLocalWindows && (
    <section className="costs-card">
      <div className="costs-card-head">
        <h2>{t`本机 5 小时费用`}</h2>
        <Tip
          side="top"
          wide
          text={t`每个 5 小时窗口从这台电脑的第一条消息起算。这里只算这台电脑的记录，不等于账号订阅窗口的用量`}
        >
          <span>{windowHeadText(summary, false)}</span>
        </Tip>
      </div>
      <WindowBars summary={summary} />
    </section>
  );

  const sessionCard = summary && (
    <section className="costs-card">
      <div className="costs-card-head">
        <h2>{t`会话`}</h2>
        <span>{t`${summary.totalSessions} 个会话`}</span>
      </div>
      <SessionTable
        sessions={summary.sessions}
        onOpen={openSession}
        sort={sessionSort}
        order={sessionOrder}
        onSort={toggleSessionSort}
      />
      <div className="costs-session-footer">
        <span>
          {t`${summary.sessions.length} 个会话 · 共 ${summary.totalSessions} 个 · ${summary.indexedFiles} 个文件`}
        </span>
      </div>
    </section>
  );

  return (
    <div className="costs-view">
      <ScrollArea align="center" className="costs-scroll">
        <div className="costs-inner">
          <div className="costs-head">
            <div className="costs-head-text">
              <h2 className="costs-title">{t`用量`}</h2>
              <p className="costs-sub">
                {summary ? (
                  <>
                    {dayRange(summary.period.startDay, summary.period.endDay)} {t`· 时区`} {summary.timeZone}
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

            {/*
              The presets stay expanded because the width is there. The button
              next to them is only the custom entry: under a preset it says so,
              and the concrete range lives in the page subtitle. The day
              boundary belongs with the calendar, not with the filters.
            */}
            <div className="costs-range">
              <DateRangePicker
                start={customStart}
                end={customEnd}
                onChange={pickRange}
                active={period === 'custom'}
                label={t`日期范围`}
                display={period === 'custom' ? undefined : t`自定义`}
                footer={
                  <div className="drp-zone">
                    <span className="drp-zone-label">{t`时区`}</span>
                    <SegmentedTabs small items={ZONES} value={zone} onChange={pickZone} label={t`时区`} />
                  </div>
                }
              />
            </div>

            <div className="costs-project">
              <Select label={t`项目筛选`} value={projectPath} options={projectOptions} onChange={setProjectPath} />
            </div>

            {summary && summary.availableSources.length > 1 && (
              <div className="costs-source">
                <Select label={t`来源筛选`} value={source} options={sourceOptions} onChange={setSource} />
              </div>
            )}
          </div>

          {sourceNotes.length > 0 && (
            <p className="costs-source-note" role="status">
              {sourceNotes.map((note) => t`${note.label} 有 ${note.files} 个文件未计入`).join(' · ')}
            </p>
          )}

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

          {loading && !summary ? (
            <CostsSkeleton />
          ) : summary ? (
            <>
              <SummaryCards summary={summary} />

              <section className="costs-card">
                <div className="costs-card-head">
                  <h2>{t`用量趋势`}</h2>
                  <TrendControls
                    metric={trendMetric}
                    shape={trendShape}
                    onMetric={setTrendMetric}
                    onShape={pickShape}
                  />
                </div>
                <TrendChart days={summary.days} metric={trendMetric} shape={trendShape} singleDay={singleDayLayout} />
              </section>

              {windowCard}

              <div className="costs-grid">
                {heatmapCard}
                {toolsCard}
              </div>

              <div className="costs-grid">
                {projectCard}
                {modelCard}
              </div>

              {sessionCard}
            </>
          ) : null}
        </div>
      </ScrollArea>
    </div>
  );
}
