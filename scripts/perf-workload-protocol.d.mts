export const WORKLOAD_TRIALS: number;
export const INTERACTIVITY_TRIALS: number;
export const INTERACTIVITY_SCENARIO: Readonly<{
  sessions: number;
  projects: number;
  minMiB: number;
  maxMiB: number;
  oversizedMiB: number;
  probeIntervalMs: number;
  steadyMs: number;
  diagIntervalMs: number;
}>;
export const METRIC_AGGREGATION: Readonly<Record<string, 'min' | 'max' | 'median'>>;
export const INTERACTIVITY_REQUIRED_METRICS: readonly string[];
export function aggregateTrialMetrics(
  trials: ReadonlyArray<Record<string, number | undefined>>,
): Record<string, number>;
