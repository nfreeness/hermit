import { readFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { resolveSupervisorDecision } from '../server/src/feature-flags.ts';
import { isValidSupervisorState, supervisorStatePath } from '../server/src/supervisor/schema.ts';

/**
 * Dev orchestration lock: `<stateDir>/supervisor.json` (`app: 'hermit-dev'`,
 * `supervisorPid`, child `groups`). Only the dev script reads, writes and
 * deletes this file.
 *
 * It is NOT the product Supervisor state `<stateDir>/runtime/supervisor.json`
 * (schema owned by `server/src/supervisor/state.ts`). The two may coexist in
 * the same state directory; dev only reads the product file in
 * `readDevLaunchState` for the F2a auto decision and never writes, takes over
 * or unlinks it. Its lifecycle belongs solely to the product server.
 */
export function devSupervisorLockPath(stateDir) {
  return path.join(stateDir, 'supervisor.json');
}

/** Product Supervisor state path, exposed only for isolation tests and comments. */
export function productSupervisorStatePath(stateDir) {
  return supervisorStatePath(stateDir);
}

/**
 * Runtime state that decides F2a auto mode for `<stateDir>`, mirroring the
 * server entry: `state-migration.json` committed or a valid
 * `runtime/supervisor.json`. Read-only; never creates or cleans anything.
 */
export function readDevLaunchState(stateDir) {
  let migrationCommitted = false;
  try {
    const parsed = JSON.parse(readFileSync(path.join(stateDir, 'state-migration.json'), 'utf8'));
    migrationCommitted =
      typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) && parsed.state === 'committed';
  } catch {
    migrationCommitted = false;
  }
  let supervisorStateValid = false;
  try {
    supervisorStateValid = isValidSupervisorState(JSON.parse(readFileSync(supervisorStatePath(stateDir), 'utf8')));
  } catch {
    supervisorStateValid = false;
  }
  return { migrationCommitted, supervisorStateValid };
}

/**
 * Choose the dev server launch arguments with the same F2a rules as the
 * server entry (`resolveSupervisorDecision`). Explicit on, or auto with a
 * migrated/valid-Supervisor state dir, launches `--role=supervisor`; explicit
 * off stays on the legacy single process entry.
 */
export function devServerLaunch(env, state) {
  const { decision, invalidValue } = resolveSupervisorDecision(env, state);
  const role = decision.kind === 'legacy' ? null : 'supervisor';
  return {
    decision,
    ...(invalidValue !== undefined ? { invalidValue } : {}),
    role,
    args: role ? ['-C', 'server', 'dev', '--role=supervisor'] : ['-C', 'server', 'dev'],
  };
}

/** Child environment shared by dev children; `HERMIT_SUPERVISOR` passes through. */
export function buildDevEnv(baseEnv, overrides) {
  const env = { ...baseEnv, ...overrides };
  delete env.HERMIT_CONFIG_FILE;
  delete env.HERMIT_LOG_FILE;
  return env;
}

export function readDevSupervisorLock(stateDir) {
  let raw;
  try {
    raw = readFileSync(devSupervisorLockPath(stateDir), 'utf8');
  } catch {
    return { kind: 'missing' };
  }
  try {
    const value = JSON.parse(raw);
    if (!value || value.app !== 'hermit-dev' || typeof value.supervisorPid !== 'number') {
      return { kind: 'invalid' };
    }
    return { kind: 'ok', value };
  } catch {
    return { kind: 'invalid' };
  }
}

/** Drop a stale dev lock recorded for `pid`; never touches any product file. */
export function removeDevSupervisorLockIfPid(stateDir, pid) {
  const current = readDevSupervisorLock(stateDir);
  if (current.kind !== 'ok') return false;
  if (pid !== undefined && current.value.supervisorPid !== pid) return false;
  try {
    unlinkSync(devSupervisorLockPath(stateDir));
    return true;
  } catch {
    return false;
  }
}

/** Release this dev supervisor's own lock; preserves invalid or foreign locks. */
export function releaseDevSupervisorLock(stateDir, pid) {
  const current = readDevSupervisorLock(stateDir);
  if (current.kind === 'invalid') return false;
  if (current.kind === 'ok' && current.value.supervisorPid !== pid) return false;
  try {
    unlinkSync(devSupervisorLockPath(stateDir));
    return true;
  } catch {
    return false;
  }
}

/**
 * Ask a supervised dev server to stop through its local-owner API. Signalling
 * the whole pnpm process group also hits the API worker and races the
 * Supervisor's own shutdown/cleanup, so F2a dev runs use this unless the API
 * refuses or cannot be reached; callers then fall back to the signal path.
 */
export async function requestDevServerStop(port, token, options = {}) {
  if (!token) return { ok: false, status: 0, reason: 'no_token' };
  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const response = await fetchImpl(`http://127.0.0.1:${port}/api/server/stop`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ confirm: true }),
      signal: AbortSignal.timeout(options.timeoutMs ?? 2000),
    });
    return response.status === 200 ? { ok: true, status: 200 } : { ok: false, status: response.status };
  } catch {
    return { ok: false, status: 0, reason: 'network_error' };
  }
}
