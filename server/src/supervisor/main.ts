/**
 * Minimal P2a Supervisor boot: own the public port and state identity, run
 * the internal IPC listener + API worker, answer health/stop directly, and
 * forward everything else to the API.
 *
 * The Supervisor does not read migration/business files, sweep processes or
 * write `interrupted.json`; the API remains the execution domain in P2a.
 */
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DATA_DIR, HOST, LOG_FILE, PORT, STATE_DIR, STOP_MARKER_FILE, ensureStateDir, getToken } from '../config.js';
import { IpcServer, type IpcClientSession } from '../ipc/server.js';
import { removeIpcKey } from '../ipc/auth.js';
import { sendIpcError, sendIpcResult } from '../ipc/protocol.js';
import { isIpcRequest } from '../ipc/protocol.js';
import { cleanupStaleIpcSocket, resolveRecordedIpcSocketPath } from '../ipc/paths.js';
import { SupervisorSecurity } from './security.js';
import { BOOT_ID, createLogger, flushLogs } from '../logging/index.js';
import { guardStdio } from '../process/stdio.js';
import { processIdentityOf } from '../process/tree.js';
import { protocolV2Enabled } from '../protocol-flag.js';
import {
  claimInstance,
  detectInstanceConflict,
  exitInstanceBusy,
  packageVersion,
  releaseInstance,
  releaseInstanceLock,
  type ServerRuntime,
} from '../state/instance.js';
import { resolveServerRuntimeIdentity } from '../state/runtime-marker.js';
import { removeServerStopMarker, writeStopMarkerSafely, type StopMarkerReason } from '../state/stop-marker.js';
import { spawnApiWorker, type SpawnedApi } from './api-spawn.js';
import { attachPublicUpgrade, createPublicRequestHandler } from './public-server.js';
import { ApiStatsTracker, buildHealthPayload, parseApiStats } from './health.js';
import { readSupervisorState, writeSupervisorState, removeSupervisorStateFile } from './state.js';
import type { ActiveRelease, SupervisorApiRecord, SupervisorState } from './schema.js';

export interface RunSupervisorOptions {
  bootstrapReason: 'legacy_entry_bootstrap' | 'role_supervisor';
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

  const anchorDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  const runtimeIdentity = resolveServerRuntimeIdentity({
    entryPath: path.join(anchorDir, 'server', 'src', 'index.ts'),
    env: process.env,
  });
  const startedAt = new Date().toISOString();
  const processStart = processIdentityOf(process.pid)?.startToken;
  const runtime: ServerRuntime = {
    version: packageVersion(),
    buildId: runtimeIdentity.buildId ?? (process.env.HERMIT_BUILD_ID || ''),
    ...runtimeIdentity,
    pid: process.pid,
    pgid: process.pid,
    port: PORT,
    host: HOST,
    bootId: BOOT_ID,
    startedAt,
    owner:
      process.env.HERMIT_OWNER === 'desktop' || process.env.HERMIT_OWNER === 'dev' ? process.env.HERMIT_OWNER : 'cli',
    logFile: LOG_FILE,
  };
  const log = createLogger();
  const guardIdentity = { pid: process.pid, bootId: BOOT_ID, startedAt };

  const conflict = await detectInstanceConflict(guardIdentity);
  if (conflict) {
    log.logAlways('warn', 'instance_guard_rejected', { reason: conflict.reason, result: 'rejected' });
    await flushLogs();
    exitInstanceBusy(conflict.reason, conflict.message);
  }

  const placeholderBuildKey = runtimeIdentity.runtimeBuildKey ?? runtimeIdentity.buildId ?? '';
  const activeRelease: ActiveRelease = {
    releaseAnchor: anchorDir,
    releaseBuildKey: placeholderBuildKey,
    buildId: runtime.buildId,
    version: runtime.version,
    apiDir: anchorDir,
    webDir: path.join(anchorDir, 'web', 'dist'),
    ...(runtimeIdentity.runtimeBuildKey ? { runtimeBuildKey: runtimeIdentity.runtimeBuildKey } : {}),
    ...(runtimeIdentity.runtimeBuiltAt ? { runtimeBuiltAt: runtimeIdentity.runtimeBuiltAt } : {}),
    ...(runtimeIdentity.runtimePlatform ? { runtimePlatform: runtimeIdentity.runtimePlatform } : {}),
    ...(runtimeIdentity.runtimeArch ? { runtimeArch: runtimeIdentity.runtimeArch } : {}),
    ...(runtimeIdentity.runtimeLauncher ? { runtimeLauncher: runtimeIdentity.runtimeLauncher } : {}),
  };

  const previous = await readSupervisorState(STATE_DIR);
  const nextGeneration = previous && previous.nextGeneration >= 1 ? previous.nextGeneration : 1;

  removeServerStopMarker(STOP_MARKER_FILE);

  let ipcServer: IpcServer | null = null;
  let api: SpawnedApi | null = null;
  let apiSession: IpcClientSession | null = null;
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
  let childExitReason: 'requested' | 'unexpected' | 'start_failed' = 'unexpected';
  let stateWritesClosed = false;
  let stateOps: Promise<void> = Promise.resolve();
  let failStartupBecauseExit: (() => void) | null = null;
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

  let state: SupervisorState = {
    version: 1,
    owner: {
      pid: process.pid,
      bootId: BOOT_ID,
      startedAt,
      ...(processStart ? { processStart } : {}),
    },
    supervisorBuildKey: placeholderBuildKey,
    activeRelease,
    api: null,
    runners: [],
    nextGeneration,
    writeLease: { epoch: 1, state: 'free', holder: null },
    attempt: null,
    trial: null,
    handoff: { state: 'stable' },
    lastRollback: null,
    ipcSocketPath: '',
    apiSocketPath: null,
  };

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

  async function terminateApi(reason: StopMarkerReason, exitReason: 'requested' | 'start_failed'): Promise<void> {
    childExitReason = exitReason;
    if (!api || apiExited) return;
    if (apiSession && apiReady) {
      apiSession.connection.send({ type: 'api.shutdown', reason });
      const exited = await waitChildExit(api.child, 8_000, () => apiExited);
      if (exited) return;
    }
    try {
      api.child.kill('SIGTERM');
    } catch {
      /* already gone */
    }
    const exited = await waitChildExit(api.child, 2_000, () => apiExited);
    if (exited) return;
    try {
      api.child.kill('SIGKILL');
    } catch {
      /* already gone */
    }
    await waitChildExit(api.child, 2_000, () => apiExited);
  }

  interface CleanupOptions {
    writeMarker: StopMarkerReason | null;
    reason: string;
    exitCode: number;
    removeState: boolean;
  }

  async function cleanupResources(options: CleanupOptions): Promise<void> {
    if (cleaningUp) return;
    cleaningUp = true;
    draining = true;
    stateWritesClosed = true;
    await stateOps.catch(() => undefined);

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
    if (options.removeState) await removeSupervisorStateFile(STATE_DIR).catch(() => undefined);

    security.stop();
    log.logAlways('info', 'supervisor_stopped', {
      reason: options.reason,
      result: options.exitCode === 0 ? 'stopped' : 'failed',
      port: PORT,
      ...(api ? { apiPid: api.pid } : {}),
    });
    await flushLogs();
    process.exit(options.exitCode);
  }

  async function handleUnexpectedApiExit(): Promise<void> {
    if (stopping || cleaningUp) return;
    stopping = true;
    draining = true;
    await cleanupResources({ writeMarker: null, reason: 'api_exited', exitCode: 1, removeState: false });
  }

  async function handleExternalStop(reason: StopMarkerReason): Promise<void> {
    if (stopping) return;
    stopping = true;
    draining = true;
    if (state.api) state = { ...state, api: { ...state.api, state: 'draining' } };
    void queueStateWrite();
    await terminateApi(reason, 'requested');
    await cleanupResources({ writeMarker: reason, reason, exitCode: 0, removeState: false });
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
        await cleanupResources({ writeMarker: null, reason: 'stdio', exitCode: 0, removeState: false });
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
        await cleanupResources({ writeMarker: null, reason: 'uncaught', exitCode: 1, removeState: false });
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

  try {
    registerHandlers();

    const expectedPidRef: { pid: number | null } = { pid: null };
    ipcServer = await IpcServer.start({
      stateDir: STATE_DIR,
      bootId: BOOT_ID,
      log,
      allowedRoles: ['api'],
      validateHello: (hello) => {
        if (hello.role !== 'api') return { ok: false, reason: 'bad_role' };
        if (expectedPidRef.pid !== null && hello.pid !== expectedPidRef.pid) {
          return { ok: false, reason: 'bad_pid' };
        }
        if (!hello.apiSocketPath) return { ok: false, reason: 'bad_hello' };
        return { ok: true };
      },
    });
    state.ipcSocketPath = ipcServer.recordedPath;
    await queueStateWrite();
    await stateOps;

    ipcServer.onClient((session) => {
      if (session.hello.role !== 'api') return;
      session.connection.send({ type: 'security.state', snapshot: security.currentSnapshot() });
    });

    log.logAlways('info', 'supervisor_started', {
      reason: options.bootstrapReason,
      port: PORT,
      owner: runtime.owner,
      buildId: runtime.buildId,
      ...(runtimeIdentity.runtimeBuildKey ? { runtimeBuildKey: runtimeIdentity.runtimeBuildKey } : {}),
    });

    const spawned = spawnApiWorker({
      anchorDir,
      stateDir: STATE_DIR,
      dataDir: DATA_DIR,
      port: PORT,
      host: HOST,
      ipcSocketPath: ipcServer.actualPath,
    });
    api = spawned;
    expectedPidRef.pid = spawned.pid;

    spawned.child.once('exit', (code, signal) => {
      apiExited = true;
      log.logAlways('info', 'api_exited', {
        apiPid: spawned.pid,
        ...(apiBootId ? { apiBootId } : {}),
        code,
        signal,
        reason: childExitReason,
      });
      if (startupPhase) {
        failStartupBecauseExit?.();
        return;
      }
      if (!stopping && !cleaningUp) void handleUnexpectedApiExit();
    });

    apiSession = await Promise.race([
      ipcServer.waitForClient(15_000, (session) => session.hello.pid === spawned.pid),
      startupExit,
    ]);
    const hello = apiSession.hello;
    apiBootId = hello.bootId;
    apiSocketRecorded = hello.apiSocketPath ?? null;
    apiSocketActual = apiSocketRecorded ? resolveRecordedIpcSocketPath(STATE_DIR, apiSocketRecorded) : null;
    const apiStartedAt = new Date().toISOString();
    const apiBuildKey = hello.buildKey ?? placeholderBuildKey;
    const apiRecord: SupervisorApiRecord = {
      apiBootId: hello.bootId,
      pid: hello.pid,
      buildKey: apiBuildKey,
      state: 'starting',
      rollbackTarget: null,
      startedAt: apiStartedAt,
      ...(hello.processStart ? { processStart: hello.processStart } : {}),
      ...(apiSocketRecorded ? { socketPath: apiSocketRecorded } : {}),
    };
    state = {
      ...state,
      api: apiRecord,
      apiSocketPath: apiSocketRecorded,
      writeLease: {
        epoch: 1,
        state: 'held',
        holder: { apiBootId: hello.bootId, pid: hello.pid, buildKey: apiBuildKey },
      },
    };
    void queueStateWrite();
    log.logAlways('info', 'api_started', {
      apiPid: hello.pid,
      apiBootId: hello.bootId,
      ...(hello.buildKey ? { buildKey: hello.buildKey } : {}),
      result: 'started',
    });

    let resolveReady: ((socketPath: string) => void) | null = null;
    let rejectReady: ((error: Error) => void) | null = null;
    const readyPromise = new Promise<string>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    const readyTimer = setTimeout(() => {
      rejectReady?.(Object.assign(new Error('等待 API 就绪超时'), { code: 'api_ready_timeout' }));
    }, 60_000);
    readyTimer.unref?.();

    apiSession.connection.onMessage((raw) => {
      if (isIpcRequest(raw)) {
        const method = raw.method;
        if (method === 'security.refresh' || method === 'security.remoteStatus') {
          void security
            .handleRequest(method, raw.params)
            .then((result) => sendIpcResult(apiSession!.connection, raw.id, result))
            .catch((error: unknown) => {
              const code = (error as NodeJS.ErrnoException | undefined)?.code ?? 'ipc_internal_error';
              sendIpcError(apiSession!.connection, raw.id, code, error instanceof Error ? error.message : code);
              log.logAlways('warn', 'ipc_request_rejected', {
                role: apiSession!.hello.role,
                connectionId: apiSession!.connectionId,
                requestId: raw.id,
                method,
                reason: code,
                result: 'rejected',
              });
            });
          return;
        }
        sendIpcError(apiSession!.connection, raw.id, 'ipc_unknown_method', '未知的内部方法');
        log.logAlways('warn', 'ipc_request_rejected', {
          role: apiSession!.hello.role,
          connectionId: apiSession!.connectionId,
          requestId: raw.id,
          method,
          reason: 'ipc_unknown_method',
          result: 'rejected',
        });
        return;
      }
      if (!isRecord(raw) || typeof raw.type !== 'string') return;
      if (raw.type === 'api.stats') {
        if (raw.apiBootId !== apiBootId || raw.pid !== hello.pid) return;
        const parsed = parseApiStats(raw);
        if (!parsed) return;
        statsTracker.accept(apiBootId!, parsed);
        return;
      }
      if (raw.type === 'api.endpoint') {
        if (raw.apiBootId !== apiBootId || typeof raw.socketPath !== 'string' || raw.socketPath.length === 0) return;
        apiSocketRecorded = raw.socketPath;
        apiSocketActual = resolveRecordedIpcSocketPath(STATE_DIR, raw.socketPath);
        if (state.api) {
          state = {
            ...state,
            api: { ...state.api, socketPath: raw.socketPath },
            apiSocketPath: raw.socketPath,
          };
          void queueStateWrite();
        }
        return;
      }
      if (raw.type === 'api.ready') {
        if (raw.apiBootId !== apiBootId || raw.pid !== hello.pid) return;
        if (typeof raw.socketPath !== 'string' || raw.socketPath.length === 0) return;
        clearTimeout(readyTimer);
        resolveReady?.(raw.socketPath);
      }
    });

    const readySocketRecorded = await Promise.race([readyPromise, startupExit]);
    clearTimeout(readyTimer);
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

    protocolV2 = protocolV2Enabled(log);
    const apiAvailable = (): boolean => apiReady && !apiExited && !draining;
    const publicDeps = {
      runtime,
      log,
      getCounts: () => statsTracker.snapshot(apiAvailable() ? apiBootId : null).counts,
      getCountsState: () => statsTracker.snapshot(apiAvailable() ? apiBootId : null),
      getHealth: () =>
        buildHealthPayload({
          runtime,
          activeRelease,
          supervisor: { pid: process.pid, bootId: BOOT_ID, buildKey: placeholderBuildKey },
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
        await cleanupResources({ writeMarker: null, reason: 'server_error', exitCode: 1, removeState: false });
      })();
    });
    claimInstance(runtime);
    security.start();
    startupPhase = false;
  } catch (error) {
    if (stopping || cleaningUp) return;
    stopping = true;
    draining = true;
    const code = (error as NodeJS.ErrnoException | undefined)?.code ?? 'start_failed';
    log.logAlways('warn', 'supervisor_start_failed', { reason: code, result: 'failed' });
    await terminateApi('api', 'start_failed');
    await cleanupResources({ writeMarker: null, reason: 'start_failed', exitCode: 1, removeState: true });
  }
}
