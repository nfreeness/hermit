/**
 * Process-tree helpers shared by the desktop runner and the soak orchestrator.
 * Electron is spawned detached; its server is also detached, so stopping the
 * launcher pid alone can leave orphan server/renderer processes behind.
 */
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { recordedProcessStatus } from '../desktop/electron/processIdentity.ts';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function processAlive(pid) {
  if (!pid || !Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === 'EPERM');
  }
}

export function signalGroup(pid, signal) {
  if (!pid || !Number.isFinite(pid) || pid <= 0) return false;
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

export async function terminatePid(pid, timeoutMs = 15_000, signal = 'SIGTERM') {
  if (!processAlive(pid)) return false;
  signalGroup(pid, signal);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && processAlive(pid)) await sleep(100);
  if (processAlive(pid)) signalGroup(pid, 'SIGKILL');
  const killDeadline = Date.now() + 2000;
  while (Date.now() < killDeadline && processAlive(pid)) await sleep(50);
  return !processAlive(pid);
}

/** Stop one detached child (Electron or browser/server group) and its server. */
export async function stopChild(child, home, timeoutMs = 10_000) {
  if (!child && !home) return;
  const pid = child?.pid;
  if (pid) {
    signalGroup(pid, 'SIGTERM');
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && processAlive(pid)) await sleep(100);
    if (processAlive(pid)) signalGroup(pid, 'SIGKILL');
    const killDeadline = Date.now() + 2000;
    while (Date.now() < killDeadline && processAlive(pid)) await sleep(50);
  }
  if (!home) return;
  await stopServerForHome(home, Math.min(5000, timeoutMs));
}

export function readServerPid(home) {
  return readServerRecord(home)?.pid ?? null;
}

function readServerRecord(home) {
  if (!home) return null;
  let fromInstance = null;
  try {
    const raw = JSON.parse(readFileSync(path.join(home, 'server.json'), 'utf8'));
    if (raw && typeof raw === 'object' && typeof raw.pid === 'number' && Number.isFinite(raw.pid)) {
      fromInstance = {
        pid: raw.pid,
        ...(typeof raw.processStart === 'string' && raw.processStart ? { processStart: raw.processStart } : {}),
        ...(typeof raw.startedAt === 'string' && raw.startedAt ? { startedAt: raw.startedAt } : {}),
        ...(typeof raw.port === 'number' && Number.isFinite(raw.port) ? { port: raw.port } : {}),
      };
    }
  } catch {
    /* server.json may be missing during startup; try instance.lock */
  }
  let fromLock = null;
  try {
    const raw = JSON.parse(readFileSync(path.join(home, 'instance.lock'), 'utf8'));
    if (raw && typeof raw === 'object' && typeof raw.pid === 'number' && Number.isFinite(raw.pid)) {
      fromLock = {
        pid: raw.pid,
        ...(typeof raw.processStart === 'string' && raw.processStart ? { processStart: raw.processStart } : {}),
        ...(typeof raw.startedAt === 'string' && raw.startedAt ? { startedAt: raw.startedAt } : {}),
      };
    }
  } catch {
    /* no lock */
  }
  if (!fromInstance && !fromLock) return null;
  if (fromInstance && fromLock && fromInstance.pid === fromLock.pid) {
    return {
      ...fromLock,
      ...fromInstance,
      ...(fromInstance.processStart || fromLock.processStart
        ? { processStart: fromInstance.processStart ?? fromLock.processStart }
        : {}),
    };
  }
  return fromInstance ?? fromLock;
}

/**
 * Only temporary acceptance homes may be cleaned up. The formal/dev state
 * directories, the user's home and the filesystem root are never signalled.
 */
export function isIsolatedHome(home) {
  if (typeof home !== 'string' || home.trim() === '') return false;
  const resolved = path.resolve(home);
  const homeDir = path.resolve(os.homedir());
  const root = path.parse(resolved).root;
  let real = resolved;
  try {
    real = realpathSync(resolved);
  } catch {
    /* may not exist yet; compare the lexical path */
  }
  const formalPaths = [path.resolve(homeDir, '.hermit-ai'), path.resolve(homeDir, '.hermit-ai-dev')];
  for (const candidate of [resolved, real]) {
    if (candidate === root || candidate === homeDir) return false;
    for (const formal of formalPaths) {
      if (candidate === formal || candidate.startsWith(formal + path.sep)) return false;
    }
  }
  return true;
}

function pgidOf(pid) {
  try {
    const value = Number(
      execFileSync('ps', ['-p', String(pid), '-o', 'pgid='], {
        encoding: 'utf8',
        timeout: 2000,
        env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
      }).trim(),
    );
    return Number.isInteger(value) ? value : null;
  } catch {
    return null;
  }
}

async function waitServerGone(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!processAlive(pid)) return true;
    await sleep(100);
  }
  return !processAlive(pid);
}

async function requestExplicitStop(home, record, timeoutMs) {
  if (typeof record?.port !== 'number' || !Number.isInteger(record.port)) {
    return { accepted: false, reason: 'no_port' };
  }
  let token = '';
  try {
    token = readFileSync(path.join(home, 'token'), 'utf8').trim();
  } catch {
    return { accepted: false, reason: 'no_token' };
  }
  if (!token) return { accepted: false, reason: 'no_token' };
  try {
    const response = await fetch(`http://127.0.0.1:${record.port}/api/server/stop`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ confirm: true }),
      signal: AbortSignal.timeout(Math.min(2000, Math.max(500, timeoutMs))),
    });
    // 200 = stopped/stopping; 503 = already draining, wait for the pid to exit.
    if (response.status === 200 || response.status === 503) {
      return { accepted: true, status: response.status };
    }
    return { accepted: false, status: response.status };
  } catch {
    return { accepted: false, reason: 'request_failed' };
  }
}

async function signalVerifiedServer(record, timeoutMs) {
  const pid = record.pid;
  const status = recordedProcessStatus(record, { requireHermitCommand: true });
  if (status !== 'live') return null;
  const target = pgidOf(pid) === pid ? -pid : pid;
  try {
    process.kill(target, 'SIGTERM');
  } catch {
    /* already gone */
  }
  if (await waitServerGone(pid, timeoutMs)) return pid;
  // Re-check identity before SIGKILL; a recycled pid must never be killed.
  if (recordedProcessStatus(record, { requireHermitCommand: true }) !== 'live') return null;
  try {
    process.kill(pgidOf(pid) === pid ? -pid : pid, 'SIGKILL');
  } catch {
    /* already gone */
  }
  const killDeadline = Date.now() + 2000;
  while (Date.now() < killDeadline && processAlive(pid)) await sleep(50);
  return pid;
}

export async function stopServerForHome(home, timeoutMs = 5000) {
  if (!isIsolatedHome(home)) return null;
  const record = readServerRecord(home);
  if (!record || !processAlive(record.pid)) return null;
  const initialStatus = recordedProcessStatus(record, { requireHermitCommand: true });
  if (initialStatus === 'stale') return null;

  const api = await requestExplicitStop(home, record, timeoutMs);
  if (api.accepted) {
    if (await waitServerGone(record.pid, timeoutMs)) return record.pid;
    // The server accepted the stop but did not exit in time; only fall back to
    // a verified signal, never to an unverified pid.
  }
  if (recordedProcessStatus(record, { requireHermitCommand: true }) !== 'live') return null;
  return await signalVerifiedServer(record, timeoutMs);
}

/** Kill Electron's process group and the isolated server recorded under `home`. */
export async function stopDesktopTree({ electronPid, home, timeoutMs = 15_000 } = {}) {
  let electronAlive = false;
  if (electronPid) {
    const stopped = await terminatePid(electronPid, timeoutMs);
    electronAlive = !stopped && processAlive(electronPid);
  }
  const serverPid = await stopServerForHome(home, Math.min(5000, timeoutMs));
  const serverAlive = serverPid ? processAlive(serverPid) : false;
  return { electronPid: electronPid ?? null, electronAlive, serverPid: serverPid ?? null, serverAlive };
}

/**
 * Fallback cleanup for a ledger state file: browser, server supervisor and the
 * sandbox's recorded server pid. Returns remaining live pids for assertions.
 */
export async function stopLedgerTree({ state, timeoutMs = 15_000, cleanupSandbox = false, allowedRoots = [] } = {}) {
  const pids = [];
  if (state?.browserPid) pids.push(state.browserPid);
  if (state?.serverChildPid) pids.push(state.serverChildPid);
  let sandboxPid = null;
  if (state?.sandboxDir) {
    try {
      const raw = JSON.parse(readFileSync(path.join(state.sandboxDir, 'server.pid'), 'utf8'));
      if (typeof raw === 'number' && Number.isFinite(raw)) {
        if (processAlive(raw)) {
          sandboxPid = raw;
          pids.push(raw);
        }
      } else if (typeof raw?.pid === 'number' && processAlive(raw.pid)) {
        sandboxPid = raw.pid;
        pids.push(raw.pid);
      }
    } catch {
      /* server.pid is written on start; absence means no server child */
    }
  }
  for (const pid of [...new Set(pids)]) {
    await terminatePid(pid, timeoutMs);
  }
  const remaining = [...new Set(pids)].filter((pid) => processAlive(pid));
  if (cleanupSandbox && state?.sandboxDir) {
    const target = path.resolve(state.sandboxDir);
    const base = path.basename(target);
    const insideAllowed =
      allowedRoots.some((root) => target.startsWith(path.resolve(root) + path.sep)) && base.startsWith('perf-');
    if (insideAllowed) {
      try {
        rmSync(target, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }
  }
  return { pids, remaining, sandboxPid };
}

/** Synchronous helper used by the runner to open a child's stderr log. */
export function openAppendFd(file) {
  return openSync(file, 'a');
}

export function closeFd(fd) {
  try {
    closeSync(fd);
  } catch {
    /* ignore */
  }
}

export function fileExists(file) {
  return Boolean(file) && existsSync(file);
}
