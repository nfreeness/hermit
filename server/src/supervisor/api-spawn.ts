/**
 * Builds and spawns the supervised API role process.
 *
 * The child runs from the same startup anchor as the Supervisor (`anchorDir`),
 * with `HERMIT_SUPERVISED=1` and the same state/port environment. Its command
 * line is `runtimeNode --import tsx <anchor>/server/src/roles/api-main.ts --role=api`.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';

export interface ApiLaunchOptions {
  anchorDir: string;
  /** Release directory holding the API entry; defaults to `anchorDir`. */
  releaseDir?: string;
  stateDir: string;
  dataDir: string;
  port: number;
  host: string;
  /** Recorded or actual internal IPC address passed for diagnostics/handshake fallback. */
  ipcSocketPath: string;
  /** Supervisor boot id exposed to the API boot marker (`last-run.json`). */
  supervisorBootId?: string;
  /** 'trial' starts the API read-only (no write lease, no marker/writers). */
  mode?: 'active' | 'trial';
  env?: NodeJS.ProcessEnv;
}

export interface ApiLaunchSpec {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export function apiEntryPath(anchorDir: string): string {
  return path.join(anchorDir, 'server', 'src', 'roles', 'api-main.ts');
}

export function buildApiLaunchSpec(options: ApiLaunchOptions): ApiLaunchSpec {
  const baseEnv: NodeJS.ProcessEnv = { ...(options.env ?? process.env) };
  if (process.versions.electron) baseEnv.ELECTRON_RUN_AS_NODE = '1';
  else delete baseEnv.ELECTRON_RUN_AS_NODE;
  baseEnv.HERMIT_SUPERVISED = '1';
  baseEnv.HERMIT_STATE_DIR = options.stateDir;
  baseEnv.HERMIT_DATA_DIR = options.dataDir;
  baseEnv.PORT = String(options.port);
  baseEnv.HOST = options.host;
  baseEnv.HERMIT_IPC_SOCKET = options.ipcSocketPath;
  if (options.supervisorBootId) baseEnv.HERMIT_SUPERVISOR_BOOT_ID = options.supervisorBootId;
  else delete baseEnv.HERMIT_SUPERVISOR_BOOT_ID;
  if (options.mode === 'trial') baseEnv.HERMIT_API_MODE = 'trial';
  else delete baseEnv.HERMIT_API_MODE;
  const releaseDir = options.releaseDir ?? options.anchorDir;
  return {
    command: process.execPath,
    args: ['--import', 'tsx', apiEntryPath(releaseDir), '--role=api'],
    cwd: path.join(releaseDir, 'server'),
    env: baseEnv,
  };
}

export interface SpawnedApi {
  child: ChildProcess;
  pid: number;
  spec: ApiLaunchSpec;
  /** Register a listener for an asynchronous spawn failure (e.g. ENOENT cwd). */
  onError(handler: (error: Error) => void): () => void;
}

export function spawnApiWorker(options: ApiLaunchOptions): SpawnedApi {
  const spec = buildApiLaunchSpec(options);
  const child = spawn(spec.command, spec.args, {
    cwd: spec.cwd,
    env: spec.env,
    stdio: ['ignore', 'inherit', 'inherit'],
    windowsHide: process.platform === 'win32',
  });
  const errorHandlers = new Set<(error: Error) => void>();
  let spawnError: Error | null = null;
  child.on('error', (error) => {
    spawnError = error;
    for (const handler of [...errorHandlers]) {
      try {
        handler(error);
      } catch {
        /* a listener failure must not crash the Supervisor */
      }
    }
  });
  if (child.pid === undefined) {
    throw Object.assign(new Error('无法启动 API 子进程'), { code: 'api_spawn_failed' });
  }
  return {
    child,
    pid: child.pid,
    spec,
    onError(handler) {
      if (spawnError) {
        handler(spawnError);
        return () => undefined;
      }
      errorHandlers.add(handler);
      return () => errorHandlers.delete(handler);
    },
  };
}
