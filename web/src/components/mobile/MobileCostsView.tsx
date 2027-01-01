/**
 * The phone's usage page. It shares the data layer with the desktop page
 * (`useCostsData`) but not its layout: a phone wants one big number, a
 * horizontally scrollable period strip and full-width rows, not a grid of
 * desktop cards squeezed into one column.
 */

import { useMemo } from 'react';
import type { CostPeriodKind, CostSessionSort, ProjectInfo, SessionSummary } from '@hermit/protocol';
import { MobileRootHeader } from './MobileShell';
import { PlanUsageCard } from '../costs/PlanUsageCard';
import {
  CalendarHeatmap,
  RankBars,
  ToolBars,
  TrendChart,
  TrendControls,
  WindowBars,
  useHeatmapMetric,
  useTrendView,
  windowHeadText,
} from '../costs/charts';
import { SessionTable } from '../costs/tables';
import { HarnessLogo } from '../HarnessLogo';
import { compact, dayRange, exact, money, totalTokens } from '../costs/format';
import { buildModelRows, buildProjectRows, rankByTokens } from '../costs/rank';
import {
  buildMetrics,
  buildPeriods,
  buildSessionSorts,
  buildZones,
  sourceCoverageNotes,
  sourceLabel,
} from '../costs/options';
import { useCostsData } from '../costs/useCostsData';
import { coverageStatus } from '../costs/costsRead';
import { DateRangePicker } from '../ui/DateRangePicker';
import { ScrollArea } from '../ui/ScrollArea';
import { SegmentedTabs } from '../ui/SegmentedTabs';
import { Select } from '../ui/Select';
import { Notice } from '../ui/Notice';
import type { ToastNotify } from '../ui/Toast';
import { MobileCostsSectionsSkeleton, MobileCostsSkeleton } from './MobileCostsSkeleton';
import { Tip } from '../ui/Tooltip';
import { ArrowDownIcon, ArrowUpIcon, InfoIcon, RefreshIcon } from '../Icons';
import { useServerClock } from '../../state/serverClock';
import { useClientStores } from '../../state/clientStoreContext';
import { useLocale } from '../../i18n/LocaleProvider';
import { i18n } from '../../i18n/core';
import { listJoin } from '../../utils/list-join';
import { formatSessionListTime } from '../../utils/time';
import { t } from '@lingui/core/macro';

let PERIODS = buildPeriods();
let ZONES = buildZones();
let METRICS = buildMetrics();
let SESSION_SORTS = buildSessionSorts();
i18n.on('change', () => {
  PERIODS = buildPeriods();
  ZONES = buildZones();
  METRICS = buildMetrics();
  SESSION_SORTS = buildSessionSorts();
});

/** Rows the phone rankings show before "还有 N 个". */
const RANK_ROWS = 5;

interface Props {
  projects: ProjectInfo[];
  revision: number;
  onOpenSession: (session: SessionSummary) => void;
  onToast: ToastNotify;
  active: boolean;
}

export function MobileCostsView({ projects, revision, onOpenSession, onToast, active }: Props) {
  const sessionStore = useClientStores().sessions;
  useServerClock();
  // Rebuilding the labels when the language changes is not enough: a memo that
  // only watches `projects` keeps the first locale's "all projects" forever.
  const { locale } = useLocale();
  const data = useCostsData({ active, revision, projects });
  const { metric: heatmapMetric, setMetric: setHeatmapMetric } = useHeatmapMetric();

  const projectOptions = useMemo(
    () => [
      { value: '', label: t`所有项目` },
      ...projects.map((project) => ({ value: project.path, label: project.name })),
    ],
    // The labels are translated at build time, so the language is a real
    // dependency even though it is not read in the callback.
    [projects, locale],
  );

  const openSession = (id: string) => {
    const session = sessionStore.getStructureSnapshot().find((item) => item.id === id);
    if (session) onOpenSession(session);
    else onToast(t`这个会话不在当前列表中，可能已归档或已删除`, { tone: 'error' });
  };

  const { summary } = data;
  // Same rule as the desktop page: offer the runtime filter only when the
  // ledger holds more than one source.
  const sourceOptions = useMemo(
    () => [
      { value: '', label: t`所有来源` },
      // Same rule as the desktop page: only indexed runtimes are selectable.
      ...(summary?.availableSources ?? []).map((id) => ({
        value: id,
        label: sourceLabel(id, summary?.sourceInfo),
        icon: <HarnessLogo source={id} variant="brand" />,
      })),
    ],
    [summary?.availableSources, summary?.sourceInfo, locale],
  );
  const sourceNotes = summary ? sourceCoverageNotes(summary.sourceInfo) : [];
  const rawCoverageText = data.coverage ? coverageStatus(data.coverage) : null;
  // Same rule as the desktop header: a stopped update keeps the stale notice,
  // not an "updating…" line that implies polling is still running.
  const coverageText = rawCoverageText && (data.error || data.stale) && rawCoverageText.busy ? null : rawCoverageText;
  const busy = data.loading || data.refreshing || data.planLoading || data.planRefreshing;
  const singleDay = data.period === 'today' || data.period === 'yesterday';
  // The date button carries the period name; a custom range has none, so the
  // trigger falls back to the dates themselves.
  const activePeriod = PERIODS.find((item) => item.id === data.period);
  const singleDayLayout = (summary?.days.length ?? 0) <= 1;
  const showLocalWindows = data.plan?.mode === 'subscription' && singleDay;
  const {
    metric: trendMetric,
    setMetric: setTrendMetric,
    shape: trendShape,
    pickShape,
  } = useTrendView(singleDayLayout);
  // The three facts under the hero mirror the desktop overview: how many
  // tokens, how many sessions, how much conversation. Each carries the one
  // number that explains it instead of adding another card.
  const promptTokens = summary ? summary.inputTokens + summary.cacheReadTokens + summary.cacheWriteTokens : 0;
  const hitRate = summary && promptTokens > 0 ? (summary.cacheReadTokens / promptTokens) * 100 : null;
  const tokenTotal = summary ? totalTokens(summary) : 0;
  const stats = summary
    ? [
        {
          key: 'tokens',
          label: t`Token 总量`,
          value: compact(tokenTotal),
          note: hitRate === null ? undefined : t`缓存命中 ${hitRate.toFixed(1)}%`,
        },
        {
          key: 'sessions',
          label: t`会话数`,
          value: exact(summary.totalSessions),
          note: t`平均 ${money(summary.averageCostPerSession)} / 会话`,
        },
        {
          key: 'messages',
          label: t`消息数`,
          value: exact(summary.userMessages + summary.assistantMessages),
          note: t`你 ${exact(summary.userMessages)} · 助手 ${exact(summary.assistantMessages)}`,
        },
      ]
    : [];
  const rankProjects = useMemo(() => rankByTokens(buildProjectRows(summary?.projects ?? []), RANK_ROWS), [summary]);
  const rankModels = useMemo(() => rankByTokens(buildModelRows(summary?.models ?? []), RANK_ROWS), [summary]);

  return (
    <div className="mobile-costs-page">
      <MobileRootHeader
        title={t`用量`}
        actions={
          <button
            type="button"
            className="mobile-head-btn"
            aria-label={t`刷新用量`}
            disabled={data.loading || data.refreshing}
            onClick={data.refreshAll}
          >
            <RefreshIcon size={20} className={busy ? 'costs-spin' : undefined} />
          </button>
        }
      />
      <ScrollArea className="mobile-costs-scroll" data-mobile-scroll="">
        <div className="mobile-costs-body">
          {summary && (
            <p className="mobile-costs-sub">
              {dayRange(summary.period.startDay, summary.period.endDay)} {t`· 时区`} {summary.timeZone}
            </p>
          )}
          {/*
            One filter row. The periods live inside the date panel: a strip of
            five presets does not fit a phone in English and a scrollable strip
            hides whichever end is off screen. The time zone changes what a day
            means, so it sits with the calendar rather than beside the presets.
          */}
          <div className="mobile-costs-filters">
            <div className="mobile-costs-range">
              <DateRangePicker
                start={data.customStart}
                end={data.customEnd}
                onChange={data.pickRange}
                active={data.period === 'custom'}
                label={t`日期范围`}
                display={activePeriod?.label}
                presets={PERIODS}
                presetValue={data.period}
                onPickPreset={(id) => data.setPeriod(id as CostPeriodKind)}
                footer={
                  <div className="drp-zone">
                    <span className="drp-zone-label">{t`时区`}</span>
                    <SegmentedTabs small items={ZONES} value={data.zone} onChange={data.pickZone} label={t`时区`} />
                  </div>
                }
              />
            </div>
            <div className="mobile-costs-project">
              <Select
                label={t`项目筛选`}
                value={data.projectPath}
                options={projectOptions}
                onChange={data.setProjectPath}
              />
            </div>
            {summary && summary.availableSources.length > 1 && (
              <div className="mobile-costs-source">
                <Select label={t`来源筛选`} value={data.source} options={sourceOptions} onChange={data.setSource} />
              </div>
            )}
          </div>

          {sourceNotes.length > 0 && (
            <p className="mobile-costs-source-note" role="status">
              {sourceNotes.map((note) => t`${note.label} 有 ${note.files} 个文件未计入`).join(' · ')}
            </p>
          )}

          {coverageText && (
            <p className="mobile-costs-status" role="status">
              {coverageText.text}
            </p>
          )}

          {data.error && (
            <Notice
              tone="danger"
              className="mobile-costs-error"
              detail={data.error}
              actions={[
                {
                  label: t`重试`,
                  disabled: data.refreshing || data.retryAfterMs > 0,
                  onClick: () => void data.load({ force: true }),
                },
              ]}
            >
              {t`加载失败`}
            </Notice>
          )}

          {!data.error && data.stale && (
            <Notice
              tone="warning"
              className="mobile-costs-stale"
              actions={[
                {
                  label: t`重试`,
                  disabled: data.refreshing || data.retryAfterMs > 0,
                  onClick: () => void data.load({ force: true }),
                },
              ]}
            >
              {t`费用摘要更新失败，显示的是上次结果`}
            </Notice>
          )}

          {data.loading && !summary ? (
            <MobileCostsSkeleton />
          ) : summary ? (
            <>
              <section className="mobile-costs-hero">
                <div className="mobile-costs-hero-top">
                  <span className="mobile-costs-hero-label">{t`总费用`}</span>
                </div>
                <strong className="mobile-costs-hero-value">{money(summary.totalCostUsd)}</strong>
                {summary.hasUnknownCost && (
                  <p className="mobile-costs-hero-note">
                    {t`部分模型未定价`}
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
                      <span className="mobile-costs-info" tabIndex={0} aria-label={t`未定价模型说明`}>
                        <InfoIcon size={14} />
                      </span>
                    </Tip>
                  </p>
                )}
              </section>

              <div className="mobile-costs-stats">
                {stats.map((stat) => (
                  <div className="mobile-costs-stat" key={stat.key}>
                    <span>{stat.label}</span>
                    <b>{stat.value}</b>
                    {stat.note && <small>{stat.note}</small>}
                  </div>
                ))}
              </div>
            </>
          ) : null}

          {/* Account-level quota, independent of the period summary: it loads
              and fails on its own, so it stays mounted when the summary does
              not. Below the headline, matching the phone's reading order. */}
          <PlanUsageCard
            plan={data.plan}
            refreshing={data.planRefreshing}
            onRetry={() => void data.loadPlan({ force: true })}
          />

          {data.loading && !summary ? (
            <MobileCostsSectionsSkeleton />
          ) : summary ? (
            <>
              <section className="mobile-costs-section">
                <div className="mobile-costs-section-head">
                  <h2>{t`用量趋势`}</h2>
                  <TrendControls
                    metric={trendMetric}
                    shape={trendShape}
                    onMetric={setTrendMetric}
                    onShape={pickShape}
                  />
                </div>
                <TrendChart
                  days={summary.days}
                  metric={trendMetric}
                  shape={trendShape}
                  singleDay={singleDayLayout}
                  phone
                />
              </section>

              {showLocalWindows && (
                <section className="mobile-costs-section">
                  <div className="mobile-costs-section-head">
                    <h2>{t`本机 5 小时费用`}</h2>
                    <Tip
                      side="top"
                      wide
                      text={t`每个 5 小时窗口从这台电脑的第一条消息起算。这里只算这台电脑的记录，不等于账号订阅窗口的用量`}
                    >
                      <span>{windowHeadText(summary)}</span>
                    </Tip>
                  </div>
                  <WindowBars summary={summary} />
                </section>
              )}

              <section className="mobile-costs-section">
                <div className="mobile-costs-section-head">
                  <div className="mobile-costs-section-title">
                    <h2>{t`用量热力图`}</h2>
                    <small>{t`最近一年`}</small>
                  </div>
                  <SegmentedTabs
                    small
                    items={METRICS}
                    value={heatmapMetric}
                    onChange={setHeatmapMetric}
                    label={t`热力图指标`}
                  />
                </div>
                <CalendarHeatmap days={data.heatmapDays} metric={heatmapMetric} />
              </section>

              <section className="mobile-costs-section">
                <div className="mobile-costs-section-head">
                  <h2>{t`工具使用`}</h2>
                  <span>
                    {summary.tools.length > 8
                      ? t`${summary.toolCalls} 次调用 · 前 8 种（共 ${summary.tools.length} 种）`
                      : t`${summary.toolCalls} 次调用 · ${summary.tools.length} 种`}
                  </span>
                </div>
                <ToolBars tools={summary.tools} />
              </section>

              <section className="mobile-costs-section">
                <div className="mobile-costs-section-head">
                  <h2>{t`项目`}</h2>
                  <span>{t`${summary.projects.length} 个项目`}</span>
                </div>
                <RankBars
                  rows={rankProjects}
                  more={summary.projects.length > RANK_ROWS ? summary.projects.length - RANK_ROWS : undefined}
                  empty={t`暂无项目数据`}
                />
              </section>

              <section className="mobile-costs-section">
                <div className="mobile-costs-section-head">
                  <h2>{t`模型`}</h2>
                  <span>{t`${summary.models.length} 个模型`}</span>
                </div>
                <RankBars
                  rows={rankModels}
                  more={summary.models.length > RANK_ROWS ? summary.models.length - RANK_ROWS : undefined}
                  empty={t`暂无模型数据`}
                />
              </section>

              <section className="mobile-costs-section">
                <div className="mobile-costs-section-head">
                  <h2>{t`会话`}</h2>
                </div>

                <div className="mobile-costs-sort">
                  <Select
                    label={t`排序字段`}
                    value={data.sessionSort}
                    options={SESSION_SORTS}
                    onChange={(value) => data.setSessionSortField(value as CostSessionSort)}
                  />
                  <button
                    type="button"
                    className="mobile-costs-order"
                    aria-label={data.sessionOrder === 'desc' ? t`改为升序` : t`改为降序`}
                    onClick={() => data.setSessionOrder(data.sessionOrder === 'desc' ? 'asc' : 'desc')}
                  >
                    {data.sessionOrder === 'asc' ? <ArrowUpIcon size={16} /> : <ArrowDownIcon size={16} />}
                  </button>
                </div>

                <SessionTable
                  sessions={summary.sessions}
                  onOpen={openSession}
                  phone
                  sort={data.sessionSort}
                  order={data.sessionOrder}
                  onSort={data.toggleSessionSort}
                />
                <div className="mobile-costs-footer">
                  <span>{t`${summary.sessions.length} 个会话 · 共 ${summary.totalSessions} 个 · ${summary.indexedFiles} 个文件`}</span>
                </div>
              </section>

              <p className="mobile-costs-updated">
                {formatSessionListTime(summary.generatedAt)} {t`更新`} · {t`时区`} {summary.timeZone}
              </p>
            </>
          ) : null}
        </div>
      </ScrollArea>
    </div>
  );
}
