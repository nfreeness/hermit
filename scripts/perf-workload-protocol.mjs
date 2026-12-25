/**
 * Sampling protocol for the workload/export gate.
 *
 * Each trial boots a fresh isolated server so cold worker paths (detail,
 * export prepare/stream) are measured without warm-cache contamination. All
 * trials run the full latency + settle/idle + disk sequence so memory and
 * disk get multiple samples.
 * Timing metrics take the minimum across trials (the least contended estimate
 * of intrinsic cost), RSS and disk metrics take the median (one noisy trial
 * cannot hide a regression), throughput takes the maximum, and anomaly
 * counters (timeouts/restarts) take the maximum so any bad trial fails.
 */
export const WORKLOAD_TRIALS = 5;

/**
 * Interactivity gate scenario and sampling protocol.
 *
 * Every trial reloads a projection whose stored parser version is stale and
 * whose tail rows were cleared, so boot reparses every transcript while the
 * interactive endpoints are probed. The large corpus and probe cadence are
 * frozen here so `--check` cannot be satisfied by a smaller ad-hoc run.
 */
export const INTERACTIVITY_TRIALS = 3;

export const INTERACTIVITY_SCENARIO = Object.freeze({
  sessions: 800,
  projects: 40,
  minMiB: 1,
  maxMiB: 5,
  oversizedMiB: 12,
  probeIntervalMs: 100,
  steadyMs: 5000,
  diagIntervalMs: 500,
});

const INTERACTIVITY_ENDPOINTS = ['health', 'list', 'tail', 'costSummary', 'costSummaryHot', 'changes', 'pin'];

const INTERACTIVITY_PERCENTILES = ['p50', 'p95', 'p99', 'max'];

const INTERACTIVITY_MAX_METRICS = [
  ...INTERACTIVITY_ENDPOINTS.flatMap((endpoint) =>
    INTERACTIVITY_PERCENTILES.map((stat) => `interactivity.${endpoint}.${stat}Ms`),
  ),
  'interactivity.costSummaryColdMs',
  'interactivity.eventLoopP95Ms',
  'interactivity.eventLoopP99Ms',
  'interactivity.eventLoopMaxMs',
  'interactivity.steadyEventLoopP99Ms',
  'interactivity.steadyEventLoopMaxMs',
  'interactivity.laneBackgroundActiveMax',
  'interactivity.laneQueuedMax',
  'interactivity.backfillMs',
  'interactivity.requestErrors',
  'interactivity.wsDisconnects',
];

export const INTERACTIVITY_REQUIRED_METRICS = Object.freeze([...INTERACTIVITY_MAX_METRICS]);

export const METRIC_AGGREGATION = Object.freeze({
  ...Object.fromEntries(INTERACTIVITY_MAX_METRICS.map((name) => [name, 'max'])),
  'workload.listMs': 'min',
  'workload.readyRssBytes': 'median',
  'workload.detailFirstMs': 'min',
  'workload.detailDistinctMedianMs': 'min',
  'workload.detailDistinctMaxMs': 'min',
  'workload.detailHotMedianMs': 'min',
  'workload.detailHotMaxMs': 'min',
  'workload.exportPrepareMs': 'min',
  'workload.exportFirstByteMs': 'min',
  'workload.exportTotalMs': 'min',
  'workload.exportMBps': 'max',
  'workload.exportBytes': 'min',
  'workload.exportChunks': 'min',
  'workload.exportRepeatPrepareMs': 'min',
  'workload.exportRepeatFirstByteMs': 'min',
  'workload.exportRepeatMs': 'min',
  'workload.exportRepeatMBps': 'max',
  'workload.exportRepeatBytes': 'min',
  'workload.loadRssBytes': 'median',
  'workload.idleRssBytes': 'median',
  'workload.stateBytes': 'median',
  'workload.readModelBytes': 'median',
  'workload.costsBytes': 'median',
  'workload.workerSpawns': 'max',
  'workload.workerSpawnMsMax': 'median',
  'workload.workerColdRequests': 'max',
  'workload.workerHotRequests': 'max',
  'workload.workerRequestWaitMsMax': 'median',
  'workload.workerTimeouts': 'max',
  'workload.workerRestarts': 'max',
});

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function aggregateTrialMetrics(trials) {
  const names = new Set();
  for (const trial of trials) {
    for (const [name, value] of Object.entries(trial ?? {})) {
      if (typeof value === 'number' && Number.isFinite(value)) names.add(name);
    }
  }
  const aggregated = {};
  for (const name of names) {
    const values = trials
      .map((trial) => trial?.[name])
      .filter((value) => typeof value === 'number' && Number.isFinite(value));
    if (values.length === 0) continue;
    const mode = METRIC_AGGREGATION[name] ?? 'median';
    if (mode === 'min') aggregated[name] = Math.min(...values);
    else if (mode === 'max') aggregated[name] = Math.max(...values);
    else aggregated[name] = median(values);
  }
  return aggregated;
}
