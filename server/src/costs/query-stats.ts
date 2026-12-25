/**
 * Cost summary query timings.
 *
 * `readCostSummary` runs in the cost lane worker and records its own query
 * timing; the worker sends a delta with every result and the main thread folds
 * it here. Diagnostics read this aggregate with the same shape as before.
 */
export interface CostQueryStats {
  queries: number;
  totalMs: number;
  maxMs: number;
  lastMs: number;
  lastWindowRows: number;
  maxWindowRows: number;
}

const stats: CostQueryStats = {
  queries: 0,
  totalMs: 0,
  maxMs: 0,
  lastMs: 0,
  lastWindowRows: 0,
  maxWindowRows: 0,
};

export function costQueryStats(): CostQueryStats {
  return { ...stats };
}

export function recordCostQueryStats(delta: CostQueryStats): void {
  if (delta.queries <= 0) return;
  stats.queries += delta.queries;
  stats.totalMs += delta.totalMs;
  stats.maxMs = Math.max(stats.maxMs, delta.maxMs);
  stats.lastMs = delta.lastMs;
  stats.lastWindowRows = delta.lastWindowRows;
  stats.maxWindowRows = Math.max(stats.maxWindowRows, delta.maxWindowRows);
}

export function __resetCostQueryStatsForTests(): void {
  stats.queries = 0;
  stats.totalMs = 0;
  stats.maxMs = 0;
  stats.lastMs = 0;
  stats.lastWindowRows = 0;
  stats.maxWindowRows = 0;
}
