import { useEffect, useState } from 'react';
import type { PlanUsageErrorCode, PlanUsageExtra, PlanUsageRow, PlanUsageSnapshot } from '@hermit/protocol';
import { Button } from '../ui/Button';
import { Tip } from '../ui/Tooltip';
import {
  formatDateTime,
  formatDurationMinutes,
  formatHourMinute,
  formatMessageTime,
  formatSessionListTime,
} from '../../utils/time';
import { serverNowMs } from '../../state/serverClock';
import { getLocale } from '../../i18n/core';
import { t } from '@lingui/core/macro';

interface Props {
  plan: PlanUsageSnapshot | null;
  refreshing: boolean;
  onRetry: () => void;
}

function planName(value: string | null): string {
  if (!value) return t`Claude 订阅`;
  const known: Record<string, string> = {
    pro: 'Pro',
    max: 'Max',
    team: 'Team',
    enterprise: 'Enterprise',
  };
  return known[value.toLowerCase()] ?? value;
}

function rowLabel(row: PlanUsageRow): string {
  switch (row.id) {
    case 'five_hour':
      return t`5 小时`;
    case 'seven_day':
      return t`7 天`;
    case 'seven_day_oauth_apps':
      return t`7 天 · OAuth 应用`;
    case 'seven_day_opus':
      return t`7 天 · Opus`;
    case 'seven_day_sonnet':
      return t`7 天 · Sonnet`;
    case 'model_scoped':
      return t`7 天 · ${row.scopeModel ?? row.scopeSurface ?? t`模型`}`;
    default:
      return row.group === 'session' ? t`5 小时` : t`7 天`;
  }
}

function resetText(row: PlanUsageRow): string {
  if (!row.resetsAt) return '';
  const resetAt = Date.parse(row.resetsAt);
  if (!Number.isFinite(resetAt)) return '';
  const now = serverNowMs();
  const past = resetAt <= now;

  if (row.id === 'five_hour') {
    const start = resetAt - 5 * 3_600_000;
    const range = `${formatHourMinute(start)}–${formatHourMinute(resetAt)}`;
    return past ? t`${range} · 已重置` : t`${range} · ${formatDurationMinutes((resetAt - now) / 60_000)}后重置`;
  }

  const when = formatMessageTime(row.resetsAt) ?? formatDateTime(row.resetsAt);
  return past ? t`已于 ${when} 重置` : t`${when} 重置`;
}

function minorDigits(currency: string): number {
  try {
    return (
      new Intl.NumberFormat('en-US', {
        style: 'currency',
        currency,
      }).resolvedOptions().maximumFractionDigits ?? 2
    );
  } catch {
    return 2;
  }
}

function moneyMinor(value: number | null, currency: string | null): string {
  if (value == null) return '—';
  const code = currency || 'USD';
  const digits = minorDigits(code);
  try {
    return new Intl.NumberFormat(getLocale(), {
      style: 'currency',
      currency: code,
      maximumFractionDigits: digits,
    }).format(value / 10 ** digits);
  } catch {
    return `${value}`;
  }
}

function errorText(code: PlanUsageErrorCode | undefined): string {
  switch (code) {
    case 'timeout':
      return t`加载订阅额度超时`;
    case 'unsupported':
      return t`无法加载订阅额度：当前 Claude Code 不支持`;
    case 'auth':
      return t`无法加载订阅额度：请重新登录 Claude Code`;
    case 'malformed':
      return t`无法解析订阅额度数据`;
    default:
      return t`无法加载订阅额度`;
  }
}

function extraText(extra: PlanUsageExtra): string {
  if (!extra.isEnabled) return t`超额用量未启用`;
  const used = moneyMinor(extra.usedCredits, extra.currency);
  const limit = extra.monthlyLimit == null ? null : moneyMinor(extra.monthlyLimit, extra.currency);
  return limit ? t`超额用量 ${used} / ${limit}` : t`超额用量 ${used}`;
}

function QuotaRow({ row }: { row: PlanUsageRow }) {
  const percent = row.percent == null ? null : Math.min(100, Math.max(0, row.percent));
  const resetAt = row.resetsAt ? Date.parse(row.resetsAt) : Number.NaN;
  const active = row.isActive && (!Number.isFinite(resetAt) || resetAt > serverNowMs());
  return (
    <div className={`costs-quota-row${active ? ' is-active' : ''}`}>
      <div className="costs-quota-head">
        <span>{rowLabel(row)}</span>
        <strong>{percent == null ? '—' : `${Math.round(percent)}%`}</strong>
      </div>
      <div className="costs-quota-bar" aria-hidden="true">
        <span className={`costs-quota-fill severity-${row.severity}`} style={{ width: `${percent ?? 0}%` }} />
      </div>
      {row.resetsAt && <small>{resetText(row)}</small>}
    </div>
  );
}

export function PlanUsageCard({ plan, refreshing, onRetry }: Props) {
  // The reset countdown and the "active" highlight are time-dependent. The
  // quota itself refreshes every five minutes, but the clock should not wait.
  const [, setTick] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') setTick((value) => value + 1);
    }, 60_000);
    return () => window.clearInterval(timer);
  }, []);

  // The quota card is detection-driven: the page shows no quota section at all
  // unless the account is confirmed to be a subscription. Users have no
  // baseline expectation of 5-hour or weekly windows, so explaining their
  // absence would read as an error rather than information. API billing and
  // unconfirmed accounts get the same silent treatment.
  if (plan?.mode !== 'subscription') return null;

  const freshness = plan.fromCache ? t`缓存时间` : plan.errorCode ? t`上次尝试` : t`采集时间`;
  const hasData = plan.rows.length > 0 || plan.extraUsage !== null;
  return (
    <section className="costs-card costs-plan">
      <div className="costs-card-head costs-plan-head">
        <div className="costs-plan-title">
          <h2>{t`订阅额度`}</h2>
          <span>
            {planName(plan.subscriptionType)} {t`· 账号级，所有设备`}
          </span>
        </div>
        <div className="costs-plan-meta">
          <Tip text={formatDateTime(plan.dataAt)}>
            <small>
              {freshness} {formatSessionListTime(plan.dataAt)}
            </small>
          </Tip>
          {refreshing && <small>{t`正在刷新…`}</small>}
        </div>
      </div>

      {hasData ? (
        <>
          <div className="costs-quota-list">
            {plan.rows.map((row) => (
              <QuotaRow key={`${row.id}:${row.scopeModel ?? row.scopeSurface ?? ''}`} row={row} />
            ))}
          </div>
          {plan.extraUsage && <div className="costs-quota-extra">{extraText(plan.extraUsage)}</div>}
        </>
      ) : (
        <div className="costs-plan-empty">
          {errorText(plan.errorCode)}
          <Button size="sm" onClick={onRetry}>
            {t`重试`}
          </Button>
        </div>
      )}

      {plan.errorCode && hasData && (
        <div className="costs-plan-stale" role="status">
          {t`刷新失败：`}
          {errorText(plan.errorCode)}
          {t`。仍显示上次数据`}
          <Button size="sm" onClick={onRetry}>
            {t`重试`}
          </Button>
        </div>
      )}
    </section>
  );
}
