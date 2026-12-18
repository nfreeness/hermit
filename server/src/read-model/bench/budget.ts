/**
 * Read-model Phase 0 budgets.
 *
 * These are no-regression ceilings for the implementation on one class of
 * machine. Wall-clock comparisons against a prior baseline use a relative
 * factor on the same machine; absolute ceilings are only a backstop for the
 * memory invariants. Update a ceiling only after measuring the same tier on
 * the same class of machine.
 */
export type ReadModelBenchTier = 'smoke' | 'synthetic' | 'dense' | 'real';

export interface ReadModelBenchMeasurements {
  /** Single-file parse (collectText=false) wall time and child peak RSS. */
  singleMs?: number;
  singleRssMB?: number;
  /** Single-file parse (collectText=true) wall time and child peak RSS. */
  singleTextMs?: number;
  singleTextRssMB?: number;
  /** Cold rebuild of every transcript, both passes included. */
  coldBuildMs?: number;
  pass1Ms?: number;
  pass2Ms?: number;
  /** Whole child process peak RSS during the cold rebuild. */
  peakRssMB?: number;
  /** Number of sessions whose search text was built (must be > 0). */
  textIndexed?: number;
  /** Re-open the projection written by the cold pass with no transcript changes. */
  warmBuildMs?: number;
  warmPeakRssMB?: number;
  warmIndexJobs?: number;
  /** SQLite projection footprint and write accounting from the cold pass. */
  storeDbBytes?: number;
  storeWalBytes?: number;
  storeShmBytes?: number;
  storeBytes?: number;
  storeWriteBytes?: number;
  storeWriteBytesPerHour?: number;
}

export interface ReadModelBenchBudget {
  singleRssMB: number;
  singleTextRssMB: number;
  peakRssMB: number;
  coldBuildMs: number;
}

export const READ_MODEL_BUDGETS: Record<ReadModelBenchTier, ReadModelBenchBudget> = {
  smoke: {
    singleRssMB: 200,
    singleTextRssMB: 200,
    peakRssMB: 512,
    coldBuildMs: 120_000,
  },
  synthetic: {
    singleRssMB: 200,
    singleTextRssMB: 200,
    peakRssMB: 1_536,
    coldBuildMs: 600_000,
  },
  dense: {
    singleRssMB: 200,
    singleTextRssMB: 200,
    peakRssMB: 768,
    coldBuildMs: 180_000,
  },
  real: {
    singleRssMB: 200,
    singleTextRssMB: 200,
    // Hard ceiling for Node 26; the target is 1 GB. The Electron Node 24 run
    // has its own 2 GB ceiling, checked by the bench report.
    peakRssMB: 1_536,
    coldBuildMs: 600_000,
  },
};

export interface ReadModelBudgetFailure {
  metric: keyof ReadModelBenchMeasurements;
  actual: number;
  budget: number;
}

export function checkReadModelBudgets(
  measurements: ReadModelBenchMeasurements,
  budget: ReadModelBenchBudget,
  factor = 1,
): ReadModelBudgetFailure[] {
  if (!(factor > 0) || !Number.isFinite(factor)) {
    throw new Error(`budget factor must be a positive number, got ${factor}`);
  }
  const failures: ReadModelBudgetFailure[] = [];
  for (const [metric, limit] of Object.entries(budget) as [keyof ReadModelBenchBudget, number][]) {
    const actual = measurements[metric];
    if (typeof actual !== 'number' || !Number.isFinite(actual)) continue;
    const allowed = limit * factor;
    if (actual > allowed) failures.push({ metric, actual, budget: allowed });
  }
  return failures;
}

/** The same-machine wall-clock regression ceilings: 2x hard, 1.5x target. */
export const WALL_REGRESSION_HARD_FACTOR = 2;
export const WALL_REGRESSION_TARGET_FACTOR = 1.5;

export interface WallRegression {
  metric: 'singleMs' | 'singleTextMs' | 'coldBuildMs';
  actual: number;
  baseline: number;
  ratio: number;
  target: boolean;
  failure: boolean;
}

/**
 * Compare wall-clock measurements with a baseline recorded on the same
 * machine. A ratio above the target is a warning; above the hard factor is a
 * failure. Cross-machine baselines must not be compared (the caller records
 * the machine and Node version in both JSON reports).
 */
export function checkWallRegression(
  measurements: ReadModelBenchMeasurements,
  baseline: ReadModelBenchMeasurements,
): WallRegression[] {
  const metrics: WallRegression['metric'][] = ['singleMs', 'singleTextMs', 'coldBuildMs'];
  const results: WallRegression[] = [];
  for (const metric of metrics) {
    const actual = measurements[metric];
    const reference = baseline[metric];
    if (typeof actual !== 'number' || typeof reference !== 'number' || reference <= 0) continue;
    const ratio = actual / reference;
    results.push({
      metric,
      actual,
      baseline: reference,
      ratio,
      target: ratio <= WALL_REGRESSION_TARGET_FACTOR,
      failure: ratio > WALL_REGRESSION_HARD_FACTOR,
    });
  }
  return results;
}
