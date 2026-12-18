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
  rmSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

function processAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === 'EPERM');
  }
}

function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      /* already gone */
    }
  }
}

async function stopChild(child, home) {
  if (!child) return;
  const pid = child.pid;
  if (pid) signalGroup(pid, 'SIGTERM');
  const deadline = Date.now() + stopTimeoutMs;
  while (Date.now() < deadline && pid && processAlive(pid)) await sleep(100);
  if (pid && processAlive(pid)) signalGroup(pid, 'SIGKILL');
  // The shell spawns its server detached; stop the recorded pid as well so a
  // killed shell does not leave an orphan server on the isolated port.
  if (!home) return;
  try {
    const instance = JSON.parse(readFileSync(path.join(home, 'server.json'), 'utf8'));
    if (instance && typeof instance.pid === 'number' && processAlive(instance.pid)) {
      try {
        process.kill(-instance.pid, 'SIGTERM');
      } catch {
        process.kill(instance.pid, 'SIGTERM');
      }
      const serverDeadline = Date.now() + 5000;
      while (Date.now() < serverDeadline && processAlive(instance.pid)) await sleep(100);
      if (processAlive(instance.pid)) {
        try {
          process.kill(-instance.pid, 'SIGKILL');
        } catch {
          process.kill(instance.pid, 'SIGKILL');
        }
      }
    }
  } catch {
    /* no server was spawned or it already stopped */
  }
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
    return / server-ready window=/.test(text) && / window-loaded window=/.test(text);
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

async function main() {
  const report = {
    kind: 'perf-desktop-run',
    version: 1,
    createdAt: new Date().toISOString(),
    mode,
    smoke,
    pass: false,
    failures: [],
  };
  const outDir = path.dirname(outFile);
  mkdirSync(outDir, { recursive: true });

  const budgets = JSON.parse(readFileSync(budgetFile, 'utf8'));
  const soakHours = Number(budgets?.protocol?.soakHours ?? 8);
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
  try {
    const homeArg = argValue('home', '');
    home = homeArg ? path.resolve(homeArg) : mkdtempSync(path.join(os.tmpdir(), 'hermit-desktop-run-'));
    mkdirSync(path.join(home, 'logs'), { recursive: true });
    logFile = path.join(home, 'logs', 'desktop.log');
    const userData = path.join(home, 'userdata');
    // The isolated profile opts out of login-item registration, so a
    // self-hosted runner does not register unpackaged Electron on every run.
    mkdirSync(userData, { recursive: true });
    writeFileSync(path.join(userData, 'login-item-setup'), '1');
    stderrFile = path.join(outDir, `perf-desktop-${mode}.stderr.log`);
    const port = await freePort();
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
      if (logReady(logFile)) {
        ready = true;
        break;
      }
      await sleep(500);
    }
    if (!ready) {
      fail(
        'desktopReady',
        `${readyTimeoutMs}ms 内未在 desktop.log 看到 server-ready 与 window-loaded；日志尾部：\n${logText(stderrFile, 1500)}`,
      );
      return report;
    }
    const readyAt = Date.now();
    const runDeadline = readyAt + durationMs;
    while (Date.now() < runDeadline) {
      if (exited) {
        fail('desktopExitedDuringRun', `桌面壳在运行期间退出（code=${exited.code} signal=${exited.signal}）。`);
        return report;
      }
      await sleep(Math.min(1000, Math.max(50, runDeadline - Date.now())));
    }
    const elapsedMs = Date.now() - readyAt;
    report.elapsedMs = elapsedMs;
    report.elapsedHours = elapsedMs / 3_600_000;
    if (mode === 'soak' && !smoke && report.elapsedHours < soakHours) {
      fail(
        'desktopRunDurationHours',
        `soak 只运行了 ${report.elapsedHours.toFixed(3)}h，未达到 ${soakHours}h；短时验证请加 --smoke（--duration-ms 只缩短运行时间，不满足 soak 时长门槛）。`,
      );
      return report;
    }
  } finally {
    await stopChild(child, home);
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
  report.pass = report.failures.length === 0;
  return report;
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
    pass: false,
    failures: [{ metric: 'desktopRunError', message: error instanceof Error ? error.message : String(error) }],
  };
  console.error('[perf-desktop-run] 未处理错误', error);
}
report.pass = report.failures.length === 0;
mkdirSync(path.dirname(outFile), { recursive: true });
writeFileSync(outFile, `${JSON.stringify(report, null, 2)}\n`);
console.log(
  JSON.stringify(
    {
      out: outFile,
      mode: report.mode,
      pass: report.pass,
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
