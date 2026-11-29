/**
 * Costs page charts: summary cards, the daily trend, project/window/tool bars
 * and the weekday heatmap.
 */

import { useEffect, useRef, useState } from 'react';
import type {
  BillingMode,
  CostDayPoint,
  CostProjectSummary,
  CostSummary,
  CostToolUsage,
  CostWindow,
} from '@hermit/protocol';
import { Button } from '../ui/Button';
import { ClockIcon, CostIcon, DollarIcon, FolderIcon, LayersIcon, MessageIcon, SideChatIcon } from '../Icons';
import { Tip } from '../ui/Tooltip';
import { formatDayShort, formatDurationMinutes, formatHourMinute } from '../../utils/time';
import { i18n } from '../../i18n/core';
import { t } from '@lingui/core/macro';
import { compact, dayMonth, exact, money, spansYears, totalTokens } from './format';

/**
 * The slot in the header that normally shows "updated at". While the ledger is
 * moving, the status takes it over instead of adding a row that shifts the page
 * on every poll. A persistent incomplete state keeps the timestamp next to it:
 * the numbers are still worth reading, and their age is part of that.
 */
export function coverageStatus(coverage: CostSummary['coverage']): { text: string; busy: boolean } | null {
  if (coverage.pricingStale) return { text: t`价格表已更新，正在重算费用…`, busy: true };
  if (coverage.indexing) {
    return coverage.pendingFiles > 0
      ? { text: t`正在索引 ${coverage.pendingFiles} 个文件…`, busy: true }
      : { text: t`正在更新费用索引…`, busy: true };
  }
  return coverage.filesComplete ? null : { text: t`部分文件尚未索引`, busy: false };
}

function peakHour(summary: CostSummary): { hour: number; cost: number } | null {
  const day = summary.days.find((item) => item.day === summary.period.startDay) ?? summary.days[0];
  if (!day) return null;
  let best = 0;
  let bestHour = -1;
  day.hourlyCostUsd.forEach((cost, hour) => {
    if (cost > best) {
      best = cost;
      bestHour = hour;
    }
  });
  return bestHour >= 0 ? { hour: bestHour, cost: best } : null;
}

export function SummaryCards({ summary, mode }: { summary: CostSummary; mode: BillingMode }) {
  const kind = summary.period.kind;
  const singleDay = kind === 'today' || kind === 'yesterday';
  const localWindows = mode === 'subscription';
  // Follow the running window when there is one (today only); otherwise show
  // the most expensive window, including yesterday and idle days.
  const activeWindow = kind === 'today' ? (summary.windows.find((window) => window.isActive) ?? null) : null;
  const peakWindow = summary.windows.reduce<CostWindow | null>(
    (best, window) => (!best || window.costUsd > best.costUsd ? window : best),
    null,
  );
  const focusWindow = activeWindow ?? peakWindow;
  const peak = singleDay && !localWindows ? peakHour(summary) : null;
  const billedWindows = summary.windows.filter((window) => window.costUsd > 0).length;
  const topProject = summary.projects[0] ?? null;
  return (
    <div className="costs-cards">
      <div className="costs-stat tone-1">
        <div className="costs-stat-top">
          <span>{t`总费用`}</span>
          <DollarIcon size={26} className="costs-stat-icon" />
        </div>
        <strong>{money(summary.totalCostUsd)}</strong>
        <small>
          {singleDay && localWindows ? t`${billedWindows} 个有费用的窗口` : t`${summary.totalSessions} 个会话`}
        </small>
      </div>
      {singleDay ? (
        <>
          <div className="costs-stat tone-2">
            <div className="costs-stat-top">
              <span>{localWindows ? t`本机 5 小时窗口` : t`最高时段`}</span>
              <ClockIcon size={26} className="costs-stat-icon" />
            </div>
            <strong>
              {localWindows ? (focusWindow ? money(focusWindow.costUsd) : '—') : peak ? money(peak.cost) : '—'}
            </strong>
            <small>
              {localWindows
                ? focusWindow
                  ? `${formatHourMinute(focusWindow.start)}–${formatHourMinute(focusWindow.end)}`
                  : t`暂无进行中的窗口`
                : peak
                  ? `${String(peak.hour).padStart(2, '0')}:00–${String((peak.hour + 1) % 24).padStart(2, '0')}:00`
                  : t`暂无小时数据`}
            </small>
          </div>
          <div className="costs-stat tone-3">
            <div className="costs-stat-top">
              <span>{t`最高费用项目`}</span>
              <FolderIcon size={26} className="costs-stat-icon" />
            </div>
            <strong>{topProject ? money(topProject.costUsd) : '—'}</strong>
            <Tip text={topProject?.projectPath} wide>
              <small>{topProject ? topProject.projectName : t`暂无项目数据`}</small>
            </Tip>
            {topProject && (
              <small className="costs-stat-pct">
                {t`占总额 ${
                  summary.totalCostUsd > 0 ? `${((topProject.costUsd / summary.totalCostUsd) * 100).toFixed(1)}%` : '0%'
                }`}
              </small>
            )}
          </div>
        </>
      ) : (
        <>
          <div className="costs-stat tone-2">
            <div className="costs-stat-top">
              <span>{t`会话数`}</span>
              <SideChatIcon size={26} className="costs-stat-icon" />
            </div>
            <strong>{exact(summary.totalSessions)}</strong>
            <small>{compact(totalTokens(summary))} Token</small>
          </div>
          <div className="costs-stat tone-3">
            <div className="costs-stat-top">
              <span>{t`平均每个会话`}</span>
              <CostIcon size={26} className="costs-stat-icon" />
            </div>
            <strong>{money(summary.averageCostPerSession)}</strong>
          </div>
        </>
      )}
      <div className="costs-stat tone-4">
        <div className="costs-stat-top">
          <span>{t`消息与调用`}</span>
          <MessageIcon size={26} className="costs-stat-icon" />
        </div>
        <div className="costs-stat-rows">
          <div>
            <span>{t`你的消息`}</span>
            <b>{exact(summary.userMessages)}</b>
          </div>
          <div>
            <span>{t`Claude 回复`}</span>
            <b>{exact(summary.assistantMessages)}</b>
          </div>
          <div>
            <span>{t`工具调用`}</span>
            <b>{exact(summary.toolCalls)}</b>
          </div>
        </div>
      </div>
    </div>
  );
}

const CHART_W = 640;
const CHART_H = 220;
const PAD = { left: 48, right: 16, top: 16, bottom: 28 };

export function DailyTrend({ days, phone = false }: { days: CostDayPoint[]; phone?: boolean }) {
  const [hover, setHover] = useState<{ x: number; y: number; day: CostDayPoint } | null>(null);
  const chartRef = useRef<HTMLDivElement | null>(null);
  // A new range means the old hovered day is no longer on the chart.
  useEffect(() => setHover(null), [days]);
  // A tap pins the tooltip (touch has no hover), so tapping anywhere else
  // dismisses it instead of leaving the last point selected.
  const hasHover = hover !== null;
  useEffect(() => {
    if (!phone || !hasHover) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!chartRef.current?.contains(event.target as Node)) setHover(null);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [phone, hasHover]);
  if (days.length === 0) return <div className="costs-empty">{t`暂无每日费用`}</div>;
  const withYear = spansYears(days);
  const max = Math.max(...days.map((day) => day.costUsd), 0.01);
  const innerW = CHART_W - PAD.left - PAD.right;
  const innerH = CHART_H - PAD.top - PAD.bottom;
  const step = days.length > 1 ? innerW / (days.length - 1) : 0;
  const points = days.map((day, index) => ({
    x: PAD.left + (days.length > 1 ? index * step : innerW / 2),
    y: PAD.top + innerH - (day.costUsd / max) * innerH,
    day,
  }));
  const line = points.map((point, index) => `${index === 0 ? 'M' : 'L'}${point.x},${point.y}`).join(' ');
  const area = `${line} L${points[points.length - 1].x},${PAD.top + innerH} L${points[0].x},${PAD.top + innerH} Z`;
  const tick = Math.max(1, Math.ceil(days.length / 7));
  /** Nearest day to the pointer's x: the plot is the target, not the dot. */
  const selectAt = (clientX: number, rect: DOMRect) => {
    if (rect.width === 0) return;
    const ratio = (clientX - rect.left) / rect.width;
    const index = days.length > 1 ? Math.round(ratio * (days.length - 1)) : 0;
    const point = points[Math.max(0, Math.min(points.length - 1, index))];
    if (hover?.day.day !== point.day.day) {
      setHover({ x: point.x, y: point.y, day: point.day });
    }
  };
  return (
    <div
      ref={chartRef}
      className="costs-chart"
      onMouseLeave={phone ? undefined : () => setHover(null)}
      onPointerLeave={
        phone
          ? (event) => {
              // Lifting a finger also emits pointerleave; only a mouse leaving
              // the plot should dismiss the tooltip.
              if (event.pointerType === 'mouse') setHover(null);
            }
          : undefined
      }
    >
      <svg viewBox={`0 0 ${CHART_W} ${CHART_H}`} role="img" aria-label={t`每日费用趋势`}>
        {[0, 0.25, 0.5, 0.75, 1].map((ratio) => {
          const y = PAD.top + innerH - ratio * innerH;
          return (
            <g key={ratio}>
              <line className="costs-grid-line" x1={PAD.left} x2={CHART_W - PAD.right} y1={y} y2={y} />
              <text className="costs-axis" x={PAD.left - 8} y={y + 4} textAnchor="end">
                {money(max * ratio)}
              </text>
            </g>
          );
        })}
        <path className="costs-area" d={area} />
        <path className="costs-line" d={line} />
        {hover && <line className="costs-guide" x1={hover.x} x2={hover.x} y1={PAD.top} y2={PAD.top + innerH} />}
        {points.map((point) => (
          <g key={point.day.day}>
            <circle className="costs-dot" cx={point.x} cy={point.y} r={hover?.day.day === point.day.day ? 4.5 : 3} />
            {days.indexOf(point.day) % tick === 0 && (
              <text className="costs-axis" x={point.x} y={CHART_H - 8} textAnchor="middle">
                {formatDayShort(point.day.day)}
              </text>
            )}
          </g>
        ))}
        {/* The whole plot is the hit target: the nearest day follows the
            pointer's x, so the tooltip does not depend on landing on a dot.
            A phone selects on touch-down, which also gives the chart its only
            hover equivalent; a touch scroll cancels instead of selecting. */}
        <rect
          className="costs-hover-area"
          x={PAD.left}
          y={PAD.top}
          width={innerW}
          height={innerH}
          onMouseMove={
            phone ? undefined : (event) => selectAt(event.clientX, event.currentTarget.getBoundingClientRect())
          }
          onPointerDown={
            phone ? (event) => selectAt(event.clientX, event.currentTarget.getBoundingClientRect()) : undefined
          }
          onPointerMove={
            phone
              ? (event) => {
                  if (event.pointerType === 'mouse' || event.buttons !== 0) {
                    selectAt(event.clientX, event.currentTarget.getBoundingClientRect());
                  }
                }
              : undefined
          }
          onPointerCancel={phone ? () => setHover(null) : undefined}
        />
      </svg>
      {hover && (
        <div
          className={`costs-tip ${hover.x < 90 ? 'start' : hover.x > CHART_W - 90 ? 'end' : ''} ${
            hover.y < 56 ? 'below' : ''
          }`}
          style={{
            left: `${(hover.x / CHART_W) * 100}%`,
            top: `${(hover.y / CHART_H) * 100}%`,
          }}
        >
          <strong>{phone ? dayMonth(hover.day.day, withYear) : hover.day.day}</strong>
          <span>{money(hover.day.costUsd)}</span>
          <small>
            {hover.day.messageCount} {t`条消息`}
          </small>
        </div>
      )}
    </div>
  );
}

export function ProjectBars({
  projects,
  total,
  onMerge,
}: {
  projects: CostProjectSummary[];
  total: number;
  onMerge?: (source: CostProjectSummary) => void;
}) {
  if (projects.length === 0) return <div className="costs-empty">{t`暂无项目费用`}</div>;
  const max = Math.max(...projects.map((project) => project.costUsd), 0.01);
  return (
    <div className="costs-bars">
      {projects.map((project) => {
        // The server owns the source rule: a project that already receives
        // merges (one hop only) or was removed from the sidebar cannot be a
        // merge source.
        const canMerge = Boolean(onMerge) && project.canMerge;
        return (
          <div className="costs-bar-row" key={project.projectPath}>
            <Tip text={project.projectPath} side="top" wide>
              <div className="costs-bar-label">
                {project.projectName}
                {!project.configured && <span className="costs-tag">{t`未添加项目`}</span>}
              </div>
            </Tip>
            <div className="costs-bar-action">
              {onMerge && (
                <Tip side="top" text={canMerge ? t`合并到项目…` : t`这个项目不能作为合并源`}>
                  <span className="costs-merge-anchor">
                    <Button
                      variant="icon"
                      size="sm"
                      disabled={!canMerge}
                      aria-label={t`将${project.projectName}合并到项目`}
                      onClick={() => onMerge(project)}
                    >
                      <LayersIcon size={13} />
                    </Button>
                  </span>
                </Tip>
              )}
            </div>
            <div className="costs-bar-track">
              <div className="costs-bar-fill" style={{ width: `${Math.max(1, (project.costUsd / max) * 100)}%` }} />
            </div>
            <div className="costs-bar-value">
              {money(project.costUsd)}
              <small>{total > 0 ? `${((project.costUsd / total) * 100).toFixed(1)}%` : '0%'}</small>
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** The running window's range, cost and (optionally) reset live in the card header. */
export function windowHeadText(summary: CostSummary, showReset = true): string {
  const active = summary.windows.find((window) => window.isActive);
  if (!active) return t`暂无进行中的窗口`;
  return t`${formatHourMinute(active.start)}–${formatHourMinute(active.end)} · ${money(
    active.costUsd,
  )}${showReset ? t` · ${formatDurationMinutes(active.remainingMinutes)}后重置` : ''}`;
}

export function WindowBars({ summary }: { summary: CostSummary }) {
  if (summary.windows.length === 0) return <div className="costs-empty">{t`暂无 5 小时窗口`}</div>;
  const max = Math.max(...summary.windows.map((window) => window.costUsd), 0.01);
  return (
    <div className="costs-windows">
      {summary.windows.map((window) => (
        <div className={`costs-window ${window.isActive ? 'active' : ''}`} key={window.start}>
          <strong>{money(window.costUsd)}</strong>
          <div className="costs-window-bar">
            <div className="costs-window-fill" style={{ height: `${Math.max(2, (window.costUsd / max) * 100)}%` }} />
          </div>
          <span>
            {formatHourMinute(window.start)}–{formatHourMinute(window.end)}
          </span>
        </div>
      ))}
    </div>
  );
}

export function HourlyBars({ days }: { days: CostDayPoint[] }) {
  const hours = Array.from({ length: 24 }, (_, hour) =>
    days.reduce((sum, day) => sum + (day.hourlyCostUsd[hour] ?? 0), 0),
  );
  const max = Math.max(...hours, 0.01);
  return (
    <div className="costs-hours">
      <div className="costs-hours-bars">
        {hours.map((cost, hour) => (
          <Tip key={hour} text={`${hour}:00 · ${money(cost)}`}>
            <div className="costs-hour">
              <div className="costs-hour-bar">
                <div
                  className="costs-hour-fill"
                  style={{ height: `${Math.max(cost > 0 ? 2 : 0, (cost / max) * 100)}%` }}
                />
              </div>
            </div>
          </Tip>
        ))}
      </div>
      <div className="costs-hours-axis" aria-hidden="true">
        {hours.map((_, hour) => (
          <span key={hour}>{hour % 6 === 0 ? `${hour}:00` : ''}</span>
        ))}
      </div>
    </div>
  );
}

function buildWeekdays(): string[] {
  return [t`周一`, t`周二`, t`周三`, t`周四`, t`周五`, t`周六`, t`周日`];
}

let WEEKDAYS = buildWeekdays();
i18n.on('change', () => {
  WEEKDAYS = buildWeekdays();
});

/** Cost by weekday and hour: where the money actually goes during a week. */
export function WeekHeatmap({ days }: { days: CostDayPoint[] }) {
  const grid = WEEKDAYS.map(() => Array.from({ length: 24 }, () => 0));
  for (const day of days) {
    const date = new Date(`${day.day}T00:00:00Z`);
    if (Number.isNaN(date.getTime())) continue;
    const row = grid[(date.getUTCDay() + 6) % 7];
    for (let hour = 0; hour < 24; hour += 1) {
      row[hour] += day.hourlyCostUsd[hour] ?? 0;
    }
  }
  const max = Math.max(...grid.flat(), 0.0001);
  return (
    <div className="costs-heatmap">
      <div className="costs-heatmap-row">
        <span />
        {Array.from({ length: 24 }, (_, hour) => (
          <span className="costs-heatmap-hour" key={hour}>
            {hour % 6 === 0 ? `${hour}:00` : ''}
          </span>
        ))}
      </div>
      {grid.map((row, index) => (
        <div className="costs-heatmap-row" key={WEEKDAYS[index]}>
          <span className="costs-heatmap-day">{WEEKDAYS[index]}</span>
          {row.map((cost, hour) => {
            const level = cost <= 0 ? 0 : Math.min(5, Math.ceil((cost / max) * 5));
            return (
              <Tip key={hour} text={`${WEEKDAYS[index]} ${hour}:00 · ${money(cost)}`}>
                <span className={`costs-heat-cell l${level}`} />
              </Tip>
            );
          })}
        </div>
      ))}
    </div>
  );
}

export function ToolBars({ tools }: { tools: CostToolUsage[] }) {
  if (tools.length === 0) return <div className="costs-empty">{t`暂无工具调用`}</div>;
  const max = Math.max(...tools.map((tool) => tool.calls), 1);
  return (
    <div className="costs-tools">
      {tools.slice(0, 8).map((tool, index) => {
        const color = `var(--chart-${(index % 6) + 1})`;
        return (
          <div className="costs-tool-row" key={tool.name}>
            <span className="costs-tool-dot" style={{ background: color }} />
            <span className="costs-tool-name">{tool.name}</span>
            <span className="costs-tool-track">
              <span
                className="costs-tool-fill"
                style={{ width: `${Math.max(2, (tool.calls / max) * 100)}%`, background: color }}
              />
            </span>
            <span className="costs-tool-value">
              {exact(tool.calls)}
              <small>{tool.percentage.toFixed(0)}%</small>
            </span>
          </div>
        );
      })}
    </div>
  );
}
