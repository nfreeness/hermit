/**
 * Process-tree helpers shared by the desktop runner and the soak orchestrator.
 * Electron is spawned detached; its server is also detached, so stopping the
 * launcher pid alone can leave orphan server/renderer processes behind.
 */
import { closeSync, existsSync, openSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';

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
  if (!home) return null;
  try {
    const instance = JSON.parse(readFileSync(path.join(home, 'server.json'), 'utf8'));
    return typeof instance?.pid === 'number' && Number.isFinite(instance.pid) ? instance.pid : null;
  } catch {
    return null;
  }
}

export async function stopServerForHome(home, timeoutMs = 5000) {
  const serverPid = readServerPid(home);
  if (!serverPid || !processAlive(serverPid)) return null;
  try {
    process.kill(-serverPid, 'SIGTERM');
  } catch {
    try {
      process.kill(serverPid, 'SIGTERM');
    } catch {
      /* already gone */
    }
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && processAlive(serverPid)) await sleep(100);
  if (processAlive(serverPid)) {
    try {
      process.kill(-serverPid, 'SIGKILL');
    } catch {
      try {
        process.kill(serverPid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }
  }
  const killDeadline = Date.now() + 2000;
  while (Date.now() < killDeadline && processAlive(serverPid)) await sleep(50);
  return serverPid;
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
