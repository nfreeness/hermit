import type { PlanUsageErrorCode, PlanUsageSnapshot } from '@hermit/protocol';
import type { PlanUsageData } from './normalize.js';
import { probePlanUsage } from './probe.js';

/**
 * A current quota snapshot, not a historical aggregate. The service keeps one
 * in-memory answer, coalesces every concurrent request into one probe, and
 * never lets a late probe overwrite a newer generation.
 */

const ENTRY_TTL_MS = 30_000;
/** API/3P accounts do not change plan data often; still short enough to notice a login switch. */
const API_MODE_TTL_MS = 3 * 60_000;
const FAILURE_BACKOFF_MS = 60_000;
/** Coalesce adjacent force clicks without making a retry feel ignored. */
const FORCE_MIN_INTERVAL_MS = 1_500;
/** Cap sustained force traffic; a human retry stays well inside the budget. */
const FORCE_WINDOW_MS = 60_000;
const FORCE_MAX_PER_WINDOW = 6;
const FIRST_PROBE_TIMEOUT_MS = 15_000;
const PROBE_TIMEOUT_MS = 8_000;

type ProbeRunner = (options: { timeoutMs: number }) => Promise<PlanUsageData>;

export interface PlanUsageServiceOptions {
  probe?: ProbeRunner;
  now?: () => number;
  entryTtlMs?: number;
  apiModeTtlMs?: number;
  failureBackoffMs?: number;
  forceMinIntervalMs?: number;
  forceWindowMs?: number;
  forceMaxPerWindow?: number;
  firstProbeTimeoutMs?: number;
  probeTimeoutMs?: number;
}

export interface PlanUsageService {
  get: (options?: { force?: boolean }) => Promise<PlanUsageSnapshot>;
}

function errorSnapshot(code: PlanUsageErrorCode, at: string, fromCache = false): PlanUsageSnapshot {
  return {
    fetchedAt: at,
    dataAt: at,
    source: 'probe',
    fromCache,
    mode: 'unknown',
    subscriptionType: null,
    available: false,
    rows: [],
    extraUsage: null,
    errorCode: code,
  };
}

function isErrorCode(value: unknown): value is PlanUsageErrorCode {
  return (
    value === 'unavailable' ||
    value === 'timeout' ||
    value === 'unsupported' ||
    value === 'auth' ||
    value === 'malformed'
  );
}

function errorCodeOf(error: unknown): PlanUsageErrorCode {
  const value = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  return isErrorCode(value) ? value : 'unavailable';
}

function toSnapshot(data: PlanUsageData, at: string): PlanUsageSnapshot {
  // `unknown` is a successful answer ("no positive evidence either way"), not
  // a failed read; only a subscription whose quota could not be fetched is an
  // error snapshot.
  const errorCode = data.mode === 'subscription' && !data.available ? 'unavailable' : undefined;
  return {
    fetchedAt: at,
    dataAt: at,
    source: 'probe',
    fromCache: false,
    mode: data.mode,
    subscriptionType: data.subscriptionType,
    available: data.available,
    rows: data.rows,
    extraUsage: data.extraUsage,
    ...(errorCode ? { errorCode } : {}),
  };
}

export function createPlanUsageService(options: PlanUsageServiceOptions = {}): PlanUsageService {
  const probe: ProbeRunner = options.probe ?? (({ timeoutMs }) => probePlanUsage({ timeoutMs }));
  const now = options.now ?? Date.now;
  const entryTtlMs = options.entryTtlMs ?? ENTRY_TTL_MS;
  const apiModeTtlMs = options.apiModeTtlMs ?? API_MODE_TTL_MS;
  const failureBackoffMs = options.failureBackoffMs ?? FAILURE_BACKOFF_MS;
  const forceMinIntervalMs = options.forceMinIntervalMs ?? FORCE_MIN_INTERVAL_MS;
  const forceWindowMs = options.forceWindowMs ?? FORCE_WINDOW_MS;
  const forceMaxPerWindow = options.forceMaxPerWindow ?? FORCE_MAX_PER_WINDOW;
  const firstProbeTimeoutMs = options.firstProbeTimeoutMs ?? FIRST_PROBE_TIMEOUT_MS;
  const probeTimeoutMs = options.probeTimeoutMs ?? PROBE_TIMEOUT_MS;

  let snapshot: PlanUsageSnapshot | null = null;
  let refresh: Promise<PlanUsageSnapshot> | null = null;
  let generation = 0;
  let lastAttemptAt = 0;
  let failureUntil = 0;
  let lastErrorCode: PlanUsageErrorCode = 'unavailable';
  let hasProbed = false;
  let forceAttempts: number[] = [];

  const fresh = (value: PlanUsageSnapshot, at: number): boolean => {
    const dataAt = Date.parse(value.dataAt);
    if (!Number.isFinite(dataAt)) return false;
    const ttl = value.mode === 'api' ? apiModeTtlMs : entryTtlMs;
    return at - dataAt < ttl;
  };

  const get = async (request: { force?: boolean } = {}): Promise<PlanUsageSnapshot> => {
    const at = now();
    const responseAt = new Date(at).toISOString();
    const force = request.force === true;

    // One probe at a time. A forced refresh joins the probe already running
    // instead of starting a second CLI process.
    if (refresh) return refresh;

    if (!force && snapshot && fresh(snapshot, at)) {
      return { ...snapshot, fromCache: true, fetchedAt: responseAt };
    }

    if (!force && at < failureUntil) {
      if (snapshot) {
        return {
          ...snapshot,
          fromCache: true,
          fetchedAt: responseAt,
          errorCode: snapshot.errorCode ?? 'unavailable',
        };
      }
      return errorSnapshot(lastErrorCode, responseAt, true);
    }

    // The button is disabled while a request is in flight, but a paired device
    // or a script can still hammer force. Keep one probe per short interval,
    // no matter whether the previous probe came from an entry or a force, and
    // even when that probe failed and left no snapshot to return.
    if (force && at - lastAttemptAt < forceMinIntervalMs) {
      if (snapshot) {
        return { ...snapshot, fromCache: true, fetchedAt: responseAt };
      }
      return errorSnapshot(lastErrorCode, responseAt, true);
    }

    if (force) {
      // A rate limit, not a longer click cooldown: a user retrying a failure
      // still gets a probe, while a script or a second device cannot spawn a
      // CLI every couple of seconds for a minute.
      forceAttempts = forceAttempts.filter((time) => at - time < forceWindowMs);
      if (forceAttempts.length >= forceMaxPerWindow) {
        if (snapshot) {
          return { ...snapshot, fromCache: true, fetchedAt: responseAt };
        }
        return errorSnapshot(lastErrorCode, responseAt, true);
      }
      forceAttempts.push(at);
    }

    const thisGeneration = ++generation;
    const timeoutMs = hasProbed ? probeTimeoutMs : firstProbeTimeoutMs;

    const run = async (): Promise<PlanUsageSnapshot> => {
      try {
        const data = await probe({ timeoutMs });
        const finishedAt = now();
        const next = toSnapshot(data, new Date(finishedAt).toISOString());
        if (thisGeneration === generation) {
          snapshot = next;
          failureUntil = 0;
        }
        return next;
      } catch (error) {
        const code = errorCodeOf(error);
        lastErrorCode = code;
        failureUntil = now() + failureBackoffMs;
        if (snapshot && thisGeneration === generation) {
          snapshot = { ...snapshot, errorCode: code };
          return { ...snapshot, fromCache: true };
        }
        return errorSnapshot(code, new Date(now()).toISOString());
      } finally {
        refresh = null;
        lastAttemptAt = now();
        hasProbed = true;
      }
    };

    const promise = run();
    refresh = promise;
    return promise;
  };

  return { get };
}

const defaultService = createPlanUsageService();

export function getPlanUsage(options?: { force?: boolean }): Promise<PlanUsageSnapshot> {
  return defaultService.get(options);
}
