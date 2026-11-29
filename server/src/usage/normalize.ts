import type { AccountInfo, SDKControlGetUsageResponse } from '@anthropic-ai/claude-agent-sdk';
import type { BillingMode, PlanUsageExtra, PlanUsageRow } from '@hermit/protocol';

/** The account-level data a probe or a live run can provide. */
export interface PlanUsageData {
  mode: BillingMode;
  subscriptionType: string | null;
  available: boolean;
  rows: PlanUsageRow[];
  extraUsage: PlanUsageExtra | null;
}

/**
 * `rate_limits_available:false` is not proof of an API account: the CLI also
 * reports it when the login lacks the `user:profile` scope. Only positive
 * evidence may switch the page to the API layout; everything else stays
 * `unknown` so a subscription user never loses the quota card by accident.
 */
function hasPositiveApiEvidence(account: AccountInfo | null | undefined): boolean {
  if (!account) return false;
  if (
    account.apiProvider === 'bedrock' ||
    account.apiProvider === 'vertex' ||
    account.apiProvider === 'foundry' ||
    account.apiProvider === 'anthropicAws' ||
    account.apiProvider === 'anthropicGoogleCloud' ||
    account.apiProvider === 'mantle' ||
    account.apiProvider === 'gateway'
  ) {
    return true;
  }
  if (
    account.apiKeySource === 'ANTHROPIC_API_KEY' ||
    account.apiKeySource === 'apiKeyHelper' ||
    // A Console API key stored by `/login` is API billing, not a subscription.
    account.apiKeySource === '/login managed key'
  ) {
    return true;
  }
  // `ANTHROPIC_AUTH_TOKEN` is the usual relay/gateway credential. It is not
  // used by the first-party OAuth login.
  return account.tokenSource === 'ANTHROPIC_AUTH_TOKEN';
}

export function detectBillingMode(
  account: AccountInfo | null | undefined,
  usage: SDKControlGetUsageResponse,
): BillingMode {
  if (usage.subscription_type != null || usage.rate_limits_available === true || account?.subscriptionType != null) {
    return 'subscription';
  }
  return hasPositiveApiEvidence(account) ? 'api' : 'unknown';
}

function iso(value: string | null | undefined): string | null {
  if (!value) return null;
  return Number.isFinite(Date.parse(value)) ? value : null;
}

function percent(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.min(100, Math.max(0, value));
}

/** Mirror the CLI's own colour bands; `get_usage` does not expose severity. */
export function severityOf(value: number | null): PlanUsageRow['severity'] {
  if (value == null) return 'normal';
  if (value > 95) return 'critical';
  if (value > 75) return 'warning';
  return 'normal';
}

function row(
  id: string,
  group: PlanUsageRow['group'],
  value: { utilization: number | null; resets_at: string | null } | null | undefined,
  now: number,
  extra: Pick<PlanUsageRow, 'scopeModel' | 'scopeSurface'> = {},
): PlanUsageRow | null {
  if (!value) return null;
  const used = percent(value.utilization);
  const resetsAt = iso(value.resets_at);
  return {
    id,
    group,
    percent: used,
    resetsAt,
    severity: severityOf(used),
    // Only the 5-hour meter is the CLI's headline. A weekly row is never the
    // "active" window just because it happens to be present.
    isActive: id === 'five_hour' && resetsAt != null && Date.parse(resetsAt) > now,
    ...extra,
  };
}

export function normalizePlanUsage(
  account: AccountInfo | null | undefined,
  usage: SDKControlGetUsageResponse,
  now = Date.now(),
): PlanUsageData {
  const rateLimits = usage.rate_limits;
  const rows: PlanUsageRow[] = [];

  if (rateLimits) {
    const fixed: Array<{
      id: string;
      group: PlanUsageRow['group'];
      value: { utilization: number | null; resets_at: string | null } | null | undefined;
    }> = [
      { id: 'five_hour', group: 'session', value: rateLimits.five_hour },
      { id: 'seven_day', group: 'weekly', value: rateLimits.seven_day },
      {
        id: 'seven_day_oauth_apps',
        group: 'weekly',
        value: rateLimits.seven_day_oauth_apps,
      },
      { id: 'seven_day_opus', group: 'weekly', value: rateLimits.seven_day_opus },
      { id: 'seven_day_sonnet', group: 'weekly', value: rateLimits.seven_day_sonnet },
    ];
    for (const item of fixed) {
      const next = row(item.id, item.group, item.value, now);
      if (next) rows.push(next);
    }

    const scoped = Array.isArray(rateLimits.model_scoped) ? rateLimits.model_scoped : [];
    for (const item of scoped) {
      const displayName = item.display_name?.trim();
      if (!displayName) continue;
      const next = row('model_scoped', 'weekly', item, now, { scopeModel: displayName });
      if (next) rows.push(next);
    }
    rows.sort((left, right) => {
      if (left.id === 'model_scoped' && right.id === 'model_scoped') {
        return (left.scopeModel ?? '').localeCompare(right.scopeModel ?? '');
      }
      return 0;
    });
  }

  const extra = rateLimits?.extra_usage;
  const extraUsage: PlanUsageExtra | null = extra
    ? {
        isEnabled: extra.is_enabled === true,
        monthlyLimit: typeof extra.monthly_limit === 'number' ? extra.monthly_limit : null,
        usedCredits: typeof extra.used_credits === 'number' ? extra.used_credits : null,
        utilization: percent(extra.utilization),
        currency: typeof extra.currency === 'string' && extra.currency ? extra.currency : null,
      }
    : null;

  return {
    mode: detectBillingMode(account, usage),
    subscriptionType: usage.subscription_type ?? account?.subscriptionType ?? null,
    available: rows.length > 0 || extraUsage !== null,
    rows,
    extraUsage,
  };
}
