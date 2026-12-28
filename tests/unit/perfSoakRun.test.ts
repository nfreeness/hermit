import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { decideAfterChildExit, parseCommandString } from '../../scripts/perf-soak-run.mjs';

const script = fileURLToPath(new URL('../../scripts/perf-soak-run.mjs', import.meta.url));
const repoRoot = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));

function pidAlive(pid: number | null | undefined): boolean {
  if (!pid) return false;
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

function writeRunner(dir: string, name: string, body: string): string {
  const file = path.join(dir, name);
  const source = `const fs = require('node:fs');
const args = process.argv.slice(2);
const value = (name) => {
  const index = args.indexOf('--' + name);
  return index >= 0 ? args[index + 1] : null;
};
const out = value('out');
const abortFile = value('abort-file');
const stateFile = value('state-file');
const record = ${JSON.stringify(path.join(dir, `${name}.argv.json`))};
fs.writeFileSync(record, JSON.stringify(args));
function writeOut(report) {
  if (out) fs.writeFileSync(out, JSON.stringify(report));
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
${body}
`;
  fs.writeFileSync(file, source);
  return file;
}

function orchestratorPathArgs(dir: string, extra: string[] = []): string[] {
  return [
    '--abort-file',
    path.join(dir, 'soak.abort.json'),
    '--ledger-out',
    path.join(dir, 'ledger.json'),
    '--desktop-out',
    path.join(dir, 'desktop.json'),
    '--ledger-state',
    path.join(dir, 'ledger.state.json'),
    '--desktop-state',
    path.join(dir, 'desktop.state.json'),
    '--ledger-log',
    path.join(dir, 'ledger.log'),
    '--desktop-log',
    path.join(dir, 'desktop.log'),
    '--grace-ms',
    '300',
    '--term-ms',
    '200',
    ...extra,
  ];
}

function orchestratorArgs(dir: string, ledgerFile: string, desktopFile: string, extra: string[] = []): string[] {
  return [
    '--ledger-cmd',
    JSON.stringify([process.execPath, ledgerFile]),
    '--desktop-cmd',
    JSON.stringify([process.execPath, desktopFile]),
    ...orchestratorPathArgs(dir, extra),
  ];
}

function runOrchestrator(args: string[], options: { timeout?: number; env?: Record<string, string> } = {}) {
  const result = spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    env: options.env ? { ...process.env, ...options.env } : process.env,
    timeout: options.timeout ?? 30_000,
  });
  let summary: any = null;
  try {
    summary = JSON.parse(result.stdout);
  } catch {
    /* inspected by callers through stderr/status */
  }
  return { ...result, summary };
}

test('parseCommandString handles quoted strings, escapes and JSON arrays', () => {
  assert.deepEqual(parseCommandString('node "a b" --x \'c d\''), ['node', 'a b', '--x', 'c d']);
  assert.deepEqual(parseCommandString('node a\\ b --flag'), ['node', 'a b', '--flag']);
  assert.deepEqual(parseCommandString('["node","with space","--flag"]'), ['node', 'with space', '--flag']);
  assert.deepEqual(parseCommandString('   '), []);
  assert.deepEqual(parseCommandString(null), []);
});

test('decideAfterChildExit requires exit 0, no signal, report pass and no early stop', () => {
  const good = decideAfterChildExit({
    side: 'ledger',
    exit: { code: 0, signal: null },
    report: { pass: true, stoppedEarly: false },
    otherAlive: true,
    abortExists: false,
  });
  assert.deepEqual(good, { side: 'ledger', ok: true, writeAbort: false, failure: null });

  const missingReport = decideAfterChildExit({
    side: 'desktop',
    exit: { code: 0, signal: null },
    report: null,
    otherAlive: true,
    abortExists: false,
  });
  assert.equal(missingReport.ok, false);
  assert.equal(missingReport.writeAbort, true);
  assert.equal(missingReport.failure?.reportMissing, true);

  const failedReport = decideAfterChildExit({
    side: 'desktop',
    exit: { code: 0, signal: null },
    report: { pass: false, stoppedEarly: false },
    otherAlive: true,
    abortExists: true,
  });
  assert.equal(failedReport.ok, false);
  assert.equal(failedReport.writeAbort, false);
  assert.equal(failedReport.failure?.reportPass, false);

  const nonzero = decideAfterChildExit({
    side: 'ledger',
    exit: { code: 1, signal: null },
    report: { pass: true, stoppedEarly: false },
    otherAlive: false,
    abortExists: false,
  });
  assert.equal(nonzero.ok, false);
  assert.equal(nonzero.writeAbort, false);
  assert.equal(nonzero.failure?.exitCode, 1);

  const stoppedEarly = decideAfterChildExit({
    side: 'ledger',
    exit: { code: 0, signal: null },
    report: { pass: true, stoppedEarly: true },
    otherAlive: false,
    abortExists: false,
  });
  assert.equal(stoppedEarly.ok, false);
  assert.equal(stoppedEarly.failure?.stoppedEarly, true);

  const signaled = decideAfterChildExit({
    side: 'desktop',
    exit: { code: null, signal: 'SIGKILL' },
    report: { pass: true, stoppedEarly: false },
    otherAlive: true,
    abortExists: false,
  });
  assert.equal(signaled.ok, false);
  assert.equal(signaled.writeAbort, true);
  assert.equal(signaled.failure?.signal, 'SIGKILL');
});

test('orchestrator passes its arguments to both runners and succeeds when both reports pass', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-soak-run-ok-'));
  try {
    const ledger = writeRunner(
      dir,
      'ledger-ok.cjs',
      `(async () => {
  await sleep(120);
  writeOut({ kind: 'perf-soak', pass: true, stoppedEarly: false, failures: [] });
})();`,
    );
    const desktop = writeRunner(
      dir,
      'desktop-ok.cjs',
      `(async () => {
  await sleep(320);
  writeOut({ kind: 'perf-desktop-run', pass: true, stoppedEarly: false, failures: [] });
})();`,
    );
    const args = orchestratorArgs(dir, ledger, desktop);
    const result = runOrchestrator(args);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.summary, result.stderr);
    assert.equal(result.summary.pass, true);
    assert.equal(result.summary.abortWritten, false);
    assert.equal(result.summary.abortMarker, null);
    assert.equal(result.summary.graceTimedOut, false);
    assert.equal(result.summary.termTimedOut, false);
    assert.deepEqual(result.summary.killed, []);
    assert.deepEqual(result.summary.cleanupFailures, []);
    assert.equal(result.summary.sides.ledger.ok, true);
    assert.equal(result.summary.sides.desktop.ok, true);
    assert.equal(result.summary.sides.ledger.exitCode, 0);
    assert.equal(result.summary.sides.desktop.exitCode, 0);
    assert.equal(fs.existsSync(path.join(dir, 'soak.abort.json')), false);
    assert.ok(fs.existsSync(path.join(dir, 'ledger.log')));
    assert.ok(fs.existsSync(path.join(dir, 'desktop.log')));

    const ledgerArgv = JSON.parse(fs.readFileSync(path.join(dir, 'ledger-ok.cjs.argv.json'), 'utf8'));
    assert.deepEqual(ledgerArgv, [
      '--out',
      path.join(dir, 'ledger.json'),
      '--abort-file',
      path.join(dir, 'soak.abort.json'),
      '--state-file',
      path.join(dir, 'ledger.state.json'),
    ]);
    const desktopArgv = JSON.parse(fs.readFileSync(path.join(dir, 'desktop-ok.cjs.argv.json'), 'utf8'));
    assert.deepEqual(desktopArgv, [
      '--out',
      path.join(dir, 'desktop.json'),
      '--abort-file',
      path.join(dir, 'soak.abort.json'),
      '--state-file',
      path.join(dir, 'desktop.state.json'),
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('default pnpm commands pass abort, state and desktop out after literal --', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-soak-run-default-'));
  try {
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    const fakePnpm = path.join(dir, 'fake-pnpm.cjs');
    fs.writeFileSync(
      fakePnpm,
      `const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
fs.writeFileSync(
  path.join(process.env.FAKE_PNPM_DIR, args[0] + '.argv.json'),
  JSON.stringify(args),
);
const value = (name) => {
  const index = args.indexOf('--' + name);
  return index >= 0 ? args[index + 1] : null;
};
if (args[0] === 'perf:soak') {
  fs.writeFileSync(process.env.FAKE_LEDGER_OUT, JSON.stringify({ pass: true, stoppedEarly: false }));
} else {
  fs.writeFileSync(value('out'), JSON.stringify({ pass: true, stoppedEarly: false }));
}
`,
    );
    const pnpmShim = path.join(bin, 'pnpm');
    fs.writeFileSync(
      pnpmShim,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakePnpm)} "$@"\n`,
    );
    fs.chmodSync(pnpmShim, 0o755);
    const args = orchestratorPathArgs(dir);
    const result = runOrchestrator(args, {
      env: {
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        FAKE_PNPM_DIR: dir,
        FAKE_LEDGER_OUT: path.join(dir, 'ledger.json'),
      },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.summary, result.stderr);
    assert.equal(result.summary.pass, true);
    assert.equal(result.summary.sides.ledger.ok, true);
    assert.equal(result.summary.sides.desktop.ok, true);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'perf:soak.argv.json'), 'utf8')), [
      'perf:soak',
      '--',
      '--abort-file',
      path.join(dir, 'soak.abort.json'),
      '--state-file',
      path.join(dir, 'ledger.state.json'),
    ]);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'perf:desktop-run.argv.json'), 'utf8')), [
      'perf:desktop-run',
      '--',
      '--mode',
      'soak',
      '--abort-file',
      path.join(dir, 'soak.abort.json'),
      '--state-file',
      path.join(dir, 'desktop.state.json'),
      '--out',
      path.join(dir, 'desktop.json'),
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a desktop failure writes the abort marker and the ledger stops early with a partial report', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-soak-run-abort-'));
  try {
    const desktop = writeRunner(
      dir,
      'desktop-fail.cjs',
      `(async () => {
  await sleep(100);
  writeOut({ kind: 'perf-desktop-run', pass: false, stoppedEarly: false, failures: [{ metric: 'desktopBoom' }] });
  process.exit(1);
})();`,
    );
    const ledger = writeRunner(
      dir,
      'ledger-abort.cjs',
      `(async () => {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (abortFile && fs.existsSync(abortFile)) {
      const marker = JSON.parse(fs.readFileSync(abortFile, 'utf8'));
      writeOut({
        kind: 'perf-soak',
        pass: false,
        stoppedEarly: true,
        stop: { kind: 'aborted', reason: marker.reason, source: marker.source },
        failures: [{ metric: 'soakEarlyStop' }],
      });
      process.exit(1);
    }
    await sleep(50);
  }
  writeOut({ kind: 'perf-soak', pass: false, stoppedEarly: false, failures: [{ metric: 'timeout' }] });
  process.exit(1);
})();`,
    );
    const result = runOrchestrator(orchestratorArgs(dir, ledger, desktop));
    assert.equal(result.status, 1, result.stderr);
    assert.ok(result.summary, result.stderr);
    assert.equal(result.summary.pass, false);
    assert.equal(result.summary.abortWritten, true);
    assert.equal(result.summary.abortMarker.source, 'orchestrator');
    assert.equal(result.summary.abortMarker.reason, 'siblingExited');
    assert.equal(result.summary.abortMarker.failedSide, 'desktop');
    assert.equal(result.summary.abortMarker.exitCode, 1);
    assert.equal(result.summary.graceTimedOut, false);
    assert.equal(result.summary.sides.ledger.ok, false);
    assert.equal(result.summary.sides.ledger.stoppedEarly, true);
    assert.equal(result.summary.sides.ledger.stop.kind, 'aborted');
    assert.equal(result.summary.sides.ledger.stop.reason, 'siblingExited');
    assert.equal(result.summary.sides.ledger.stop.source, 'orchestrator');
    assert.equal(result.summary.sides.desktop.ok, false);
    assert.equal(result.summary.sides.desktop.pass, false);
    assert.deepEqual(result.summary.cleanupFailures, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an existing abort marker is preserved and merged with the failed side', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-soak-run-merge-'));
  try {
    const ledger = writeRunner(
      dir,
      'ledger-marker.cjs',
      `(async () => {
  fs.writeFileSync(
    abortFile,
    JSON.stringify({ source: 'ledger', reason: 'custom', at: new Date().toISOString() }),
  );
  await sleep(100);
  writeOut({ kind: 'perf-soak', pass: false, stoppedEarly: false, failures: [{ metric: 'ledgerFail' }] });
  process.exit(1);
})();`,
    );
    const desktop = writeRunner(
      dir,
      'desktop-late.cjs',
      `(async () => {
  await sleep(220);
  writeOut({ kind: 'perf-desktop-run', pass: false, stoppedEarly: false, failures: [{ metric: 'desktopFail' }] });
  process.exit(1);
})();`,
    );
    const result = runOrchestrator(orchestratorArgs(dir, ledger, desktop));
    assert.equal(result.status, 1, result.stderr);
    assert.ok(result.summary, result.stderr);
    assert.equal(result.summary.pass, false);
    assert.equal(result.summary.abortWritten, false);
    assert.equal(result.summary.abortMarker.source, 'ledger');
    assert.equal(result.summary.abortMarker.reason, 'custom');
    assert.equal(result.summary.abortMarker.failedSide, 'ledger');
    assert.equal(result.summary.sides.ledger.ok, false);
    assert.equal(result.summary.sides.desktop.ok, false);
    assert.equal(result.summary.graceTimedOut, false);
    assert.deepEqual(result.summary.cleanupFailures, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('grace timeout escalates to SIGTERM then SIGKILL and cleans ledger state children', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-soak-run-kill-ledger-'));
  const sandboxDir = path.join(repoRoot, 'tmp', `perf-soak-test-ledger-${process.pid}-${Date.now()}`);
  let pids: { browserPid?: number; serverChildPid?: number; sandboxPid?: number } | null = null;
  try {
    fs.mkdirSync(path.join(repoRoot, 'tmp'), { recursive: true });
    const ledgerPids = path.join(dir, 'ledger-pids.json');
    const desktop = writeRunner(
      dir,
      'desktop-fail.cjs',
      `(async () => {
  await sleep(100);
  writeOut({ kind: 'perf-desktop-run', pass: false, stoppedEarly: false, failures: [{ metric: 'desktopBoom' }] });
  process.exit(1);
})();`,
    );
    const ledger = writeRunner(
      dir,
      'ledger-hung.cjs',
      `const { spawn } = require('node:child_process');
const childCode = 'setInterval(() => {}, 1000)';
fs.mkdirSync(${JSON.stringify(sandboxDir)}, { recursive: true });
const browser = spawn(process.execPath, ['-e', childCode], { detached: true, stdio: 'ignore' });
const serverChild = spawn(process.execPath, ['-e', childCode], { detached: true, stdio: 'ignore' });
const sandboxChild = spawn(process.execPath, ['-e', childCode], { detached: true, stdio: 'ignore' });
browser.unref();
serverChild.unref();
sandboxChild.unref();
fs.writeFileSync(
  ${JSON.stringify(path.join(sandboxDir, 'server.pid'))},
  JSON.stringify({ pid: sandboxChild.pid }),
);
fs.writeFileSync(
  stateFile,
  JSON.stringify({
    kind: 'perf-soak',
    browserPid: browser.pid,
    serverChildPid: serverChild.pid,
    sandboxDir: ${JSON.stringify(sandboxDir)},
    at: new Date().toISOString(),
  }),
);
fs.writeFileSync(
  ${JSON.stringify(ledgerPids)},
  JSON.stringify({ browserPid: browser.pid, serverChildPid: serverChild.pid, sandboxPid: sandboxChild.pid }),
);
process.on('SIGTERM', () => {});
process.on('SIGINT', () => {});
setInterval(() => {}, 1000);`,
    );
    const result = runOrchestrator(orchestratorArgs(dir, ledger, desktop));
    const recordedPids = JSON.parse(fs.readFileSync(ledgerPids, 'utf8')) as {
      browserPid?: number;
      serverChildPid?: number;
      sandboxPid?: number;
    };
    pids = recordedPids;
    assert.equal(result.status, 1, result.stderr);
    assert.ok(result.summary, result.stderr);
    assert.equal(result.summary.pass, false);
    assert.equal(result.summary.graceTimedOut, true);
    assert.equal(result.summary.termTimedOut, true);
    assert.deepEqual(result.summary.killed, ['ledger']);
    assert.deepEqual(result.summary.cleanupFailures, []);
    assert.equal(result.summary.sides.ledger.cleanup.remaining.length, 0);
    assert.ok(result.summary.sides.ledger.cleanup.pids.length >= 3);
    assert.equal(pidAlive(recordedPids.browserPid), false);
    assert.equal(pidAlive(recordedPids.serverChildPid), false);
    assert.equal(pidAlive(recordedPids.sandboxPid), false);
    assert.equal(fs.existsSync(sandboxDir), false);
  } finally {
    if (!pids) {
      try {
        pids = JSON.parse(fs.readFileSync(path.join(dir, 'ledger-pids.json'), 'utf8'));
      } catch {
        pids = null;
      }
    }
    forceKill(pids?.browserPid);
    forceKill(pids?.serverChildPid);
    forceKill(pids?.sandboxPid);
    fs.rmSync(sandboxDir, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('grace timeout cleans desktop state electron and server children after SIGKILL', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-soak-run-kill-desktop-'));
  const home = path.join(dir, 'desktop-home');
  let pids: { electronPid?: number; serverPid?: number } | null = null;
  try {
    const desktopPids = path.join(dir, 'desktop-pids.json');
    const ledger = writeRunner(
      dir,
      'ledger-fail.cjs',
      `(async () => {
  await sleep(100);
  writeOut({ kind: 'perf-soak', pass: false, stoppedEarly: false, failures: [{ metric: 'ledgerBoom' }] });
  process.exit(1);
})();`,
    );
    const desktop = writeRunner(
      dir,
      'desktop-hung.cjs',
      `const { spawn } = require('node:child_process');
const path = require('node:path');
const home = ${JSON.stringify(home)};
fs.mkdirSync(home, { recursive: true });
const childCode = 'setInterval(() => {}, 1000)';
const electron = spawn(process.execPath, ['-e', childCode], { detached: true, stdio: 'ignore' });
const serverScript = path.join(home, 'server', 'src', 'index.ts');
fs.mkdirSync(path.dirname(serverScript), { recursive: true });
fs.writeFileSync(serverScript, childCode);
const server = spawn(process.execPath, [serverScript], { detached: true, stdio: 'ignore' });
electron.unref();
server.unref();
fs.writeFileSync(
  ${JSON.stringify(path.join(home, 'server.json'))},
  JSON.stringify({ app: 'hermit', pid: server.pid, startedAt: new Date().toISOString() }),
);
fs.writeFileSync(
  stateFile,
  JSON.stringify({
    kind: 'perf-desktop',
    electronPid: electron.pid,
    home,
    serverPid: server.pid,
    at: new Date().toISOString(),
  }),
);
fs.writeFileSync(
  ${JSON.stringify(desktopPids)},
  JSON.stringify({ electronPid: electron.pid, serverPid: server.pid }),
);
process.on('SIGTERM', () => {});
process.on('SIGINT', () => {});
setInterval(() => {}, 1000);`,
    );
    const result = runOrchestrator(orchestratorArgs(dir, ledger, desktop));
    const recordedPids = JSON.parse(fs.readFileSync(desktopPids, 'utf8')) as {
      electronPid?: number;
      serverPid?: number;
    };
    pids = recordedPids;
    assert.equal(result.status, 1, result.stderr);
    assert.ok(result.summary, result.stderr);
    assert.equal(result.summary.pass, false);
    assert.equal(result.summary.graceTimedOut, true);
    assert.equal(result.summary.termTimedOut, true);
    assert.deepEqual(result.summary.killed, ['desktop']);
    assert.deepEqual(result.summary.cleanupFailures, []);
    assert.equal(result.summary.sides.desktop.cleanup.remaining.length, 0);
    assert.equal(pidAlive(recordedPids.electronPid), false);
    assert.equal(pidAlive(recordedPids.serverPid), false);
  } finally {
    if (!pids) {
      try {
        pids = JSON.parse(fs.readFileSync(path.join(dir, 'desktop-pids.json'), 'utf8'));
      } catch {
        pids = null;
      }
    }
    forceKill(pids?.electronPid);
    forceKill(pids?.serverPid);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
