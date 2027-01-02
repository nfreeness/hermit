/**
 * Builds and spawns the supervised Runner role process (F2b).
 *
 * Mirrors `api-spawn.ts`: the child runs from the active release's runner role
 * directory with the same state/ipc environment, but never receives `PORT` or
 * `HOST` (the Runner has no public listener). The resolved F1/F2b/F4a switches
 * are written explicitly so `runner-main` sees the same decision the
 * Supervisor validated at startup.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { ROLE_LAYOUT_ENV, RUNNER_PROCESS_ENV, RUNNER_STORAGE_ENV } from '../feature-flags.js';
import type { RunnerStartFailureReason } from '../runner-rpc/types.js';
import { ROLE_KEY_ENV, type ReleaseRoleKeys } from './role-keys.js';

/** Stable exit code when the Runner cannot bind its internal socket. */
export const RUNNER_EXIT_SOCKET_FAILED = 71;

export type { RunnerStartFailureReason };

export interface RunnerLaunchOptions {
  anchorDir: string;
  /** Resolved runner role directory from the active release (`activeRelease.runnerDir`). */
  runnerDir: string;
  stateDir: string;
  dataDir: string;
  ipcSocketPath: string;
  supervisorBootId: string;
  generation: number;
  /** F4a role layout: pass role key identities so the child does not re-hash. */
  roleKeys?: ReleaseRoleKeys;
  env?: NodeJS.ProcessEnv;
}

export interface RunnerLaunchSpec {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export function runnerEntryPath(runnerDir: string): string {
  return path.join(runnerDir, 'server', 'src', 'roles', 'runner-main.ts');
}

export function buildRunnerLaunchSpec(options: RunnerLaunchOptions): RunnerLaunchSpec {
  const baseEnv: NodeJS.ProcessEnv = { ...(options.env ?? process.env) };
  if (process.versions.electron) baseEnv.ELECTRON_RUN_AS_NODE = '1';
  else delete baseEnv.ELECTRON_RUN_AS_NODE;
  baseEnv.HERMIT_SUPERVISED = '1';
  baseEnv.HERMIT_STATE_DIR = options.stateDir;
  baseEnv.HERMIT_DATA_DIR = options.dataDir;
  baseEnv.HERMIT_IPC_SOCKET = options.ipcSocketPath;
  baseEnv.HERMIT_SUPERVISOR_BOOT_ID = options.supervisorBootId;
  baseEnv.HERMIT_RUNNER_GENERATION = String(options.generation);
  baseEnv[RUNNER_PROCESS_ENV] = '1';
  baseEnv[RUNNER_STORAGE_ENV] = '1';
  delete baseEnv.PORT;
  delete baseEnv.HOST;
  if (options.roleKeys) {
    baseEnv[ROLE_LAYOUT_ENV] = '1';
    baseEnv[ROLE_KEY_ENV.supervisorBuildKey] = options.roleKeys.supervisorBuildKey;
    baseEnv[ROLE_KEY_ENV.apiBuildKey] = options.roleKeys.apiBuildKey;
    baseEnv[ROLE_KEY_ENV.webBuildKey] = options.roleKeys.webBuildKey;
    baseEnv[ROLE_KEY_ENV.runnerBuildKey] = options.roleKeys.runnerBuildKey;
    baseEnv[ROLE_KEY_ENV.releaseBuildKey] = options.roleKeys.releaseBuildKey;
  } else {
    delete baseEnv[ROLE_LAYOUT_ENV];
    for (const name of Object.values(ROLE_KEY_ENV)) delete baseEnv[name];
  }
  return {
    command: process.execPath,
    args: ['--import', 'tsx', runnerEntryPath(options.runnerDir), '--role=runner'],
    cwd: path.join(options.runnerDir, 'server'),
    env: baseEnv,
  };
}

export interface SpawnedRunner {
  child: ChildProcess;
  pid: number;
  spec: RunnerLaunchSpec;
  /** Register a listener for an asynchronous spawn failure (e.g. ENOENT cwd). */
  onError(handler: (error: Error) => void): () => void;
}

export function spawnRunnerWorker(options: RunnerLaunchOptions): SpawnedRunner {
  const spec = buildRunnerLaunchSpec(options);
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
    throw Object.assign(new Error('无法启动 Runner 子进程'), { code: 'runner_spawn_failed' });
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

/**
 * Map an unregistered Runner's exit/handshake failure to a stable reason:
 * exit code 71 and pre-handshake exits of a verified own child both mean the
 * socket never became ready; anything else is a handshake failure.
 */
export function classifyRunnerStartFailure(input: {
  exitCode: number | null;
  verifiedOwnChild: boolean;
}): RunnerStartFailureReason {
  if (input.exitCode === RUNNER_EXIT_SOCKET_FAILED || input.verifiedOwnChild) return 'runner_socket_failed';
  return 'runner_handshake_failed';
}
