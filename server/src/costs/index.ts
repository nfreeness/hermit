/**
 * Cost service façade (main thread).
 *
 * The indexer worker owns the ledger's only write connection. This module
 * starts it lazily, keeps a read-only snapshot connection for requests, and
 * forwards transcript/pricing notifications. A request never parses a
 * transcript and never scans the fact tables.
 */
import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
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
import { STATE_DIR } from '../config.js';
import { createLogger } from '../logging/index.js';
import { SERVER_TIME_ZONE } from '../time.js';
import { makePeriod, periodBounds } from './aggregate.js';
import { ensureCostsDir, openReader, SCHEMA_VERSION } from './store/schema.js';
import { readCostSummary } from './store/read.js';
import type { IndexerToMain, MainToIndexer } from './store/ipc.js';
import { getPricingFingerprint, refreshPricing, reloadPricingIfChanged } from './pricing.js';
import { SOURCES } from './sources/index.js';
import { parseWorkerResourceLimits } from './worker-pool.js';

// The old per-file JSON cache is gone; remove it once so an upgrade does not
// leave ~30 MB of unread files behind.
try {
  const legacy = path.join(STATE_DIR, 'costs-cache');
  if (existsSync(legacy)) rmSync(legacy, { recursive: true, force: true });
} catch {
  /* a read-only state dir is not a reason to fail */
}

interface CostQuery {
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

const START_TIMEOUT_MS = 10_000;
const FORCE_WAIT_MS = 5_000;
const logger = createLogger({}, 'costs');

let worker: Worker | null = null;
let reader: DatabaseSync | null = null;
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
  sources: [],
};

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
    ensureCostsDir();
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
        reader?.close();
        reader = null;
      }
    });
    worker = instance;
    try {
      await waitForReady(instance);
      reader = openReader();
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
 * A price change is detected by the main thread as soon as the file changes,
 * but the worker applies it on its next pass. Comparing the persisted applied
 * version with the current fingerprint keeps the page polling through that
 * window; a busy worker can otherwise leave the old status saying "not
 * stale" after the one-shot notification was sent.
 */
function pricingIsStale(): boolean {
  if (status.pricing.stale) return true;
  const applied = status.pricing.version;
  // No reported version yet: the first index is still running and
  // `indexing` already drives the poll.
  return applied !== '' && applied !== getPricingFingerprint();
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
  };
}

function readWithTransaction<T>(db: DatabaseSync, run: () => T): T {
  db.exec('BEGIN');
  try {
    const result = run();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* the original error is the useful one */
    }
    throw error;
  }
}

const inFlight = new Map<string, Promise<CostSummary>>();

function queryKey(query: CostQuery): string {
  return `${query.kind}|${query.customStart ?? ''}|${query.customEnd ?? ''}|${query.projectPath ?? ''}|${
    query.source ?? ''
  }|${query.timeZone ?? ''}|${query.limit ?? ''}|${query.offset ?? ''}|${query.sessionSort ?? ''}|${
    query.sessionOrder ?? ''
  }`;
}

export function getCostSummary(query: CostQuery): Promise<CostSummary> {
  if (query.force !== true) {
    const existing = inFlight.get(queryKey(query));
    if (existing) return existing;
  }
  const run = (async () => {
    await start();
    // Edits made outside the app are picked up without waiting for the
    // indexer's periodic check.
    if (reloadPricingIfChanged()) notifyPricingChanged();
    // A normal request answers from the current snapshot and reports coverage;
    // the page polls while `coverage.indexing` is true. Only `force` waits for
    // a fresh discovery pass.
    if (query.force === true) await waitForSync(nextSyncId++, FORCE_WAIT_MS);
    if (!reader) throw new Error('costs ledger is not ready');
    return readWithTransaction(reader, () =>
      readCostSummary(reader as DatabaseSync, {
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
      }),
    );
  })();
  if (query.force !== true) {
    inFlight.set(queryKey(query), run);
    void run
      .catch(() => undefined)
      .then(() => {
        if (inFlight.get(queryKey(query)) === run) inFlight.delete(queryKey(query));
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
  reader?.close();
  reader = null;
  startPromise = null;
  // Tests and in-process restarts start a new indexer after this call; a
  // permanent flag would make that worker ignore shutdown and notifications.
  stopping = false;
}

/** True when an indexer is alive; useful for tests and diagnostics. */
export function costsStarted(): boolean {
  return worker !== null;
}
