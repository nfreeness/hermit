/**
 * Desktop startup timing gate.
 *
 * The shell writes startup milestones as JSONL to `logs/desktop.log`:
 * `window_created` (load plan: skeleton/defer/load), `skeleton_loaded`,
 * `window_ready_to_show`, `server_ready` and `window_loaded`, each with
 * `sinceStartMs` in `data`. This turns a real desktop launch's log into a
 * budget-checked report, so a regression in parallel startup, the cached
 * skeleton or the hidden-window deferral is caught without timing an
 * interactive session by hand.
 *
 * Usage:
 *   node scripts/perf-desktop-startup.mjs --check --mode ci --log <desktop.log>
 *   HERMIT_DESKTOP_HOME=/tmp/hermit-start pnpm desktop:dev   # then point --log
 *
 * A missing log or a log with no startup milestones fails: an empty gate must
 * not look green. The Electron shell is not started here; see docs/PERF.md for
 * the reproducible launch procedure on a machine with a GUI.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDesktopLogLine } from './perf-desktop-memory.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url)).replace(/\/+$/, '');

const STARTUP_EVENTS = new Set([
  'window_created',
  'skeleton_loaded',
  'window_ready_to_show',
  'server_ready',
  'window_loaded',
]);

function finiteNonNegative(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? number : null;
  }
  return null;
}

export function parseStartupEvents(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const segments = [];
  const latestByWindow = new Map();
  let totalLines = 0;
  let malformedLines = 0;
  let invalidStartupLines = 0;
  for (const line of lines) {
    if (!line.trim()) continue;
    totalLines += 1;
    const entry = parseDesktopLogLine(line);
    if (!entry) {
      malformedLines += 1;
      continue;
    }
    if (!STARTUP_EVENTS.has(entry.msg)) continue;
    if (entry.window === null) {
      invalidStartupLines += 1;
      continue;
    }
    const sinceStartMs = finiteNonNegative(entry.data.sinceStartMs);
    if (sinceStartMs === null) {
      invalidStartupLines += 1;
      continue;
    }
    if (entry.msg === 'window_created') {
      const segment = {
        window: entry.window,
        at: entry.at,
        loadPlan: typeof entry.data.loadPlan === 'string' ? entry.data.loadPlan : null,
        show: entry.data.show === true || entry.data.show === 'true',
        createdAtMs: sinceStartMs,
        skeletonLoadedMs: null,
        readyToShowMs: null,
        serverReadyMs: null,
        windowLoadedMs: null,
        loadedDeferred: null,
        loadedShown: null,
      };
      segments.push(segment);
      latestByWindow.set(entry.window, segment);
      continue;
    }
    const segment = latestByWindow.get(entry.window);
    if (!segment) {
      invalidStartupLines += 1;
      continue;
    }
    if (entry.msg === 'skeleton_loaded') {
      segment.skeletonLoadedMs = sinceStartMs;
    } else if (entry.msg === 'window_ready_to_show') {
      segment.readyToShowMs = sinceStartMs;
    } else if (entry.msg === 'server_ready') {
      segment.serverReadyMs = sinceStartMs;
    } else if (entry.msg === 'window_loaded') {
      segment.windowLoadedMs = sinceStartMs;
      segment.loadedDeferred = entry.data.deferred === true || entry.data.deferred === 'true';
      segment.loadedShown = entry.data.shown === true || entry.data.shown === 'true';
      const serverReadyMs = finiteNonNegative(entry.data.serverReadyMs);
      if (serverReadyMs !== null && segment.serverReadyMs === null) segment.serverReadyMs = serverReadyMs;
    }
  }
  return { segments, totalLines, malformedLines, invalidStartupLines };
}

function seriesStats(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return {
    first: values[0],
    last: values[values.length - 1],
    min: sorted[0],
    max: sorted[sorted.length - 1],
    median: sorted[Math.floor(sorted.length / 2)],
    drift: values[values.length - 1] - values[0],
  };
}

function constantStats(value) {
  return { first: value, last: value, min: value, max: value, median: value, drift: 0 };
}

export function buildDesktopStartupReport({ logFile, parsed, createdAt = new Date().toISOString() }) {
  const { segments } = parsed;
  const valuesOf = (key) =>
    segments.map((segment) => segment[key]).filter((value) => typeof value === 'number' && Number.isFinite(value));
  const summary = {};
  const metric = (name, key) => {
    const stats = seriesStats(valuesOf(key));
    if (stats) summary[name] = stats;
  };
  metric('desktopStartup.skeletonLoadedMs', 'skeletonLoadedMs');
  metric('desktopStartup.readyToShowMs', 'readyToShowMs');
  metric('desktopStartup.serverReadyMs', 'serverReadyMs');
  metric('desktopStartup.windowLoadedMs', 'windowLoadedMs');
  summary['desktopStartup.windowCount'] = constantStats(segments.length);
  summary['desktopStartup.hiddenDeferredWindows'] = constantStats(
    segments.filter((segment) => segment.loadPlan === 'defer').length,
  );
  // A hidden login-item window (`loadPlan="defer"`) must not load the full
  // app until the user first shows it. A load that did not come from a show
  // (`shown=false`) means the shell loaded the heavy UI at server-ready.
  const hiddenEarlyLoads = segments.filter(
    (segment) => segment.loadPlan === 'defer' && segment.windowLoadedMs !== null && segment.loadedShown !== true,
  );
  summary['desktopStartup.hiddenEarlyLoads'] = constantStats(hiddenEarlyLoads.length);
  const timestamps = segments.map((segment) => Date.parse(segment.at)).filter(Number.isFinite);
  const durationMs = timestamps.length > 0 ? Math.max(...timestamps) - Math.min(...timestamps) : 0;
  return {
    kind: 'perf-desktop-startup',
    version: 1,
    createdAt,
    logFile,
    durationMs,
    parse: {
      totalLines: parsed.totalLines,
      malformedLines: parsed.malformedLines,
      invalidStartupLines: parsed.invalidStartupLines,
    },
    summary,
    hiddenEarlyLoads: hiddenEarlyLoads.map((segment) => ({
      window: segment.window,
      loadPlan: segment.loadPlan,
      windowLoadedMs: segment.windowLoadedMs,
    })),
    segments,
  };
}

function defaultLogFile() {
  const home = process.env.HERMIT_DESKTOP_HOME || path.join(os.homedir(), '.hermit-ai');
  return path.join(home, 'logs', 'desktop.log');
}

function argValue(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0 && process.argv[index + 1] && !process.argv[index + 1].startsWith('--'))
    return process.argv[index + 1];
  return fallback;
}

function hasFlag(name) {
  return process.argv.includes(`--${name}`);
}

function actionableFailure(report, message, metric) {
  report.budgets = {
    mode: report.mode ?? 'ci',
    checked: [],
    failures: [{ tier: 'setup', metric, actual: false, allowed: true, kind: 'required', message }],
    pass: false,
  };
  report.pass = false;
  report.error = message;
}

async function main() {
  const logFile = path.resolve(argValue('log', defaultLogFile()));
  const outFile = path.resolve(argValue('out', path.join(repoRoot, 'tmp', 'perf-desktop-startup.json')));
  const budgetFile = path.resolve(argValue('budgets', path.join(repoRoot, 'tests', 'perf', 'perf-budgets.json')));
  const mode = argValue('mode', 'ci');
  const check = hasFlag('check');

  const report = {
    kind: 'perf-desktop-startup',
    version: 1,
    createdAt: new Date().toISOString(),
    logFile,
    mode,
    pass: null,
  };

  if (!existsSync(logFile)) {
    actionableFailure(
      report,
      `desktop.log 不存在：${logFile}。请先启动桌面壳产生日志（HERMIT_DESKTOP_HOME 指向隔离目录），或用 --log 指定日志文件。`,
      'desktopLogPresent',
    );
  } else {
    const parsed = parseStartupEvents(readFileSync(logFile, 'utf8'));
    const hasTiming = parsed.segments.some(
      (segment) => segment.skeletonLoadedMs !== null || segment.windowLoadedMs !== null,
    );
    if (parsed.segments.length === 0 || !hasTiming) {
      actionableFailure(
        report,
        `desktop.log 中没有有效的启动里程碑（总行数 ${parsed.totalLines}，损坏行 ${parsed.malformedLines}，字段无效 ${parsed.invalidStartupLines}）。` +
          '需要 window_created 以及 skeleton_loaded 或 window_loaded 行；请确认桌面壳版本包含启动计时日志。',
        'desktopStartupSamples',
      );
      report.parse = {
        totalLines: parsed.totalLines,
        malformedLines: parsed.malformedLines,
        invalidStartupLines: parsed.invalidStartupLines,
      };
    } else {
      Object.assign(report, buildDesktopStartupReport({ logFile, parsed }));
      report.mode = mode;
      const budgets = JSON.parse(readFileSync(budgetFile, 'utf8'));
      const { checkPerfBudgets } = await import('./perf-budget.mjs');
      const result = checkPerfBudgets('desktopStartup', report, budgets, mode);
      report.budgets = {
        mode,
        file: budgetFile,
        ...result,
        pass: result.pass,
      };
      if (parsed.malformedLines > 0 || parsed.invalidStartupLines > 0) {
        report.budgets.failures.push({
          tier: 'parse',
          metric: 'desktopStartupMalformedLines',
          actual: parsed.malformedLines + parsed.invalidStartupLines,
          allowed: 0,
          kind: 'parse',
        });
        report.budgets.pass = false;
      }
      if ((report.hiddenEarlyLoads?.length ?? 0) > 0) {
        report.budgets.failures.push({
          tier: 'setup',
          metric: 'desktopStartupHiddenLoadedBeforeShow',
          actual: report.hiddenEarlyLoads.length,
          allowed: 0,
          kind: 'required',
          message: '隐藏启动窗口（loadPlan=defer）在首次显示前就加载了完整应用；应在用户首次显示时再加载。',
        });
        report.budgets.pass = false;
      }
      report.pass = report.budgets.pass;
    }
  }

  mkdirSync(path.dirname(outFile), { recursive: true });
  writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`);
  console.log(
    JSON.stringify(
      {
        out: outFile,
        logFile,
        segments: report.segments?.length ?? 0,
        summary: report.summary ?? {},
        failures: report.budgets?.failures ?? [],
        pass: report.pass,
        error: report.error ?? null,
      },
      null,
      2,
    ),
  );
  if (check && !report.pass) {
    for (const failure of report.budgets?.failures ?? []) {
      console.error(`[perf-desktop-startup] ${failure.metric}: actual=${failure.actual} allowed=${failure.allowed}`);
    }
    if (report.error) console.error(`[perf-desktop-startup] ${report.error}`);
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
