export function perfReportValues(kind: string, report: unknown): Record<string, number>;

export interface PerfBudgetCheck {
  tier: string;
  metric: string;
  actual: number | null;
  allowed: number | string | boolean | null;
  kind: 'relative' | 'relativeMin' | 'absolute' | 'drift' | 'report' | 'budget' | 'missing' | 'baseline';
  baseline?: number;
  factor?: number;
  reason?: string;
  rawDriftPerHour?: number;
  rawMax?: number;
  sustainedWindowSamples?: number;
  driftRule?: 'sustained-zero' | 'median-bucket-ols' | 'legacy';
}

export interface PerfBudgetMissing {
  tier: string;
  metric: string;
  kind: 'relative' | 'relativeMin' | 'absolute' | 'drift';
  reason: 'missingValue' | 'missingOrZeroBaseline' | 'missingDuration' | 'missingSteadyTrend' | 'missingSustainedMax';
}

export interface PerfBudgetResult {
  mode: string;
  checked: PerfBudgetCheck[];
  failures: PerfBudgetCheck[];
  missing: PerfBudgetMissing[];
  pass: boolean;
}

export interface PerfWorkloadValidation {
  pass: boolean;
  failures: string[];
}

export function validateWorkloadBaseline(
  budgets: unknown,
  repoRoot: string,
  kind?: 'workload' | 'export',
): PerfWorkloadValidation;

export function validateWorkloadProvenance(
  report: unknown,
  budgets: unknown,
  options?: { allowDirty?: boolean },
): PerfWorkloadValidation;

export function validateInteractivityReport(
  report: unknown,
  budgets: unknown,
  options?: { allowDirty?: boolean },
): PerfWorkloadValidation;

export function checkPerfBudgets(
  kind: string,
  report: unknown,
  budgets: unknown,
  mode?: 'ci' | 'nightly' | 'soak' | 'all',
): PerfBudgetResult;
