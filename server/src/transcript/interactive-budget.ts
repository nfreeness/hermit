export const DEFAULT_DETAIL_CACHE_BYTES = 128 * 1024 * 1024;
/** Central reserve for the single global oversized compact entry. */
export const MAX_OVERSIZED_COMPACT_BYTES = 64 * 1024 * 1024;
/** Maximum number of interactive transcript workers in a pool. */
export const MAX_INTERACTIVE_WORKERS = 4;
/** Parser transcript/compact entry limit configured per interactive worker. */
export const INTERACTIVE_WORKER_TRANSCRIPT_ENTRIES = 8;
/** Legal upper bound of summed compact entries across all interactive workers. */
export const MAX_INTERACTIVE_COMPACT_ENTRIES = MAX_INTERACTIVE_WORKERS * INTERACTIVE_WORKER_TRANSCRIPT_ENTRIES;

export interface InteractiveCacheBudget {
  /** Global budget shared by all interactive workers. */
  totalBytes: number;
  workers: number;
  /** Global reserve for at most one oversized compact entry (worker 0). */
  reserveBytes: number;
  /** Normal parser cache share for each worker. */
  normalShareBytes: number;
}

export function resolveInteractiveWorkerCount(raw?: string): number {
  const configured = Number(raw ?? process.env.HERMIT_INTERACTIVE_WORKERS);
  if (Number.isFinite(configured) && configured > 0) {
    return Math.max(1, Math.min(MAX_INTERACTIVE_WORKERS, Math.trunc(configured)));
  }
  return Math.min(MAX_INTERACTIVE_WORKERS, 2);
}

export function resolveDetailCacheBytes(raw?: string): number {
  const configured = Number(raw ?? process.env.DETAIL_CACHE_BYTES);
  return Number.isFinite(configured) && configured >= 0 ? Math.trunc(configured) : DEFAULT_DETAIL_CACHE_BYTES;
}

/**
 * Split DETAIL_CACHE_BYTES into per-worker normal shares plus one central
 * reserve for the single oversized compact entry. The sum of all shares and
 * the reserve never exceeds the global budget.
 */
export function computeInteractiveCacheBudget(totalBytes: number, workers: number): InteractiveCacheBudget {
  const total = Number.isFinite(totalBytes) && totalBytes >= 0 ? Math.trunc(totalBytes) : DEFAULT_DETAIL_CACHE_BYTES;
  const count = Number.isFinite(workers) && workers > 0 ? Math.trunc(workers) : 1;
  const reserveBytes = Math.min(MAX_OVERSIZED_COMPACT_BYTES, Math.floor(total / 2));
  const normalShareBytes = Math.floor((total - reserveBytes) / Math.max(1, count));
  return { totalBytes: total, workers: Math.max(1, count), reserveBytes, normalShareBytes };
}

export function oversizedAllowanceForWorker(index: number, budget: InteractiveCacheBudget): number {
  return index === 0 ? budget.reserveBytes : 0;
}
