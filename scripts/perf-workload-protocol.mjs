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

export const METRIC_AGGREGATION = Object.freeze({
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
