/**
 * Renderer leak gate (W0 protocol).
 *
 * Builds/serves the production bundle with `HERMIT_PERF_OBSERVE=1`, drives a
 * real Chromium against an isolated sandbox (generated corpus, never ~/.claude),
 * forces GC through CDP before every sample, and inspects the WeakRef registry
 * published by `web/src/perf/observe.ts`.
 *
 *   pnpm perf:build
 *   pnpm perf:renderer                    # observe: report violations, exit 0
 *   pnpm perf:renderer --enforce          # exit 1 on a violation or budget failure
 *   pnpm perf:renderer --mode ci          # check CI relative tier (default: nightly absolute)
 *   pnpm perf:renderer --snapshot tmp/gate.heapsnapshot
 *
 * Output is a JSON report: environment, sample timeline, thresholds, gate
 * violations and the shared `perf-budget.mjs` tier result. The report is
 * always written; `--enforce` controls the exit code. The web bundle must be
 * built with the observer (`pnpm perf:build`).
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { argValue, flag, gitInfo, repoRoot, sleep, startPerfSandbox } from './perf-sandbox.mjs';
import { enforcePerfNodeVersion } from './perf-node-version.mjs';
import { collectStableRenderSample } from './perf-sampling.mjs';

const samplesArg = Number(argValue('samples', '10'));
const samplesCount = Number.isFinite(samplesArg) && samplesArg > 0 ? Math.round(samplesArg) : 10;
const intervalMs = Number(argValue('interval-ms', '1000')) || 1000;
const outFile = path.resolve(repoRoot, argValue('out', path.join(repoRoot, 'tmp', 'perf-renderer-gate.json')));
const mode = argValue('mode', 'nightly');
const enforce = flag('enforce');
const snapshotArg = argValue('snapshot', null);
const snapshotFile = snapshotArg ? path.resolve(repoRoot, snapshotArg) : null;

// Thresholds start from the W0 baseline protocol; they are recorded with the
// report so a different machine's noise is visible in the evidence.
//
// Old `sessions` arrays must be unreachable (one committed alternate may
// linger). Old `detail` objects up to the conversation memory cache budget
// (`MEMORY_SESSIONS = 8`) may stay reachable by design; beyond that is a leak.
const MEMORY_SESSIONS = 8;
const budgetPath = path.resolve(
  repoRoot,
  argValue('budgets', path.join(repoRoot, 'tests', 'perf', 'perf-budgets.json')),
);
enforcePerfNodeVersion({ repoRoot, budgetsFile: budgetPath });
let frozenBudget = {};
let budgetData = null;
let budgetLoadError = null;
try {
  budgetData = JSON.parse(readFileSync(budgetPath, 'utf8'));
  frozenBudget = budgetData?.renderer?.gateBudget ?? {};
} catch (error) {
  // Fail closed below: built-in fallbacks only keep the sampling loop running,
  // they never turn a missing or malformed budget file into a pass.
  budgetLoadError = error;
}
const budgetValue = (cli, key, fallback) =>
  Number(argValue(cli, frozenBudget[key] !== undefined ? String(frozenBudget[key]) : String(fallback)));
const BUDGET = {
  staleContextsCeiling: budgetValue('max-stale-contexts', 'staleContextsCeiling', 2),
  staleContextsGrowth: budgetValue('max-stale-contexts-growth', 'staleContextsGrowth', 0),
  staleSessionsCeiling: budgetValue('max-stale-sessions', 'staleSessionsCeiling', 1),
  staleSessionsGrowth: budgetValue('max-stale-sessions-growth', 'staleSessionsGrowth', 1),
  staleDetailCeiling: budgetValue('max-stale-details', 'staleDetailCeiling', MEMORY_SESSIONS),
  staleDetailGrowth: budgetValue('max-stale-details-growth', 'staleDetailGrowth', 2),
  // Active listeners/timers must not grow once the page is settled.
  listenerGrowth: budgetValue('max-listener-growth', 'listenerGrowth', 8),
  timerGrowth: budgetValue('max-timer-growth', 'timerGrowth', 2),
  // GC'd JS heap growth across the sample window (bytes).
  heapGrowthBytes: budgetValue('max-heap-growth', 'heapGrowthBytes', 16 * 1024 * 1024),
};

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
  const dir = path.join(claudeDir, 'projects');
  const files = walkFiles(dir, '.jsonl');
  return files.find((file) => path.basename(file) === `${sessionId}.jsonl`) ?? null;
}

let rowSeq = 0;

/** Append one valid user row to a corpus transcript (triggers sessions_changed). */
function appendTranscriptRow(claudeDir, sessionId, marker) {
  const file = transcriptFile(claudeDir, sessionId);
  if (!file) throw new Error(`transcript not found for ${sessionId}`);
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
  const uuid = `perf-row-${rowSeq}-${randomUUID()}`;
  const row = {
    type: 'user',
    sessionId,
    isSidechain: false,
    isMeta: false,
    uuid,
    parentUuid: last?.uuid ?? null,
    timestamp: new Date(Date.now() + rowSeq).toISOString(),
    permissionMode: 'default',
    cwd: last?.cwd ?? repoRoot,
    message: { role: 'user', content: `${marker} #${rowSeq}` },
  };
  writeFileSync(file, `${JSON.stringify(row)}\n`, { flag: 'a' });
}

const sandbox = await startPerfSandbox('renderer');
let browser = null;
let report = null;
try {
  await sandbox.waitReady();
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    locale: 'zh-CN',
    timezoneId: 'UTC',
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    reducedMotion: 'reduce',
  });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  const cdp = await context.newCDPSession(page);
  await cdp.send('HeapProfiler.enable');

  const url = `${sandbox.baseUrl}/?token=${encodeURIComponent(sandbox.token)}`;
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.sidebar', { timeout: 30_000 });
  await page.waitForFunction(() => Boolean(window.__hermitPerf), { timeout: 10_000 });
  // Let the initial list/detail requests and the first interaction settle.
  await sleep(1_500);

  async function collectAndSample() {
    return collectStableRenderSample({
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
  }

  const rows = await page.locator('.session-row').count();
  const sessionIds = await page
    .locator('.session-row')
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-session-id')).filter(Boolean));
  const churnIds = sessionIds.slice(0, Math.max(1, Math.min(sessionIds.length, 4)));

  // Warm up the detail view and its component tree first: session views mount
  // their own observers/listeners, so growth is only meaningful after they
  // have been shown once.
  async function openSession(id) {
    if (!id) return;
    const row = page.locator(`.session-row[data-session-id="${id}"]`);
    if ((await row.count()) > 0) {
      await row.first().click();
      await sleep(500);
    }
  }
  await openSession(sessionIds[0]);
  await openSession(sessionIds[1]);
  await openSession(sessionIds[0]);

  await collectAndSample();
  await page.evaluate(() => window.__hermitPerf.reset());

  const samples = [];
  const startedAt = Date.now();
  for (let i = 0; i < samplesCount; i += 1) {
    if (churnIds.length > 0) {
      appendTranscriptRow(sandbox.claudeDir, churnIds[i % churnIds.length], 'perf gate churn');
    }
    // A real unread toggle makes the server broadcast `sessions_changed`; the
    // client fetches the changed row and publishes a new sessions array.
    const toggledId = sessionIds[1] ?? sessionIds[0];
    if (toggledId) {
      await fetch(`${sandbox.baseUrl}/api/sessions/${encodeURIComponent(toggledId)}/unread`, {
        method: 'POST',
        headers: { ...sandbox.headers, 'content-type': 'application/json' },
        body: JSON.stringify({ unread: i % 2 === 0 }),
      });
    }
    // Rotate between the two corpus sessions so each sample publishes a new
    // render snapshot and a new detail object; cached details stay bounded
    // by MEMORY_SESSIONS and superseded ones must become unreachable.
    await openSession(sessionIds[(i + 1) % Math.min(2, sessionIds.length)]);
    await sleep(intervalMs);
    const sample = await collectAndSample();
    samples.push({ index: i, ...sample });
  }

  const first = samples[0];
  const last = samples[samples.length - 1];
  const heapFirst = first.heap?.usedBytes ?? 0;
  const heapLast = last.heap?.usedBytes ?? 0;
  const staleContextSeries = samples.map((sample) => sample.snapshots.staleAliveByKind.context);
  const staleSessionSeries = samples.map((sample) => sample.snapshots.staleAliveByKind.sessions);
  const staleDetailSeries = samples.map((sample) => sample.snapshots.staleAliveByKind.detail);
  const violations = [];
  const check = (name, actual, allowed, description) => {
    if (actual > allowed) violations.push({ name, actual, allowed, description });
  };
  check(
    'staleContextsCeiling',
    Math.max(...staleContextSeries),
    BUDGET.staleContextsCeiling,
    'old render contexts still reachable after a settled forced GC',
  );
  check(
    'staleContextsGrowth',
    last.snapshots.staleAliveByKind.context - first.snapshots.staleAliveByKind.context,
    BUDGET.staleContextsGrowth,
    'old render contexts accumulated over the sample window',
  );
  check(
    'staleSessionsCeiling',
    Math.max(...staleSessionSeries),
    BUDGET.staleSessionsCeiling,
    'old sessions arrays still reachable after a settled forced GC',
  );
  check(
    'staleSessionsGrowth',
    last.snapshots.staleAliveByKind.sessions - first.snapshots.staleAliveByKind.sessions,
    BUDGET.staleSessionsGrowth,
    'stale sessions arrays accumulated over the sample window',
  );
  check(
    'staleDetailCeiling',
    Math.max(...staleDetailSeries),
    BUDGET.staleDetailCeiling,
    'old detail objects beyond the conversation memory cache budget',
  );
  check(
    'staleDetailGrowth',
    last.snapshots.staleAliveByKind.detail - first.snapshots.staleAliveByKind.detail,
    BUDGET.staleDetailGrowth,
    'stale detail objects accumulated over the sample window',
  );
  check(
    'listenerGrowth',
    last.listeners.active - first.listeners.active,
    BUDGET.listenerGrowth,
    'active event listeners grew over the sample window',
  );
  check(
    'timerGrowth',
    last.timers.timeouts +
      last.timers.intervals +
      last.timers.animationFrames -
      (first.timers.timeouts + first.timers.intervals + first.timers.animationFrames),
    BUDGET.timerGrowth,
    'active timers grew over the sample window',
  );
  check(
    'heapGrowthBytes',
    heapLast - heapFirst,
    BUDGET.heapGrowthBytes,
    'GC-settled JS heap grew over the sample window',
  );

  report = {
    kind: 'renderer-leak-gate',
    createdAt: new Date().toISOString(),
    environment: {
      ...gitInfo(),
      platform: process.platform,
      arch: process.arch,
      release: process.release.name,
      node: process.version,
      chromium: browser.version(),
      viewport: '1440x900',
      corpus: 'tests/e2e/corpus.ts',
      warmupMs: 1500,
      samples: samplesCount,
      intervalMs,
    },
    budget: BUDGET,
    sessionRows: rows,
    churnIds,
    samples,
    violations,
    pageErrors,
    durationMs: Date.now() - startedAt,
  };
  try {
    if (budgetLoadError) throw budgetLoadError;
    if (!budgetData?.renderer?.gateBudget) {
      throw new Error(`预算文件缺少 renderer.gateBudget：${budgetPath}`);
    }
    if (mode !== 'all' && !budgetData?.[mode]?.renderer) {
      throw new Error(`预算文件缺少 ${mode}.renderer 配置：${budgetPath}`);
    }
    const { checkPerfBudgets } = await import('./perf-budget.mjs');
    const budgetCheck = checkPerfBudgets('renderer', report, budgetData, mode);
    report.budgets = { mode, file: budgetPath, ...budgetCheck };
  } catch (error) {
    report.budgets = {
      mode,
      file: budgetPath,
      checked: [],
      failures: [
        {
          tier: mode,
          metric: 'budgets',
          reason: error instanceof Error ? error.message : String(error),
        },
      ],
      pass: false,
    };
  }
  report.pass = violations.length === 0 && pageErrors.length === 0 && report.budgets.pass === true;

  if (snapshotFile && !report.pass) {
    await page.evaluate(() => window.__hermitPerf && undefined);
    const chunks = [];
    const onChunk = (event) => chunks.push(event.chunk);
    cdp.on('HeapProfiler.addHeapSnapshotChunk', onChunk);
    await cdp.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false });
    cdp.off('HeapProfiler.addHeapSnapshotChunk', onChunk);
    writeFileSync(snapshotFile, chunks.join(''));
    report.snapshot = snapshotFile;
  }

  writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`);
  console.log(
    JSON.stringify(
      {
        pass: report.pass,
        violations: violations.map((item) => `${item.name}: ${item.actual} > ${item.allowed}`),
        samples: samples.map((sample) => ({
          i: sample.index,
          staleContexts: sample.snapshots.staleAliveByKind.context,
          staleSessions: sample.snapshots.staleAliveByKind.sessions,
          staleDetails: sample.snapshots.staleAliveByKind.detail,
          alive: sample.snapshots.alive,
          heapMb: sample.heap ? Math.round(sample.heap.usedBytes / 1048576) : null,
          dom: sample.domNodes,
          listeners: sample.listeners.active,
          timers: `${sample.timers.timeouts}/${sample.timers.intervals}/${sample.timers.animationFrames}`,
        })),
        out: outFile,
      },
      null,
      2,
    ),
  );
  if (enforce && !report.pass) process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  await sandbox.stop();
}
