/**
 * W0 performance ledger (baseline + budget check).
 *
 * Fixed protocol: isolated generated corpus under `tmp/perf-ledger`, production
 * web bundle built with `HERMIT_PERF_OBSERVE=1`, headless Chromium 1440x900,
 * fixed warmup then N samples while appending one transcript row per sample.
 *
 *   pnpm perf:build
 *   pnpm perf:ledger --check --mode ci --out tmp/perf-ledger-ci.json
 *
 * Writes JSON with per-sample client (heap/committed/RSS, DOM, listeners,
 * timers, snapshots), server (main/worker-isolate heap, buffers, caches,
 * SQLite, disk sizes and read-model write bytes, event loop delay, queue
 * depths) and summary first/last/min/max/drift values. Warmup waits for the
 * read model to persist and stay quiet across its debounce; `--check` fails
 * when the observer is missing or a required client metric could not be read.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { argValue, flag, gitInfo, repoRoot, sleep, startPerfSandbox } from './perf-sandbox.mjs';
import { enforcePerfNodeVersion } from './perf-node-version.mjs';
import { computeSteadyTrend } from './perf-drift.mjs';
import { writeJsonNoClobber } from './perf-abort-marker.mjs';
import {
  buildDriftWindow,
  buildLedgerFailureReport,
  createLedgerNumericPaths,
  summarizeLedgerSamples,
} from './perf-ledger-report.mjs';
import { hasInitialRender, nextSteadyState, quietSignature } from './perf-steady.mjs';
import { collectStableRenderSample } from './perf-sampling.mjs';
import {
  createGuardState,
  driftEvaluationDue,
  soakDurationSatisfied,
  soakPasses,
  updateGuard,
} from './perf-soak-guard.mjs';

const samplesArg = Number(argValue('samples', '10'));
const samplesCount = Number.isFinite(samplesArg) && samplesArg > 0 ? Math.round(samplesArg) : 10;
const intervalMs = Number(argValue('interval-ms', '1000')) || 1000;
const warmupMs = Number(argValue('warmup-ms', '2000')) || 2000;
const outFile = path.resolve(repoRoot, argValue('out', path.join(repoRoot, 'tmp', 'perf-ledger.json')));
const budgetFile = path.resolve(
  repoRoot,
  argValue('budgets', path.join(repoRoot, 'tests', 'perf', 'perf-budgets.json')),
);
const abortFileArg = argValue('abort-file', '');
const abortFile = abortFileArg ? path.resolve(repoRoot, abortFileArg) : null;
const stateFileArg = argValue('state-file', '');
const stateFile = stateFileArg ? path.resolve(repoRoot, stateFileArg) : null;
const snapshotOnStaleArg = argValue('heap-snapshot-on-stale', '');
const snapshotOnStale = snapshotOnStaleArg ? path.resolve(repoRoot, snapshotOnStaleArg) : null;
const check = flag('check');
const mode = argValue('mode', 'ci');
const soakSmoke = flag('soak-smoke');
let budgetConfig = null;
try {
  budgetConfig = JSON.parse(readFileSync(budgetFile, 'utf8'));
} catch {
  /* the check path reports a missing/malformed budget file */
}
const protocol = budgetConfig?.protocol ?? null;
const steadyCfg = protocol?.soakSteadyState ?? {
  modes: ['soak'],
  quietMs: 10_000,
  pollMs: 250,
  readyTimeoutMs: 120_000,
  probeTimeoutMs: 120_000,
  waitReadModelAfterProbe: true,
};
const driftCfg = protocol?.soakDrift ?? {
  method: 'median-bucket-ols',
  warmupHours: 2,
  minWindowHours: 4,
  bucketMinutes: 5,
  zeroDrift: { baselineBuckets: 5, confirmBuckets: 3, epsilon: 0 },
};
const earlyCfg = protocol?.earlyStop?.ledger ?? {
  pollMs: 1000,
  hardCheckPollMs: 500,
  absoluteConsecutiveSamples: 3,
  driftEvaluateMs: 600_000,
  driftConfirmEvaluations: 3,
};
const steadyEnabled = mode === 'soak' && (Array.isArray(steadyCfg.modes) ? steadyCfg.modes.includes('soak') : true);

function writeJsonAtomic(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, file);
}

let signalStop = null;
const onSignal = (signal) => {
  if (!signalStop) signalStop = signal;
};
process.on('SIGTERM', onSignal);
process.on('SIGINT', onSignal);

let ownAbortMarker = null;
let receivedAbort = false;
function readAbortMarker() {
  if (!abortFile || !existsSync(abortFile)) return null;
  try {
    const parsed = JSON.parse(readFileSync(abortFile, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}
function abortFromOthers() {
  const marker = readAbortMarker();
  if (!marker) return null;
  if (ownAbortMarker && marker.source === 'ledger' && marker.at === ownAbortMarker.at) return null;
  receivedAbort = true;
  return marker;
}
function writeAbortMarker(marker) {
  if (!abortFile || ownAbortMarker) return false;
  const result = writeJsonNoClobber(abortFile, marker);
  if (!result.written) return false;
  ownAbortMarker = marker;
  return true;
}

enforcePerfNodeVersion({ repoRoot, budgetsFile: budgetFile });

function walkFiles(dir, suffix, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, suffix, out);
    else if (entry.name.endsWith(suffix)) out.push(full);
  }
  return out;
}

function transcriptFile(claudeDir, sessionId) {
  return walkFiles(path.join(claudeDir, 'projects'), '.jsonl').find(
    (file) => path.basename(file) === `${sessionId}.jsonl`,
  );
}

let rowSeq = 0;
function appendRow(claudeDir, sessionId) {
  const file = transcriptFile(claudeDir, sessionId);
  if (!file) return false;
  const lines = readFileSync(file, 'utf8').trimEnd().split('\n');
  let last = null;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(lines[i]);
      if (parsed && typeof parsed === 'object') {
        last = parsed;
        break;
      }
    } catch {
      /* skip malformed tail */
    }
  }
  rowSeq += 1;
  const row = {
    type: 'user',
    sessionId,
    isSidechain: false,
    isMeta: false,
    uuid: `perf-ledger-${rowSeq}-${randomUUID()}`,
    parentUuid: last?.uuid ?? null,
    timestamp: new Date(Date.now() + rowSeq).toISOString(),
    permissionMode: 'default',
    cwd: last?.cwd ?? repoRoot,
    message: { role: 'user', content: `perf ledger ${rowSeq}` },
  };
  writeFileSync(file, `${JSON.stringify(row)}\n`, { flag: 'a' });
  return true;
}

function trackedDiskBytes(server) {
  const storeBytes = server.readModelStore?.totalBytes ?? 0;
  return (
    server.disk.readModelBytes +
    storeBytes +
    server.disk.costs.dbBytes +
    server.disk.costs.walBytes +
    server.disk.costs.shmBytes
  );
}

let sandbox = null;
let browser = null;
let report = null;
let reportWritten = false;
let indexStatus = null;
const pageErrors = [];
let observerReady = false;
let sessionIds = [];
let activeId = null;
let setupFailure = null;
let steadyReady = true;
let steadyDiag = { enabled: steadyEnabled };
let preSampleStop = null;
let rawStop = null;
let initialServer = null;
let initialDiskBytes = 0;
let initialReadModelWrites = 0;
let initialReadModelWriteBytes = 0;
let initialStoreWrites = 0;
let initialStoreWriteBytes = 0;
let previousDiskBytes = 0;
let startedAtMs = null;
let startedAt = null;
const samples = [];
const numericPaths = createLedgerNumericPaths();

try {
  sandbox = await startPerfSandbox('ledger');
  if (stateFile) {
    writeJsonAtomic(stateFile, {
      kind: 'perf-ledger',
      sandboxDir: sandbox.sandbox,
      serverChildPid: sandbox.child?.pid ?? null,
      httpPort: sandbox.port ?? null,
      browserPid: null,
      at: new Date().toISOString(),
    });
  }
  indexStatus = await sandbox.waitReady();
  browser = await chromium.launch({
    headless: true,
    args: ['--enable-precise-memory-info'],
  });
  const context = await browser.newContext({
    locale: 'zh-CN',
    timezoneId: 'UTC',
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    reducedMotion: 'reduce',
  });
  const page = await context.newPage();
  let pageErrorBaseline = 0;
  let pageCrash = false;
  let pageClosed = false;
  let browserDisconnected = false;
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  page.on('crash', () => {
    pageCrash = true;
  });
  page.on('close', () => {
    pageClosed = true;
  });
  browser.on('disconnected', () => {
    browserDisconnected = true;
  });
  const cdp = await context.newCDPSession(page);
  const browserCdp = await browser.newBrowserCDPSession();
  await cdp.send('HeapProfiler.enable');
  await cdp.send('Performance.enable');

  async function currentBrowserPid() {
    try {
      const info = await browserCdp.send('SystemInfo.getProcessInfo');
      return (info.processInfo ?? []).find((entry) => entry.type === 'browser')?.id ?? null;
    } catch {
      return null;
    }
  }
  const browserPid = await currentBrowserPid();
  if (stateFile) {
    writeJsonAtomic(stateFile, {
      kind: 'perf-ledger',
      sandboxDir: sandbox.sandbox,
      serverChildPid: sandbox.child?.pid ?? null,
      httpPort: sandbox.port ?? null,
      browserPid,
      at: new Date().toISOString(),
    });
  }

  await page.goto(`${sandbox.baseUrl}/?token=${encodeURIComponent(sandbox.token)}`, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForSelector('.sidebar', { timeout: 30_000 });
  observerReady = await page
    .waitForFunction(() => Boolean(window.__hermitPerf), { timeout: 10_000 })
    .then(() => true)
    .catch(() => false);

  const preSampleStopRef = { stop: null };

  async function checkHard() {
    if (signalStop) {
      return { kind: 'signal', reason: `收到 ${signalStop}`, signal: signalStop, atMs: Date.now() };
    }
    const marker = abortFromOthers();
    if (marker) {
      return {
        kind: 'aborted',
        reason: typeof marker.reason === 'string' ? marker.reason : 'aborted',
        source: marker.source ?? null,
        atMs: Date.now(),
      };
    }
    if (pageErrors.length > pageErrorBaseline) {
      return {
        kind: 'hard',
        reason: 'pageError',
        detail: pageErrors[pageErrorBaseline],
        atMs: Date.now(),
      };
    }
    if (pageCrash) return { kind: 'hard', reason: 'pageCrash', atMs: Date.now() };
    if (pageClosed) return { kind: 'hard', reason: 'pageClosed', atMs: Date.now() };
    if (browserDisconnected) return { kind: 'hard', reason: 'browserDisconnected', atMs: Date.now() };
    if (sandbox.child?.exitCode !== null && sandbox.child?.exitCode !== undefined) {
      return {
        kind: 'hard',
        reason: 'serverExited',
        detail: { exitCode: sandbox.child.exitCode, signalCode: sandbox.child.signalCode },
        atMs: Date.now(),
      };
    }
    if (sandbox.child?.signalCode !== null && sandbox.child?.signalCode !== undefined) {
      return {
        kind: 'hard',
        reason: 'serverExited',
        detail: { exitCode: sandbox.child.exitCode, signalCode: sandbox.child.signalCode },
        atMs: Date.now(),
      };
    }
    if (observerReady && page) {
      try {
        const alive = await page.evaluate(() =>
          Boolean(window.__hermitPerf && window.__hermitPerf.status && window.__hermitPerf.sample),
        );
        if (!alive) return { kind: 'hard', reason: 'observerLost', atMs: Date.now() };
      } catch (error) {
        return { kind: 'hard', reason: 'observerLost', detail: String(error), atMs: Date.now() };
      }
    }
    return null;
  }

  async function waitOrStop(ms) {
    const end = Date.now() + ms;
    const pollMs = earlyCfg.hardCheckPollMs ?? 500;
    while (true) {
      const stop = await checkHard();
      if (stop) return stop;
      const left = end - Date.now();
      if (left <= 0) return null;
      await sleep(Math.min(pollMs, left));
    }
  }

  async function collectServer() {
    const response = await fetch(`${sandbox.baseUrl}/api/diagnostics/perf`, { headers: sandbox.headers });
    if (!response.ok) throw new Error(`perf endpoint returned ${response.status}`);
    return response.json();
  }

  // The read model persists on an 8s debounce. Wait for its first write and a
  // full debounce-quiet window so every sample sees a settled disk baseline
  // instead of the projection appearing midway through the run.
  async function waitForReadModelSettled() {
    const deadline = Date.now() + 45_000;
    let lastWrites = -1;
    let stableSince = Date.now();
    let latest = null;
    while (Date.now() < deadline) {
      if (steadyEnabled) {
        const stop = await checkHard();
        if (stop) {
          preSampleStopRef.stop = stop;
          return latest;
        }
      }
      latest = await collectServer();
      const writes = latest.disk?.readModelWrites ?? 0;
      if (writes > 0) {
        if (writes !== lastWrites) {
          lastWrites = writes;
          stableSince = Date.now();
        } else if (Date.now() - stableSince >= 9_000) {
          return latest;
        }
      }
      await sleep(250);
    }
    throw new Error(`read model did not settle before warmup deadline: ${JSON.stringify(latest?.disk ?? null)}`);
  }

  const firstRow = page.locator('.session-row').first();
  await firstRow.waitFor({ timeout: 30_000 });
  sessionIds = await page
    .locator('.session-row')
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-session-id')).filter(Boolean));
  activeId = sessionIds[0] ?? null;
  let beforeDetail = 0;
  if (steadyEnabled && observerReady) {
    beforeDetail = await page.evaluate(() => window.__hermitPerf.status().published.detail);
  }
  const steadyStartedAt = Date.now();
  if (activeId) {
    await firstRow.click();
  }

  if (steadyEnabled) {
    const warmupStop = await waitOrStop(warmupMs);
    if (warmupStop) preSampleStop = warmupStop;
    else {
      try {
        await waitForReadModelSettled();
      } catch (error) {
        if (!preSampleStopRef.stop) {
          setupFailure = {
            metric: 'steadyStateReady',
            detail: 'readModelSettleTimeout',
            message: String(error?.message ?? error),
          };
          steadyReady = false;
        }
      }
      if (preSampleStopRef.stop) preSampleStop = preSampleStopRef.stop;
    }
    if (!preSampleStop && !setupFailure) {
      if (!observerReady) {
        setupFailure = { metric: 'steadyStateReady', detail: 'observerNotReady' };
        steadyReady = false;
      } else {
        const pollMs = steadyCfg.pollMs ?? 250;
        const readyTimeoutMs = steadyCfg.readyTimeoutMs ?? 120_000;
        const probeTimeoutMs = steadyCfg.probeTimeoutMs ?? 120_000;

        // 1. First click's initial render must publish sessions and detail.
        const initialStartedAt = Date.now();
        let initialReady = false;
        while (Date.now() - initialStartedAt <= readyTimeoutMs) {
          const stop = await checkHard();
          if (stop) {
            preSampleStop = stop;
            break;
          }
          try {
            const status = await page.evaluate(() => window.__hermitPerf.status());
            if (hasInitialRender(status, beforeDetail)) {
              const snap = await page.evaluate(() => window.__hermitPerf.sample());
              if ((snap?.snapshots?.aliveByKind?.detail ?? 0) >= 1 || status.published.detail > beforeDetail) {
                initialReady = true;
                break;
              }
            }
          } catch (error) {
            preSampleStop = {
              kind: 'hard',
              reason: 'sampleFailed',
              detail: String(error),
              atMs: Date.now(),
            };
            break;
          }
          await sleep(pollMs);
        }
        const initialReadyMs = Date.now() - initialStartedAt;
        if (!preSampleStop && !initialReady) {
          setupFailure = { metric: 'steadyStateReady', detail: 'initialRenderTimeout' };
          steadyReady = false;
        }

        // 2. Probe appendRow must publish a new sessions snapshot.
        let probeAppended = false;
        let probeLatencyMs = null;
        if (!preSampleStop && !setupFailure) {
          const probeStartedAt = Date.now();
          let probeBefore = null;
          try {
            probeBefore = await page.evaluate(() => window.__hermitPerf.status().published.sessions);
          } catch (error) {
            preSampleStop = {
              kind: 'hard',
              reason: 'sampleFailed',
              detail: String(error),
              atMs: Date.now(),
            };
          }
          if (!preSampleStop) {
            probeAppended = activeId ? appendRow(sandbox.claudeDir, activeId) : false;
            if (!probeAppended) {
              setupFailure = { metric: 'steadyStateReady', detail: 'probeAppendFailed' };
              steadyReady = false;
            } else {
              let probeReady = false;
              while (Date.now() - probeStartedAt <= probeTimeoutMs) {
                const stop = await checkHard();
                if (stop) {
                  preSampleStop = stop;
                  break;
                }
                try {
                  const status = await page.evaluate(() => window.__hermitPerf.status());
                  if (status.published.sessions > probeBefore) {
                    probeReady = true;
                    break;
                  }
                } catch (error) {
                  preSampleStop = {
                    kind: 'hard',
                    reason: 'sampleFailed',
                    detail: String(error),
                    atMs: Date.now(),
                  };
                  break;
                }
                await sleep(pollMs);
              }
              probeLatencyMs = Date.now() - probeStartedAt;
              if (!preSampleStop && !probeReady) {
                setupFailure = { metric: 'steadyStateReady', detail: 'probePublishTimeout' };
                steadyReady = false;
              }
            }
          }
        }

        if (!preSampleStop && !setupFailure && steadyCfg.waitReadModelAfterProbe !== false && probeAppended) {
          try {
            await waitForReadModelSettled();
          } catch (error) {
            setupFailure = {
              metric: 'steadyStateReady',
              detail: 'readModelSettleAfterProbeTimeout',
              message: String(error?.message ?? error),
            };
            steadyReady = false;
          }
          if (preSampleStopRef.stop) preSampleStop = preSampleStopRef.stop;
        }

        // 3. Wait for a quiet window before starting the sampling clock.
        let quietWaitedMs = 0;
        let quietChanges = 0;
        if (!preSampleStop && !setupFailure) {
          const quietStartedAt = Date.now();
          const quietDeadline = quietStartedAt + readyTimeoutMs;
          let previousState = null;
          let lastKey = null;
          let quietReady = false;
          while (Date.now() <= quietDeadline) {
            const stop = await checkHard();
            if (stop) {
              preSampleStop = stop;
              break;
            }
            try {
              const [status, snap] = await Promise.all([
                page.evaluate(() => window.__hermitPerf.status()),
                page.evaluate(() => window.__hermitPerf.sample()),
              ]);
              const signature = quietSignature(status, snap);
              const state = nextSteadyState(previousState, signature, Date.now(), {
                quietMs: steadyCfg.quietMs ?? 10_000,
              });
              if (state.key !== lastKey) {
                quietChanges += 1;
                lastKey = state.key;
              }
              previousState = state;
              if (state.ready) {
                quietReady = true;
                break;
              }
            } catch (error) {
              preSampleStop = {
                kind: 'hard',
                reason: 'sampleFailed',
                detail: String(error),
                atMs: Date.now(),
              };
              break;
            }
            const left = quietDeadline - Date.now();
            if (left <= 0) break;
            await sleep(Math.min(pollMs, left));
          }
          quietWaitedMs = Date.now() - quietStartedAt;
          if (!preSampleStop && !quietReady) {
            setupFailure = { metric: 'steadyStateReady', detail: 'quietTimeout' };
            steadyReady = false;
          }
        }

        if (!preSampleStop && !setupFailure) {
          await page.evaluate(() => window.__hermitPerf.reset());
          const resetStatus = await page.evaluate(() => window.__hermitPerf.status());
          steadyDiag = {
            enabled: true,
            waitedMs: Date.now() - steadyStartedAt,
            quietMs: steadyCfg.quietMs ?? 10_000,
            generationAtReset: resetStatus.generation,
            publishedAtReset: resetStatus.published,
            listenersAtReset: resetStatus.listenersActive,
            timersAtReset: resetStatus.timers,
            domNodesAtReset: resetStatus.domNodes,
            probeAppended,
            initialReadyMs,
            probeLatencyMs,
            quietWaitedMs,
            quietChanges,
          };
          steadyReady = true;
        }
      }
    }
    if (setupFailure) {
      steadyDiag = { ...steadyDiag, enabled: true, failure: setupFailure.detail };
    }
  } else {
    await sleep(warmupMs);
    await waitForReadModelSettled();
    if (observerReady) await page.evaluate(() => window.__hermitPerf.reset());
    steadyDiag = { enabled: false };
  }

  async function rendererRssBytes() {
    if (process.platform === 'win32') return null;
    try {
      const info = await browserCdp.send('SystemInfo.getProcessInfo');
      let total = 0;
      let found = false;
      for (const entry of info.processInfo ?? []) {
        if (entry.type !== 'renderer') continue;
        const out = execFileSync('ps', ['-p', String(entry.id), '-o', 'rss='], { encoding: 'utf8' }).trim();
        const kb = Number(out);
        if (Number.isFinite(kb) && kb > 0) {
          total += kb * 1024;
          found = true;
        }
      }
      return found ? total : null;
    } catch {
      return null;
    }
  }

  async function collectClient() {
    const snapshot = await collectStableRenderSample({
      observerReady,
      collectGarbage: async () => {
        await cdp.send('HeapProfiler.collectGarbage');
        await sleep(60);
        await cdp.send('HeapProfiler.collectGarbage');
        await sleep(40);
      },
      read: () =>
        page.evaluate(() => ({
          status: window.__hermitPerf.status(),
          sample: window.__hermitPerf.sample(),
        })),
    });
    const metrics = (await cdp.send('Performance.getMetrics')).metrics.reduce((map, entry) => {
      map[entry.name] = entry.value;
      return map;
    }, {});
    return {
      snapshot,
      rssBytes: await rendererRssBytes(),
      metrics: {
        jsHeapUsedBytes: metrics.JSHeapUsedSize ?? null,
        jsHeapTotalBytes: metrics.JSHeapTotalSize ?? null,
        nodes: metrics.Nodes ?? null,
        documents: metrics.Documents ?? null,
        layoutCount: metrics.LayoutCount ?? null,
        recalcStyleCount: metrics.RecalcStyleCount ?? null,
        taskDurationSeconds: metrics.TaskDuration ?? null,
      },
    };
  }

  async function takeHeapSnapshot() {
    if (!snapshotOnStale) return;
    const chunks = [];
    const onChunk = ({ chunk }) => chunks.push(chunk);
    cdp.on('HeapProfiler.addHeapSnapshotChunk', onChunk);
    try {
      await cdp.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false });
    } finally {
      cdp.off('HeapProfiler.addHeapSnapshotChunk', onChunk);
    }
    mkdirSync(path.dirname(snapshotOnStale), { recursive: true });
    writeFileSync(snapshotOnStale, chunks.join(''));
  }

  rawStop = preSampleStop;
  const snapshotTaken = { value: false };

  if (!preSampleStop && !setupFailure) {
    initialServer = await collectServer();
    initialDiskBytes = trackedDiskBytes(initialServer);
    previousDiskBytes = initialDiskBytes;
    initialReadModelWrites = initialServer.disk?.readModelWrites ?? 0;
    initialReadModelWriteBytes = initialServer.disk?.readModelWriteBytes ?? 0;
    initialStoreWrites = initialServer.readModelStore?.writes ?? 0;
    initialStoreWriteBytes = initialServer.readModelStore?.writeBytes ?? 0;
    pageErrorBaseline = pageErrors.length;
    startedAtMs = Date.now();
    startedAt = new Date(startedAtMs).toISOString();

    const ledgerEarly = earlyCfg;
    const absoluteAllowed = budgetConfig?.soak?.ledger?.absolute ?? {};
    const driftAllowed = budgetConfig?.soak?.ledger?.driftPerHour ?? {};
    const driftMetrics = Object.keys(driftAllowed);
    let guardState = createGuardState();
    let lastDriftEvalAtMs = null;
    const driftWarmupMs = (driftCfg.warmupHours ?? 2) * 3_600_000;
    const driftMinWindowMs = (driftCfg.minWindowHours ?? 4) * 3_600_000;
    const earlyOpts = {
      absoluteConsecutiveSamples: ledgerEarly.absoluteConsecutiveSamples ?? 3,
      driftConfirmEvaluations: ledgerEarly.driftConfirmEvaluations ?? 3,
    };
    const driftEvaluateMs = ledgerEarly.driftEvaluateMs ?? 600_000;

    for (let i = 0; i < samplesCount; i += 1) {
      let appended = false;
      if (mode === 'soak') {
        const beforeAppend = await checkHard();
        if (beforeAppend) {
          rawStop = beforeAppend;
          break;
        }
        appended = activeId ? appendRow(sandbox.claudeDir, activeId) : false;
        const sleepStop = await waitOrStop(intervalMs);
        if (sleepStop) {
          rawStop = sleepStop;
          break;
        }
      } else {
        appended = activeId ? appendRow(sandbox.claudeDir, activeId) : false;
        await sleep(intervalMs);
      }
      let server;
      let client;
      if (mode !== 'soak') {
        server = await collectServer();
        client = await collectClient();
      } else {
        try {
          server = await collectServer();
          client = await collectClient();
        } catch (error) {
          rawStop = {
            kind: 'hard',
            reason: 'sampleFailed',
            detail: String(error),
            atMs: Date.now(),
          };
          break;
        }
      }
      const diskStateBytes = trackedDiskBytes(server);
      previousDiskBytes = diskStateBytes;
      const sampleAtMs = Date.now();
      const sample = {
        index: i,
        at: new Date(sampleAtMs).toISOString(),
        workload: { appendedTranscriptRow: appended },
        client,
        server,
        diskStateBytes,
        diskByteDelta: diskStateBytes - initialDiskBytes,
      };
      samples.push(sample);
      if (
        snapshotOnStale &&
        !snapshotTaken.value &&
        (sample.client.snapshot?.snapshots?.staleAliveByKind?.sessions ?? 0) > 0
      ) {
        try {
          await takeHeapSnapshot();
          snapshotTaken.value = true;
        } catch {
          /* debug snapshot best-effort */
        }
      }
      if (mode === 'soak') {
        const elapsedMs = Math.max(0, sampleAtMs - startedAtMs);
        let driftTrends = null;
        if (
          driftMetrics.length > 0 &&
          elapsedMs >= driftWarmupMs + driftMinWindowMs &&
          driftEvaluationDue(lastDriftEvalAtMs, sampleAtMs, driftEvaluateMs)
        ) {
          driftTrends = {};
          const firstSampleAtMs = Date.parse(samples[0].at);
          for (const metric of driftMetrics) {
            const read = numericPaths[metric];
            if (!read) {
              driftTrends[metric] = null;
              continue;
            }
            const points = [];
            for (const item of samples) {
              const value = read(item);
              if (typeof value === 'number' && Number.isFinite(value)) {
                points.push({ atMs: Date.parse(item.at), value });
              }
            }
            driftTrends[metric] = computeSteadyTrend(points, {
              ...driftCfg,
              startAtMs: firstSampleAtMs,
              endAtMs: sampleAtMs,
            });
          }
          lastDriftEvalAtMs = sampleAtMs;
        }
        const absoluteValues = {};
        for (const metric of Object.keys(absoluteAllowed)) {
          const read = numericPaths[metric];
          const value = read ? read(sample) : undefined;
          absoluteValues[metric] = typeof value === 'number' && Number.isFinite(value) ? value : null;
        }
        const guardResult = updateGuard(guardState, {
          nowMs: sampleAtMs,
          sampleKey: String(i),
          sampleAtMs,
          elapsedMs,
          absoluteValues,
          absoluteAllowed,
          driftTrends,
          driftAllowed,
          config: earlyOpts,
        });
        guardState = guardResult.state;
        if (guardResult.stop) {
          rawStop = guardResult.stop;
          break;
        }
      }
    }
  }

  const finishAtMs = Date.now();
  const stoppedEarly = Boolean(rawStop);
  const stopAtMs = stoppedEarly ? (Number.isFinite(rawStop.atMs) ? rawStop.atMs : finishAtMs) : finishAtMs;
  const stopDetail = stoppedEarly
    ? {
        kind: rawStop.kind ?? 'stopped',
        reason: rawStop.reason ?? rawStop.kind ?? 'stopped',
        ...(rawStop.metric ? { metric: rawStop.metric } : {}),
        ...(typeof rawStop.actual === 'number' ? { actual: rawStop.actual } : {}),
        ...(typeof rawStop.allowed === 'number' ? { allowed: rawStop.allowed } : {}),
        ...(rawStop.detail !== undefined ? { detail: rawStop.detail } : {}),
        ...(rawStop.signal ? { signal: rawStop.signal } : {}),
        ...(rawStop.source ? { source: rawStop.source } : {}),
        ...(rawStop.sampleKey !== undefined && rawStop.sampleKey !== null ? { sampleKey: rawStop.sampleKey } : {}),
        at: new Date(stopAtMs).toISOString(),
        elapsedMs: startedAtMs != null ? Math.max(0, stopAtMs - startedAtMs) : 0,
        elapsedHours: startedAtMs != null ? Math.max(0, stopAtMs - startedAtMs) / 3_600_000 : 0,
        collectedSamples: samples.length,
      }
    : null;
  const finalDiskBytes = previousDiskBytes;
  const finalServer = samples[samples.length - 1]?.server ?? initialServer;
  const durationMs = startedAtMs != null ? Math.max(0, (stoppedEarly ? stopAtMs : finishAtMs) - startedAtMs) : 0;
  const readModelWritesDelta = (finalServer?.disk?.readModelWrites ?? 0) - initialReadModelWrites;
  const readModelWriteBytesDelta = (finalServer?.disk?.readModelWriteBytes ?? 0) - initialReadModelWriteBytes;
  const storeWritesDelta = (finalServer?.readModelStore?.writes ?? 0) - initialStoreWrites;
  const storeWriteBytesDelta = (finalServer?.readModelStore?.writeBytes ?? 0) - initialStoreWriteBytes;
  const sampleHours = durationMs > 0 ? durationMs / 3_600_000 : 0;
  const soakTargetHours = Number(protocol?.soakHours ?? 8);
  if (!startedAt) startedAt = new Date(finishAtMs).toISOString();
  const perHour = (value) => (sampleHours > 0 ? value / sampleHours : 0);

  const summary = summarizeLedgerSamples(
    samples,
    numericPaths,
    driftCfg,
    {
      'server.readModelWriteBytesPerHour': perHour(readModelWriteBytesDelta),
      'server.readModelStoreWriteBytesPerHour': perHour(storeWriteBytesDelta),
      'server.readModelStoreWritesPerHour': perHour(storeWritesDelta),
    },
    earlyCfg.absoluteConsecutiveSamples ?? 3,
  );

  const skipDrift = mode === 'soak' && soakSmoke;
  const driftMetricKeys = Object.keys(budgetConfig?.soak?.ledger?.driftPerHour ?? {});
  const driftWindow = buildDriftWindow({
    driftCfg,
    driftMetricKeys,
    samples,
    summary,
    startedAtMs,
    elapsedHours: sampleHours,
  });
  const soak = {
    targetHours: soakTargetHours,
    elapsedHours: sampleHours,
    completed: !stoppedEarly && !setupFailure && sampleHours >= soakTargetHours,
    stoppedEarly,
    stop: stopDetail,
    smoke: soakSmoke,
    samples: samplesCount,
    collectedSamples: samples.length,
    intervalMs,
    driftWindow,
    driftChecked: !skipDrift,
  };

  const checks = {
    observerReady,
    clientRssMeasured: process.platform === 'win32' || summary['client.rssBytes'] !== undefined,
    pageErrorsClean: pageErrors.length === 0,
    steadyStateReady: steadyEnabled ? steadyReady && !setupFailure : true,
    earlyStopClean: !stoppedEarly,
    soakDurationSatisfied: soakDurationSatisfied({ mode, soakSmoke, soak }),
  };

  report = {
    kind: 'perf-ledger',
    version: 1,
    createdAt: new Date().toISOString(),
    startedAt,
    durationMs,
    environment: {
      ...gitInfo(),
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      chromium: browser.version(),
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
      sessionRows: sessionIds.length,
      activeSession: Boolean(activeId),
      steady: steadyDiag,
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
  };

  const setupFailures = [];
  if (!observerReady) {
    setupFailures.push({
      tier: 'setup',
      metric: 'observerReady',
      actual: false,
      allowed: true,
      kind: 'required',
    });
  }
  if (process.platform !== 'win32' && summary['client.rssBytes'] === undefined) {
    setupFailures.push({
      tier: 'setup',
      metric: 'client.rssBytes',
      actual: null,
      allowed: 'measurable',
      kind: 'required',
    });
  }
  if (setupFailure) {
    setupFailures.push({
      tier: 'soak',
      metric: 'steadyStateReady',
      actual: setupFailure.detail ?? 'failed',
      allowed: true,
      kind: 'required',
      message: setupFailure.message ?? `soak 稳态未就绪：${setupFailure.detail ?? 'failed'}`,
    });
  }
  if (stoppedEarly) {
    setupFailures.push({
      tier: 'soak',
      metric: 'soakEarlyStop',
      actual: stopDetail?.kind ?? 'stopped',
      allowed: 'none',
      kind: 'required',
      message: `soak 早停（${stopDetail?.kind ?? 'stopped'}）：${stopDetail?.reason ?? ''}`,
    });
  }
  if (check && mode === 'soak' && !soakSmoke && !soak.completed && !stoppedEarly && !setupFailure) {
    setupFailures.push({
      tier: 'soak',
      metric: 'soakDurationHours',
      actual: soak.elapsedHours,
      allowed: soak.targetHours,
      kind: 'required',
      message: `soak 只运行了 ${soak.elapsedHours.toFixed(3)}h，未达到 ${soak.targetHours}h；短时验证请显式加 --soak-smoke`,
    });
  }

  let exitCode = 0;
  if (check) {
    const budgets = budgetConfig ?? JSON.parse(readFileSync(budgetFile, 'utf8'));
    const { checkPerfBudgets } = await import('./perf-budget.mjs');
    const checkBudgets = skipDrift
      ? {
          ...budgets,
          soak: {
            ...budgets.soak,
            ledger: { ...budgets.soak?.ledger, driftPerHour: {} },
          },
        }
      : budgets;
    const checkResult = checkPerfBudgets('ledger', report, checkBudgets, mode);
    report.budgets = {
      mode,
      file: budgetFile,
      ...checkResult,
      driftSkipped: skipDrift,
      failures: [...setupFailures, ...checkResult.failures],
      pass: checkResult.pass && setupFailures.length === 0,
    };
    report.soak = { ...report.soak, driftChecked: !skipDrift };
    report.pass = soakPasses({
      mode,
      soak: report.soak,
      checks: report.checks,
      budgetsPass: report.budgets.pass,
      pageErrors,
    });
    if (!report.pass) exitCode = 1;
  } else if (setupFailures.length > 0) {
    report.budgets = {
      mode,
      file: budgetFile,
      checked: [],
      missing: [],
      failures: setupFailures,
      driftSkipped: skipDrift,
      pass: false,
    };
    report.pass = false;
    exitCode = 1;
  }

  if (exitCode !== 0 && !receivedAbort) {
    const markerMetric = stopDetail?.metric ?? setupFailure?.metric ?? null;
    writeAbortMarker({
      source: 'ledger',
      kind: stopDetail?.kind ?? (setupFailure ? 'setupFailure' : check ? 'gateFailed' : 'failure'),
      reason: stopDetail?.reason ?? setupFailure?.message ?? (check ? 'ledger 性能门禁未通过' : 'ledger 运行失败'),
      ...(markerMetric ? { metric: markerMetric } : {}),
      at: new Date().toISOString(),
      exitCode: 1,
    });
  }
  if (exitCode !== 0) process.exitCode = exitCode;

  writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`);
  reportWritten = true;
  console.log(
    JSON.stringify(
      {
        out: outFile,
        samples: samplesCount,
        collectorSamples: samples.length,
        observerReady,
        steadyStateReady: checks.steadyStateReady,
        stoppedEarly,
        stop: stopDetail,
        summaryKeys: Object.keys(summary).length,
        budgets: report.budgets ?? null,
        pass: report.pass ?? null,
        pageErrors,
      },
      null,
      2,
    ),
  );
} catch (error) {
  console.error('[perf-ledger] 未处理错误', error instanceof Error ? (error.stack ?? error) : error);
  if (!reportWritten) {
    let chromiumVersion = null;
    try {
      if (browser) chromiumVersion = browser.version();
    } catch {
      /* browser may be closed or not fully launched */
    }
    const errorAtMs = Date.now();
    const failureReport = buildLedgerFailureReport({
      error,
      errorAtMs,
      samples,
      numericPaths,
      driftCfg,
      mode,
      soakSmoke,
      samplesCount,
      intervalMs,
      warmupMs,
      protocol,
      driftMetricKeys: Object.keys(budgetConfig?.soak?.ledger?.driftPerHour ?? {}),
      steadyEnabled,
      steadyReady,
      steadyDiag,
      setupFailure,
      observerReady,
      indexStatus,
      sessionIds,
      activeId,
      pageErrors,
      startedAtMs,
      startedAt,
      initialServer,
      initialDiskBytes,
      initialReadModelWrites,
      initialReadModelWriteBytes,
      initialStoreWrites,
      initialStoreWriteBytes,
      chromium: chromiumVersion,
      git: gitInfo(),
      budgetFile,
    });
    report = failureReport;
    if (!receivedAbort) {
      try {
        writeAbortMarker({
          source: 'ledger',
          kind: failureReport.soak?.stop?.kind ?? 'runnerError',
          reason: failureReport.soak?.stop?.reason ?? 'runnerError',
          at: new Date().toISOString(),
          exitCode: 1,
        });
      } catch (markerError) {
        console.error('[perf-ledger] 写入 abort marker 失败', markerError);
      }
    }
    try {
      writeFileSync(outFile, `${JSON.stringify(failureReport, null, 2)}\n`);
      reportWritten = true;
      console.log(
        JSON.stringify(
          {
            out: outFile,
            runnerError: failureReport.runnerError ?? null,
            samples: samplesCount,
            collectorSamples: samples.length,
            observerReady,
            steadyStateReady: failureReport.checks?.steadyStateReady ?? null,
            stoppedEarly: true,
            stop: failureReport.soak?.stop ?? null,
            summaryKeys: Object.keys(failureReport.summary ?? {}).length,
            budgets: failureReport.budgets ?? null,
            pass: false,
            pageErrors,
          },
          null,
          2,
        ),
      );
    } catch (writeError) {
      console.error('[perf-ledger] 写入失败报告失败', writeError);
    }
  }
  process.exitCode = 1;
} finally {
  try {
    if (browser) await browser.close();
  } finally {
    try {
      if (sandbox) await sandbox.stop();
    } finally {
      if (stateFile) {
        try {
          unlinkSync(stateFile);
        } catch {
          /* state file may never have been written or already removed */
        }
      }
    }
  }
}
