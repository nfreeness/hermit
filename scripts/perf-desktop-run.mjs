/**
 * Desktop shell launch gate: starts the real Electron shell in an isolated
 * home, lets it run, collects `logs/desktop.log`, then runs the startup and
 * renderer-memory gates against that log.
 *
 *   pnpm perf:desktop-run --mode nightly --out tmp/perf-desktop-nightly.json
 *   pnpm perf:desktop-run --mode soak --out tmp/perf-desktop-soak.json
 *
 * The soak mode runs for `protocol.soakHours` (8h) unless `--duration-ms` or
 * `--smoke` is given, matching the ledger soak. `HERMIT_MEMORY_SOAK=1` makes
 * the shell write one periodic `renderer-memory` line per sample so the
 * memory gate has a real series to check for drift; the shell only logs the
 * trouble zone otherwise.
 *
 * In soak mode the runner also watches the appended log incrementally and
 * stops early on hard renderer events, sustained absolute violations, drift,
 * an abort marker from the sibling runner, or SIGTERM/SIGINT. Early stops
 * always write a partial report and exit non-zero.
 *
 * Requires a logged-in macOS GUI session (WindowServer) and the Electron
 * binary installed by `pnpm install`; a headless runner or a missing binary
 * fails with an actionable message instead of a silent skip.
 */
import { spawn, spawnSync } from 'node:child_process';
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createLogTail,
  extractMemoryMetrics,
  maxTrendDrift,
  memorySampleFromEntry,
  MEMORY_LOG_COOLDOWN_MS,
  parseDesktopLogLine,
  RENDERER_MEMORY_EVENT,
} from './perf-desktop-memory.mjs';
import { readServerPid, sleep, stopChild } from './perf-desktop-process.mjs';
import { writeJsonNoClobber } from './perf-abort-marker.mjs';
import { createGuardState, driftEvaluationDue, updateGuard } from './perf-soak-guard.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url)).replace(/\/+$/, '');
const desktopDir = path.join(repoRoot, 'desktop');
const startupScript = path.join(repoRoot, 'scripts', 'perf-desktop-startup.mjs');
const memoryScript = path.join(repoRoot, 'scripts', 'perf-desktop-memory.mjs');

function argValue(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0 && process.argv[index + 1] && !process.argv[index + 1].startsWith('--'))
    return process.argv[index + 1];
  return fallback;
}

function hasFlag(name) {
  return process.argv.includes(`--${name}`);
}

const mode = argValue('mode', 'nightly');
const outFile = path.resolve(argValue('out', path.join(repoRoot, 'tmp', `perf-desktop-${mode}.json`)));
const budgetFile = path.resolve(argValue('budgets', path.join(repoRoot, 'tests', 'perf', 'perf-budgets.json')));
const smoke = hasFlag('smoke');
const keepHome = hasFlag('keep-home');
const readyTimeoutMs = Number(argValue('ready-timeout-ms', '60000')) || 60_000;
const stopTimeoutMs = Number(argValue('stop-timeout-ms', '10000')) || 10_000;
const abortFileArg = argValue('abort-file', '');
const abortFile = abortFileArg ? path.resolve(repoRoot, abortFileArg) : null;
const stateFileArg = argValue('state-file', '');
const stateFile = stateFileArg ? path.resolve(repoRoot, stateFileArg) : null;

let signalStop = null;
const onSignal = (signal) => {
  if (!signalStop) signalStop = signal;
};
process.on('SIGTERM', onSignal);
process.on('SIGINT', onSignal);

let ownAbortMarker = null;
let receivedAbort = false;

function writeJsonAtomic(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, file);
}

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
  if (ownAbortMarker && marker.source === 'desktop' && marker.at === ownAbortMarker.at) return null;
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

function checkAbortOrSignal() {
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
  return null;
}

function resolveElectronBinary() {
  const override = argValue('electron-bin', process.env.HERMIT_DESKTOP_ELECTRON_BIN || '');
  if (override) {
    const bin = path.resolve(override);
    if (!existsSync(bin)) return { bin: null, reason: `指定的 Electron 二进制不存在：${bin}` };
    return { bin, overridden: true };
  }
  const electronDir = path.join(desktopDir, 'node_modules', 'electron');
  try {
    // Same resolution as electron/index.js without requiring the package (the
    // root package does not depend on it).
    const relative = readFileSync(path.join(electronDir, 'path.txt'), 'utf8').trim();
    const bin = path.join(electronDir, 'dist', relative);
    if (!relative || !existsSync(bin)) {
      return {
        bin: null,
        reason: `Electron 二进制不存在：${bin}；运行 node desktop/node_modules/electron/install.js`,
      };
    }
    return { bin, overridden: false };
  } catch (error) {
    return { bin: null, reason: error instanceof Error ? error.message : String(error) };
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function logText(file, maxChars = 4000) {
  try {
    const text = readFileSync(file, 'utf8');
    return text.length > maxChars ? text.slice(-maxChars) : text;
  } catch {
    return '';
  }
}

function logReady(logFile) {
  try {
    const text = readFileSync(logFile, 'utf8');
    let serverReady = false;
    let windowLoaded = false;
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const entry = parseDesktopLogLine(line);
      if (!entry) continue;
      if (entry.msg === 'server_ready') serverReady = true;
      else if (entry.msg === 'window_loaded') windowLoaded = true;
      if (serverReady && windowLoaded) return true;
    }
    return false;
  } catch {
    return false;
  }
}

function runGate(script, extraArgs, outPath) {
  const result = spawnSync(process.execPath, [script, '--check', '--mode', mode, ...extraArgs, '--out', outPath], {
    encoding: 'utf8',
    env: process.env,
  });
  let report = null;
  try {
    report = JSON.parse(readFileSync(outPath, 'utf8'));
  } catch {
    /* reported via exit code/stderr below */
  }
  return {
    script: path.relative(repoRoot, script),
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    report,
  };
}

function memoryGroupKey(sample) {
  return sample.pid === undefined ? `window:${sample.window}` : `pid:${sample.pid}:window:${sample.window}`;
}

async function main() {
  const report = {
    kind: 'perf-desktop-run',
    version: 1,
    createdAt: new Date().toISOString(),
    mode,
    smoke,
    stoppedEarly: false,
    stop: null,
    pass: false,
    failures: [],
  };
  const outDir = path.dirname(outFile);
  mkdirSync(outDir, { recursive: true });

  const budgets = JSON.parse(readFileSync(budgetFile, 'utf8'));
  const protocol = budgets?.protocol ?? {};
  const earlyCfg = protocol?.earlyStop?.desktop ?? {
    pollMs: 5000,
    absoluteConsecutiveSamples: 3,
    driftMinWindowHours: 4,
    driftEvaluateMs: 600_000,
    driftConfirmEvaluations: 3,
  };
  const soakHours = Number(protocol?.soakHours ?? 8);
  const durationArg = argValue('duration-ms', '');
  const durationMs =
    durationArg !== ''
      ? Number(durationArg)
      : mode === 'soak'
        ? soakHours * 3_600_000
        : Number(argValue('nightly-ms', '1200000')) || 1_200_000;
  report.targetDurationMs = durationMs;
  report.targetHours = mode === 'soak' ? soakHours : null;

  const fail = (metric, message) => {
    report.failures.push({ metric, message });
    report.pass = false;
  };

  const electron = resolveElectronBinary();
  if (!electron.bin) {
    fail(
      'desktopElectronBinary',
      `找不到 Electron 二进制（${electron.reason ?? '未安装'}）。运行 pnpm install（postinstall 下载 Electron）或在带 GUI 的 macOS 上安装后重试。`,
    );
  }
  if (!electron.overridden) {
    const mainEntry = path.join(desktopDir, 'electron', 'dist', 'main.js');
    const stageEntry = path.join(desktopDir, 'stage', 'server', 'src', 'index.ts');
    if (!existsSync(mainEntry)) {
      fail('desktopMainBuild', `缺少 ${path.relative(repoRoot, mainEntry)}；先运行 pnpm -C desktop build:main`);
    }
    if (!existsSync(stageEntry)) {
      fail('desktopStage', `缺少 ${path.relative(repoRoot, stageEntry)}；先运行 pnpm -C desktop stage`);
    }
  }
  if (report.failures.length > 0) return report;

  let home = null;
  let child = null;
  let logFile = null;
  let stderrFile = null;
  let userData = null;
  let port = null;
  let stop = null;
  let runStartAtMs = null;
  let guardSampleCount = 0;

  const writeState = () => {
    if (!stateFile) return;
    writeJsonAtomic(stateFile, {
      kind: 'perf-desktop',
      electronPid: child?.pid ?? null,
      home,
      userData,
      port,
      serverPid: readServerPid(home),
      at: new Date().toISOString(),
    });
  };

  try {
    const homeArg = argValue('home', '');
    home = homeArg ? path.resolve(homeArg) : mkdtempSync(path.join(os.tmpdir(), 'hermit-desktop-run-'));
    mkdirSync(path.join(home, 'logs'), { recursive: true });
    logFile = path.join(home, 'logs', 'desktop.log');
    userData = path.join(home, 'userdata');
    // The isolated profile opts out of login-item registration, so a
    // self-hosted runner does not register unpackaged Electron on every run.
    mkdirSync(userData, { recursive: true });
    writeFileSync(path.join(userData, 'login-item-setup'), '1');
    stderrFile = path.join(outDir, `perf-desktop-${mode}.stderr.log`);
    port = await freePort();
    const sampleIntervalMs =
      Number(argValue('sample-interval-ms', process.env.HERMIT_MEMORY_SAMPLE_INTERVAL_MS || '60000')) || 60_000;

    const env = { ...process.env };
    delete env.HERMIT_DESKTOP_URL;
    delete env.HERMIT_TOKEN;
    delete env.ELECTRON_RUN_AS_NODE;
    Object.assign(env, {
      HERMIT_DESKTOP_HOME: home,
      HERMIT_DESKTOP_PORT: String(port),
      HERMIT_DESKTOP_USER_DATA: userData,
      HERMIT_DESKTOP_APP_NAME: 'Hermit Soak',
      HERMIT_DESKTOP_STAGE_DIR: path.join(desktopDir, 'stage', 'server'),
      // Gate milestones must not disappear when the host runs at a higher
      // level; the isolated run pins the shell to info.
      HERMIT_LOG_LEVEL: 'info',
      // Periodic renderer-memory lines so the soak/nightly gate has a series.
      HERMIT_MEMORY_SOAK: '1',
      HERMIT_MEMORY_SAMPLE_INTERVAL_MS: String(sampleIntervalMs),
    });
    report.home = home;
    report.port = port;

    const stderrFd = openSync(stderrFile, 'a');
    try {
      child = spawn(electron.bin, [desktopDir], {
        cwd: desktopDir,
        env,
        detached: true,
        stdio: ['ignore', stderrFd, stderrFd],
      });
    } finally {
      closeSync(stderrFd);
    }
    report.electronPid = child.pid ?? null;
    writeState();
    const launchedAt = Date.now();
    runStartAtMs = launchedAt;
    let exited = null;
    child.once('exit', (code, signal) => {
      exited = { code, signal };
    });

    const readyDeadline = Date.now() + readyTimeoutMs;
    let ready = false;
    while (Date.now() < readyDeadline) {
      if (exited) {
        fail(
          'desktopLaunch',
          `桌面壳提前退出（code=${exited.code} signal=${exited.signal}）。` +
            '常见原因：无 GUI 会话/WindowServer（需在已登录的 macOS 桌面会话中运行）、Electron 二进制损坏、stage 不完整。' +
            `日志尾部：\n${logText(stderrFile, 1500)}`,
        );
        return report;
      }
      if (mode === 'soak') {
        const earlyStop = checkAbortOrSignal();
        if (earlyStop) {
          stop = earlyStop;
          break;
        }
      }
      if (logReady(logFile)) {
        ready = true;
        break;
      }
      await sleep(500);
    }
    if (!ready && !stop) {
      fail(
        'desktopReady',
        `${readyTimeoutMs}ms 内未在 desktop.log 看到 server_ready 与 window_loaded；日志尾部：\n${logText(stderrFile, 1500)}`,
      );
      return report;
    }
    if (stop) {
      report.stoppedEarly = true;
      report.stop = buildStopDetail(stop, runStartAtMs, guardSampleCount);
      report.elapsedMs = Date.now() - runStartAtMs;
      report.elapsedHours = report.elapsedMs / 3_600_000;
      fail('desktopEarlyStop', `桌面壳早停（${report.stop.kind}）：${report.stop.reason ?? ''}`);
      report.partial = true;
    } else {
      const readyAt = Date.now();
      runStartAtMs = readyAt;
      writeState();
      const runDeadline = readyAt + durationMs;

      if (mode === 'soak') {
        const tail = createLogTail();
        let guardState = createGuardState();
        const guardSamples = [];
        const lastNonPeriodicByGroup = new Map();
        let cumulativeCooldownViolations = 0;
        let lastDriftEvalAtMs = null;
        const absoluteAllowed = budgets?.soak?.desktop?.absolute ?? {};
        const driftAllowed = budgets?.soak?.desktop?.driftPerHour ?? {};
        const driftKeys = Object.keys(driftAllowed);
        const guardConfig = {
          absoluteConsecutiveSamples: earlyCfg.absoluteConsecutiveSamples ?? 3,
          driftConfirmEvaluations: earlyCfg.driftConfirmEvaluations ?? 3,
        };
        const pollMs = earlyCfg.pollMs ?? 5000;
        const driftMinWindowMs = (earlyCfg.driftMinWindowHours ?? 4) * 3_600_000;
        const driftEvaluateMs = earlyCfg.driftEvaluateMs ?? 600_000;
        let lastStateServerPid = readServerPid(home);

        while (Date.now() < runDeadline && !stop) {
          if (exited) {
            stop = {
              kind: 'hard',
              reason: 'desktopExited',
              detail: { code: exited.code, signal: exited.signal },
              atMs: Date.now(),
            };
            break;
          }
          const earlyStop = checkAbortOrSignal();
          if (earlyStop) {
            stop = earlyStop;
            break;
          }
          const lines = tail.read(logFile);
          const newSamples = [];
          for (const line of lines) {
            const entry = parseDesktopLogLine(line);
            if (!entry) continue;
            if (entry.msg === 'renderer_gone' || entry.msg === 'renderer_unresponsive') {
              stop = {
                kind: 'hard',
                reason: entry.msg,
                detail: line.trim(),
                metric: 'desktopRendererEvents',
                atMs: Date.now(),
              };
              break;
            }
            if (entry.msg !== RENDERER_MEMORY_EVENT) continue;
            const sample = memorySampleFromEntry(entry);
            if (!sample) continue;
            if (sample.periodic !== true) {
              const key = memoryGroupKey(sample);
              const previous = lastNonPeriodicByGroup.get(key);
              if (previous !== undefined && sample.atMs - previous < MEMORY_LOG_COOLDOWN_MS) {
                cumulativeCooldownViolations += 1;
              }
              lastNonPeriodicByGroup.set(key, sample.atMs);
            }
            newSamples.push(sample);
            guardSamples.push(sample);
          }
          if (stop) break;
          guardSampleCount = guardSamples.length;
          if (newSamples.length > 0) {
            for (const sample of newSamples) {
              const sampleKey = `${sample.atMs}:${sample.pid ?? ''}:${sample.window}:${sample.workingSetMb}:${sample.peakWorkingSetMb}:${sample.heapMb ?? ''}`;
              let driftTrends = null;
              if (driftKeys.length > 0 && guardSamples.length > 0) {
                const firstAtMs = guardSamples.reduce(
                  (min, item) => (item.atMs < min ? item.atMs : min),
                  guardSamples[0].atMs,
                );
                const elapsedMs = Math.max(0, sample.atMs - firstAtMs);
                if (
                  elapsedMs >= driftMinWindowMs &&
                  driftEvaluationDue(lastDriftEvalAtMs, sample.atMs, driftEvaluateMs)
                ) {
                  const elapsedHours = elapsedMs / 3_600_000;
                  const maxDriftMb = maxTrendDrift(guardSamples);
                  const ratePerHour = elapsedHours > 0 ? maxDriftMb / elapsedHours : 0;
                  driftTrends = {};
                  for (const metric of driftKeys) {
                    driftTrends[metric] =
                      metric === 'desktop.rendererWorkingSetMaxMb'
                        ? { slopePerHour: ratePerHour, sustainedDriftPerHour: ratePerHour }
                        : null;
                  }
                  lastDriftEvalAtMs = sample.atMs;
                }
              }
              const result = updateGuard(guardState, {
                nowMs: sample.atMs,
                sampleKey,
                sampleAtMs: sample.atMs,
                elapsedMs: Math.max(0, Date.now() - runStartAtMs),
                absoluteValues: extractMemoryMetrics(sample, cumulativeCooldownViolations),
                absoluteAllowed,
                driftTrends,
                driftAllowed,
                config: guardConfig,
              });
              guardState = result.state;
              if (result.stop) {
                stop = result.stop;
                break;
              }
            }
            if (stop) break;
          }
          const serverPid = readServerPid(home);
          if (serverPid !== lastStateServerPid) {
            lastStateServerPid = serverPid;
            writeState();
          }
          const remaining = runDeadline - Date.now();
          if (remaining <= 0) break;
          const pollEnd = Date.now() + Math.min(pollMs, remaining);
          while (Date.now() < pollEnd && !signalStop && !exited) {
            await sleep(Math.min(200, Math.max(1, pollEnd - Date.now())));
          }
        }
      } else {
        while (Date.now() < runDeadline) {
          if (exited) {
            fail('desktopExitedDuringRun', `桌面壳在运行期间退出（code=${exited.code} signal=${exited.signal}）。`);
            return report;
          }
          await sleep(Math.min(1000, Math.max(50, runDeadline - Date.now())));
        }
      }

      const elapsedMs = Date.now() - runStartAtMs;
      report.elapsedMs = elapsedMs;
      report.elapsedHours = elapsedMs / 3_600_000;
      if (stop) {
        report.stoppedEarly = true;
        report.stop = buildStopDetail(stop, runStartAtMs, guardSampleCount || guardSamplesLength(stop));
        fail('desktopEarlyStop', `桌面壳早停（${report.stop.kind}）：${report.stop.reason ?? ''}`);
        report.partial = true;
      } else if (mode === 'soak' && !smoke && report.elapsedHours < soakHours) {
        fail(
          'desktopRunDurationHours',
          `soak 只运行了 ${report.elapsedHours.toFixed(3)}h，未达到 ${soakHours}h；短时验证请加 --smoke（--duration-ms 只缩短运行时间，不满足 soak 时长门槛）。`,
        );
        return report;
      }
    }
  } finally {
    await stopChild(child, home, stopTimeoutMs);
    if (stateFile) {
      try {
        unlinkSync(stateFile);
      } catch {
        /* cleaned up or never written */
      }
    }
    if (home && logFile && existsSync(logFile)) {
      report.logFile = logFile;
      const archived = path.join(outDir, `perf-desktop-${mode}.log`);
      try {
        copyFileSync(logFile, archived);
        report.archivedLog = archived;
      } catch {
        /* archiving is best effort */
      }
    }
    if (home && !keepHome && !argValue('home', '')) {
      try {
        rmSync(home, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }
  }

  const logFileForGate = report.archivedLog ?? report.logFile;
  if (!logFileForGate || !existsSync(logFileForGate)) {
    fail('desktopLogPresent', '桌面壳运行后没有产生 desktop.log。');
    return report;
  }
  if (mode === 'soak' && !report.stoppedEarly) {
    const fullLog = readFileSync(logFileForGate, 'utf8');
    const eventLine = fullLog.split(/\r?\n/).find((line) => {
      const entry = parseDesktopLogLine(line);
      return entry?.msg === 'renderer_gone' || entry?.msg === 'renderer_unresponsive';
    });
    if (eventLine) {
      fail('desktopRendererEvents', `日志出现渲染器异常事件：${eventLine.trim()}`);
    }
  }
  report.startup = runGate(
    startupScript,
    ['--log', logFileForGate],
    path.join(outDir, `perf-desktop-startup-${mode}.json`),
  );
  report.memory = runGate(
    memoryScript,
    ['--log', logFileForGate],
    path.join(outDir, `perf-desktop-memory-${mode}.json`),
  );
  if (report.stoppedEarly) {
    report.partial = true;
    report.startup.partial = true;
    report.memory.partial = true;
  }
  for (const [name, gate] of [
    ['startup', report.startup],
    ['memory', report.memory],
  ]) {
    if (gate.status !== 0 || !gate.report?.pass) {
      const failures = gate.report?.budgets?.failures ?? [];
      const detail = failures.length
        ? failures.map((item) => `${item.metric}: actual=${item.actual} allowed=${item.allowed}`).join('; ')
        : (gate.report?.error ?? gate.stderr.trim() ?? `exit ${gate.status}`);
      fail(`desktop${name === 'startup' ? 'Startup' : 'Memory'}Gate`, detail);
    }
  }
  report.pass = report.failures.length === 0 && !report.stoppedEarly;
  return report;
}

function guardSamplesLength(stop) {
  return typeof stop?.collectedSamples === 'number' ? stop.collectedSamples : 0;
}

function buildStopDetail(stop, runStartAtMs, sampleCount) {
  const now = Date.now();
  const elapsedMs = runStartAtMs != null ? Math.max(0, now - runStartAtMs) : 0;
  return {
    kind: stop?.kind ?? 'stopped',
    reason: stop?.reason ?? stop?.kind ?? 'stopped',
    ...(stop?.metric ? { metric: stop.metric } : {}),
    ...(typeof stop?.actual === 'number' ? { actual: stop.actual } : {}),
    ...(typeof stop?.allowed === 'number' ? { allowed: stop.allowed } : {}),
    ...(stop?.detail !== undefined ? { detail: stop.detail } : {}),
    ...(stop?.signal ? { signal: stop.signal } : {}),
    ...(stop?.source ? { source: stop.source } : {}),
    ...(stop?.sampleKey !== undefined && stop?.sampleKey !== null ? { sampleKey: stop.sampleKey } : {}),
    at: new Date(now).toISOString(),
    elapsedMs,
    elapsedHours: elapsedMs / 3_600_000,
    samples: sampleCount,
    collectedSamples: sampleCount,
  };
}

let report;
try {
  report = await main();
} catch (error) {
  report = {
    kind: 'perf-desktop-run',
    version: 1,
    createdAt: new Date().toISOString(),
    mode,
    smoke,
    stoppedEarly: false,
    stop: null,
    pass: false,
    failures: [{ metric: 'desktopRunError', message: error instanceof Error ? error.message : String(error) }],
  };
  console.error('[perf-desktop-run] 未处理错误', error);
}
report.pass = report.failures.length === 0 && report.stoppedEarly !== true;
if (mode === 'soak' && !report.pass && !receivedAbort) {
  const firstFailure = report.failures[0];
  writeAbortMarker({
    source: 'desktop',
    kind: report.stop?.kind ?? 'gateFailed',
    reason: report.stop?.reason ?? firstFailure?.message ?? 'desktop soak failed',
    ...((report.stop?.metric ?? firstFailure?.metric) ? { metric: report.stop?.metric ?? firstFailure?.metric } : {}),
    at: new Date().toISOString(),
    exitCode: 1,
  });
}
mkdirSync(path.dirname(outFile), { recursive: true });
writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`);
console.log(
  JSON.stringify(
    {
      out: outFile,
      mode: report.mode,
      pass: report.pass,
      stoppedEarly: report.stoppedEarly,
      stop: report.stop,
      elapsedMs: report.elapsedMs ?? null,
      failures: report.failures,
      startup: report.startup ? { status: report.startup.status, pass: report.startup.report?.pass ?? null } : null,
      memory: report.memory ? { status: report.memory.status, pass: report.memory.report?.pass ?? null } : null,
    },
    null,
    2,
  ),
);
if (!report.pass) process.exitCode = 1;
