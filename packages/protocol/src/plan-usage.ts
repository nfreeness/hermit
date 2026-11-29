/**
 * Current Claude plan usage. This is a snapshot of the account's quota, not a
 * historical aggregate: the cost page's period/project filters never apply to
 * it. The server owns every number; the client only renders.
 */

export type BillingMode = 'subscription' | 'api' | 'unknown';

export interface PlanUsageRow {
  /** Stable meter id from the CLI, e.g. `five_hour`, `seven_day`, `model_scoped`. */
  id: string;
  group: 'session' | 'weekly';
  /** Percentage of the window used, 0–100. Null when the CLI did not report it. */
  percent: number | null;
  /** ISO instant when the window resets. */
  resetsAt: string | null;
  severity: 'normal' | 'warning' | 'critical';
  /** The CLI's headline row. Only the 5-hour row is marked active. */
  isActive: boolean;
  /** For `model_scoped` rows: the server's model display label. */
  scopeModel?: string;
  /** For scoped rows that describe a surface rather than a model. */
  scopeSurface?: string;
}

export interface PlanUsageExtra {
  isEnabled: boolean;
  /** Minor units of `currency` (cents for USD). */
  monthlyLimit: number | null;
  /** Minor units of `currency` (cents for USD). */
  usedCredits: number | null;
  utilization: number | null;
  currency: string | null;
}

export type PlanUsageErrorCode = 'unavailable' | 'timeout' | 'unsupported' | 'auth' | 'malformed';

export interface PlanUsageSnapshot {
  /** When this response was produced; cache hits update it, `dataAt` does not. */
  fetchedAt: string;
  /** When the underlying data was collected. The UI must show this, not fetchedAt. */
  dataAt: string;
  /** The only data source is the on-demand CLI control probe. */
  source: 'probe';
  /** True when this response was served from the server's short TTL cache. */
  fromCache: boolean;
  mode: BillingMode;
  subscriptionType: string | null;
  /** False when there are no quota rows and no extra-usage data. */
  available: boolean;
  rows: PlanUsageRow[];
  extraUsage: PlanUsageExtra | null;
  /** Present when the probe failed or the account's quota could not be read. */
  errorCode?: PlanUsageErrorCode;
}
