export interface DriftPoint {
  atMs: number;
  value: number;
}

export interface ZeroDriftConfig {
  baselineBuckets?: number;
  confirmBuckets?: number;
  epsilon?: number;
}

export interface SteadyTrendConfig {
  startAtMs: number;
  endAtMs: number;
  warmupHours?: number;
  minWindowHours?: number;
  bucketMinutes?: number;
  zeroDrift?: ZeroDriftConfig;
}

export interface ZeroDriftResult {
  baseline: number | null;
  baselineBuckets: number;
  confirmBuckets: number;
  epsilon: number;
  maxRisingRun: number;
  sustained: boolean;
  sustainedStartAt: string | null;
  sustainedEndAt: string | null;
  sustainedLift: number;
  sustainedDriftPerHour: number;
}

export interface SteadyTrend {
  method: 'median-bucket-ols';
  warmupHours: number;
  bucketMinutes: number;
  windowStartAt: string;
  windowEndAt: string;
  windowHours: number;
  sampleCount: number;
  bucketCount: number;
  slopePerHour: number;
  zeroDrift: ZeroDriftResult;
  sustainedDriftPerHour: number;
  first: number;
  last: number;
}

export function computeSteadyTrend(points: DriftPoint[], config: SteadyTrendConfig): SteadyTrend | null;

export function driftRateForBudget(trend: SteadyTrend | null | undefined, allowedPerHour: number): number;
