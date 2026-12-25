/**
 * Cost analytics wire types.
 *
 * The server owns every number: project identity, message dedup, day grouping
 * and 5-hour windows all happen against the server clock. The web client only
 * filters and renders what it is given, so two devices cannot disagree about
 * what "today" cost.
 */

export type CostPeriodKind = 'today' | 'yesterday' | 'week' | 'month' | 'all' | 'custom';

/**
 * A session-column sort. The server owns it because sessions are paged there:
 * sorting the loaded page in the client would rank a slice, not the period.
 */
export type CostSessionSort = 'lastAt' | 'messageCount' | 'tokens' | 'costUsd';
export type CostSortOrder = 'asc' | 'desc';

export interface CostPeriod {
  kind: CostPeriodKind;
  /** Inclusive day keys (`YYYY-MM-DD`) in the server zone. `all` still names the span. */
  startDay: string;
  endDay: string;
  /** ISO instants, half-open: `startAt <= t < endAt`. */
  startAt: string;
  endAt: string;
}

export interface CostTokens {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/** Tokens per hour of the day: four parallel 24-slot arrays, same hour as `hourlyCostUsd`. */
export interface CostHourlyTokens {
  input: number[];
  output: number[];
  cacheRead: number[];
  cacheWrite: number[];
}

export interface CostDayPoint extends CostTokens {
  /** `YYYY-MM-DD` in `CostSummary.timeZone` (the server zone by default). */
  day: string;
  costUsd: number;
  messageCount: number;
  sessionCount: number;
  /** 24 buckets, hour of the same zone. */
  hourlyCostUsd: number[];
  /**
   * Only a single-day period carries this: the trend draws hours there, and 24
   * buckets per day would dominate a long range's payload. Cost-state buckets
   * are excluded, matching the day-level token totals.
   */
  hourlyTokens?: CostHourlyTokens;
}

export interface CostProjectSummary extends CostTokens {
  /** Hermit's canonical project id (base64url of the absolute path). */
  projectId: string;
  projectPath: string;
  projectName: string;
  /** False when the transcript exists but the project was never added in Hermit. */
  configured: boolean;
  /**
   * False when this project cannot become a merge source: it already receives
   * merged sources (a second hop is rejected), or it was removed from the
   * sidebar and only its spend is still visible here.
   */
  canMerge: boolean;
  costUsd: number;
  percentage: number;
  sessionCount: number;
  messageCount: number;
  lastActiveAt: string | null;
  unpricedModels: string[];
}

export interface CostModelBreakdown extends CostTokens {
  model: string;
  provider: string | null;
  costUsd: number;
  messageCount: number;
  sessionCount: number;
  /** False when no price could be resolved and the cost is only token-counted. */
  priced: boolean;
  /** How the cost was obtained; `cost-state` is Claude Code's own figure. */
  source: 'cost-state' | 'pricing' | 'mixed' | 'unknown';
}

export interface CostSessionSummary extends CostTokens {
  sessionId: string;
  /**
   * The runtime that produced this session (`claude-code`, `codex`, …), not
   * the money source of `CostModelBreakdown.source`.
   */
  source: string;
  /**
   * The session's real cwd id. A worktree session keeps its own id even though
   * its group summary is keyed by the main checkout.
   */
  projectId: string;
  projectPath: string;
  projectName: string;
  title: string;
  model: string | null;
  costUsd: number;
  messageCount: number;
  userMessages: number;
  assistantMessages: number;
  toolCalls: number;
  firstAt: string | null;
  lastAt: string | null;
  hasUnknownCost: boolean;
  unpricedModels: string[];
}

export interface CostToolUsage {
  name: string;
  calls: number;
  /** Share of all tool calls in the period, 0–100. */
  percentage: number;
}

export interface CostWindow {
  start: string;
  end: string;
  costUsd: number;
  isActive: boolean;
  /** Whole minutes until the window resets; 0 when it has already ended. */
  remainingMinutes: number;
}

export interface CostCoverage {
  /** The requested period's file facts are all indexed (pricing may still lag). */
  filesComplete: boolean;
  /** A price change is queued or running; the numbers still use the old table. */
  pricingStale: boolean;
  /** The indexer is working, so the page should keep polling. */
  indexing: boolean;
  pendingFiles: number;
  pendingSessions: number;
  /** Earliest mtime among pending files; null when nothing is waiting. */
  oldestPendingMtime: string | null;
  rollupSeq: number;
  /** The summary query is running in the cost lane; this snapshot may be stale. */
  summaryPending: boolean;
  /** The last query failed; the returned snapshot is the previous cached one. */
  summaryError: boolean;
  /** Monotonic ledger mutation version the summary was computed against. */
  ledgerVersion: number;
}

/**
 * One runtime's share of the filtered period. The rows sum to the summary's
 * own totals, so a source filter never leaves the page with two answers.
 */
export interface CostSourceSummary extends CostTokens {
  /** Runtime id: `claude-code`, `codex`, … */
  source: string;
  costUsd: number;
  sessionCount: number;
  messageCount: number;
}

/**
 * What the ledger knows about one runtime, before any period or project
 * filter. The page uses it for labels and coverage; it is not a substitute for
 * `availableSources`, which is derived from indexed sessions.
 */
export interface CostSourceInfo {
  id: string;
  label: string;
  /** How this runtime's cost is obtained; drives the "estimated" label. */
  billing: 'reported' | 'estimated' | 'mixed';
  files: number;
  indexedFiles: number;
  pendingFiles: number;
  /** Files that exist but could not be read (permission, damaged archive, parse content limit). */
  unreadableFiles: number;
  /** Files kept for a thread this build cannot open at all. */
  retainedFiles: number;
  lastError: { code: string; message: string } | null;
}

export interface CostSummary {
  generatedAt: string;
  timeZone: string;
  period: CostPeriod;
  /** Server time, so the client can render "remaining" without trusting its clock. */
  serverTime: string;
  totalCostUsd: number;
  totalSessions: number;
  totalMessages: number;
  userMessages: number;
  assistantMessages: number;
  toolCalls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  averageCostPerSession: number;
  days: CostDayPoint[];
  projects: CostProjectSummary[];
  models: CostModelBreakdown[];
  /** Totals per runtime inside the filtered period; the rows add up to the totals above. */
  sources: CostSourceSummary[];
  /**
   * Runtimes present in the indexed ledger, independent of the `source`
   * filter. The page offers a source filter only when there is more than one.
   */
  availableSources: string[];
  /** Per-source labels and file coverage, independent of the period. */
  sourceInfo: CostSourceInfo[];
  /** The requested page; `totalSessions` and every total count the full set. */
  sessions: CostSessionSummary[];
  /** Tool names from assistant `tool_use` blocks, most used first. */
  tools: CostToolUsage[];
  windows: CostWindow[];
  /** Models seen in the period whose price could not be resolved. */
  unpricedModels: string[];
  /** True when at least one message's cost is unknown; the total is a lower bound. */
  hasUnknownCost: boolean;
  /** Files in the period (by mtime floor), served from the persistent index. */
  indexedFiles: number;
  coverage: CostCoverage;
}

export interface CostStatus {
  state: 'idle' | 'discovering' | 'indexing' | 'error';
  startedAt: string | null;
  updatedAt: string | null;
  localZone: string;
  files: {
    total: number;
    indexed: number;
    pending: number;
    /** Earliest mtime still waiting to be parsed; null when the queue is empty. */
    oldestPendingMtime: string | null;
    /** Latest mtime still waiting; whether any pending file can affect a period. */
    latestPendingMtime: string | null;
  };
  sessions: { pending: number };
  /** Recently active sessions are indexed; a UI hint, not an authority. */
  recentReady: boolean;
  lastDiscoveryAt: string | null;
  lastCompleteDiscoveryAt: string | null;
  lastError: { code: string; message: string } | null;
  pricing: { stale: boolean; version: string };
  db: { schemaVersion: number; rollupSeq: number; sizeBytes: number };
  /** Latest ledger mutation version the indexer has published. */
  ledgerVersion: number;
  /** Per-runtime progress and coverage; an empty list before the first pass. */
  sources: CostSourceInfo[];
}

export interface CostPricingOverride {
  /** A models.dev provider id; omitted means the price applies to every provider. */
  provider?: string | null;
  model: string;
  inputPerMillion: number;
  outputPerMillion: number;
  cacheReadPerMillion: number;
  cacheWritePerMillion: number;
}

/**
 * Tells the resolver which tariff a model id is billed under when the
 * transcript only records the model. A glob over the raw or provider-stripped
 * id, mapped to a models.dev provider id.
 */
export interface CostProviderRoute {
  pattern: string;
  provider: string;
}

export interface CostPricingInfo {
  source: 'bundled' | 'remote' | 'user';
  updatedAt: string | null;
  models: number;
  /** Provider catalogs in the current snapshot. */
  providers?: number;
  /** Configured provider routes. */
  routes?: number;
  /** Non-fatal problem with the last remote refresh. */
  warning?: string;
}
