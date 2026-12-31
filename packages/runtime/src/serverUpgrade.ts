/**
 * Deferred server runtime upgrade coordinator (Electron-free, Node-testable).
 *
 * A newer shell writes its own runtime as `pending` in `<home>/runtime/
 * upgrade.json`. Only an idle server is switched: the coordinator takes
 * `<home>/runtime/upgrade.lock`, stops the old server with `intent:'switch'`,
 * verifies the stop marker, starts the pending layout, verifies the new
 * health/identity, then commits `active` and clears `pending`. Failures roll
 * back to the previous layout and back off / pause.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { logDesktopEvent, type DesktopLogData } from './log.js';
import { processIdentityOf } from '@hermit/platform/identity';
import { readServerStopMarker } from './stopMarker.js';
import {
  alignRuntimeLinks,
  descriptorFromLayout,
  layoutFromDescriptor,
  layoutIsComplete,
  runtimeDirName,
  serverDescriptorFromProcess,
  type RuntimeLayout,
} from './runtime.js';
import {
  classifyStartFailure,
  classifyStopResult,
  compareRuntime,
  decideRegistration,
  decideStaleLockRecovery,
  evaluateAutoEligibility,
  isLockHeld,
  isPendingAutoEligible,
  planManualSwitchConfirm,
  recordAttemptFailure,
  rollbackFailureReason,
  upgradeErrorCode,
  type LockLookup,
  type ManualConfirmPlan,
  type RegistrationDecision,
  type RuntimeDescriptor,
  type UpgradePendingRecord,
  UPGRADE_IDLE_JITTER_MS,
  UPGRADE_IDLE_POLL_MS,
  type UpgradeStateV1,
} from './upgradePolicy.js';
import {
  DEFAULT_LOCK_LOOKUP,
  acquireUpgradeLock,
  clearStaleUpgradeLockFile,
  emptyUpgradeState as createEmptyState,
  readUpgradeLock,
  readUpgradeState,
  releaseUpgradeLock,
  upgradeLockPath,
  writeUpgradeState,
  type UpgradeLockV1,
} from './upgradeState.js';
import type { ServerHealth, StopResult } from './localServer.js';

export interface UpgradeLocalServer {
  readonly mode: 'adopted' | 'spawned' | 'external' | 'stopped' | 'detached' | 'switching';
  identitySnapshot(): {
    mode: 'adopted' | 'spawned' | 'external' | 'stopped' | 'detached' | 'switching';
    pid: number | null;
    port: number;
    bootId?: string;
    processStart?: string;
    startedAt?: string;
    buildId: string | null;
  };
  health(): Promise<ServerHealth | null>;
  capabilities(): Promise<Set<string> | null>;
  stop(options: { confirm?: boolean; intent?: 'switch'; waitMs?: number }): Promise<StopResult>;
  startWithLayout(layout: RuntimeLayout): Promise<'adopted' | 'spawned' | 'external'>;
}

export interface ServerUpgradeCoordinatorOptions {
  home: string;
  localServer: UpgradeLocalServer;
  getOwnRuntime: () => Promise<RuntimeLayout>;
  buildId: string;
  appVersion: string;
  enabled?: boolean;
  isQuitting?: () => boolean;
  log?: (msg: string, data?: DesktopLogData) => void;
  now?: () => number;
  pollIntervalMs?: number;
  pollJitterMs?: number;
  random?: () => number;
  lockLookup?: LockLookup;
  healthRetryBaseMs?: number;
  healthRetryMaxMs?: number;
  /** Override the post-stop wait used by manual CLI switches on slow hosts. */
  stopWaitMs?: number;
  onStateChanged?: (status: ServerUpgradeStatus) => void;
  onUpgraded?: (info: {
    manual: boolean;
    oldPid: number | null;
    newPid: number | null;
    targetBuildKey: string;
    targetBuildId?: string;
  }) => void;
  onRolledBack?: (info: {
    manual: boolean;
    attempts: number;
    reason: string;
    targetBuildKey?: string;
    oldPid: number | null;
    newPid: number | null;
  }) => void;
  onRollbackFailed?: (info: { manual: boolean; reason: string; startReason?: string }) => void;
  /** Called after a successful switch or rollback recovery once the upgrade lock is released. */
  onSwitchSettled?: (info: { outcome: 'upgraded' | 'rolled_back'; manual: boolean; targetBuildKey: string }) => void;
}

export interface ServerUpgradeStatus {
  pending: UpgradePendingRecord | null;
  active: UpgradeStateV1['active'];
  switching: boolean;
  targetMatchesOwn: boolean;
  /** The persisted active runtime is newer than this shell's own runtime. */
  activeNewer: boolean;
}

export type ServerSwitchOutcomeKind =
  | 'upgraded'
  | 'rolled_back'
  | 'rollback_failed'
  | 'deferred'
  | 'failed'
  | 'prepare_failed';

/** Structured result of one switch attempt (shared by desktop and CLI). */
export interface ServerSwitchOutcome {
  outcome: ServerSwitchOutcomeKind;
  reason?: string;
  targetBuildKey?: string;
  oldPid?: number | null;
  newPid?: number | null;
  activeRuns?: number;
  activeTasks?: number;
  activeTerminals?: number;
  attempts?: number;
  startReason?: string;
}

/** Read-only plan for the tray's manual switch / downgrade confirmation. */
export interface ManualSwitchPlan {
  kind: 'upgrade' | 'downgrade';
  target: RuntimeDescriptor;
  confirm: ManualConfirmPlan;
  activePid: number | null;
}

interface InstanceLike {
  app?: string;
  pid?: number;
  port?: number;
  buildId?: string;
  bootId?: string;
  processStart?: string;
  startedAt?: string;
  runtimeBuildKey?: string;
  runtimeBuiltAt?: string;
  runtimePlatform?: string;
  runtimeArch?: string;
  runtimeLauncher?: string;
}

interface ServerSummary {
  pid: number;
  bootId?: string;
  processStart?: string;
  startedAt?: string;
  port: number;
  buildId?: string;
  runtimeBuildKey?: string;
  runtimeBuiltAt?: string;
  command?: string;
  descriptor: RuntimeDescriptor & { pid?: number; bootId?: string };
}

interface PendingWrite {
  state: UpgradeStateV1;
  after?: () => void;
}

const DEFAULT_POLL_MS = UPGRADE_IDLE_POLL_MS;
const DEFAULT_JITTER_MS = UPGRADE_IDLE_JITTER_MS;
const DEFAULT_HEALTH_RETRY_BASE_MS = 10_000;
const DEFAULT_HEALTH_RETRY_MAX_MS = 60_000;
const STOP_MARKER_NAME = 'server.stop.json';

function appVersionOfBuildId(buildId: string | undefined): string | undefined {
  if (!buildId || !buildId.startsWith('desktop@')) return undefined;
  const version = buildId.slice('desktop@'.length);
  return version.length > 0 ? version : undefined;
}

function readInstanceFile(home: string): InstanceLike | null {
  try {
    const raw = JSON.parse(readFileSync(path.join(home, 'server.json'), 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    return raw as InstanceLike;
  } catch {
    return null;
  }
}

export class ServerUpgradeCoordinator {
  private readonly options: ServerUpgradeCoordinatorOptions;
  private timer: NodeJS.Timeout | null = null;
  private disposed = false;
  private ticking = false;
  private switching = false;
  private registrationNeeded = false;
  private pendingWrite: PendingWrite | null = null;
  private readonly invalidLogged = new Set<string>();
  private readonly skipLogged = new Set<string>();
  private healthFailures = 0;
  private nextHealthAt = 0;
  private deferredLockLoggedFor: string | null = null;
  private pendingTargetKey: string | null = null;
  private ownDescriptor: RuntimeDescriptor | null = null;

  constructor(options: ServerUpgradeCoordinatorOptions) {
    this.options = options;
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private log(msg: string, data: DesktopLogData = {}): void {
    if (this.options.log) this.options.log(msg, data);
    else logDesktopEvent(msg, undefined, data);
  }

  private get lookup(): LockLookup {
    return this.options.lockLookup ?? DEFAULT_LOCK_LOOKUP;
  }

  private get enabled(): boolean {
    return this.options.enabled !== false;
  }

  /** Start the permanent low-frequency tick (unref'd). */
  start(): void {
    if (this.disposed || !this.enabled) return;
    this.scheduleNext();
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private scheduleNext(delayOverride?: number): void {
    if (this.disposed || !this.enabled) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const base = this.options.pollIntervalMs ?? DEFAULT_POLL_MS;
    const jitterMs = this.options.pollJitterMs ?? DEFAULT_JITTER_MS;
    const random = this.options.random ?? Math.random;
    const jitter = jitterMs > 0 ? Math.floor(random() * jitterMs) : 0;
    let delay = Math.max(0, delayOverride ?? base + jitter);
    if (delayOverride === undefined) {
      const state = readUpgradeState(this.options.home).state;
      const pending = state?.pending;
      if (pending && pending.nextEligibleAt) {
        const at = Date.parse(pending.nextEligibleAt);
        if (!Number.isNaN(at)) {
          const until = at - this.now();
          if (until > 0) delay = Math.min(delay, Math.max(100, until));
        }
      }
      // A failed eligibility health check schedules a short retry; wake for it
      // instead of waiting a full poll interval after the backoff is due.
      if (pending && pending.status !== 'paused' && this.nextHealthAt > 0) {
        const untilHealth = this.nextHealthAt - this.now();
        if (untilHealth > 0) delay = Math.min(delay, Math.max(100, untilHealth));
      }
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick().finally(() => this.scheduleNext());
    }, delay);
    this.timer.unref?.();
  }

  /** Called by main after attach/start/recovery so registration happens promptly. */
  async observeAttached(): Promise<void> {
    if (!this.enabled || this.disposed) return;
    this.registrationNeeded = true;
    await this.tryRegister(true);
  }

  private rememberOwn(own: RuntimeDescriptor): void {
    this.ownDescriptor = own;
    this.pendingTargetKey = own.buildKey ?? null;
  }

  /** Snapshot for the tray and notification layer; never logs or mutates state. */
  status(): ServerUpgradeStatus {
    const state = readUpgradeState(this.options.home).state;
    const pending = state?.pending ?? null;
    const active = state?.active ?? null;
    const own = this.ownDescriptor;
    const activeNewer = !!own && !!active && compareRuntime(active, own) === 'newer';
    return {
      pending,
      active,
      switching: this.switching,
      targetMatchesOwn: !!pending?.target.buildKey && pending.target.buildKey === (own?.buildKey ?? null),
      activeNewer,
    };
  }

  /** Persist `notified:true` only after the native notification was shown. */
  markPendingNotified(): void {
    if (this.disposed) return;
    const state = readUpgradeState(this.options.home).state;
    if (!state?.pending || state.pending.notified) return;
    this.persistState({
      ...state,
      pending: { ...state.pending, notified: true },
    });
  }

  /**
   * Read-only precheck for a tray manual switch or downgrade. The caller
   * shows the confirmation (if any) and only then calls `requestSwitch`, so
   * cancelling does not take the lock, write state or stop the server.
   */
  async prepareManualSwitch(options: { downgrade?: boolean } = {}): Promise<ManualSwitchPlan | null> {
    if (!this.enabled || this.disposed) return null;
    let ownLayout: RuntimeLayout;
    try {
      ownLayout = await this.options.getOwnRuntime();
    } catch {
      return null;
    }
    const own = descriptorFromLayout(ownLayout, this.options.home);
    this.rememberOwn(own);
    const state = readUpgradeState(this.options.home).state;
    const health = await this.options.localServer.health();
    const summary = await this.collectServerSummary(health);
    const capabilities = await this.options.localServer.capabilities();
    const supportsServerStop = capabilities?.has('server_stop') === true;
    const oldDescriptor = summary?.descriptor;
    const oldLayout =
      oldDescriptor?.runtimeDir && oldDescriptor.buildKey
        ? layoutFromDescriptor(this.options.home, oldDescriptor)
        : null;
    const rollbackAvailable = !!oldLayout && layoutIsComplete(oldLayout);
    const confirm = planManualSwitchConfirm({ health, supportsServerStop, rollbackAvailable });
    if (state?.pending) {
      if (!own.buildKey || state.pending.target.buildKey !== own.buildKey) return null;
      return { kind: 'upgrade', target: state.pending.target, confirm, activePid: summary?.pid ?? null };
    }
    if (!options.downgrade) return null;
    if (!this.localAttached() || !summary) return null;
    const activeDescriptor = oldDescriptor?.buildKey ? oldDescriptor : state?.active?.buildKey ? state.active : null;
    if (!activeDescriptor || compareRuntime(activeDescriptor, own) !== 'newer') return null;
    return { kind: 'downgrade', target: own, confirm, activePid: summary.pid };
  }

  /**
   * Manual entry for the tray; bypasses backoff/paused. Upgrade switches to
   * the pending target, downgrade back to this shell's own runtime.
   */
  async requestSwitch(
    input: {
      manual: boolean;
      /** True only after the user accepted the busy/risk confirmation dialog. */
      confirmed?: boolean;
      kind?: 'upgrade' | 'downgrade';
      target?: RuntimeDescriptor;
    } = { manual: true },
  ): Promise<boolean> {
    if (!this.enabled || this.disposed || this.switching) return false;
    const read = readUpgradeState(this.options.home);
    const state = read.state;
    const kind = input.kind ?? 'upgrade';
    let own: RuntimeDescriptor;
    try {
      const layout = await this.options.getOwnRuntime();
      own = descriptorFromLayout(layout, this.options.home);
    } catch {
      return false;
    }
    this.rememberOwn(own);
    let target: RuntimeDescriptor;
    if (kind === 'downgrade') {
      if (!input.manual || state?.pending) return false;
      target = own;
    } else {
      if (!state?.pending) return false;
      target = state.pending.target;
    }
    if (!own.buildKey || target.buildKey !== own.buildKey) return false;
    await this.recoverStaleLock();
    const summary = await this.collectServerSummary();
    if (!summary || !this.localAttached()) return false;
    const health = await this.options.localServer.health();
    await this.executeSwitch({
      manual: input.manual,
      confirmed: input.confirmed === true,
      state: state ?? createEmptyState(),
      target,
      own,
      summary,
      health,
      capabilities: await this.options.localServer.capabilities(),
    });
    return true;
  }

  /**
   * Switch the attached server to an explicit target layout the caller has
   * already prepared. Used by `hermit upgrade`; shares lock, stop marker,
   * health verification, commit and rollback with deferred switches.
   */
  async switchToTarget(input: {
    target: RuntimeDescriptor;
    confirmed?: boolean;
    manual?: boolean;
  }): Promise<ServerSwitchOutcome> {
    if (!this.enabled || this.disposed) return { outcome: 'failed', reason: 'disabled' };
    if (this.switching) return { outcome: 'deferred', reason: 'switch_in_progress' };
    const target = input.target;
    if (!target.buildKey || !target.runtimeDir) {
      return { outcome: 'prepare_failed', reason: 'runtime_incomplete' };
    }
    const ownLayout = layoutFromDescriptor(this.options.home, target);
    if (!ownLayout || !layoutIsComplete(ownLayout)) {
      return { outcome: 'prepare_failed', reason: 'runtime_incomplete', targetBuildKey: target.buildKey };
    }
    const own = descriptorFromLayout(ownLayout, this.options.home);
    this.rememberOwn(own);
    const existing = readUpgradeState(this.options.home).state ?? createEmptyState();
    const nowIso = new Date(this.now()).toISOString();
    const pending: UpgradePendingRecord =
      existing.pending && existing.pending.target.buildKey === target.buildKey
        ? existing.pending
        : {
            target,
            status: 'pending',
            attempts: 0,
            nextEligibleAt: null,
            registeredAt: nowIso,
            registeredBy: { appVersion: this.options.appVersion, pid: process.pid },
            notified: true,
          };
    const state: UpgradeStateV1 = { ...existing, pending };
    await this.recoverStaleLock();
    const summary = await this.collectServerSummary();
    if (!summary || !this.localAttached()) {
      return { outcome: 'failed', reason: 'not_attached', targetBuildKey: target.buildKey };
    }
    const health = await this.options.localServer.health();
    return this.executeSwitch({
      manual: input.manual === true,
      confirmed: input.confirmed === true,
      state,
      target,
      own,
      summary,
      health,
      capabilities: await this.options.localServer.capabilities(),
    });
  }

  /** Exposed for tests and for main after external state changes. */
  async tick(): Promise<void> {
    if (!this.enabled || this.disposed || this.ticking) return;
    this.ticking = true;
    try {
      if (this.options.isQuitting?.()) return;
      await this.flushPendingWrite();
      await this.recoverStaleLock();
      if (this.registrationNeeded) await this.tryRegister(false);
      await this.maybeAutoSwitch();
      await this.flushPendingWrite();
    } catch (error) {
      this.log('server_upgrade_failed', {
        phase: 'prepare',
        reason: upgradeErrorCode(error) ?? 'runtime_copy_failed',
        manual: false,
        targetBuildKey: this.pendingTargetKey ?? '',
        durationMs: 0,
      });
    } finally {
      this.ticking = false;
    }
  }

  private localAttached(): boolean {
    const mode = this.options.localServer.mode;
    return mode === 'adopted' || mode === 'spawned';
  }

  private isAttachedState(mode: string): boolean {
    return mode === 'adopted' || mode === 'spawned';
  }

  private async collectServerSummary(health?: ServerHealth | null): Promise<ServerSummary | null> {
    const snapshot = this.options.localServer.identitySnapshot();
    const instance = readInstanceFile(this.options.home);
    const healthNow = health !== undefined ? health : null;
    const pid = snapshot.pid ?? instance?.pid ?? healthNow?.pid ?? null;
    if (pid === null) return null;
    const identity = processIdentityOf(pid);
    const command = identity?.command;
    const base = command ? serverDescriptorFromProcess(this.options.home, command) : null;
    const bootId = snapshot.bootId ?? healthNow?.bootId ?? (instance?.pid === pid ? instance.bootId : undefined);
    const runtimeBuildKey =
      healthNow?.runtimeBuildKey ?? (instance?.pid === pid ? instance.runtimeBuildKey : undefined) ?? base?.buildKey;
    const runtimeBuiltAt = healthNow?.runtimeBuiltAt ?? (instance?.pid === pid ? instance.runtimeBuiltAt : undefined);
    const buildId = healthNow?.buildId ?? (instance?.pid === pid ? instance.buildId : undefined) ?? base?.buildId;
    // A server launched through `runtime/current` keeps that symlink in its
    // command line; once another shell prepares a new runtime the link points
    // at the new build, so process-derived layout fields are only trusted when
    // they still match the build key reported by health/instance state.
    const baseUsable = base && (!base.buildKey || !runtimeBuildKey || base.buildKey === runtimeBuildKey) ? base : null;
    const platform =
      baseUsable?.platform ??
      healthNow?.runtimePlatform ??
      (instance?.pid === pid ? instance.runtimePlatform : undefined) ??
      process.platform;
    const arch =
      baseUsable?.arch ??
      healthNow?.runtimeArch ??
      (instance?.pid === pid ? instance.runtimeArch : undefined) ??
      process.arch;
    // `serverDescriptorFromProcess` depends on the OS command line, which may be
    // escaped/truncated for non-ASCII home paths. Fall back to the persisted
    // active record or the deterministic runtime directory name.
    let runtimeDir = baseUsable?.runtimeDir;
    if (!runtimeDir && runtimeBuildKey) {
      const persisted = readUpgradeState(this.options.home).state?.active;
      if (persisted?.runtimeDir && persisted.buildKey === runtimeBuildKey) {
        runtimeDir = persisted.runtimeDir;
      }
      if (!runtimeDir && buildId) {
        const candidate = `runtime/${runtimeDirName(buildId, platform, arch, runtimeBuildKey)}`;
        if (existsSync(path.join(this.options.home, candidate))) runtimeDir = candidate;
      }
    }
    const descriptor: RuntimeDescriptor & { pid?: number; bootId?: string } = {
      ...(baseUsable ?? {}),
      ...(runtimeBuildKey ? { buildKey: runtimeBuildKey } : {}),
      ...(runtimeBuiltAt !== undefined
        ? { builtAt: runtimeBuiltAt }
        : baseUsable?.builtAt !== undefined
          ? { builtAt: baseUsable.builtAt }
          : {}),
      ...(buildId ? { buildId } : {}),
      ...(baseUsable?.appVersion
        ? {}
        : appVersionOfBuildId(buildId)
          ? { appVersion: appVersionOfBuildId(buildId) }
          : {}),
      ...(baseUsable?.platform ? {} : { platform }),
      ...(baseUsable?.arch ? {} : { arch }),
      ...(runtimeDir ? { runtimeDir } : {}),
      pid,
      ...(bootId ? { bootId } : {}),
    };
    return {
      pid,
      ...(bootId ? { bootId } : {}),
      ...((snapshot.processStart ??
      identity?.startToken ??
      (instance?.pid === pid ? instance?.processStart : undefined))
        ? {
            processStart:
              snapshot.processStart ??
              identity?.startToken ??
              (instance?.pid === pid ? instance?.processStart : undefined),
          }
        : {}),
      ...((snapshot.startedAt ?? (instance?.pid === pid ? instance?.startedAt : undefined))
        ? { startedAt: snapshot.startedAt ?? (instance?.pid === pid ? instance?.startedAt : undefined) }
        : {}),
      port: snapshot.port,
      ...(buildId ? { buildId } : {}),
      ...(runtimeBuildKey ? { runtimeBuildKey } : {}),
      ...(runtimeBuiltAt !== undefined ? { runtimeBuiltAt } : {}),
      ...(command ? { command } : {}),
      descriptor,
    };
  }

  private readStateForCoordinator(): UpgradeStateV1 | null {
    const read = readUpgradeState(this.options.home);
    if (read.state) return read.state;
    if (read.invalid && !this.invalidLogged.has(read.invalid)) {
      this.invalidLogged.add(read.invalid);
      this.log('server_upgrade_state_invalid', { reason: read.invalid });
    }
    return null;
  }

  private async flushPendingWrite(): Promise<void> {
    if (!this.pendingWrite) return;
    const write = this.pendingWrite;
    try {
      writeUpgradeState(this.options.home, write.state);
      this.pendingWrite = null;
      this.emitStateChanged();
      write.after?.();
    } catch {
      /* retried on the next tick */
    }
  }

  private persistState(state: UpgradeStateV1, after?: () => void): void {
    try {
      writeUpgradeState(this.options.home, state);
      this.pendingWrite = null;
      this.emitStateChanged();
      after?.();
    } catch {
      this.pendingWrite = { state, ...(after ? { after } : {}) };
    }
  }

  private emitStateChanged(): void {
    if (!this.options.onStateChanged) return;
    try {
      this.options.onStateChanged(this.status());
    } catch {
      /* UI hook must never break supervision */
    }
  }

  private async tryRegister(fetchHealth: boolean): Promise<void> {
    const snapshot = this.options.localServer.identitySnapshot();
    if (!this.isAttachedState(snapshot.mode) || snapshot.pid === null) {
      this.registrationNeeded = false;
      return;
    }
    let ownLayout: RuntimeLayout;
    try {
      ownLayout = await this.options.getOwnRuntime();
    } catch {
      // Own runtime not ready yet: retry on the next tick.
      return;
    }
    const health = fetchHealth ? await this.options.localServer.health() : null;
    const summary = await this.collectServerSummary(health);
    if (!summary) return;
    const own = descriptorFromLayout(ownLayout, this.options.home);
    this.rememberOwn(own);
    const state = this.readStateForCoordinator() ?? createEmptyState();
    const nowIso = new Date(this.now()).toISOString();
    const decision = decideRegistration({
      own,
      observed: summary.descriptor,
      state,
      now: nowIso,
      registeredBy: { appVersion: this.options.appVersion, pid: process.pid },
    });
    if (decision.mismatch) {
      const mismatchKey = `${decision.mismatch.serverBuildId}:${decision.mismatch.appBuildId}:${decision.mismatch.relation}`;
      if (!this.skipLogged.has(`mismatch:${mismatchKey}`)) {
        this.skipLogged.add(`mismatch:${mismatchKey}`);
        this.log('server_build_mismatch', { ...decision.mismatch });
      }
    }
    const changed = JSON.stringify(decision.state) !== JSON.stringify(state);
    if (changed) {
      try {
        writeUpgradeState(this.options.home, decision.state);
        this.pendingWrite = null;
      } catch {
        // State file is unwritable: retry registration on the next tick.
        this.registrationNeeded = true;
        return;
      }
    }
    this.logRegistrationDecision(decision, own, summary, nowIso);
    if (changed) this.emitStateChanged();
    this.registrationNeeded = false;
  }

  private logRegistrationDecision(
    decision: RegistrationDecision,
    own: RuntimeDescriptor,
    summary: ServerSummary,
    nowIso: string,
  ): void {
    if (decision.registered) {
      this.log('server_upgrade_registered', {
        targetBuildKey: own.buildKey ?? '',
        ...(own.buildId ? { targetBuildId: own.buildId } : {}),
        ...(summary.runtimeBuildKey ? { activeBuildKey: summary.runtimeBuildKey } : {}),
        ...(summary.buildId ? { activeBuildId: summary.buildId } : {}),
        activePid: summary.pid,
        createdAt: nowIso,
      });
    }
    if (decision.cleared) {
      this.log('server_upgrade_cleared', { ...decision.cleared });
    }
    if (decision.skipped) {
      const key = `${decision.skipped.reason}:${own.buildKey ?? ''}:${decision.skipped.activeBuildKey ?? ''}:${decision.skipped.pendingBuildKey ?? ''}`;
      if (!this.skipLogged.has(key)) {
        this.skipLogged.add(key);
        this.log('server_upgrade_skipped', { ...decision.skipped });
      }
    }
  }

  private async recoverStaleLock(): Promise<void> {
    const read = readUpgradeLock(this.options.home, this.lookup);
    if (read.status === 'missing') return;
    if (read.status === 'invalid') {
      clearStaleUpgradeLockFile(upgradeLockPath(this.options.home), this.lookup);
      return;
    }
    if (read.holder !== 'stale') return;
    if (read.lock.owner.pid === process.pid) return;
    const cleared = clearStaleUpgradeLockFile(upgradeLockPath(this.options.home), this.lookup);
    if (!cleared.removed) return;
    const lock = read.lock;
    const health = await this.options.localServer.health();
    const summary = await this.collectServerSummary(health);
    const server = summary
      ? { pid: summary.pid, ...(summary.runtimeBuildKey ? { runtimeBuildKey: summary.runtimeBuildKey } : {}) }
      : null;
    const result = decideStaleLockRecovery({ lock, server });
    this.log('server_upgrade_lock_recovered', { result, ownerPid: lock.owner.pid });
    if (result === 'completed' && summary) {
      const state = this.readStateForCoordinator() ?? createEmptyState();
      const nowIso = new Date(this.now()).toISOString();
      const targetDesc = lock.target;
      const active: UpgradeStateV1['active'] = {
        ...(targetDesc.buildKey ? { buildKey: targetDesc.buildKey } : {}),
        ...(targetDesc.buildId ? { buildId: targetDesc.buildId } : {}),
        ...(targetDesc.buildId ? { appVersion: appVersionOfBuildId(targetDesc.buildId) ?? '' } : {}),
        builtAt: null,
        ...(targetDesc.runtimeDir ? { runtimeDir: targetDesc.runtimeDir } : {}),
        observedAt: nowIso,
        pid: summary.pid,
        ...(summary.bootId ? { bootId: summary.bootId } : {}),
      };
      const pending = state.pending && state.pending.target.buildKey === targetDesc.buildKey ? null : state.pending;
      this.persistState({ version: 1, active, pending });
      this.log('server_upgrade_cleared', {
        reason: 'active_matches_target',
        ...(targetDesc.buildKey ? { targetBuildKey: targetDesc.buildKey } : {}),
      });
    }
  }

  private async maybeAutoSwitch(): Promise<void> {
    if (this.switching) return;
    if (this.options.isQuitting?.()) return;
    if (!this.localAttached()) return;
    const state = this.readStateForCoordinator();
    const pending = state?.pending;
    if (!state || !pending) return;
    let ownLayout: RuntimeLayout;
    try {
      ownLayout = await this.options.getOwnRuntime();
    } catch {
      return;
    }
    const own = descriptorFromLayout(ownLayout, this.options.home);
    this.rememberOwn(own);
    if (!pending.target.buildKey || own.buildKey !== pending.target.buildKey) return;
    if (!isPendingAutoEligible(pending, this.now())) return;
    const lockRead = readUpgradeLock(this.options.home, this.lookup);
    if (lockRead.status === 'present' && isLockHeld(lockRead.holder) && lockRead.lock.owner.pid !== process.pid) {
      const lockKey = `${lockRead.lock.owner.pid}:${lockRead.lock.acquiredAt}`;
      if (this.deferredLockLoggedFor !== lockKey) {
        this.deferredLockLoggedFor = lockKey;
        this.log('server_upgrade_deferred', {
          reason: 'lock_busy',
          ...(this.options.localServer.identitySnapshot().pid !== null
            ? { activePid: this.options.localServer.identitySnapshot().pid ?? 0 }
            : {}),
        });
      }
      return;
    }
    if (this.nextHealthAt > this.now()) return;
    const health = await this.options.localServer.health();
    if (!health) {
      this.healthFailures += 1;
      const base = this.options.healthRetryBaseMs ?? DEFAULT_HEALTH_RETRY_BASE_MS;
      const max = this.options.healthRetryMaxMs ?? DEFAULT_HEALTH_RETRY_MAX_MS;
      this.nextHealthAt = this.now() + Math.min(max, base * 2 ** Math.max(0, this.healthFailures - 1));
      return;
    }
    this.healthFailures = 0;
    this.nextHealthAt = 0;
    let supportsServerStop = true;
    if (health.activeTerminals === undefined) {
      const capabilities = await this.options.localServer.capabilities();
      supportsServerStop = capabilities?.has('server_stop') === true;
    }
    const eligibility = evaluateAutoEligibility(health, { supportsServerStop });
    if (eligibility !== 'eligible') {
      if (eligibility === 'legacy_server' || eligibility === 'health_unavailable') {
        const key = `${eligibility}:${pending.target.buildKey ?? ''}`;
        if (!this.skipLogged.has(key)) {
          this.skipLogged.add(key);
          this.log('server_upgrade_skipped', {
            reason: eligibility,
            ...(own.buildKey ? { ownBuildKey: own.buildKey } : {}),
            ...(state.active?.buildKey ? { activeBuildKey: state.active.buildKey } : {}),
            ...(pending.target.buildKey ? { pendingBuildKey: pending.target.buildKey } : {}),
          });
        }
      }
      return;
    }
    const summary = await this.collectServerSummary(health);
    if (!summary) return;
    const capabilities = await this.options.localServer.capabilities();
    await this.executeSwitch({
      manual: false,
      state,
      target: pending.target,
      own,
      summary,
      health,
      capabilities,
    });
  }

  private async executeSwitch(input: {
    manual: boolean;
    confirmed?: boolean;
    state: UpgradeStateV1;
    target: RuntimeDescriptor;
    own: RuntimeDescriptor;
    summary: ServerSummary;
    health: ServerHealth | null;
    capabilities: Set<string> | null;
  }): Promise<ServerSwitchOutcome> {
    if (this.switching) {
      return { outcome: 'deferred', reason: 'switch_in_progress', targetBuildKey: input.target.buildKey };
    }
    this.switching = true;
    this.emitStateChanged();
    const startedAt = this.now();
    const { manual, state, target, summary } = input;
    const pendingBefore = state.pending;
    const targetBuildKey = target.buildKey ?? '';
    let lock: UpgradeLockV1 | null = null;
    let lockOwner: UpgradeLockV1['owner'] | null = null;
    let settledOutcome: 'upgraded' | 'rolled_back' | null = null;
    const releaseLock = (): void => {
      if (!lock || !lockOwner) return;
      releaseUpgradeLock(upgradeLockPath(this.options.home), lockOwner);
      lock = null;
      lockOwner = null;
    };
    const failPending = (
      reason: string,
      opts: { paused?: boolean; fallback?: RuntimeDescriptor } = {},
    ): UpgradePendingRecord | null => {
      if (!pendingBefore) return null;
      return recordAttemptFailure(pendingBefore, {
        nowMs: this.now(),
        reason,
        manual,
        result: 'failed',
        rolledBack: false,
        ...(opts.paused !== undefined ? { pause: opts.paused } : {}),
        ...(opts.fallback !== undefined ? { fallback: opts.fallback } : { fallback: null }),
      });
    };
    try {
      // Phase prepare: target layout must be complete. Try own ensure once.
      let targetLayout = layoutFromDescriptor(this.options.home, target);
      if (!targetLayout || !layoutIsComplete(targetLayout)) {
        if (target.buildKey && input.own.buildKey === target.buildKey) {
          try {
            const ensured = await this.options.getOwnRuntime();
            const candidate = layoutFromDescriptor(this.options.home, target);
            if (candidate && layoutIsComplete(candidate)) targetLayout = candidate;
            else if (layoutIsComplete(ensured) && ensured.buildKey === target.buildKey) targetLayout = ensured;
          } catch (error) {
            const reason =
              upgradeErrorCode(error) === 'runtime_incomplete' ? 'runtime_incomplete' : 'runtime_copy_failed';
            return this.failPrepare(reason, manual, targetBuildKey, startedAt, state, pendingBefore);
          }
        }
      }
      if (!targetLayout || !layoutIsComplete(targetLayout) || !target.buildKey || !target.runtimeDir) {
        return this.failPrepare('runtime_incomplete', manual, targetBuildKey, startedAt, state, pendingBefore);
      }
      // Precheck old server layout for rollback.
      const oldDescriptor = summary.descriptor;
      const oldLayout =
        oldDescriptor.runtimeDir && oldDescriptor.buildKey
          ? layoutFromDescriptor(this.options.home, oldDescriptor)
          : null;
      const oldRollbackAvailable = !!oldLayout && layoutIsComplete(oldLayout);
      const capabilities = input.capabilities;
      const supportsServerStop = capabilities?.has('server_stop') === true;
      if (!manual) {
        if (!supportsServerStop) {
          const key = `legacy_server:${targetBuildKey}`;
          if (!this.skipLogged.has(key)) {
            this.skipLogged.add(key);
            this.log('server_upgrade_skipped', {
              reason: 'legacy_server',
              ...(input.own.buildKey ? { ownBuildKey: input.own.buildKey } : {}),
              ...(state.active?.buildKey ? { activeBuildKey: state.active.buildKey } : {}),
              pendingBuildKey: targetBuildKey,
            });
          }
          return { outcome: 'deferred', reason: 'legacy_server', targetBuildKey, oldPid: summary.pid };
        }
        if (!oldRollbackAvailable) {
          const key = `rollback_unavailable:${targetBuildKey}`;
          if (!this.skipLogged.has(key)) {
            this.skipLogged.add(key);
            this.log('server_upgrade_skipped', {
              reason: 'rollback_unavailable',
              ...(input.own.buildKey ? { ownBuildKey: input.own.buildKey } : {}),
              ...(oldDescriptor.buildKey ? { activeBuildKey: oldDescriptor.buildKey } : {}),
              pendingBuildKey: targetBuildKey,
            });
          }
          return { outcome: 'deferred', reason: 'rollback_unavailable', targetBuildKey, oldPid: summary.pid };
        }
        const eligibility = evaluateAutoEligibility(input.health, { supportsServerStop });
        if (eligibility !== 'eligible') {
          const reason =
            eligibility === 'busy' ? 'busy' : eligibility === 'legacy_server' ? 'legacy_server' : 'health_unavailable';
          this.log('server_upgrade_deferred', { reason, activePid: summary.pid });
          return {
            outcome: 'deferred',
            reason,
            targetBuildKey,
            oldPid: summary.pid,
            ...(input.health
              ? {
                  activeRuns: input.health.activeRuns,
                  activeTasks: input.health.activeTasks,
                  ...(input.health.activeTerminals !== undefined
                    ? { activeTerminals: input.health.activeTerminals }
                    : {}),
                }
              : {}),
          };
        }
      }
      // Acquire switch lock (stale holders were recovered on the tick path).
      const existingLock = readUpgradeLock(this.options.home, this.lookup);
      if (
        existingLock.status === 'present' &&
        isLockHeld(existingLock.holder) &&
        existingLock.lock.owner.pid !== process.pid
      ) {
        this.log('server_upgrade_deferred', { reason: 'lock_busy', activePid: summary.pid });
        return { outcome: 'deferred', reason: 'lock_busy', targetBuildKey, oldPid: summary.pid };
      }
      if (existingLock.status === 'invalid') {
        clearStaleUpgradeLockFile(upgradeLockPath(this.options.home), this.lookup);
      } else if (
        existingLock.status === 'present' &&
        existingLock.holder === 'stale' &&
        existingLock.lock.owner.pid !== process.pid
      ) {
        clearStaleUpgradeLockFile(upgradeLockPath(this.options.home), this.lookup);
      }
      const ownerIdentity = processIdentityOf(process.pid);
      const nowIso = new Date(this.now()).toISOString();
      const candidateLock: UpgradeLockV1 = {
        version: 1,
        owner: {
          pid: process.pid,
          ...(ownerIdentity?.startToken ? { processStart: ownerIdentity.startToken } : {}),
          startedAt: nowIso,
        },
        acquiredAt: nowIso,
        target: {
          buildKey: target.buildKey,
          ...(target.buildId ? { buildId: target.buildId } : {}),
          runtimeDir: target.runtimeDir,
        },
        previous: {
          pid: summary.pid,
          ...(summary.bootId ? { bootId: summary.bootId } : {}),
          ...(summary.buildId ? { buildId: summary.buildId } : {}),
          ...(summary.runtimeBuildKey ? { runtimeBuildKey: summary.runtimeBuildKey } : {}),
          ...(oldDescriptor.runtimeDir ? { runtimeDir: oldDescriptor.runtimeDir } : {}),
          exitMethod: supportsServerStop ? 'api' : 'signal',
        },
        manual,
      };
      if (!acquireUpgradeLock(upgradeLockPath(this.options.home), candidateLock)) {
        this.log('server_upgrade_deferred', { reason: 'lock_busy', activePid: summary.pid });
        return { outcome: 'deferred', reason: 'lock_busy', targetBuildKey, oldPid: summary.pid };
      }
      lock = candidateLock;
      lockOwner = candidateLock.owner;

      // Recheck health + identity under the lock (step 3).
      const freshHealth = await this.options.localServer.health();
      const freshSummary = await this.collectServerSummary(freshHealth);
      if (
        !freshSummary ||
        freshSummary.pid !== summary.pid ||
        (summary.bootId && freshSummary.bootId && freshSummary.bootId !== summary.bootId)
      ) {
        this.log('server_upgrade_deferred', {
          reason: 'identity_changed',
          activePid: freshSummary?.pid ?? summary.pid,
        });
        return {
          outcome: 'deferred',
          reason: 'identity_changed',
          targetBuildKey,
          oldPid: freshSummary?.pid ?? summary.pid,
        };
      }
      if (!manual) {
        const freshCapabilities = await this.options.localServer.capabilities();
        const freshSupports = freshCapabilities?.has('server_stop') === true;
        const freshEligibility = evaluateAutoEligibility(freshHealth, { supportsServerStop: freshSupports });
        if (freshEligibility === 'busy') {
          this.log('server_upgrade_deferred', { reason: 'busy', activePid: freshSummary.pid });
          return {
            outcome: 'deferred',
            reason: 'busy',
            targetBuildKey,
            oldPid: freshSummary.pid,
            ...(freshHealth
              ? {
                  activeRuns: freshHealth.activeRuns,
                  activeTasks: freshHealth.activeTasks,
                  ...(freshHealth.activeTerminals !== undefined
                    ? { activeTerminals: freshHealth.activeTerminals }
                    : {}),
                }
              : {}),
          };
        }
        if (freshEligibility === 'legacy_server') {
          const key = `legacy_server:${targetBuildKey}`;
          if (!this.skipLogged.has(key)) {
            this.skipLogged.add(key);
            this.log('server_upgrade_skipped', {
              reason: 'legacy_server',
              ...(input.own.buildKey ? { ownBuildKey: input.own.buildKey } : {}),
              ...(state.active?.buildKey ? { activeBuildKey: state.active.buildKey } : {}),
              pendingBuildKey: targetBuildKey,
            });
          }
          return { outcome: 'deferred', reason: 'legacy_server', targetBuildKey, oldPid: freshSummary.pid };
        }
        if (freshEligibility !== 'eligible') {
          return {
            outcome: 'deferred',
            reason: freshEligibility === 'health_unavailable' ? 'health_unavailable' : freshEligibility,
            targetBuildKey,
            oldPid: freshSummary.pid,
          };
        }
      }
      const healthForLog = freshHealth ?? input.health;
      this.log('server_upgrade_started', {
        manual,
        targetBuildKey,
        activePid: freshSummary.pid,
        ...(freshSummary.runtimeBuildKey ? { activeBuildKey: freshSummary.runtimeBuildKey } : {}),
        ...(freshSummary.buildId ? { activeBuildId: freshSummary.buildId } : {}),
        activeRuns: healthForLog?.activeRuns ?? 0,
        activeTasks: healthForLog?.activeTasks ?? 0,
        activeTerminals: healthForLog?.activeTerminals ?? 0,
      });

      // Step 4: stop old server with switch intent. Automatic switches never
      // confirm; a manual switch only interrupts busy work after the user
      // accepted the confirmation dialog.
      const stopResult = await this.options.localServer.stop({
        confirm: manual && input.confirmed === true,
        intent: 'switch',
        ...(this.options.stopWaitMs !== undefined ? { waitMs: this.options.stopWaitMs } : {}),
      });
      // 503 draining means someone else already started shutting the server
      // down (an explicit user/sibling stop); never adopt that as our switch.
      if (stopResult.draining) {
        this.log('server_upgrade_deferred', { reason: 'user_stopped', activePid: freshSummary.pid });
        return { outcome: 'deferred', reason: 'user_stopped', targetBuildKey, oldPid: freshSummary.pid };
      }
      const classification = classifyStopResult(stopResult);
      if (classification.outcome === 'ignored') {
        this.log('server_upgrade_deferred', { reason: 'external', activePid: freshSummary.pid });
        return { outcome: 'deferred', reason: 'external', targetBuildKey, oldPid: freshSummary.pid };
      }
      if (classification.outcome === 'deferred') {
        this.log('server_upgrade_deferred', { reason: classification.reason, activePid: freshSummary.pid });
        const activeRuns = stopResult.activeRuns ?? freshHealth?.activeRuns;
        const activeTasks = stopResult.activeTasks ?? freshHealth?.activeTasks;
        const activeTerminals = stopResult.activeTerminals ?? freshHealth?.activeTerminals;
        return {
          outcome: 'deferred',
          reason: classification.reason,
          targetBuildKey,
          oldPid: freshSummary.pid,
          ...(activeRuns !== undefined ? { activeRuns } : {}),
          ...(activeTasks !== undefined ? { activeTasks } : {}),
          ...(activeTerminals !== undefined ? { activeTerminals } : {}),
        };
      }
      if (classification.outcome === 'failed') {
        const reason = classification.reason;
        this.log('server_upgrade_failed', {
          phase: 'stop',
          reason,
          manual,
          targetBuildKey,
          ...(freshSummary.runtimeBuildKey ? { activeBuildKey: freshSummary.runtimeBuildKey } : {}),
          oldPid: freshSummary.pid,
          durationMs: this.now() - startedAt,
        });
        const nextPending = pendingBefore ? failPending(reason) : null;
        this.persistState({ version: 1, active: state.active, pending: nextPending });
        return { outcome: 'failed', reason, targetBuildKey, oldPid: freshSummary.pid };
      }

      // Step 5: confirm stop intent marker.
      const method = stopResult.method ?? 'none';
      const markerPath = path.join(this.options.home, STOP_MARKER_NAME);
      const marker = readServerStopMarker(markerPath);
      const markerMatches =
        marker !== null &&
        marker.pid === freshSummary.pid &&
        (!freshSummary.bootId || !marker.bootId || marker.bootId === freshSummary.bootId) &&
        (!freshSummary.processStart || !marker.processStart || marker.processStart === freshSummary.processStart);
      // Pre-slice4 servers have `server_stop` but ignore `intent:'switch'` and
      // write `api` (or overwrite a signal-fallback `switch` with `SIGTERM`);
      // accept that only when this coordinator holds the lock, matched the
      // exact pid and got an API/confirmed stop. A slice4+ server's `api`
      // marker (or any other reason) still means an explicit external stop.
      const preSlice4 = freshHealth
        ? freshHealth.runtimeBuildKey === undefined
        : (() => {
            const instance = readInstanceFile(this.options.home);
            return !!instance && instance.pid === freshSummary.pid && instance.runtimeBuildKey === undefined;
          })();
      let expectedReasons: string[];
      if (method === 'api') expectedReasons = preSlice4 ? ['switch', 'api'] : ['switch'];
      else if (method === 'signal' || method === 'sigkill') expectedReasons = ['switch', 'SIGTERM'];
      else expectedReasons = [];
      if (marker && markerMatches && !expectedReasons.includes(marker.reason)) {
        this.log('server_upgrade_deferred', { reason: 'user_stopped', activePid: freshSummary.pid });
        return { outcome: 'deferred', reason: 'user_stopped', targetBuildKey, oldPid: freshSummary.pid };
      }

      // Step 6: start the target layout.
      let newPid: number | null = null;
      try {
        // Stable links follow the selected target while we hold the upgrade lock.
        alignRuntimeLinks(targetLayout, { platform: targetLayout.platform, log: (msg, data) => this.log(msg, data) });
        const mode = await this.options.localServer.startWithLayout(targetLayout);
        if (mode === 'external') {
          this.log('server_upgrade_deferred', { reason: 'external', activePid: freshSummary.pid });
          return { outcome: 'deferred', reason: 'external', targetBuildKey, oldPid: freshSummary.pid };
        }
        const newHealth = await this.options.localServer.health();
        newPid = this.options.localServer.identitySnapshot().pid ?? newHealth?.pid ?? null;
        if (!newHealth || newPid === null || (newHealth.pid !== undefined && newHealth.pid !== newPid)) {
          throw Object.assign(new Error('new server health invalid'), { code: 'health_invalid' });
        }
        if (
          target.buildKey &&
          newHealth.runtimeBuildKey !== undefined &&
          newHealth.runtimeBuildKey !== target.buildKey
        ) {
          throw Object.assign(new Error('runtime mismatch'), { code: 'runtime_mismatch' });
        }
        if (newHealth.buildId !== undefined && target.buildId && newHealth.buildId !== target.buildId) {
          throw Object.assign(new Error('runtime mismatch'), { code: 'runtime_mismatch' });
        }
        if (freshSummary.bootId && newHealth.bootId && newHealth.bootId === freshSummary.bootId) {
          throw Object.assign(new Error('same boot'), { code: 'wrong_instance' });
        }
        const instance = readInstanceFile(this.options.home);
        if (
          instance &&
          (instance.pid !== newPid ||
            (target.buildKey && instance.runtimeBuildKey && instance.runtimeBuildKey !== target.buildKey))
        ) {
          throw Object.assign(new Error('server.json not updated'), { code: 'wrong_instance' });
        }
        const nowIsoDone = new Date(this.now()).toISOString();
        const active: UpgradeStateV1['active'] = {
          ...(target.buildKey ? { buildKey: target.buildKey } : {}),
          ...(target.depsKey ? { depsKey: target.depsKey } : {}),
          ...(target.buildId ? { buildId: target.buildId } : {}),
          ...(target.appVersion ? { appVersion: target.appVersion } : {}),
          builtAt: target.builtAt ?? null,
          ...(target.platform ? { platform: target.platform } : {}),
          ...(target.arch ? { arch: target.arch } : {}),
          ...(target.runtimeDir ? { runtimeDir: target.runtimeDir } : {}),
          ...(newPid !== null ? { pid: newPid } : {}),
          ...(newHealth.bootId ? { bootId: newHealth.bootId } : {}),
          observedAt: nowIsoDone,
        };
        this.persistState({ version: 1, active, pending: null }, () => {
          this.log('server_upgrade_completed', {
            manual,
            targetBuildKey,
            ...(target.buildId ? { targetBuildId: target.buildId } : {}),
            oldPid: freshSummary.pid,
            newPid,
            durationMs: this.now() - startedAt,
          });
        });
        try {
          this.options.onUpgraded?.({
            manual,
            oldPid: freshSummary.pid,
            newPid,
            targetBuildKey,
            ...(target.buildId ? { targetBuildId: target.buildId } : {}),
          });
        } catch {
          /* hook must not break switch */
        }
        this.pendingTargetKey = target.buildKey ?? null;
        settledOutcome = 'upgraded';
        return {
          outcome: 'upgraded',
          targetBuildKey,
          oldPid: freshSummary.pid,
          newPid: newPid ?? null,
        };
      } catch (error) {
        const startFailure = classifyStartFailure(error);
        const startReason = startFailure.reason;
        const discardPid = this.options.localServer.identitySnapshot().pid;
        this.log('server_upgrade_failed', {
          phase: 'start',
          reason: startReason,
          manual,
          targetBuildKey,
          ...(freshSummary.runtimeBuildKey ? { activeBuildKey: freshSummary.runtimeBuildKey } : {}),
          oldPid: freshSummary.pid,
          ...(discardPid !== null ? { newPid: discardPid } : {}),
          durationMs: this.now() - startedAt,
        });
        // Rollback to the previous layout when available.
        if (!oldLayout || !layoutIsComplete(oldLayout)) {
          const rbReason = 'rollback_unavailable';
          const nextPending = pendingBefore
            ? recordAttemptFailure(pendingBefore, {
                nowMs: this.now(),
                reason: rbReason,
                manual,
                result: 'failed',
                rolledBack: false,
                pause: true,
                ...(oldDescriptor.buildKey && oldDescriptor.runtimeDir
                  ? { fallback: oldDescriptor }
                  : { fallback: null }),
              })
            : null;
          this.persistState({ version: 1, active: state.active, pending: nextPending }, () => {
            this.log('server_upgrade_rollback_failed', {
              reason: rbReason,
              targetBuildKey,
              ...(oldDescriptor.buildKey ? { oldRuntimeBuildKey: oldDescriptor.buildKey } : {}),
              ...(oldDescriptor.runtimeDir ? { oldRuntimeDir: oldDescriptor.runtimeDir } : {}),
            });
          });
          try {
            this.options.onRollbackFailed?.({ manual, reason: rbReason, startReason });
          } catch {
            /* ignore */
          }
          return {
            outcome: 'rollback_failed',
            reason: rbReason,
            startReason,
            targetBuildKey,
            oldPid: freshSummary.pid,
            ...(discardPid !== null ? { newPid: discardPid } : {}),
          };
        }
        try {
          const relink = alignRuntimeLinks(oldLayout, {
            platform: oldLayout.platform,
            log: (msg, data) => this.log(msg, data),
          });
          if (relink.failed.length > 0) {
            throw Object.assign(new Error('rollback link update failed'), { code: 'runtime_link_update_failed' });
          }
          await this.options.localServer.startWithLayout(oldLayout);
          const oldHealth = await this.options.localServer.health();
          const rbPid = this.options.localServer.identitySnapshot().pid ?? oldHealth?.pid ?? null;
          if (!oldHealth || rbPid === null) {
            throw Object.assign(new Error('rollback health invalid'), { code: 'health_invalid' });
          }
          if (oldDescriptor.buildId && oldHealth.buildId && oldHealth.buildId !== oldDescriptor.buildId) {
            throw Object.assign(new Error('rollback runtime mismatch'), { code: 'runtime_mismatch' });
          }
          if (
            oldDescriptor.buildKey &&
            oldHealth.runtimeBuildKey !== undefined &&
            oldHealth.runtimeBuildKey !== oldDescriptor.buildKey
          ) {
            throw Object.assign(new Error('rollback runtime mismatch'), { code: 'runtime_mismatch' });
          }
          const nowIsoRb = new Date(this.now()).toISOString();
          const nextPending = pendingBefore
            ? recordAttemptFailure(pendingBefore, {
                nowMs: this.now(),
                reason: startReason,
                manual,
                result: 'rolled_back',
                rolledBack: true,
                fallback: null,
              })
            : null;
          const active: UpgradeStateV1['active'] = oldDescriptor.runtimeDir
            ? {
                ...(oldDescriptor.buildKey ? { buildKey: oldDescriptor.buildKey } : {}),
                ...(oldDescriptor.depsKey ? { depsKey: oldDescriptor.depsKey } : {}),
                ...(oldDescriptor.buildId ? { buildId: oldDescriptor.buildId } : {}),
                ...(oldDescriptor.appVersion ? { appVersion: oldDescriptor.appVersion } : {}),
                builtAt: oldDescriptor.builtAt ?? null,
                ...(oldDescriptor.platform ? { platform: oldDescriptor.platform } : {}),
                ...(oldDescriptor.arch ? { arch: oldDescriptor.arch } : {}),
                runtimeDir: oldDescriptor.runtimeDir,
                ...(rbPid !== null ? { pid: rbPid } : {}),
                ...(oldHealth.bootId ? { bootId: oldHealth.bootId } : {}),
                observedAt: nowIsoRb,
              }
            : state.active;
          this.persistState({ version: 1, active, pending: nextPending }, () => {
            this.log('server_upgrade_rolled_back', {
              reason: startReason,
              manual,
              targetBuildKey,
              ...(oldDescriptor.buildKey ? { oldRuntimeBuildKey: oldDescriptor.buildKey } : {}),
              ...(oldDescriptor.buildId ? { oldBuildId: oldDescriptor.buildId } : {}),
              oldPid: freshSummary.pid,
              newPid: rbPid,
              durationMs: this.now() - startedAt,
            });
          });
          try {
            this.options.onRolledBack?.({
              manual,
              attempts: nextPending?.attempts ?? 0,
              reason: startReason,
              targetBuildKey,
              oldPid: freshSummary.pid,
              newPid: rbPid,
            });
          } catch {
            /* ignore */
          }
          settledOutcome = 'rolled_back';
          return {
            outcome: 'rolled_back',
            reason: startReason,
            targetBuildKey,
            oldPid: freshSummary.pid,
            newPid: rbPid,
            attempts: nextPending?.attempts ?? 0,
          };
        } catch (rbError) {
          const rbCode = upgradeErrorCode(rbError);
          const rbReason = rollbackFailureReason(rbCode ?? startReason);
          const nextPending = pendingBefore
            ? recordAttemptFailure(pendingBefore, {
                nowMs: this.now(),
                reason: rbReason,
                manual,
                result: 'failed',
                rolledBack: false,
                pause: true,
                ...(oldDescriptor.buildKey && oldDescriptor.runtimeDir
                  ? { fallback: oldDescriptor }
                  : { fallback: null }),
              })
            : null;
          this.persistState({ version: 1, active: state.active, pending: nextPending }, () => {
            this.log('server_upgrade_rollback_failed', {
              reason: rbReason,
              targetBuildKey,
              ...(oldDescriptor.buildKey ? { oldRuntimeBuildKey: oldDescriptor.buildKey } : {}),
              ...(oldDescriptor.runtimeDir ? { oldRuntimeDir: oldDescriptor.runtimeDir } : {}),
            });
          });
          try {
            this.options.onRollbackFailed?.({ manual, reason: rbReason, startReason });
          } catch {
            /* ignore */
          }
          return {
            outcome: 'rollback_failed',
            reason: rbReason,
            startReason,
            targetBuildKey,
            oldPid: freshSummary.pid,
            ...(discardPid !== null ? { newPid: discardPid } : {}),
          };
        }
      }
    } finally {
      releaseLock();
      this.switching = false;
      this.emitStateChanged();
      if (settledOutcome) {
        try {
          this.options.onSwitchSettled?.({ outcome: settledOutcome, manual, targetBuildKey });
        } catch {
          /* hook must not break switch */
        }
      }
    }
    return { outcome: 'failed', reason: 'unknown', targetBuildKey };
  }

  private failPrepare(
    reason: 'runtime_incomplete' | 'runtime_copy_failed',
    manual: boolean,
    targetBuildKey: string,
    startedAt: number,
    state: UpgradeStateV1,
    pending: UpgradePendingRecord | null,
  ): ServerSwitchOutcome {
    this.log('server_upgrade_failed', {
      phase: 'prepare',
      reason,
      manual,
      targetBuildKey,
      ...(state.active?.buildKey ? { activeBuildKey: state.active.buildKey } : {}),
      durationMs: this.now() - startedAt,
    });
    if (pending) {
      const nextPending = recordAttemptFailure(pending, {
        nowMs: this.now(),
        reason,
        manual,
        result: 'failed',
        rolledBack: false,
        fallback: null,
      });
      this.persistState({ version: 1, active: state.active, pending: nextPending });
    }
    return { outcome: 'prepare_failed', reason, targetBuildKey };
  }
}
