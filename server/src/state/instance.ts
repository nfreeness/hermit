import {
  appendFileSync,
  closeSync,
  existsSync,
  linkSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import {
  isProcessAlive,
  parseInstanceLock,
  processIdentityOf,
  recordedProcessStatus,
  type InstanceLockRecord,
} from '@hermit/platform';
import {
  INSTANCE_FILE,
  INSTANCE_LOCK_FILE,
  PORT,
  SERVICE_LOG_FILE,
  getToken,
  readJson,
  writeJsonAtomic,
} from '../config.js';
import type { RuntimeLauncher } from './runtime-marker.js';

/**
 * `server.json` is the claim on a `STATE_DIR`: one server owns the port and the
 * directory, and the desktop shell reads this file to adopt a running server.
 *
 * `instance.lock` is the exclusive ownership established before any marker or
 * log I/O: a process that wins the atomic create owns the boot until it exits,
 * so a concurrent start cannot pass the guard while the winner is still
 * initializing (before listen or before `server.json` exists).
 */

interface InstanceInfo {
  app: 'hermit';
  pid: number;
  port: number;
  host: string;
  version: string;
  buildId: string;
  /** Content key of the runtime layout this server runs from, when known. */
  runtimeBuildKey?: string;
  /** Build time of the runtime layout (ISO), when known. */
  runtimeBuiltAt?: string;
  /** Target platform/architecture of the runtime layout, when known. */
  runtimePlatform?: string;
  runtimeArch?: string;
  /** Launcher recorded by the runtime marker (`node` or legacy `electron`). */
  runtimeLauncher?: RuntimeLauncher;
  /** Per-boot id shared with `instance.lock`, `/api/health` and the stop marker. */
  bootId?: string;
  startedAt: string;
  /** Host process identity token (POSIX lstart or linux:/win32: token): detects a recycled pid. */
  processStart?: string;
  owner: string;
  logFile: string;
  supervisor?: { pid: number; bootId: string; buildKey: string };
  api?: { pid: number; bootId: string; buildKey: string };
}

/**
 * `/api/health` carries this header while the server is draining. The desktop
 * shell and `assertNoLiveInstance` must treat such an instance as alive: it is
 * mid-shutdown, not a stranger on the port, and sweeping its children would
 * kill the runs its graceful window is still finishing.
 *
 * The desktop package duplicates the literal (it cannot import this module at
 * runtime); keep the two spellings in sync.
 */
export const SHUTDOWN_HEADER = 'X-Hermit-Shutting-Down';

/**
 * Facts about this server process, assembled once at startup and shared by
 * the HTTP API and `server.json`.
 */
export interface ServerRuntime {
  version: string;
  buildId: string;
  runtimeBuildKey?: string;
  runtimeBuiltAt?: string;
  runtimePlatform?: string;
  runtimeArch?: string;
  runtimeLauncher?: RuntimeLauncher;
  pid: number;
  pgid: number;
  port: number;
  host: string;
  bootId?: string;
  startedAt: string;
  owner: string;
  logFile: string;
  /** Supervisor identity when this `server.json` is owned by the Supervisor role. */
  supervisor?: { pid: number; bootId: string; buildKey: string };
  /** Current active API identity, when known. */
  api?: { pid: number; bootId: string; buildKey: string };
}

type ProbeResult = 'hermit' | 'unauthorized' | 'foreign' | 'down' | 'shuttingDown';

export function packageVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
      version?: string;
    };
    return typeof pkg.version === 'string' ? pkg.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function readInstance(): InstanceInfo | null {
  const value = readJson<InstanceInfo | null>(INSTANCE_FILE, null);
  if (!value || typeof value !== 'object' || value.app !== 'hermit') return null;
  if (typeof value.pid !== 'number') return null;
  return value;
}

/**
 * Ask whatever listens on `port` whether it is Hermit. `unauthorized` counts as
 * Hermit: a 401 from a Hermit-shaped endpoint means a live instance whose token
 * file disagrees with ours — still not ours to sweep. `shuttingDown` is a live
 * instance in its drain window: its children must not be swept either.
 */
export async function probeInstance(port: number, timeoutMs = 1000): Promise<ProbeResult> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
      headers: { Authorization: `Bearer ${getToken()}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 401 || response.status === 403) return 'unauthorized';
    if (response.headers.get(SHUTDOWN_HEADER) === '1') return 'shuttingDown';
    if (!response.ok) return 'foreign';
    const body = (await response.json()) as { app?: string };
    return body?.app === 'hermit' ? 'hermit' : 'foreign';
  } catch {
    return 'down';
  }
}

/**
 * A busy state directory is expected in dev (a second `pnpm dev`) rather than
 * a crash: the supervisor maps this code to one message instead of restarting
 * five times. Keep in sync with `EXIT_INSTANCE_BUSY` in `scripts/dev-server.mjs`.
 */
const EXIT_INSTANCE_BUSY = 75;

export interface InstanceLock extends InstanceLockRecord {
  pid: number;
  bootId: string;
  startedAt: string;
  /** Stable identity token of the holder, recorded on acquire; absent on legacy locks. */
  processStart?: string;
}

export type InstanceLockReading =
  | { state: 'missing'; lock: null }
  | { state: 'live'; lock: InstanceLock }
  | { state: 'stale'; lock: InstanceLock | null };

/** Event name for a service-managed invocation that skipped because another instance owns the state dir. */
export const SERVICE_SKIPPED_BUSY_EVENT = 'server_service_skipped_busy';

export function isServiceManaged(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.HERMIT_SERVICE_MANAGED === '1';
}

/**
 * Exit the process because another instance owns this state directory/port.
 *
 * Non-managed invocations keep the developer supervisor contract: a readable
 * stderr message and exit 75. When `HERMIT_SERVICE_MANAGED=1` the invocation is
 * the service manager's redundant start attempt: it must leave every owner
 * file untouched, emit one structured JSON record containing the unified event
 * name and a `reason`, and exit 0 so the manager does not restart it. The
 * record goes to stderr and to the independent `logs/service.log` (never
 * rotated and never read by diagnostics) because a Windows scheduled task may
 * not capture stderr.
 */
export function exitInstanceBusy(reason: string, message: string): never {
  if (isServiceManaged()) {
    const record = {
      event: SERVICE_SKIPPED_BUSY_EVENT,
      reason,
      ts: new Date().toISOString(),
      pid: process.pid,
    };
    const line = `${JSON.stringify(record)}\n`;
    try {
      writeSync(2, line);
    } catch {
      try {
        process.stderr.write(line);
      } catch {
        /* stderr may be closed by a service manager */
      }
    }
    try {
      appendFileSync(SERVICE_LOG_FILE, line, { mode: 0o600 });
    } catch {
      /* the independent file is best effort; stderr is primary */
    }
    process.exit(0);
  }
  console.error(message);
  process.exit(EXIT_INSTANCE_BUSY);
}

/**
 * Whether the pid recorded in an ownership file still belongs to that process.
 *
 * A live pid whose start time differs from `processStart` was recycled by an
 * unrelated process, so the claim is stale. Legacy files without
 * `processStart` fall back to `startedAt` within a small slack; callers that
 * need a confirmed Hermit server also require the command line to match.
 * When the host cannot tell (unverifiable) the claim is kept: an unverifiable
 * file must not let a second owner race a live one.
 */
function recordedProcessAlive(
  pid: number,
  processStart: string | undefined,
  startedAt: string,
  options: { requireHermitCommand: boolean },
): boolean {
  if (!isProcessAlive(pid)) return false;
  const status = recordedProcessStatus({ pid, startedAt, ...(processStart ? { processStart } : {}) }, options);
  return status !== 'stale';
}

function lockHolderAlive(lock: InstanceLock): boolean {
  return recordedProcessAlive(lock.pid, lock.processStart, lock.startedAt, {
    // New locks carry the exact start identity; only legacy locks need the
    // command line to reject a recycled pid.
    requireHermitCommand: !lock.processStart,
  });
}

/** Classify the current lock: live (holder identity matches), stale, or absent. */
export function readInstanceLock(): InstanceLockReading {
  let text: string;
  try {
    text = readFileSync(INSTANCE_LOCK_FILE, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return { state: 'missing', lock: null };
    return { state: 'stale', lock: null };
  }
  let lock: InstanceLock | null = null;
  try {
    lock = parseInstanceLock(JSON.parse(text));
  } catch {
    lock = null;
  }
  if (!lock) return { state: 'stale', lock: null };
  return lockHolderAlive(lock) ? { state: 'live', lock } : { state: 'stale', lock };
}

function removeStaleLock(seen: InstanceLock | null): boolean {
  const current = readInstanceLock();
  if (current.state === 'missing') return true;
  if (current.state !== 'stale') return false;
  if (seen && current.lock && (current.lock.pid !== seen.pid || current.lock.bootId !== seen.bootId)) return false;
  // Move the stale lock aside atomically, then check what was actually moved:
  // a concurrent owner that linked a fresh lock in between must not lose it.
  const quarantine = `${INSTANCE_LOCK_FILE}.stale.${process.pid}.${randomBytes(4).toString('hex')}`;
  try {
    renameSync(INSTANCE_LOCK_FILE, quarantine);
  } catch (error) {
    return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
  }
  try {
    let moved: InstanceLock | null = null;
    try {
      moved = parseInstanceLock(JSON.parse(readFileSync(quarantine, 'utf8')));
    } catch {
      moved = null;
    }
    if (moved && lockHolderAlive(moved)) {
      try {
        linkSync(quarantine, INSTANCE_LOCK_FILE);
      } catch {
        /* another owner already took the path */
      }
      return false;
    }
    return true;
  } finally {
    try {
      unlinkSync(quarantine);
    } catch {
      /* already removed */
    }
  }
}

let heldLock: InstanceLock | null = null;

/** True while `instance.lock` still carries this process's identity. */
export function ownsInstanceLock(identity: InstanceLock): boolean {
  const current = readInstanceLock();
  return current.state === 'live' && current.lock.pid === identity.pid && current.lock.bootId === identity.bootId;
}

/**
 * Take exclusive ownership of `STATE_DIR` before touching the boot marker.
 * The lock is published with an atomic hard link from a fully written temp
 * file, so a concurrent reader never observes an empty lock. A stale lock
 * (dead pid or unreadable content) is removed and the create retried; a live
 * lock belongs to another instance and this call returns false.
 */
export function acquireInstanceLock(identity: InstanceLock): boolean {
  if (heldLock) return heldLock.pid === identity.pid && heldLock.bootId === identity.bootId;
  const processStart = identity.processStart ?? processIdentityOf(identity.pid)?.startToken;
  const record: InstanceLock = processStart ? { ...identity, processStart } : { ...identity };
  const temp = `${INSTANCE_LOCK_FILE}.${identity.pid}.${identity.bootId}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      let fd: number;
      try {
        fd = openSync(temp, 'wx', 0o600);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'ENOENT') throw error;
        return false;
      }
      try {
        writeSync(fd, `${JSON.stringify(record)}\n`);
      } finally {
        closeSync(fd);
      }
      try {
        linkSync(temp, INSTANCE_LOCK_FILE);
        heldLock = record;
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException | undefined)?.code !== 'EEXIST') throw error;
      } finally {
        try {
          unlinkSync(temp);
        } catch {
          /* already removed */
        }
      }
      const current = readInstanceLock();
      if (current.state === 'live') return false;
      if (current.state === 'missing') continue;
      if (!removeStaleLock(current.lock)) return false;
    }
    return false;
  } catch (error) {
    console.warn(
      `[hermit] 无法创建实例锁 ${INSTANCE_LOCK_FILE}：${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
}

/** Remove the lock only when it still carries this process's identity. */
export function releaseInstanceLock(): void {
  const held = heldLock;
  if (!held) return;
  heldLock = null;
  const current = readInstanceLock();
  if (current.state === 'missing' || !current.lock) return;
  if (current.lock.pid !== held.pid || current.lock.bootId !== held.bootId) return;
  try {
    unlinkSync(INSTANCE_LOCK_FILE);
  } catch {
    /* best effort on the way out */
  }
}

export interface InstanceConflict {
  reason: 'instance_lock_live' | 'server_json_live' | 'port_hermit' | 'instance_lock_acquire_failed';
  message: string;
  otherPid?: number;
}

/**
 * Check for a conflicting live instance and take the instance lock.
 *
 * Returns null after acquiring the exclusive lock; otherwise returns the
 * stable reason and message without exiting, so callers can log before using
 * `exitInstanceBusy`.
 */
export async function detectInstanceConflict(identity: InstanceLock): Promise<InstanceConflict | null> {
  const lock = readInstanceLock();
  if (lock.state === 'live') {
    return {
      reason: 'instance_lock_live',
      message:
        `[hermit] 已有实例在运行（pid=${lock.lock.pid}）。` +
        `同一个状态目录只能跑一个 server；先停止它，或换一个 HERMIT_STATE_DIR。`,
      otherPid: lock.lock.pid,
    };
  }

  const existing = readInstance();
  if (
    existing &&
    recordedProcessAlive(existing.pid, existing.processStart, existing.startedAt, {
      requireHermitCommand: true,
    })
  ) {
    const result = await probeInstance(existing.port || PORT);
    const state = result === 'shuttingDown' ? '（正在关闭）' : '';
    return {
      reason: 'server_json_live',
      message:
        `[hermit] 已有实例在运行${state}（pid=${existing.pid}, port=${existing.port}）。` +
        `同一个状态目录只能跑一个 server；先停止它，或换一个 HERMIT_STATE_DIR。`,
      otherPid: existing.pid,
    };
  }

  // `server.json` may have been deleted while the server kept running.
  const portResult = await probeInstance(PORT);
  if (portResult === 'hermit' || portResult === 'unauthorized' || portResult === 'shuttingDown') {
    return {
      reason: 'port_hermit',
      message: `[hermit] 端口 ${PORT} 上已有 Hermit 实例在运行。先停止它，或换一个 PORT。`,
    };
  }

  if (!acquireInstanceLock(identity)) {
    const current = readInstanceLock();
    if (current.state === 'live') {
      return {
        reason: 'instance_lock_live',
        message:
          `[hermit] 已有实例在运行（pid=${current.lock.pid}）。` +
          `同一个状态目录只能跑一个 server；先停止它，或换一个 HERMIT_STATE_DIR。`,
      };
    }
    return {
      reason: 'instance_lock_acquire_failed',
      message: `[hermit] 无法取得实例锁 ${INSTANCE_LOCK_FILE}，另一个实例可能正在启动。`,
    };
  }
  return null;
}

/**
 * Refuse to start when this `STATE_DIR` or port already has a Hermit server,
 * then take exclusive ownership of `STATE_DIR`.
 *
 * The guard recognises an instance before it listens: a live `instance.lock`
 * whose holder still matches its recorded start identity, or a `server.json`
 * whose pid is a live Hermit server with a matching identity, both count as
 * busy, not only a port that answers as Hermit. A live pid that merely reused
 * the recorded number (different start time or not a Hermit server) is stale
 * ownership and is reclaimed/overwritten, never a reason to refuse startup.
 * Must run before `sweepOrphans()` and before any marker or log I/O: sweeping
 * the children of a live instance would kill the runs it is serving, and a
 * boot that never owns the directory must not read or write the previous
 * run's marker.
 *
 * Exits the process with `EXIT_INSTANCE_BUSY` when another instance owns it.
 */
export async function assertNoLiveInstance(identity: InstanceLock): Promise<void> {
  const conflict = await detectInstanceConflict(identity);
  if (conflict) exitInstanceBusy(conflict.reason, conflict.message);
}

export function claimInstance(runtime: ServerRuntime): InstanceInfo {
  const processStart = processIdentityOf(runtime.pid)?.startToken;
  const info: InstanceInfo = {
    app: 'hermit',
    pid: runtime.pid,
    port: runtime.port,
    host: runtime.host,
    version: runtime.version,
    buildId: runtime.buildId,
    ...(runtime.runtimeBuildKey ? { runtimeBuildKey: runtime.runtimeBuildKey } : {}),
    ...(runtime.runtimeBuiltAt ? { runtimeBuiltAt: runtime.runtimeBuiltAt } : {}),
    ...(runtime.runtimePlatform ? { runtimePlatform: runtime.runtimePlatform } : {}),
    ...(runtime.runtimeArch ? { runtimeArch: runtime.runtimeArch } : {}),
    ...(runtime.runtimeLauncher ? { runtimeLauncher: runtime.runtimeLauncher } : {}),
    ...(runtime.bootId ? { bootId: runtime.bootId } : {}),
    startedAt: runtime.startedAt,
    ...(processStart ? { processStart } : {}),
    owner: runtime.owner,
    logFile: runtime.logFile,
    ...(runtime.supervisor ? { supervisor: runtime.supervisor } : {}),
    ...(runtime.api ? { api: runtime.api } : {}),
  };
  writeJsonAtomic(INSTANCE_FILE, info);
  return info;
}

/** Remove the claim only when it is still ours (a restarted successor may own it). */
export function releaseInstance(): void {
  if (!existsSync(INSTANCE_FILE)) return;
  const current = readInstance();
  if (current && current.pid !== process.pid) return;
  try {
    unlinkSync(INSTANCE_FILE);
  } catch {
    /* best effort on the way out */
  }
}
