export const WORKLOAD_TRIALS: number;
export const METRIC_AGGREGATION: Readonly<Record<string, 'min' | 'max' | 'median'>>;
export function aggregateTrialMetrics(
  trials: ReadonlyArray<Record<string, number | undefined>>,
): Record<string, number>;
