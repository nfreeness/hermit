/**
 * Paired same-machine decision for the interactivity gate.
 *
 * When the candidate's frozen absolute check fails only on load-sensitive
 * interactivity ceilings (35 wall-clock metrics plus lane occupancy counts),
 * the gate re-measures both the trusted base commit and the candidate in
 * alternating pairs (ABBA blocks) and decides whether the candidate regressed
 * relative to the base under the same host load.
 *
 * The decision statistic is fixed and deterministic:
 * - K=6 pairs (12 single trials), order alternates base/candidate within pairs
 *   so blocks are ABBA.
 * - For every wall-clock metric j and pair i, d_ij = ln(candidate_i / base_i).
 *   Lane occupancy metrics (laneQueuedMax, laneBackgroundActiveMax) are small
 *   non-negative counts whose scale is load-sensitive too; they use
 *   d_ij = ln((candidate_i + 1) / (base_i + 1)) = log1p(candidate_i) -
 *   log1p(base_i), so counts of 0/1/2 stay well-defined and a single trial
 *   spike cannot dominate.
 *   c_i = median_j(d_ij) over the 35 wall-clock metrics is the pair's
 *   cross-metric composite. A single-trial spike cannot move the pair
 *   composite, and centering each metric by c_i removes machine-wide load or
 *   side bias from metric-specific claims while the composite keeps them.
 * - Each metric's own paired evidence is the one-sample studentized (paired t)
 *   statistic of the centered log ratios e_ij = d_ij - c_i across the K pairs:
 *     t_j = mean_i(e_ij) / (sd_i(e_ij) / sqrt(K)).
 *   The composite evidence is the same statistic on the composite log ratios
 *   c_i: t_comp = mean_i(c_i) / (sd_i(c_i) / sqrt(K)).
 *   Studentizing by each metric's own within-run dispersion keeps noisy or
 *   spiky metrics from dominating the family-wise maximum. Identically equal
 *   nonzero values have zero dispersion; they map to a finite sentinel
 *   t = +/-1e9 so the result stays deterministic and JSON-serializable.
 * - A metric (or the composite) is *eligible* in a signed world only when
 *   every pair agrees on the candidate-slower direction (all K raw signed
 *   ratios positive) and the pre-registered practical-significance gate
 *   passes:
 *   - wall-clock metric: median(candidate/base) >= 1.25,
 *     median(candidate - base) >= max(10ms, 5% of the frozen ceiling), and
 *     median(exp(d_ij - c_i)) >= 1.35 (slower than the machine-wide composite);
 *   - lane metric: median((candidate + 1)/(base + 1)) >= 1.25,
 *     median(candidate - base) >= max(3 counts, 5% of the frozen ceiling), and
 *     median(exp(d_ij - c_i)) >= 1.35;
 *   - composite: median(exp(c_i)) >= 1.40.
 * - The test statistic is the gated maximum
 *   T(X) = max { t_j(X) : metric/composite j eligible on signed world X }.
 *   The p-value is an exhaustive sign-flip permutation over all 2^K = 64 sign
 *   patterns of the pair vectors where every permuted world recomputes
 *   eligibility and T from its signed vectors. Because T is a deterministic
 *   function recomputed on the same exchangeable sign orbit, the sign-flip
 *   permutation is exact under the null (same-code, side-swap symmetry) and
 *   the family-wise error rate over all metrics is controlled at alpha = 0.05
 *   without any noisy ineligible metric inflating the critical value. When no
 *   metric/composite is eligible in the observed world, p = 1 and regression
 *   is false. The test is one-sided (regression only), uses no random seed and
 *   is reproducible bit-for-bit. A regression is declared iff T is finite and
 *   p <= 0.05.
 *
 * A deterministic percentile bootstrap (fixed seed, diagnostic only) is
 * reported as a 95% interval for the decisive median ratio. It is not part of
 * the decision.
 *
 * Power/false-positive basis (empirical bootstrap resampling 6 pairs with
 * replacement and random pair sign flips from the pair vectors of six real
 * clean busy-host reports, 4000 null runs): same-code null false positive
 * ~2.7-2.8% (bounded by the discrete 1/64 p-value grid at alpha = 0.05);
 * single-pair 2-log spike ~2.8%; single-pair lane spike 182 ~2.1%; pooled
 * uniform +40%/+50% power ~0.43/~0.74; changes.p50 +50% ~0.82, +60ms ~0.88;
 * health.p50 +200ms 1.00; backfill +50% ~0.86; sustained laneQueued +4
 * counts ~0.91, laneQueued forced to 5 ~0.76, laneBackgroundActive 4 -> 7
 * ~0.96. K=6 was chosen over K=8 so the paired run fits the 18-minute hard
 * timeout and the 35-minute CI perf-gate job on a busy host; the sign-flip
 * resolution (64 patterns) supports alpha = 0.05 with all-pair consistency.
 */

export const PAIRING_PAIRS = 6;
export const PAIRING_ALPHA = 0.05;
export const PAIRING_PRACTICAL_RATIO = 1.25;
export const PAIRING_CENTERED_PRACTICAL_RATIO = 1.35;
export const PAIRING_COMPOSITE_PRACTICAL_RATIO = 1.4;
export const PAIRING_POWER_EFFECT_RATIO = 1.5;
export const PAIRING_TIMEOUT_MS = 18 * 60 * 1000;
export const PAIRING_MIN_ABSOLUTE_DELTA_MS = 10;
export const PAIRING_LANE_MIN_ABSOLUTE_DELTA = 3;
export const PAIRING_MIN_ABSOLUTE_DELTA_FRACTION = 0.05;
export const PAIRING_BOOTSTRAP_RESAMPLES = 10_000;
export const PAIRING_BOOTSTRAP_SEED = 0x5eed1234;
export const PAIRING_COMPOSITE_DECISIVE_METRIC = 'aggregate.medianLogRatio';

/** Load-sensitive lane occupancy counts judged on the log1p scale. */
export const PAIRING_LANE_METRICS = Object.freeze([
  'interactivity.laneBackgroundActiveMax',
  'interactivity.laneQueuedMax',
]);

/**
 * Load-sensitive metrics delegated to the paired decision: 35 wall-clock
 * latencies plus the 2 lane occupancy counts.
 */
export const PAIRING_DEFERRABLE_METRICS = Object.freeze([
  'interactivity.backfillMs',
  'interactivity.changes.maxMs',
  'interactivity.changes.p50Ms',
  'interactivity.changes.p95Ms',
  'interactivity.changes.p99Ms',
  'interactivity.costSummary.maxMs',
  'interactivity.costSummary.p50Ms',
  'interactivity.costSummary.p95Ms',
  'interactivity.costSummary.p99Ms',
  'interactivity.costSummaryColdMs',
  'interactivity.costSummaryHot.maxMs',
  'interactivity.costSummaryHot.p50Ms',
  'interactivity.costSummaryHot.p95Ms',
  'interactivity.costSummaryHot.p99Ms',
  'interactivity.eventLoopMaxMs',
  'interactivity.eventLoopP95Ms',
  'interactivity.eventLoopP99Ms',
  'interactivity.health.maxMs',
  'interactivity.health.p50Ms',
  'interactivity.health.p95Ms',
  'interactivity.health.p99Ms',
  'interactivity.laneBackgroundActiveMax',
  'interactivity.laneQueuedMax',
  'interactivity.list.maxMs',
  'interactivity.list.p50Ms',
  'interactivity.list.p95Ms',
  'interactivity.list.p99Ms',
  'interactivity.pin.maxMs',
  'interactivity.pin.p50Ms',
  'interactivity.pin.p95Ms',
  'interactivity.pin.p99Ms',
  'interactivity.steadyEventLoopMaxMs',
  'interactivity.steadyEventLoopP99Ms',
  'interactivity.tail.maxMs',
  'interactivity.tail.p50Ms',
  'interactivity.tail.p95Ms',
  'interactivity.tail.p99Ms',
]);

const DEFERRABLE_SET = new Set(PAIRING_DEFERRABLE_METRICS);
const LANE_SET = new Set(PAIRING_LANE_METRICS);
const WALL_CLOCK_METRICS = Object.freeze(PAIRING_DEFERRABLE_METRICS.filter((metric) => !LANE_SET.has(metric)));
const DEGENERATE_T_STATISTIC = 1e9;

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function mean(values) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function percentile(sorted, fraction) {
  if (sorted.length === 0) return null;
  const position = (sorted.length - 1) * fraction;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
}

/**
 * One-sample paired t statistic from the signed sum and the sum of squares
 * (which is invariant under sign flips): t = sum * sqrt(k - 1) / sqrt(k * sumSq - sum^2).
 * Zero-dispersion non-zero vectors map to a deterministic finite sentinel.
 */
function studentizedEffect(sum, sumSquares, k) {
  if (k <= 1) return sum > 0 ? DEGENERATE_T_STATISTIC : sum < 0 ? -DEGENERATE_T_STATISTIC : 0;
  const varianceNumerator = k * sumSquares - sum * sum;
  if (sumSquares === 0 || varianceNumerator <= 1e-24 * k * sumSquares) {
    return sum > 0 ? DEGENERATE_T_STATISTIC : sum < 0 ? -DEGENERATE_T_STATISTIC : 0;
  }
  const effect = (sum * Math.sqrt(k - 1)) / Math.sqrt(varianceNumerator);
  return Math.max(-DEGENERATE_T_STATISTIC, Math.min(DEGENERATE_T_STATISTIC, effect));
}

/**
 * Alternating ABBA pair order: pair 0 is base/candidate, pair 1 is
 * candidate/base, so every two pairs form a counterbalanced block.
 * @param {number} [pairs]
 * @returns {Array<'base' | 'candidate'>}
 */
export function buildPairingOrder(pairs = PAIRING_PAIRS) {
  if (!Number.isInteger(pairs) || pairs < 1) throw new Error('pairs must be a positive integer');
  const order = [];
  for (let index = 0; index < pairs; index += 1) {
    order.push(index % 2 === 0 ? 'base' : 'candidate', index % 2 === 0 ? 'candidate' : 'base');
  }
  return order;
}

/**
 * Decide whether a failed candidate check should enter paired comparison.
 * Only load-sensitive absolute failures (wall-clock metrics or lane occupancy)
 * qualify; every other failure blocks.
 */
export function evaluatePairingTrigger({ check, observe = false, trusted = false, report, validation, budgetResult }) {
  if (!check) return { trigger: false, reason: 'not-check' };
  if (observe) return { trigger: false, reason: 'observe' };
  if (!trusted) return { trigger: false, reason: 'not-trusted' };
  if (!report || typeof report !== 'object' || report.ok !== true) {
    return { trigger: false, reason: 'report-not-ok' };
  }
  if (Array.isArray(report.errors) && report.errors.length > 0) {
    return { trigger: false, reason: 'report-errors' };
  }
  if (validation?.pass !== true || (validation.failures?.length ?? 0) > 0) {
    return { trigger: false, reason: 'validation-failed' };
  }
  if (!budgetResult || typeof budgetResult !== 'object') {
    return { trigger: false, reason: 'missing-budget-result' };
  }
  if (budgetResult.pass === true) return { trigger: false, reason: 'budgets-passed' };
  const failures = Array.isArray(budgetResult.failures) ? budgetResult.failures : [];
  if (failures.length === 0) return { trigger: false, reason: 'no-failures' };
  const deferrable = [];
  for (const failure of failures) {
    if (failure?.kind !== 'absolute') {
      return { trigger: false, reason: `non-absolute-failure:${failure?.kind ?? 'unknown'}` };
    }
    const metric = failure?.metric;
    if (typeof metric !== 'string' || !DEFERRABLE_SET.has(metric)) {
      return { trigger: false, reason: `non-deferrable-failure:${typeof metric === 'string' ? metric : 'unknown'}` };
    }
    deferrable.push(metric);
  }
  return { trigger: true, reason: 'deferrable-absolute-failures', metrics: deferrable };
}

/** Validate that every paired trial is clean and contains all required metrics. */
export function validatePairTrials({ side, trials, requiredMetrics, expectedCount = PAIRING_PAIRS }) {
  const failures = [];
  if (!Array.isArray(trials) || trials.length !== expectedCount) {
    failures.push(`${side} trials must be ${expectedCount} (got ${Array.isArray(trials) ? trials.length : 'none'})`);
    return failures;
  }
  for (let index = 0; index < trials.length; index += 1) {
    const trial = trials[index];
    if (!trial || typeof trial !== 'object') {
      failures.push(`${side} trial ${index + 1} is missing`);
      continue;
    }
    if (Array.isArray(trial.errors) && trial.errors.length > 0) {
      failures.push(`${side} trial ${index + 1} reported errors: ${trial.errors.slice(0, 3).join('; ')}`);
    }
    const metrics = trial.metrics ?? {};
    for (const metric of requiredMetrics) {
      if (!isFiniteNumber(metrics[metric])) {
        failures.push(`${side} trial ${index + 1} missing required metric ${metric}`);
      } else if (LANE_SET.has(metric)) {
        if (metrics[metric] < 0) {
          failures.push(`${side} trial ${index + 1} metric ${metric} must be non-negative (got ${metrics[metric]})`);
        }
      } else if (DEFERRABLE_SET.has(metric) && !(metrics[metric] > 0)) {
        failures.push(`${side} trial ${index + 1} metric ${metric} must be positive (got ${metrics[metric]})`);
      }
    }
    if (metrics['interactivity.requestErrors'] !== 0) {
      failures.push(
        `${side} trial ${index + 1} requestErrors must be 0 (got ${metrics['interactivity.requestErrors']})`,
      );
    }
    if (metrics['interactivity.wsDisconnects'] !== 0) {
      failures.push(
        `${side} trial ${index + 1} wsDisconnects must be 0 (got ${metrics['interactivity.wsDisconnects']})`,
      );
    }
  }
  return failures;
}

/** Validate frozen interactivity scenario fields for a paired side. */
export function validatePairScenario({ protocol, expectedScenario, expectedTrials = PAIRING_PAIRS }) {
  const failures = [];
  if (!protocol || typeof protocol !== 'object') return ['protocol snapshot is missing'];
  if (!expectedScenario || typeof expectedScenario !== 'object') return ['expected scenario is missing'];
  if (protocol.trials !== expectedTrials) failures.push(`protocol.trials must be ${expectedTrials}`);
  for (const key of ['probeIntervalMs', 'steadyMs', 'diagIntervalMs']) {
    if (protocol[key] !== expectedScenario[key]) {
      failures.push(`protocol.${key} must be ${expectedScenario[key]}`);
    }
  }
  const corpus = protocol.corpus ?? {};
  for (const key of ['sessions', 'projects', 'minMiB', 'maxMiB', 'oversizedMiB']) {
    if (corpus[key] !== expectedScenario[key]) {
      failures.push(`protocol.corpus.${key} must be ${expectedScenario[key]}`);
    }
  }
  if (protocol.backfill?.staleParserVersion !== 0) {
    failures.push('protocol.backfill.staleParserVersion must be 0');
  }
  if (protocol.backfill?.clearedTailTables !== true) {
    failures.push('protocol.backfill.clearedTailTables must be true');
  }
  return failures;
}

/** Validate runtime environment against the side's frozen budgets. */
export function validatePairEnvironment({ environment, expectedEnvironment }) {
  const failures = [];
  if (!environment || typeof environment !== 'object') return ['environment is missing'];
  if (!expectedEnvironment || typeof expectedEnvironment !== 'object') {
    return ['expected environment is missing'];
  }
  if (expectedEnvironment.node !== undefined && environment.node !== expectedEnvironment.node) {
    failures.push(`environment.node ${environment.node} != frozen ${expectedEnvironment.node}`);
  }
  if (expectedEnvironment.platform !== undefined && environment.platform !== expectedEnvironment.platform) {
    failures.push(`environment.platform ${environment.platform} != frozen ${expectedEnvironment.platform}`);
  }
  return failures;
}

const COMMIT_PATTERN = /^[0-9a-f]{40}$/;

/** Validate paired side provenance against the trusted commit. */
export function validatePairProvenance({ side, commit, dirty, expectedCommit, allowDirty = false }) {
  const failures = [];
  if (typeof expectedCommit !== 'string' || !COMMIT_PATTERN.test(expectedCommit)) {
    failures.push(`${side} expected commit is not a full SHA-1`);
  }
  if (typeof commit !== 'string' || !COMMIT_PATTERN.test(commit)) {
    failures.push(`${side} commit is not a full SHA-1`);
  } else if (commit !== expectedCommit) {
    failures.push(`${side} commit ${commit} != expected ${expectedCommit}`);
  }
  if (dirty !== false && !(side === 'candidate' && allowDirty)) {
    failures.push(`${side} checkout is dirty`);
  }
  return failures;
}

/** Max aggregation across paired trials (same worst-trial aggregation as the frozen protocol). */
export function maxTrialMetrics(trials) {
  const max = {};
  for (const trial of trials ?? []) {
    for (const [metric, value] of Object.entries(trial?.metrics ?? {})) {
      if (!isFiniteNumber(value)) continue;
      if (!(metric in max) || value > max[metric]) max[metric] = value;
    }
  }
  return max;
}

/**
 * Diagnostic same-round absolute SLO comparison. Load-sensitive metrics in the
 * closed deferrable set (wall-clock metrics and lane occupancy counts) are
 * recorded for diagnosis only and never fail or pass the candidate on their
 * own; the paired decision is the final judge for them. Non-deferrable metrics
 * (zero-tolerance counters and any unknown metric) still block when the
 * candidate exceeds their ceiling. Missing, negative, or non-finite values and
 * invalid thresholds fail closed.
 */
export function evaluateAbsoluteSlo({ candidateMax, baseMax, thresholds }) {
  const failures = [];
  const diagnostics = [];
  if (!thresholds || typeof thresholds !== 'object') {
    return { pass: false, failures: [{ metric: 'budgets', reason: 'missingThresholds' }], diagnostics };
  }
  for (const metric of Object.keys(thresholds).sort()) {
    const threshold = thresholds[metric];
    if (!isFiniteNumber(threshold) || threshold < 0) {
      failures.push({ metric, reason: 'invalidThreshold', threshold });
      continue;
    }
    const candidate = candidateMax?.[metric];
    const base = baseMax?.[metric];
    if (!isFiniteNumber(candidate) || !isFiniteNumber(base)) {
      failures.push({
        metric,
        reason: !isFiniteNumber(candidate) ? 'missingCandidateValue' : 'missingBaseValue',
        threshold,
      });
      continue;
    }
    if (candidate < 0 || base < 0) {
      failures.push({
        metric,
        reason: candidate < 0 ? 'invalidCandidateValue' : 'invalidBaseValue',
        candidate,
        base,
        threshold,
      });
      continue;
    }
    const deferrable = DEFERRABLE_SET.has(metric);
    const candidateOver = candidate > threshold;
    const baseOver = base > threshold;
    const classification = candidateOver
      ? baseOver
        ? 'both-over-threshold'
        : 'candidate-over-base-within'
      : baseOver
        ? 'base-over-candidate-within'
        : 'both-within-threshold';
    diagnostics.push({
      metric,
      candidate,
      base,
      threshold,
      deferrable,
      candidateOver,
      baseOver,
      classification,
    });
    if (!deferrable && candidateOver) {
      failures.push({
        metric,
        candidate,
        base,
        threshold,
        reason: 'non-deferrable-over-threshold',
      });
    }
  }
  return { pass: failures.length === 0, failures, diagnostics };
}

function bootstrapMedianCi(logRatios, seed = PAIRING_BOOTSTRAP_SEED) {
  const k = logRatios.length;
  let state = seed >>> 0;
  const medians = new Array(PAIRING_BOOTSTRAP_RESAMPLES);
  for (let b = 0; b < PAIRING_BOOTSTRAP_RESAMPLES; b += 1) {
    const sample = new Array(k);
    for (let i = 0; i < k; i += 1) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      sample[i] = logRatios[state % k];
    }
    medians[b] = median(sample);
  }
  medians.sort((a, b) => a - b);
  const lower = percentile(medians, 0.025);
  const upper = percentile(medians, 0.975);
  return { lowerRatio: Math.exp(lower), upperRatio: Math.exp(upper) };
}

function signedMedian(values, signs) {
  const signed = new Array(values.length);
  for (let i = 0; i < values.length; i += 1) signed[i] = signs[i] * values[i];
  return median(signed);
}

function metricMinAbsoluteDelta(metric, threshold) {
  const floor = LANE_SET.has(metric) ? PAIRING_LANE_MIN_ABSOLUTE_DELTA : PAIRING_MIN_ABSOLUTE_DELTA_MS;
  return Math.max(floor, threshold * PAIRING_MIN_ABSOLUTE_DELTA_FRACTION);
}

/**
 * Run the pre-registered paired test.
 * @param {{
 *   pairs: Array<{ base: Record<string, number>, candidate: Record<string, number> }>,
 *   thresholds: Record<string, number>,
 * }} input
 */
export function computePairingDecision({ pairs, thresholds }) {
  if (!Array.isArray(pairs) || pairs.length === 0) {
    return { ok: false, failures: ['paired trials are missing'], regression: false };
  }
  const k = pairs.length;
  const failures = [];
  if (!thresholds || typeof thresholds !== 'object') {
    return { ok: false, failures: ['paired thresholds are missing'], regression: false };
  }
  for (let i = 0; i < k; i += 1) {
    const base = pairs[i]?.base ?? {};
    const candidate = pairs[i]?.candidate ?? {};
    for (const metric of PAIRING_DEFERRABLE_METRICS) {
      const baseValue = base[metric];
      const candidateValue = candidate[metric];
      if (LANE_SET.has(metric)) {
        if (!isFiniteNumber(baseValue) || baseValue < 0) {
          failures.push(`pair ${i + 1} base metric ${metric} must be non-negative finite (got ${baseValue})`);
        }
        if (!isFiniteNumber(candidateValue) || candidateValue < 0) {
          failures.push(`pair ${i + 1} candidate metric ${metric} must be non-negative finite (got ${candidateValue})`);
        }
      } else {
        if (!isFiniteNumber(baseValue) || baseValue <= 0) {
          failures.push(`pair ${i + 1} base metric ${metric} must be positive finite (got ${baseValue})`);
        }
        if (!isFiniteNumber(candidateValue) || candidateValue <= 0) {
          failures.push(`pair ${i + 1} candidate metric ${metric} must be positive finite (got ${candidateValue})`);
        }
      }
    }
  }
  for (const metric of PAIRING_DEFERRABLE_METRICS) {
    const threshold = thresholds[metric];
    if (!isFiniteNumber(threshold) || threshold <= 0) {
      failures.push(`threshold for ${metric} must be a positive finite number`);
    }
  }
  if (failures.length > 0) return { ok: false, failures, regression: false };

  const logRatios = {};
  const deltas = {};
  const minDeltaByMetric = {};
  for (const metric of PAIRING_DEFERRABLE_METRICS) {
    logRatios[metric] = new Array(k);
    deltas[metric] = new Array(k);
    const lane = LANE_SET.has(metric);
    for (let i = 0; i < k; i += 1) {
      const baseValue = pairs[i].base[metric];
      const candidateValue = pairs[i].candidate[metric];
      logRatios[metric][i] = lane
        ? Math.log1p(candidateValue) - Math.log1p(baseValue)
        : Math.log(candidateValue / baseValue);
      deltas[metric][i] = candidateValue - baseValue;
    }
    minDeltaByMetric[metric] = metricMinAbsoluteDelta(metric, thresholds[metric]);
  }

  const compositeLogs = new Array(k);
  for (let i = 0; i < k; i += 1) {
    compositeLogs[i] = median(WALL_CLOCK_METRICS.map((metric) => logRatios[metric][i]));
  }

  const metrics = {};
  const centeredLogRatios = {};
  const centeredSumSquares = {};
  let decisiveMetric = null;
  let observedMetricEffect = -Infinity;
  let fallbackMetric = null;
  let fallbackMetricEffect = -Infinity;
  for (const metric of PAIRING_DEFERRABLE_METRICS) {
    const centered = logRatios[metric].map((value, index) => value - compositeLogs[index]);
    centeredLogRatios[metric] = centered;
    let centeredSum = 0;
    let sumSquares = 0;
    for (let i = 0; i < k; i += 1) {
      centeredSum += centered[i];
      sumSquares += centered[i] * centered[i];
    }
    centeredSumSquares[metric] = sumSquares;
    const effect = studentizedEffect(centeredSum, sumSquares, k);
    const meanLogRatio = mean(logRatios[metric]);
    const centeredMeanLogRatio = centeredSum / k;
    const medianLogRatio = median(logRatios[metric]);
    const centeredMedianLogRatio = median(centered);
    const medianDeltaMs = median(deltas[metric]);
    const medianRatio = Math.exp(medianLogRatio);
    const centeredMedianRatio = Math.exp(centeredMedianLogRatio);
    const positivePairs = logRatios[metric].filter((value) => value > 0).length;
    const practical =
      medianRatio >= PAIRING_PRACTICAL_RATIO &&
      medianDeltaMs >= minDeltaByMetric[metric] &&
      centeredMedianRatio >= PAIRING_CENTERED_PRACTICAL_RATIO;
    metrics[metric] = {
      meanLogRatio,
      centeredMeanLogRatio,
      medianLogRatio,
      centeredMedianLogRatio,
      medianRatio,
      centeredMedianRatio,
      medianDeltaMs,
      effect,
      eligible: positivePairs === k && practical,
    };
    if (effect > fallbackMetricEffect) {
      fallbackMetric = metric;
      fallbackMetricEffect = effect;
    }
    // Diagnostic ranking ignores metrics whose raw log ratios are all exactly
    // zero: zero-dispersion noise can otherwise turn an unchanged metric into
    // a degenerate sentinel t-statistic whenever the composite drifts.
    if (logRatios[metric].every((value) => value === 0)) continue;
    if (effect > observedMetricEffect) {
      decisiveMetric = metric;
      observedMetricEffect = effect;
    }
  }
  if (decisiveMetric === null) {
    decisiveMetric = fallbackMetric;
    observedMetricEffect = fallbackMetricEffect;
  }
  const compositeSum = compositeLogs.reduce((sum, value) => sum + value, 0);
  let compositeSumSquares = 0;
  for (const value of compositeLogs) compositeSumSquares += value * value;
  const compositeMeanLogRatio = compositeSum / k;
  const compositeMedianLogRatio = median(compositeLogs);
  const compositeEffect = studentizedEffect(compositeSum, compositeSumSquares, k);
  const compositePositivePairs = compositeLogs.filter((value) => value > 0).length;
  const composite = {
    meanLogRatio: compositeMeanLogRatio,
    medianLogRatio: compositeMedianLogRatio,
    medianRatio: Math.exp(compositeMedianLogRatio),
    effect: compositeEffect,
    positivePairs: compositePositivePairs,
    eligible: compositePositivePairs === k && Math.exp(compositeMedianLogRatio) >= PAIRING_COMPOSITE_PRACTICAL_RATIO,
  };
  const diagnosticComposite = compositeEffect > observedMetricEffect;
  const maxEffect = diagnosticComposite ? compositeEffect : observedMetricEffect;
  const diagnosticMetric = diagnosticComposite ? PAIRING_COMPOSITE_DECISIVE_METRIC : decisiveMetric;

  // Gated max-T: a candidate metric/composite contributes only when it is
  // consistent and practically significant in the signed world. Eligibility
  // is recomputed for every sign pattern so the sign-flip permutation stays
  // exact for the adaptive family and controls FWER across all metrics.
  const evaluateGated = (signs) => {
    let best = null;
    for (const metric of PAIRING_DEFERRABLE_METRICS) {
      const logs = logRatios[metric];
      let allPositive = true;
      for (let i = 0; i < k; i += 1) {
        if (!(signs[i] * logs[i] > 0)) {
          allPositive = false;
          break;
        }
      }
      if (!allPositive) continue;
      if (!(Math.exp(signedMedian(logs, signs)) >= PAIRING_PRACTICAL_RATIO)) continue;
      const centered = centeredLogRatios[metric];
      if (!(Math.exp(signedMedian(centered, signs)) >= PAIRING_CENTERED_PRACTICAL_RATIO)) continue;
      if (!(signedMedian(deltas[metric], signs) >= minDeltaByMetric[metric])) continue;
      let sum = 0;
      for (let i = 0; i < k; i += 1) sum += signs[i] * centered[i];
      const stat = studentizedEffect(sum, centeredSumSquares[metric], k);
      if (best === null || stat > best.effect) best = { metric, kind: 'metric', effect: stat };
    }
    let compositeAllPositive = true;
    for (let i = 0; i < k; i += 1) {
      if (!(signs[i] * compositeLogs[i] > 0)) {
        compositeAllPositive = false;
        break;
      }
    }
    if (compositeAllPositive && Math.exp(signedMedian(compositeLogs, signs)) >= PAIRING_COMPOSITE_PRACTICAL_RATIO) {
      let sum = 0;
      for (let i = 0; i < k; i += 1) sum += signs[i] * compositeLogs[i];
      const stat = studentizedEffect(sum, compositeSumSquares, k);
      if (best === null || stat > best.effect) {
        best = { metric: PAIRING_COMPOSITE_DECISIVE_METRIC, kind: 'composite', effect: stat };
      }
    }
    return best;
  };

  const positives = new Array(k).fill(1);
  const observedGated = evaluateGated(positives);
  const permutationPatterns = 1 << k;
  let permutationCount;
  if (observedGated === null) {
    permutationCount = permutationPatterns;
  } else {
    permutationCount = 0;
    const signs = new Array(k);
    for (let mask = 0; mask < permutationPatterns; mask += 1) {
      for (let i = 0; i < k; i += 1) signs[i] = mask & (1 << i) ? -1 : 1;
      const gated = evaluateGated(signs);
      if (gated !== null && gated.effect >= observedGated.effect - 1e-12) permutationCount += 1;
    }
  }
  const pValue = permutationCount / permutationPatterns;
  const regression = observedGated !== null && pValue <= PAIRING_ALPHA;

  const decisive = observedGated ? observedGated.metric : diagnosticMetric;
  const compositeDecisive = decisive === PAIRING_COMPOSITE_DECISIVE_METRIC;
  let medianRatio;
  let medianDeltaMs = null;
  let centeredMedianRatio = null;
  let positivePairs;
  let practicalPass;
  let practicalThreshold;
  let decisiveLogs;
  if (compositeDecisive) {
    medianRatio = composite.medianRatio;
    positivePairs = composite.positivePairs;
    practicalPass = medianRatio >= PAIRING_COMPOSITE_PRACTICAL_RATIO;
    practicalThreshold = {
      ratio: PAIRING_COMPOSITE_PRACTICAL_RATIO,
      centeredRatio: null,
      minAbsoluteDeltaMs: null,
      pass: practicalPass,
    };
    decisiveLogs = compositeLogs;
  } else {
    const decisiveMetrics = metrics[decisive];
    medianRatio = decisiveMetrics.medianRatio;
    centeredMedianRatio = decisiveMetrics.centeredMedianRatio;
    medianDeltaMs = decisiveMetrics.medianDeltaMs;
    positivePairs = logRatios[decisive].filter((value) => value > 0).length;
    const minimumDeltaMs = minDeltaByMetric[decisive];
    practicalPass =
      medianRatio >= PAIRING_PRACTICAL_RATIO &&
      medianDeltaMs >= minimumDeltaMs &&
      centeredMedianRatio >= PAIRING_CENTERED_PRACTICAL_RATIO;
    practicalThreshold = {
      ratio: PAIRING_PRACTICAL_RATIO,
      centeredRatio: PAIRING_CENTERED_PRACTICAL_RATIO,
      minAbsoluteDeltaMs: minimumDeltaMs,
      pass: practicalPass,
    };
    decisiveLogs = logRatios[decisive];
  }
  const consistency = { positivePairs, requiredPairs: k, pass: positivePairs === k };
  const ci95 = bootstrapMedianCi(decisiveLogs);

  return {
    ok: true,
    failures: [],
    k,
    alpha: PAIRING_ALPHA,
    oneSided: 'candidate-slower',
    permutationPatterns,
    permutationCount,
    pValue,
    decisiveMetric: decisive,
    decisiveKind: compositeDecisive ? 'composite' : 'metric',
    observedEffect: observedGated ? observedGated.effect : null,
    maxEffect,
    meanLogRatio: compositeDecisive ? compositeMeanLogRatio : metrics[decisive].meanLogRatio,
    medianLogRatio: compositeDecisive ? compositeMedianLogRatio : metrics[decisive].medianLogRatio,
    medianRatio,
    medianDeltaMs,
    centeredMedianRatio,
    consistency,
    practicalThreshold,
    ci95: { statistic: 'median-ratio-bootstrap-percentile', seed: PAIRING_BOOTSTRAP_SEED, ...ci95 },
    regression,
    composite,
    metrics,
  };
}
