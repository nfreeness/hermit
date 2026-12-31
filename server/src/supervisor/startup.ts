/**
 * Startup arbitration and process-identity helpers for the Supervisor.
 *
 * - A normal start refuses to run while a handoff candidate or old owner is
 *   alive (`handoff_in_progress` / `live_instance`); when both are dead the
 *   incomplete handoff is recovered (path a in active-release).
 * - A recorded active API is only taken over after verifying pid + start token
 *   + `--role=api`; a mismatched process is never signalled.
 * - Residual API sockets are probed over their Unix socket and only verified
 *   API processes are terminated.
 */
import { readdir } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { isHermitRoleCommand, isHermitSupervisorCommand, processIdentityOfAsync } from '@hermit/platform';
import { supervisorMetaHeaders } from '../http/auth.js';
import type { IpcHandshakeFailureReason, IpcHello } from '../ipc/auth.js';
import { cleanupStaleIpcSocket, resolveRecordedIpcSocketPath } from '../ipc/paths.js';
import { host } from '../process/tree.js';
import type { HandoffRecord, SupervisorOwner, SupervisorState } from './schema.js';

export interface RecoveredApiIdentity {
  pid: number;
  processStart?: string;
  buildKey?: string;
}

export interface ApiHelloValidationContext {
  /** Pid of the trial API this Supervisor spawned, if a trial is running. */
  trialExpectedPid: number | null;
  /** Surviving APIs the recovery plan allows to reconnect (target + old active). */
  recoveredApis: ReadonlyMap<string, RecoveredApiIdentity>;
  /** Pid of the active API this Supervisor spawned, or null before spawn/recovery. */
  expectedPid: number | null;
}

/**
 * Validate an API IPC hello against the Supervisor's expected process identity.
 * Active APIs are accepted only when they match a recovery-table entry or the
 * pid this Supervisor spawned; when no spawned API is expected (recovery
 * window unsettled), only recovery-table entries are accepted.
 */
export function validateApiHello(
  hello: IpcHello,
  context: ApiHelloValidationContext,
): { ok: true } | { ok: false; reason: IpcHandshakeFailureReason } {
  if (hello.role !== 'api') return { ok: false, reason: 'bad_role' };
  if (hello.apiMode === 'trial') {
    if (context.trialExpectedPid === null || hello.pid !== context.trialExpectedPid) {
      return { ok: false, reason: 'bad_pid' };
    }
  } else {
    const recovered = context.recoveredApis.get(hello.bootId);
    if (recovered) {
      if (hello.pid !== recovered.pid) return { ok: false, reason: 'bad_pid' };
      if (recovered.processStart && hello.processStart !== recovered.processStart) {
        return { ok: false, reason: 'bad_pid' };
      }
      if (recovered.buildKey && hello.buildKey && hello.buildKey !== recovered.buildKey) {
        return { ok: false, reason: 'bad_hello' };
      }
    } else if (context.expectedPid === null || hello.pid !== context.expectedPid) {
      return { ok: false, reason: 'bad_pid' };
    }
  }
  if (!hello.apiSocketPath) return { ok: false, reason: 'bad_hello' };
  return { ok: true };
}

export interface ProcessIdentityLike {
  startToken: string;
  command: string;
}

export interface ProcessOps {
  identityOf(pid: number): Promise<ProcessIdentityLike | null>;
  isAlive(pid: number): boolean;
  kill(pid: number, signal: 'SIGTERM' | 'SIGKILL'): void;
}

export const defaultProcessOps: ProcessOps = {
  identityOf: (pid) => processIdentityOfAsync(pid),
  isAlive: (pid) => host.isAlive(pid),
  kill: (pid, signal) => {
    process.kill(pid, signal);
  },
};

export type ProcessRole = 'api' | 'supervisor' | 'handoff_candidate';

export type ProcessVerifyResult =
  | { status: 'dead' }
  | { status: 'match'; identity: ProcessIdentityLike }
  | { status: 'mismatch'; reason: 'process_start' | 'command'; identity?: ProcessIdentityLike }
  | { status: 'unverifiable'; reason: 'identity_unavailable' };

function commandMatchesRole(command: string, role: ProcessRole): boolean {
  if (role === 'api') return isHermitRoleCommand(command, 'api');
  // Handoff candidates are started with --role=supervisor --handoff-candidate;
  // both the old owner and the candidate are Supervisor-form commands.
  return isHermitSupervisorCommand(command);
}

export async function verifyRoleProcess(
  record: { pid: number; processStart?: string },
  role: ProcessRole,
  ops: ProcessOps = defaultProcessOps,
): Promise<ProcessVerifyResult> {
  let identity: ProcessIdentityLike | null = null;
  try {
    identity = await ops.identityOf(record.pid);
  } catch {
    identity = null;
  }
  if (!identity) {
    if (ops.isAlive(record.pid)) return { status: 'unverifiable', reason: 'identity_unavailable' };
    return { status: 'dead' };
  }
  if (record.processStart && identity.startToken !== record.processStart) {
    return { status: 'mismatch', reason: 'process_start', identity };
  }
  if (!commandMatchesRole(identity.command, role)) {
    return { status: 'mismatch', reason: 'command', identity };
  }
  return { status: 'match', identity };
}

export interface HandoffCandidateInfo {
  pid: number;
  processStart?: string;
  bootId?: string;
}

function positivePid(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
}

/** Extract the candidate identity from a `prepared`/`committed` handoff record. */
export function handoffCandidateOf(handoff: HandoffRecord | undefined): HandoffCandidateInfo | null {
  if (!handoff) return null;
  const raw = handoff.state === 'committed' ? (handoff.to ?? handoff.candidate) : handoff.candidate;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const pid = positivePid(record.pid);
  if (pid === null) return null;
  return {
    pid,
    ...(typeof record.processStart === 'string' && record.processStart ? { processStart: record.processStart } : {}),
    ...(typeof record.bootId === 'string' && record.bootId ? { bootId: record.bootId } : {}),
  };
}

export type StartupArbitration =
  | { kind: 'proceed'; handoffRecovery: boolean }
  | {
      kind: 'reject';
      reason: 'handoff_in_progress' | 'live_instance';
      otherPid?: number;
      message: string;
    };

/**
 * Inspect a previous `supervisor.json` handoff record before the instance
 * conflict guard runs. Only `prepared`/`committed` handoffs are considered.
 */
export async function arbitrateStartup(
  previous: SupervisorState | null,
  ops: ProcessOps = defaultProcessOps,
): Promise<StartupArbitration> {
  if (!previous) return { kind: 'proceed', handoffRecovery: false };
  const handoff = previous.handoff;
  if (handoff.state !== 'prepared' && handoff.state !== 'committed') {
    return { kind: 'proceed', handoffRecovery: false };
  }
  const candidate = handoffCandidateOf(handoff);
  if (candidate) {
    const result = await verifyRoleProcess(
      { pid: candidate.pid, ...(candidate.processStart ? { processStart: candidate.processStart } : {}) },
      'handoff_candidate',
      ops,
    );
    if (result.status === 'match' || result.status === 'unverifiable') {
      return {
        kind: 'reject',
        reason: 'handoff_in_progress',
        otherPid: candidate.pid,
        message: `[hermit] 交接候选仍在运行（pid=${candidate.pid}），普通启动被拒绝。`,
      };
    }
  }
  const owner: SupervisorOwner = previous.owner;
  const ownerResult = await verifyRoleProcess(
    { pid: owner.pid, ...(owner.processStart ? { processStart: owner.processStart } : {}) },
    'supervisor',
    ops,
  );
  if (ownerResult.status === 'match' || ownerResult.status === 'unverifiable') {
    return {
      kind: 'reject',
      reason: 'live_instance',
      otherPid: owner.pid,
      message: `[hermit] 已有 Supervisor 在运行（pid=${owner.pid}）。同一个状态目录只能跑一个 server。`,
    };
  }
  return { kind: 'proceed', handoffRecovery: true };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForExit(pid: number, timeoutMs: number, pollMs: number, ops: ProcessOps): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (!ops.isAlive(pid)) return true;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return !ops.isAlive(pid);
    await sleep(Math.min(pollMs, remaining));
  }
}

export interface TerminateOptions {
  apiBootId?: string;
  reason: string;
  /** How long to wait for a process that may already be draining/exiting. */
  waitMs?: number;
  termMs?: number;
  killMs?: number;
  pollMs?: number;
  ops?: ProcessOps;
  log?: { logAlways(level: 'warn' | 'info', message: string, data?: Record<string, unknown>): void };
}

export interface TerminateResult {
  exited: boolean;
  signaled: boolean;
  killed: boolean;
}

/**
 * Wait for a verified process to exit; then SIGTERM -> wait -> SIGKILL. The
 * caller must have verified the process identity before calling this.
 */
export async function terminateVerifiedProcess(pid: number, options: TerminateOptions): Promise<TerminateResult> {
  const ops = options.ops ?? defaultProcessOps;
  const pollMs = options.pollMs ?? 100;
  if (await waitForExit(pid, options.waitMs ?? 0, pollMs, ops)) {
    return { exited: true, signaled: false, killed: false };
  }
  try {
    options.log?.logAlways('warn', 'api_unresponsive', {
      ...(options.apiBootId ? { apiBootId: options.apiBootId } : {}),
      pid,
      reason: options.reason,
      result: 'unresponsive',
    });
    ops.kill(pid, 'SIGTERM');
  } catch {
    /* already gone */
  }
  if (await waitForExit(pid, options.termMs ?? 2_000, pollMs, ops)) {
    return { exited: true, signaled: true, killed: false };
  }
  let killed = false;
  try {
    ops.kill(pid, 'SIGKILL');
    killed = true;
    options.log?.logAlways('warn', 'api_killed', {
      ...(options.apiBootId ? { apiBootId: options.apiBootId } : {}),
      pid,
      reason: options.reason,
      result: 'killed',
    });
  } catch {
    /* already gone */
  }
  const exited = await waitForExit(pid, options.killMs ?? 1_000, pollMs, ops);
  return { exited, signaled: true, killed };
}

export interface UnixHealth {
  pid: number;
  bootId: string;
}

/** Probe an API's local `/api/health` over its Unix socket. */
export function probeApiHealthOverSocket(
  socketPath: string,
  token: string,
  timeoutMs = 800,
): Promise<UnixHealth | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: UnixHealth | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      request.destroy();
      finish(null);
    }, timeoutMs);
    timer.unref?.();
    const request = http.get(
      {
        socketPath,
        path: '/api/health',
        method: 'GET',
        headers: {
          authorization: `Bearer ${token}`,
          host: '127.0.0.1',
          ...supervisorMetaHeaders({ peer: '127.0.0.1', host: '127.0.0.1', connectionId: 'probe' }),
        },
      },
      (response) => {
        if (response.statusCode !== 200) {
          response.resume();
          finish(null);
          return;
        }
        let size = 0;
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > 64 * 1024) {
            response.destroy();
            finish(null);
            return;
          }
          chunks.push(chunk);
        });
        response.on('end', () => {
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { pid?: unknown; bootId?: unknown };
            if (
              typeof body.pid === 'number' &&
              Number.isInteger(body.pid) &&
              body.pid > 0 &&
              typeof body.bootId === 'string' &&
              body.bootId.length > 0
            ) {
              finish({ pid: body.pid, bootId: body.bootId });
              return;
            }
          } catch {
            /* fall through */
          }
          finish(null);
        });
        response.on('error', () => finish(null));
      },
    );
    request.on('error', () => finish(null));
  });
}

export function apiBootIdFromSocketPath(socketPath: string): string | null {
  const base = path.basename(socketPath);
  const match = /^api-(.+)\.sock$/.exec(base);
  return match?.[1] ?? null;
}

export interface ResidualCleanupOptions {
  stateDir: string;
  token: string;
  extraSocketPaths?: Array<string | null | undefined>;
  /** Pids that must never be signalled (recorded API identity mismatch/unverifiable). */
  skipPids?: number[];
  ops?: ProcessOps;
  log?: { logAlways(level: 'warn' | 'info', message: string, data?: Record<string, unknown>): void };
  probe?: (socketPath: string, token: string) => Promise<UnixHealth | null>;
  waitMs?: number;
  termMs?: number;
  killMs?: number;
  pollMs?: number;
}

export interface ResidualCleanupResult {
  cleaned: number;
  skipped: number;
  /** Verified processes whose termination could not be confirmed. */
  unconfirmed?: number;
}

/**
 * Clean residual API processes/sockets left by a previous Supervisor boot.
 * Only a socket whose health reports a pid/bootId matching an API-role process
 * is terminated; anything unverifiable is left untouched (dead sockets are
 * unlinked by `cleanupStaleIpcSocket`).
 */
export async function cleanupResidualApis(options: ResidualCleanupOptions): Promise<ResidualCleanupResult> {
  const ops = options.ops ?? defaultProcessOps;
  const probe = options.probe ?? ((socketPath: string, token: string) => probeApiHealthOverSocket(socketPath, token));
  const candidates = new Set<string>();
  for (const extra of options.extraSocketPaths ?? []) {
    if (extra) candidates.add(extra);
  }
  try {
    const runDir = path.join(path.resolve(options.stateDir), 'run');
    for (const entry of await readdir(runDir)) {
      if (/^api-.+\.sock$/.test(entry)) candidates.add(path.join(runDir, entry));
    }
  } catch {
    /* no run dir yet */
  }
  let cleaned = 0;
  let skipped = 0;
  let unconfirmed = 0;
  const skipPids = new Set(options.skipPids ?? []);
  for (const socketPath of candidates) {
    const health = await probe(socketPath, options.token);
    if (!health) {
      await cleanupStaleIpcSocket(socketPath).catch(() => false);
      skipped += 1;
      continue;
    }
    if (skipPids.has(health.pid)) {
      options.log?.logAlways('warn', 'api_residual_cleanup', {
        apiBootId: health.bootId,
        pid: health.pid,
        reason: 'identity_mismatch',
        result: 'skipped',
      });
      skipped += 1;
      continue;
    }
    const expectedBootId = apiBootIdFromSocketPath(socketPath);
    const bootMatches = expectedBootId === null || expectedBootId === health.bootId;
    if (!bootMatches) {
      options.log?.logAlways('warn', 'api_residual_cleanup', {
        apiBootId: health.bootId,
        pid: health.pid,
        reason: 'boot_mismatch',
        result: 'skipped',
      });
      skipped += 1;
      continue;
    }
    const verified = await verifyRoleProcess({ pid: health.pid }, 'api', ops);
    if (verified.status !== 'match') {
      options.log?.logAlways('warn', 'api_residual_cleanup', {
        apiBootId: health.bootId,
        pid: health.pid,
        reason: verified.status === 'mismatch' ? verified.reason : verified.status,
        result: 'skipped',
      });
      skipped += 1;
      continue;
    }
    const terminated = await terminateVerifiedProcess(health.pid, {
      apiBootId: health.bootId,
      reason: 'residual',
      ...(options.waitMs !== undefined ? { waitMs: options.waitMs } : {}),
      ...(options.termMs !== undefined ? { termMs: options.termMs } : {}),
      ...(options.killMs !== undefined ? { killMs: options.killMs } : {}),
      ...(options.pollMs !== undefined ? { pollMs: options.pollMs } : {}),
      ops,
      ...(options.log ? { log: options.log } : {}),
    });
    if (!terminated.exited) {
      unconfirmed += 1;
      options.log?.logAlways('warn', 'api_residual_cleanup', {
        apiBootId: health.bootId,
        pid: health.pid,
        reason: 'terminate_unconfirmed',
        result: 'failed',
      });
      continue;
    }
    await cleanupStaleIpcSocket(socketPath).catch(() => false);
    options.log?.logAlways('info', 'api_residual_cleanup', {
      apiBootId: health.bootId,
      pid: health.pid,
      reason: 'residual',
      result: 'cleaned',
    });
    cleaned += 1;
  }
  return { cleaned, skipped, ...(unconfirmed > 0 ? { unconfirmed } : {}) };
}

/** Resolve the recorded API socket path for residual cleanup, when present. */
export function recordedApiSocketPath(stateDir: string, previous: SupervisorState | null): string | null {
  const recorded = previous?.api?.socketPath ?? previous?.apiSocketPath;
  if (!recorded) return null;
  try {
    return resolveRecordedIpcSocketPath(stateDir, recorded);
  } catch {
    return null;
  }
}
