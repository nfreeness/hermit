/**
 * P2a Supervisor boot: own the public port and state identity, run the
 * internal IPC listener + API worker, answer health/stop directly, and
 * forward everything else to the API.
 *
 * Startup arbitration refuses live instances and live handoff candidates,
 * recovers incomplete handoffs, takes over verified recorded API processes
 * without ever running two active APIs side by side, and resolves the active
 * release along path a (recorded) or path b (startup anchor). The Supervisor
 * does not read migration/business files, sweep processes or write
 * `interrupted.json`; the API remains the execution domain in P2a.
 */
import { readdir } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RuntimeGcOptions, RuntimeGcSummary } from '@hermit/runtime/gc';
import { createHostPaths } from '@hermit/runtime/paths';
import { DATA_DIR, HOST, LOG_FILE, PORT, STATE_DIR, STOP_MARKER_FILE, ensureStateDir, getToken } from '../config.js';
import { roleLayoutOn } from '../feature-flags.js';
import { removeIpcKey } from '../ipc/auth.js';
import { cleanupStaleIpcSocket, resolveRecordedIpcSocketPath } from '../ipc/paths.js';
import { isIpcRequest, sendIpcError, sendIpcResult, type IpcRequest } from '../ipc/protocol.js';
import { IpcServer, type IpcClientSession } from '../ipc/server.js';
import { BOOT_ID, createLogger, flushLogs } from '../logging/index.js';
import { guardStdio } from '../process/stdio.js';
import { host, processIdentityOf } from '../process/tree.js';
import { protocolV2Enabled } from '../protocol-flag.js';
import { audit } from '../state/audit.js';
import {
  detectInstanceConflict,
  exitInstanceBusy,
  packageVersion,
  releaseInstance,
  releaseInstanceLock,
  type ServerRuntime,
} from '../state/instance.js';
import { resolveServerRuntimeIdentity } from '../state/runtime-marker.js';
import { removeServerStopMarker, writeStopMarkerSafely, type StopMarkerReason } from '../state/stop-marker.js';
import { resolveActiveRelease, validateRollbackTarget } from './active-release.js';
import { WriteLeaseManager, fenceHolderControlRequest, type LeaseCommandResult } from './api-lifecycle.js';
import { spawnApiWorker, type SpawnedApi } from './api-spawn.js';
import { SupervisorGcLock } from './gc-lock.js';
import { SupervisorRuntimeGc } from './gc.js';
import { ApiStatsTracker, buildHealthPayload, parseApiStats } from './health.js';
import { attachPublicUpgrade, createPublicRequestHandler } from './public-server.js';
import { SupervisorSecurity, waitForInitialSecurityRefresh } from './security.js';
import {
  apiBootIdFromSocketPath,
  arbitrateStartup,
  cleanupResidualApis,
  handoffCandidateOf,
  probeApiHealthOverSocket,
  recordedApiSocketPath,
  terminateVerifiedProcess,
  validateApiHello,
  verifyRoleProcess,
} from './startup.js';
import {
  readSupervisorStateResult,
  reconcileServerJson,
  removeSupervisorStateFile,
  serverRuntimeFromState,
  settlePreviousTrial,
  writeSupervisorState,
  type ServerJsonBase,
} from './state.js';
import type {
  ActiveRelease,
  RollbackTarget,
  SupervisorApiRecord,
  SupervisorState,
  WriteLease,
  WriteLeaseHolder,
} from './schema.js';
import {
  initialWriteLease,
  planRecovery,
  writeLeasePush,
  type FenceDeniedReason,
  type RecoveryApi,
  type RecoveryPlan,
  type WriteLeasePush,
} from './write-lease.js';

export interface SupervisorGcSchedulingOptions {
  startupDelayMs?: number;
  intervalMs?: number;
  now?: () => number;
  graceMs?: () => number;
  run?: (options: RuntimeGcOptions) => Promise<RuntimeGcSummary>;
}

export interface RunSupervisorOptions {
  bootstrapReason: 'legacy_entry_bootstrap' | 'role_supervisor';
  /** Test seam for Supervisor-hosted GC scheduling (F4a only). */
  gc?: SupervisorGcSchedulingOptions;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function waitChildExit(child: SpawnedApi['child'], timeoutMs: number, isExited: () => boolean): Promise<boolean> {
  if (isExited()) return true;
  return new Promise((resolve) => {
    let done = false;
    const finish = (value: boolean): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.off('exit', onExit);
      resolve(value);
    };
    const onExit = (): void => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    child.once('exit', onExit);
  });
}

async function closePublicServer(server: http.Server | null): Promise<void> {
  if (!server) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        server.closeAllConnections?.();
      } catch {
        /* ignore */
      }
      resolve();
    }, 1500);
    try {
      if (!server.listening) {
        clearTimeout(timer);
        resolve();
        return;
      }
      server.close(() => {
        clearTimeout(timer);
        resolve();
      });
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
  try {
    server.closeAllConnections?.();
  } catch {
    /* ignore */
  }
}

export async function runSupervisor(options: RunSupervisorOptions): Promise<void> {
  ensureStateDir();
  getToken();

  const roleLayout = roleLayoutOn(process.env);
  const anchorDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  const runtimeIdentity = resolveServerRuntimeIdentity({
    entryPath: path.join(anchorDir, 'server', 'src', 'index.ts'),
    env: process.env,
  });
  const startedAt = new Date().toISOString();
  const processStart = processIdentityOf(process.pid)?.startToken;
  const owner =
    process.env.HERMIT_OWNER === 'desktop' || process.env.HERMIT_OWNER === 'dev' ? process.env.HERMIT_OWNER : 'cli';
  const version = packageVersion();
  const anchorBuildId = runtimeIdentity.buildId ?? (process.env.HERMIT_BUILD_ID || '');
  const log = createLogger();
  const guardIdentity = { pid: process.pid, bootId: BOOT_ID, startedAt };

  // A recorded rollbackTarget is carried only when F4a is on and the pairing
  // is still valid in this state directory; otherwise the previous state is
  // treated as invalid (conservative missing-state init, no gc.lock).
  const previousRead = await readSupervisorStateResult(STATE_DIR);
  let previous = previousRead.state;
  let carriedRollbackTarget: RollbackTarget | null = null;
  if (previousRead.status === 'invalid') {
    log.logAlways('warn', 'supervisor_state_invalid', { reason: 'state_invalid', result: 'ignored' });
  } else if (previous) {
    const recordedTarget = previous.api?.rollbackTarget ?? null;
    if (recordedTarget) {
      if (!roleLayout) {
        log.logAlways('warn', 'supervisor_state_invalid', {
          reason: 'rollback_target_requires_role_layout',
          result: 'ignored',
        });
        previous = null;
      } else {
        const check = await validateRollbackTarget(STATE_DIR, recordedTarget);
        if (!check.ok) {
          log.logAlways('warn', 'supervisor_state_invalid', { reason: check.reason, result: 'ignored' });
          previous = null;
        } else {
          carriedRollbackTarget = recordedTarget;
        }
      }
    }
  }
  const hadValidPrevious = previous !== null;
  const nextGeneration = previous && previous.nextGeneration >= 1 ? previous.nextGeneration : 1;
  let handoffRecovery = false;

  // 1. Handoff arbitration runs before the lock/port guard: a live candidate
  // must not be raced by a normal Supervisor even when the old owner is dead.
  const arbitration = await arbitrateStartup(previous);
  if (arbitration.kind === 'reject') {
    log.logAlways('warn', 'instance_guard_rejected', {
      pid: process.pid,
      reason: arbitration.reason,
      ...(arbitration.otherPid ? { otherPid: arbitration.otherPid } : {}),
      result: 'rejected',
    });
    await flushLogs();
    exitInstanceBusy(arbitration.reason, arbitration.message);
  }
  handoffRecovery = arbitration.handoffRecovery;

  // 2. Ordinary single-instance guard + exclusive lock.
  const conflict = await detectInstanceConflict(guardIdentity);
  if (conflict) {
    log.logAlways('warn', 'instance_guard_rejected', {
      pid: process.pid,
      reason: 'live_instance',
      ...(conflict.otherPid ? { otherPid: conflict.otherPid } : {}),
      guardReason: conflict.reason,
      result: 'rejected',
    });
    await flushLogs();
    exitInstanceBusy(conflict.reason, conflict.message);
  }

  // 3. Recorded API / trial / residual APIs: verify identity and
  // responsiveness, classify them with `planRecovery`, then execute the
  // recovery plan. Verified live holders are never signalled; only non-target
  // live APIs listed by the plan are terminated, and mismatched/unverifiable
  // pids are never signalled.
  let takeoverLiveApi = false;
  const skipResidualPids: number[] = [];
  const previousSocketPath = recordedApiSocketPath(STATE_DIR, previous);
  const recordedApi = previous?.api ?? null;
  const liveApis: RecoveryApi[] = [];
  const verifiedProcessStartByBootId = new Map<string, string>();
  const recordedSocketCandidates = new Set<string>();
  for (const recorded of [recordedApi?.socketPath, previous?.apiSocketPath]) {
    if (!recorded) continue;
    try {
      recordedSocketCandidates.add(resolveRecordedIpcSocketPath(STATE_DIR, recorded));
    } catch {
      /* ignore invalid recorded path */
    }
  }
  if (previousSocketPath) recordedSocketCandidates.add(previousSocketPath);
  if (recordedApi) {
    const recorded = recordedApi;
    const verified = await verifyRoleProcess(
      { pid: recorded.pid, ...(recorded.processStart ? { processStart: recorded.processStart } : {}) },
      'api',
    );
    if (verified.status === 'match') {
      takeoverLiveApi = true;
      if (verified.identity?.startToken)
        verifiedProcessStartByBootId.set(recorded.apiBootId, verified.identity.startToken);
      let responsive = false;
      for (const socketPath of recordedSocketCandidates) {
        const health = await probeApiHealthOverSocket(socketPath, getToken(), 600);
        if (health && health.pid === recorded.pid && health.bootId === recorded.apiBootId) {
          responsive = true;
          break;
        }
      }
      liveApis.push({
        apiBootId: recorded.apiBootId,
        pid: recorded.pid,
        buildKey: recorded.buildKey,
        role: 'active',
        alive: true,
        identityMatches: true,
        responsive,
      });
    } else if (verified.status === 'dead') {
      /* stale record: nothing to stop */
    } else {
      skipResidualPids.push(recorded.pid);
      log.logAlways('warn', 'api_takeover_rejected', {
        apiBootId: recorded.apiBootId,
        pid: recorded.pid,
        reason: verified.reason,
        result: 'skipped',
      });
      liveApis.push({
        apiBootId: recorded.apiBootId,
        pid: recorded.pid,
        buildKey: recorded.buildKey,
        role: 'active',
        alive: true,
        identityMatches: false,
        responsive: false,
      });
    }
  }
  // A previous trial is never an active writer; identity-verified trials are
  // represented as live APIs so the recovery plan cleans them up.
  const recordedTrial = previous?.trial as Record<string, unknown> | null | undefined;
  const recordedTrialPid = typeof recordedTrial?.pid === 'number' ? recordedTrial.pid : 0;
  if (recordedTrial && recordedTrialPid > 0) {
    const recordedTrialApiBootId = typeof recordedTrial.apiBootId === 'string' ? recordedTrial.apiBootId : undefined;
    const recordedTrialProcessStart =
      typeof recordedTrial.processStart === 'string' ? recordedTrial.processStart : undefined;
    if (recordedTrialPid !== (recordedApi?.pid ?? -1)) {
      const verified = await verifyRoleProcess(
        {
          pid: recordedTrialPid,
          ...(recordedTrialProcessStart ? { processStart: recordedTrialProcessStart } : {}),
        },
        'api',
      );
      const trialBootId = recordedTrialApiBootId ?? `trial-${recordedTrialPid}`;
      if (verified.status === 'match') {
        verifiedProcessStartByBootId.set(trialBootId, verified.identity.startToken);
        liveApis.push({
          apiBootId: trialBootId,
          pid: recordedTrialPid,
          role: 'trial',
          alive: true,
          identityMatches: true,
          responsive: true,
        });
      } else if (verified.status !== 'dead') {
        skipResidualPids.push(recordedTrialPid);
        log.logAlways('warn', 'api_residual_cleanup', {
          ...(recordedTrialApiBootId ? { apiBootId: recordedTrialApiBootId } : {}),
          pid: recordedTrialPid,
          reason: verified.reason,
          result: 'skipped',
        });
        liveApis.push({
          apiBootId: trialBootId,
          pid: recordedTrialPid,
          role: 'trial',
          alive: true,
          identityMatches: false,
          responsive: false,
        });
      }
    }
  }
  // Probe residual API sockets not represented by the recorded API/trial.
  try {
    const runDir = path.join(STATE_DIR, 'run');
    const entries = await readdir(runDir).catch(() => [] as string[]);
    const holderId = previous?.writeLease?.holder?.apiBootId ?? null;
    for (const entry of entries) {
      if (!/^api-.+\.sock$/.test(entry)) continue;
      const socketPath = path.join(runDir, entry);
      const health = await probeApiHealthOverSocket(socketPath, getToken(), 400);
      if (!health) continue;
      const socketBootId = apiBootIdFromSocketPath(socketPath);
      if (socketBootId && socketBootId !== health.bootId) continue;
      if (liveApis.some((api) => api.apiBootId === health.bootId || api.pid === health.pid)) continue;
      const verified = await verifyRoleProcess({ pid: health.pid }, 'api');
      if (verified.status !== 'match') {
        skipResidualPids.push(health.pid);
        log.logAlways('warn', 'api_residual_cleanup', {
          apiBootId: health.bootId,
          pid: health.pid,
          reason: verified.status === 'mismatch' ? verified.reason : verified.status,
          result: 'skipped',
        });
        liveApis.push({
          apiBootId: health.bootId,
          pid: health.pid,
          role: 'draining',
          alive: true,
          identityMatches: false,
          responsive: false,
        });
        continue;
      }
      if (verified.identity?.startToken) verifiedProcessStartByBootId.set(health.bootId, verified.identity.startToken);
      liveApis.push({
        apiBootId: health.bootId,
        pid: health.pid,
        role: health.bootId === holderId ? 'active' : 'draining',
        alive: true,
        identityMatches: true,
        responsive: true,
      });
    }
  } catch {
    /* no run dir yet */
  }

  const recoveryPlan = planRecovery(previous?.writeLease ?? null, liveApis, {
    recordedActiveApi: recordedApi
      ? { apiBootId: recordedApi.apiBootId, pid: recordedApi.pid, buildKey: recordedApi.buildKey }
      : null,
    attempt: previous?.attempt as { apiBootId?: string; usable?: boolean } | null,
  });
  log.logAlways('info', 'api_recovery_planned', {
    action: recoveryPlan.action,
    leaseEpoch: recoveryPlan.lease.epoch,
    leaseState: recoveryPlan.lease.state,
    targetApiBootId: recoveryPlan.targetApiBootId,
    resendGrantWrite: recoveryPlan.resendGrantWrite,
    resendDrainWrite: recoveryPlan.resendDrainWrite,
    cleanupCount: recoveryPlan.cleanup.length,
    liveApiCount: liveApis.length,
    result: 'planned',
  });

  // Execute the plan's cleanup: terminate only verified live APIs the plan
  // marks as terminate; identity mismatches are logged and never signalled.
  let unconfirmedCleanup: { pid: number; apiBootId: string } | null = null;
  for (const item of recoveryPlan.cleanup) {
    const entry = liveApis.find((api) => api.apiBootId === item.apiBootId) ?? null;
    if (item.action === 'skip_identity_mismatch' || !entry || !entry.identityMatches) {
      skipResidualPids.push(item.pid);
      log.logAlways('warn', 'api_residual_cleanup', {
        apiBootId: item.apiBootId,
        pid: item.pid,
        reason: 'identity_mismatch',
        result: 'skipped',
      });
      continue;
    }
    const verified = await verifyRoleProcess(
      {
        pid: item.pid,
        ...(recordedApi?.apiBootId === item.apiBootId && recordedApi.processStart
          ? { processStart: recordedApi.processStart }
          : {}),
      },
      'api',
    );
    if (verified.status !== 'match') {
      skipResidualPids.push(item.pid);
      log.logAlways('warn', 'api_residual_cleanup', {
        apiBootId: item.apiBootId,
        pid: item.pid,
        reason: verified.status === 'mismatch' ? verified.reason : verified.status,
        result: 'skipped',
      });
      continue;
    }
    const terminated = await terminateVerifiedProcess(item.pid, {
      apiBootId: item.apiBootId,
      reason: 'takeover',
      waitMs: 500,
      termMs: 2_000,
      killMs: 1_000,
      log,
    });
    if (!terminated.exited) {
      unconfirmedCleanup = { pid: item.pid, apiBootId: item.apiBootId };
      log.logAlways('warn', 'api_residual_cleanup', {
        apiBootId: item.apiBootId,
        pid: item.pid,
        reason: 'terminate_unconfirmed',
        result: 'failed',
      });
      break;
    }
  }
  if (unconfirmedCleanup) {
    log.logAlways('warn', 'supervisor_start_failed', {
      reason: 'api_terminate_unconfirmed',
      apiBootId: unconfirmedCleanup.apiBootId,
      pid: unconfirmedCleanup.pid,
      result: 'failed',
    });
    try {
      releaseInstance();
      releaseInstanceLock();
    } catch {
      /* best effort */
    }
    await flushLogs();
    process.exit(1);
  }

  const terminatedApiIds = new Set(
    recoveryPlan.cleanup.filter((item) => item.action === 'terminate').map((item) => item.apiBootId),
  );
  const targetApi = recoveryPlan.targetApiBootId
    ? (liveApis.find((api) => api.apiBootId === recoveryPlan.targetApiBootId) ?? null)
    : null;
  const protectedPids: number[] = [];
  for (const api of liveApis) {
    if (!api.alive) continue;
    if (!api.identityMatches) {
      protectedPids.push(api.pid);
      continue;
    }
    if (terminatedApiIds.has(api.apiBootId)) continue;
    if (api.apiBootId === recoveryPlan.targetApiBootId) {
      protectedPids.push(api.pid);
      continue;
    }
    // Old active API preserved as a read-only fallback during a granted handoff.
    if (previous?.api?.apiBootId === api.apiBootId) protectedPids.push(api.pid);
  }
  const residualCleanup = await cleanupResidualApis({
    stateDir: STATE_DIR,
    token: getToken(),
    extraSocketPaths: [previousSocketPath],
    skipPids: [...new Set([...skipResidualPids, ...protectedPids])],
    log,
    waitMs: 500,
    termMs: 2_000,
    killMs: 1_000,
  });
  if ((residualCleanup.unconfirmed ?? 0) > 0) {
    log.logAlways('warn', 'supervisor_start_failed', {
      reason: 'residual_terminate_unconfirmed',
      result: 'failed',
    });
    try {
      releaseInstance();
      releaseInstanceLock();
    } catch {
      /* best effort */
    }
    await flushLogs();
    process.exit(1);
  }

  // A recorded previous trial that this boot is not still tracking is settled
  // to stopped (idempotent once stopped; live verified trials were already
  // confirmed terminated by the recovery plan).
  const trialStillLive =
    recordedTrial !== null &&
    recordedTrial !== undefined &&
    recordedTrialPid > 0 &&
    liveApis.some(
      (api) =>
        api.role === 'trial' &&
        api.pid === recordedTrialPid &&
        api.alive &&
        api.identityMatches &&
        !terminatedApiIds.has(api.apiBootId),
    );
  const settledTrialResult = settlePreviousTrial(recordedTrial ?? null, { stillLive: trialStillLive });
  const settledTrial = settledTrialResult.trial;
  if (settledTrialResult.changed && recordedTrial) {
    log.logAlways('info', 'api_trial_failed', {
      ...(typeof recordedTrial.attemptId === 'string' ? { attemptId: recordedTrial.attemptId } : {}),
      ...(typeof recordedTrial.targetApiBuildKey === 'string'
        ? { targetApiBuildKey: recordedTrial.targetApiBuildKey }
        : {}),
      ...(recordedTrialPid > 0 ? { apiPid: recordedTrialPid } : {}),
      ...(typeof recordedTrial.apiBootId === 'string' ? { apiBootId: recordedTrial.apiBootId } : {}),
      reason: 'trial_takeover',
      result: 'stopped',
    });
  }

  // Recovered APIs allowed to complete the IPC handshake with this boot.
  const recoveredApis = new Map<string, { pid: number; processStart?: string; buildKey?: string }>();
  if (recoveryPlan.action !== 'start_new_api') {
    for (const api of liveApis) {
      if (!api.alive || !api.identityMatches || terminatedApiIds.has(api.apiBootId)) continue;
      if (api.role === 'trial' || api.role === 'draining') continue;
      const isTarget = api.apiBootId === recoveryPlan.targetApiBootId;
      const isOldActive = previous?.api?.apiBootId === api.apiBootId;
      if (!isTarget && !isOldActive) continue;
      const processStart = verifiedProcessStartByBootId.get(api.apiBootId);
      const buildKey = api.buildKey ?? (isOldActive ? previous?.api?.buildKey : undefined);
      recoveredApis.set(api.apiBootId, {
        pid: api.pid,
        ...(processStart ? { processStart } : {}),
        ...(buildKey ? { buildKey } : {}),
      });
    }
  }

  // 4. Resolve the active release: recorded (path a) or startup anchor (b).
  const resolvedRelease = await resolveActiveRelease({
    anchorDir,
    version,
    buildId: anchorBuildId,
    runtimeIdentity,
    previous,
    takeoverLiveApi,
    handoffRecovery,
    roleLayout,
  });
  const activeRelease: ActiveRelease = resolvedRelease.activeRelease;
  const supervisorBuildKey = resolvedRelease.supervisorBuildKey;
  const roleKeys = resolvedRelease.layout === 'role' ? resolvedRelease.roleKeys : null;

  removeServerStopMarker(STOP_MARKER_FILE);

  let ipcServer: IpcServer | null = null;
  let api: SpawnedApi | null = null;
  let apiSession: IpcClientSession | null = null;
  const apiSessions = new Set<IpcClientSession>();
  let apiReady = false;
  let apiExited = false;
  let apiBootId: string | null = null;
  let apiSocketRecorded: string | null = null;
  let apiSocketActual: string | null = null;
  let publicServer: http.Server | null = null;
  const statsTracker = new ApiStatsTracker();
  let protocolV2 = false;
  let draining = false;
  let stopping = false;
  let cleaningUp = false;
  let startupPhase = true;
  let runtimeGc: SupervisorRuntimeGc | null = null;
  let childExitReason: 'requested' | 'unexpected' | 'start_failed' = 'unexpected';
  let stateWritesClosed = false;
  let stateOps: Promise<void> = Promise.resolve();
  let failStartupBecauseExit: (() => void) | null = null;
  const expectedPidRef: { pid: number | null } = { pid: null };
  let lastApiStatsAt = 0;
  let heartbeatTimer: NodeJS.Timeout | null = null;
  let heartbeatBusy = false;
  let restartingApi = false;
  let apiRestartAttempts = 0;
  let pendingRestart: { bootId: string | null; reason: string } | null = null;
  let apiLaunchSeq = 0;
  let initialSecurityRun: Promise<unknown> | null = null;
  let trialProcess: SpawnedApi | null = null;
  let trialExpectedPid: number | null = null;
  let trialBootId: string | null = null;
  let trialProcessStart: string | null = null;
  let trialSocketPath: string | null = null;
  let trialStartedMs = 0;
  let trialReadyWaiter: {
    resolve: (info: { apiBootId: string; pid: number; socketPath?: string }) => void;
    reject: (error: Error) => void;
  } | null = null;
  let recoverySessionListener: ((session: IpcClientSession) => void) | null = null;
  let recoveryReplayHandler: ((session: IpcClientSession) => void) | null = null;

  function envNumber(name: string, fallback: number): number {
    const raw = process.env[name];
    if (!raw) return fallback;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
  }
  const security = new SupervisorSecurity({
    port: PORT,
    log,
    publish: (snapshot) => {
      if (apiSession && !apiSession.connection.isClosed) {
        apiSession.connection.send({ type: 'security.state', snapshot });
      }
    },
  });

  const startupExit = new Promise<never>((_, reject) => {
    failStartupBecauseExit = () =>
      reject(Object.assign(new Error('API 在启动期间退出'), { code: 'api_startup_exited' }));
  });
  startupExit.catch(() => undefined);

  const base: ServerJsonBase = {
    port: PORT,
    host: HOST,
    startedAt,
    owner,
    logFile: LOG_FILE,
    ...(processStart ? { processStart } : {}),
  };

  // Recovery table: the plan was computed from the identity-verified live set
  // and its cleanup has been confirmed; recovered actions keep the same API
  // process, while intermediate states never become held directly.
  const recoveryLease: WriteLease = recoveryPlan.lease ?? initialWriteLease();
  let initialApi: SupervisorApiRecord | null = null;
  if (recoveryPlan.action !== 'start_new_api' && targetApi) {
    if (recoveryPlan.action === 'resume_granted' && previous?.api && previous.api.apiBootId !== targetApi.apiBootId) {
      initialApi = { ...previous.api, state: 'ready' };
    } else {
      const rec = previous?.api && previous.api.apiBootId === targetApi.apiBootId ? previous.api : null;
      const start = rec?.processStart ?? verifiedProcessStartByBootId.get(targetApi.apiBootId);
      const sock = rec?.socketPath ?? previous?.apiSocketPath ?? undefined;
      initialApi = {
        apiBootId: targetApi.apiBootId,
        pid: targetApi.pid,
        buildKey: targetApi.buildKey ?? rec?.buildKey ?? previous?.writeLease?.holder?.buildKey ?? 'recovered',
        state: 'ready',
        rollbackTarget: carriedRollbackTarget,
        startedAt: rec?.startedAt ?? new Date().toISOString(),
        ...(start ? { processStart: start } : {}),
        ...(sock ? { socketPath: sock } : {}),
      };
    }
  }

  let state: SupervisorState = {
    version: 1,
    owner: {
      pid: process.pid,
      bootId: BOOT_ID,
      startedAt,
      ...(processStart ? { processStart } : {}),
    },
    supervisorBuildKey,
    activeRelease,
    api: initialApi,
    runners: previous?.runners ?? [],
    nextGeneration,
    writeLease: recoveryLease,
    attempt: previous?.attempt ?? null,
    trial: settledTrial,
    handoff: { state: 'stable' },
    lastRollback: null,
    ipcSocketPath: '',
    apiSocketPath: initialApi?.socketPath ?? null,
    outboxPendingReplay: previous?.outboxPendingReplay ?? [],
    activeExports: previous?.activeExports ?? [],
    activeExportsVersion: previous?.activeExportsVersion ?? 0,
    activeExportsUnknown: previous?.activeExportsUnknown ?? false,
  };

  function currentRuntime(): ServerRuntime {
    return serverRuntimeFromState(state, base);
  }

  function currentApiBuildKey(): string {
    return roleKeys?.apiBuildKey ?? state.api?.buildKey ?? supervisorBuildKey;
  }

  function queueStateWrite(): Promise<void> {
    if (stateWritesClosed) return Promise.resolve();
    const snapshot = state;
    stateOps = stateOps
      .then(async () => {
        if (stateWritesClosed) return;
        await writeSupervisorState(STATE_DIR, snapshot);
      })
      .catch((error: unknown) => {
        const code = (error as NodeJS.ErrnoException | undefined)?.code ?? 'state_write_failed';
        try {
          log.warn('supervisor_state_write_failed', { code });
        } catch {
          /* ignore */
        }
      });
    return stateOps;
  }

  function writeStopMarker(reason: StopMarkerReason): void {
    writeStopMarkerSafely(
      STOP_MARKER_FILE,
      {
        version: 1,
        pid: process.pid,
        bootId: BOOT_ID,
        ...(processStart ? { processStart } : {}),
        startedAt,
        requestedAt: new Date().toISOString(),
        reason,
      },
      log,
    );
  }

  function logApiUnresponsive(reason: string, result: string): void {
    log.logAlways('warn', 'api_unresponsive', {
      ...(apiBootId ? { apiBootId } : {}),
      ...(api ? { pid: api.pid } : {}),
      reason,
      result,
    });
  }

  function logApiKilled(reason: string, result: string): void {
    log.logAlways('warn', 'api_killed', {
      ...(apiBootId ? { apiBootId } : {}),
      ...(api ? { pid: api.pid } : {}),
      reason,
      result,
    });
  }

  function sendToHolder(holder: WriteLeaseHolder, message: Record<string, unknown>): boolean {
    if (
      apiSession &&
      !apiSession.connection.isClosed &&
      apiSession.hello.bootId === holder.apiBootId &&
      apiSession.hello.pid === holder.pid
    ) {
      return apiSession.connection.send(message);
    }
    for (const session of apiSessions) {
      if (session.connection.isClosed) continue;
      if (session.hello.bootId !== holder.apiBootId) continue;
      return session.connection.send(message);
    }
    return false;
  }

  const leaseManager = new WriteLeaseManager({
    initialLease: state.writeLease,
    persist: async (lease) => {
      if (stateWritesClosed) return;
      state = { ...state, writeLease: lease };
      await queueStateWrite();
      await stateOps;
      // supervisor.json is authoritative; reconcile server.json after it.
      await reconcileServerJson(STATE_DIR, state, base).catch(() => undefined);
    },
    push: (message: WriteLeasePush) => {
      for (const session of apiSessions) {
        if (!session.connection.isClosed) session.connection.send(message);
      }
    },
    sendCommand: (holder, message) => sendToHolder(holder, message),
    log: (event, detail) => {
      log.logAlways('info', event, detail);
    },
    onTimeout: (kind, holder, epoch) => {
      void handleLeaseTimeout(kind, holder, epoch);
    },
  });

  let leaseTimeoutBusy = false;
  async function handleLeaseTimeout(
    kind: 'activate' | 'release',
    holder: WriteLeaseHolder,
    epoch: number,
  ): Promise<void> {
    if (stopping || cleaningUp || leaseTimeoutBusy) return;
    leaseTimeoutBusy = true;
    try {
      log.logAlways('warn', 'api_write_lease', {
        action: 'timeout',
        kind,
        epoch,
        apiBootId: holder.apiBootId,
        apiPid: holder.pid,
        holder: { apiBootId: holder.apiBootId, pid: holder.pid, buildKey: holder.buildKey },
        reason: kind === 'activate' ? 'activate_timeout' : 'release_timeout',
        result: 'timeout',
      });
      // Confirm the pending/old holder no longer writes by terminating the
      // verified API process before freeing/recovering the lease. Never
      // advance the lease (and thus never grant a new API) until exit is
      // confirmed.
      let confirmed = false;
      if (api && apiBootId === holder.apiBootId && !apiExited) {
        confirmed = await terminateApi('api', kind === 'activate' ? 'start_failed' : 'requested');
      } else {
        const record = state.api && state.api.apiBootId === holder.apiBootId ? state.api : null;
        const verified = await verifyRoleProcess(
          { pid: holder.pid, ...(record?.processStart ? { processStart: record.processStart } : {}) },
          'api',
        );
        if (verified.status === 'dead') {
          confirmed = true;
        } else if (verified.status === 'match') {
          const result = await terminateVerifiedProcess(holder.pid, {
            apiBootId: holder.apiBootId,
            reason: kind === 'activate' ? 'activate_timeout' : 'release_timeout',
            waitMs: 0,
            termMs: envNumber('HERMIT_API_TERM_TIMEOUT_MS', 2_000),
            killMs: 1_000,
            log,
          });
          confirmed = result.exited;
        } else {
          log.logAlways('warn', 'api_residual_cleanup', {
            apiBootId: holder.apiBootId,
            pid: holder.pid,
            reason: verified.status === 'mismatch' ? verified.reason : verified.status,
            result: 'skipped',
          });
        }
      }
      if (!confirmed) {
        log.logAlways('warn', 'api_kill_unconfirmed', {
          apiBootId: holder.apiBootId,
          pid: holder.pid,
          reason: kind === 'activate' ? 'activate_timeout' : 'release_timeout',
          result: 'failed',
        });
        return;
      }
      if (kind === 'activate') {
        await leaseManager.abandonGrant({ apiBootId: holder.apiBootId, writeEpoch: epoch }, 'activate_timeout');
      } else {
        await leaseManager.revokeHolder(holder.apiBootId, 'release_timeout');
      }
    } finally {
      leaseTimeoutBusy = false;
    }
  }

  function parseControlIdentity(
    session: IpcClientSession,
    params: Record<string, unknown>,
  ): { ok: true; apiBootId: string; writeEpoch: number } | { ok: false; reason: string } {
    const apiBootId = params.apiBootId;
    const writeEpoch = params.writeEpoch;
    if (typeof apiBootId !== 'string' || !apiBootId) return { ok: false, reason: 'ipc_bad_params' };
    if (typeof writeEpoch !== 'number' || !Number.isInteger(writeEpoch) || writeEpoch < 0) {
      return { ok: false, reason: 'ipc_bad_params' };
    }
    if (apiBootId !== session.hello.bootId) return { ok: false, reason: 'not_holder' };
    return { ok: true, apiBootId, writeEpoch };
  }

  function logLeaseDenied(
    session: IpcClientSession,
    method: string,
    apiBootId: string | null,
    reason: FenceDeniedReason | string,
  ): void {
    const lease = leaseManager.current;
    log.logAlways('info', 'api_write_lease', {
      action: 'denied',
      method,
      epoch: lease.epoch,
      state: lease.state,
      apiBootId: apiBootId ?? null,
      apiPid: lease.holder?.pid ?? null,
      holder: lease.holder
        ? { apiBootId: lease.holder.apiBootId, pid: lease.holder.pid, buildKey: lease.holder.buildKey }
        : { apiBootId: null },
      ...(apiBootId ? { request: { apiBootId } } : {}),
      connectionId: session.connectionId,
      reason,
      result: 'denied',
    });
  }

  function rejectIpc(
    session: IpcClientSession,
    request: IpcRequest,
    code: string,
    message: string,
    reason = code,
  ): void {
    sendIpcError(session.connection, request.id, code, message);
    log.logAlways('warn', 'ipc_request_rejected', {
      role: session.hello.role,
      connectionId: session.connectionId,
      requestId: request.id,
      method: request.method,
      reason,
      result: 'rejected',
    });
  }

  async function handleApiRequest(session: IpcClientSession, request: IpcRequest): Promise<void> {
    const method = request.method;
    if (method === 'audit.record') {
      handleAuditRecordRequest(session, request);
      return;
    }
    if (method === 'security.refresh' || method === 'security.remoteStatus') {
      void security
        .handleRequest(method, request.params)
        .then((result) => sendIpcResult(session.connection, request.id, result))
        .catch((error: unknown) => {
          const code = (error as NodeJS.ErrnoException | undefined)?.code ?? 'ipc_internal_error';
          sendIpcError(session.connection, request.id, code, error instanceof Error ? error.message : code);
          log.logAlways('warn', 'ipc_request_rejected', {
            role: session.hello.role,
            connectionId: session.connectionId,
            requestId: request.id,
            method,
            reason: code,
            result: 'rejected',
          });
        });
      return;
    }
    const params = isRecord(request.params) ? request.params : {};
    if (method === 'api.startTrial' || method === 'api.stopTrial') {
      const identity = parseControlIdentity(session, params);
      if (!identity.ok) {
        logLeaseDenied(
          session,
          method,
          session.hello.bootId,
          identity.reason === 'ipc_bad_params' ? 'not_holder' : identity.reason,
        );
        rejectIpc(
          session,
          request,
          'write_lease_stale',
          identity.reason === 'ipc_bad_params' ? 'not_holder' : identity.reason,
          identity.reason,
        );
        return;
      }
      const fence = fenceHolderControlRequest(leaseManager.current, {
        apiBootId: identity.apiBootId,
        writeEpoch: identity.writeEpoch,
      });
      if (!fence.ok) {
        logLeaseDenied(session, method, identity.apiBootId, fence.reason);
        rejectIpc(session, request, 'write_lease_stale', fence.reason, fence.reason);
        return;
      }
      try {
        const result = method === 'api.startTrial' ? await startTrialApi(params) : await stopTrialApi();
        sendIpcResult(session.connection, request.id, result);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code ?? 'api_trial_failed';
        sendIpcError(session.connection, request.id, code, error instanceof Error ? error.message : code);
        log.logAlways('warn', 'ipc_request_rejected', {
          role: session.hello.role,
          connectionId: session.connectionId,
          requestId: request.id,
          method,
          reason: code,
          result: 'rejected',
        });
      }
      return;
    }
    if (session.hello.apiMode === 'trial') {
      logLeaseDenied(session, method, session.hello.bootId, 'not_holder');
      rejectIpc(session, request, 'write_lease_stale', 'not_holder', 'not_holder');
      return;
    }
    if (method === 'runner.handoff.ack') {
      const identity = parseControlIdentity(session, params);
      if (!identity.ok) {
        logLeaseDenied(
          session,
          method,
          session.hello.bootId,
          identity.reason === 'ipc_bad_params' ? 'not_holder' : identity.reason,
        );
        if (identity.reason === 'ipc_bad_params')
          rejectIpc(session, request, 'ipc_bad_params', 'not_holder', 'not_holder');
        else rejectIpc(session, request, 'write_lease_stale', identity.reason, identity.reason);
        return;
      }
      const fence = fenceHolderControlRequest(leaseManager.current, {
        apiBootId: identity.apiBootId,
        writeEpoch: identity.writeEpoch,
      });
      if (!fence.ok) {
        logLeaseDenied(session, method, identity.apiBootId, fence.reason);
        rejectIpc(session, request, 'write_lease_stale', fence.reason, fence.reason);
        return;
      }
      log.logAlways('info', 'api_handoff_ack', {
        apiBootId: session.hello.bootId,
        pid: session.hello.pid,
        epoch: identity.writeEpoch,
        result: 'accepted',
      });
      sendIpcResult(session.connection, request.id, { ok: true, accepted: true });
      return;
    }
    if (method === 'api.activateWriter') {
      const failGrant = async (identity: { apiBootId: string }, reason: string): Promise<void> => {
        const current = leaseManager.current;
        if (current.state !== 'granted' || current.holder?.apiBootId !== identity.apiBootId) return;
        const abandoned = await leaseManager.abandonGrant(
          { apiBootId: identity.apiBootId, writeEpoch: current.epoch },
          reason.slice(0, 64),
        );
        if (abandoned.ok && api && !apiExited) {
          void terminateApi('api', 'start_failed');
        }
      };
      if (params.ok === false) {
        const identity = parseControlIdentity(session, params);
        if (!identity.ok) {
          rejectIpc(session, request, 'ipc_bad_params', identity.reason);
          return;
        }
        const reason = typeof params.reason === 'string' ? params.reason.slice(0, 64) : 'activate_failed';
        await failGrant(identity, reason);
        sendIpcResult(session.connection, request.id, { ok: true });
        return;
      }
      const identity = parseControlIdentity(session, params);
      if (!identity.ok) {
        if (identity.reason === 'ipc_bad_params') rejectIpc(session, request, 'ipc_bad_params', 'ipc_bad_params');
        else {
          logLeaseDenied(session, method, session.hello.bootId, identity.reason);
          rejectIpc(session, request, 'write_lease_stale', identity.reason, identity.reason);
        }
        return;
      }
      if (typeof params.epoch === 'number' && params.epoch !== identity.writeEpoch) {
        logLeaseDenied(session, method, identity.apiBootId, 'stale_epoch');
        if (leaseManager.current.state === 'granted' && leaseManager.current.holder?.apiBootId === identity.apiBootId) {
          await failGrant(identity, 'epoch_mismatch');
        }
        rejectIpc(session, request, 'write_lease_stale', 'stale_epoch', 'stale_epoch');
        return;
      }
      const beforeActivate = leaseManager.current;
      if (
        beforeActivate.state === 'granted' &&
        beforeActivate.holder?.apiBootId === identity.apiBootId &&
        identity.writeEpoch !== beforeActivate.epoch
      ) {
        logLeaseDenied(session, method, identity.apiBootId, 'stale_epoch');
        await failGrant(identity, 'epoch_mismatch');
        rejectIpc(session, request, 'write_lease_stale', 'stale_epoch', 'stale_epoch');
        return;
      }
      const heldEpoch = leaseManager.current.state === 'granted' ? leaseManager.current.epoch : null;
      const result: LeaseCommandResult = await leaseManager.activateWriter({
        apiBootId: identity.apiBootId,
        writeEpoch: identity.writeEpoch,
      });
      if (result.ok) {
        sendIpcResult(session.connection, request.id, { ok: true, lease: result.lease });
      } else {
        if (heldEpoch !== null && result.reason === 'stale_epoch') {
          await failGrant(identity, 'epoch_mismatch');
        }
        rejectIpc(session, request, 'write_lease_stale', result.reason, result.reason);
      }
      return;
    }
    if (method === 'api.releaseWrite') {
      const identity = parseControlIdentity(session, params);
      if (!identity.ok) {
        // Duplicate release after free may arrive with stale epoch and no
        // identity match; let the manager decide idempotency when possible.
        if (typeof params.apiBootId === 'string' && typeof params.writeEpoch === 'number') {
          const result = await leaseManager.releaseWriter({
            apiBootId: params.apiBootId,
            writeEpoch: params.writeEpoch,
          });
          if (result.ok) {
            sendIpcResult(session.connection, request.id, { ok: true, lease: result.lease });
          } else {
            logLeaseDenied(session, method, String(params.apiBootId), result.reason);
            rejectIpc(session, request, 'write_lease_stale', result.reason, result.reason);
          }
          return;
        }
        logLeaseDenied(session, method, session.hello.bootId, identity.reason);
        rejectIpc(session, request, 'write_lease_stale', identity.reason, identity.reason);
        return;
      }
      const result = await leaseManager.releaseWriter({
        apiBootId: identity.apiBootId,
        writeEpoch: identity.writeEpoch,
      });
      if (result.ok) sendIpcResult(session.connection, request.id, { ok: true, lease: result.lease });
      else rejectIpc(session, request, 'write_lease_stale', result.reason, result.reason);
      return;
    }
    // Holder-only control-plane requests (P2a pre-wires fencing for Runner
    // edges even though no Runner is enabled yet).
    const holderMethods = new Set([
      'runner.ensure',
      'runner.drain',
      'runner.shutdown',
      'interrupted.ack',
      'outbox.drained',
    ]);
    if (holderMethods.has(method) || method.startsWith('runner.')) {
      const identity = parseControlIdentity(session, params);
      if (!identity.ok) {
        logLeaseDenied(
          session,
          method,
          session.hello.bootId,
          identity.reason === 'ipc_bad_params' ? 'not_holder' : identity.reason,
        );
        rejectIpc(
          session,
          request,
          'write_lease_stale',
          identity.reason === 'ipc_bad_params' ? 'not_holder' : identity.reason,
          identity.reason,
        );
        return;
      }
      const fence = fenceHolderControlRequest(leaseManager.current, {
        apiBootId: identity.apiBootId,
        writeEpoch: identity.writeEpoch,
      });
      if (!fence.ok) {
        logLeaseDenied(session, method, identity.apiBootId, fence.reason);
        rejectIpc(session, request, 'write_lease_stale', fence.reason, fence.reason);
        return;
      }
      const reason =
        method === 'runner.ensure' || method === 'runner.drain' || method === 'runner.shutdown'
          ? 'runner_role_not_enabled'
          : 'rpc_capability_unsupported';
      rejectIpc(session, request, reason, reason, reason);
      return;
    }
    rejectIpc(session, request, 'ipc_unknown_method', '未知的内部方法', 'ipc_unknown_method');
  }

  /**
   * `audit.record` is the supervised API's only path into `audit.log`: the
   * Supervisor validates the event and writes the line itself. Invalid
   * payloads are rejected without logging their contents.
   */
  function handleAuditRecordRequest(session: IpcClientSession, request: IpcRequest): void {
    const reject = (reason: string, code = reason): void => {
      sendIpcError(session.connection, request.id, code, reason);
      log.logAlways('warn', 'ipc_request_rejected', {
        role: session.hello.role,
        connectionId: session.connectionId,
        requestId: request.id,
        method: 'audit.record',
        reason,
        result: 'rejected',
      });
    };
    const params = request.params;
    if (!isRecord(params)) {
      reject('ipc_bad_params');
      return;
    }
    if (session.hello.apiMode === 'trial') {
      logLeaseDenied(session, 'audit.record', session.hello.bootId, 'not_holder');
      reject('not_holder', 'write_lease_stale');
      return;
    }
    const lease = leaseManager.current;
    const hasIdentity = params.apiBootId !== undefined || params.writeEpoch !== undefined;
    if (hasIdentity) {
      const requestId = params.apiBootId;
      const requestEpoch = params.writeEpoch;
      let reason: FenceDeniedReason | 'ipc_bad_params' | null = null;
      if (typeof requestId !== 'string' || requestId !== session.hello.bootId) reason = 'not_holder';
      else if (typeof requestEpoch !== 'number' || !Number.isInteger(requestEpoch)) reason = 'ipc_bad_params';
      else if (requestEpoch !== lease.epoch) reason = 'stale_epoch';
      else if (lease.holder === null || lease.holder.apiBootId !== requestId) reason = 'not_holder';
      else if (lease.state === 'granted') reason = 'not_activated';
      else if (lease.state === 'free') reason = 'not_holder';
      if (reason !== null) {
        if (reason === 'ipc_bad_params') reject('ipc_bad_params');
        else {
          logLeaseDenied(session, 'audit.record', String(requestId ?? ''), reason);
          reject(reason, 'write_lease_stale');
        }
        return;
      }
    } else if (
      lease.state === 'free' ||
      lease.state === 'granted' ||
      lease.holder?.apiBootId !== session.hello.bootId
    ) {
      // Missing identity on a supervised lease still requires the current holder.
      const reason: FenceDeniedReason = lease.state === 'granted' ? 'not_activated' : 'not_holder';
      logLeaseDenied(session, 'audit.record', session.hello.bootId, reason);
      reject(reason, 'write_lease_stale');
      return;
    }
    const event = params.event;
    if (typeof event !== 'string' || !/^[A-Za-z0-9_.:-]{1,80}$/.test(event)) {
      reject('ipc_bad_params');
      return;
    }
    const detail = params.detail === undefined ? {} : params.detail;
    if (!isRecord(detail)) {
      reject('ipc_bad_params');
      return;
    }
    try {
      if (Buffer.byteLength(JSON.stringify(detail)) > 64 * 1024) {
        reject('ipc_bad_params');
        return;
      }
      audit(event, detail);
    } catch {
      reject('ipc_bad_params');
      return;
    }
    sendIpcResult(session.connection, request.id, { ok: true });
  }

  async function terminateApi(reason: StopMarkerReason, exitReason: 'requested' | 'start_failed'): Promise<boolean> {
    childExitReason = exitReason;
    if (!api) {
      // Recovered API without a child handle: verify identity and confirm exit.
      const record = state.api;
      if (!record || record.pid <= 0) return true;
      const verified = await verifyRoleProcess(
        { pid: record.pid, ...(record.processStart ? { processStart: record.processStart } : {}) },
        'api',
      );
      if (verified.status === 'dead') return true;
      if (verified.status !== 'match') {
        log.logAlways('warn', 'api_residual_cleanup', {
          apiBootId: record.apiBootId,
          pid: record.pid,
          reason: verified.status === 'mismatch' ? verified.reason : verified.status,
          result: 'skipped',
        });
        return false;
      }
      const result = await terminateVerifiedProcess(record.pid, {
        apiBootId: record.apiBootId,
        reason,
        waitMs: 0,
        termMs: envNumber('HERMIT_API_TERM_TIMEOUT_MS', 2_000),
        killMs: 1_000,
        log,
      });
      if (!result.exited) {
        log.logAlways('warn', 'api_kill_unconfirmed', {
          apiBootId: record.apiBootId,
          pid: record.pid,
          reason,
          result: 'failed',
        });
        return false;
      }
      apiReady = false;
      if (state.api) {
        state = { ...state, api: { ...state.api, state: 'stopped' } };
        await queueStateWrite();
      }
      return true;
    }
    if (apiExited) return true;
    if (apiSession && apiReady) {
      apiSession.connection.send({ type: 'api.shutdown', reason });
      const exited = await waitChildExit(api.child, 8_000, () => apiExited);
      if (exited) return true;
      logApiUnresponsive(reason, 'unresponsive');
    }
    try {
      api.child.kill('SIGTERM');
    } catch {
      /* already gone */
    }
    const exited = await waitChildExit(api.child, 2_000, () => apiExited);
    if (exited) return true;
    logApiKilled(reason, 'killed');
    try {
      api.child.kill('SIGKILL');
    } catch {
      /* already gone */
    }
    const confirmed = await waitChildExit(api.child, 2_000, () => apiExited);
    if (!confirmed) {
      log.logAlways('warn', 'api_kill_unconfirmed', {
        ...(apiBootId ? { apiBootId } : {}),
        pid: api.pid,
        reason,
        result: 'failed',
      });
    }
    return confirmed;
  }

  interface CleanupOptions {
    writeMarker: StopMarkerReason | null;
    reason: string;
    exitCode: number;
    restorePreviousState: boolean;
    /** Normal stops and failed-start cleanup release our gc.lock; abnormal exits keep it. */
    releaseGcLock: boolean;
  }

  async function cleanupResources(options: CleanupOptions): Promise<void> {
    if (cleaningUp) return;
    cleaningUp = true;
    draining = true;
    if (runtimeGc) {
      const currentRuntimeGc = runtimeGc;
      runtimeGc = null;
      await currentRuntimeGc.stop(2_000).catch(() => undefined);
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    pendingRestart = null;
    await stopTrialApi().catch(() => undefined);
    const currentHolder = leaseManager.current.holder;
    if (currentHolder) {
      await leaseManager.revokeHolder(currentHolder.apiBootId, options.reason).catch(() => undefined);
    }
    stateWritesClosed = true;
    await stateOps.catch(() => undefined);
    security.stop();

    await closePublicServer(publicServer);

    if (options.writeMarker) writeStopMarker(options.writeMarker);

    try {
      releaseInstance();
      releaseInstanceLock();
    } catch {
      /* best effort */
    }
    if (ipcServer) {
      try {
        await ipcServer.close();
      } catch {
        /* best effort */
      }
    }
    if (apiSocketActual) await cleanupStaleIpcSocket(apiSocketActual).catch(() => false);
    await removeIpcKey(STATE_DIR, BOOT_ID).catch(() => undefined);
    if (options.restorePreviousState) {
      // A failed startup must not destroy a valid previous state file; only
      // remove a file this boot created (no valid previous record).
      if (hadValidPrevious && previous) {
        await writeSupervisorState(STATE_DIR, previous).catch(() => undefined);
      } else {
        await removeSupervisorStateFile(STATE_DIR).catch(() => undefined);
      }
    }
    if (gcLock) {
      if (options.releaseGcLock) await gcLock.release(options.reason);
      else gcLock.stopRetrying();
    }

    log.logAlways('info', 'supervisor_stopped', {
      reason: options.reason,
      exitCode: options.exitCode,
      pid: process.pid,
      bootId: BOOT_ID,
      buildKey: supervisorBuildKey,
      supervisorBuildKey,
      releaseBuildKey: activeRelease.releaseBuildKey,
      apiBuildKey: currentApiBuildKey(),
      result: options.exitCode === 0 ? 'stopped' : 'failed',
      port: PORT,
      ...(api ? { apiPid: api.pid } : {}),
    });
    await flushLogs();
    process.exit(options.exitCode);
  }

  function trialFailure(code: string, message: string): NodeJS.ErrnoException {
    return Object.assign(new Error(message), { code });
  }

  async function startTrialApi(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (trialProcess && trialExpectedPid !== null) {
      throw trialFailure('api_trial_in_progress', '试运行 API 尚未结束');
    }
    if (!ipcServer || stopping || cleaningUp) {
      throw trialFailure('api_trial_unavailable', 'Supervisor 不可用');
    }
    const attemptId =
      typeof params.attemptId === 'string' && params.attemptId
        ? params.attemptId.slice(0, 80)
        : `trial-${Date.now().toString(36)}`;
    const targetApiBuildKey =
      typeof params.targetApiBuildKey === 'string' && params.targetApiBuildKey
        ? params.targetApiBuildKey
        : (state.api?.buildKey ?? activeRelease.releaseBuildKey ?? supervisorBuildKey);
    const startedAt = new Date().toISOString();
    trialStartedMs = Date.now();
    const record: Record<string, unknown> = {
      attemptId,
      targetApiBuildKey,
      state: 'starting',
      startedAt,
      pid: 0,
    };
    state = { ...state, trial: record };
    await queueStateWrite();
    log.logAlways('info', 'api_trial_started', {
      attemptId,
      targetApiBuildKey,
      result: 'started',
    });

    const spawned = spawnApiWorker({
      anchorDir,
      releaseDir: activeRelease.apiDir,
      stateDir: STATE_DIR,
      dataDir: DATA_DIR,
      port: PORT,
      host: HOST,
      ipcSocketPath: ipcServer.actualPath,
      supervisorBootId: BOOT_ID,
      mode: 'trial',
      roleKeys: roleKeys ?? undefined,
    });
    trialProcess = spawned;
    trialExpectedPid = spawned.pid;
    trialBootId = null;
    trialProcessStart = null;
    trialSocketPath = null;
    record.pid = spawned.pid;
    state = { ...state, trial: { ...record } };
    void queueStateWrite();
    spawned.onError((error) => {
      log.logAlways('warn', 'api_trial_failed', {
        attemptId,
        targetApiBuildKey,
        apiPid: spawned.pid,
        reason: (error as NodeJS.ErrnoException).code ?? 'spawn_error',
        result: 'failed',
      });
    });

    let rejectExit: ((error: Error) => void) | null = null;
    const exitPromise = new Promise<never>((_, reject) => {
      rejectExit = reject;
    });
    exitPromise.catch(() => undefined);
    spawned.child.once('exit', (code, signal) => {
      if (trialProcess !== spawned) return;
      const bootId = trialBootId;
      const current = state.trial;
      const wasReady = current?.state === 'ready';
      const durationMs = Date.now() - trialStartedMs;
      log.logAlways(wasReady ? 'info' : 'warn', 'api_exited', {
        pid: spawned.pid,
        apiPid: spawned.pid,
        ...(bootId ? { apiBootId: bootId } : {}),
        role: 'api',
        code,
        signal,
        exitCode: code,
        reason: 'trial_exited',
        result: wasReady ? 'exited' : 'failed',
      });
      if (!wasReady) {
        log.logAlways('warn', 'api_trial_failed', {
          attemptId,
          targetApiBuildKey,
          apiPid: spawned.pid,
          ...(bootId ? { apiBootId: bootId } : {}),
          result: 'failed',
          reason: 'exited',
          durationMs,
        });
      }
      if (state.trial && trialProcess === spawned) {
        state = {
          ...state,
          trial: {
            ...state.trial,
            state: wasReady ? 'stopped' : 'failed',
            endedAt: new Date().toISOString(),
            ...(code !== null ? { exitCode: code } : {}),
            ...(signal ? { signal } : {}),
          },
        };
        void queueStateWrite();
      }
      if (trialSocketPath) {
        void cleanupStaleIpcSocket(trialSocketPath).catch(() => false);
      }
      trialProcess = null;
      trialExpectedPid = null;
      trialBootId = null;
      trialProcessStart = null;
      trialSocketPath = null;
      rejectExit?.(trialFailure('api_trial_exited', '试运行 API 已退出'));
    });

    const readyTimeoutMs = envNumber('HERMIT_API_TRIAL_READY_TIMEOUT_MS', 30_000);
    let timer: NodeJS.Timeout | null = null;
    try {
      const info = await Promise.race([
        new Promise<{ apiBootId: string; pid: number; socketPath?: string }>((resolve, reject) => {
          trialReadyWaiter = { resolve, reject };
          timer = setTimeout(() => {
            reject(trialFailure('api_trial_ready_timeout', '等待试运行 API 就绪超时'));
          }, readyTimeoutMs);
          timer.unref?.();
        }),
        exitPromise,
      ]);
      if (timer) clearTimeout(timer);
      trialReadyWaiter = null;
      const durationMs = Date.now() - trialStartedMs;
      if (state.trial && trialProcess === spawned) {
        state = {
          ...state,
          trial: {
            ...state.trial,
            apiBootId: info.apiBootId,
            pid: info.pid,
            ...(info.socketPath ? { socketPath: info.socketPath } : {}),
            ...(trialProcessStart ? { processStart: trialProcessStart } : {}),
            state: 'ready',
            readyAt: new Date().toISOString(),
          },
        };
        await queueStateWrite();
      }
      log.logAlways('info', 'api_trial_ready', {
        attemptId,
        targetApiBuildKey,
        apiPid: info.pid,
        apiBootId: info.apiBootId,
        result: 'ready',
        durationMs,
      });
      return {
        ok: true,
        attemptId,
        targetApiBuildKey,
        apiBootId: info.apiBootId,
        pid: info.pid,
        ...(info.socketPath ? { socketPath: info.socketPath } : {}),
      };
    } catch (error) {
      if (timer) clearTimeout(timer);
      trialReadyWaiter = null;
      const code = (error as NodeJS.ErrnoException | undefined)?.code ?? 'api_trial_failed';
      const durationMs = Date.now() - trialStartedMs;
      log.logAlways('warn', 'api_trial_failed', {
        attemptId,
        targetApiBuildKey,
        apiPid: spawned.pid,
        ...(trialBootId ? { apiBootId: trialBootId } : {}),
        result: 'failed',
        reason: code,
        durationMs,
      });
      const verified = await verifyRoleProcess(
        { pid: spawned.pid, ...(trialProcessStart ? { processStart: trialProcessStart } : {}) },
        'api',
      );
      if (verified.status === 'match') {
        await terminateVerifiedProcess(spawned.pid, {
          ...(trialBootId ? { apiBootId: trialBootId } : {}),
          reason: 'trial_start_failed',
          waitMs: 0,
          termMs: envNumber('HERMIT_API_TERM_TIMEOUT_MS', 2_000),
          killMs: 1_000,
          log,
        });
      }
      if (trialSocketPath) await cleanupStaleIpcSocket(trialSocketPath).catch(() => false);
      if (state.trial) {
        state = {
          ...state,
          trial: {
            ...state.trial,
            state: 'failed',
            endedAt: new Date().toISOString(),
            reason: code,
          },
        };
        void queueStateWrite();
      }
      if (trialProcess === spawned) {
        trialProcess = null;
        trialExpectedPid = null;
        trialBootId = null;
        trialProcessStart = null;
        trialSocketPath = null;
      }
      throw trialFailure(code, error instanceof Error ? error.message : code);
    }
  }

  async function stopTrialApi(): Promise<Record<string, unknown>> {
    const spawned = trialProcess;
    if (!spawned || trialExpectedPid === null) return { ok: true, stopped: false };
    const pid = spawned.pid;
    const bootId = trialBootId;
    const verified = await verifyRoleProcess(
      { pid, ...(trialProcessStart ? { processStart: trialProcessStart } : {}) },
      'api',
    );
    if (verified.status === 'match') {
      await terminateVerifiedProcess(pid, {
        ...(bootId ? { apiBootId: bootId } : {}),
        reason: 'trial_stop',
        waitMs: 0,
        termMs: envNumber('HERMIT_API_TERM_TIMEOUT_MS', 2_000),
        killMs: 1_000,
        log,
      });
    } else {
      log.logAlways('warn', 'api_residual_cleanup', {
        ...(bootId ? { apiBootId: bootId } : {}),
        pid,
        reason: verified.status === 'mismatch' ? verified.reason : verified.status,
        result: 'skipped',
      });
    }
    if (trialSocketPath) await cleanupStaleIpcSocket(trialSocketPath).catch(() => false);
    if (state.trial && trialProcess === spawned) {
      state = {
        ...state,
        trial: { ...state.trial, state: 'stopped', endedAt: new Date().toISOString() },
      };
      await queueStateWrite();
    }
    if (trialProcess === spawned) {
      trialProcess = null;
      trialExpectedPid = null;
      trialBootId = null;
      trialProcessStart = null;
      trialSocketPath = null;
    }
    return { ok: true, stopped: verified.status === 'match' || verified.status === 'dead' };
  }

  function requestApiRestart(bootId: string | null, reason: string): void {
    if (stopping || cleaningUp) return;
    pendingRestart = { bootId, reason };
    if (!restartingApi) void runApiRestartLoop();
  }

  async function runApiRestartLoop(): Promise<void> {
    if (restartingApi) return;
    restartingApi = true;
    try {
      while (pendingRestart && !stopping && !cleaningUp) {
        const { bootId: failedBootId, reason } = pendingRestart;
        pendingRestart = null;
        apiReady = false;
        // Confirm the old API exited before revoking/freeing the lease; a
        // failed termination keeps the holder fenced and retries later.
        let terminateConfirmed = true;
        if (api && !apiExited) {
          terminateConfirmed = await terminateApi('api', 'start_failed');
        }
        if (!terminateConfirmed) {
          log.logAlways('warn', 'api_kill_unconfirmed', {
            ...(failedBootId ? { apiBootId: failedBootId } : {}),
            reason: 'api_restart_terminate_unconfirmed',
            result: 'failed',
          });
          pendingRestart = { bootId: failedBootId, reason: 'terminate_unconfirmed' };
          await new Promise((resolve) => setTimeout(resolve, 500));
          continue;
        }
        if (failedBootId) {
          await leaseManager.revokeHolder(failedBootId, 'api_exited').catch(() => undefined);
        }
        if (apiSocketActual) {
          await cleanupStaleIpcSocket(apiSocketActual).catch(() => false);
        }
        if (stopping || cleaningUp) return;
        if (state.api) {
          state = { ...state, api: { ...state.api, state: 'stopped' } };
          await queueStateWrite();
        }
        const maxRestarts = envNumber('HERMIT_API_MAX_RESTARTS', 5);
        if (apiRestartAttempts >= maxRestarts) {
          log.logAlways('warn', 'api_restart_failed', {
            attempts: apiRestartAttempts,
            reason,
            result: 'failed',
          });
          stopping = true;
          draining = true;
          await cleanupResources({
            writeMarker: null,
            reason: 'api_restart_failed',
            exitCode: 1,
            restorePreviousState: false,
            releaseGcLock: false,
          });
          return;
        }
        apiRestartAttempts += 1;
        const attempt = apiRestartAttempts;
        const delay = Math.min(2_000, 200 * attempt);
        await new Promise((resolve) => setTimeout(resolve, delay));
        if (stopping || cleaningUp) return;
        try {
          await startApiWorker(false);
          apiRestartAttempts = 0;
          log.logAlways('info', 'api_restarted', {
            ...(apiBootId ? { apiBootId } : {}),
            ...(api ? { pid: api.pid, apiPid: api.pid } : {}),
            attempt,
            reason,
            result: 'started',
          });
        } catch (error) {
          if (stopping || cleaningUp) return;
          const code = (error as NodeJS.ErrnoException | undefined)?.code ?? 'api_restart_failed';
          log.logAlways('warn', 'api_start_failed', {
            attempt,
            reason: code,
            result: 'failed',
          });
          if (api && !apiExited) {
            await terminateApi('api', 'start_failed');
          }
          pendingRestart = pendingRestart ?? { bootId: apiBootId, reason: code };
        }
      }
    } finally {
      restartingApi = false;
      if (pendingRestart && !stopping && !cleaningUp) void runApiRestartLoop();
    }
  }

  function handleApiSessionMessage(session: IpcClientSession, raw: Record<string, unknown>): void {
    const bootId = session.hello.bootId;
    const pid = session.hello.pid;
    if (raw.apiBootId !== bootId || raw.pid !== pid) return;
    if (raw.type === 'security.origin_rejected') {
      security.notifyOriginRejected();
      return;
    }
    if (raw.type === 'api.stats') {
      const parsed = parseApiStats(raw);
      if (!parsed) return;
      if (session === apiSession || bootId === apiBootId) {
        lastApiStatsAt = Date.now();
        statsTracker.accept(bootId, parsed);
      }
      return;
    }
    if (raw.type === 'api.endpoint') {
      if (typeof raw.socketPath !== 'string' || raw.socketPath.length === 0) return;
      if (bootId !== apiBootId || !state.api) return;
      apiSocketRecorded = raw.socketPath;
      apiSocketActual = resolveRecordedIpcSocketPath(STATE_DIR, raw.socketPath);
      state = {
        ...state,
        api: { ...state.api, socketPath: raw.socketPath },
        apiSocketPath: raw.socketPath,
      };
      void queueStateWrite();
      return;
    }
    if (raw.type === 'api.trialReady') {
      log.logAlways('info', 'api_trial_ready', {
        apiBootId: bootId,
        pid,
        ...(typeof raw.socketPath === 'string' ? { socketPath: raw.socketPath } : {}),
        result: 'ready',
      });
      return;
    }
    if (raw.type === 'api.reconnected') {
      // Only a recovery-table API may re-announce itself; a spawned API that
      // never lost its Supervisor and any non-recovered bootId are ignored.
      const recovered = recoveredApis.get(bootId);
      if (!recovered || recovered.pid !== pid) return;
      session.connection.send({ type: 'security.state', snapshot: security.currentSnapshot() });
      session.connection.send(writeLeasePush(leaseManager.current));
      recoveryReplayHandler?.(session);
    }
  }

  async function runRecoveryApi(plan: RecoveryPlan): Promise<void> {
    const targetId = plan.targetApiBootId;
    const target = targetId ? (liveApis.find((api) => api.apiBootId === targetId) ?? null) : null;
    if (!targetId || !target) {
      throw Object.assign(new Error('恢复目标不存在'), { code: 'recovery_target_missing' });
    }
    const leaseHolder = previous?.writeLease?.holder?.apiBootId === targetId ? previous.writeLease.holder : null;
    const holder: WriteLeaseHolder = {
      apiBootId: targetId,
      pid: target.pid,
      buildKey: target.buildKey ?? leaseHolder?.buildKey ?? previous?.api?.buildKey ?? 'recovered',
    };
    const timeoutMs = envNumber('HERMIT_API_RECOVERY_TIMEOUT_MS', 15_000);
    const targetSessionRef: { current: IpcClientSession | null } = { current: null };
    let connected = false;
    recoverySessionListener = (session) => {
      if (session.hello.bootId !== targetId || session.hello.pid !== target.pid) return;
      targetSessionRef.current = session;
      connected = true;
      apiSession = session;
      apiBootId = session.hello.bootId;
      apiSocketRecorded = session.hello.apiSocketPath ?? previous?.api?.socketPath ?? null;
      apiSocketActual = apiSocketRecorded ? resolveRecordedIpcSocketPath(STATE_DIR, apiSocketRecorded) : null;
      lastApiStatsAt = Date.now();
      log.logAlways('info', 'api_recovery_session', {
        action: plan.action,
        apiBootId: targetId,
        pid: target.pid,
        epoch: leaseManager.current.epoch,
        state: leaseManager.current.state,
        result: 'connected',
      });
    };
    recoveryReplayHandler = (session) => {
      if (session.hello.bootId !== targetId || session.hello.pid !== target.pid) return;
      const current = leaseManager.current;
      if (plan.action === 'resume_granted') {
        void leaseManager.resendGrant();
      } else if (plan.action === 'resume_releasing') {
        if (current.state === 'releasing' && current.holder?.apiBootId === targetId) {
          session.connection.send({ type: 'api.drainWrite', epoch: current.epoch });
        }
      } else if (plan.action === 'regrant_active') {
        if (current.state === 'free') void leaseManager.grant(holder, 'recovery');
      }
    };
    const deadline = Date.now() + timeoutMs;
    const waitUntil = async (predicate: () => boolean, label: string): Promise<void> => {
      while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      if (!predicate()) {
        throw Object.assign(new Error(`恢复等待超时: ${label}`), { code: 'recovery_timeout' });
      }
    };
    try {
      await waitUntil(() => connected, 'reconnect');
      if (!initialSecurityRun) initialSecurityRun = security.start();
      if (plan.action === 'keep_held') {
        // Lease is already held; onClient pushed held(E) to the recovered API.
      } else if (plan.action === 'resume_releasing') {
        await waitUntil(
          () => leaseManager.current.state === 'free' && leaseManager.current.epoch > plan.lease.epoch,
          'releaseWrite',
        );
        const granted = await leaseManager.grant(holder, 'recovery');
        if (!granted.ok) {
          throw Object.assign(new Error('恢复授予失败'), { code: 'recovery_grant_failed' });
        }
        await waitUntil(
          () => leaseManager.current.state === 'held' && leaseManager.current.holder?.apiBootId === targetId,
          'activateWriter',
        );
      } else if (plan.action === 'resume_granted') {
        if (leaseManager.current.state === 'granted') void leaseManager.resendGrant();
        await waitUntil(
          () => leaseManager.current.state === 'held' && leaseManager.current.holder?.apiBootId === targetId,
          'activateWriter',
        );
      } else if (plan.action === 'regrant_active') {
        if (leaseManager.current.state === 'free') await leaseManager.grant(holder, 'recovery');
        await waitUntil(
          () => leaseManager.current.state === 'held' && leaseManager.current.holder?.apiBootId === targetId,
          'activateWriter',
        );
      }
      const session = targetSessionRef.current;
      const record: SupervisorApiRecord = {
        apiBootId: targetId,
        pid: target.pid,
        buildKey: session?.hello.buildKey ?? holder.buildKey,
        state: 'ready',
        rollbackTarget: carriedRollbackTarget,
        startedAt: new Date().toISOString(),
        ...(session?.hello.processStart ? { processStart: session.hello.processStart } : {}),
        ...(session?.hello.apiSocketPath ? { socketPath: session.hello.apiSocketPath } : {}),
      };
      state = { ...state, api: record, apiSocketPath: record.socketPath ?? state.apiSocketPath };
      await queueStateWrite();
      await stateOps;
      apiReady = true;
      lastApiStatsAt = Date.now();
      recoverySessionListener = null;
      recoveryReplayHandler = null;
      log.logAlways('info', 'api_recovered', {
        action: plan.action,
        apiBootId: targetId,
        pid: target.pid,
        epoch: leaseManager.current.epoch,
        state: leaseManager.current.state,
        result: 'ready',
      });
    } catch (error) {
      const reason = (error as NodeJS.ErrnoException | undefined)?.code ?? 'recovery_failed';
      log.logAlways('warn', 'api_recovery_failed', {
        action: plan.action,
        apiBootId: targetId,
        pid: target.pid,
        reason,
        result: 'failed',
      });
      // Recovery timeout/failure: confirm every surviving verified API exited
      // before releasing the lease and spawning a fresh API.
      recoverySessionListener = null;
      recoveryReplayHandler = null;
      for (const api of liveApis) {
        if (!api.alive || !api.identityMatches) continue;
        if (api.apiBootId !== targetId && !recoveredApis.has(api.apiBootId)) continue;
        const rec = previous?.api?.apiBootId === api.apiBootId ? previous.api : null;
        const verified = await verifyRoleProcess(
          { pid: api.pid, ...(rec?.processStart ? { processStart: rec.processStart } : {}) },
          'api',
        );
        if (verified.status === 'dead') continue;
        if (verified.status !== 'match') {
          log.logAlways('warn', 'api_residual_cleanup', {
            apiBootId: api.apiBootId,
            pid: api.pid,
            reason: verified.status === 'mismatch' ? verified.reason : verified.status,
            result: 'skipped',
          });
          continue;
        }
        const terminated = await terminateVerifiedProcess(api.pid, {
          apiBootId: api.apiBootId,
          reason: 'recovery_failed',
          waitMs: 0,
          termMs: envNumber('HERMIT_API_TERM_TIMEOUT_MS', 2_000),
          killMs: 1_000,
          log,
        });
        if (!terminated.exited) {
          throw Object.assign(new Error('未能确认恢复目标退出'), { code: 'api_terminate_unconfirmed' });
        }
      }
      const lease = leaseManager.current;
      if (lease.holder?.apiBootId === targetId) {
        if (lease.state === 'granted') {
          await leaseManager
            .abandonGrant({ apiBootId: targetId, writeEpoch: lease.epoch }, 'recovery_failed')
            .catch(() => undefined);
        } else {
          await leaseManager.revokeHolder(targetId, 'recovery_failed').catch(() => undefined);
        }
      }
      await startApiWorker(true);
    }
  }

  async function checkApiHeartbeat(): Promise<void> {
    if (heartbeatBusy || stopping || cleaningUp || restartingApi) return;
    if (!apiReady || apiExited || !api) return;
    const timeoutMs = envNumber('HERMIT_API_HEARTBEAT_TIMEOUT_MS', 15_000);
    if (Date.now() - lastApiStatsAt <= timeoutMs) return;
    heartbeatBusy = true;
    try {
      const target = api;
      const targetBootId = apiBootId;
      apiReady = false;
      log.logAlways('warn', 'api_unresponsive', {
        ...(targetBootId ? { apiBootId: targetBootId } : {}),
        pid: target.pid,
        reason: 'heartbeat_timeout',
        result: 'unresponsive',
      });
      const verified = await verifyRoleProcess(
        { pid: target.pid, ...(state.api?.processStart ? { processStart: state.api.processStart } : {}) },
        'api',
      );
      if (verified.status !== 'match') {
        log.logAlways('warn', 'api_unresponsive', {
          ...(targetBootId ? { apiBootId: targetBootId } : {}),
          pid: target.pid,
          reason: verified.status === 'mismatch' ? verified.reason : verified.status,
          result: 'skipped',
        });
        return;
      }
      // Mark exited before terminating so the child exit handler does not
      // schedule a second restart; this path owns the single restart request.
      apiExited = true;
      const result = await terminateVerifiedProcess(target.pid, {
        ...(targetBootId ? { apiBootId: targetBootId } : {}),
        reason: 'heartbeat_timeout',
        waitMs: 0,
        termMs: envNumber('HERMIT_API_TERM_TIMEOUT_MS', 2_000),
        killMs: 1_000,
        log,
      });
      if (!result.exited) {
        apiExited = false;
        log.logAlways('warn', 'api_unresponsive', {
          ...(targetBootId ? { apiBootId: targetBootId } : {}),
          pid: target.pid,
          reason: 'terminate_failed',
          result: 'failed',
        });
        return;
      }
      if (stopping || cleaningUp) return;
      requestApiRestart(targetBootId, 'api_unresponsive');
    } finally {
      heartbeatBusy = false;
    }
  }

  async function startApiWorker(initial: boolean): Promise<void> {
    const launchId = ++apiLaunchSeq;
    childExitReason = 'unexpected';
    apiExited = false;
    apiReady = false;
    apiBootId = null;
    apiSocketRecorded = null;
    apiSocketActual = null;
    let launchReady = false;
    let rejectLaunchExit: ((error: Error) => void) | null = null;
    const launchExit = new Promise<never>((_, reject) => {
      rejectLaunchExit = reject;
    });
    launchExit.catch(() => undefined);
    failStartupBecauseExit = () => {
      rejectLaunchExit?.(Object.assign(new Error('API 在启动期间退出'), { code: 'api_startup_exited' }));
    };

    const spawned = spawnApiWorker({
      anchorDir,
      releaseDir: activeRelease.apiDir,
      stateDir: STATE_DIR,
      dataDir: DATA_DIR,
      port: PORT,
      host: HOST,
      ipcSocketPath: ipcServer!.actualPath,
      supervisorBootId: BOOT_ID,
      roleKeys: roleKeys ?? undefined,
    });
    api = spawned;
    expectedPidRef.pid = spawned.pid;
    spawned.onError((error) => {
      try {
        log.logAlways('error', 'api_spawn_error', {
          pid: spawned.pid,
          reason: (error as NodeJS.ErrnoException).code ?? 'spawn_error',
          result: 'failed',
        });
      } catch {
        /* ignore */
      }
    });

    spawned.child.once('exit', (code, signal) => {
      if (launchId !== apiLaunchSeq) return;
      const wasExited = apiExited;
      apiExited = true;
      apiReady = false;
      const exitedBootId = apiBootId;
      if (initial && startupPhase && !launchReady && childExitReason === 'unexpected') {
        childExitReason = 'start_failed';
      }
      log.logAlways('info', 'api_exited', {
        pid: spawned.pid,
        apiPid: spawned.pid,
        ...(exitedBootId ? { apiBootId: exitedBootId } : {}),
        role: 'api',
        ...(state.api ? { buildKey: state.api.buildKey } : {}),
        code,
        signal,
        exitCode: code,
        reason: childExitReason,
        result: childExitReason === 'requested' ? 'exited' : 'failed',
      });
      if (!wasExited && !stopping && !cleaningUp && exitedBootId) {
        void leaseManager.revokeHolder(exitedBootId, 'api_exited');
      }
      if (initial && startupPhase && !launchReady) {
        failStartupBecauseExit?.();
        return;
      }
      failStartupBecauseExit?.();
      if (wasExited || stopping || cleaningUp) return;
      if (!launchReady) return;
      if (initial && startupPhase) {
        requestApiRestart(exitedBootId, 'api_exited');
        return;
      }
      requestApiRestart(exitedBootId, childExitReason === 'requested' ? 'requested' : 'api_exited');
    });

    try {
      const session = await Promise.race([
        ipcServer!.waitForClient(15_000, (candidate) => candidate.hello.pid === spawned.pid),
        launchExit,
      ]);
      apiSession = session;
      const hello = session.hello;
      apiBootId = hello.bootId;
      apiSocketRecorded = hello.apiSocketPath ?? null;
      apiSocketActual = apiSocketRecorded ? resolveRecordedIpcSocketPath(STATE_DIR, apiSocketRecorded) : null;
      const apiStartedAt = new Date().toISOString();
      const apiBuildKey = roleKeys?.apiBuildKey ?? hello.buildKey ?? supervisorBuildKey;
      const apiRecord: SupervisorApiRecord = {
        apiBootId: hello.bootId,
        pid: hello.pid,
        buildKey: apiBuildKey,
        state: 'starting',
        rollbackTarget: carriedRollbackTarget,
        startedAt: apiStartedAt,
        ...(hello.processStart ? { processStart: hello.processStart } : {}),
        ...(apiSocketRecorded ? { socketPath: apiSocketRecorded } : {}),
      };
      state = {
        ...state,
        api: apiRecord,
        apiSocketPath: apiSocketRecorded,
      };
      void queueStateWrite();
      log.logAlways('info', 'api_started', {
        pid: hello.pid,
        apiPid: hello.pid,
        apiBootId: hello.bootId,
        buildKey: apiBuildKey,
        role: 'api',
        result: 'started',
      });

      let resolveReady: ((socketPath: string) => void) | null = null;
      let rejectReady: ((error: Error) => void) | null = null;
      const readyPromise = new Promise<string>((resolve, reject) => {
        resolveReady = resolve;
        rejectReady = reject;
      });
      const readyTimer = setTimeout(
        () => {
          rejectReady?.(Object.assign(new Error('等待 API 就绪超时'), { code: 'api_ready_timeout' }));
        },
        envNumber('HERMIT_API_READY_TIMEOUT_MS', 60_000),
      );
      readyTimer.unref?.();

      const sessionBootId = hello.bootId;
      const sessionPid = hello.pid;
      session.connection.onMessage((raw) => {
        if (launchId !== apiLaunchSeq) return;
        if (isIpcRequest(raw)) return;
        if (!isRecord(raw) || typeof raw.type !== 'string') return;
        if (raw.type === 'api.ready') {
          if (raw.apiBootId !== sessionBootId || raw.pid !== sessionPid) return;
          if (typeof raw.socketPath !== 'string' || raw.socketPath.length === 0) return;
          clearTimeout(readyTimer);
          resolveReady?.(raw.socketPath);
        }
      });

      // Active API always goes through the write-lease chain: grantWrite ->
      // API reload/activateWriter -> commit held -> api.ready.
      const holder: WriteLeaseHolder = { apiBootId: hello.bootId, pid: hello.pid, buildKey: apiBuildKey };
      const grantResult = await leaseManager.grant(holder, initial ? 'initial' : 'restart');
      if (!grantResult.ok) {
        throw Object.assign(new Error('写权授予失败'), { code: 'write_lease_grant_failed' });
      }

      // Start the first security refresh as soon as the API is wired, so the
      // probe overlaps the API's remaining boot work; the public port waits for
      // it only up to a bounded window before opening.
      if (initial) initialSecurityRun = security.start();

      let readySocketRecorded: string;
      try {
        readySocketRecorded = await Promise.race([readyPromise, launchExit]);
      } finally {
        clearTimeout(readyTimer);
      }
      apiSocketRecorded = readySocketRecorded;
      apiSocketActual = resolveRecordedIpcSocketPath(STATE_DIR, readySocketRecorded);
      if (state.api) {
        state = {
          ...state,
          api: { ...state.api, state: 'ready', socketPath: readySocketRecorded },
          apiSocketPath: readySocketRecorded,
        };
        void queueStateWrite();
        await stateOps;
      }
      apiReady = true;
      lastApiStatsAt = Date.now();
      launchReady = true;
    } catch (error) {
      throw error;
    }
  }

  async function handleExternalStop(reason: StopMarkerReason): Promise<void> {
    if (stopping) return;
    stopping = true;
    draining = true;
    if (state.api) {
      state = { ...state, api: { ...state.api, state: 'draining' } };
      await queueStateWrite();
    }
    const confirmed = await terminateApi(reason, 'requested');
    if (!confirmed) {
      // Never release/stop the Supervisor while the API may still be writing.
      stopping = false;
      return;
    }
    if (state.api) {
      state = { ...state, api: { ...state.api, state: 'stopped' } };
      await queueStateWrite();
    }
    await cleanupResources({
      writeMarker: reason,
      reason,
      exitCode: 0,
      restorePreviousState: false,
      releaseGcLock: true,
    });
  }

  function registerHandlers(): void {
    process.on('SIGINT', () => {
      if (stopping) return;
      log.logAlways('info', 'server_stop_requested', { reason: 'SIGINT', result: 'accepted' });
      void handleExternalStop('SIGINT');
    });
    process.on('SIGTERM', () => {
      if (stopping) return;
      log.logAlways('info', 'server_stop_requested', { reason: 'SIGTERM', result: 'accepted' });
      void handleExternalStop('SIGTERM');
    });
    guardStdio([process.stdout, process.stderr], () => {
      if (stopping) return;
      stopping = true;
      draining = true;
      void (async () => {
        await terminateApi('api', 'requested');
        await cleanupResources({
          writeMarker: null,
          reason: 'stdio',
          exitCode: 0,
          restorePreviousState: false,
          releaseGcLock: true,
        });
      })();
    });
    process.on('uncaughtException', (error) => {
      try {
        log.logAlways('error', 'supervisor_uncaught', {
          name: error.name,
          reason: String(error.message ?? '').slice(0, 500),
        });
      } catch {
        /* ignore */
      }
      if (stopping) return;
      stopping = true;
      draining = true;
      void (async () => {
        await terminateApi('api', 'start_failed');
        await cleanupResources({
          writeMarker: null,
          reason: 'uncaught',
          exitCode: 1,
          restorePreviousState: false,
          releaseGcLock: false,
        });
      })();
    });
    process.on('unhandledRejection', (error) => {
      try {
        log.logAlways('error', 'unhandled_rejection', {
          reason: String(error instanceof Error ? error.message : error).slice(0, 500),
        });
      } catch {
        /* ignore */
      }
    });
  }

  // A recorded rollback target keeps the Supervisor holding gc.lock so other
  // GC/cleanup processes skip. Never created when F4a is off or the target is null.
  const gcLock =
    roleLayout && carriedRollbackTarget
      ? new SupervisorGcLock({
          runtimeRoot: path.join(STATE_DIR, 'runtime'),
          host,
          log,
          retryMs: envNumber('HERMIT_GC_LOCK_RETRY_MS', 2_000),
        })
      : null;

  try {
    registerHandlers();
    if (gcLock) await gcLock.start();

    ipcServer = await IpcServer.start({
      stateDir: STATE_DIR,
      bootId: BOOT_ID,
      log,
      allowedRoles: ['api'],
      validateHello: (hello) =>
        validateApiHello(hello, {
          trialExpectedPid,
          recoveredApis,
          expectedPid: expectedPidRef.pid,
        }),
    });
    state.ipcSocketPath = ipcServer.recordedPath;

    // Push the current (fail-closed before the first refresh) security snapshot
    // as soon as the API handshakes, before it can serve any request. Audit
    // forwarding is attached here too so early boot events are not dropped
    // while the rest of the request handler is still being wired.
    ipcServer.onClient((session) => {
      if (session.hello.role !== 'api') return;
      if (session.hello.apiMode === 'trial') {
        if (trialProcess && trialProcess.pid === session.hello.pid) {
          if (trialBootId === null) trialBootId = session.hello.bootId;
          if (!trialProcessStart && session.hello.processStart) {
            trialProcessStart = session.hello.processStart;
          }
        }
        session.connection.send({ type: 'security.state', snapshot: security.currentSnapshot() });
        session.connection.onMessage((raw) => {
          if (isIpcRequest(raw)) {
            void handleApiRequest(session, raw);
            return;
          }
          if (!isRecord(raw) || typeof raw.type !== 'string') return;
          if (raw.apiBootId !== session.hello.bootId || raw.pid !== session.hello.pid) return;
          if (raw.type === 'api.trialReady' || raw.type === 'api.endpoint') {
            if (typeof raw.socketPath === 'string' && raw.socketPath) {
              trialSocketPath = resolveRecordedIpcSocketPath(STATE_DIR, raw.socketPath);
            }
            if (raw.type === 'api.trialReady') {
              const waiter = trialReadyWaiter;
              trialReadyWaiter = null;
              if (waiter) {
                waiter.resolve({
                  apiBootId: session.hello.bootId,
                  pid: session.hello.pid,
                  ...(typeof raw.socketPath === 'string' ? { socketPath: raw.socketPath } : {}),
                });
              }
            }
          }
        });
        return;
      }
      apiSessions.add(session);
      session.connection.onClose(() => {
        apiSessions.delete(session);
      });
      session.connection.send({ type: 'security.state', snapshot: security.currentSnapshot() });
      session.connection.send(writeLeasePush(leaseManager.current));
      session.connection.onMessage((raw) => {
        if (isIpcRequest(raw)) {
          void handleApiRequest(session, raw);
          return;
        }
        if (isRecord(raw)) handleApiSessionMessage(session, raw);
      });
      recoverySessionListener?.(session);
    });
    await queueStateWrite();
    await stateOps;

    log.logAlways('info', 'supervisor_started', {
      reason: handoffRecovery ? 'handoff_recovery' : options.bootstrapReason,
      pid: process.pid,
      bootId: BOOT_ID,
      buildKey: supervisorBuildKey,
      supervisorBuildKey,
      releaseBuildKey: activeRelease.releaseBuildKey,
      apiBuildKey: currentApiBuildKey(),
      port: PORT,
      owner,
      buildId: activeRelease.buildId,
      ...(activeRelease.runtimeBuildKey ? { runtimeBuildKey: activeRelease.runtimeBuildKey } : {}),
      activeReleasePath: resolvedRelease.activeReleasePath,
      result: 'started',
    });
    if (handoffRecovery && previous) {
      const candidate = handoffCandidateOf(previous.handoff);
      log.logAlways('info', 'supervisor_handoff_recovery', {
        fromBootId: previous.owner.bootId,
        ...(candidate ? { candidatePid: candidate.pid } : {}),
        state: 'stable',
        result: 'recovered',
      });
    }

    if (recoveryPlan.action === 'start_new_api') {
      await startApiWorker(true);
    } else {
      await runRecoveryApi(recoveryPlan);
    }

    protocolV2 = protocolV2Enabled(log);
    const apiAvailable = (): boolean => apiReady && !apiExited && !draining;
    const publicDeps = {
      runtime: currentRuntime(),
      log,
      getCounts: () => statsTracker.snapshot(apiAvailable() ? apiBootId : null).counts,
      getCountsState: () => statsTracker.snapshot(apiAvailable() ? apiBootId : null),
      getHealth: () =>
        buildHealthPayload({
          runtime: currentRuntime(),
          activeRelease,
          supervisor: { pid: process.pid, bootId: BOOT_ID, buildKey: supervisorBuildKey },
          api: state.api,
          apiAvailable: apiAvailable(),
          counts: statsTracker.snapshot(apiAvailable() ? apiBootId : null),
          protocolV2,
        }),
      isDraining: () => draining,
      isApiReady: () => apiReady && !apiExited,
      getApiSocketPath: () => apiSocketActual,
      requestStop: (info: { confirmed: boolean; intent?: 'switch' }) => {
        const reason: StopMarkerReason = info.intent === 'switch' ? 'switch' : 'api';
        void handleExternalStop(reason);
      },
      protocolV2,
    };
    const server = http.createServer(createPublicRequestHandler(publicDeps));
    attachPublicUpgrade(server, publicDeps);
    publicServer = server;
    // Same bounded pre-refresh as the legacy single process: seed the public
    // mode / allow-list before the port opens, but a wedged probe must never
    // hold it shut. The state stays fail-closed until the first snapshot lands.
    await waitForInitialSecurityRefresh(initialSecurityRun ?? Promise.resolve());
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => reject(error);
      server.once('error', onError);
      server.listen(PORT, HOST, () => {
        server.off('error', onError);
        resolve();
      });
    });
    server.on('error', (error: NodeJS.ErrnoException) => {
      try {
        log.logAlways('error', 'supervisor_server_error', { reason: error.code ?? 'server_error' });
      } catch {
        /* ignore */
      }
      if (stopping || cleaningUp) return;
      stopping = true;
      draining = true;
      void (async () => {
        await terminateApi('api', 'start_failed');
        await cleanupResources({
          writeMarker: null,
          reason: 'server_error',
          exitCode: 1,
          restorePreviousState: false,
          releaseGcLock: false,
        });
      })();
    });
    // supervisor.json is authoritative; server.json is written after it (and
    // reconciled here for a start that follows a lagging previous one).
    await reconcileServerJson(STATE_DIR, state, base);
    const heartbeatCheckMs = envNumber('HERMIT_API_HEARTBEAT_CHECK_MS', 500);
    heartbeatTimer = setInterval(() => {
      void checkApiHeartbeat();
    }, heartbeatCheckMs);
    heartbeatTimer.unref?.();
    startupPhase = false;
    if (roleLayout) {
      runtimeGc = new SupervisorRuntimeGc({
        paths: createHostPaths({
          home: STATE_DIR,
          port: PORT,
          stageServerDir: path.join(STATE_DIR, 'runtime', 'current', 'server'),
        }),
        host,
        log: (level, msg, data) => log.logAlways(level, msg, data),
        heldGcLockNonce: () => gcLock?.nonce ?? null,
        ...(options.gc ?? {}),
      });
      runtimeGc.start();
    }
  } catch (error) {
    if (stopping || cleaningUp) return;
    stopping = true;
    draining = true;
    const code = (error as NodeJS.ErrnoException | undefined)?.code ?? 'start_failed';
    log.logAlways('warn', 'supervisor_start_failed', { reason: code, result: 'failed' });
    await terminateApi('api', 'start_failed');
    await cleanupResources({
      writeMarker: null,
      reason: 'start_failed',
      exitCode: 1,
      restorePreviousState: true,
      releaseGcLock: true,
    });
  }
}
