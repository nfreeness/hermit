/**
 * CI soak orchestrator: runs the ledger and desktop soak runners concurrently,
 * coordinates early-stop abort markers, and guarantees no detached children
 * survive a hung or SIGKILLed runner.
 *
 *   node scripts/perf-soak-run.mjs
 *     --abort-file tmp/perf-soak.abort
 *     --ledger-out tmp/perf-soak.json --desktop-out tmp/perf-desktop-soak.json
 *     --ledger-state tmp/perf-soak-ledger.state.json
 *     --desktop-state tmp/perf-desktop-soak.state.json
 *     --grace-ms 60000 --term-ms 15000
 *
 * `--ledger-cmd` / `--desktop-cmd` replace the default `pnpm` commands for
 * tests and local fault injection.
 */
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  processAlive,
  readServerPid,
  sleep,
  stopDesktopTree,
  stopLedgerTree,
  terminatePid,
} from './perf-desktop-process.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url)).replace(/\/+$/, '');

function argValue(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0 && process.argv[index + 1] && !process.argv[index + 1].startsWith('--')) {
    return process.argv[index + 1];
  }
  return fallback;
}

export function parseCommandString(value) {
  const trimmed = String(value ?? '').trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string')) return parsed;
    } catch {
      /* fall through to whitespace parsing */
    }
  }
  const tokens = [];
  let current = '';
  let quote = null;
  let escaped = false;
  for (const ch of trimmed) {
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

function readJsonFile(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonAtomic(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, file);
}

/**
 * Pure exit classification: success requires exit code 0, no signal, a report
 * whose pass is exactly true, and not stoppedEarly. A failure asks the caller
 * to notify the still-running sibling only when no abort marker exists yet.
 */
export function decideAfterChildExit({ side, exit, report, otherAlive = false, abortExists = false } = {}) {
  const exitCode = typeof exit?.code === 'number' ? exit.code : null;
  const signal = exit?.signal ?? null;
  const ok =
    exitCode === 0 &&
    signal === null &&
    report !== null &&
    typeof report === 'object' &&
    report.pass === true &&
    report.stoppedEarly !== true;
  if (ok) {
    return { side, ok: true, writeAbort: false, failure: null };
  }
  const failure = {
    side,
    exitCode,
    signal,
    error: exit?.error ?? null,
    reportMissing: report === null || typeof report !== 'object',
    reportPass: report && typeof report === 'object' ? (report.pass ?? null) : null,
    stoppedEarly: report && typeof report === 'object' ? (report.stoppedEarly ?? null) : null,
  };
  return {
    side,
    ok: false,
    writeAbort: Boolean(otherAlive) && !abortExists,
    failure,
  };
}

function signalGroup(pid, signal) {
  if (!pid) return false;
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  }
}

export async function runOrchestrator(options = {}) {
  const abortFile = path.resolve(repoRoot, options.abortFile ?? argValue('abort-file', 'tmp/perf-soak.abort'));
  const ledgerOut = path.resolve(repoRoot, options.ledgerOut ?? argValue('ledger-out', 'tmp/perf-soak.json'));
  const desktopOut = path.resolve(
    repoRoot,
    options.desktopOut ?? argValue('desktop-out', 'tmp/perf-desktop-soak.json'),
  );
  const ledgerState = path.resolve(
    repoRoot,
    options.ledgerState ?? argValue('ledger-state', 'tmp/perf-soak-ledger.state.json'),
  );
  const desktopState = path.resolve(
    repoRoot,
    options.desktopState ?? argValue('desktop-state', 'tmp/perf-desktop-soak.state.json'),
  );
  const ledgerLog = path.resolve(repoRoot, options.ledgerLog ?? argValue('ledger-log', 'tmp/perf-soak-run.log'));
  const desktopLog = path.resolve(
    repoRoot,
    options.desktopLog ?? argValue('desktop-log', 'tmp/perf-desktop-soak-run.log'),
  );
  const graceMs = Number(options.graceMs ?? argValue('grace-ms', '60000')) || 60_000;
  const termMs = Number(options.termMs ?? argValue('term-ms', '15000')) || 15_000;
  const ledgerCmdValue = options.ledgerCmd ?? argValue('ledger-cmd', '');
  const desktopCmdValue = options.desktopCmd ?? argValue('desktop-cmd', '');

  for (const file of [abortFile, ledgerState, desktopState, ledgerOut, desktopOut]) {
    try {
      rmSync(file, { force: true });
    } catch {
      /* best effort */
    }
  }
  for (const file of [abortFile, ledgerState, desktopState, ledgerLog, desktopLog, ledgerOut, desktopOut]) {
    mkdirSync(path.dirname(file), { recursive: true });
  }

  const sides = {
    ledger: {
      side: 'ledger',
      outFile: ledgerOut,
      stateFile: ledgerState,
      logFile: ledgerLog,
      command: null,
      args: [],
      child: null,
      pid: null,
      exit: null,
      report: null,
      outcome: null,
      exitPromise: null,
    },
    desktop: {
      side: 'desktop',
      outFile: desktopOut,
      stateFile: desktopState,
      logFile: desktopLog,
      command: null,
      args: [],
      child: null,
      pid: null,
      exit: null,
      report: null,
      outcome: null,
      exitPromise: null,
    },
  };

  if (ledgerCmdValue) {
    sides.ledger.command = parseCommandString(ledgerCmdValue);
    sides.ledger.args = ['--out', ledgerOut, '--abort-file', abortFile, '--state-file', ledgerState];
  } else {
    sides.ledger.command = ['pnpm'];
    sides.ledger.args = ['perf:soak', '--', '--abort-file', abortFile, '--state-file', ledgerState];
  }
  if (desktopCmdValue) {
    sides.desktop.command = parseCommandString(desktopCmdValue);
    sides.desktop.args = ['--out', desktopOut, '--abort-file', abortFile, '--state-file', desktopState];
  } else {
    sides.desktop.command = ['pnpm'];
    sides.desktop.args = [
      'perf:desktop-run',
      '--',
      '--mode',
      'soak',
      '--abort-file',
      abortFile,
      '--state-file',
      desktopState,
      '--out',
      desktopOut,
    ];
  }

  let abortInfo = null;
  let abortWrittenByOrchestrator = false;
  let graceDeadlineMs = null;
  let termDeadlineMs = null;
  let graceTimedOut = false;
  let termTimedOut = false;
  let killIssued = false;
  const killedSides = new Set();
  const cleanupPromises = new Map();
  const cleanupResults = new Map();
  const cleanupFailures = [];

  const otherSide = (side) => (side === 'ledger' ? 'desktop' : 'ledger');

  function mergeAbortFailedSide(side) {
    const existing = readJsonFile(abortFile);
    if (!existing || typeof existing !== 'object') return;
    if (existing.failedSide === undefined) {
      const merged = { ...existing, failedSide: side };
      try {
        writeJsonAtomic(abortFile, merged);
        abortInfo = merged;
      } catch {
        /* keep original marker if merging fails */
      }
    } else {
      abortInfo = existing;
    }
  }

  function handleSideExit(s) {
    const other = sides[otherSide(s.side)];
    const otherAlive = Boolean(other.child && other.exit === null);
    const abortExists = existsSync(abortFile);
    const outcome = decideAfterChildExit({
      side: s.side,
      exit: s.exit,
      report: s.report,
      otherAlive,
      abortExists,
    });
    s.outcome = outcome;
    if (outcome.writeAbort) {
      abortInfo = {
        source: 'orchestrator',
        reason: 'siblingExited',
        failedSide: s.side,
        exitCode: s.exit?.code ?? null,
        signal: s.exit?.signal ?? null,
        at: new Date().toISOString(),
      };
      try {
        writeJsonAtomic(abortFile, abortInfo);
        abortWrittenByOrchestrator = true;
      } catch (error) {
        cleanupFailures.push({
          side: s.side,
          metric: 'abortWrite',
          message: String(error?.message ?? error),
        });
      }
    } else if (!outcome.ok && otherAlive && abortExists) {
      mergeAbortFailedSide(s.side);
    }
    if (!outcome.ok && otherAlive && graceDeadlineMs === null) {
      graceDeadlineMs = Date.now() + graceMs;
    }
  }

  function startSide(side) {
    const s = sides[side];
    let resolveExit;
    s.exitPromise = new Promise((resolve) => {
      resolveExit = resolve;
    });
    let settled = false;
    const finish = (exit) => {
      if (settled) return;
      settled = true;
      s.exit = exit;
      s.report = readJsonFile(s.outFile);
      handleSideExit(s);
      resolveExit(exit);
    };
    let fd;
    try {
      fd = openSync(s.logFile, 'w');
      const child = spawn(s.command[0], [...s.command.slice(1), ...s.args], {
        cwd: repoRoot,
        env: process.env,
        detached: true,
        stdio: ['ignore', fd, fd],
      });
      s.child = child;
      s.pid = child.pid ?? null;
      child.once('exit', (code, signal) => finish({ code, signal }));
      child.once('error', (error) => finish({ code: null, signal: null, error: String(error?.message ?? error) }));
    } catch (error) {
      finish({ code: null, signal: null, error: String(error?.message ?? error) });
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          /* ignore */
        }
      }
    }
  }

  async function cleanupSide(side) {
    const s = sides[side];
    const state = readJsonFile(s.stateFile);
    if (!state || typeof state !== 'object') {
      const result = { side, stateFile: s.stateFile, stateMissing: true, remaining: [] };
      cleanupResults.set(side, result);
      if (killedSides.has(side)) {
        cleanupFailures.push({
          side,
          metric: 'stateFileMissing',
          message: `强杀 ${side} 后缺少状态文件，无法兜底清理子进程：${s.stateFile}`,
        });
      }
      return result;
    }
    if (side === 'ledger') {
      const result = await stopLedgerTree({
        state,
        timeoutMs: Math.max(2_000, termMs),
        cleanupSandbox: true,
        allowedRoots: [path.resolve(repoRoot, 'tmp')],
      });
      const candidates = new Set([
        ...(state.browserPid ? [state.browserPid] : []),
        ...(state.serverChildPid ? [state.serverChildPid] : []),
        ...(result.sandboxPid ? [result.sandboxPid] : []),
        ...(result.pids ?? []),
      ]);
      const remaining = [...candidates].filter((pid) => processAlive(pid));
      const summary = {
        side,
        stateFile: s.stateFile,
        sandboxDir: state.sandboxDir ?? null,
        pids: [...candidates],
        sandboxPid: result.sandboxPid ?? null,
        remaining,
      };
      cleanupResults.set(side, summary);
      if (remaining.length > 0) {
        cleanupFailures.push({
          side,
          metric: 'orphanProcesses',
          message: `ledger 兜底清理后仍有存活进程：${remaining.join(',')}`,
          pids: remaining,
        });
      }
      return summary;
    }
    const stateServerPid = typeof state.serverPid === 'number' ? state.serverPid : null;
    const result = await stopDesktopTree({
      electronPid: state.electronPid ?? null,
      home: state.home ?? null,
      timeoutMs: Math.max(2_000, termMs),
    });
    if (stateServerPid && processAlive(stateServerPid)) {
      await terminatePid(stateServerPid, Math.max(2_000, termMs));
    }
    const candidates = new Set();
    if (state.electronPid) candidates.add(state.electronPid);
    if (stateServerPid) candidates.add(stateServerPid);
    if (state.home) {
      const homeServerPid = readServerPid(state.home);
      if (homeServerPid) candidates.add(homeServerPid);
    }
    const remaining = [...candidates].filter((pid) => processAlive(pid));
    const summary = {
      side,
      stateFile: s.stateFile,
      electronPid: state.electronPid ?? null,
      serverPid: stateServerPid,
      home: state.home ?? null,
      electronAlive: result.electronAlive,
      serverAlive: result.serverAlive,
      remaining,
    };
    cleanupResults.set(side, summary);
    if (remaining.length > 0) {
      cleanupFailures.push({
        side,
        metric: 'orphanProcesses',
        message: `desktop 兜底清理后仍有存活进程：${remaining.join(',')}`,
        pids: remaining,
      });
    }
    return summary;
  }

  for (const side of ['ledger', 'desktop']) startSide(side);

  while (sides.ledger.exit === null || sides.desktop.exit === null) {
    const now = Date.now();
    if (graceDeadlineMs !== null && !graceTimedOut && now >= graceDeadlineMs) {
      graceTimedOut = true;
      for (const side of ['ledger', 'desktop']) {
        const s = sides[side];
        if (s.exit === null && s.pid) signalGroup(s.pid, 'SIGTERM');
      }
      termDeadlineMs = now + termMs;
    }
    if (termDeadlineMs !== null && !killIssued && now >= termDeadlineMs) {
      termTimedOut = true;
      killIssued = true;
      for (const side of ['ledger', 'desktop']) {
        const s = sides[side];
        if (s.exit === null) {
          killedSides.add(side);
          if (s.pid) signalGroup(s.pid, 'SIGKILL');
        }
      }
      for (const side of [...killedSides]) {
        if (!cleanupPromises.has(side)) {
          cleanupPromises.set(side, cleanupSide(side));
        }
      }
    }
    if (sides.ledger.exit !== null && sides.desktop.exit !== null) break;
    await sleep(50);
  }

  for (const side of ['ledger', 'desktop']) {
    const s = sides[side];
    if (cleanupPromises.has(side)) {
      await cleanupPromises.get(side);
    } else if (s.exit?.signal !== null && s.exit?.signal !== undefined) {
      // A runner killed by an external signal did not get to run its finally.
      if (existsSync(s.stateFile)) cleanupPromises.set(side, cleanupSide(side));
      await cleanupPromises.get(side);
    }
  }
  for (const side of [...killedSides]) {
    if (!cleanupResults.has(side)) {
      await cleanupSide(side);
    }
  }

  const sidesSummary = {};
  for (const side of ['ledger', 'desktop']) {
    const s = sides[side];
    const outcome =
      s.outcome ??
      decideAfterChildExit({
        side,
        exit: s.exit,
        report: s.report,
        otherAlive: false,
        abortExists: existsSync(abortFile),
      });
    sidesSummary[side] = {
      ok: outcome.ok,
      exitCode: s.exit?.code ?? null,
      signal: s.exit?.signal ?? null,
      error: s.exit?.error ?? null,
      reportMissing: outcome.failure?.reportMissing ?? false,
      pass: s.report?.pass ?? null,
      stoppedEarly: s.report?.stoppedEarly ?? null,
      stop: s.report?.stop ?? null,
      failures: s.report?.failures ?? [],
      failure: outcome.failure,
      cleanup: cleanupResults.get(side) ?? null,
      log: s.logFile,
      out: s.outFile,
    };
  }
  const abortMarker = readJsonFile(abortFile);
  const pass = sides.ledger.outcome?.ok === true && sides.desktop.outcome?.ok === true && cleanupFailures.length === 0;

  const summary = {
    pass,
    abortFile,
    abortWritten: abortWrittenByOrchestrator,
    abortMarker,
    graceTimedOut,
    termTimedOut,
    killed: [...killedSides],
    sides: sidesSummary,
    cleanupFailures,
  };
  console.log(JSON.stringify(summary, null, 2));
  return { pass, summary };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runOrchestrator()
    .then(({ pass }) => {
      if (!pass) process.exitCode = 1;
    })
    .catch((error) => {
      console.error('[perf-soak-run] 未处理错误', error);
      process.exitCode = 1;
    });
}
