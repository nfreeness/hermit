/**
 * Costs page charts: the period summary, the usage trend, the two rankings,
 * tool usage and the year heatmap.
 */

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type { CostDayPoint, CostSummary, CostToolUsage } from '@hermit/protocol';
import { SegmentedTabs } from '../ui/SegmentedTabs';
import { ChartColumnIcon, ChartLineIcon } from '../Icons';
import { CostsEmpty } from './CostsEmpty';
import { Tip } from '../ui/Tooltip';
import { formatDayShort, formatDurationMinutes, formatHourMinute } from '../../utils/time';
import { getLocale, i18n } from '../../i18n/core';
import { t } from '@lingui/core/macro';
import { compact, dayMonth, exact, money, spansYears, totalTokens } from './format';
import { buildMetrics } from './options';

/**
 * The four numbers that describe the period, in the same order on every
 * range: money, tokens, sessions, messages. A single day and a month answer
 * the same first questions, so the cards never move around when the period
 * changes; the dimensions below explain them.
 */
export function SummaryCards({ summary }: { summary: CostSummary }) {
  const total = totalTokens(summary);
  // Cache reads are paid at a fraction of input; the ratio is the efficiency
  // number a user can act on, so it sits next to the total.
  const prompt = summary.inputTokens + summary.cacheReadTokens + summary.cacheWriteTokens;
  const hitRate = prompt > 0 ? (summary.cacheReadTokens / prompt) * 100 : null;
  return (
    <div className="costs-cards">
      <div className="costs-stat">
        <span className="costs-stat-label">{t`总费用`}</span>
        <strong>{money(summary.totalCostUsd)}</strong>
      </div>
      <div className="costs-stat">
        <span className="costs-stat-label">{t`Token 总量`}</span>
        <strong>{compact(total)}</strong>
        <small>{hitRate === null ? t`暂无缓存数据` : t`缓存命中 ${hitRate.toFixed(1)}%`}</small>
      </div>
      <div className="costs-stat">
        <span className="costs-stat-label">{t`会话数`}</span>
        <strong>{exact(summary.totalSessions)}</strong>
        <small>{t`平均 ${money(summary.averageCostPerSession)} / 会话`}</small>
      </div>
      <div className="costs-stat">
        <span className="costs-stat-label">{t`消息数`}</span>
        <strong>{exact(summary.userMessages + summary.assistantMessages)}</strong>
        <small>{t`你 ${exact(summary.userMessages)} · 助手 ${exact(summary.assistantMessages)}`}</small>
      </div>
    </div>
  );
}

/** Which measure a chart draws. Every chart that uses it carries its own switch. */
export type CostMetric = 'cost' | 'tokens';
/** How the trend is drawn: columns compare, a line shows movement. */
type TrendShape = 'bar' | 'line';

function metricText(metric: CostMetric, value: number): string {
  return metric === 'cost' ? money(value) : `${compact(value)} Token`;
}

/** Axis ticks name the measure once in the card title; the unit is redundant. */
function axisText(metric: CostMetric, value: number): string {
  return metric === 'cost' ? money(value) : compact(value);
}

function hourTokenTotal(day: CostDayPoint | undefined, hour: number): number {
  const tokens = day?.hourlyTokens;
  if (!tokens) return 0;
  return (
    (tokens.input[hour] ?? 0) +
    (tokens.output[hour] ?? 0) +
    (tokens.cacheRead[hour] ?? 0) +
    (tokens.cacheWrite[hour] ?? 0)
  );
}

let METRICS = buildMetrics();
let SHAPES = buildShapes();

function buildShapes(): { id: TrendShape; label: ReactNode; ariaLabel: string; tip: string }[] {
  return [
    { id: 'bar', label: <ChartColumnIcon size={14} />, ariaLabel: t`柱状图`, tip: t`柱状图` },
    { id: 'line', label: <ChartLineIcon size={14} />, ariaLabel: t`折线图`, tip: t`折线图` },
  ];
}

i18n.on('change', () => {
  METRICS = buildMetrics();
  SHAPES = buildShapes();
});

/**
 * The trend's view state, shared by both pages. Columns answer "which hour"
 * and a line answers "which day", so the untouched default follows the
 * period; the first explicit pick is remembered on this machine and keeps
 * winning across restarts and tab switches.
 */
const TREND_KEY = 'hermit.costs.trend.v1';
const HEATMAP_KEY = 'hermit.costs.heatmap.v1';

function storedValue(key: string): unknown {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function storeValue(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* blocked storage: the choice still holds for this visit */
  }
}

function isMetric(value: unknown): value is CostMetric {
  return value === 'cost' || value === 'tokens';
}

function isShape(value: unknown): value is TrendShape {
  return value === 'bar' || value === 'line';
}

interface TrendPrefs {
  metric?: CostMetric;
  shape?: TrendShape;
}

function readTrendPrefs(): TrendPrefs | null {
  const raw = storedValue(TREND_KEY);
  if (!raw || typeof raw !== 'object') return null;
  const input = raw as { metric?: unknown; shape?: unknown };
  const metric = isMetric(input.metric) ? input.metric : undefined;
  const shape = isShape(input.shape) ? input.shape : undefined;
  return metric || shape ? { metric, shape } : null;
}

export function useTrendView(singleDay: boolean) {
  const [initial] = useState(readTrendPrefs);
  const [metric, setMetricState] = useState<CostMetric>(initial?.metric ?? 'cost');
  const [shape, setShapeState] = useState<TrendShape>(initial?.shape ?? 'bar');
  const picked = useRef(initial !== null);
  useEffect(() => {
    if (!picked.current) setShapeState(singleDay ? 'bar' : 'line');
  }, [singleDay]);
  const setMetric = (next: CostMetric) => {
    picked.current = true;
    setMetricState(next);
    storeValue(TREND_KEY, { metric: next, shape });
  };
  const pickShape = (next: TrendShape) => {
    picked.current = true;
    setShapeState(next);
    storeValue(TREND_KEY, { metric, shape: next });
  };
  return { metric, setMetric, shape, pickShape };
}

/** The heatmap's measure is a view choice too, so it outlives the page. */
export function useHeatmapMetric() {
  const [metric, setState] = useState<CostMetric>(() => {
    const stored = storedValue(HEATMAP_KEY);
    return isMetric(stored) ? stored : 'tokens';
  });
  const setMetric = (next: CostMetric) => {
    setState(next);
    storeValue(HEATMAP_KEY, next);
  };
  return { metric, setMetric };
}

/**
 * The trend's two switches. They sit in the card header so the chart and the
 * numbers above it never disagree about what is being measured.
 */
export function TrendControls({
  metric,
  shape,
  onMetric,
  onShape,
}: {
  metric: CostMetric;
  shape: TrendShape;
  onMetric: (next: CostMetric) => void;
  onShape: (next: TrendShape) => void;
}) {
  return (
    <div className="costs-head-controls">
      <SegmentedTabs small items={METRICS} value={metric} onChange={onMetric} label={t`趋势指标`} />
      <SegmentedTabs small items={SHAPES} value={shape} onChange={onShape} label={t`图表形态`} />
    </div>
  );
}

const PAD = { left: 48, right: 16, top: 16, bottom: 28 };

/**
 * Shared three-row body for the hover tips on the cost charts. Every chart
 * answers the same questions — when, how much, and how that compares — so the
 * rows read the same wherever the pointer lands.
 */
function ChartTip({ title, value, meta }: { title: ReactNode; value: ReactNode; meta?: ReactNode }) {
  return (
    <span className="costs-chart-tip">
      <span className="costs-chart-tip-title">{title}</span>
      <span className="costs-chart-tip-value">{value}</span>
      {meta !== undefined && <span className="costs-chart-tip-meta">{meta}</span>}
    </span>
  );
}

interface TrendSlot {
  key: string;
  label: string;
  value: number;
  costUsd: number;
  tokens: number;
  title: string;
  meta: ReactNode;
}

/**
 * A monotone cubic curve through the points: smooth bends between samples
 * without overshooting past local peaks or dipping below zero between two
 * zero days. Tangents are harmonic means of the adjacent slopes so every
 * segment stays monotone, and a sign change or flat neighbour flattens the
 * tangent into a rounded knee.
 */
function smoothLine(points: { x: number; y: number }[]): string {
  if (points.length === 0) return '';
  const fmt = (value: number) => value.toFixed(2);
  let d = `M${fmt(points[0].x)},${fmt(points[0].y)}`;
  if (points.length === 1) return d;
  const slopes = points.slice(1).map((point, index) => {
    const dx = point.x - points[index].x;
    return dx === 0 ? 0 : (point.y - points[index].y) / dx;
  });
  const tangents = points.map((_, index) => {
    if (index === 0) return slopes[0];
    if (index === points.length - 1) return slopes[slopes.length - 1];
    const prev = slopes[index - 1];
    const next = slopes[index];
    if (prev === 0 || next === 0 || prev < 0 !== next < 0) return 0;
    return (2 * prev * next) / (prev + next);
  });
  for (let index = 1; index < points.length; index++) {
    const from = points[index - 1];
    const to = points[index];
    const dx = to.x - from.x;
    const c1x = from.x + dx / 3;
    const c1y = from.y + (tangents[index - 1] * dx) / 3;
    const c2x = to.x - dx / 3;
    const c2y = to.y - (tangents[index] * dx) / 3;
    d += ` C${fmt(c1x)},${fmt(c1y)} ${fmt(c2x)},${fmt(c2y)} ${fmt(to.x)},${fmt(to.y)}`;
  }
  return d;
}

/**
 * One full-width trend. A single day is drawn by hour, a range by day; both
 * answer "when did this happen", so they share the same axis, tooltip and
 * scale. The shape is a view choice, not a different chart.
 */
export function TrendChart({
  days,
  metric,
  shape,
  singleDay,
  phone = false,
}: {
  days: CostDayPoint[];
  metric: CostMetric;
  shape: TrendShape;
  singleDay: boolean;
  phone?: boolean;
}) {
  const [hover, setHover] = useState<{ x: number; y: number; slot: TrendSlot } | null>(null);
  const chartRef = useRef<HTMLDivElement | null>(null);
  // The plot is drawn in CSS pixels, not scaled from a fixed viewBox: a trend
  // card is full width on a desktop and a third of that on a phone, and only a
  // measured width keeps the axis text the same size on both.
  const [measured, setMeasured] = useState(0);
  useLayoutEffect(() => {
    const node = chartRef.current;
    if (!node) return;
    const update = () => setMeasured(node.getBoundingClientRect().width);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  // A new range means the old hovered slot is no longer on the chart.
  useEffect(() => setHover(null), [days, metric, shape]);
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

  if (days.length === 0) return <CostsEmpty>{t`暂无每日数据`}</CostsEmpty>;

  const withYear = spansYears(days);
  const slots: TrendSlot[] = singleDay
    ? Array.from({ length: 24 }, (_, hour) => {
        const day = days[0];
        const costUsd = day?.hourlyCostUsd[hour] ?? 0;
        const tokens = hourTokenTotal(day, hour);
        return {
          key: String(hour),
          label: `${String(hour).padStart(2, '0')}:00`,
          costUsd,
          tokens,
          value: metric === 'cost' ? costUsd : tokens,
          title: `${String(hour).padStart(2, '0')}:00–${String(hour + 1).padStart(2, '0')}:00`,
          meta: metric === 'cost' ? `${compact(tokens)} Token` : money(costUsd),
        };
      })
    : days.map((day) => {
        const tokens = totalTokens(day);
        return {
          key: day.day,
          label: formatDayShort(day.day),
          costUsd: day.costUsd,
          tokens,
          value: metric === 'cost' ? day.costUsd : tokens,
          title: dayMonth(day.day, withYear),
          meta: t`${exact(day.messageCount)} 条消息 · ${exact(day.sessionCount)} 个会话`,
        };
      });

  const max = Math.max(...slots.map((slot) => slot.value), 0.01);
  const chartW = Math.max(280, Math.round(measured) || 640);
  const chartH = phone ? 200 : 240;
  const innerW = chartW - PAD.left - PAD.right;
  const innerH = chartH - PAD.top - PAD.bottom;
  const barMode = shape === 'bar';
  // Slots keep the same centres in both shapes, so toggling bars and line
  // never moves the axis labels or the hover target.
  const step = innerW / Math.max(1, slots.length);
  const barWidth = Math.min(singleDay ? 40 : 72, step * (singleDay ? 0.55 : 0.5));
  const points = slots.map((slot, index) => ({
    x: PAD.left + step * (index + 0.5),
    y: PAD.top + innerH - (slot.value / max) * innerH,
    slot,
  }));
  // The line and its band run edge to edge: a flat half-slot lead-in/out on
  // each side anchors them to the gridlines while the samples and their axis
  // ticks stay on slot centres, so toggling shapes never shifts the labels.
  const curvePoints =
    points.length > 0
      ? [{ x: PAD.left, y: points[0].y }, ...points, { x: PAD.left + innerW, y: points[points.length - 1].y }]
      : [];
  const line = smoothLine(curvePoints);
  const baseline = PAD.top + innerH;
  const area =
    curvePoints.length > 0
      ? `${line} L${curvePoints[curvePoints.length - 1].x},${baseline} L${curvePoints[0].x},${baseline} Z`
      : '';
  // Hours need a denser axis than days: 24 slots read as a day, 7 as a week.
  const tick = singleDay ? (phone ? 6 : 4) : Math.max(1, Math.ceil(slots.length / 7));
  /** Nearest slot to the pointer's x: the plot is the target, not the dot. */
  const selectAt = (clientX: number, rect: DOMRect) => {
    if (rect.width === 0) return;
    const ratio = (clientX - rect.left) / rect.width;
    const index = Math.floor(ratio * slots.length);
    const point = points[Math.max(0, Math.min(points.length - 1, index))];
    if (hover?.slot.key !== point.slot.key) {
      setHover({ x: point.x, y: point.y, slot: point.slot });
    }
  };
  const aria = singleDay
    ? metric === 'cost'
      ? t`每小时费用趋势`
      : t`每小时 Token 趋势`
    : metric === 'cost'
      ? t`每日费用趋势`
      : t`每日 Token 趋势`;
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
      <svg viewBox={`0 0 ${chartW} ${chartH}`} role="img" aria-label={aria}>
        {[0, 0.5, 1].map((ratio) => {
          const y = PAD.top + innerH - ratio * innerH;
          return (
            <g key={ratio}>
              <line className="costs-grid-line" x1={PAD.left} x2={chartW - PAD.right} y1={y} y2={y} />
              <text className="costs-axis" x={PAD.left - 8} y={y + 4} textAnchor="end">
                {axisText(metric, max * ratio)}
              </text>
            </g>
          );
        })}
        {barMode ? (
          points.map((point) => (
            <rect
              key={point.slot.key}
              className={`costs-trend-bar ${hover?.slot.key === point.slot.key ? 'active' : ''}`}
              x={point.x - barWidth / 2}
              y={point.y}
              width={barWidth}
              height={Math.max(point.slot.value > 0 ? 2 : 0, PAD.top + innerH - point.y)}
              rx={2}
            />
          ))
        ) : (
          <>
            <path className="costs-area" d={area} />
            <path className="costs-line" d={line} />
          </>
        )}
        {hover && !barMode && (
          <line className="costs-guide" x1={hover.x} x2={hover.x} y1={PAD.top} y2={PAD.top + innerH} />
        )}
        {points.map((point, index) => (
          <g key={point.slot.key}>
            {/* Only the hovered sample carries a dot: the filled curve already
                marks the shape, and a dot on every sample breaks the sweep. */}
            {!barMode && hover?.slot.key === point.slot.key && (
              <circle
                className="costs-dot"
                cx={point.x}
                cy={point.y}
                r={hover?.slot.key === point.slot.key ? 4.5 : 3}
              />
            )}
            {index % tick === 0 && (
              <text className="costs-axis" x={point.x} y={chartH - 8} textAnchor="middle">
                {point.slot.label}
              </text>
            )}
          </g>
        ))}
        {/* The whole plot is the hit target: the nearest slot follows the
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
          className={`costs-tip ${hover.x < 90 ? 'start' : hover.x > chartW - 90 ? 'end' : ''} ${
            hover.y < 56 ? 'below' : ''
          }`}
          style={{
            left: `${(hover.x / chartW) * 100}%`,
            top: `${(hover.y / chartH) * 100}%`,
          }}
        >
          <strong>{hover.slot.title}</strong>
          <span>{metricText(metric, hover.slot.value)}</span>
          <small>{hover.slot.meta}</small>
        </div>
      )}
    </div>
  );
}

export interface RankRow {
  key: string;
  name: string;
  /** Full identity for the tooltip; the row may be truncated. */
  tip?: string;
  tags?: ReactNode;
  tokens: number;
  costUsd: number;
  action?: ReactNode;
}

/**
 * One ranking list. Both the project and the model cards answer the same
 * question — who used how much, and what it cost — so they share this list:
 * the bar is tokens, the two numbers are tokens and money. No metric switch:
 * both measures are always on screen.
 */
export function RankBars({
  rows,
  more,
  empty,
}: {
  rows: RankRow[];
  /** How many rows the card left out, for the "还有 N 个" footer. */
  more?: number;
  empty: string;
}) {
  if (rows.length === 0) return <CostsEmpty>{empty}</CostsEmpty>;
  const max = Math.max(...rows.map((row) => row.tokens), 1);
  return (
    <div className="costs-bars">
      {rows.map((row) => (
        <div className="costs-bar-row" key={row.key}>
          <Tip text={row.tip ?? row.name} side="top" wide>
            <div className="costs-bar-label">
              <span className="costs-bar-name">{row.name}</span>
              {row.tags}
            </div>
          </Tip>
          <div className="costs-bar-action">{row.action}</div>
          <div className="costs-bar-track">
            <div className="costs-bar-fill" style={{ width: `${Math.max(1, (row.tokens / max) * 100)}%` }} />
          </div>
          <div className="costs-bar-value">
            <span>{compact(row.tokens)}</span>
            <small>{money(row.costUsd)}</small>
          </div>
        </div>
      ))}
      {more ? <div className="costs-bar-more">{t`还有 ${more} 个`}</div> : null}
    </div>
  );
}

/** The active window's reset lives in the card header; per-window cost and range stay on the bars. */
export function windowHeadText(summary: CostSummary): string {
  const active = summary.windows.find((window) => window.isActive);
  if (!active) return t`暂无进行中的窗口`;
  return t`进行中 · ${formatDurationMinutes(active.remainingMinutes)}后重置`;
}

export function WindowBars({ summary }: { summary: CostSummary }) {
  if (summary.windows.length === 0) return <CostsEmpty>{t`暂无 5 小时窗口`}</CostsEmpty>;
  const max = Math.max(...summary.windows.map((window) => window.costUsd), 0.01);
  return (
    <div className="costs-windows">
      {summary.windows.map((window) => (
        <Tip
          key={window.start}
          rich
          text={
            <ChartTip
              title={`${formatHourMinute(window.start)}–${formatHourMinute(window.end)}`}
              value={money(window.costUsd)}
              meta={window.isActive ? t`${formatDurationMinutes(window.remainingMinutes)}后重置` : t`已结束`}
            />
          }
        >
          <div className={`costs-window ${window.isActive ? 'active' : ''}`}>
            <strong>{money(window.costUsd)}</strong>
            <div className="costs-window-bar">
              <div className="costs-window-fill" style={{ height: `${Math.max(2, (window.costUsd / max) * 100)}%` }} />
            </div>
            <span>
              {formatHourMinute(window.start)}–{formatHourMinute(window.end)}
            </span>
          </div>
        </Tip>
      ))}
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

/** A column gets a month label only when the month changes on it. */
const CALENDAR_ROWS = [0, 2, 4, 6];

function monthShort(day: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return day;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  // The page's language, not the OS language: an English page must not label
  // its columns "12月".
  return new Intl.DateTimeFormat(getLocale(), { timeZone: 'UTC', month: 'short' }).format(date);
}

/**
 * A calendar of the last year: one cell per day, columns are weeks, rows
 * are weekdays. It answers "did I use this every day, and when did it spike",
 * which a per-period chart cannot because it only shows the selected range.
 */
export function CalendarHeatmap({ days, metric }: { days: CostDayPoint[]; metric: CostMetric }) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const monthsRef = useRef<HTMLDivElement | null>(null);
  // A month label is wider than the week column it sits on ("Sept.", "12月"),
  // and how much wider depends on the locale. The calendar keeps a trailing
  // gutter as wide as the widest label it rendered, so that label can use the
  // gutter instead of turning a desktop card into a sideways scroller. This
  // runs before the scroll effect below, which must not mistake the label
  // overflow for a calendar that genuinely does not fit.
  useLayoutEffect(() => {
    const months = monthsRef.current;
    const inner = months?.parentElement;
    if (!months || !inner) return;
    let widest = 0;
    for (const label of Array.from(months.children)) widest = Math.max(widest, (label as HTMLElement).scrollWidth);
    inner.style.setProperty('--sky-label-gutter', `${widest + 1}px`);
  });
  // A calendar wider than its card starts at the newest week, which is the
  // one a reader opens the card to see.
  useLayoutEffect(() => {
    const node = scrollRef.current;
    if (node && node.scrollWidth > node.clientWidth) node.scrollLeft = node.scrollWidth;
  }, [days]);
  if (days.length === 0) return <CostsEmpty>{t`暂无每日数据`}</CostsEmpty>;
  const weeks = Math.ceil(days.length / 7);
  const withYear = spansYears(days);
  const metricOf = (day: CostDayPoint) => (metric === 'cost' ? day.costUsd : totalTokens(day));
  const max = Math.max(...days.map(metricOf), 0.0001);
  // A month is labelled on the week that holds its first day, like a wall
  // calendar. Months are at least four columns apart, so the labels never
  // collide even in a half-width card.
  const monthLabels = Array.from({ length: weeks }, () => '');
  days.forEach((day, index) => {
    if (day.day.slice(8) === '01') monthLabels[Math.floor(index / 7)] = monthShort(day.day);
  });
  return (
    <div className="costs-sky">
      <div className="costs-sky-scroll hm-scroll-hidden" ref={scrollRef}>
        <div className="costs-sky-inner" style={{ '--weeks': weeks } as CSSProperties}>
          <div className="costs-sky-months" aria-hidden="true" ref={monthsRef}>
            {monthLabels.map((label, week) => (
              <span key={week}>{label}</span>
            ))}
          </div>
          <div className="costs-sky-main">
            <div className="costs-sky-days" aria-hidden="true">
              {WEEKDAYS.map((weekday, row) => (
                <span key={weekday}>{CALENDAR_ROWS.includes(row) ? weekday : ''}</span>
              ))}
            </div>
            <div className="costs-sky-grid" role="img" aria-label={t`最近一年的每日用量`}>
              {days.map((day) => {
                const value = metricOf(day);
                const level = value <= 0 ? 0 : Math.min(5, Math.ceil((value / max) * 5));
                return value > 0 ? (
                  <Tip
                    key={day.day}
                    rich
                    touch
                    text={
                      <ChartTip
                        title={dayMonth(day.day, withYear)}
                        value={metricText(metric, value)}
                        meta={t`${exact(day.messageCount)} 条消息 · ${exact(day.sessionCount)} 个会话`}
                      />
                    }
                  >
                    <span className={`costs-sky-cell l${level}`} />
                  </Tip>
                ) : (
                  <span key={day.day} className="costs-sky-cell" />
                );
              })}
            </div>
          </div>
        </div>
      </div>
      <div className="costs-sky-legend" aria-hidden="true">
        <span>{t`少`}</span>
        {[1, 2, 3, 4, 5].map((level) => (
          <span key={level} className={`costs-sky-cell l${level}`} />
        ))}
        <span>{t`多`}</span>
      </div>
    </div>
  );
}

export function ToolBars({ tools }: { tools: CostToolUsage[] }) {
  if (tools.length === 0) return <CostsEmpty>{t`暂无工具调用`}</CostsEmpty>;
  const max = Math.max(...tools.map((tool) => tool.calls), 1);
  return (
    <div className="costs-tools">
      {tools.slice(0, 8).map((tool) => (
        <div className="costs-tool-row" key={tool.name}>
          <span className="costs-tool-name">{tool.name}</span>
          <span className="costs-tool-track">
            <span className="costs-tool-fill" style={{ width: `${Math.max(2, (tool.calls / max) * 100)}%` }} />
          </span>
          <span className="costs-tool-value">
            {exact(tool.calls)}
            <small>{percentText(tool.percentage)}</small>
          </span>
        </div>
      ))}
    </div>
  );
}

function percentText(value: number): string {
  if (value <= 0) return '0%';
  if (value < 1) return '<1%';
  if (value < 10) return `${value.toFixed(1)}%`;
  return `${Math.round(value)}%`;
}
