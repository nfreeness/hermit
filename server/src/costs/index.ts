/**
 * Cost service façade (main thread).
 *
 * The indexer worker owns the ledger's only write connection; summary queries
 * run in the cost worker lane against a lazy read-only connection. The main
 * thread keeps only a versioned in-memory snapshot cache: a request never
 * opens SQLite, reads config from disk or parses a transcript.
 */
import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import type {
  CostCoverage,
  CostPeriodKind,
  CostSessionSort,
  CostSortOrder,
  CostSourceInfo,
  CostStatus,
  CostSummary,
} from '@hermit/protocol';
import { getConfigCommitRevision, loadConfig, STATE_DIR } from '../config.js';
import { createLogger } from '../logging/index.js';
import { dayKey, SERVER_TIME_ZONE, resolveTimeZone } from '../time.js';
import { makePeriod, periodBounds, summarizeAggregates } from './aggregate.js';
import { ensureCostsDirAsync, SCHEMA_VERSION } from './store/schema.js';
import type { IndexerToMain, MainToIndexer } from './store/ipc.js';
import { getPricingFingerprint, refreshPricing, startPricingWatch, stopPricingWatch } from './pricing.js';
import type { CostQueryRequest, CostQueryResponse } from './query-worker.js';
import { SOURCES } from './sources/index.js';
import { getLayoutVersion } from '../read-model/model.js';
import { parseWorkerResourceLimits, queryCostSummaryInPool } from './worker-pool.js';
import { recordCostQueryStats } from './query-stats.js';
import { errorMessage } from '../coded-error.js';
import { canWritePersistentState } from '../supervisor/writer-gate.js';

/**
 * The old per-file JSON cache is gone; writers remove it once on activation
 * so an upgrade does not leave ~30 MB of unread files behind. Read-only
 * (trial / not yet granted) processes never mutate the state dir.
 */
export function cleanupLegacyCostsCache(): void {
  if (!canWritePersistentState()) return;
  try {
    const legacy = path.join(STATE_DIR, 'costs-cache');
    if (existsSync(legacy)) rmSync(legacy, { recursive: true, force: true });
  } catch {
    /* a read-only state dir is not a reason to fail */
  }
}

export interface CostQuery {
  kind: CostPeriodKind;
  customStart?: string;
  customEnd?: string;
  projectPath?: string;
  /** Runtime id; only that source's sessions are summarized. */
  source?: string;
  /** Day boundary; only the server zone and UTC have materialized rollups. */
  timeZone?: string;
  force?: boolean;
  limit?: number;
  offset?: number;
  sessionSort?: CostSessionSort;
  sessionOrder?: CostSortOrder;
}

/** Raised when no cached snapshot exists and the cost lane could not answer. */
export class CostSummaryUnavailableError extends Error {
  readonly code = 'costs_summary_unavailable';
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'CostSummaryUnavailableError';
  }
}

const START_TIMEOUT_MS = 10_000;
const FORCE_WAIT_MS = 5_000;
const FORCE_QUERY_TIMEOUT_MS = 5_000;
const FAILURE_RETRY_MS = 1_000;
const NOW_BUCKET_MS = 60_000;
let summaryCacheMaxEntries = 128;
let summaryCacheMaxBytes = 32 * 1024 * 1024;
const logger = createLogger({}, 'costs');

let worker: Worker | null = null;
let startPromise: Promise<void> | null = null;
let nextSyncId = 1;
const syncWaiters = new Map<number, () => void>();
let notifyTimer: NodeJS.Timeout | null = null;
let stopping = false;

let status: CostStatus = {
  state: 'discovering',
  startedAt: null,
  updatedAt: null,
  localZone: '',
  files: {
    total: 0,
    indexed: 0,
    pending: 0,
    oldestPendingMtime: null,
    latestPendingMtime: null,
  },
  sessions: { pending: 0 },
  recentReady: false,
  lastDiscoveryAt: null,
  lastCompleteDiscoveryAt: null,
  lastError: null,
  pricing: { stale: false, version: '' },
  db: { schemaVersion: SCHEMA_VERSION, rollupSeq: 0, sizeBytes: 0 },
  ledgerVersion: 0,
  sources: [],
};

/** 128-entry / 32 MiB LRU over the wire summary; the worker owns the SQL work. */
interface SummaryCacheEntry {
  key: string;
  queryKey: string;
  summary: CostSummary;
  bytes: number;
}

const summaryCache = new Map<string, SummaryCacheEntry>();
const latestSummaryKey = new Map<string, string>();
let summaryCacheBytes = 0;
let summaryCacheHits = 0;
let summaryCacheMisses = 0;
let summaryCacheStaleHits = 0;
let summaryCacheEvictions = 0;

/** Latest single-flight query job per full cache key. */
const queryJobs = new Map<string, Promise<CostSummary>>();
/** Recent failures per full cache key, to answer errors instead of hot-looping. */
const failedQueries = new Map<string, { at: number; message: string }>();

export interface CostSummaryCacheStats {
  entries: number;
  bytes: number;
  maxEntries: number;
  maxBytes: number;
  hits: number;
  misses: number;
  staleHits: number;
  evictions: number;
  pending: number;
}

export function costSummaryCacheStats(): CostSummaryCacheStats {
  return {
    entries: summaryCache.size,
    bytes: summaryCacheBytes,
    maxEntries: summaryCacheMaxEntries,
    maxBytes: summaryCacheMaxBytes,
    hits: summaryCacheHits,
    misses: summaryCacheMisses,
    staleHits: summaryCacheStaleHits,
    evictions: summaryCacheEvictions,
    pending: queryJobs.size,
  };
}

/** Test hook: insert a snapshot without running the worker, to exercise LRU bounds. */
export function __storeSummaryForTests(query: CostQuery, summary: CostSummary): void {
  const state = queryState(query);
  storeSummary(state.key, state.queryKey, summary);
}

/** Test hook: shrink the LRU bounds and evict immediately. */
export function __setCostSummaryCacheBudgetForTests(budget: { maxEntries?: number; maxBytes?: number }): void {
  if (budget.maxEntries !== undefined) summaryCacheMaxEntries = budget.maxEntries;
  if (budget.maxBytes !== undefined) summaryCacheMaxBytes = budget.maxBytes;
  evictSummaryCache();
}

export function __resetCostSummaryCacheForTests(): void {
  summaryCacheMaxEntries = 128;
  summaryCacheMaxBytes = 32 * 1024 * 1024;
  summaryCache.clear();
  latestSummaryKey.clear();
  failedQueries.clear();
  queryJobs.clear();
  inFlight.clear();
  summaryCacheBytes = 0;
  summaryCacheHits = 0;
  summaryCacheMisses = 0;
  summaryCacheStaleHits = 0;
  summaryCacheEvictions = 0;
}

/**
 * The source list the page sees. Registered sources are named even before the
 * first discovery pass, so the filter and labels do not appear one frame late.
 */
function sourceInfo(): CostSourceInfo[] {
  const known = new Map(status.sources.map((source) => [source.id, source]));
  return SOURCES.map(
    (source) =>
      known.get(source.id) ?? {
        id: source.id,
        label: source.label,
        billing: source.capabilities.billing,
        files: 0,
        indexedFiles: 0,
        pendingFiles: 0,
        unreadableFiles: 0,
        retainedFiles: 0,
        lastError: null,
      },
  );
}

function onMessage(message: IndexerToMain): void {
  if (!message || typeof message !== 'object') return;
  switch (message.type) {
    case 'ready':
      break;
    case 'status':
      status = message.status;
      break;
    case 'synced': {
      if (message.id !== undefined) {
        syncWaiters.get(message.id)?.();
        syncWaiters.delete(message.id);
      }
      break;
    }
    case 'error':
      status = {
        ...status,
        state: 'error',
        lastError: { code: message.code, message: message.message },
      };
      break;
    case 'stopped':
      break;
  }
}

function waitForReady(target: Worker): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('costs indexer start timed out'));
    }, START_TIMEOUT_MS);
    const onReady = (message: IndexerToMain): void => {
      if (message?.type === 'ready') {
        cleanup();
        resolve();
      }
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const cleanup = (): void => {
      clearTimeout(timer);
      target.off('message', onReady);
      target.off('error', onError);
    };
    target.on('message', onReady);
    target.on('error', onError);
  });
}

async function start(): Promise<void> {
  if (startPromise) return startPromise;
  const run = (async () => {
    await ensureCostsDirAsync();
    // External pricing.json edits are detected off the request path; the
    // handler notifies the indexer so the recost lands in the background.
    startPricingWatch(() => notifyPricingChanged());
    const instance = new Worker(new URL('./indexer-worker.mjs', import.meta.url), {
      resourceLimits: parseWorkerResourceLimits(),
    });
    logger.info('costs_indexer_start', { threadId: instance.threadId });
    instance.on('message', onMessage);
    instance.on('error', (error) => {
      logger.error('costs_indexer_error', { code: 'costs_indexer_failed', error: error.message });
      status = {
        ...status,
        state: 'error',
        lastError: { code: 'costs_indexer_failed', message: error.message },
      };
    });
    instance.on('exit', (code) => {
      logger.info('costs_indexer_exit', { code });
      if (worker === instance) {
        worker = null;
        startPromise = null;
      }
    });
    worker = instance;
    try {
      await waitForReady(instance);
    } catch (error) {
      // A worker that never became ready must not survive: the next start
      // would open a second writer on the same ledger.
      logger.error('costs_indexer_start_failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      if (worker === instance) worker = null;
      await instance.terminate().catch(() => undefined);
      throw error;
    }
    // Parked indexing keeps the CLI alive in tests and after a desktop quit.
    instance.unref();
  })();
  startPromise = run.catch((error) => {
    startPromise = null;
    throw error;
  });
  return startPromise;
}

export async function ensureCostsStarted(): Promise<void> {
  await start();
}

const configuredWarmStart = process.env.HERMIT_COST_WARM_START_MS?.trim() ?? '';
const configuredWarmStartMs = configuredWarmStart === '' ? Number.NaN : Number(configuredWarmStart);
/** Default catch-up delay for direct callers; server boot waits for the read model first. */
const WARM_START_MS =
  Number.isFinite(configuredWarmStartMs) && configuredWarmStartMs >= 0 ? configuredWarmStartMs : 5_000;

let warmTimer: NodeJS.Timeout | null = null;

/**
 * Bring the indexer up after boot even if nobody opens the costs page.
 *
 * Indexing used to begin with the first `/costs` request. Until then
 * `notifyCostsChanged` had no worker to deliver to, so every change since the
 * last shutdown piled up and the first visit paid the whole backlog — seconds
 * of parsing on a day's new transcripts. Starting here keeps the ledger
 * current in the background, and opening the page is a snapshot read.
 */
export function scheduleCostsWarmStart(delayMs = WARM_START_MS): void {
  if (worker || warmTimer || stopping) return;
  warmTimer = setTimeout(
    () => {
      warmTimer = null;
      void ensureCostsStarted().catch(() => {
        /* the page's own request retries; a failed warm start is not fatal */
      });
    },
    Math.max(0, delayMs),
  );
  warmTimer.unref?.();
}

function post(message: MainToIndexer): void {
  if (!worker) return;
  try {
    worker.postMessage(message);
  } catch {
    /* a worker that is shutting down will be respawned on the next request */
  }
}

function waitForSync(id: number, timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      syncWaiters.delete(id);
      resolve();
    }, timeoutMs);
    syncWaiters.set(id, () => {
      clearTimeout(timer);
      resolve();
    });
    post({ type: 'sync', id });
  });
}

function periodStartMs(query: CostQuery): number {
  if (query.kind === 'all') return 0;
  const zone = query.timeZone || SERVER_TIME_ZONE;
  const now = new Date();
  const bounds = periodBounds(query.kind, now, zone, query.customStart, query.customEnd);
  return Date.parse(makePeriod(query.kind, bounds.startDay, bounds.endDay, zone).startAt);
}

/**
 * A price change is detected by the main thread (watcher or write path) as
 * soon as the file changes, but the worker applies it on its next pass.
 * Comparing the persisted applied version with the current in-memory
 * fingerprint keeps the page polling through that window.
 */
function pricingIsStale(): boolean {
  if (status.pricing.stale) return true;
  const applied = status.pricing.version;
  // No reported version yet: the first index is still running and
  // `indexing` already drives the poll.
  return applied !== '' && applied !== getPricingFingerprint();
}

function normalizeTimeZone(query: CostQuery): string {
  const resolved = resolveTimeZone(query.timeZone);
  const normalized = resolved === 'Etc/UTC' ? 'UTC' : resolved;
  if (normalized !== 'UTC' && normalized !== SERVER_TIME_ZONE) {
    throw new Error(`costs unsupported time zone: ${normalized}`);
  }
  return normalized;
}

/**
 * A background pass over old history must not make today's page look
 * incomplete. Only pending files at or after the requested period's mtime
 * floor can still change its numbers; sessions pending a rollup are not
 * period-tagged, so they stay conservative.
 */
function coverage(query: CostQuery): CostCoverage {
  const latest = status.files.latestPendingMtime ? Date.parse(status.files.latestPendingMtime) : null;
  const pendingInPeriod =
    status.files.pending > 0 && (latest === null || !Number.isFinite(latest) || latest >= periodStartMs(query));
  const indexing =
    status.state === 'error'
      ? false
      : status.state === 'discovering' ||
        (status.state === 'indexing' && (pendingInPeriod || status.sessions.pending > 0));
  return {
    filesComplete:
      !indexing &&
      status.state !== 'error' &&
      !pendingInPeriod &&
      status.sessions.pending === 0 &&
      status.lastCompleteDiscoveryAt !== null,
    pricingStale: pricingIsStale(),
    indexing,
    pendingFiles: pendingInPeriod ? status.files.pending : 0,
    pendingSessions: status.sessions.pending,
    oldestPendingMtime: pendingInPeriod ? status.files.oldestPendingMtime : null,
    rollupSeq: status.db.rollupSeq,
    summaryPending: false,
    summaryError: false,
    ledgerVersion: status.ledgerVersion,
  };
}

function canonicalQuery(query: CostQuery): string {
  return JSON.stringify([
    query.kind,
    query.customStart ?? '',
    query.customEnd ?? '',
    query.projectPath ?? '',
    query.source ?? '',
    query.timeZone ?? '',
    query.limit ?? '',
    query.offset ?? '',
    query.sessionSort ?? '',
    query.sessionOrder ?? '',
  ]);
}

function queryKey(query: CostQuery): string {
  return canonicalQuery(query);
}

interface QueryState {
  key: string;
  queryKey: string;
  layoutVersion: string;
  configRevision: number;
}

function queryState(query: CostQuery): QueryState {
  const queryKeyValue = queryKey(query);
  const layoutVersion = getLayoutVersion();
  const configRevision = getConfigCommitRevision();
  const pricingVersion = getPricingFingerprint();
  const ledgerVersion = status.ledgerVersion;
  const nowBucket = Math.floor(Date.now() / NOW_BUCKET_MS);
  return {
    key: `${queryKeyValue}|${ledgerVersion}|${pricingVersion}|${configRevision}|${layoutVersion}|${nowBucket}`,
    queryKey: queryKeyValue,
    layoutVersion,
    configRevision,
  };
}

const inFlight = new Map<string, Promise<CostSummary>>();

function estimateSummaryBytes(summary: CostSummary): number {
  try {
    return Buffer.byteLength(JSON.stringify(summary), 'utf8');
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function evictSummaryCache(): void {
  while (summaryCache.size > summaryCacheMaxEntries || summaryCacheBytes > summaryCacheMaxBytes) {
    const oldest = summaryCache.keys().next().value;
    if (oldest === undefined) break;
    const entry = summaryCache.get(oldest)!;
    summaryCache.delete(oldest);
    summaryCacheBytes -= entry.bytes;
    summaryCacheEvictions += 1;
    if (latestSummaryKey.get(entry.queryKey) === oldest) latestSummaryKey.delete(entry.queryKey);
  }
}

function storeSummary(key: string, queryKeyValue: string, summary: CostSummary): void {
  const bytes = estimateSummaryBytes(summary);
  if (!Number.isFinite(bytes) || bytes > summaryCacheMaxBytes) return;
  const previous = summaryCache.get(key);
  if (previous) {
    summaryCache.delete(key);
    summaryCacheBytes -= previous.bytes;
  }
  summaryCache.set(key, { key, queryKey: queryKeyValue, summary, bytes });
  summaryCacheBytes += bytes;
  latestSummaryKey.set(queryKeyValue, key);
  evictSummaryCache();
}

function cachedSummary(state: QueryState): CostSummary | null {
  const entry = summaryCache.get(state.key);
  if (!entry) return null;
  summaryCache.delete(state.key);
  summaryCache.set(state.key, entry);
  return entry.summary;
}

function previousSummary(queryKeyValue: string): CostSummary | null {
  const key = latestSummaryKey.get(queryKeyValue);
  if (!key) return null;
  return summaryCache.get(key)?.summary ?? null;
}

function overlayCoverage(query: CostQuery, coverageState: { pending: boolean; error: boolean }): CostCoverage {
  const base = coverage(query);
  return {
    ...base,
    summaryPending: coverageState.pending,
    summaryError: coverageState.error,
    indexing: base.indexing || coverageState.pending,
  };
}

function overlaySummary(
  summary: CostSummary,
  query: CostQuery,
  state: { pending: boolean; error: boolean },
): CostSummary {
  const cov = overlayCoverage(query, state);
  return {
    ...summary,
    sourceInfo: sourceInfo(),
    coverage: { ...cov, ledgerVersion: status.ledgerVersion },
  };
}

/** Empty summary with the same shape, preserving the known source filter options. */
function skeletonSummary(query: CostQuery, state: { pending: boolean; error: boolean }): CostSummary {
  const zone = normalizeTimeZone(query);
  const now = new Date();
  let startDay: string;
  let endDay: string;
  if (query.kind === 'all') {
    startDay = dayKey(now, zone);
    endDay = startDay;
  } else {
    const bounds = periodBounds(query.kind, now, zone, query.customStart, query.customEnd);
    startDay = bounds.startDay;
    endDay = bounds.endDay;
  }
  const period = makePeriod(query.kind, startDay, endDay, zone);
  const knownSources = new Set<string>();
  for (const source of SOURCES) knownSources.add(source.id);
  for (const source of status.sources) knownSources.add(source.id);
  if (query.source) knownSources.add(query.source);
  return summarizeAggregates([], {
    kind: query.kind,
    period,
    timeZone: zone,
    now,
    canMergeGroup: () => false,
    windowEvents: [],
    indexedFiles: 0,
    availableSources: [...knownSources].sort(),
    sourceInfo: sourceInfo(),
    coverage: overlayCoverage(query, state),
  });
}

function buildRequest(query: CostQuery, state: QueryState): CostQueryRequest {
  return {
    kind: query.kind,
    customStart: query.customStart,
    customEnd: query.customEnd,
    timeZone: query.timeZone,
    projectPath: query.projectPath,
    source: query.source,
    limit: query.limit,
    offset: query.offset,
    sessionSort: query.sessionSort,
    sessionOrder: query.sessionOrder,
    coverage: coverage(query),
    sourceInfo: sourceInfo(),
    config: loadConfig(),
    configRevision: state.configRevision,
    layoutVersion: state.layoutVersion,
  };
}

function logQueryFailure(query: CostQuery, error: unknown, startedAt: number): void {
  logger.error('cost_summary_query_failed', {
    kind: query.kind,
    source: query.source ?? 'all',
    filteredProject: query.projectPath ? true : false,
    timeZone: query.timeZone ?? 'local',
    elapsedMs: Math.round(Date.now() - startedAt),
    reason: errorMessage(error),
  });
}

function startQueryJob(query: CostQuery, state: QueryState): Promise<CostSummary> {
  const startedAt = Date.now();
  let job: Promise<CostSummary>;
  job = queryCostSummaryInPool({ request: buildRequest(query, state), priority: true })
    .then(
      (result: CostQueryResponse) => {
        recordCostQueryStats(result.stats);
        failedQueries.delete(state.key);
        storeSummary(state.key, state.queryKey, result.summary);
        return result.summary;
      },
      (error: unknown) => {
        logQueryFailure(query, error, startedAt);
        failedQueries.set(state.key, { at: Date.now(), message: errorMessage(error) });
        throw error;
      },
    )
    .finally(() => {
      if (queryJobs.get(state.key) === job) queryJobs.delete(state.key);
    });
  queryJobs.set(state.key, job);
  void job.catch(() => undefined);
  return job;
}

function unavailable(error: unknown): CostSummaryUnavailableError {
  const message = errorMessage(error);
  return new CostSummaryUnavailableError(message.includes('costs ') ? message : `费用摘要暂时不可用：${message}`, {
    cause: error,
  });
}

function respondWithCacheOrPending(query: CostQuery, state: QueryState): CostSummary {
  const hit = cachedSummary(state);
  if (hit) {
    summaryCacheHits += 1;
    return overlaySummary(hit, query, { pending: false, error: false });
  }
  summaryCacheMisses += 1;

  const failure = failedQueries.get(state.key);
  if (failure) {
    if (Date.now() - failure.at < FAILURE_RETRY_MS) {
      const previous = previousSummary(state.queryKey);
      if (previous) return overlaySummary(previous, query, { pending: false, error: true });
      throw new CostSummaryUnavailableError(failure.message);
    }
    failedQueries.delete(state.key);
  }

  if (!queryJobs.has(state.key)) startQueryJob(query, state);
  const previous = previousSummary(state.queryKey);
  if (previous) {
    summaryCacheStaleHits += 1;
    return overlaySummary(previous, query, { pending: true, error: false });
  }
  return skeletonSummary(query, { pending: true, error: false });
}

async function respondForced(query: CostQuery): Promise<CostSummary> {
  const state = queryState(query);
  const job = startQueryJob(query, state);
  const timeout = new Promise<never>((_resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('cost summary query timed out')), FORCE_QUERY_TIMEOUT_MS);
    timer.unref?.();
  });
  try {
    const summary = await Promise.race([job, timeout]);
    return overlaySummary(summary, query, { pending: false, error: false });
  } catch (error) {
    const previous = previousSummary(state.queryKey);
    if (previous) return overlaySummary(previous, query, { pending: false, error: true });
    throw unavailable(error);
  }
}

function failureBeforeQuery(query: CostQuery, error: unknown): CostSummary {
  const key = queryKey(query);
  const previous = previousSummary(key);
  if (previous) return overlaySummary(previous, query, { pending: false, error: true });
  throw unavailable(error);
}

export function getCostSummary(query: CostQuery): Promise<CostSummary> {
  const qk = queryKey(query);
  if (query.force !== true) {
    const existing = inFlight.get(qk);
    if (existing) return existing;
  }
  const run = (async () => {
    normalizeTimeZone(query);
    if (query.force === true) {
      try {
        await start();
      } catch (error) {
        return failureBeforeQuery(query, error);
      }
      await waitForSync(nextSyncId++, FORCE_WAIT_MS);
      return respondForced(query);
    }
    try {
      await start();
    } catch (error) {
      return failureBeforeQuery(query, error);
    }
    return respondWithCacheOrPending(query, queryState(query));
  })();
  if (query.force !== true) {
    inFlight.set(qk, run);
    void run
      .catch(() => undefined)
      .then(() => {
        if (inFlight.get(qk) === run) inFlight.delete(qk);
      });
  }
  return run;
}

export async function getCostStatus(): Promise<CostStatus> {
  await start();
  return { ...status, localZone: status.localZone || Intl.DateTimeFormat().resolvedOptions().timeZone };
}

/**
 * A transcript write. Paths are not interpreted here: a discovery pass is
 * cheaper and safer than guessing which file a session id became.
 *
 * A change can arrive before anything has asked for costs (boot, or a window
 * that never opened the page). Starting the indexer here keeps that change
 * from waiting for the first visit, which would otherwise pay for it later.
 */
export function notifyCostsChanged(): void {
  if (stopping || notifyTimer) return;
  notifyTimer = setTimeout(() => {
    notifyTimer = null;
    if (worker) {
      post({ type: 'notify' });
      return;
    }
    void ensureCostsStarted().then(
      () => post({ type: 'notify' }),
      () => undefined,
    );
  }, 300);
  notifyTimer.unref?.();
}

export function notifyPricingChanged(): void {
  post({ type: 'pricing' });
}

let pricingWarm = false;

/**
 * Kick off the remote price refresh once. A failure keeps the bundled table and
 * clears the flag, so the next cost request retries instead of leaving the
 * process on bundled prices until it restarts.
 */
export function warmPricing(): void {
  if (pricingWarm) return;
  pricingWarm = true;
  void refreshPricing().then(
    (refreshed) => {
      if (refreshed) notifyPricingChanged();
      else pricingWarm = false;
    },
    () => {
      pricingWarm = false;
    },
  );
}

export async function shutdownCosts(): Promise<void> {
  if (stopping) return;
  stopping = true;
  if (notifyTimer) clearTimeout(notifyTimer);
  notifyTimer = null;
  if (warmTimer) clearTimeout(warmTimer);
  warmTimer = null;
  stopPricingWatch();
  summaryCache.clear();
  latestSummaryKey.clear();
  failedQueries.clear();
  queryJobs.clear();
  inFlight.clear();
  summaryCacheBytes = 0;
  const instance = worker;
  worker = null;
  if (instance) {
    logger.info('costs_indexer_stopping');
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => resolve(), 2_000);
      instance.once('message', (message: IndexerToMain) => {
        if (message?.type === 'stopped') {
          clearTimeout(timer);
          resolve();
        }
      });
      try {
        instance.postMessage({ type: 'shutdown' } satisfies MainToIndexer);
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });
    await instance.terminate().catch(() => undefined);
  }
  startPromise = null;
  // Tests and in-process restarts start a new indexer after this call; a
  // permanent flag would make that worker ignore shutdown and notifications.
  stopping = false;
}

/** True when an indexer is alive; useful for tests and diagnostics. */
export function costsStarted(): boolean {
  return worker !== null;
}
