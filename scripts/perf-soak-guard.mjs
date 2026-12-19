/**
 * Early-stop state machine for the ledger and desktop soak runs.
 *
 * A hard signal stops immediately. Absolute ceilings require consecutive new
 * samples over their ceiling; drift ceilings only advance on scheduled
 * cumulative-window evaluations and stop after consecutive violating
 * evaluations. Re-polling the same sample never advances a counter.
 */
import { driftRateForBudget } from './perf-drift.mjs';

export function createGuardState() {
  return {
    lastSampleKey: null,
    absolute: {},
    drift: {},
  };
}

function cloneState(state) {
  const source = state ?? createGuardState();
  return {
    lastSampleKey: source.lastSampleKey ?? null,
    absolute: { ...(source.absolute ?? {}) },
    drift: { ...(source.drift ?? {}) },
  };
}

/**
 * Highest minimum across every contiguous window of `window` samples.
 * Windows containing a missing or non-finite value are skipped; fewer than one
 * valid window yields null. This matches the "consecutive new samples over the
 * ceiling" early-stop rule for final absolute checks.
 */
export function sustainedPeak(values, window = 3) {
  if (!Array.isArray(values)) return null;
  if (!Number.isInteger(window) || window < 1) return null;
  if (values.length < window) return null;
  let peak = null;
  for (let start = 0; start + window <= values.length; start += 1) {
    let minimum = Infinity;
    let valid = true;
    for (let offset = 0; offset < window; offset += 1) {
      const value = values[start + offset];
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        valid = false;
        break;
      }
      if (value < minimum) minimum = value;
    }
    if (!valid) continue;
    if (peak === null || minimum > peak) peak = minimum;
  }
  return peak;
}

export function driftEvaluationDue(lastEvaluateAtMs, nowMs, evaluateMs) {
  if (!Number.isFinite(nowMs)) return false;
  if (!Number.isFinite(lastEvaluateAtMs)) return true;
  return nowMs - lastEvaluateAtMs >= evaluateMs;
}

/**
 * @param {ReturnType<typeof createGuardState>} state
 * @param {{
 *   nowMs?: number,
 *   sampleKey?: string | number | null,
 *   sampleAtMs?: number,
 *   elapsedMs?: number,
 *   hard?: Array<{reason: string, detail?: unknown}>,
 *   absoluteValues?: Record<string, number | null> | null,
 *   absoluteAllowed?: Record<string, number>,
 *   driftTrends?: Record<string, import('./perf-drift.mjs').SteadyTrend | null> | null,
 *   driftAllowed?: Record<string, number>,
 *   config?: {
 *     absoluteConsecutiveSamples?: number,
 *     driftEvaluateMs?: number,
 *     driftConfirmEvaluations?: number,
 *   },
 * }} input
 */
export function updateGuard(state, input = {}) {
  const next = cloneState(state);
  const {
    nowMs,
    sampleKey,
    sampleAtMs,
    elapsedMs,
    hard,
    absoluteValues,
    absoluteAllowed,
    driftTrends,
    driftAllowed,
    config = {},
  } = input;
  const { absoluteConsecutiveSamples = 3, driftConfirmEvaluations = 3 } = config;

  // Hard signals have priority and are idempotent for a repeated sample key.
  if (Array.isArray(hard) && hard.length > 0) {
    const first = hard[0] ?? {};
    return {
      state: next,
      stop: {
        kind: 'hard',
        reason: first.reason ?? 'hardFailure',
        ...(first.detail === undefined ? {} : { detail: first.detail }),
        ...(Number.isFinite(sampleAtMs) ? { atMs: sampleAtMs } : Number.isFinite(nowMs) ? { atMs: nowMs } : {}),
        ...(Number.isFinite(elapsedMs) ? { elapsedMs } : {}),
        ...(sampleKey === undefined || sampleKey === null ? {} : { sampleKey }),
      },
    };
  }

  // The same already-processed sample never advances absolute or drift state.
  if (sampleKey !== undefined && sampleKey !== null && sampleKey === next.lastSampleKey) {
    return { state: next, stop: null };
  }
  if (sampleKey !== undefined && sampleKey !== null) next.lastSampleKey = sampleKey;

  if (absoluteValues && absoluteAllowed) {
    for (const [metric, allowed] of Object.entries(absoluteAllowed)) {
      if (typeof allowed !== 'number' || !Number.isFinite(allowed)) continue;
      const raw = absoluteValues[metric];
      if (typeof raw !== 'number' || !Number.isFinite(raw)) continue;
      const previous = next.absolute[metric] ?? { count: 0, sinceMs: null };
      if (raw > allowed) {
        const count = previous.count + 1;
        next.absolute[metric] = {
          count,
          sinceMs: previous.sinceMs ?? (Number.isFinite(sampleAtMs) ? sampleAtMs : (nowMs ?? null)),
          actual: raw,
          allowed,
        };
        if (count >= absoluteConsecutiveSamples) {
          return {
            state: next,
            stop: {
              kind: 'absolute-sustained',
              reason: `${metric} 连续 ${count} 个样本超过上限`,
              metric,
              actual: raw,
              allowed,
              ...(Number.isFinite(sampleAtMs) ? { atMs: sampleAtMs } : Number.isFinite(nowMs) ? { atMs: nowMs } : {}),
              ...(Number.isFinite(elapsedMs) ? { elapsedMs } : {}),
              ...(sampleKey === undefined || sampleKey === null ? {} : { sampleKey }),
            },
          };
        }
      } else {
        next.absolute[metric] = { count: 0, sinceMs: null, actual: raw, allowed };
      }
    }
  }

  if (driftTrends && driftAllowed) {
    for (const [metric, allowed] of Object.entries(driftAllowed)) {
      if (typeof allowed !== 'number' || !Number.isFinite(allowed)) continue;
      const trend = driftTrends[metric];
      // No cumulative window yet (or evaluation not due): keep counters as-is.
      if (!trend) continue;
      const rate = driftRateForBudget(trend, allowed);
      const previous = next.drift[metric] ?? { count: 0 };
      if (rate > allowed) {
        const count = previous.count + 1;
        next.drift[metric] = { count, lastRate: rate, allowed, evaluatedAtMs: nowMs ?? null };
        if (count >= driftConfirmEvaluations) {
          return {
            state: next,
            stop: {
              kind: 'drift-sustained',
              reason: `${metric} 连续 ${count} 次累计窗口评估超过上限`,
              metric,
              actual: rate,
              allowed,
              ...(Number.isFinite(nowMs) ? { atMs: nowMs } : {}),
              ...(Number.isFinite(elapsedMs) ? { elapsedMs } : {}),
            },
          };
        }
      } else {
        next.drift[metric] = { count: 0, lastRate: rate, allowed, evaluatedAtMs: nowMs ?? null };
      }
    }
  }

  return { state: next, stop: null };
}

/** Soak duration gate: early stops always fail; smoke passes without full hours. */
export function soakDurationSatisfied({ mode, soakSmoke = false, soak } = {}) {
  if (soak?.stoppedEarly === true) return false;
  if (mode !== 'soak') return true;
  return soakSmoke === true || soak?.smoke === true || soak?.completed === true;
}

/** Unified report pass predicate for normal, smoke and early-stopped runs. */
export function soakPasses({ mode, soak, checks, budgetsPass, pageErrors = [] } = {}) {
  const stoppedEarly = soak?.stoppedEarly === true;
  const durationOk = !stoppedEarly && (mode !== 'soak' || soak?.smoke === true || soak?.completed === true);
  const earlyStopClean = !stoppedEarly && checks?.earlyStopClean !== false;
  return (
    durationOk &&
    earlyStopClean &&
    checks?.observerReady === true &&
    checks?.clientRssMeasured === true &&
    budgetsPass === true &&
    (pageErrors?.length ?? 0) === 0
  );
}
