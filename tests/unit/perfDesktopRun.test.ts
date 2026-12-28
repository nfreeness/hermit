import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../scripts/perf-desktop-run.mjs', import.meta.url));
const baseBudgets = JSON.parse(
  fs.readFileSync(fileURLToPath(new URL('../perf/perf-budgets.json', import.meta.url)), 'utf8'),
);

function writeBudgets(dir: string, mutate: (budgets: any) => void): string {
  const budgets = structuredClone(baseBudgets);
  mutate(budgets);
  const file = path.join(dir, 'budgets.json');
  fs.writeFileSync(file, JSON.stringify(budgets));
  return file;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function forceKill(pid: number | null | undefined): void {
  if (!pid) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

function writeProgrammableElectron(dir: string, scenario: string): string {
  const file = path.join(dir, 'fake-electron-dynamic');
  const source = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const home = process.env.HERMIT_DESKTOP_HOME;
if (!home) process.exit(3);
if (!fs.existsSync(path.join(process.env.HERMIT_DESKTOP_USER_DATA || '', 'login-item-setup'))) process.exit(4);
const log = path.join(home, 'logs', 'desktop.log');
fs.mkdirSync(path.dirname(log), { recursive: true });
const now = Date.now();
const iso = (ms) => new Date(ms).toISOString();
function logLine(at, msg, data = {}, windowId = 1, level = 'info') {
  return JSON.stringify({
    ts: iso(at),
    level,
    msg,
    bindings: { module: 'desktop', ...(windowId === null ? {} : { windowId }) },
    ...(Object.keys(data).length > 0 ? { data } : {}),
  });
}
const startup = [
  logLine(now - 5000, 'desktop_started', { pid: 1 }, null),
  logLine(now - 5000, 'desktop_previous_exit', { unclean: false }, null),
  logLine(now - 5000, 'window_created', { sinceStartMs: 50, loadPlan: 'skeleton', show: true }),
  logLine(now - 4950, 'skeleton_loaded', { sinceStartMs: 100 }),
  logLine(now - 4900, 'window_ready_to_show', { sinceStartMs: 150, skeleton: true }),
  logLine(now - 4500, 'server_ready', { sinceStartMs: 550 }),
  logLine(now - 4400, 'window_loaded', { sinceStartMs: 650, deferred: true, loaded: true, shown: false, reason: 'server-ready', serverReadyMs: 550 }),
];
function mem(at, working, peak, heap) {
  return logLine(at, 'renderer_memory', { pid: 4242, workingSetMb: working, peakWorkingSetMb: peak, heapMb: heap, periodic: true });
}
fs.writeFileSync(log, startup.join('\\n') + '\\n' + mem(now, 300, 320, 200) + '\\n');
fs.writeFileSync(path.join(home, 'fake.pid'), String(process.pid));
function append(text) { fs.appendFileSync(log, text); }
${scenario}
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
setInterval(() => {}, 1000);
`;
  fs.writeFileSync(file, source);
  fs.chmodSync(file, 0o755);
  return file;
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('waitFor timeout');
}

function runAsync(args: string[], env: Record<string, string> = {}) {
  const child = spawn(process.execPath, [script, ...args], {
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += String(chunk);
  });
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk);
  });
  const done = new Promise<{ status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>(
    (resolve) => {
      child.on('close', (status, signal) => resolve({ status, signal, stdout, stderr }));
    },
  );
  return { child, done };
}

function writeFakeElectron(dir: string): string {
  const file = path.join(dir, 'fake-electron');
  const source = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const home = process.env.HERMIT_DESKTOP_HOME;
if (!home) process.exit(3);
// The isolated profile must opt out of login-item registration.
if (!fs.existsSync(path.join(process.env.HERMIT_DESKTOP_USER_DATA || '', 'login-item-setup'))) process.exit(4);
const log = path.join(home, 'logs', 'desktop.log');
fs.mkdirSync(path.dirname(log), { recursive: true });
const now = Date.now();
const iso = (ms) => new Date(ms).toISOString();
function logLine(at, msg, data = {}, windowId = 1, level = 'info') {
  return JSON.stringify({
    ts: iso(at),
    level,
    msg,
    bindings: { module: 'desktop', ...(windowId === null ? {} : { windowId }) },
    ...(Object.keys(data).length > 0 ? { data } : {}),
  });
}
const bad = process.env.FAKE_DESKTOP_BAD === '1';
const memory = bad
  ? { pid: 4242, workingSetMb: 4096, peakWorkingSetMb: 5000, heapMb: 4096, periodic: true }
  : { pid: 4242, workingSetMb: 300, peakWorkingSetMb: 320, heapMb: 200, periodic: true };
const lines = [
  logLine(now - 61000, 'renderer_memory', memory),
  logLine(now - 5000, 'desktop_started', { pid: 1 }, null),
  logLine(now - 5000, 'window_created', { sinceStartMs: 50, loadPlan: 'skeleton', show: true }),
  logLine(now - 4950, 'skeleton_loaded', { sinceStartMs: 100 }),
  logLine(now - 4900, 'window_ready_to_show', { sinceStartMs: 150, skeleton: true }),
  logLine(now - 4500, 'server_ready', { sinceStartMs: 550 }),
  logLine(now - 4400, 'window_loaded', { sinceStartMs: 650, deferred: true, loaded: true, shown: false, reason: 'server-ready', serverReadyMs: 550 }),
  logLine(now, 'renderer_memory', memory),
];
fs.writeFileSync(log, lines.join('\\n') + '\\n');
process.on('SIGTERM', () => process.exit(0));
setInterval(() => {}, 1000);
`;
  fs.writeFileSync(file, source);
  fs.chmodSync(file, 0o755);
  return file;
}

function run(args: string[], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 30_000,
  });
}

test('missing Electron binary fails with an actionable metric instead of skipping', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-desktop-run-missing-'));
  try {
    const out = path.join(dir, 'run.json');
    const result = run(['--mode', 'nightly', '--electron-bin', path.join(dir, 'nope'), '--out', out]);
    assert.equal(result.status, 1);
    const report = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.equal(report.pass, false);
    assert.equal(report.failures[0].metric, 'desktopElectronBinary');
    assert.match(report.failures[0].message, /Electron 二进制/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('launches the shell, archives desktop.log and runs both gates', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-desktop-run-good-'));
  try {
    const fake = writeFakeElectron(dir);
    const home = path.join(dir, 'home');
    const out = path.join(dir, 'run.json');
    const result = run([
      '--mode',
      'nightly',
      '--electron-bin',
      fake,
      '--home',
      home,
      '--duration-ms',
      '300',
      '--out',
      out,
    ]);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.equal(report.pass, true, JSON.stringify(report.failures));
    assert.equal(report.startup.status, 0);
    assert.equal(report.memory.status, 0);
    assert.equal(report.startup.report.pass, true);
    assert.equal(report.memory.report.pass, true);
    assert.ok(report.elapsedMs >= 200);
    assert.ok(fs.existsSync(report.archivedLog), 'desktop.log archived next to the report');
    const log = fs.readFileSync(report.archivedLog, 'utf8');
    assert.match(log, /"msg":"renderer_memory"/);
    assert.match(log, /"windowId":1/);
    assert.equal(report.memory.report.summary['desktop.rendererPeriodicSamples'].max, 2);
    assert.equal(report.startup.report.summary['desktopStartup.hiddenEarlyLoads'].max, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a memory gate failure fails the run with the exact metric', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-desktop-run-bad-'));
  try {
    const fake = writeFakeElectron(dir);
    const home = path.join(dir, 'home');
    const out = path.join(dir, 'run.json');
    const result = run(
      ['--mode', 'nightly', '--electron-bin', fake, '--home', home, '--duration-ms', '200', '--out', out],
      { FAKE_DESKTOP_BAD: '1' },
    );
    assert.equal(result.status, 1);
    const report = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.equal(report.pass, false);
    const failure = report.failures.find((item: { metric: string }) => item.metric === 'desktopMemoryGate');
    assert.ok(failure, JSON.stringify(report.failures));
    assert.match(failure.message, /desktop\.rendererWorkingSetMaxMb/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('soak mode enforces the full duration unless explicitly marked smoke', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-desktop-run-soak-'));
  try {
    const fake = writeFakeElectron(dir);
    const home = path.join(dir, 'home');
    const out = path.join(dir, 'run.json');
    const short = run(['--mode', 'soak', '--electron-bin', fake, '--home', home, '--duration-ms', '200', '--out', out]);
    assert.equal(short.status, 1);
    const report = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.equal(report.pass, false);
    const durationFailure = report.failures.find(
      (item: { metric: string }) => item.metric === 'desktopRunDurationHours',
    );
    assert.ok(durationFailure, JSON.stringify(report.failures));
    assert.match(durationFailure.message, /--smoke/);
    assert.doesNotMatch(durationFailure.message, /请加 --smoke 或 --duration-ms/);

    // `--smoke` is the explicit short verification path and still runs the gates.
    const smokeOut = path.join(dir, 'smoke.json');
    const smoke = run([
      '--mode',
      'soak',
      '--smoke',
      '--electron-bin',
      fake,
      '--home',
      path.join(dir, 'home-smoke'),
      '--duration-ms',
      '200',
      '--out',
      smokeOut,
    ]);
    assert.equal(smoke.status, 0, smoke.stderr);
    const smokeReport = JSON.parse(fs.readFileSync(smokeOut, 'utf8'));
    assert.equal(smokeReport.pass, true, JSON.stringify(smokeReport.failures));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('soak hard renderer event appends stop immediately with a partial report', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-desktop-run-renderer-gone-'));
  try {
    const fake = writeProgrammableElectron(
      dir,
      "append(logLine(now + 1000, 'renderer_gone', { reason: 'crashed' }, 1, 'error') + '\\n');",
    );
    const out = path.join(dir, 'run.json');
    const result = run([
      '--mode',
      'soak',
      '--electron-bin',
      fake,
      '--home',
      path.join(dir, 'home'),
      '--duration-ms',
      '30000',
      '--out',
      out,
    ]);
    assert.equal(result.status, 1);
    const report = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.equal(report.pass, false);
    assert.equal(report.stoppedEarly, true);
    assert.equal(report.partial, true);
    assert.equal(report.stop.kind, 'hard');
    assert.equal(report.stop.reason, 'renderer_gone');
    assert.equal(report.stop.metric, 'desktopRendererEvents');
    assert.ok(
      report.failures.some((item: { metric: string }) => item.metric === 'desktopEarlyStop'),
      JSON.stringify(report.failures),
    );
    assert.ok(report.elapsedMs < 10_000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('soak repeated over-limit sample polled again does not advance the absolute guard', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-desktop-run-repeat-'));
  try {
    const budgets = writeBudgets(dir, (value) => {
      value.protocol.earlyStop.desktop.pollMs = 100;
    });
    const fake = writeProgrammableElectron(dir, "append(mem(now + 1000, 3000, 3100, 500) + '\\n');");
    const out = path.join(dir, 'run.json');
    const result = run([
      '--mode',
      'soak',
      '--smoke',
      '--electron-bin',
      fake,
      '--budgets',
      budgets,
      '--home',
      path.join(dir, 'home'),
      '--duration-ms',
      '1200',
      '--out',
      out,
    ]);
    assert.equal(result.status, 1);
    const report = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.equal(report.stoppedEarly, false);
    assert.equal(report.stop, null);
    assert.ok(
      !report.failures.some((item: { metric: string }) => item.metric === 'desktopEarlyStop'),
      JSON.stringify(report.failures),
    );
    assert.ok(
      report.failures.some((item: { metric: string }) => item.metric === 'desktopMemoryGate'),
      JSON.stringify(report.failures),
    );
    assert.ok(report.elapsedMs >= 900);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('soak three new over-limit samples stop early with absolute-sustained', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-desktop-run-absolute-'));
  try {
    const budgets = writeBudgets(dir, (value) => {
      value.protocol.earlyStop.desktop.pollMs = 100;
    });
    const fake = writeProgrammableElectron(
      dir,
      `setTimeout(() => {
  append([
    mem(now + 1000, 3000, 3100, 500),
    mem(now + 2000, 3100, 3200, 500),
    mem(now + 3000, 3200, 3300, 500),
  ].join('\\n') + '\\n');
}, 1500);`,
    );
    const out = path.join(dir, 'run.json');
    const result = run([
      '--mode',
      'soak',
      '--electron-bin',
      fake,
      '--budgets',
      budgets,
      '--home',
      path.join(dir, 'home'),
      '--duration-ms',
      '30000',
      '--out',
      out,
    ]);
    assert.equal(result.status, 1);
    const report = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.equal(report.pass, false);
    assert.equal(report.stoppedEarly, true);
    assert.equal(report.partial, true);
    assert.equal(report.stop.kind, 'absolute-sustained');
    assert.equal(report.stop.metric, 'desktop.rendererWorkingSetMaxMb');
    assert.equal(report.stop.actual, 3200);
    assert.equal(report.stop.allowed, 2048);
    assert.ok(report.elapsedMs < 10_000, `elapsedMs=${report.elapsedMs}`);
    assert.ok(report.failures.some((item: { metric: string }) => item.metric === 'desktopEarlyStop'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('soak drift requires repeated scheduled evaluations and stops on sustained growth', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-desktop-run-drift-'));
  try {
    const budgets = writeBudgets(dir, (value) => {
      value.protocol.earlyStop.desktop.pollMs = 100;
    });
    const fake = writeProgrammableElectron(
      dir,
      `setTimeout(() => {
  append([
    mem(now + 6 * 3600000, 516, 536, 200),
    mem(now + 6 * 3600000 + 600000, 522, 542, 200),
    mem(now + 6 * 3600000 + 1200000, 528, 548, 200),
  ].join('\\n') + '\\n');
}, 1200);`,
    );
    const out = path.join(dir, 'run.json');
    const result = run([
      '--mode',
      'soak',
      '--electron-bin',
      fake,
      '--budgets',
      budgets,
      '--home',
      path.join(dir, 'home'),
      '--duration-ms',
      '30000',
      '--out',
      out,
    ]);
    assert.equal(result.status, 1);
    const report = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.equal(report.pass, false);
    assert.equal(report.stoppedEarly, true);
    assert.equal(report.partial, true);
    assert.equal(report.stop.kind, 'drift-sustained');
    assert.equal(report.stop.metric, 'desktop.rendererWorkingSetMaxMb');
    assert.ok(report.stop.actual > report.stop.allowed, JSON.stringify(report.stop));
    assert.ok(report.elapsedMs < 10_000, `elapsedMs=${report.elapsedMs}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('soak transient spike does not trigger drift early stop', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-desktop-run-transient-'));
  try {
    const budgets = writeBudgets(dir, (value) => {
      value.protocol.earlyStop.desktop.pollMs = 100;
    });
    const fake = writeProgrammableElectron(
      dir,
      `setTimeout(() => {
  append([
    mem(now + 6 * 3600000, 500, 520, 200),
    mem(now + 6 * 3600000 + 600000, 300, 320, 200),
    mem(now + 6 * 3600000 + 1200000, 300, 320, 200),
  ].join('\\n') + '\\n');
}, 400);`,
    );
    const out = path.join(dir, 'run.json');
    const result = run([
      '--mode',
      'soak',
      '--smoke',
      '--electron-bin',
      fake,
      '--budgets',
      budgets,
      '--home',
      path.join(dir, 'home'),
      '--duration-ms',
      '1000',
      '--out',
      out,
    ]);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.equal(report.pass, true, JSON.stringify(report.failures));
    assert.equal(report.stoppedEarly, false);
    assert.equal(report.stop, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('soak final log gate still scans a complete JSONL renderer event without a trailing newline', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-desktop-run-final-scan-'));
  try {
    const fake = writeProgrammableElectron(
      dir,
      "append(logLine(now + 1000, 'renderer_gone', { reason: 'crashed' }, 1, 'error'));",
    );
    const out = path.join(dir, 'run.json');
    const result = run([
      '--mode',
      'soak',
      '--smoke',
      '--electron-bin',
      fake,
      '--home',
      path.join(dir, 'home'),
      '--duration-ms',
      '300',
      '--out',
      out,
    ]);
    assert.equal(result.status, 1);
    const report = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.equal(report.pass, false);
    assert.equal(report.stoppedEarly, false);
    assert.ok(
      report.failures.some((item: { metric: string }) => item.metric === 'desktopRendererEvents'),
      JSON.stringify(report.failures),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('soak external abort marker produces a partial report without overwriting the marker', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-desktop-run-abort-'));
  let electronPid: number | null = null;
  try {
    const budgets = writeBudgets(dir, (value) => {
      value.protocol.earlyStop.desktop.pollMs = 100;
    });
    const fake = writeProgrammableElectron(dir, '');
    const home = path.join(dir, 'home');
    const out = path.join(dir, 'run.json');
    const abortFile = path.join(dir, 'soak.abort.json');
    const stateFile = path.join(dir, 'desktop.state.json');
    const spawned = runAsync([
      '--mode',
      'soak',
      '--electron-bin',
      fake,
      '--budgets',
      budgets,
      '--home',
      home,
      '--duration-ms',
      '30000',
      '--abort-file',
      abortFile,
      '--state-file',
      stateFile,
      '--out',
      out,
    ]);
    await waitFor(() => fs.existsSync(path.join(home, 'logs', 'desktop.log')));
    await new Promise((resolve) => setTimeout(resolve, 1000));
    fs.writeFileSync(
      abortFile,
      JSON.stringify({ source: 'ledger', reason: 'siblingExited', at: new Date().toISOString() }),
    );
    const result = await Promise.race([
      spawned.done,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('runner timeout')), 15_000)),
    ]);
    assert.equal(result.status, 1);
    const report = JSON.parse(fs.readFileSync(out, 'utf8'));
    electronPid = report.electronPid;
    assert.equal(report.pass, false);
    assert.equal(report.stoppedEarly, true);
    assert.equal(report.partial, true);
    assert.equal(report.stop.kind, 'aborted');
    assert.equal(report.stop.reason, 'siblingExited');
    assert.equal(report.stop.source, 'ledger');
    assert.equal(fs.readFileSync(abortFile, 'utf8').includes('siblingExited'), true);
    assert.equal(JSON.parse(fs.readFileSync(abortFile, 'utf8')).source, 'ledger');
    assert.equal(fs.existsSync(stateFile), false);
    assert.equal(pidAlive(report.electronPid), false);
  } finally {
    forceKill(electronPid);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('soak SIGTERM stops gracefully, writes a partial report and cleans Electron and server', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-desktop-run-sigterm-'));
  let electronPid: number | null = null;
  let serverPid: number | null = null;
  try {
    const budgets = writeBudgets(dir, (value) => {
      value.protocol.earlyStop.desktop.pollMs = 100;
    });
    const fake = writeProgrammableElectron(
      dir,
      `const serverScript = path.join(home, 'server', 'src', 'index.ts');
fs.mkdirSync(path.dirname(serverScript), { recursive: true });
fs.writeFileSync(serverScript, "import fs from 'node:fs';\\nprocess.on('SIGTERM', () => { fs.writeFileSync(process.env.FAKE_SERVER_SIGNAL, 'SIGTERM'); process.exit(0); });\\nsetInterval(() => {}, 1000);\\n");
const server = spawn(process.execPath, [serverScript], { detached: true, stdio: 'ignore' });
server.unref();
fs.writeFileSync(path.join(home, 'server.json'), JSON.stringify({ app: 'hermit', pid: server.pid, startedAt: new Date().toISOString() }));
fs.writeFileSync(path.join(process.env.FAKE_PID_DIR, 'server.pid'), String(server.pid));`,
    );
    const home = path.join(dir, 'home');
    const out = path.join(dir, 'run.json');
    const stateFile = path.join(dir, 'desktop.state.json');
    const serverSignalFile = path.join(dir, 'server.signal');
    const spawned = runAsync(
      [
        '--mode',
        'soak',
        '--electron-bin',
        fake,
        '--budgets',
        budgets,
        '--home',
        home,
        '--duration-ms',
        '30000',
        '--state-file',
        stateFile,
        '--out',
        out,
      ],
      { FAKE_PID_DIR: dir, FAKE_SERVER_SIGNAL: serverSignalFile },
    );
    await waitFor(
      () => fs.existsSync(path.join(home, 'logs', 'desktop.log')) && fs.existsSync(path.join(dir, 'server.pid')),
    );
    serverPid = Number(fs.readFileSync(path.join(dir, 'server.pid'), 'utf8'));
    electronPid = Number(fs.readFileSync(path.join(home, 'fake.pid'), 'utf8'));
    await new Promise((resolve) => setTimeout(resolve, 1000));
    spawned.child.kill('SIGTERM');
    const result = await Promise.race([
      spawned.done,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('runner timeout')), 15_000)),
    ]);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.signal, null);
    const report = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.equal(report.pass, false);
    assert.equal(report.stoppedEarly, true);
    assert.equal(report.partial, true);
    assert.equal(report.stop.kind, 'signal');
    assert.equal(report.stop.signal, 'SIGTERM');
    assert.ok(report.stop.reason.includes('SIGTERM'));
    assert.ok(report.failures.some((item: { metric: string }) => item.metric === 'desktopEarlyStop'));
    assert.equal(fs.existsSync(stateFile), false);
    assert.equal(pidAlive(electronPid), false, `electron ${electronPid} should be dead`);
    assert.equal(pidAlive(serverPid), false, `server ${serverPid} should be dead`);
    assert.equal(fs.readFileSync(serverSignalFile, 'utf8'), 'SIGTERM');
  } finally {
    forceKill(serverPid);
    forceKill(electronPid);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the isolated runner pins HERMIT_LOG_LEVEL=info even when the host is quieter', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-desktop-run-level-'));
  try {
    const fake = writeProgrammableElectron(
      dir,
      "fs.writeFileSync(path.join(home, 'env-level.txt'), String(process.env.HERMIT_LOG_LEVEL));",
    );
    const home = path.join(dir, 'home');
    const out = path.join(dir, 'run.json');
    const result = run(
      ['--mode', 'nightly', '--electron-bin', fake, '--home', home, '--duration-ms', '200', '--out', out],
      { HERMIT_LOG_LEVEL: 'warn' },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.readFileSync(path.join(home, 'env-level.txt'), 'utf8'), 'info');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
