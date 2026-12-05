/**
 * The cost page's filter vocabulary, shared by the desktop page and the phone
 * page so both offer the same periods, metrics, zones and sort fields.
 */

import type { CostPeriodKind, CostSessionSort, CostSourceInfo } from '@hermit/protocol';
import { t } from '@lingui/core/macro';
import type { CostMetric } from './charts';

export type CostZone = 'local' | 'utc';

export function buildPeriods(): { id: CostPeriodKind; label: string }[] {
  // No "custom" tab: the date range button is the custom entry, and picking a
  // range selects the period. The desktop shows these as a strip; the phone
  // puts the same list inside the date panel, where it cannot overflow.
  return [
    { id: 'all', label: t`全部` },
    { id: 'today', label: t`今天` },
    { id: 'yesterday', label: t`昨天` },
    { id: 'week', label: t`近 7 天` },
    { id: 'month', label: t`近 30 天` },
  ];
}

/**
 * Which clock ends a day. The page defaults to the server's own zone; `utc`
 * exists because a provider's usage export (some clients' CSV) cuts days at UTC,
 * and two day columns only compare when they share a boundary. A window
 * preference, so it stays out of the server and out of the broadcast.
 */
export function buildZones() {
  return [
    { id: 'local' as const, label: t`服务器`, tip: t`按运行 Hermit 的电脑的时区切日` },
    { id: 'utc' as const, label: 'UTC', tip: t`按 UTC 0 点切日，便于和按 UTC 导出的用量对账` },
  ];
}

/** The measure a chart draws; each chart that uses it carries its own switch. */
export function buildMetrics(): { id: CostMetric; label: string }[] {
  return [
    { id: 'cost', label: t`费用` },
    { id: 'tokens', label: 'Token' },
  ];
}

/** Phone lists have no header row, so the sort lives in a control instead. */
export function buildSessionSorts(): { value: CostSessionSort; label: string }[] {
  return [
    { value: 'lastAt', label: t`最后活动` },
    { value: 'costUsd', label: t`费用` },
    { value: 'tokens', label: 'Token' },
    { value: 'messageCount', label: t`消息` },
  ];
}

/**
 * The runtime a session came from. The ledger's own label wins; a runtime this
 * build does not know (or a page that has not answered yet) is shown by id.
 * Product names stay untranslated, like model and vendor names.
 */
export function sourceLabel(source: string, info?: readonly CostSourceInfo[]): string {
  const known = info?.find((item) => item.id === source);
  if (known) return known.label;
  if (source === 'claude-code') return 'Claude Code';
  if (source === 'codex') return 'Codex';
  return source;
}

/** Sources with files that exist but are not part of the totals. */
export function sourceCoverageNotes(
  info: readonly CostSourceInfo[] | undefined,
): { id: string; label: string; files: number }[] {
  return (info ?? [])
    .filter((item) => item.unreadableFiles + item.retainedFiles > 0)
    .map((item) => ({
      id: item.id,
      label: item.label,
      files: item.unreadableFiles + item.retainedFiles,
    }));
}
