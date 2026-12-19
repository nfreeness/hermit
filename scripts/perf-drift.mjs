/**
 * Steady-window drift estimator shared by the ledger gate, desktop gate and
 * early-stop guard. Sample buckets are reduced to their median before fitting
 * an ordinary least-squares slope, so a single spike cannot fake a leak and
 * one odd bucket cannot move the baseline.
 */

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * @param {{atMs: number, value: number}[]} points
 * @param {{
 *   startAtMs: number,
 *   endAtMs: number,
 *   warmupHours?: number,
 *   minWindowHours?: number,
 *   bucketMinutes?: number,
 *   zeroDrift?: {baselineBuckets?: number, confirmBuckets?: number, epsilon?: number},
 * }} config
 */
export function computeSteadyTrend(points, config) {
  const {
    startAtMs,
    endAtMs,
    warmupHours = 2,
    minWindowHours = 4,
    bucketMinutes = 5,
    zeroDrift: { baselineBuckets = 5, confirmBuckets = 3, epsilon = 0 } = {},
  } = config ?? {};
  if (!Number.isFinite(startAtMs) || !Number.isFinite(endAtMs)) return null;
  const hourMs = 3_600_000;
  const windowStartAtMs = startAtMs + warmupHours * hourMs;
  const windowMs = endAtMs - windowStartAtMs;
  if (!(windowMs >= minWindowHours * hourMs)) return null;
  const windowHours = windowMs / hourMs;
  const bucketMs = bucketMinutes * 60_000;
  const windowPoints = (points ?? [])
    .filter(
      (point) =>
        point &&
        Number.isFinite(point.atMs) &&
        Number.isFinite(point.value) &&
        point.atMs >= windowStartAtMs &&
        point.atMs <= endAtMs,
    )
    .sort((a, b) => a.atMs - b.atMs);
  if (windowPoints.length < 2) return null;
  const buckets = new Map();
  for (const point of windowPoints) {
    const idx = Math.floor((point.atMs - windowStartAtMs) / bucketMs);
    let list = buckets.get(idx);
    if (!list) {
      list = [];
      buckets.set(idx, list);
    }
    list.push(point.value);
  }
  const indices = [...buckets.keys()].sort((a, b) => a - b);
  if (indices.length < 4) return null;
  const medians = indices.map((idx) => median(buckets.get(idx)));
  const xs = indices.map((idx) => ((idx + 0.5) * bucketMinutes) / 60);
  const ys = medians;
  const meanX = xs.reduce((sum, value) => sum + value, 0) / xs.length;
  const meanY = ys.reduce((sum, value) => sum + value, 0) / ys.length;
  let numerator = 0;
  let denominator = 0;
  for (let index = 0; index < xs.length; index += 1) {
    numerator += (xs[index] - meanX) * (ys[index] - meanY);
    denominator += (xs[index] - meanX) ** 2;
  }
  const slopePerHour = denominator > 0 ? numerator / denominator : 0;
  const zero = {
    baseline: null,
    baselineBuckets,
    confirmBuckets,
    epsilon,
    maxRisingRun: 0,
    sustained: false,
    sustainedStartAt: null,
    sustainedEndAt: null,
    sustainedLift: 0,
    sustainedDriftPerHour: 0,
  };
  if (indices.length >= baselineBuckets) {
    const baseline = median(medians.slice(0, baselineBuckets));
    let run = 0;
    let runStart = null;
    let runMax = -Infinity;
    let firstSustain = null;
    for (let index = 0; index < indices.length; index += 1) {
      const value = medians[index];
      const adjacent = index > 0 && indices[index] === indices[index - 1] + 1;
      if (!adjacent) {
        run = 0;
        runStart = null;
        runMax = -Infinity;
      }
      if (value > baseline + epsilon) {
        if (run === 0) runStart = indices[index];
        run += 1;
        if (value > runMax) runMax = value;
        if (run > zero.maxRisingRun) zero.maxRisingRun = run;
        if (!firstSustain && run >= confirmBuckets) {
          firstSustain = { start: runStart, end: indices[index], max: runMax };
        }
      } else {
        run = 0;
        runStart = null;
        runMax = -Infinity;
      }
    }
    if (firstSustain) {
      zero.sustained = true;
      zero.sustainedStartAt = new Date(windowStartAtMs + firstSustain.start * bucketMs).toISOString();
      zero.sustainedEndAt = new Date(windowStartAtMs + (firstSustain.end + 1) * bucketMs).toISOString();
      zero.sustainedLift = firstSustain.max - baseline;
      zero.sustainedDriftPerHour = Math.max(slopePerHour, zero.sustainedLift / windowHours);
    }
    zero.baseline = baseline;
  }
  return {
    method: 'median-bucket-ols',
    warmupHours,
    bucketMinutes,
    windowStartAt: new Date(windowStartAtMs).toISOString(),
    windowEndAt: new Date(endAtMs).toISOString(),
    windowHours,
    sampleCount: windowPoints.length,
    bucketCount: indices.length,
    slopePerHour,
    zeroDrift: zero,
    sustainedDriftPerHour: zero.sustainedDriftPerHour,
    first: windowPoints[0].value,
    last: windowPoints[windowPoints.length - 1].value,
  };
}

/**
 * Drift rate compared against a budget ceiling: a zero ceiling uses the
 * sustained-bucket rule (consecutive buckets lifted above baseline), a positive
 * ceiling uses the fitted slope (lower values at the end are not a leak).
 */
export function driftRateForBudget(trend, allowedPerHour) {
  if (!trend) return 0;
  return allowedPerHour === 0 ? (trend.sustainedDriftPerHour ?? 0) : Math.max(0, trend.slopePerHour ?? 0);
}
