import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../scripts/perf-desktop-run.mjs', import.meta.url));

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
const bad = process.env.FAKE_DESKTOP_BAD === '1';
const memory = bad
  ? 'pid=4242 workingSetMb=4096 peakWorkingSetMb=5000 heapMb=4096 periodic=true'
  : 'pid=4242 workingSetMb=300 peakWorkingSetMb=320 heapMb=200 periodic=true';
const lines = [
  iso(now - 61000) + ' renderer-memory window=1 ' + memory,
  iso(now - 5000) + ' window-created window=1 sinceStartMs=50 loadPlan="skeleton" show=true',
  iso(now - 4950) + ' skeleton-loaded window=1 sinceStartMs=100',
  iso(now - 4900) + ' window-ready-to-show window=1 sinceStartMs=150 skeleton=true',
  iso(now - 4500) + ' server-ready window=1 sinceStartMs=550',
  iso(now - 4400) + ' window-loaded window=1 sinceStartMs=650 deferred=true loaded=true shown=false reason="server-ready" serverReadyMs=550',
  iso(now) + ' renderer-memory window=1 ' + memory,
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
    assert.match(log, /renderer-memory window=1 pid=4242/);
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
