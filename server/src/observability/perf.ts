/**
 * Closed server performance observation for the W0 ledger.
 *
 * Only constructed when `HERMIT_PERF_OBSERVE=1`. With the flag off no
 * observer instance, histogram or snapshot route exists; diagnostics expose
 * aggregates only (never paths, titles or transcript text).
 */
import fs from 'node:fs';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import type { RunManager } from '../agent/run-manager.js';
import type { RunSpoolStats } from '../agent/run-spool.js';
import { parserCacheStats } from '../claude/parser.js';
import { poolDisabled, poolLaneStats, poolSize, poolStats } from '../costs/worker-pool.js';
import { COST_MMAP_SIZE_BYTES, COST_READER_CACHE_KIB, COST_WRITER_CACHE_KIB, DB_PATH } from '../costs/store/schema.js';
import { costQueryStats } from '../costs/query-stats.js';
import { costSummaryCacheStats } from '../costs/index.js';
import {
  loadedReadModelVersion,
  readModelStatus,
  readModelStoreDiagnostics,
  readModelTailDiagnostics,
} from '../read-model/index.js';
import { projectionCacheStats } from '../read-model/model.js';
import { READ_MODEL_FILE, READ_MODEL_VERSION, readModelWriteStats } from '../read-model/persist.js';
import { STORE_SCHEMA_VERSION, storeFileSizes } from '../read-model/store.js';
import { peekInteractivePoolStats, type InteractivePoolStats } from '../transcript/interactive-pool.js';
import { getStateVersion, appStateStats } from '../state/app-state.js';
import { getRuntimeVersion } from '../state/runtime-version.js';
import { fileSearchCacheStats } from '../http/files.js';
import { gitCacheStats } from '../http/git.js';
import { extensionCacheStats } from '../extensions/cache.js';
import { sessionSearchStats } from '../search/session-index.js';
import type { TerminalGatewayStats } from '../terminal/gateway.js';
import { sessionsChangesStats, type SessionsChangesStats } from '../http/sessions-changes-stats.js';
import type { Hub } from '../ws/hub.js';

const EMPTY_RUN_SPOOL_STATS: RunSpoolStats = {
  runs: 0,
  spoolBytes: 0,
  pendingBytes: 0,
  globalBytes: 0,
  limitPerRunBytes: 0,
  globalLimitBytes: 0,
  softWatermarkBytes: 0,
  memoryLimitBytes: 0,
  compactions: 0,
  hardTerminations: 0,
  writeFailures: 0,
  resyncActive: 0,
  resyncStarted: 0,
  resyncCompleted: 0,
  resyncFailed: 0,
};

const EMPTY_HUB_TAIL_STATS: ReturnType<Hub['tailStats']> = {
  framesSent: 0,
  frameBytes: 0,
  skipsSent: 0,
  controlFrames: 0,
  controlBytes: 0,
  controlMerged: 0,
  controlDropped: 0,
  controlPendingBytes: 0,
  controlOutstandingBytes: 0,
  maxControlOutstandingBytes: 0,
  pendingRefs: 0,
  pendingBytes: 0,
  maxPendingRefs: 0,
  watchers: 0,
  watchedSessions: 0,
  stateFramesSent: 0,
  stateFrameBytes: 0,
  statePendingRefs: 0,
  statePendingSkipped: 0,
  statePendingExpired: 0,
  statePendingDropped: 0,
  watchActivePriority: 0,
  watchBusyRetries: 0,
};

export interface ServerPerfSnapshot {
  at: string;
  observe: true;
  process: {
    pid: number;
    uptimeSeconds: number;
    memory: {
      rssBytes: number;
      heapTotalBytes: number;
      heapUsedBytes: number;
      externalBytes: number;
      arrayBuffersBytes: number;
    };
    maxRssBytes: number;
  };
  eventLoopDelayMs: {
    min: number;
    mean: number;
    p50: number;
    p95: number;
    p99: number;
    max: number;
    count: number;
  };
  readModel: ReturnType<typeof readModelStatus>;
  caches: ReturnType<typeof parserCacheStats>;
  /** Server projection/layout cache budgets, versions and build counters. */
  projection: ReturnType<typeof projectionCacheStats> & {
    runtimeVersion: number;
    stateVersion: number;
  };
  workers: {
    size: number;
    disabled: boolean;
    stats: ReturnType<typeof poolStats>;
    lanes: ReturnType<typeof poolLaneStats>;
  };
  /** Cost ledger summary query budget counters (bounded window rows + timings). */
  costQueries: ReturnType<typeof costQueryStats>;
  /** Main-thread versioned cost summary snapshot cache. */
  costSummaryCache: ReturnType<typeof costSummaryCacheStats>;
  /** App-state write queue: batches, writes, external syncs and ignored echoes. */
  appState: ReturnType<typeof appStateStats>;
  /** Search and cache budgets for session search, file search, git and extensions. */
  search: {
    sessions: ReturnType<typeof sessionSearchStats>;
    files: ReturnType<typeof fileSearchCacheStats>;
    git: ReturnType<typeof gitCacheStats>;
    extensions: ReturnType<typeof extensionCacheStats>;
  };
  /** Terminal ring buffers, pause/resume and per-connection outbound budgets. */
  terminal: TerminalGatewayStats | null;
  /** Interactive detail worker pool plus W2.3a live run materialization. */
  interactiveWorkers: InteractivePoolStats & {
    liveRuns: ReturnType<RunManager['liveRunStats']>;
  };
  queues: {
    runs: {
      open: number;
      drainable: number;
      activeTasks: number;
    };
    hub: ReturnType<Hub['stats']>;
    runSpool: RunSpoolStats;
  };
  /** `/sessions/changes` request/build counters: multi-window coalescing. */
  sessionsChanges: SessionsChangesStats;
  /** Session-tail projection caches, bounded reads, control queues and pending refs. */
  tail: {
    projection: ReturnType<typeof readModelTailDiagnostics>;
    store: {
      tailStoredRows: number;
      tailStoredBytes: number;
      tailMetaStoredRows: number;
      tailMetaStoredBytes: number;
    };
    hub: ReturnType<Hub['tailStats']>;
  };
  /** Read-model SQLite store: files, bounded caches, write counters and queues. */
  readModelStore: {
    schemaVersion: number;
    projectionVersion: number;
    mode: 'sqlite' | 'json';
    available: boolean;
    loading: boolean;
    fallback: boolean;
    fallbackReason: string | null;
    queued: {
      sessions: number;
      ignored: number;
      paths: boolean;
      touch: boolean;
      persistRunning: boolean;
    };
    dbBytes: number;
    walBytes: number;
    shmBytes: number;
    totalBytes: number;
    cacheSizeKib: number | null;
    cacheBytes: number | null;
    mmapSizeBytes: number | null;
    walAutocheckpointPages: number | null;
    journalMode: string | null;
    pageCount: number | null;
    pageSize: number | null;
    freelistCount: number | null;
    writes: number;
    writeBytes: number;
    checkpoints: number;
    checkpointTruncates: number;
    vacuumPagesFreed: number;
  };
  disk: {
    /** Legacy JSON projection bytes; 0 in default SQLite mode. */
    readModelBytes: number;
    /** Version of the projection loaded from disk at boot, null when fresh. */
    readModelVersion: number | null;
    readModelWrites: number;
    readModelWriteBytes: number;
    costs: {
      dbBytes: number;
      walBytes: number;
      shmBytes: number;
      readerCacheKib: number;
      writerCacheKib: number;
      mmapSizeBytes: number;
    };
    sqlite: {
      cacheSizeKib: number | null;
      pageCount: number | null;
      pageSize: number | null;
      freelistCount: number | null;
    } | null;
  };
}

export interface ServerPerfObserver {
  snapshot(): ServerPerfSnapshot;
  stop(): void;
}

function fileBytes(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

function sqliteInfo(): ServerPerfSnapshot['disk']['sqlite'] {
  if (!fs.existsSync(DB_PATH)) return null;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(DB_PATH, { readOnly: true, timeout: 500 });
    const pragma = (name: string): number | null => {
      const row = db?.prepare(`PRAGMA ${name}`).get() as Record<string, unknown> | undefined;
      const value = row ? Object.values(row)[0] : undefined;
      return typeof value === 'number' && Number.isFinite(value) ? value : null;
    };
    return {
      cacheSizeKib: pragma('cache_size'),
      pageCount: pragma('page_count'),
      pageSize: pragma('page_size'),
      freelistCount: pragma('freelist_count'),
    };
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      /* already closed */
    }
  }
}

export function createPerfObserver(deps: {
  runManager: RunManager;
  hub: Hub;
  terminal?: { stats(): TerminalGatewayStats };
}): ServerPerfObserver {
  const histogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();

  function snapshot(): ServerPerfSnapshot {
    const memory = process.memoryUsage();
    const resource = process.resourceUsage();
    const writeStats = readModelWriteStats();
    const storeDiagnostics = readModelStoreDiagnostics();
    const storeStats = storeDiagnostics.stats;
    const storeFiles = storeFileSizes();
    const storeTotalBytes = storeFiles.dbBytes + storeFiles.walBytes + storeFiles.shmBytes;
    const cacheSizeKib = storeStats?.cacheSizeKib ?? null;
    const result: ServerPerfSnapshot = {
      at: new Date().toISOString(),
      observe: true,
      process: {
        pid: process.pid,
        uptimeSeconds: Math.round(performance.now() / 1000),
        memory: {
          rssBytes: memory.rss,
          heapTotalBytes: memory.heapTotal,
          heapUsedBytes: memory.heapUsed,
          externalBytes: memory.external,
          arrayBuffersBytes: memory.arrayBuffers,
        },
        maxRssBytes: resource.maxRSS * 1024,
      },
      eventLoopDelayMs: {
        min: histogram.min / 1e6,
        mean: histogram.mean / 1e6,
        p50: histogram.percentile(50) / 1e6,
        p95: histogram.percentile(95) / 1e6,
        p99: histogram.percentile(99) / 1e6,
        max: histogram.max / 1e6,
        count: histogram.count,
      },
      readModel: readModelStatus(),
      caches: parserCacheStats(),
      projection: {
        ...projectionCacheStats(),
        runtimeVersion: getRuntimeVersion(),
        stateVersion: getStateVersion(),
      },
      workers: {
        size: poolSize(),
        disabled: poolDisabled(),
        stats: poolStats(),
        lanes: poolLaneStats(),
      },
      costQueries: costQueryStats(),
      costSummaryCache: costSummaryCacheStats(),
      appState: appStateStats(),
      search: {
        sessions: sessionSearchStats(),
        files: fileSearchCacheStats(),
        git: gitCacheStats(),
        extensions: extensionCacheStats(),
      },
      terminal: deps.terminal?.stats() ?? null,
      interactiveWorkers: {
        ...(peekInteractivePoolStats() ?? {
          disabled: false,
          configuredWorkers: 0,
          workers: 0,
          active: 0,
          queued: 0,
          maxQueue: 0,
          jobs: {
            count: 0,
            totalMs: 0,
            maxMs: 0,
            canceled: 0,
            failures: 0,
            peakHeapUsedMB: 0,
            peakRssMB: 0,
            cacheEntries: 0,
            cacheBytes: 0,
            compactEntries: 0,
            compactBytes: 0,
            oversizedCompact: 0,
          },
          workerHeapMB: [],
          maxQueued: 0,
          streamsActive: 0,
          streamsQueued: 0,
          maxStreams: 0,
          streamHighWaterBytes: 0,
          streamBytesTotal: 0,
          streamCount: 0,
          workerSpawns: 0,
          workerSpawnFailures: 0,
          workerSpawnBackoffs: 0,
          workerCrashBackoffs: 0,
          workerSpawnMsLast: 0,
          workerSpawnMsMax: 0,
          workerSpawnMsTotal: 0,
          workerColdRequests: 0,
          workerHotRequests: 0,
          workerRequestWaitMsTotal: 0,
          workerRequestWaitMsMax: 0,
          workerTimeouts: 0,
          workerStartupTimeouts: 0,
          workerQueueTimeouts: 0,
          workerRestarts: 0,
        }),
        liveRuns: deps.runManager.liveRunStats?.() ?? { runs: 0, items: 0, bytes: 0 },
      },
      queues: {
        runs: {
          open: deps.runManager.openRunCount(),
          drainable: deps.runManager.drainableRunCount(),
          activeTasks: deps.runManager.activeTaskCount(),
        },
        hub: deps.hub.stats(),
        runSpool: deps.runManager.runSpoolStats?.() ?? EMPTY_RUN_SPOOL_STATS,
      },
      sessionsChanges: sessionsChangesStats(),
      tail: {
        projection: readModelTailDiagnostics(),
        store: {
          tailStoredRows: storeStats?.tailStoredRows ?? 0,
          tailStoredBytes: storeStats?.tailStoredBytes ?? 0,
          tailMetaStoredRows: storeStats?.tailMetaStoredRows ?? 0,
          tailMetaStoredBytes: storeStats?.tailMetaStoredBytes ?? 0,
        },
        hub: deps.hub.tailStats?.() ?? EMPTY_HUB_TAIL_STATS,
      },
      readModelStore: {
        schemaVersion: STORE_SCHEMA_VERSION,
        projectionVersion: READ_MODEL_VERSION,
        mode: storeDiagnostics.mode,
        available: storeDiagnostics.available,
        loading: storeDiagnostics.loading,
        fallback: storeDiagnostics.fallback,
        fallbackReason: storeDiagnostics.fallbackReason,
        queued: storeDiagnostics.queued,
        dbBytes: storeFiles.dbBytes,
        walBytes: storeFiles.walBytes,
        shmBytes: storeFiles.shmBytes,
        totalBytes: storeTotalBytes,
        cacheSizeKib,
        cacheBytes: cacheSizeKib === null ? null : Math.abs(cacheSizeKib) * 1024,
        mmapSizeBytes: storeStats?.mmapSizeBytes ?? null,
        walAutocheckpointPages: storeStats?.walAutocheckpointPages ?? null,
        journalMode: storeStats?.journalMode ?? null,
        pageCount: storeStats?.pageCount ?? null,
        pageSize: storeStats?.pageSize ?? null,
        freelistCount: storeStats?.freelistCount ?? null,
        writes: storeStats?.writes ?? 0,
        writeBytes: storeStats?.writeBytes ?? 0,
        checkpoints: storeStats?.checkpoints ?? 0,
        checkpointTruncates: storeStats?.checkpointTruncates ?? 0,
        vacuumPagesFreed: storeStats?.vacuumPagesFreed ?? 0,
      },
      disk: {
        readModelBytes: fileBytes(READ_MODEL_FILE),
        readModelVersion: loadedReadModelVersion(),
        readModelWrites: writeStats.writes,
        readModelWriteBytes: writeStats.bytes,
        costs: {
          dbBytes: fileBytes(DB_PATH),
          walBytes: fileBytes(`${DB_PATH}-wal`),
          shmBytes: fileBytes(`${DB_PATH}-shm`),
          readerCacheKib: COST_READER_CACHE_KIB,
          writerCacheKib: COST_WRITER_CACHE_KIB,
          mmapSizeBytes: COST_MMAP_SIZE_BYTES,
        },
        sqlite: sqliteInfo(),
      },
    };
    // Each sample reports the interval since the previous snapshot.
    histogram.reset();
    return result;
  }

  return {
    snapshot,
    stop() {
      histogram.disable();
    },
  };
}
