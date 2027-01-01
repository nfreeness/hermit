import { spawn, type ChildProcess } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import path from 'node:path';
import type { HostAdapter, ServiceController, ServiceStatus } from '@hermit/platform';
import {
  clearStaleInstanceLock,
  isHermitServerCommand,
  parseInstanceLock,
  parseLstart,
  processIdentityOf,
  recordedProcessStatus,
  type ClaimLookup,
  type RecordedOwner,
} from '@hermit/platform/identity';
import type { HostPaths } from './paths.js';
import { MAX_RESTART_ATTEMPTS, STABLE_AFTER_MS, restartDelay } from './restartPolicy.js';
import { tr } from './localeCore.js';
import { logDesktopEvent } from './log.js';
import {
  alignRuntimeLinks,
  type AlignRuntimeLinksResult,
  descriptorFromLayout,
  directStageLayout,
  ensureRuntimeAsync,
  launchCommand,
  layoutFromDescriptor,
  layoutIsComplete,
  serverDescriptorFromProcess,
  touchRuntimeMarker,
  type RuntimeLauncher,
  type RuntimeLayout,
} from './runtime.js';
import { readUpgradeLock, readUpgradeState } from './upgradeState.js';
import { acquireRuntimeOpsLock } from './gc.js';
import {
  detectSwitchInProgress,
  isFailedPendingTarget,
  isLockHeld as isLockHeldLocal,
  selectStartupLayout,
  type UpgradeStateV1,
} from './upgradePolicy.js';
import {
  ADOPTED_WATCH_INTERVAL_MS,
  CAPABILITIES_TIMEOUT_MS,
  HEALTH_FAILED_LOG_INTERVAL_MS,
  SIGNAL_KILL_WAIT_MS,
  SIGNAL_TERM_WAIT_MS,
  STARTUP_GRACE_MS,
  STOP_API_TIMEOUT_MS,
  STOP_WAIT_MS,
  UNRESPONSIVE_KILL_WAIT_MS,
  UNRESPONSIVE_TERM_WAIT_MS,
  WAIT_POLL_MS,
  decideAdoptedLoss,
  decideExistingClaim,
  decideUnclaimedPort,
  planStaleCleanup,
  stopSignalTarget,
  type AttachClaimView,
  type AttachDecision,
  type AttachFailureReason,
  type ProbeResult,
} from './attachPolicy.js';
import {
  readServerStopMarker,
  removeServerStopMarker,
  stopMarkerFailureCode,
  stopMarkerMatchesTarget,
  writeServerStopMarker,
  type ServerStopMarker,
} from './stopMarker.js';

/**
 * `/api/health` carries this header while the server drains. Mirrors
 * `SHUTDOWN_HEADER` in `server/src/state/instance.ts` (the desktop package
 * cannot import server sources at runtime).
 */
const SHUTDOWN_HEADER = 'X-Hermit-Shutting-Down';
const SERVER_STOP_CAPABILITY = 'server_stop';
/** Service-managed processes are watched through the manager, so poll faster. */
const SERVICE_WATCH_INTERVAL_MS = 2_000;

interface InstanceFile extends RecordedOwner {
  app: string;
  pid: number;
  port: number;
  buildId?: string;
  bootId?: string;
}

interface RecordedServer extends RecordedOwner {
  bootId?: string;
}

interface ProcessRecord {
  kind: 'claude' | 'terminal';
  pid: number;
  pgid: number;
  /** ISO time the server recorded when it started the process. */
  startedAt?: string;
}

export interface ServerHealth {
  pid?: number;
  bootId?: string;
  buildId?: string;
  runtimeBuildKey?: string;
  runtimeBuiltAt?: string;
  runtimeLauncher?: RuntimeLauncher;
  runtimePlatform?: string;
  runtimeArch?: string;
  activeRuns: number;
  activeTasks: number;
  /** Absent on servers that predate terminal accounting. */
  activeTerminals?: number;
}

export interface StopOptions {
  /**
   * Passed through to `POST /api/server/stop`. Defaults to true to keep
   * existing callers (quit/restart) working; explicit stop UI passes the
   * user's answer so a busy server can answer 409.
   */
  confirm?: boolean;
  /** Deferred upgrade asks the server to record a switch marker. */
  intent?: 'switch';
  /** How long to wait for the process to exit after an accepted API stop. */
  waitMs?: number;
}

export type StopMethod = 'api' | 'signal' | 'sigkill' | 'none';

export type StopFailureReason =
  | 'external'
  | 'busy'
  | 'local_owner_required'
  | 'token_mismatch'
  | 'unverifiable'
  | 'identity_mismatch'
  | 'drain_timeout'
  | 'timeout'
  | 'signal_failed';

export interface StopResult {
  ok: boolean;
  stopped: boolean;
  method?: StopMethod;
  pid?: number;
  reason?: StopFailureReason;
  /** The server answered 503 because another caller was already draining it. */
  draining?: boolean;
  activeRuns?: number;
  activeTasks?: number;
  activeTerminals?: number;
  waitedMs: number;
}

export interface IntentionalStopInfo {
  pid: number;
  requestedAt: string;
  reason: ServerStopMarker['reason'];
}

interface ProbeInfo {
  result: ProbeResult;
  pid?: number;
  bootId?: string;
  buildId?: string;
  runtimeLauncher?: RuntimeLauncher;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A child killed by a signal keeps `exitCode === null`; check both fields. */
function childRunning(child: ChildProcess | null): boolean {
  return !!child && child.exitCode === null && child.signalCode === null;
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      /* already gone */
    }
  }
}

function killPid(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    /* already gone */
  }
}

function killTarget(target: number, signal: NodeJS.Signals): void {
  try {
    process.kill(target, signal);
  } catch {
    /* already gone */
  }
}

/**
 * Epoch ms the recorded process started. `processStart` (`lstart`) is the
 * actual process birth; legacy records only have `startedAt`.
 */
function recordedStartMs(record: { processStart?: string; startedAt?: string }): number | undefined {
  if (record.processStart) {
    const ms = parseLstart(record.processStart);
    if (Number.isFinite(ms)) return ms;
  }
  if (record.startedAt) {
    const ms = Date.parse(record.startedAt);
    if (Number.isFinite(ms)) return ms;
  }
  return undefined;
}

/** Build the identity a stop marker is compared against. */
function markerTargetOf(record: { pid: number; bootId?: string; processStart?: string; startedAt?: string }): {
  pid: number;
  bootId?: string;
  processStart?: string;
  startedAt?: string;
} {
  return {
    pid: record.pid,
    ...(record.bootId ? { bootId: record.bootId } : {}),
    ...(record.processStart ? { processStart: record.processStart } : {}),
    ...(record.startedAt ? { startedAt: record.startedAt } : {}),
  };
}

/**
 * Whether `pid` is still running the Hermit server we recorded.
 *
 * `server.json` outlives a crash, and macOS recycles pids — a blind SIGKILL of
 * the recorded number can take down an unrelated process group. The command
 * line rule matches the server's `isHermitServerCommand` (absolute/packaged
 * `server/src/index.ts`, or a relative `src/index.ts` run through a tsx
 * loader such as `pnpm start/dev`).
 *
 * Returns `null` when `ps` cannot tell (the pid is gone or `ps` failed): the
 * caller must not signal on `null`.
 */
export function isHermitServer(pid: number, host?: HostAdapter): boolean | null {
  const identity = host ? host.identityOf(pid) : processIdentityOf(pid);
  if (!identity) return null;
  return isHermitServerCommand(identity.command);
}

export interface ServerRecoveryHandlers {
  /**
   * The server answered again after an unexpected exit. A page that was
   * already loaded reconnects on its own; the shell only has to reload a
   * window whose last load failed.
   */
  onRestarted?: () => void;
  /** Every attempt failed; supervision stopped and the shell must speak up. */
  onGaveUp?: (error: Error, attempts: number) => void;
  /**
   * Asked before each attempt. The shell answers false while it is quitting,
   * so a restart cannot race the quit handshake.
   */
  canRestart?: () => boolean;
  /** Another shell (or this one) stopped the service explicitly; no restart. */
  onStopped?: (info: IntentionalStopInfo) => void;
}

export interface LocalServerOptions {
  /** Dev shell: the server is run by `pnpm dev`, never touched by the app. */
  dev: boolean;
  /** PATH resolved from the login shell, for homebrew/nvm binaries. */
  envPath: string;
  buildId: string;
  /** App version written to `server_attach` for the installer check. */
  appVersion?: string;
  recovery?: ServerRecoveryHandlers;
  /**
   * Packaged shell: prepare this app's own runtime layout off the startup
   * attach path (injected by main, memoized so parallel starts share it).
   */
  ensureOwnRuntime?: () => Promise<RuntimeLayout>;
  /** Test/embedding hook overriding the §4.4 layout selection. */
  resolveSpawnLayout?: (own: RuntimeLayout) => Promise<RuntimeLayout | null> | RuntimeLayout | null;
  /** F4a: publish role directories when preparing the own runtime. */
  roleLayout?: boolean;
  /** How long a spawn waits for another shell's switch lock to clear. */
  lockGuardTimeoutMs?: number;
  /** Structured log sink; defaults to the module-level desktop log writer. */
  log?: (msg: string, data?: Record<string, string | number | boolean | null | undefined>) => void;
  /** Ownership recorded in the spawned server; CLI sets `cli`. */
  owner?: string;
  /** CLI rejects Electron-only runtime layouts with runtime_launcher_unavailable. */
  allowElectron?: boolean;
  /**
   * Optional OS service controller. When supplied and the controller reports
   * `installed_enabled`, starts go through the manager (stable links +
   * ensureStarted + health verification) instead of a detached child spawn.
   */
  service?: ServiceController;
  /**
   * Desktop shell: keep supervision timers and the spawned child referenced
   * so the Electron main loop wakes for them while the UI is idle. CLI leaves
   * this false so short-lived commands exit without clearing timers first.
   */
  holdEventLoop?: boolean;
}

export class LocalServer {
  mode: 'adopted' | 'spawned' | 'external' | 'stopped' | 'detached' | 'switching' = 'stopped';
  /** Who owns supervision of the current server process. */
  managedBy: 'shell' | 'service' = 'shell';
  private pid: number | null = null;
  private child: ChildProcess | null = null;
  private readonly options: LocalServerOptions;
  private adoptedBuildId: string | null = null;
  private adoptedLauncher: RuntimeLauncher | null = null;
  private adoptedNodeVersion: string | null = null;
  /** Identity of the current server, re-checked before signals and on loss. */
  private adoptedRecord: RecordedServer | null = null;
  /** Set once `start()` confirmed the child we spawned actually answers. */
  private supervised = false;
  /** Set while `stop()` is stopping the server on purpose. */
  private stopping = false;
  /** Set by `detach()`: cancel waits, stop supervising, never signal. */
  private detached = false;
  private exitListener: ((code: number | null, signal: NodeJS.Signals | null) => void) | null = null;
  private restartTimer: NodeJS.Timeout | null = null;
  private stableTimer: NodeJS.Timeout | null = null;
  /** Consecutive restarts since the server last stayed up. */
  private attempts = 0;
  /**
   * Bumped by `stop()` / `detach()`. A start that was already awaiting a probe,
   * a drain or the health check re-checks it before spawning, so a quit cannot
   * be overtaken by a detached server nobody supervises.
   */
  private generation = 0;
  /** Single-flight start: a second caller joins the one in progress. */
  private starting: Promise<'adopted' | 'spawned' | 'external'> | null = null;
  /** A restart that was due while the shell was quitting. */
  private pendingRestart = false;
  /** Liveness poll for a server we adopted instead of spawning. */
  private adoptedWatch: NodeJS.Timeout | null = null;
  /** Port the current server listens on (from injected HostPaths). */
  private activePort: number;
  /** Consecutive failed health checks, for throttled `server_health_failed`. */
  private healthFailures = 0;
  private lastHealthFailedLogAt = 0;
  private unverifiableWarned = false;
  /** Explicit layout for `startWithLayout` / rollback. */
  private explicitLayout: RuntimeLayout | null = null;
  /** Memoized own runtime preparation (shared across starts). */
  private ownLayoutPromise: Promise<RuntimeLayout> | null = null;
  /** lstart of the child we spawned, to reject reused pids on discard. */
  private spawnedStart: string | null = null;
  /** Poll timer while another shell performs a deferred switch. */
  private switchTimer: NodeJS.Timeout | null = null;
  private switchOldPid: number | null = null;
  private switchLogged = false;
  /** Service manager status read during the current start pass. */
  private lastServiceStatus: ServiceStatus | null = null;

  private readonly paths: HostPaths;
  private readonly host: HostAdapter;
  private readonly lookup: ClaimLookup;

  constructor(paths: HostPaths, host: HostAdapter, options: LocalServerOptions) {
    this.paths = paths;
    this.host = host;
    this.lookup = { alive: (pid) => host.isAlive(pid), identityOf: (pid) => host.identityOf(pid) };
    this.options = options;
    this.activePort = paths.port;
  }

  get external(): boolean {
    return this.mode === 'external';
  }

  get stopped(): boolean {
    return this.mode === 'stopped';
  }

  /** Build id of the server in use, when it reported one. */
  get serverBuildId(): string | null {
    return this.adoptedBuildId;
  }

  private log(msg: string, data: Record<string, string | number | boolean | null | undefined> = {}): void {
    if (this.options.log) {
      this.options.log(msg, data);
      return;
    }
    logDesktopEvent(msg, undefined, data);
  }

  private readInstance(): InstanceFile | null {
    const value = readJson<InstanceFile>(this.paths.instanceFile);
    if (!value || value.app !== 'hermit' || typeof value.pid !== 'number') return null;
    return value;
  }

  private readLock(): ReturnType<typeof parseInstanceLock> {
    return parseInstanceLock(readJson<unknown>(this.paths.instanceLockFile));
  }

  private isHermitServerPid(pid: number): boolean | null {
    return isHermitServer(pid, this.host);
  }

  private recordedStatus(
    record: RecordedOwner,
    options: { requireHermitCommand: boolean },
  ): ReturnType<typeof recordedProcessStatus> {
    return recordedProcessStatus(record, options, this.lookup);
  }

  private instanceClaimStatus(instance: InstanceFile): ReturnType<typeof recordedProcessStatus> {
    return this.recordedStatus(instance, { requireHermitCommand: true });
  }

  private async waitDead(pid: number, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!this.host.isAlive(pid)) return true;
      await sleep(100);
    }
    return !this.host.isAlive(pid);
  }

  /** Epoch ms the process started, from the host adapter's identity view. */
  private startedAtOf(pid: number): number {
    return this.host.identityOf(pid)?.startedAtMs ?? Number.NaN;
  }

  private describePortOccupant(): string {
    return this.host.describePort(this.paths.port) ?? tr('start.portInfoFailed', { port: this.paths.port });
  }

  private tryReadToken(): string | null {
    try {
      const value = readFileSync(this.paths.tokenFile, 'utf8').trim();
      return value || null;
    } catch {
      return null;
    }
  }

  private async probeInfo(port = this.activePort): Promise<ProbeInfo> {
    const token = this.tryReadToken();
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        signal: AbortSignal.timeout(1000),
      });
      if (response.status === 401 || response.status === 403) return { result: 'unauthorized' };
      const shuttingDown = response.headers.get(SHUTDOWN_HEADER) === '1';
      if (!response.ok) return { result: shuttingDown ? 'shuttingDown' : 'foreign' };
      const body = (await response.json()) as {
        app?: string;
        pid?: number;
        bootId?: string;
        buildId?: string;
        runtimeLauncher?: string;
      };
      if (body?.app !== 'hermit') return { result: 'foreign' };
      return {
        result: shuttingDown ? 'shuttingDown' : 'hermit',
        ...(typeof body.pid === 'number' ? { pid: body.pid } : {}),
        ...(typeof body.bootId === 'string' ? { bootId: body.bootId } : {}),
        ...(typeof body.buildId === 'string' ? { buildId: body.buildId } : {}),
        ...(body.runtimeLauncher === 'node' || body.runtimeLauncher === 'electron'
          ? { runtimeLauncher: body.runtimeLauncher }
          : {}),
      };
    } catch {
      return { result: 'down' };
    }
  }

  private async probe(port = this.activePort): Promise<ProbeResult> {
    return (await this.probeInfo(port)).result;
  }

  private async fetchHealthOn(port = this.activePort): Promise<ServerHealth | null> {
    const token = this.tryReadToken();
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        signal: AbortSignal.timeout(1500),
      });
      if (!response.ok) return null;
      const body = (await response.json()) as Record<string, unknown>;
      if (body.app !== 'hermit') return null;
      if (typeof body.activeRuns !== 'number' || typeof body.activeTasks !== 'number') return null;
      return {
        pid: typeof body.pid === 'number' ? body.pid : undefined,
        ...(typeof body.bootId === 'string' ? { bootId: body.bootId } : {}),
        ...(typeof body.buildId === 'string' ? { buildId: body.buildId } : {}),
        ...(typeof body.runtimeBuildKey === 'string' ? { runtimeBuildKey: body.runtimeBuildKey } : {}),
        ...(typeof body.runtimeBuiltAt === 'string' ? { runtimeBuiltAt: body.runtimeBuiltAt } : {}),
        ...(body.runtimeLauncher === 'node' || body.runtimeLauncher === 'electron'
          ? { runtimeLauncher: body.runtimeLauncher }
          : {}),
        ...(typeof body.runtimePlatform === 'string' ? { runtimePlatform: body.runtimePlatform } : {}),
        ...(typeof body.runtimeArch === 'string' ? { runtimeArch: body.runtimeArch } : {}),
        activeRuns: body.activeRuns,
        activeTasks: body.activeTasks,
        ...(typeof body.activeTerminals === 'number' ? { activeTerminals: body.activeTerminals } : {}),
      };
    } catch {
      return null;
    }
  }

  async start(): Promise<'adopted' | 'spawned' | 'external'> {
    return this.startInternal({ allowServiceFallback: true, requireService: false });
  }

  private startInternal(options: {
    allowServiceFallback: boolean;
    requireService: boolean;
  }): Promise<'adopted' | 'spawned' | 'external'> {
    if (this.starting) return this.starting;
    // An explicit start after detach or an explicit stop is a fresh user
    // intent: re-arm supervision and ignore any stale stop marker.
    this.detached = false;
    this.clearSwitchTimer();
    // A second call while our own server is up must not fall through to the
    // probe, which would "adopt" it and stop trusting its exit event (or the
    // service watch).
    const ownAlive =
      this.managedBy === 'service' ? this.pid !== null && this.host.isAlive(this.pid) : childRunning(this.child);
    if (this.mode === 'spawned' && this.supervised && ownAlive) {
      return Promise.resolve('spawned');
    }
    this.starting = this.runStart(options.allowServiceFallback, options.requireService).finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  /**
   * Start or adopt using an explicit runtime layout (deferred upgrade target
   * or rollback). `runStart` keeps its cleanup/wait path; spawn uses this
   * layout directly instead of selecting or copying the current stage.
   */
  async startWithLayout(layout: RuntimeLayout): Promise<'adopted' | 'spawned' | 'external'> {
    if (this.starting) return this.starting;
    this.detached = false;
    this.clearSwitchTimer();
    this.explicitLayout = layout;
    this.starting = this.runStart(false, false).finally(() => {
      this.explicitLayout = null;
      this.starting = null;
    });
    return this.starting;
  }

  /** Public view of the attached server for the upgrade coordinator. */
  identitySnapshot(): {
    mode: LocalServer['mode'];
    managedBy: 'shell' | 'service';
    pid: number | null;
    port: number;
    bootId?: string;
    processStart?: string;
    startedAt?: string;
    buildId: string | null;
  } {
    return {
      mode: this.mode,
      managedBy: this.managedBy,
      pid: this.pid,
      port: this.activePort,
      ...(this.adoptedRecord?.bootId ? { bootId: this.adoptedRecord.bootId } : {}),
      ...(this.adoptedRecord?.processStart ? { processStart: this.adoptedRecord.processStart } : {}),
      ...(this.adoptedRecord?.startedAt ? { startedAt: this.adoptedRecord.startedAt } : {}),
      buildId: this.adoptedBuildId,
    };
  }

  /** Capability set of the currently attached server, or null when unknown. */
  async capabilities(): Promise<Set<string> | null> {
    if (this.mode === 'external' || this.mode === 'stopped' || this.mode === 'detached' || this.mode === 'switching') {
      return null;
    }
    return this.readCapabilities(this.activePort);
  }

  private assertCurrent(generation: number): void {
    if (generation !== this.generation) throw new Error('server start cancelled');
  }

  private appVersion(): string {
    return this.options.appVersion ?? 'unknown';
  }

  /** Remove a marker naming a process that is already gone or mismatched. */
  private cleanupStaleStopMarker(): void {
    const marker = readServerStopMarker(this.paths.stopMarkerFile);
    if (!marker) return;
    const status = this.recordedStatus(marker, { requireHermitCommand: true });
    if (status === 'stale') removeServerStopMarker(this.paths.stopMarkerFile);
  }

  private attachFailure(reason: AttachFailureReason, port: number, pid?: number): Error {
    this.log('server_attach_failed', {
      reason,
      serverPort: port,
      appVersion: this.appVersion(),
      ...(pid !== undefined ? { pid } : {}),
    });
    const withCode = (error: Error, code: string): Error => {
      (error as Error & { code?: string }).code = code;
      return error;
    };
    if (reason === 'token_mismatch')
      return withCode(new Error(tr('start.tokenMismatch', { pid: pid ?? 0 })), 'token_mismatch');
    if (reason === 'port_foreign') {
      return withCode(
        new Error(
          pid !== undefined
            ? tr('start.foreignOnRecordedPort', { port, detail: this.describePortOccupant() })
            : tr('start.portForeign', { port, detail: this.describePortOccupant() }),
        ),
        'port_foreign',
      );
    }
    if (reason === 'port_hermit') return withCode(new Error(tr('start.portHermit', { port })), 'port_hermit');
    if (reason === 'drain_timeout') return withCode(new Error(tr('start.drainTimeout', { port })), 'drain_timeout');
    return withCode(new Error(tr('start.unverifiable', { pid: pid ?? 0 })), 'unverifiable');
  }

  /** Log the attach result exactly once with the installer-facing fields. */
  private logAttach(mode: 'adopted' | 'spawned', pid: number, startedAtMs: number): void {
    this.log('server_attach', {
      mode,
      managedBy: this.managedBy,
      serverPid: pid,
      ...(this.adoptedBuildId ? { serverBuildId: this.adoptedBuildId } : {}),
      ...(this.adoptedLauncher ? { runtimeLauncher: this.adoptedLauncher } : {}),
      ...(this.adoptedNodeVersion ? { nodeVersion: this.adoptedNodeVersion } : {}),
      serverPort: this.activePort,
      appVersion: this.appVersion(),
      waitedMs: Math.max(0, Date.now() - startedAtMs),
    });
  }

  private layoutForPid(pid: number): RuntimeLayout | null {
    const identity = this.host.identityOf(pid);
    if (!identity) return null;
    const descriptor = serverDescriptorFromProcess(this.paths.home, identity.command);
    if (!descriptor) return null;
    return layoutFromDescriptor(this.paths.home, descriptor);
  }

  private alignLinksForLayout(layout: RuntimeLayout): AlignRuntimeLinksResult {
    if (!layout.runtimeDir) return { updated: [], skipped: [], failed: [] };
    return alignRuntimeLinks(layout, {
      platform: layout.platform,
      log: (msg, data) => this.log(msg, data),
    });
  }

  private adopt(
    decision: Extract<AttachDecision, { action: 'adopt' }>,
    probe: ProbeInfo,
    startedAtMs: number,
  ): 'adopted' {
    this.pid = decision.pid;
    this.activePort = decision.port;
    this.adoptedBuildId = decision.buildId ?? probe.buildId ?? null;
    this.adoptedRecord = {
      pid: decision.pid,
      ...(decision.startedAt ? { startedAt: decision.startedAt } : {}),
      ...(decision.processStart ? { processStart: decision.processStart } : {}),
      ...((decision.bootId ?? probe.bootId) ? { bootId: decision.bootId ?? probe.bootId } : {}),
    };
    this.mode = 'adopted';
    const serviceStatus = this.lastServiceStatus;
    const serviceManaged =
      serviceStatus?.state === 'installed_enabled' &&
      serviceStatus.managedRunning === true &&
      (serviceStatus.pid === undefined || serviceStatus.pid === decision.pid);
    this.managedBy = serviceManaged ? 'service' : 'shell';
    if (serviceStatus?.state === 'installed_enabled' && !serviceManaged) {
      this.log('service_handover_deferred', { reason: 'server_running' });
    }
    this.unverifiableWarned = false;
    const adoptedLayout = this.layoutForPid(decision.pid);
    this.adoptedLauncher = adoptedLayout?.launcher ?? probe.runtimeLauncher ?? 'electron';
    this.adoptedNodeVersion = adoptedLayout?.nodeVersion ?? null;
    if (adoptedLayout) {
      this.alignLinksForLayout(adoptedLayout);
      touchRuntimeMarker(adoptedLayout);
    }
    if (decision.owner === 'unverifiable') {
      this.log('server_identity_unverifiable', { serverPid: decision.pid, kept: true });
    }
    this.startAdoptedWatch(serviceManaged ? SERVICE_WATCH_INTERVAL_MS : undefined);
    this.logAttach('adopted', decision.pid, startedAtMs);
    return 'adopted';
  }

  private claimStatus(claim: {
    pid: number;
    processStart?: string;
    startedAt?: string;
  }): ReturnType<typeof recordedProcessStatus> {
    return this.recordedStatus(claim, { requireHermitCommand: true });
  }

  /**
   * Resolve a live/unverifiable recorded claim through the pure policy:
   * adopt healthy Hermits, wait inside the startup grace, and only recover
   * (never kill) unresponsive instances after their grace has expired.
   */
  private async resolveClaim(
    claim: AttachClaimView & { record: { pid: number; processStart?: string; startedAt?: string; bootId?: string } },
    generation: number,
    startedAtMs: number,
    drainDeadlines: WeakMap<object, number>,
  ): Promise<'adopted' | 'gone'> {
    for (;;) {
      this.assertCurrent(generation);
      const probe = await this.probeInfo(claim.port);
      this.assertCurrent(generation);
      const decision = decideExistingClaim({
        ...claim,
        probe: probe.result,
        healthPid: probe.pid,
        nowMs: Date.now(),
      });
      if (decision.action === 'adopt') {
        return this.adopt(decision, probe, startedAtMs);
      }
      if (decision.action === 'fail') {
        throw this.attachFailure(decision.reason, decision.port, decision.pid);
      }
      if (decision.action === 'recover_unresponsive') {
        const outcome = await this.recoverUnresponsive(claim, generation);
        if (outcome === 'stopped' || outcome === 'gone') return 'gone';
        throw this.attachFailure('unverifiable', claim.port, claim.pid);
      }
      if (decision.action === 'spawn') return 'gone';
      if (decision.reason === 'boot') {
        this.log('server_attach_waiting', {
          reason: 'boot',
          serverPid: claim.pid,
          waitedMs: Math.max(0, Date.now() - startedAtMs),
        });
        // Poll until the shared deadline (startedAt + STARTUP_GRACE_MS). Never
        // kill inside the grace window; once the deadline passes the loop
        // re-decides and only then routes to recover_unresponsive.
        while (Date.now() < decision.deadlineMs) {
          this.assertCurrent(generation);
          await sleep(WAIT_POLL_MS);
          this.assertCurrent(generation);
          const next = await this.probeInfo(claim.port);
          this.assertCurrent(generation);
          if (next.result !== 'down') break;
        }
        // If the process vanished meanwhile, stop resuming its claim.
        const status = this.claimStatus(claim.record);
        if (status === 'stale') return 'gone';
        continue;
      }
      // Drain wait: give the stopping server its budget, bounded by one
      // deadline per claim so a permanently draining listener times out.
      const deadlineKey = claim.record;
      const deadline = drainDeadlines.get(deadlineKey) ?? decision.deadlineMs;
      drainDeadlines.set(deadlineKey, deadline);
      this.log('server_attach_waiting', {
        reason: 'drain',
        serverPid: claim.pid,
        waitedMs: Math.max(0, Date.now() - startedAtMs),
      });
      while (Date.now() < deadline) {
        this.assertCurrent(generation);
        const current = await this.probeInfo(claim.port);
        this.assertCurrent(generation);
        if (current.result !== 'shuttingDown') break;
        await sleep(WAIT_POLL_MS);
      }
      const after = await this.probeInfo(claim.port);
      this.assertCurrent(generation);
      if (after.result === 'shuttingDown') {
        throw this.attachFailure('drain_timeout', claim.port, claim.pid);
      }
      const status = this.claimStatus(claim.record);
      if (status === 'stale') return 'gone';
    }
  }

  /**
   * Startup-time recovery of a wedged server past its grace window:
   * re-verify identity before every signal; SIGTERM → recheck → SIGKILL; then
   * reap registered children. An unverifiable identity is never signalled.
   */
  private async recoverUnresponsive(
    claim: {
      pid: number;
      port: number;
      record: { pid: number; processStart?: string; startedAt?: string; bootId?: string };
    },
    generation: number,
  ): Promise<'stopped' | 'gone' | 'unverifiable' | 'still_alive'> {
    const startedAt = Date.now();
    const initialStatus = this.recordedStatus(claim.record, { requireHermitCommand: true });
    if (initialStatus !== 'live') return initialStatus === 'unverifiable' ? 'unverifiable' : 'gone';
    this.log('server_recovery_stop', {
      serverPid: claim.pid,
      phase: 'term',
    });
    let pgid = this.host.identity.processGroupOf(claim.pid);
    let target = stopSignalTarget(claim.pid, pgid, this.host.platform);
    killTarget(target, 'SIGTERM');
    let killed = false;
    const termDeadline = Date.now() + UNRESPONSIVE_TERM_WAIT_MS;
    while (Date.now() < termDeadline) {
      if (!this.host.isAlive(claim.pid)) break;
      this.assertCurrent(generation);
      await sleep(WAIT_POLL_MS);
    }
    if (this.host.isAlive(claim.pid)) {
      const status = this.recordedStatus(claim.record, { requireHermitCommand: true });
      if (status !== 'live') {
        this.log('server_unresponsive_recovered', {
          serverPid: claim.pid,
          waitedMs: Date.now() - startedAt,
          signal: 'SIGTERM',
          result: status === 'unverifiable' ? 'unverifiable' : 'gone',
        });
        return status === 'unverifiable' ? 'unverifiable' : 'gone';
      }
      // Re-read the group of the still-matching process; only a leader is
      // signalled as a group.
      pgid = this.host.identity.processGroupOf(claim.pid);
      target = stopSignalTarget(claim.pid, pgid, this.host.platform);
      killTarget(target, 'SIGKILL');
      killed = true;
      const killDeadline = Date.now() + UNRESPONSIVE_KILL_WAIT_MS;
      while (Date.now() < killDeadline) {
        if (!this.host.isAlive(claim.pid)) break;
        this.assertCurrent(generation);
        await sleep(WAIT_POLL_MS);
      }
    }
    await this.reapRegistered();
    const gone = !this.host.isAlive(claim.pid);
    this.log('server_unresponsive_recovered', {
      serverPid: claim.pid,
      waitedMs: Date.now() - startedAt,
      signal: killed ? 'SIGKILL' : 'SIGTERM',
      result: gone ? 'stopped' : 'still_alive',
    });
    return gone ? 'stopped' : 'still_alive';
  }

  private async runStart(
    allowServiceFallback: boolean,
    requireService: boolean,
  ): Promise<'adopted' | 'spawned' | 'external'> {
    for (let pass = 0; pass < 3; pass += 1) {
      const result = await this.runStartOnce(allowServiceFallback, requireService);
      if (result !== 'retry') return result;
    }
    throw errorWithCode(new Error('server start retry exhausted'), 'instance_busy');
  }

  private async runStartOnce(
    allowServiceFallback: boolean,
    requireService: boolean,
  ): Promise<'adopted' | 'spawned' | 'external' | 'retry'> {
    if (this.options.dev) {
      this.mode = 'external';
      return 'external';
    }

    const generation = this.generation;
    const startedAt = Date.now();
    this.unverifiableWarned = false;
    this.cleanupStaleStopMarker();
    this.lastServiceStatus = await this.queryServiceStatus();
    this.assertCurrent(generation);

    const instance = this.readInstance();
    const lock = this.readLock();
    const lockExists = existsSync(this.paths.instanceLockFile);
    const instanceStatus = instance ? this.instanceClaimStatus(instance) : null;
    const lockStatus = lock
      ? this.recordedStatus(lock, { requireHermitCommand: !lock.processStart })
      : lockExists
        ? 'stale'
        : null;
    const cleanup = planStaleCleanup({ instanceStatus, lockStatus });
    if (cleanup.clearInstance && instance) {
      try {
        unlinkSync(this.paths.instanceFile);
      } catch {
        /* already gone */
      }
      this.log('server_stale_claim', { pid: instance.pid, kind: 'server_json', result: 'cleared' });
    }
    if (cleanup.clearLock) {
      clearStaleInstanceLock(this.paths.instanceLockFile, this.lookup);
      if (lock) this.log('server_stale_claim', { pid: lock.pid, kind: 'lock', result: 'cleared' });
    }

    // Live lock ownership wins over a conflicting server.json. Without a lock,
    // a live server.json claim is the next authority; an unverifiable claim is
    // only considered for adopting an already healthy Hermit, never for killing.
    type Claim = AttachClaimView & {
      record: { pid: number; processStart?: string; startedAt?: string; bootId?: string };
    };
    let claim: Claim | null = null;
    if (lock && lockStatus === 'live') {
      const sameInstance = instance && instance.pid === lock.pid;
      claim = {
        owner: 'lock',
        status: 'live',
        pid: lock.pid,
        port: this.paths.port,
        ...(sameInstance && instance.buildId ? { buildId: instance.buildId } : {}),
        bootId: lock.bootId,
        ...(lock.processStart ? { processStart: lock.processStart } : {}),
        startedAt: lock.startedAt,
        startedAtMs: recordedStartMs(lock),
        record: {
          pid: lock.pid,
          ...(lock.processStart ? { processStart: lock.processStart } : {}),
          startedAt: lock.startedAt,
          bootId: lock.bootId,
        },
      };
    } else if (instance && instanceStatus === 'live') {
      const port = instance.port || this.paths.port;
      claim = {
        owner: 'instance',
        status: 'live',
        pid: instance.pid,
        port,
        ...(instance.buildId ? { buildId: instance.buildId } : {}),
        ...(instance.bootId ? { bootId: instance.bootId } : {}),
        ...(instance.processStart ? { processStart: instance.processStart } : {}),
        ...(instance.startedAt ? { startedAt: instance.startedAt } : {}),
        startedAtMs: recordedStartMs(instance),
        record: {
          pid: instance.pid,
          ...(instance.processStart ? { processStart: instance.processStart } : {}),
          ...(instance.startedAt ? { startedAt: instance.startedAt } : {}),
          ...(instance.bootId ? { bootId: instance.bootId } : {}),
        },
      };
    } else if (instance && instanceStatus === 'unverifiable') {
      const port = instance.port || this.paths.port;
      claim = {
        owner: 'instance',
        status: 'unverifiable',
        pid: instance.pid,
        port,
        ...(instance.buildId ? { buildId: instance.buildId } : {}),
        ...(instance.bootId ? { bootId: instance.bootId } : {}),
        ...(instance.processStart ? { processStart: instance.processStart } : {}),
        ...(instance.startedAt ? { startedAt: instance.startedAt } : {}),
        startedAtMs: recordedStartMs(instance),
        record: {
          pid: instance.pid,
          ...(instance.processStart ? { processStart: instance.processStart } : {}),
          ...(instance.startedAt ? { startedAt: instance.startedAt } : {}),
          ...(instance.bootId ? { bootId: instance.bootId } : {}),
        },
      };
    } else if (lock && lockStatus === 'unverifiable') {
      claim = {
        owner: 'lock',
        status: 'unverifiable',
        pid: lock.pid,
        port: this.paths.port,
        bootId: lock.bootId,
        ...(lock.processStart ? { processStart: lock.processStart } : {}),
        startedAt: lock.startedAt,
        startedAtMs: recordedStartMs(lock),
        record: {
          pid: lock.pid,
          ...(lock.processStart ? { processStart: lock.processStart } : {}),
          startedAt: lock.startedAt,
          bootId: lock.bootId,
        },
      };
    }

    if (claim) {
      const resolved = await this.resolveClaim(claim, generation, startedAt, new WeakMap());
      if (resolved === 'adopted') return 'adopted';
      this.assertCurrent(generation);
    }

    // No live claim owns the port now. Decide from the configured port only:
    // another Hermit is never adopted/touched, a foreign listener is never
    // touched, a draining one is waited out, and a free port is spawned.
    for (;;) {
      this.assertCurrent(generation);
      let probe = await this.probeInfo(this.paths.port);
      if (probe.result === 'down') {
        // Cold start can abort the first loopback probe while runtime
        // preparation blocks the main thread; confirm once so a live
        // listener is never mistaken for a free port and spawned over.
        probe = await this.probeInfo(this.paths.port);
      }
      this.assertCurrent(generation);
      const decision = decideUnclaimedPort({
        probe: probe.result,
        port: this.paths.port,
        healthPid: probe.pid,
        nowMs: Date.now(),
      });
      if (decision.action === 'spawn') break;
      if (decision.action === 'fail') {
        throw this.attachFailure(decision.reason, decision.port, decision.pid);
      }
      if (decision.action === 'wait') {
        if (decision.reason === 'drain') {
          this.log('server_attach_waiting', {
            reason: 'drain',
            ...(decision.pid !== undefined ? { serverPid: decision.pid } : {}),
            waitedMs: Math.max(0, Date.now() - startedAt),
          });
          while (Date.now() < decision.deadlineMs) {
            this.assertCurrent(generation);
            await sleep(WAIT_POLL_MS);
            this.assertCurrent(generation);
            const next = await this.probeInfo(this.paths.port);
            this.assertCurrent(generation);
            if (next.result !== 'shuttingDown') break;
          }
          const after = await this.probeInfo(this.paths.port);
          this.assertCurrent(generation);
          if (after.result === 'shuttingDown') {
            throw this.attachFailure('drain_timeout', this.paths.port, decision.pid);
          }
          continue;
        }
        // An unclaimed port has no startup grace to wait out.
        throw this.attachFailure('unverifiable', this.paths.port, decision.pid);
      }
      break;
    }

    this.assertCurrent(generation);
    // Another shell may be switching runtimes: wait for its lock to clear or
    // for the new server to appear before choosing/spawning a layout.
    const guard = await this.spawnGuard(generation);
    this.assertCurrent(generation);
    if (guard === 'retry') return 'retry';

    let layout: RuntimeLayout | null;
    let spawnedLayout: RuntimeLayout | null = null;
    // GC must not delete the selected layout between selection and spawn/fork:
    // hold the short ops lock for this window. Startup waits at most 5s and
    // then proceeds (startup priority; GC re-verifies before deleting).
    const opsLock = await acquireRuntimeOpsLock(this.paths, this.host, { waitMs: 5_000 });
    try {
      try {
        layout = await this.resolveSpawnLayout();
      } catch (error) {
        this.log('server_attach_failed', {
          reason: 'spawn_failed',
          serverPort: this.paths.port,
          appVersion: this.appVersion(),
          ...(this.pid !== null ? { pid: this.pid } : {}),
        });
        throw errorWithCode(error instanceof Error ? error : new Error(String(error)), 'spawn_failed');
      }
      this.assertCurrent(generation);
      if (this.options.service && !this.paths.stageDirect) {
        const serviceStatus = this.lastServiceStatus;
        if (requireService && serviceStatus?.state !== 'installed_enabled') {
          const reason = 'not_enabled';
          this.log('service_start_failed', {
            kind: serviceStatus?.kind ?? this.options.service.kind ?? 'unknown',
            targetBuildKey: layout?.buildKey,
            result: 'failed',
            reason,
            durationMs: 0,
          });
          throw errorWithCode(new Error(tr('service.startFailed', { reason })), 'service_start_failed');
        }
        if (serviceStatus?.state === 'installed_enabled' && layout) {
          const outcome = await this.startViaService(
            layout,
            serviceStatus,
            generation,
            startedAt,
            allowServiceFallback,
          );
          if (outcome === 'started') return 'spawned';
        }
      }
      try {
        spawnedLayout = await this.spawnServer(layout);
      } catch (error) {
        const base = error instanceof Error ? error : new Error(String(error));
        const innerCode = upgradeErrorCodeOf(base);
        const code = errorWithCode(base, innerCode ?? 'spawn_failed');
        this.log('server_attach_failed', {
          reason: upgradeErrorCodeOf(code) ?? 'spawn_failed',
          serverPort: this.paths.port,
          appVersion: this.appVersion(),
          ...(this.pid !== null ? { pid: this.pid } : {}),
        });
        throw code;
      }
    } finally {
      opsLock?.release();
    }
    const child = this.child;
    try {
      await this.waitReady(STARTUP_GRACE_MS, generation, child);
    } catch (error) {
      if (this.detached) {
        // detach() only abandons the wait; the freshly spawned server keeps
        // its own guard and lock and stays alive.
        throw error;
      }
      const code = upgradeErrorCodeOf(error) ?? 'not_ready';
      this.log('server_attach_failed', {
        reason: code,
        serverPort: this.paths.port,
        appVersion: this.appVersion(),
        ...(this.pid !== null ? { pid: this.pid } : {}),
      });
      // A child that never answered must not outlive this failed start: the
      // supervisor would either adopt it or race it on the next attempt.
      await this.discardSpawned();
      throw errorWithCode(error instanceof Error ? error : new Error(String(error)), code);
    }
    if (this.detached) throw new Error('server start cancelled');
    this.assertCurrent(generation);
    // The port answering is not enough: another Hermit (a stale copy, an
    // adopted server) can hold it while our child exits on the collision.
    if (!child || this.child !== child || !childRunning(child)) {
      this.log('server_attach_failed', {
        reason: 'exited',
        serverPort: this.paths.port,
        appVersion: this.appVersion(),
        ...(this.pid !== null ? { pid: this.pid } : {}),
      });
      await this.discardSpawned();
      throw errorWithCode(new Error(tr('start.exited')), 'exited');
    }
    const health = await this.health();
    this.assertCurrent(generation);
    if (!health) {
      this.log('server_attach_failed', {
        reason: 'health_invalid',
        serverPort: this.paths.port,
        appVersion: this.appVersion(),
        ...(this.pid !== null ? { pid: this.pid } : {}),
      });
      await this.discardSpawned();
      throw errorWithCode(new Error(tr('start.wrongInstance')), 'health_invalid');
    }
    if (health.pid !== undefined && health.pid !== this.pid) {
      this.log('server_attach_failed', {
        reason: 'wrong_instance',
        serverPort: this.paths.port,
        appVersion: this.appVersion(),
        ...(this.pid !== null ? { pid: this.pid } : {}),
      });
      await this.discardSpawned();
      throw errorWithCode(new Error(tr('start.wrongInstance')), 'wrong_instance');
    }
    if (spawnedLayout && !this.spawnedRuntimeMatches(spawnedLayout, health, this.pid)) {
      this.log('server_attach_failed', {
        reason: 'runtime_mismatch',
        serverPort: this.paths.port,
        appVersion: this.appVersion(),
        ...(this.pid !== null ? { pid: this.pid } : {}),
      });
      await this.discardSpawned();
      throw errorWithCode(new Error(tr('start.wrongInstance')), 'runtime_mismatch');
    }
    const spawnedPid = this.pid;
    if (spawnedPid === null) throw errorWithCode(new Error(tr('start.exited')), 'exited');
    const instanceAfter = this.readInstance();
    const processStart = this.host.identityOf(spawnedPid)?.startToken ?? instanceAfter?.processStart;
    this.adoptedRecord = {
      pid: spawnedPid,
      ...(processStart ? { processStart } : {}),
      ...(instanceAfter?.startedAt ? { startedAt: instanceAfter.startedAt } : {}),
      ...((health.bootId ?? instanceAfter?.bootId) ? { bootId: health.bootId ?? instanceAfter?.bootId } : {}),
    };
    this.activePort = this.paths.port;
    this.mode = 'spawned';
    this.supervised = true;
    this.unverifiableWarned = false;
    if (spawnedLayout?.buildId) this.adoptedBuildId = spawnedLayout.buildId;
    this.adoptedLauncher = spawnedLayout?.launcher ?? health.runtimeLauncher ?? 'electron';
    this.adoptedNodeVersion = spawnedLayout?.nodeVersion ?? null;
    this.armStableTimer();
    this.logAttach('spawned', spawnedPid, startedAt);
    return 'spawned';
  }

  private async queryServiceStatus(): Promise<ServiceStatus | null> {
    const service = this.options.service;
    if (!service || this.paths.stageDirect) return null;
    try {
      const status = await service.status();
      if (status.state === 'unavailable') {
        this.log('service_status_unavailable', {
          kind: status.kind ?? service.kind ?? 'unknown',
          reason: status.reason ?? 'unavailable',
        });
      }
      return status;
    } catch {
      this.log('service_status_unavailable', { kind: service.kind ?? 'unknown', reason: 'exception' });
      return null;
    }
  }

  private serviceHealthMatches(layout: RuntimeLayout, health: ServerHealth): boolean {
    if (health.runtimeBuildKey !== layout.buildKey) return false;
    if (health.runtimeLauncher !== layout.launcher) return false;
    if (health.runtimePlatform !== layout.platform) return false;
    if (health.runtimeArch !== layout.arch) return false;
    if (layout.buildId && health.buildId !== layout.buildId) return false;
    return true;
  }

  private async waitServiceHealth(
    layout: RuntimeLayout,
    generation: number,
    startedAtMs: number,
  ): Promise<{ ok: true; pid: number; health: ServerHealth } | { ok: false; reason: string }> {
    const deadline = startedAtMs + STARTUP_GRACE_MS;
    let lastReason = 'start_timeout';
    for (;;) {
      this.assertCurrent(generation);
      const probe = await this.probeInfo(this.paths.port);
      if (probe.result === 'hermit') {
        const health = await this.fetchHealthOn(this.paths.port);
        if (health && typeof health.pid === 'number' && health.pid > 0) {
          if (!this.serviceHealthMatches(layout, health)) {
            lastReason = 'runtime_mismatch';
          } else if (!this.host.isAlive(health.pid)) {
            lastReason = 'pid_exited';
          } else {
            const identity = this.host.identityOf(health.pid);
            const descriptor =
              identity && isHermitServer(health.pid, this.host) === true
                ? serverDescriptorFromProcess(this.paths.home, identity.command)
                : null;
            if (descriptor && descriptor.buildKey === layout.buildKey) {
              return { ok: true, pid: health.pid, health };
            }
            lastReason = 'identity_mismatch';
          }
        }
      }
      if (Date.now() >= deadline) return { ok: false, reason: lastReason };
      await sleep(WAIT_POLL_MS);
      this.assertCurrent(generation);
    }
  }

  private serviceStartFailed(
    kind: string,
    targetBuildKey: string | undefined,
    reason: string,
    durationMs: number,
    allowFallback: boolean,
  ): 'fallback' {
    this.log('service_start_failed', {
      kind,
      ...(targetBuildKey ? { targetBuildKey } : {}),
      result: 'failed',
      reason,
      durationMs,
    });
    if (allowFallback) {
      this.note(`service start failed (${reason}); falling back to detached spawn`);
      return 'fallback';
    }
    throw errorWithCode(new Error(tr('service.startFailed', { reason })), 'service_start_failed');
  }

  /**
   * Start through the OS service manager: update stable links, ask the
   * manager to start the unit (idempotent), then wait until the listener is a
   * live Hermit process whose runtime marker matches the target layout.
   */
  private async startViaService(
    layout: RuntimeLayout,
    status: ServiceStatus,
    generation: number,
    startedAt: number,
    allowFallback: boolean,
  ): Promise<'started' | 'fallback'> {
    const service = this.options.service;
    if (!service) return 'fallback';
    const kind = status.kind ?? service.kind ?? 'unknown';
    const targetBuildKey = layout.buildKey;
    if (layout.launcher !== 'node') {
      this.log('service_target_incompatible', { launcher: layout.launcher, activeBuildKey: targetBuildKey });
      if (this.options.allowElectron === false) {
        throw errorWithCode(new Error(tr('service.targetIncompatible')), 'service_target_incompatible');
      }
      return 'fallback';
    }
    const begin = Date.now();
    if (!layout.runtimeDir || !layoutIsComplete(layout) || !layout.nodeBinary || !existsSync(layout.nodeBinary)) {
      return this.serviceStartFailed(kind, targetBuildKey, 'target_invalid', Date.now() - begin, allowFallback);
    }
    const links = this.alignLinksForLayout(layout);
    if (links.failed.length > 0) {
      return this.serviceStartFailed(kind, targetBuildKey, 'link_failed', Date.now() - begin, allowFallback);
    }
    this.log('service_start_requested', { kind, targetBuildKey });
    let outcome: { ok: boolean; reason?: string };
    try {
      outcome = await service.ensureStarted();
    } catch {
      outcome = { ok: false, reason: 'exception' };
    }
    if (!outcome.ok) {
      return this.serviceStartFailed(
        kind,
        targetBuildKey,
        outcome.reason ?? 'command_failed',
        Date.now() - begin,
        allowFallback,
      );
    }
    const ready = await this.waitServiceHealth(layout, generation, startedAt);
    if (!ready.ok) {
      return this.serviceStartFailed(kind, targetBuildKey, ready.reason, Date.now() - begin, allowFallback);
    }
    if (this.detached) throw new Error('server start cancelled');
    this.assertCurrent(generation);
    const instanceAfter = this.readInstance();
    const identity = this.host.identityOf(ready.pid);
    const processStart = identity?.startToken ?? instanceAfter?.processStart;
    this.pid = ready.pid;
    this.child = null;
    this.spawnedStart = null;
    this.adoptedRecord = {
      pid: ready.pid,
      ...(processStart ? { processStart } : {}),
      ...(instanceAfter?.startedAt ? { startedAt: instanceAfter.startedAt } : {}),
      ...((ready.health.bootId ?? instanceAfter?.bootId)
        ? { bootId: ready.health.bootId ?? instanceAfter?.bootId }
        : {}),
    };
    this.activePort = this.paths.port;
    this.adoptedBuildId = layout.buildId || ready.health.buildId || null;
    this.adoptedLauncher = layout.launcher;
    this.adoptedNodeVersion = layout.nodeVersion ?? null;
    this.mode = 'spawned';
    this.managedBy = 'service';
    this.supervised = true;
    this.stopping = false;
    this.unverifiableWarned = false;
    this.startAdoptedWatch(SERVICE_WATCH_INTERVAL_MS);
    this.armStableTimer();
    this.logAttach('spawned', ready.pid, startedAt);
    touchRuntimeMarker(layout);
    return 'started';
  }

  private async getOwnLayout(): Promise<RuntimeLayout> {
    if (this.ownLayoutPromise) return this.ownLayoutPromise;
    const promise = (async () => {
      if (this.paths.stageDirect) {
        const stage = this.paths.stageServerDir;
        const sourceEntry = path.join(stage, 'src', 'index.ts');
        if (!existsSync(sourceEntry)) throw new Error(tr('start.serverMissing', { stage }));
        return directStageLayout(stage, this.options.buildId);
      }
      if (this.options.ensureOwnRuntime) return this.options.ensureOwnRuntime();
      const stage = this.paths.stageServerDir;
      const sourceEntry = path.join(stage, 'src', 'index.ts');
      if (!existsSync(sourceEntry)) throw new Error(tr('start.serverMissing', { stage }));
      return ensureRuntimeAsync({
        stageRoot: this.paths.stageRoot,
        home: this.paths.home,
        buildId: this.options.buildId,
        ...(this.options.roleLayout ? { roleLayout: true } : {}),
      });
    })();
    this.ownLayoutPromise = promise;
    promise.catch(() => {
      if (this.ownLayoutPromise === promise) this.ownLayoutPromise = null;
    });
    return promise;
  }

  private async resolveSpawnLayout(): Promise<RuntimeLayout> {
    if (this.explicitLayout) return this.explicitLayout;
    let own: RuntimeLayout;
    try {
      own = await this.getOwnLayout();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.note(`server runtime unavailable: ${detail}`);
      throw errorWithCode(new Error(tr('start.runtimeUnavailable', { detail })), 'spawn_failed');
    }
    if (this.options.resolveSpawnLayout) {
      const resolved = await this.options.resolveSpawnLayout(own);
      return resolved ?? own;
    }
    const read = readUpgradeState(this.paths.home);
    const state: UpgradeStateV1 | null = read.state ?? null;
    if (!state) return own;
    const ownDescriptor = descriptorFromLayout(own, this.paths.home);
    const selection = selectStartupLayout({
      pending: state.pending,
      active: state.active,
      own: ownDescriptor,
      isValid: (descriptor) => {
        const layout = layoutFromDescriptor(this.paths.home, descriptor);
        return layout !== null && layoutIsComplete(layout);
      },
    });
    if (selection.source === 'own') {
      if (selection.valid) return own;
      // A failed pending target must never be retried by an ordinary start,
      // even when it is this shell's own runtime: report instead of spawning.
      if (isFailedPendingTarget(state.pending, ownDescriptor)) {
        throw errorWithCode(new Error(tr('start.noUsableRuntime')), 'spawn_failed');
      }
      return own;
    }
    const layout = layoutFromDescriptor(this.paths.home, selection.descriptor);
    if (!layout || !layoutIsComplete(layout)) return own;
    if (layout.runtimeDir && own.runtimeDir && layout.runtimeDir === own.runtimeDir) return own;
    return layout;
  }

  private async spawnGuard(generation: number): Promise<'proceed' | 'retry'> {
    const read = readUpgradeLock(this.paths.home);
    if (read.status !== 'present') return 'proceed';
    if (!isLockHeldLocal(read.holder)) return 'proceed';
    if (read.lock.owner.pid === process.pid) return 'proceed';
    // Own runtime comparison: an old shell must not spawn its own runtime
    // while another shell is switching to a newer target.
    let own: RuntimeLayout | null = null;
    try {
      own = await this.getOwnLayout();
    } catch {
      own = null;
    }
    if (own && own.buildKey === read.lock.target.buildKey) return 'proceed';
    const deadline = Date.now() + (this.options.lockGuardTimeoutMs ?? 30_000);
    while (Date.now() < deadline) {
      this.assertCurrent(generation);
      const probe = await this.probeInfo(this.paths.port);
      this.assertCurrent(generation);
      if (probe.result === 'hermit') return 'retry';
      const current = readUpgradeLock(this.paths.home);
      if (current.status !== 'present' || !isLockHeldLocal(current.holder) || current.lock.owner.pid === process.pid) {
        return 'proceed';
      }
      await sleep(150);
    }
    throw errorWithCode(new Error('server switch in progress'), 'instance_busy');
  }

  private spawnedRuntimeMatches(layout: RuntimeLayout, health: ServerHealth, pid: number | null): boolean {
    if (health.runtimeLauncher !== undefined && health.runtimeLauncher !== layout.launcher) return false;
    if (health.buildId !== undefined && layout.buildId && health.buildId !== layout.buildId) return false;
    if (health.runtimeBuildKey !== undefined) {
      return health.runtimeBuildKey === layout.buildKey;
    }
    if (pid === null) return false;
    const identity = this.host.identityOf(pid);
    if (!identity) return true;
    return identity.command.includes(layout.entry);
  }

  private async spawnServer(layoutOverride: RuntimeLayout | null): Promise<RuntimeLayout> {
    mkdirSync(this.paths.logsDir, { recursive: true });
    rotateLog(this.paths.logFile);

    const layout = layoutOverride ?? (await this.resolveSpawnLayout());
    const entry = layout.entry;
    const cwd = layout.serverDir;
    if (!existsSync(entry)) {
      throw errorWithCode(new Error(tr('start.serverMissing', { stage: cwd })), 'spawn_failed');
    }
    this.note(`server runtime ready build=${layout.buildKey} path=${layout.buildDir}`);
    const buildId = layout.buildId || this.options.buildId;
    // The shell that launched the app may carry experiments; the formal
    // instance gets its own, explicit configuration. `launchCommand` scrubs
    // those keys and sets PORT/HOST/HERMIT_* plus the launcher-specific env.
    const command = launchCommand(layout, {
      env: process.env,
      envPath: this.options.envPath,
      port: this.paths.port,
      stateDir: this.paths.home,
      configFile: this.paths.configFile,
      logFile: this.paths.logFile,
      buildId,
      owner: this.options.owner ?? 'desktop',
      allowElectron: this.options.allowElectron,
    });
    this.alignLinksForLayout(layout);

    const fd = openSync(this.paths.logFile, 'a');
    let child;
    try {
      // `--import tsx` runs src/index.ts in place: one process writes
      // server.json, so the spawned pid is the pid that owns the instance.
      child = spawn(command.executable, command.args, {
        cwd: command.cwd,
        env: command.env,
        detached: command.detached,
        windowsHide: command.windowsHide,
        stdio: ['ignore', fd, fd],
      });
    } finally {
      closeSync(fd);
    }
    if (!this.options.holdEventLoop) child.unref();
    if (!child.pid) throw errorWithCode(new Error(tr('start.spawnFailed')), 'spawn_failed');
    this.managedBy = 'shell';
    this.child = child;
    this.pid = child.pid;
    this.adoptedRecord = { pid: child.pid };
    this.adoptedBuildId = buildId;
    this.adoptedLauncher = layout.launcher;
    this.adoptedNodeVersion = layout.nodeVersion ?? null;
    this.spawnedStart = this.host.identityOf(child.pid)?.startToken ?? null;
    // `unref()` only detaches the handle from the event loop; the exit event
    // still fires, and it is the whole basis of supervision. The desktop
    // shell keeps the child referenced (see holdEventLoop) so an idle main
    // loop still delivers it.
    this.exitListener = (code, signal) => this.handleExit(child, code, signal);
    child.once('exit', this.exitListener);
    touchRuntimeMarker(layout);
    return layout;
  }

  /**
   * The spawned server is gone. An exit after an explicit stop marker (or our
   * own `stop()` call) enters `stopped` and never restarts; anything else is
   * contested only after re-reading the marker, then restarted with backoff.
   */
  private handleExit(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.child !== child) return;
    this.child = null;
    const record = this.adoptedRecord;
    this.exitListener = null;
    this.pid = null;
    this.adoptedRecord = null;
    this.clearStableTimer();
    const unexpected = this.supervised && !this.stopping && !this.detached;
    this.supervised = false;
    if (!unexpected) return;
    const sid = record?.pid ?? child.pid ?? null;
    const marker = sid !== null ? readServerStopMarker(this.paths.stopMarkerFile) : null;
    const matched = marker !== null && record !== null && stopMarkerMatchesTarget(marker, record);
    const lockRead = readUpgradeLock(this.paths.home);
    const switching = detectSwitchInProgress({
      serverPid: sid,
      marker: marker ? { reason: marker.reason, matches: matched } : null,
      lock: lockRead.status === 'present' ? lockRead.lock : null,
      lockHolder: lockRead.status === 'present' ? lockRead.holder : null,
    });
    if (switching.switching && sid !== null) {
      this.enterSwitching(sid, switching.reason ?? 'lock');
      return;
    }
    if (matched && marker) {
      this.enterStopped(marker);
      return;
    }
    this.log('server_lost', {
      serverPid: sid ?? 0,
      mode: 'spawned',
      reason: 'exit',
    });
    this.note(`server exited unexpectedly (${signal ? `signal ${signal}` : `code ${code}`}); scheduling restart`);
    this.scheduleRestart();
  }

  private enterStopped(marker: ServerStopMarker | null): void {
    this.clearSwitchTimer();
    this.stopAdoptedWatch();
    this.clearRestartTimer();
    this.clearStableTimer();
    this.pendingRestart = false;
    this.supervised = false;
    this.pid = null;
    this.adoptedRecord = null;
    this.child?.unref?.();
    this.child = null;
    this.mode = 'stopped';
    this.managedBy = 'shell';
    if (marker) {
      this.log('server_intentional_stop_detected', {
        serverPid: marker.pid,
        requestedAt: marker.requestedAt,
        reason: marker.reason,
      });
      try {
        this.options.recovery?.onStopped?.({
          pid: marker.pid,
          requestedAt: marker.requestedAt,
          reason: marker.reason,
        });
      } catch (callbackError) {
        console.warn('[server] onStopped 回调失败', callbackError);
      }
    }
  }

  private canRestart(): boolean {
    return this.options.recovery?.canRestart?.() !== false;
  }

  private notifyGaveUp(error: Error): void {
    try {
      this.options.recovery?.onGaveUp?.(error, this.attempts);
    } catch (callbackError) {
      console.warn('[server] onGaveUp 回调失败', callbackError);
    }
  }

  private scheduleRestart(): void {
    if (this.restartTimer || this.stopping) return;
    if (!this.canRestart()) {
      // The quit handshake owns the app right now; `resumeSupervision()` picks
      // the request up again if the user cancels.
      this.pendingRestart = true;
      return;
    }
    if (this.attempts >= MAX_RESTART_ATTEMPTS) {
      // A restart can succeed and then crash again before the stable window;
      // the budget is spent here, not in `recover()`'s catch. Say so instead
      // of logging "scheduling restart" and going quiet.
      this.pendingRestart = false;
      const error = new Error(tr(this.managedBy === 'service' ? 'start.gaveUpService' : 'start.gaveUp'));
      this.note('restart budget exhausted; giving up');
      this.log('server_recovery_gave_up', { attempts: this.attempts, reason: 'budget_exhausted' });
      this.notifyGaveUp(error);
      return;
    }
    this.attempts += 1;
    this.pendingRestart = false;
    const delay = restartDelay(this.attempts);
    this.note(`restart attempt ${this.attempts}/${MAX_RESTART_ATTEMPTS} in ${delay}ms`);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      void this.recover();
    }, delay);
    this.maybeUnref(this.restartTimer);
  }

  /** Unref a supervision timer unless the shell must keep the main loop waking. */
  private maybeUnref(timer: NodeJS.Timeout): void {
    if (!this.options.holdEventLoop) timer.unref?.();
  }

  private async recover(): Promise<void> {
    if (this.stopping) return;
    if (!this.canRestart()) {
      this.pendingRestart = true;
      return;
    }
    const serviceManaged = this.managedBy === 'service';
    try {
      await this.startInternal({ allowServiceFallback: false, requireService: serviceManaged });
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.note(`restart attempt ${this.attempts} failed: ${failure.message}`);
      if (!this.canRestart()) {
        this.pendingRestart = true;
        return;
      }
      if (this.attempts >= MAX_RESTART_ATTEMPTS) {
        this.log('server_recovery_gave_up', { attempts: this.attempts, reason: 'start_failed' });
        this.notifyGaveUp(this.managedBy === 'service' ? new Error(tr('start.gaveUpService')) : failure);
        return;
      }
      this.scheduleRestart();
      return;
    }
    // The quit handshake may have started while the child was coming up; its
    // own `stop()` takes the child down, and no window reload is wanted.
    if (!this.canRestart()) return;
    this.note(`server recovered on attempt ${this.attempts}`);
    this.log('server_recovered', {
      mode: this.mode,
      serverPid: this.pid ?? 0,
      attempts: this.attempts,
    });
    this.notifyRestarted();
  }

  private notifyRestarted(): void {
    try {
      this.options.recovery?.onRestarted?.();
    } catch (callbackError) {
      console.warn('[server] onRestarted 回调失败', callbackError);
    }
  }

  /** The shell's quit was cancelled: run the restart it deferred. */
  resumeSupervision(): void {
    if (!this.pendingRestart) return;
    this.pendingRestart = false;
    if (this.stopping || this.options.dev) return;
    this.scheduleRestart();
  }

  /**
   * An adopted server is not our child, so `exit` never fires for it. Poll
   * every 10s, re-checking its recorded process identity (not just pid
   * liveness) and reading the stop marker before scheduling any restart.
   */
  private startAdoptedWatch(intervalMs = ADOPTED_WATCH_INTERVAL_MS): void {
    this.stopAdoptedWatch();
    this.adoptedWatch = setInterval(() => this.checkAdopted(), intervalMs);
    this.maybeUnref(this.adoptedWatch);
  }

  private checkAdopted(): void {
    const watchingService = this.mode === 'spawned' && this.managedBy === 'service';
    if ((this.mode !== 'adopted' && !watchingService) || this.pid === null || this.adoptedRecord === null) return;
    const record = this.adoptedRecord;
    const pid = record.pid;
    const status = this.recordedStatus(record, { requireHermitCommand: true });
    const marker = readServerStopMarker(this.paths.stopMarkerFile);
    const matched = marker !== null && stopMarkerMatchesTarget(marker, markerTargetOf(record));
    const decision = decideAdoptedLoss(status, matched);
    if (decision === 'keep_watching') return;
    if (decision === 'warn_unverifiable') {
      if (!this.unverifiableWarned) {
        this.unverifiableWarned = true;
        this.log('server_identity_unverifiable', { serverPid: pid });
      }
      return;
    }
    this.stopAdoptedWatch();
    const lockRead = readUpgradeLock(this.paths.home);
    const switching = detectSwitchInProgress({
      serverPid: pid,
      marker: marker ? { reason: marker.reason, matches: matched } : null,
      lock: lockRead.status === 'present' ? lockRead.lock : null,
      lockHolder: lockRead.status === 'present' ? lockRead.holder : null,
    });
    if (switching.switching) {
      this.pid = null;
      this.adoptedRecord = null;
      this.supervised = false;
      this.enterSwitching(pid, switching.reason ?? 'lock');
      return;
    }
    this.pid = null;
    this.adoptedRecord = null;
    this.supervised = false;
    if (decision === 'stopped') {
      this.enterStopped(marker);
      return;
    }
    this.note(
      watchingService
        ? `service-managed server pid=${pid} is gone; scheduling recovery through the service manager`
        : `adopted server pid=${pid} is gone; scheduling restart`,
    );
    this.log('server_lost', {
      serverPid: pid,
      mode: watchingService ? 'spawned' : 'adopted',
      reason: watchingService ? 'exit' : 'identity_stale',
      ...(watchingService ? { managedBy: 'service' } : {}),
    });
    this.scheduleRestart();
  }

  private clearSwitchTimer(): void {
    if (this.switchTimer) {
      clearTimeout(this.switchTimer);
      this.switchTimer = null;
    }
  }

  /**
   * Another shell is switching runtimes: do not treat the old server's exit
   * as a crash or explicit stop. Wait for the lock to clear, then attach to
   * the new server (or recover via the normal preferred-layout start).
   */
  private enterSwitching(oldPid: number, reason: 'marker_switch' | 'lock'): void {
    this.stopAdoptedWatch();
    this.clearRestartTimer();
    this.clearStableTimer();
    this.pendingRestart = false;
    this.supervised = false;
    this.stopping = false;
    this.child = null;
    this.pid = null;
    this.adoptedRecord = null;
    this.managedBy = 'shell';
    this.mode = 'switching';
    if (this.switchOldPid !== oldPid) this.switchLogged = false;
    this.switchOldPid = oldPid;
    if (!this.switchLogged) {
      this.switchLogged = true;
      this.log('server_switch_detected', { serverPid: oldPid, reason });
    }
    this.scheduleSwitchPoll();
  }

  private scheduleSwitchPoll(): void {
    this.clearSwitchTimer();
    if (this.mode !== 'switching') return;
    this.switchTimer = setTimeout(() => {
      this.switchTimer = null;
      void this.pollSwitching();
    }, WAIT_POLL_MS);
    this.maybeUnref(this.switchTimer);
  }

  private async pollSwitching(): Promise<void> {
    if (this.mode !== 'switching') return;
    const read = readUpgradeLock(this.paths.home);
    if (read.status === 'present' && isLockHeldLocal(read.holder) && read.lock.previous.pid === this.switchOldPid) {
      const probe = await this.probeInfo(this.paths.port);
      if (this.mode !== 'switching') return;
      if (probe.result === 'hermit') {
        // New server answers while lock is still held; a normal start adopts it.
        this.finishSwitching();
        return;
      }
      this.scheduleSwitchPoll();
      return;
    }
    this.finishSwitching();
  }

  private finishSwitching(): void {
    this.clearSwitchTimer();
    if (this.mode !== 'switching') return;
    const generation = this.generation;
    const oldPid = this.switchOldPid ?? 0;
    this.mode = 'stopped';
    void this.start().then(
      (startedMode) => {
        // detach/stop/external (dev) or quit during the reattach must not
        // refresh the shell or report recovery.
        if (this.generation !== generation || this.detached || this.stopping) return;
        if (startedMode === 'external' || this.mode === 'external') return;
        if (!this.canRestart()) return;
        this.note('server reattached after switch');
        this.log('server_recovered', {
          mode: this.mode,
          serverPid: this.pid ?? 0,
          attempts: this.attempts,
        });
        this.notifyRestarted();
      },
      (error) => {
        if (this.generation !== generation || this.mode === 'external' || this.detached) return;
        const message = error instanceof Error ? error.message : String(error);
        this.note(`server switch recovery start failed: ${message}`);
        this.log('server_lost', { serverPid: oldPid, mode: 'adopted', reason: 'switch_recovery_failed' });
        this.supervised = true;
        this.scheduleRestart();
      },
    );
  }

  private stopAdoptedWatch(): void {
    if (!this.adoptedWatch) return;
    clearInterval(this.adoptedWatch);
    this.adoptedWatch = null;
  }

  /** Kill a child that failed `waitReady()` without treating it as a crash. */
  private async discardSpawned(): Promise<void> {
    const pid = this.pid;
    const child = this.child;
    if (pid === null || !child) return;
    const wasStopping = this.stopping;
    this.stopping = true;
    try {
      // Never signal a pid we no longer own: if the child handle has already
      // exited the pid may belong to an unrelated process by now.
      if (childRunning(child)) {
        const live = this.host.identityOf(pid);
        const identityOk = !live || !this.spawnedStart || live.startToken === this.spawnedStart;
        if (identityOk) {
          killGroup(pid, 'SIGTERM');
          if (!(await this.waitDead(pid, 3_000)) && childRunning(child)) killGroup(pid, 'SIGKILL');
          await this.waitDead(pid, 2_000);
        }
      }
    } finally {
      // Only clear what this call owned: another start may have installed a
      // newer child while the old one was being discarded.
      if (this.child === child) {
        this.child = null;
        this.pid = null;
        this.spawnedStart = null;
      }
      this.stopping = wasStopping;
    }
  }

  /**
   * A restarted server only proves itself by staying up: a crash loop keeps
   * backing off until it has been running for `STABLE_AFTER_MS`.
   */
  private armStableTimer(): void {
    this.clearStableTimer();
    this.stableTimer = setTimeout(() => {
      this.stableTimer = null;
      this.attempts = 0;
    }, STABLE_AFTER_MS);
    this.maybeUnref(this.stableTimer);
  }

  private clearStableTimer(): void {
    if (!this.stableTimer) return;
    clearTimeout(this.stableTimer);
    this.stableTimer = null;
  }

  private clearRestartTimer(): void {
    if (!this.restartTimer) return;
    clearTimeout(this.restartTimer);
    this.restartTimer = null;
  }

  /** Supervision decisions land in the same log as the server they concern. */
  private note(message: string): void {
    const line = `[${new Date().toISOString()}] [desktop] ${message}\n`;
    try {
      appendFileSync(this.paths.logFile, line);
    } catch {
      /* logging must never break supervision */
    }
    console.warn(`[server] ${message}`);
  }

  async health(): Promise<ServerHealth | null> {
    if (this.mode === 'external') return null;
    const health = await this.fetchHealthOn(this.activePort);
    if (!health) {
      const serverPid = this.pid ?? 0;
      if (serverPid > 0) {
        this.healthFailures += 1;
        const now = Date.now();
        if (this.healthFailures === 1 || now - this.lastHealthFailedLogAt >= HEALTH_FAILED_LOG_INTERVAL_MS) {
          this.lastHealthFailedLogAt = now;
          this.log('server_health_failed', { serverPid, failures: this.healthFailures });
        }
      }
      return null;
    }
    this.healthFailures = 0;
    return health;
  }

  async readToken(timeoutMs = 10_000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const token = this.tryReadToken();
      if (token) return token;
      await sleep(100);
    }
    throw new Error(tr('start.tokenMissing'));
  }

  async waitReady(
    timeoutMs = STARTUP_GRACE_MS,
    generation = this.generation,
    child?: ChildProcess | null,
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (generation !== this.generation) throw new Error('server start cancelled');
      if (child && !childRunning(child)) {
        const code = child.exitCode === 75 ? 'instance_busy' : 'exited';
        throw errorWithCode(
          new Error(code === 'instance_busy' ? tr('start.portHermit', { port: this.paths.port }) : tr('start.exited')),
          code,
        );
      }
      const result = await this.probe();
      if (generation !== this.generation) throw new Error('server start cancelled');
      if (result === 'hermit') {
        if (child && !childRunning(child)) {
          const code = child.exitCode === 75 ? 'instance_busy' : 'exited';
          throw errorWithCode(
            new Error(
              code === 'instance_busy' ? tr('start.portHermit', { port: this.paths.port }) : tr('start.exited'),
            ),
            code,
          );
        }
        return;
      }
      await sleep(WAIT_POLL_MS);
    }
    throw errorWithCode(
      new Error(
        tr('start.notReady', {
          seconds: Math.round(timeoutMs / 1000),
          log: this.paths.logFile,
        }),
      ),
      'not_ready',
    );
  }

  private async readCapabilitiesDetailed(
    port: number,
  ): Promise<{ capabilities: Set<string> | null; draining: boolean }> {
    const token = this.tryReadToken();
    if (!token) return { capabilities: null, draining: false };
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/meta`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(CAPABILITIES_TIMEOUT_MS),
      });
      // The drain gate answers 503 to every non-health API request while the
      // server shuts down; that is not "no server_stop capability".
      if (response.status === 503) return { capabilities: null, draining: true };
      if (!response.ok) return { capabilities: null, draining: false };
      const body = (await response.json()) as { capabilities?: unknown };
      if (!Array.isArray(body.capabilities)) return { capabilities: null, draining: false };
      return {
        capabilities: new Set(body.capabilities.filter((value): value is string => typeof value === 'string')),
        draining: false,
      };
    } catch {
      return { capabilities: null, draining: false };
    }
  }

  private async readCapabilities(port: number): Promise<Set<string> | null> {
    return (await this.readCapabilitiesDetailed(port)).capabilities;
  }

  private async postStopApi(
    port: number,
    confirm: boolean,
    intent?: 'switch',
  ): Promise<
    | { kind: 'accepted' }
    | { kind: 'draining' }
    | { kind: 'busy'; counts?: { activeRuns: number; activeTasks: number; activeTerminals: number } }
    | { kind: 'forbidden'; status: number }
    | { kind: 'unsupported' }
    | { kind: 'network_error' }
  > {
    const token = this.tryReadToken();
    if (!token) return { kind: 'network_error' };
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/server/stop`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ confirm, ...(intent ? { intent } : {}) }),
        signal: AbortSignal.timeout(STOP_API_TIMEOUT_MS),
      });
      if (response.status === 200) return { kind: 'accepted' };
      if (response.status === 409) {
        let counts: { activeRuns: number; activeTasks: number; activeTerminals: number } | undefined;
        try {
          const body = (await response.json()) as Record<string, unknown>;
          if (
            typeof body.activeRuns === 'number' &&
            typeof body.activeTasks === 'number' &&
            typeof body.activeTerminals === 'number'
          ) {
            counts = {
              activeRuns: body.activeRuns,
              activeTasks: body.activeTasks,
              activeTerminals: body.activeTerminals,
            };
          }
        } catch {
          /* legacy/odd body: keep common shape */
        }
        return { kind: 'busy', ...(counts ? { counts } : {}) };
      }
      if (response.status === 503) return { kind: 'draining' };
      if (response.status === 401 || response.status === 403) return { kind: 'forbidden', status: response.status };
      if (response.status === 404 || response.status === 405) return { kind: 'unsupported' };
      return { kind: 'unsupported' };
    } catch {
      return { kind: 'network_error' };
    }
  }

  private logStopResult(serverPid: number, result: StopResult): void {
    this.log('server_stop_result', {
      serverPid,
      ok: result.ok,
      ...(result.method ? { method: result.method } : {}),
      waitedMs: result.waitedMs,
      ...(result.reason ? { reason: result.reason } : {}),
    });
  }

  private completeStopped(stoppedPid: number | null): void {
    this.clearSwitchTimer();
    this.stopAdoptedWatch();
    this.clearRestartTimer();
    this.clearStableTimer();
    this.pendingRestart = false;
    this.supervised = false;
    this.stopping = false;
    this.child?.unref?.();
    this.child = null;
    this.pid = null;
    this.adoptedRecord = null;
    this.managedBy = 'shell';
    this.mode = 'stopped';
    const latest = this.readInstance();
    if (
      latest &&
      (!this.host.isAlive(latest.pid) || (latest.pid === stoppedPid && this.instanceClaimStatus(latest) === 'stale'))
    ) {
      try {
        unlinkSync(this.paths.instanceFile);
      } catch {
        /* already gone */
      }
    }
    if (latest === null || !this.host.isAlive(latest.pid))
      clearStaleInstanceLock(this.paths.instanceLockFile, this.lookup);
  }

  private restoreAfterFailedStop(
    prev: {
      mode: LocalServer['mode'];
      managedBy: 'shell' | 'service';
      supervised: boolean;
      child: ChildProcess | null;
      pid: number | null;
      record: RecordedServer | null;
      port: number;
    },
    result: StopResult,
  ): StopResult {
    this.logStopResult(result.pid ?? prev.pid ?? 0, result);
    if (
      prev.pid !== null &&
      this.host.isAlive(prev.pid) &&
      (prev.mode === 'adopted' || prev.mode === 'spawned') &&
      this.mode !== 'stopped'
    ) {
      this.mode = prev.mode;
      this.managedBy = prev.managedBy;
      this.supervised = prev.supervised;
      this.child = prev.child;
      this.pid = prev.pid;
      this.adoptedRecord = prev.record;
      this.activePort = prev.port;
      this.stopping = false;
      if (prev.mode === 'adopted') this.startAdoptedWatch();
      else if (prev.mode === 'spawned' && prev.managedBy === 'service') {
        this.startAdoptedWatch(SERVICE_WATCH_INTERVAL_MS);
      }
    } else {
      this.stopping = false;
    }
    return result;
  }

  /**
   * Explicit stop. Prefers the server's `server_stop` API (local owner header;
   * `confirm` forwarded for the busy check). Older servers without the
   * capability (or when the capability probe fails) fall back to an
   * identity-checked SIGTERM → recheck → SIGKILL after the same busy check
   * against `/api/health` (`!confirm` refuses active work or unreadable
   * health), writing the shared `server.stop.json` first and removing it on
   * failure.
   */
  async stop(options: StopOptions = {}): Promise<StopResult> {
    const startedAt = Date.now();
    if (this.mode === 'external') {
      return { ok: true, stopped: false, reason: 'external', waitedMs: 0 };
    }
    const confirm = options.confirm !== false;
    const intent = options.intent;
    const waitMs = options.waitMs ?? STOP_WAIT_MS;
    const prev = {
      mode: this.mode,
      managedBy: this.managedBy,
      supervised: this.supervised,
      child: this.child,
      pid: this.pid,
      record: this.adoptedRecord,
      port: this.activePort,
    };
    // Cancel a start that is still waiting on a probe or the health check; it
    // checks the generation before spawning.
    this.generation += 1;
    this.clearSwitchTimer();
    // A stop is deliberate: the exit that follows must not be read as a crash.
    this.supervised = false;
    this.stopping = true;
    this.clearRestartTimer();
    this.clearStableTimer();
    this.stopAdoptedWatch();
    this.pendingRestart = false;
    try {
      const starting = this.starting;
      if (starting) await starting.catch(() => undefined);

      const instance = this.readInstance();
      const lock = this.readLock();
      const pid: number | null = this.pid ?? instance?.pid ?? lock?.pid ?? null;
      let record: RecordedServer | null =
        pid !== null && this.adoptedRecord?.pid === pid ? { ...this.adoptedRecord } : null;
      if (record === null && pid !== null && instance?.pid === pid) {
        record = {
          pid,
          ...(instance.processStart ? { processStart: instance.processStart } : {}),
          ...(instance.startedAt ? { startedAt: instance.startedAt } : {}),
          ...(instance.bootId ? { bootId: instance.bootId } : {}),
        };
      }
      if (record === null && pid !== null && lock?.pid === pid) {
        record = {
          pid,
          ...(lock.processStart ? { processStart: lock.processStart } : {}),
          startedAt: lock.startedAt,
          bootId: lock.bootId,
        };
      }
      const trustedChild = pid !== null && this.child?.pid === pid && childRunning(this.child);

      if (pid === null || !this.host.isAlive(pid)) {
        await this.reapRegistered();
        this.completeStopped(pid);
        const result: StopResult = {
          ok: true,
          stopped: true,
          method: 'none',
          ...(pid !== null ? { pid } : {}),
          waitedMs: Date.now() - startedAt,
        };
        this.logStopResult(pid ?? 0, result);
        return result;
      }

      const liveIdentity = this.host.identityOf(pid);
      if (record) {
        record = {
          ...record,
          ...(!record.processStart && liveIdentity ? { processStart: liveIdentity.startToken } : {}),
          ...(!record.bootId && instance?.pid === pid && instance.bootId ? { bootId: instance.bootId } : {}),
          ...(!record.startedAt && instance?.pid === pid && instance.startedAt
            ? { startedAt: instance.startedAt }
            : {}),
        };
      } else if (liveIdentity) {
        record = { pid, processStart: liveIdentity.startToken };
      }

      const statusNow = (): ReturnType<typeof recordedProcessStatus> => {
        if (trustedChild) return 'live';
        if (record) return this.recordedStatus(record, { requireHermitCommand: true });
        const verdict = this.isHermitServerPid(pid);
        return verdict === true ? 'live' : verdict === false ? 'stale' : 'unverifiable';
      };
      const liveStatus = statusNow();
      if (liveStatus !== 'live' || record === null) {
        const result: StopResult = {
          ok: false,
          stopped: false,
          ...(pid !== null ? { pid } : {}),
          reason: liveStatus === 'unverifiable' ? 'unverifiable' : 'identity_mismatch',
          waitedMs: Date.now() - startedAt,
        };
        return this.restoreAfterFailedStop(prev, result);
      }

      const targetPid = pid;
      const targetRecord = record;
      const markerTarget = markerTargetOf(targetRecord);
      const targetPort = instance?.pid === targetPid ? instance.port || this.paths.port : prev.port || this.paths.port;
      const health = await this.fetchHealthOn(targetPort);
      const counts = {
        activeRuns: health?.activeRuns ?? 0,
        activeTasks: health?.activeTasks ?? 0,
        activeTerminals: health?.activeTerminals ?? 0,
      };
      this.log('server_stop_requested', {
        serverPid: targetPid,
        ...counts,
        confirmed: confirm,
        ...(intent ? { intent } : {}),
      });

      const clearUnwrittenMarker = (): void => {
        removeServerStopMarker(this.paths.stopMarkerFile, (current) => stopMarkerMatchesTarget(current, markerTarget));
      };
      const alreadyStopped = async (): Promise<StopResult> => {
        await this.reapRegistered();
        this.completeStopped(targetPid);
        const result: StopResult = {
          ok: true,
          stopped: true,
          method: 'none',
          pid: targetPid,
          waitedMs: Date.now() - startedAt,
        };
        this.logStopResult(targetPid, result);
        return result;
      };
      // Another caller already started draining the server. Wait for it to
      // exit (never signal it again) and report the external drain so an
      // upgrade switch treats this as a user stop instead of a switch.
      const finishDraining = async (): Promise<StopResult> => {
        const dead = await this.waitDead(targetPid, waitMs);
        if (dead) {
          await this.reapRegistered();
          this.completeStopped(targetPid);
          const result: StopResult = {
            ok: true,
            stopped: true,
            method: 'api',
            draining: true,
            pid: targetPid,
            waitedMs: Date.now() - startedAt,
          };
          this.logStopResult(targetPid, result);
          return result;
        }
        const result: StopResult = {
          ok: false,
          stopped: false,
          method: 'api',
          draining: true,
          pid: targetPid,
          reason: 'drain_timeout',
          waitedMs: Date.now() - startedAt,
        };
        return this.restoreAfterFailedStop(prev, result);
      };
      if ((await this.probeInfo(targetPort)).result === 'shuttingDown') return finishDraining();
      const readable = await this.readCapabilitiesDetailed(targetPort);
      if (readable.draining) return finishDraining();
      const capabilities = readable.capabilities;
      if (capabilities?.has(SERVER_STOP_CAPABILITY)) {
        const outcome = await this.postStopApi(targetPort, confirm, intent);
        if (outcome.kind === 'accepted' || outcome.kind === 'draining') {
          const wasDraining = outcome.kind === 'draining';
          const dead = await this.waitDead(targetPid, waitMs);
          if (dead) {
            await this.reapRegistered();
            this.completeStopped(targetPid);
            const result: StopResult = {
              ok: true,
              stopped: true,
              method: 'api',
              ...(wasDraining ? { draining: true } : {}),
              pid: targetPid,
              waitedMs: Date.now() - startedAt,
            };
            this.logStopResult(targetPid, result);
            return result;
          }
          const result: StopResult = {
            ok: false,
            stopped: false,
            method: 'api',
            ...(wasDraining ? { draining: true } : {}),
            pid: targetPid,
            reason: wasDraining ? 'drain_timeout' : 'timeout',
            waitedMs: Date.now() - startedAt,
          };
          return this.restoreAfterFailedStop(prev, result);
        }
        if (outcome.kind === 'busy') {
          const result: StopResult = {
            ok: false,
            stopped: false,
            method: 'api',
            pid: targetPid,
            reason: 'busy',
            ...(outcome.counts ?? (health ? counts : {})),
            waitedMs: Date.now() - startedAt,
          };
          return this.restoreAfterFailedStop(prev, result);
        }
        if (outcome.kind === 'forbidden') {
          const result: StopResult = {
            ok: false,
            stopped: false,
            method: 'api',
            pid: targetPid,
            reason: outcome.status === 403 ? 'local_owner_required' : 'token_mismatch',
            waitedMs: Date.now() - startedAt,
          };
          return this.restoreAfterFailedStop(prev, result);
        }
        // `unsupported` / `network_error`: fall through to the old-server
        // signal fallback after re-verifying the process identity.
      }

      // Another shell may have stopped the server while we negotiated (or the
      // connection dropped as it exited). That is success, not a mismatch.
      if (!this.host.isAlive(targetPid)) return alreadyStopped();

      if (statusNow() !== 'live') {
        if (!this.host.isAlive(targetPid)) return alreadyStopped();
        const status = statusNow();
        const result: StopResult = {
          ok: false,
          stopped: false,
          pid: targetPid,
          reason: status === 'unverifiable' ? 'unverifiable' : 'identity_mismatch',
          waitedMs: Date.now() - startedAt,
        };
        return this.restoreAfterFailedStop(prev, result);
      }

      // Signal fallback (legacy server without server_stop, or the capability
      // probe failed): apply the same busy rule as the API before writing a
      // marker or signalling. Without confirmation, never signal a server that
      // reports active work; if health could not be read the counts are
      // unknown, so ask first as well instead of silently interrupting work.
      if (!confirm) {
        if (!health) {
          const result: StopResult = {
            ok: false,
            stopped: false,
            pid: targetPid,
            reason: 'busy',
            waitedMs: Date.now() - startedAt,
          };
          return this.restoreAfterFailedStop(prev, result);
        }
        if (counts.activeRuns > 0 || counts.activeTasks > 0 || counts.activeTerminals > 0) {
          const result: StopResult = {
            ok: false,
            stopped: false,
            pid: targetPid,
            reason: 'busy',
            activeRuns: counts.activeRuns,
            activeTasks: counts.activeTasks,
            activeTerminals: counts.activeTerminals,
            waitedMs: Date.now() - startedAt,
          };
          return this.restoreAfterFailedStop(prev, result);
        }
      }

      const marker: ServerStopMarker = {
        version: 1,
        pid: targetPid,
        ...(targetRecord.bootId ? { bootId: targetRecord.bootId } : {}),
        ...(targetRecord.processStart ? { processStart: targetRecord.processStart } : {}),
        ...(targetRecord.startedAt ? { startedAt: targetRecord.startedAt } : {}),
        requestedAt: new Date().toISOString(),
        reason: intent === 'switch' ? 'switch' : 'SIGTERM',
      };
      let wroteMarker = false;
      try {
        writeServerStopMarker(this.paths.stopMarkerFile, marker);
        wroteMarker = true;
      } catch (error) {
        this.log('server_stop_marker_failed', {
          serverPid: targetPid,
          reason: stopMarkerFailureCode(error),
        });
      }

      const pgid = this.host.identity.processGroupOf(targetPid);
      killTarget(stopSignalTarget(targetPid, pgid, this.host.platform), 'SIGTERM');
      let method: StopMethod = 'signal';
      let dead = await this.waitDead(targetPid, SIGNAL_TERM_WAIT_MS);
      if (!dead) {
        const afterTerm = statusNow();
        if (afterTerm === 'live') {
          const pgidAfter = this.host.identity.processGroupOf(targetPid);
          killTarget(stopSignalTarget(targetPid, pgidAfter, this.host.platform), 'SIGKILL');
          method = 'sigkill';
          dead = await this.waitDead(targetPid, SIGNAL_KILL_WAIT_MS);
        }
      }
      if (!dead) {
        if (wroteMarker) clearUnwrittenMarker();
        const after = statusNow();
        const result: StopResult = {
          ok: false,
          stopped: false,
          method,
          pid: targetPid,
          reason: after === 'live' ? 'signal_failed' : after === 'unverifiable' ? 'unverifiable' : 'identity_mismatch',
          waitedMs: Date.now() - startedAt,
        };
        return this.restoreAfterFailedStop(prev, result);
      }
      await this.reapRegistered();
      this.completeStopped(targetPid);
      const result: StopResult = {
        ok: true,
        stopped: true,
        method,
        pid: targetPid,
        waitedMs: Date.now() - startedAt,
      };
      this.logStopResult(targetPid, result);
      return result;
    } finally {
      this.stopping = false;
    }
  }

  /**
   * Detach the shell from the server: clear timers/watches/exit listeners and
   * abandon any in-flight startup wait, without signalling or draining the
   * server. The server keeps running on its own; a later app launch attaches
   * to it again.
   */
  detach(reason: 'quit' | 'update' | 'stop-service' = 'quit'): void {
    if (this.mode === 'external' || this.detached) return;
    const previousMode = this.mode;
    const serverPid = this.pid;
    this.detached = true;
    this.generation += 1;
    this.supervised = false;
    this.pendingRestart = false;
    this.clearRestartTimer();
    this.clearStableTimer();
    this.clearSwitchTimer();
    this.stopAdoptedWatch();
    if (this.child && this.exitListener) {
      this.child.removeListener('exit', this.exitListener);
    }
    this.exitListener = null;
    this.child?.unref?.();
    this.child = null;
    this.pid = null;
    this.adoptedRecord = null;
    this.managedBy = 'shell';
    this.mode = previousMode === 'stopped' ? 'stopped' : 'detached';
    this.log('server_detached', {
      mode: previousMode,
      ...(serverPid !== null ? { serverPid } : {}),
      reason,
    });
  }

  /** Fallback when the server died without reaping its children. */
  private async reapRegistered(): Promise<void> {
    const file = readJson<{ processes?: ProcessRecord[] }>(this.paths.processesFile);
    const records = Array.isArray(file?.processes) ? file.processes : [];
    if (records.length === 0) return;

    // A claude run leads its own group; a terminal's pgid is not guaranteed to
    // equal its pid, so snapshot the children before signalling.
    //
    // `processes.json` outlives a crash and macOS recycles pids, so a record
    // counts only when the process started when the record says it did.
    const targets: Array<{ pid: number; group: number | null; children: number[] }> = [];
    for (const record of records) {
      if (typeof record.pid !== 'number' || !this.host.isAlive(record.pid)) continue;
      const recorded = record.startedAt ? Date.parse(record.startedAt) : Number.NaN;
      const actual = this.startedAtOf(record.pid);
      if (!Number.isFinite(recorded) || !Number.isFinite(actual)) {
        console.warn(`[server] 无法核对 pid=${record.pid} 的启动时间，跳过回收`);
        continue;
      }
      if (Math.abs(actual - recorded) > 10_000) {
        console.warn(`[server] pid=${record.pid} 的启动时间与登记不符（pid 可能被复用），跳过回收`);
        continue;
      }
      targets.push({
        pid: record.pid,
        group: record.kind === 'claude' ? record.pgid || record.pid : null,
        children: record.kind === 'terminal' ? await this.host.listDescendants(record.pid) : [],
      });
    }
    const signalAll = (signal: NodeJS.Signals): void => {
      for (const target of targets) {
        if (target.group) killGroup(target.group, signal);
        for (const child of target.children) killPid(child, signal);
        killPid(target.pid, signal);
      }
    };

    signalAll('SIGTERM');
    await sleep(500);
    signalAll('SIGKILL');
  }

  async restart(): Promise<void> {
    if (this.mode === 'external') return;
    // A manual restart is a fresh start: whatever crash loop preceded it
    // should not leave the next crash without retries.
    this.attempts = 0;
    await this.stop();
    await this.start();
  }
}

/** Construct a lifecycle bound to explicit host paths and a host adapter. */
export function createLocalServer(paths: HostPaths, host: HostAdapter, options: LocalServerOptions): LocalServer {
  return new LocalServer(paths, host, options);
}

function errorWithCode(error: Error, code: string): Error {
  (error as Error & { code?: string }).code = code;
  return error;
}

function upgradeErrorCodeOf(error: unknown): string | undefined {
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && code.length > 0) return code;
  }
  return undefined;
}

function rotateLog(file: string): void {
  try {
    if (statSync(file).size > 10 * 1024 * 1024) {
      renameSync(file, `${file}.1`);
    }
  } catch {
    /* no log yet */
  }
}
