/**
 * Retry decision for the interactivity gate.
 *
 * Wall-clock threshold misses on a shared self-hosted runner may be noise, so
 * `--check` gets one extra full attempt with the same budgets. Zero-tolerance
 * counters and any capture/structure/provenance failure are not retried: a
 * retry must never hide an intermittent disconnect or a faulty run.
 */

/** Absolute metrics that count hard failures rather than sampling noise. */
export const NON_RETRYABLE_INTERACTIVITY_METRICS = Object.freeze([
  'interactivity.requestErrors',
  'interactivity.wsDisconnects',
]);

const NON_RETRYABLE = new Set(NON_RETRYABLE_INTERACTIVITY_METRICS);

/**
 * @param {{
 *   check: boolean,
 *   observe?: boolean,
 *   attemptsDone: number,
 *   report: { ok?: boolean, errors?: string[] } | null,
 *   validation?: { pass?: boolean, failures?: string[] } | null,
 *   budgetResult?: { pass?: boolean, failures?: Array<{ kind?: string, metric?: string }> } | null,
 * }} input
 * @returns {{ retry: boolean, reason: string }}
 */
export function decideInteractivityRetry(input) {
  const { check, observe = false, attemptsDone, report, validation, budgetResult } = input;
  if (!check || observe) return { retry: false, reason: 'not-check' };
  if (attemptsDone >= 1) return { retry: false, reason: 'already-retried' };
  if (report?.ok !== true) return { retry: false, reason: 'report-not-ok' };
  if ((report.errors?.length ?? 0) > 0) return { retry: false, reason: 'report-errors' };
  if (validation?.pass !== true) return { retry: false, reason: 'validation-failed' };
  if ((validation.failures?.length ?? 0) > 0) return { retry: false, reason: 'validation-failed' };
  if (!budgetResult || budgetResult.pass === true) return { retry: false, reason: 'passed' };
  const failures = budgetResult.failures ?? [];
  if (failures.length === 0) return { retry: false, reason: 'no-failures' };
  for (const failure of failures) {
    if (failure?.kind !== 'absolute') return { retry: false, reason: 'non-absolute-failure' };
    if (NON_RETRYABLE.has(failure?.metric)) {
      return { retry: false, reason: `non-retryable-metric:${failure.metric}` };
    }
  }
  return { retry: true, reason: 'absolute-thresholds' };
}

/** Path for the preserved first-attempt report when a retry happens. */
export function firstAttemptReportPath(outFile) {
  return outFile.endsWith('.json') ? `${outFile.slice(0, -'.json'.length)}-attempt1.json` : `${outFile}-attempt1.json`;
}
