/**
 * Costs page tables: the session breakdown.
 *
 * The session list is where a user decides what to open, so it always shows
 * money and tokens together; the period's shape is answered by the charts
 * above it, not by a per-day table.
 */

import type { CostSessionSort, CostSessionSummary, CostSortOrder } from '@hermit/protocol';
import { formatDateTime, formatSessionListTime } from '../../utils/time';
import { t } from '@lingui/core/macro';
import { compact, exact, money, totalTokens } from './format';
import { sourceLabel } from './options';
import { HarnessLogo } from '../HarnessLogo';
import { ArrowDownIcon, ArrowUpDownIcon, ArrowUpIcon } from '../Icons';
import { CostsEmpty } from './CostsEmpty';

/**
 * A column header that toggles the table's order. The arrow shows the active
 * direction; inactive columns keep a muted hint so the affordance is visible
 * without hunting for it.
 */
function SortHeader({
  label,
  field,
  sort,
  order,
  onSort,
  numeric = false,
}: {
  label: string;
  field: CostSessionSort;
  sort: CostSessionSort;
  order: CostSortOrder;
  onSort: (field: CostSessionSort) => void;
  numeric?: boolean;
}) {
  const active = sort === field;
  const Icon = active ? (order === 'asc' ? ArrowUpIcon : ArrowDownIcon) : ArrowUpDownIcon;
  return (
    <th
      className={`${numeric ? 'num ' : ''}costs-sort${active ? ' active' : ''}`}
      aria-sort={active ? (order === 'asc' ? 'ascending' : 'descending') : 'none'}
    >
      <button type="button" className="costs-sort-btn" onClick={() => onSort(field)}>
        <span>{label}</span>
        <Icon size={12} className="costs-sort-icon" />
      </button>
    </th>
  );
}

/**
 * The sessions that used the period, most recent first by default. The name
 * leads because it is what the user scans for; the sortable numbers follow it,
 * and the activity time closes the row where it does not compete with the title.
 */
export function SessionTable({
  sessions,
  onOpen,
  phone = false,
  sort,
  order,
  onSort,
}: {
  sessions: CostSessionSummary[];
  onOpen: (id: string) => void;
  phone?: boolean;
  sort: CostSessionSort;
  order: CostSortOrder;
  onSort: (field: CostSessionSort) => void;
}) {
  if (sessions.length === 0) return <CostsEmpty>{t`暂无会话数据`}</CostsEmpty>;
  if (phone) {
    return (
      <div className="costs-list">
        {sessions.map((session) => (
          <button
            type="button"
            className="costs-list-row clickable"
            key={`${session.source}\u0000${session.sessionId}`}
            onClick={() => onOpen(session.sessionId)}
          >
            <span className="costs-list-main">
              <span className="costs-list-title-row">
                <HarnessLogo source={session.source} label={sourceLabel(session.source)} />
                <span className="costs-list-title">{session.title || t`未命名会话`}</span>
              </span>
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
    <div className="costs-table-wrap tall hm-scroll-reserve hm-scroll-sm">
      <table className="costs-table">
        <thead>
          <tr>
            <th>{t`会话`}</th>
            <th className="project">{t`项目`}</th>
            <SortHeader label={t`费用`} field="costUsd" sort={sort} order={order} onSort={onSort} numeric />
            <SortHeader label="Token" field="tokens" sort={sort} order={order} onSort={onSort} numeric />
            <SortHeader label={t`消息`} field="messageCount" sort={sort} order={order} onSort={onSort} numeric />
            <SortHeader label={t`最后活动`} field="lastAt" sort={sort} order={order} onSort={onSort} />
          </tr>
        </thead>
        <tbody>
          {sessions.map((session) => (
            <tr
              key={`${session.source}\u0000${session.sessionId}`}
              className="clickable"
              onClick={() => onOpen(session.sessionId)}
            >
              <td className="title">
                <div className="costs-cell-title">
                  <HarnessLogo source={session.source} label={sourceLabel(session.source)} />
                  <span>{session.title || t`未命名会话`}</span>
                </div>
              </td>
              <td className="muted project">
                <span className="costs-project-name">{session.projectName}</span>
              </td>
              <td className="num">
                {money(session.costUsd)}
                {session.hasUnknownCost && <span className="costs-tag">{t`未定价`}</span>}
              </td>
              <td className="num">{compact(totalTokens(session))}</td>
              <td className="num">{exact(session.messageCount)}</td>
              <td className="muted">{session.lastAt ? formatDateTime(session.lastAt) : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
