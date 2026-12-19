/**
 * Ledger metric readers and report helpers shared by the normal run path and
 * the top-level failure path (setup/runtime exceptions still produce a report
 * with the samples collected so far and their summary/trend diagnostics).
 */
import { computeSteadyTrend } from './perf-drift.mjs';
import { soakDurationSatisfied, sustainedPeak } from './perf-soak-guard.mjs';

const mbToBytes = (mb) => (typeof mb === 'number' && Number.isFinite(mb) ? mb * 1024 * 1024 : null);

export function createLedgerNumericPaths() {
  return {
    'client.heapUsedBytes': (sample) => sample.client.metrics.jsHeapUsedBytes,
    'client.heapTotalBytes': (sample) => sample.client.metrics.jsHeapTotalBytes,
    'client.rssBytes': (sample) => sample.client.rssBytes,
    'client.snapshotHeapUsedBytes': (sample) => sample.client.snapshot?.heap?.usedBytes ?? null,
    'client.domNodes': (sample) => sample.client.snapshot?.domNodes ?? sample.client.metrics.nodes,
    'client.documents': (sample) => sample.client.metrics.documents,
    'client.listeners': (sample) => sample.client.snapshot?.listeners?.active ?? null,
    'client.timers': (sample) => {
      const timers = sample.client.snapshot?.timers;
      if (!timers) return null;
      return timers.timeouts + timers.intervals + timers.animationFrames;
    },
    'client.staleContexts': (sample) => sample.client.snapshot?.snapshots?.staleAliveByKind?.context ?? null,
    'client.staleSessions': (sample) => sample.client.snapshot?.snapshots?.staleAliveByKind?.sessions ?? null,
    'client.staleDetails': (sample) => sample.client.snapshot?.snapshots?.staleAliveByKind?.detail ?? null,
    'client.longTasks': (sample) => sample.client.snapshot?.longTasks?.count ?? null,
    'server.rssBytes': (sample) => sample.server.process.memory.rssBytes,
    'server.heapTotalBytes': (sample) => sample.server.process.memory.heapTotalBytes,
    'server.heapUsedBytes': (sample) => sample.server.process.memory.heapUsedBytes,
    'server.externalBytes': (sample) => sample.server.process.memory.externalBytes,
    'server.arrayBuffersBytes': (sample) => sample.server.process.memory.arrayBuffersBytes,
    'server.maxRssBytes': (sample) => sample.server.process.maxRssBytes,
    'server.eventLoopMeanMs': (sample) => sample.server.eventLoopDelayMs.mean,
    'server.eventLoopP95Ms': (sample) => sample.server.eventLoopDelayMs.p95,
    'server.eventLoopP99Ms': (sample) => sample.server.eventLoopDelayMs.p99,
    'server.eventLoopMaxMs': (sample) => sample.server.eventLoopDelayMs.max,
    'server.workerIndexPeakHeapBytes': (sample) => mbToBytes(sample.server.workers.stats.index.peakHeapUsedMB),
    'server.workerCostPeakHeapBytes': (sample) => mbToBytes(sample.server.workers.stats.cost.peakHeapUsedMB),
    'server.workerIndexConfiguredWorkers': (sample) => sample.server.workers.lanes?.index?.configuredWorkers ?? null,
    'server.workerIndexActive': (sample) => sample.server.workers.lanes?.index?.active ?? null,
    'server.workerIndexQueued': (sample) => sample.server.workers.lanes?.index?.queued ?? null,
    'server.workerIndexMaxQueue': (sample) => sample.server.workers.lanes?.index?.maxQueue ?? null,
    'server.workerCostConfiguredWorkers': (sample) => sample.server.workers.lanes?.cost?.configuredWorkers ?? null,
    'server.workerCostActive': (sample) => sample.server.workers.lanes?.cost?.active ?? null,
    'server.workerCostQueued': (sample) => sample.server.workers.lanes?.cost?.queued ?? null,
    'server.workerCostMaxQueue': (sample) => sample.server.workers.lanes?.cost?.maxQueue ?? null,
    'server.costQueriesQueries': (sample) => sample.server.costQueries?.queries ?? null,
    'server.costQueryMaxMs': (sample) => sample.server.costQueries?.maxMs ?? null,
    'server.costQueryMaxWindowRows': (sample) => sample.server.costQueries?.maxWindowRows ?? null,
    'server.appStateQueued': (sample) => sample.server.appState?.queued ?? null,
    'server.appStateBatches': (sample) => sample.server.appState?.batches ?? null,
    'server.appStateWrites': (sample) => sample.server.appState?.writes ?? null,
    'server.appStateExternalSyncs': (sample) => sample.server.appState?.externalSyncs ?? null,
    'server.appStateEchoesIgnored': (sample) => sample.server.appState?.echoesIgnored ?? null,
    'server.sessionSearchQueries': (sample) => sample.server.search?.sessions?.queries ?? null,
    'server.sessionSearchMaxMs': (sample) => sample.server.search?.sessions?.maxMs ?? null,
    'server.fileSearchEntries': (sample) => sample.server.search?.files?.entries ?? null,
    'server.fileSearchBytes': (sample) => sample.server.search?.files?.bytes ?? null,
    'server.fileSearchHits': (sample) => sample.server.search?.files?.hits ?? null,
    'server.fileSearchMisses': (sample) => sample.server.search?.files?.misses ?? null,
    'server.fileSearchEvictions': (sample) => sample.server.search?.files?.evictions ?? null,
    'server.fileSearchRunnerActive': (sample) => sample.server.search?.files?.runner?.active ?? null,
    'server.fileSearchRunnerQueued': (sample) => sample.server.search?.files?.runner?.queued ?? null,
    'server.fileSearchRunnerMaxQueue': (sample) => sample.server.search?.files?.runner?.maxQueue ?? null,
    'server.gitCacheEntries': (sample) => sample.server.search?.git?.entries ?? null,
    'server.gitCacheBytes': (sample) => sample.server.search?.git?.bytes ?? null,
    'server.gitCacheHits': (sample) => sample.server.search?.git?.hits ?? null,
    'server.gitCacheMisses': (sample) => sample.server.search?.git?.misses ?? null,
    'server.gitCacheEvictions': (sample) => sample.server.search?.git?.evictions ?? null,
    'server.gitCacheInflight': (sample) => sample.server.search?.git?.inflight ?? null,
    'server.gitRunnerActive': (sample) => sample.server.search?.git?.runner?.active ?? null,
    'server.gitRunnerQueued': (sample) => sample.server.search?.git?.runner?.queued ?? null,
    'server.gitRunnerMaxQueue': (sample) => sample.server.search?.git?.runner?.maxQueue ?? null,
    'server.extensionCacheEntries': (sample) => sample.server.search?.extensions?.entries ?? null,
    'server.extensionCacheBytes': (sample) => sample.server.search?.extensions?.bytes ?? null,
    'server.extensionCacheInflight': (sample) => sample.server.search?.extensions?.inflight ?? null,
    'server.extensionCacheMaxEntries': (sample) => sample.server.search?.extensions?.maxEntries ?? null,
    'server.extensionCacheMaxBytes': (sample) => sample.server.search?.extensions?.maxBytes ?? null,
    'server.terminalClients': (sample) => sample.server.terminal?.clients ?? null,
    'server.terminalAttached': (sample) => sample.server.terminal?.attached ?? null,
    'server.terminalPausedTerminals': (sample) => sample.server.terminal?.pausedTerminals ?? null,
    'server.terminalHardDisconnects': (sample) => sample.server.terminal?.hardDisconnects ?? null,
    'server.terminalOutboundQueuedBytes': (sample) => sample.server.terminal?.outbound?.queuedBytes ?? null,
    'server.terminalOutboundMaxQueuedBytes': (sample) => sample.server.terminal?.outbound?.maxQueuedBytes ?? null,
    'server.terminalOutboundHighWaterBytes': (sample) => sample.server.terminal?.outbound?.highWaterBytes ?? null,
    'server.terminalOutboundLowWaterBytes': (sample) => sample.server.terminal?.outbound?.lowWaterBytes ?? null,
    'server.terminalOutboundHardLimitBytes': (sample) => sample.server.terminal?.outbound?.hardLimitBytes ?? null,
    'server.terminalManagerTerminals': (sample) => sample.server.terminal?.manager?.terminals ?? null,
    'server.terminalManagerPaused': (sample) => sample.server.terminal?.manager?.paused ?? null,
    'server.terminalManagerRingBytes': (sample) => sample.server.terminal?.manager?.ringBytes ?? null,
    'server.terminalManagerRingLimitPerTerminal': (sample) =>
      sample.server.terminal?.manager?.ringLimitPerTerminal ?? null,
    'server.interactiveWorkers': (sample) => sample.server.interactiveWorkers?.workers ?? null,
    'server.interactiveWorkersActive': (sample) => sample.server.interactiveWorkers?.active ?? null,
    'server.interactiveWorkersQueued': (sample) => sample.server.interactiveWorkers?.queued ?? null,
    'server.interactiveWorkersMaxQueued': (sample) => sample.server.interactiveWorkers?.maxQueued ?? null,
    'server.interactiveWorkersJobs': (sample) => sample.server.interactiveWorkers?.jobs?.count ?? null,
    'server.interactiveWorkersMaxMs': (sample) => sample.server.interactiveWorkers?.jobs?.maxMs ?? null,
    'server.interactiveWorkersCanceled': (sample) => sample.server.interactiveWorkers?.jobs?.canceled ?? null,
    'server.interactiveWorkersFailures': (sample) => sample.server.interactiveWorkers?.jobs?.failures ?? null,
    'server.interactiveWorkersCacheBytes': (sample) => sample.server.interactiveWorkers?.jobs?.cacheBytes ?? null,
    'server.interactiveWorkersCompactEntries': (sample) =>
      sample.server.interactiveWorkers?.jobs?.compactEntries ?? null,
    'server.interactiveWorkersCompactBytes': (sample) => sample.server.interactiveWorkers?.jobs?.compactBytes ?? null,
    'server.interactiveWorkersOversizedCompact': (sample) =>
      sample.server.interactiveWorkers?.jobs?.oversizedCompact ?? null,
    'server.interactiveWorkersPeakHeapBytes': (sample) =>
      mbToBytes(sample.server.interactiveWorkers?.jobs?.peakHeapUsedMB ?? null),
    'server.interactiveStreamsActive': (sample) => sample.server.interactiveWorkers?.streamsActive ?? null,
    'server.interactiveStreamsQueued': (sample) => sample.server.interactiveWorkers?.streamsQueued ?? null,
    'server.interactiveStreamsMaxStreams': (sample) => sample.server.interactiveWorkers?.maxStreams ?? null,
    'server.interactiveStreamHighWaterBytes': (sample) =>
      sample.server.interactiveWorkers?.streamHighWaterBytes ?? null,
    'server.interactiveStreamBytesTotal': (sample) => sample.server.interactiveWorkers?.streamBytesTotal ?? null,
    'server.interactiveStreamCount': (sample) => sample.server.interactiveWorkers?.streamCount ?? null,
    'server.interactiveWorkersSpawns': (sample) => sample.server.interactiveWorkers?.workerSpawns ?? null,
    'server.interactiveWorkersSpawnFailures': (sample) => sample.server.interactiveWorkers?.workerSpawnFailures ?? null,
    'server.interactiveWorkersSpawnBackoffs': (sample) => sample.server.interactiveWorkers?.workerSpawnBackoffs ?? null,
    'server.interactiveWorkersCrashBackoffs': (sample) => sample.server.interactiveWorkers?.workerCrashBackoffs ?? null,
    'server.interactiveWorkersSpawnMsMax': (sample) => sample.server.interactiveWorkers?.workerSpawnMsMax ?? null,
    'server.interactiveWorkersColdRequests': (sample) => sample.server.interactiveWorkers?.workerColdRequests ?? null,
    'server.interactiveWorkersHotRequests': (sample) => sample.server.interactiveWorkers?.workerHotRequests ?? null,
    'server.interactiveWorkersRequestWaitMsMax': (sample) =>
      sample.server.interactiveWorkers?.workerRequestWaitMsMax ?? null,
    'server.interactiveWorkersTimeouts': (sample) => sample.server.interactiveWorkers?.workerTimeouts ?? null,
    'server.interactiveWorkersStartupTimeouts': (sample) =>
      sample.server.interactiveWorkers?.workerStartupTimeouts ?? null,
    'server.interactiveWorkersQueueTimeouts': (sample) => sample.server.interactiveWorkers?.workerQueueTimeouts ?? null,
    'server.interactiveWorkersRestarts': (sample) => sample.server.interactiveWorkers?.workerRestarts ?? null,
    'server.liveRuns': (sample) => sample.server.interactiveWorkers?.liveRuns?.runs ?? null,
    'server.liveRunItems': (sample) => sample.server.interactiveWorkers?.liveRuns?.items ?? null,
    'server.liveRunBytes': (sample) => sample.server.interactiveWorkers?.liveRuns?.bytes ?? null,
    'server.sqliteCacheSizeKib': (sample) => sample.server.disk.sqlite?.cacheSizeKib ?? null,
    'server.sqliteCacheBytes': (sample) => {
      const kib = sample.server.disk.sqlite?.cacheSizeKib;
      return typeof kib === 'number' && Number.isFinite(kib) ? Math.abs(kib) * 1024 : null;
    },
    'server.sqlitePageCount': (sample) => sample.server.disk.sqlite?.pageCount ?? null,
    'server.sqliteFreelistCount': (sample) => sample.server.disk.sqlite?.freelistCount ?? null,
    'server.cacheTranscriptEntries': (sample) => sample.server.caches.transcript.entries,
    'server.cacheTranscriptBytes': (sample) => sample.server.caches.transcript.bytes,
    'server.cacheCompactEntries': (sample) => sample.server.caches.compact?.entries ?? null,
    'server.cacheCompactBytes': (sample) => sample.server.caches.compact?.bytes ?? null,
    'server.cacheCompactOversized': (sample) => sample.server.caches.compact?.oversized ?? null,
    'server.cacheDetailEntries': (sample) => sample.server.caches.detail.entries,
    'server.cacheDetailBytes': (sample) => sample.server.caches.detail.bytes,
    'server.cacheSummaryEntries': (sample) => sample.server.caches.summary.entries,
    'server.projectionLayoutEntries': (sample) => sample.server.projection?.layout?.entries ?? null,
    'server.projectionLayoutBytes': (sample) => sample.server.projection?.layout?.bytes ?? null,
    'server.projectionBaseOrderEntries': (sample) => sample.server.projection?.baseOrder?.entries ?? null,
    'server.projectionBaseOrderBytes': (sample) => sample.server.projection?.baseOrder?.bytes ?? null,
    'server.projectionStatsEntries': (sample) => sample.server.projection?.stats?.entries ?? null,
    'server.projectionLayoutBuilds': (sample) => sample.server.projection?.builds?.layout ?? null,
    'server.projectionBaseOrderBuilds': (sample) => sample.server.projection?.builds?.baseOrder ?? null,
    'server.projectionStatsRebuilds': (sample) => sample.server.projection?.builds?.stats ?? null,
    'server.diskReadModelBytes': (sample) => sample.server.disk.readModelBytes,
    'server.diskReadModelWriteBytes': (sample) => sample.server.disk.readModelWriteBytes,
    'server.readModelStoreDbBytes': (sample) => sample.server.readModelStore?.dbBytes ?? null,
    'server.readModelStoreWalBytes': (sample) => sample.server.readModelStore?.walBytes ?? null,
    'server.readModelStoreShmBytes': (sample) => sample.server.readModelStore?.shmBytes ?? null,
    'server.readModelStoreBytes': (sample) => sample.server.readModelStore?.totalBytes ?? null,
    'server.readModelStoreCacheBytes': (sample) => sample.server.readModelStore?.cacheBytes ?? null,
    'server.readModelStoreMmapBytes': (sample) => sample.server.readModelStore?.mmapSizeBytes ?? null,
    'server.readModelStoreFreelistCount': (sample) => sample.server.readModelStore?.freelistCount ?? null,
    'server.readModelStoreWrites': (sample) => sample.server.readModelStore?.writes ?? null,
    'server.readModelStoreWriteBytes': (sample) => sample.server.readModelStore?.writeBytes ?? null,
    'server.readModelStoreCheckpoints': (sample) => sample.server.readModelStore?.checkpoints ?? null,
    'server.readModelStoreCheckpointTruncates': (sample) => sample.server.readModelStore?.checkpointTruncates ?? null,
    'server.readModelStoreLoading': (sample) => {
      const store = sample.server.readModelStore;
      return store ? (store.loading ? 1 : 0) : null;
    },
    'server.readModelStoreFallback': (sample) => {
      const store = sample.server.readModelStore;
      return store ? (store.fallback ? 1 : 0) : null;
    },
    'server.readModelStoreQueuedSessions': (sample) => sample.server.readModelStore?.queued?.sessions ?? null,
    'server.readModelStoreQueuedIgnored': (sample) => sample.server.readModelStore?.queued?.ignored ?? null,
    'server.readModelStoreQueuedPaths': (sample) => {
      const queued = sample.server.readModelStore?.queued;
      return queued ? (queued.paths ? 1 : 0) : null;
    },
    'server.readModelStoreQueuedTouch': (sample) => {
      const queued = sample.server.readModelStore?.queued;
      return queued ? (queued.touch ? 1 : 0) : null;
    },
    'server.readModelStorePersistRunning': (sample) => {
      const queued = sample.server.readModelStore?.queued;
      return queued ? (queued.persistRunning ? 1 : 0) : null;
    },
    'server.diskCostsDbBytes': (sample) => sample.server.disk.costs.dbBytes,
    'server.diskCostsWalBytes': (sample) => sample.server.disk.costs.walBytes,
    'server.diskCostsShmBytes': (sample) => sample.server.disk.costs.shmBytes,
    'server.diskCostsReaderCacheKib': (sample) => sample.server.disk.costs.readerCacheKib ?? null,
    'server.diskCostsWriterCacheKib': (sample) => sample.server.disk.costs.writerCacheKib ?? null,
    'server.diskCostsMmapBytes': (sample) => sample.server.disk.costs.mmapSizeBytes ?? null,
    'server.diskCostsBytes': (sample) =>
      sample.server.disk.costs.dbBytes + sample.server.disk.costs.walBytes + sample.server.disk.costs.shmBytes,
    'server.openRuns': (sample) => sample.server.queues.runs.open,
    'server.drainableRuns': (sample) => sample.server.queues.runs.drainable,
    'server.activeTasks': (sample) => sample.server.queues.runs.activeTasks,
    'server.wsClients': (sample) => sample.server.queues.hub.clients,
    'server.wsViewingOnlyClients': (sample) => sample.server.queues.hub.viewingOnlyClients,
    'server.wsPendingActivity': (sample) => sample.server.queues.hub.pendingActivity,
    'server.wsBroadcasts': (sample) => sample.server.queues.hub.broadcasts ?? null,
    'server.wsBroadcastFrames': (sample) => sample.server.queues.hub.broadcastFrames ?? null,
    'server.wsBroadcastBytes': (sample) => sample.server.queues.hub.broadcastBytes ?? null,
    'server.wsBufferedBytes': (sample) => sample.server.queues.hub.bufferedAmountBytes,
    'server.wsMaxBufferedBytes': (sample) => sample.server.queues.hub.maxBufferedAmountBytes,
    'server.wsOutboundQueuedBytes': (sample) => sample.server.queues.hub.outboundQueuedBytes ?? null,
    'server.wsOutboundQueuedFrames': (sample) => sample.server.queues.hub.outboundQueuedFrames ?? null,
    'server.wsOutboundMaxQueuedBytes': (sample) => sample.server.queues.hub.outboundMaxQueuedBytes ?? null,
    'server.wsOutboundMaxQueuedFrames': (sample) => sample.server.queues.hub.outboundMaxQueuedFrames ?? null,
    'server.wsOutboundCoalescedFrames': (sample) => sample.server.queues.hub.outboundCoalescedFrames ?? null,
    'server.wsResyncActive': (sample) => sample.server.queues.hub.resyncActive ?? null,
    'server.sessionsChangesRequests': (sample) => sample.server.sessionsChanges?.requests ?? null,
    'server.sessionsChangesBuilds': (sample) => sample.server.sessionsChanges?.builds ?? null,
    'server.sessionsChangesCoalesced': (sample) => sample.server.sessionsChanges?.coalesced ?? null,
    'server.sessionsChangesProjectsCalls': (sample) => sample.server.sessionsChanges?.projectsCalls ?? null,
    'server.sessionsChangesInFlight': (sample) => sample.server.sessionsChanges?.inFlight ?? null,
    'server.sessionsChangesMaxInFlight': (sample) => sample.server.sessionsChanges?.maxInFlight ?? null,
    'server.runSpoolRuns': (sample) => sample.server.queues.runSpool?.runs ?? null,
    'server.runSpoolBytes': (sample) => sample.server.queues.runSpool?.spoolBytes ?? null,
    'server.runSpoolPendingBytes': (sample) => sample.server.queues.runSpool?.pendingBytes ?? null,
    'server.runSpoolGlobalBytes': (sample) => sample.server.queues.runSpool?.globalBytes ?? null,
    'server.runSpoolCompactions': (sample) => sample.server.queues.runSpool?.compactions ?? null,
    'server.runSpoolHardTerminations': (sample) => sample.server.queues.runSpool?.hardTerminations ?? null,
    'server.runSpoolWriteFailures': (sample) => sample.server.queues.runSpool?.writeFailures ?? null,
    'server.runSpoolResyncActive': (sample) => sample.server.queues.runSpool?.resyncActive ?? null,
    diskTotalBytes: (sample) => sample.diskStateBytes,
  };
}

export function summarizeLedgerSamples(samples, numericPaths, driftCfg, rates = null, sustainedWindowSamples = 3) {
  const windowSamples =
    Number.isInteger(sustainedWindowSamples) && sustainedWindowSamples > 0 ? sustainedWindowSamples : 3;
  const sampleAtTimes = samples.map((sample) => Date.parse(sample.at));
  const firstSampleAtMs = sampleAtTimes[0];
  const lastSampleAtMs = sampleAtTimes[sampleAtTimes.length - 1];
  const summary = {};
  for (const [metric, read] of Object.entries(numericPaths)) {
    const rawValues = samples.map((sample) => {
      const value = read(sample);
      return typeof value === 'number' && Number.isFinite(value) ? value : null;
    });
    const points = [];
    rawValues.forEach((value, index) => {
      if (value !== null) points.push({ atMs: sampleAtTimes[index], value });
    });
    if (points.length === 0) continue;
    const values = points.map((point) => point.value);
    const sorted = [...values].sort((a, b) => a - b);
    summary[metric] = {
      first: values[0],
      last: values[values.length - 1],
      min: sorted[0],
      max: sorted[sorted.length - 1],
      median: sorted[Math.floor(sorted.length / 2)],
      drift: values[values.length - 1] - values[0],
      sustainedMax: sustainedPeak(rawValues, windowSamples),
      trend: computeSteadyTrend(points, {
        ...driftCfg,
        startAtMs: firstSampleAtMs,
        endAtMs: lastSampleAtMs,
      }),
    };
  }
  // Write bytes per hour is a rate over the sampling window; expose it as a
  // constant summary series so absolute ceilings can be checked like samples.
  if (rates && typeof rates === 'object') {
    for (const [metric, rate] of Object.entries(rates)) {
      if (typeof rate !== 'number' || !Number.isFinite(rate)) continue;
      const ratePoints = [];
      samples.forEach((_, index) => {
        if (Number.isFinite(sampleAtTimes[index])) {
          ratePoints.push({ atMs: sampleAtTimes[index], value: rate });
        }
      });
      summary[metric] = {
        first: rate,
        last: rate,
        min: rate,
        max: rate,
        median: rate,
        drift: 0,
        sustainedMax: sustainedPeak(
          samples.map((_, index) => (Number.isFinite(sampleAtTimes[index]) ? rate : null)),
          windowSamples,
        ),
        trend: computeSteadyTrend(ratePoints, {
          ...driftCfg,
          startAtMs: firstSampleAtMs,
          endAtMs: lastSampleAtMs,
        }),
      };
    }
  }
  return summary;
}

export function buildDriftWindow({ driftCfg, driftMetricKeys, samples, summary, startedAtMs, elapsedHours }) {
  const firstSampleAtMs = samples[0] ? Date.parse(samples[0].at) : undefined;
  const lastSampleAtMs = samples.length ? Date.parse(samples[samples.length - 1].at) : undefined;
  return {
    config: {
      method: driftCfg.method ?? 'median-bucket-ols',
      warmupHours: driftCfg.warmupHours,
      minWindowHours: driftCfg.minWindowHours,
      bucketMinutes: driftCfg.bucketMinutes,
      zeroDrift: driftCfg.zeroDrift,
    },
    startAt: samples[0]?.at ?? null,
    endAt: samples[samples.length - 1]?.at ?? null,
    startAtMs: Number.isFinite(firstSampleAtMs) ? firstSampleAtMs : null,
    endAtMs: Number.isFinite(lastSampleAtMs) ? lastSampleAtMs : null,
    windowStartAt:
      startedAtMs != null && Number.isFinite(driftCfg.warmupHours)
        ? new Date(startedAtMs + driftCfg.warmupHours * 3_600_000).toISOString()
        : null,
    elapsedHours,
    metrics: Object.fromEntries(
      driftMetricKeys.map((metric) => {
        const trend = summary[metric]?.trend ?? null;
        return [
          metric,
          trend
            ? {
                sampleCount: trend.sampleCount,
                bucketCount: trend.bucketCount,
                windowStartAt: trend.windowStartAt,
                windowEndAt: trend.windowEndAt,
                windowHours: trend.windowHours,
                slopePerHour: trend.slopePerHour,
                sustainedDriftPerHour: trend.sustainedDriftPerHour,
              }
            : null,
        ];
      }),
    ),
  };
}

export function buildLedgerFailureReport({
  error,
  errorAtMs = Date.now(),
  samples = [],
  numericPaths = createLedgerNumericPaths(),
  driftCfg = {},
  mode = 'ci',
  soakSmoke = false,
  samplesCount = 0,
  intervalMs = 1000,
  warmupMs = 2000,
  protocol = null,
  driftMetricKeys = [],
  steadyEnabled = false,
  steadyReady = true,
  steadyDiag = null,
  setupFailure = null,
  observerReady = false,
  indexStatus = null,
  sessionIds = [],
  activeId = null,
  pageErrors = [],
  startedAtMs = null,
  startedAt = null,
  initialServer = null,
  initialDiskBytes = 0,
  initialReadModelWrites = 0,
  initialReadModelWriteBytes = 0,
  initialStoreWrites = 0,
  initialStoreWriteBytes = 0,
  platform = process.platform,
  arch = process.arch,
  node = process.version,
  chromium = null,
  git = {},
  budgetFile = null,
} = {}) {
  const errorMessage = error instanceof Error ? error.message : String(error ?? 'runnerError');
  const errorName = error instanceof Error ? error.name : 'Error';
  const errorStack = error instanceof Error ? (error.stack ?? null) : null;
  const finalServer = samples[samples.length - 1]?.server ?? initialServer;
  const finalDiskBytes = samples[samples.length - 1]?.diskStateBytes ?? initialDiskBytes;
  const durationMs = startedAtMs != null ? Math.max(0, errorAtMs - startedAtMs) : 0;
  const sampleHours = durationMs > 0 ? durationMs / 3_600_000 : 0;
  const perHour = (value) => (sampleHours > 0 ? value / sampleHours : 0);
  const readModelWritesDelta = (finalServer?.disk?.readModelWrites ?? 0) - initialReadModelWrites;
  const readModelWriteBytesDelta = (finalServer?.disk?.readModelWriteBytes ?? 0) - initialReadModelWriteBytes;
  const storeWritesDelta = (finalServer?.readModelStore?.writes ?? 0) - initialStoreWrites;
  const storeWriteBytesDelta = (finalServer?.readModelStore?.writeBytes ?? 0) - initialStoreWriteBytes;
  const rates = {
    'server.readModelWriteBytesPerHour': perHour(readModelWriteBytesDelta),
    'server.readModelStoreWriteBytesPerHour': perHour(storeWriteBytesDelta),
    'server.readModelStoreWritesPerHour': perHour(storeWritesDelta),
  };
  const sustainedWindowSamples = protocol?.earlyStop?.ledger?.absoluteConsecutiveSamples ?? 3;
  const summary = summarizeLedgerSamples(samples, numericPaths, driftCfg, rates, sustainedWindowSamples);
  const soakTargetHours = Number(protocol?.soakHours ?? 8);
  const stop = {
    kind: 'runnerError',
    reason: errorMessage,
    detail: errorMessage,
    at: new Date(errorAtMs).toISOString(),
    elapsedMs: durationMs,
    elapsedHours: sampleHours,
    collectedSamples: samples.length,
  };
  const skipDrift = mode === 'soak' && soakSmoke;
  const soak = {
    targetHours: soakTargetHours,
    elapsedHours: sampleHours,
    completed: false,
    stoppedEarly: true,
    stop,
    smoke: soakSmoke,
    samples: samplesCount,
    collectedSamples: samples.length,
    intervalMs,
    driftWindow: buildDriftWindow({
      driftCfg,
      driftMetricKeys,
      samples,
      summary,
      startedAtMs,
      elapsedHours: sampleHours,
    }),
    driftChecked: !skipDrift,
  };
  const checks = {
    observerReady,
    clientRssMeasured: platform === 'win32' || summary['client.rssBytes'] !== undefined,
    pageErrorsClean: pageErrors.length === 0,
    steadyStateReady: steadyEnabled ? Boolean(steadyReady && !setupFailure && startedAtMs != null) : true,
    earlyStopClean: false,
    soakDurationSatisfied: soakDurationSatisfied({ mode, soakSmoke, soak }),
  };
  const steady = steadyDiag && typeof steadyDiag === 'object' ? { ...steadyDiag } : { enabled: steadyEnabled };
  if (setupFailure && steady.failure === undefined) steady.failure = setupFailure.detail ?? 'failed';
  const failures = [];
  if (!observerReady) {
    failures.push({ tier: 'setup', metric: 'observerReady', actual: false, allowed: true, kind: 'required' });
  }
  if (platform !== 'win32' && summary['client.rssBytes'] === undefined) {
    failures.push({
      tier: 'setup',
      metric: 'client.rssBytes',
      actual: null,
      allowed: 'measurable',
      kind: 'required',
    });
  }
  if (setupFailure) {
    failures.push({
      tier: 'soak',
      metric: setupFailure.metric ?? 'steadyStateReady',
      actual: setupFailure.detail ?? 'failed',
      allowed: true,
      kind: 'required',
      message: setupFailure.message ?? `soak 稳态未就绪：${setupFailure.detail ?? 'failed'}`,
    });
  }
  failures.push({
    tier: 'runner',
    metric: 'runnerError',
    actual: errorMessage,
    allowed: 'none',
    kind: 'required',
    message: `runner 异常：${errorMessage}`,
  });
  failures.push({
    tier: 'soak',
    metric: 'soakEarlyStop',
    actual: stop.kind,
    allowed: 'none',
    kind: 'required',
    message: `soak 运行异常中止（${stop.kind}）：${errorMessage}`,
  });
  return {
    kind: 'perf-ledger',
    version: 1,
    createdAt: new Date(errorAtMs).toISOString(),
    startedAt: startedAt ?? new Date(startedAtMs ?? errorAtMs).toISOString(),
    durationMs,
    runnerError: { name: errorName, message: errorMessage, stack: errorStack },
    environment: {
      ...git,
      platform,
      arch,
      node,
      chromium,
      viewport: '1440x900',
      corpus: 'tests/e2e/corpus.ts',
      observe: true,
      mode,
      soakSmoke,
      samples: samplesCount,
      intervalMs,
      warmupMs,
    },
    soak,
    setup: {
      indexStatus,
      observerReady,
      sessionRows: sessionIds?.length ?? 0,
      activeSession: Boolean(activeId),
      steady,
      ...(setupFailure ? { setupFailure } : {}),
      initialDiskBytes,
      finalDiskBytes,
      diskDeltaBytes: finalDiskBytes - initialDiskBytes,
      readModelWrites: readModelWritesDelta,
      readModelWriteBytes: readModelWriteBytesDelta,
      readModelStoreWrites: storeWritesDelta,
      readModelStoreWriteBytes: storeWriteBytesDelta,
      readModelWriteBytesPerHour: perHour(readModelWriteBytesDelta),
      readModelStoreWriteBytesPerHour: perHour(storeWriteBytesDelta),
    },
    summary,
    samples,
    pageErrors,
    checks,
    budgets: {
      mode,
      ...(budgetFile ? { file: budgetFile } : {}),
      checked: [],
      missing: [],
      driftSkipped: skipDrift,
      failures,
      pass: false,
    },
    pass: false,
  };
}
