/**
 * Async read/write for `runtime/supervisor.json` (Supervisor is the only
 * writer; API and dispatch only read). Uses the async atomic JSON writer so
 * the target is always 0600 and never observed half-written.
 */
import { chmod, mkdir, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { writeJsonAtomicAsync } from '../config.js';
import type { ServerRuntime } from '../state/instance.js';
import { parseSupervisorState, supervisorStatePath, type SupervisorState } from './schema.js';

export async function readSupervisorState(stateDir: string): Promise<SupervisorState | null> {
  let text: string;
  try {
    text = await readFile(supervisorStatePath(stateDir), 'utf8');
  } catch {
    return null;
  }
  try {
    return parseSupervisorState(JSON.parse(text));
  } catch {
    return null;
  }
}

export async function writeSupervisorState(stateDir: string, state: SupervisorState): Promise<void> {
  const file = supervisorStatePath(stateDir);
  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    await chmod(dir, 0o700);
  } catch {
    /* best effort on platforms without POSIX modes */
  }
  await writeJsonAtomicAsync(file, state);
}

export async function removeSupervisorStateFile(stateDir: string): Promise<void> {
  try {
    await unlink(supervisorStatePath(stateDir));
  } catch {
    /* already gone */
  }
}

export interface ServerJsonBase {
  port: number;
  host: string;
  startedAt: string;
  owner: string;
  logFile: string;
  processStart?: string;
}

/**
 * Derive the process-level `server.json` identity from the authoritative
 * `supervisor.json`: top-level pid/bootId stay the Supervisor; release identity
 * fields follow `activeRelease`; optional `supervisor`/`api` records identify
 * the two roles.
 */
export function serverRuntimeFromState(state: SupervisorState, base: ServerJsonBase): ServerRuntime {
  const release = state.activeRelease;
  return {
    version: release.version,
    buildId: release.buildId,
    ...(release.runtimeBuildKey ? { runtimeBuildKey: release.runtimeBuildKey } : {}),
    ...(release.runtimeBuiltAt ? { runtimeBuiltAt: release.runtimeBuiltAt } : {}),
    ...(release.runtimePlatform ? { runtimePlatform: release.runtimePlatform } : {}),
    ...(release.runtimeArch ? { runtimeArch: release.runtimeArch } : {}),
    ...(release.runtimeLauncher ? { runtimeLauncher: release.runtimeLauncher } : {}),
    pid: state.owner.pid,
    pgid: state.owner.pid,
    port: base.port,
    host: base.host,
    bootId: state.owner.bootId,
    startedAt: base.startedAt,
    owner: base.owner,
    logFile: base.logFile,
    supervisor: {
      pid: state.owner.pid,
      bootId: state.owner.bootId,
      buildKey: state.supervisorBuildKey,
    },
    ...(state.api
      ? {
          api: {
            pid: state.api.pid,
            bootId: state.api.apiBootId,
            buildKey: state.api.buildKey,
          },
        }
      : {}),
  };
}

/**
 * Reconcile a lagging `server.json` from `supervisor.json`. Callers write
 * `supervisor.json` first; a crash between the two leaves `server.json`
 * behind and the next start (or this helper after updating the API record)
 * rewrites it.
 */
export async function reconcileServerJson(
  stateDir: string,
  state: SupervisorState,
  base: ServerJsonBase,
): Promise<void> {
  const runtime = serverRuntimeFromState(state, base);
  const processStart = base.processStart;
  const info = {
    app: 'hermit' as const,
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
  const file = path.join(path.resolve(stateDir), 'server.json');
  await writeJsonAtomicAsync(file, info);
}
