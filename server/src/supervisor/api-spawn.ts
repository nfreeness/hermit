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
  stateDir: string;
  dataDir: string;
  port: number;
  host: string;
  /** Recorded or actual internal IPC address passed for diagnostics/handshake fallback. */
  ipcSocketPath: string;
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
  return {
    command: process.execPath,
    args: ['--import', 'tsx', apiEntryPath(options.anchorDir), '--role=api'],
    cwd: path.join(options.anchorDir, 'server'),
    env: baseEnv,
  };
}

export interface SpawnedApi {
  child: ChildProcess;
  pid: number;
  spec: ApiLaunchSpec;
}

export function spawnApiWorker(options: ApiLaunchOptions): SpawnedApi {
  const spec = buildApiLaunchSpec(options);
  const child = spawn(spec.command, spec.args, {
    cwd: spec.cwd,
    env: spec.env,
    stdio: ['ignore', 'inherit', 'inherit'],
    windowsHide: process.platform === 'win32',
  });
  if (child.pid === undefined) {
    throw Object.assign(new Error('无法启动 API 子进程'), { code: 'api_spawn_failed' });
  }
  return { child, pid: child.pid, spec };
}
