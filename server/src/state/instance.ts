import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { INSTANCE_FILE, PORT, getToken, readJson, writeJsonAtomic } from '../config.js';
import { isAlive } from '../process/tree.js';

/**
 * `server.json` is the claim on a `STATE_DIR`: one server owns the port and the
 * directory, and the desktop shell reads this file to adopt a running server.
 */

interface InstanceInfo {
  app: 'hermit';
  pid: number;
  port: number;
  host: string;
  version: string;
  buildId: string;
  startedAt: string;
  owner: string;
  logFile: string;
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
  pid: number;
  pgid: number;
  port: number;
  host: string;
  startedAt: string;
  owner: string;
  logFile: string;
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
export const EXIT_INSTANCE_BUSY = 75;

/**
 * Refuse to start when this `STATE_DIR` or port already has a Hermit server.
 * Must run before `sweepOrphans()`: sweeping the children of a live instance
 * would kill the runs it is serving.
 *
 * Exits the process with `EXIT_INSTANCE_BUSY` when another instance owns it.
 */
export async function assertNoLiveInstance(): Promise<void> {
  const existing = readInstance();
  if (existing && isAlive(existing.pid)) {
    const result = await probeInstance(existing.port || PORT);
    if (result === 'hermit' || result === 'unauthorized' || result === 'shuttingDown') {
      const state = result === 'shuttingDown' ? '（正在关闭）' : '';
      console.error(
        `[hermit] 已有实例在运行${state}（pid=${existing.pid}, port=${existing.port}）。` +
          `同一个状态目录只能跑一个 server；先停止它，或换一个 HERMIT_STATE_DIR。`,
      );
      process.exit(EXIT_INSTANCE_BUSY);
    }
    // Stale file: the recorded pid belongs to something else now.
  }

  // `server.json` may have been deleted while the server kept running.
  const portResult = await probeInstance(PORT);
  if (portResult === 'hermit' || portResult === 'unauthorized' || portResult === 'shuttingDown') {
    console.error(`[hermit] 端口 ${PORT} 上已有 Hermit 实例在运行。先停止它，或换一个 PORT。`);
    process.exit(EXIT_INSTANCE_BUSY);
  }
}

export function claimInstance(runtime: ServerRuntime): InstanceInfo {
  const info: InstanceInfo = {
    app: 'hermit',
    pid: runtime.pid,
    port: runtime.port,
    host: runtime.host,
    version: runtime.version,
    buildId: runtime.buildId,
    startedAt: runtime.startedAt,
    owner: runtime.owner,
    logFile: runtime.logFile,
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
