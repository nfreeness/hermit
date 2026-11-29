/**
 * Costs page tables: model, session and per-day breakdowns.
 */

import type { CostDayPoint, CostModelBreakdown, CostSessionSummary } from '@hermit/protocol';
import { formatDateTime, formatSessionListTime } from '../../utils/time';
import { t } from '@lingui/core/macro';
import { compact, dayMonth, exact, money, spansYears, totalTokens } from './format';

export function ModelTable({
  models,
  total,
  phone = false,
}: {
  models: CostModelBreakdown[];
  total: number;
  phone?: boolean;
}) {
  if (models.length === 0) return <div className="costs-empty">{t`暂无模型费用`}</div>;
  if (phone) {
    return (
      <div className="costs-list">
        {models.map((model) => {
          const share = total > 0 ? (model.costUsd / total) * 100 : 0;
          return (
            <div className="costs-list-row" key={model.model}>
              <div className="costs-list-main">
                <div className="costs-list-title">
                  <span className="costs-model">{model.model || t`未标注模型`}</span>
                  {!model.priced && <span className="costs-tag">{model.costUsd > 0 ? t`部分未定价` : t`未定价`}</span>}
                  {model.source === 'cost-state' && <span className="costs-tag soft">{t`官方计费`}</span>}
                  {model.messageCount === 0 && <span className="costs-tag soft">{t`仅计费记录`}</span>}
                </div>
                <div className="costs-list-meta">
                  {t`输入`} {compact(model.inputTokens)} {t`· 输出`} {compact(model.outputTokens)} {t`· 缓存读`}{' '}
                  {compact(model.cacheReadTokens)}
                </div>
                <div className="costs-list-meta">
                  {exact(model.messageCount)} {t`条消息`}
                </div>
              </div>
              <div className="costs-list-side">
                <b>{money(model.costUsd)}</b>
                <small>{total > 0 ? `${share.toFixed(1)}%` : '—'}</small>
              </div>
            </div>
          );
        })}
      </div>
    );
  }
  return (
    <div className="costs-table-wrap hm-scroll-reserve">
      <table className="costs-table">
        <thead>
          <tr>
            <th>{t`模型`}</th>
            <th className="num">{t`输入`}</th>
            <th className="num">{t`输出`}</th>
            <th className="num">{t`缓存读`}</th>
            <th className="num">{t`消息`}</th>
            <th className="num">{t`费用`}</th>
            <th className="num">{t`占比`}</th>
          </tr>
        </thead>
        <tbody>
          {models.map((model) => (
            <tr key={model.model}>
              <td>
                <span className="costs-model">{model.model || t`未标注模型`}</span>
                {!model.priced && <span className="costs-tag">{model.costUsd > 0 ? t`部分未定价` : t`未定价`}</span>}
                {model.source === 'cost-state' && <span className="costs-tag soft">{t`官方计费`}</span>}
                {model.messageCount === 0 && <span className="costs-tag soft">{t`仅计费记录`}</span>}
              </td>
              <td className="num">{compact(model.inputTokens)}</td>
              <td className="num">{compact(model.outputTokens)}</td>
              <td className="num">{compact(model.cacheReadTokens)}</td>
              <td className="num">{exact(model.messageCount)}</td>
              <td className="num">{money(model.costUsd)}</td>
              <td className="num">
                {total > 0 ? (
                  <span className="costs-share">
                    <span className="costs-share-track">
                      <span
                        className="costs-share-fill"
                        style={{ width: `${Math.max(1, (model.costUsd / total) * 100)}%` }}
                      />
                    </span>
                    {((model.costUsd / total) * 100).toFixed(1)}%
                  </span>
                ) : (
                  '—'
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function SessionTable({
  sessions,
  onOpen,
  phone = false,
}: {
  sessions: CostSessionSummary[];
  onOpen: (id: string) => void;
  phone?: boolean;
}) {
  if (sessions.length === 0) return <div className="costs-empty">{t`暂无会话费用`}</div>;
  if (phone) {
    return (
      <div className="costs-list">
        {sessions.map((session) => (
          <button
            type="button"
            className="costs-list-row clickable"
            key={session.sessionId}
            onClick={() => onOpen(session.sessionId)}
          >
            <span className="costs-list-main">
              <span className="costs-list-title">{session.title || t`未命名会话`}</span>
              <span className="costs-list-meta">
                {formatSessionListTime(session.lastAt) || '—'} · {session.projectName}
              </span>
              <span className="costs-list-meta">
                {session.model ?? '—'} ·{' '}
                {t`${exact(session.messageCount)} 条消息 · ${compact(totalTokens(session))} Token`}
              </span>
            </span>
            <span className="costs-list-side">
              <b>{money(session.costUsd)}</b>
              {session.hasUnknownCost && <small>{t`未定价`}</small>}
            </span>
          </button>
        ))}
      </div>
    );
  }
  return (
    <div className="costs-table-wrap tall hm-scroll-reserve">
      <table className="costs-table">
        <thead>
          <tr>
            <th>{t`最后活动`}</th>
            <th>{t`会话`}</th>
            <th>{t`项目`}</th>
            <th>{t`模型`}</th>
            <th className="num">{t`消息`}</th>
            <th className="num">Token</th>
            <th className="num">{t`费用`}</th>
          </tr>
        </thead>
        <tbody>
          {sessions.map((session) => (
            <tr
              key={session.sessionId}
              className="clickable"
              onClick={() => onOpen(session.sessionId)}
              title={t`打开会话`}
            >
              <td className="muted">{session.lastAt ? formatDateTime(session.lastAt) : '—'}</td>
              <td className="title">{session.title || t`未命名会话`}</td>
              <td className="muted project" title={session.projectName}>
                {session.projectName}
              </td>
              <td className="muted">{session.model ?? '—'}</td>
              <td className="num">{exact(session.messageCount)}</td>
              <td className="num">{compact(totalTokens(session))}</td>
              <td className="num">
                {money(session.costUsd)}
                {session.hasUnknownCost && <span className="costs-tag">{t`未定价`}</span>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function DayTable({ days, phone = false }: { days: CostDayPoint[]; phone?: boolean }) {
  const rows = [...days].reverse().filter((day) => day.messageCount > 0 || day.costUsd > 0);
  if (rows.length === 0) return <div className="costs-empty">{t`暂无每日记录`}</div>;
  const withYear = spansYears(rows);
  if (phone) {
    return (
      <div className="costs-list">
        {rows.map((day) => (
          <div className="costs-list-row" key={day.day}>
            <div className="costs-list-main">
              <div className="costs-list-title">{dayMonth(day.day, withYear)}</div>
              <div className="costs-list-meta">{t`${day.sessionCount} 个会话 · ${exact(day.messageCount)} 条消息`}</div>
              <div className="costs-list-meta">
                {t`输入`} {compact(day.inputTokens)} {t`· 输出`} {compact(day.outputTokens)}
              </div>
            </div>
            <div className="costs-list-side">
              <b>{money(day.costUsd)}</b>
            </div>
          </div>
        ))}
      </div>
    );
  }
  return (
    <div className="costs-table-wrap hm-scroll-reserve">
      <table className="costs-table">
        <thead>
          <tr>
            <th>{t`日期`}</th>
            <th className="num">{t`会话`}</th>
            <th className="num">{t`消息`}</th>
            <th className="num">{t`输入`}</th>
            <th className="num">{t`输出`}</th>
            <th className="num">{t`费用`}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((day) => (
            <tr key={day.day}>
              <td>{dayMonth(day.day, withYear)}</td>
              <td className="num">{day.sessionCount}</td>
              <td className="num">{exact(day.messageCount)}</td>
              <td className="num">{compact(day.inputTokens)}</td>
              <td className="num">{compact(day.outputTokens)}</td>
              <td className="num">{money(day.costUsd)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
