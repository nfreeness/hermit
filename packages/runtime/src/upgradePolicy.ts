/**
 * Pure decision policy for deferred server upgrades.
 *
 * No Electron or filesystem imports: `tests/unit/desktopUpgradePolicy.test.ts`
 * exercises the comparison, registration, idle, backoff, failure, lock and
 * startup-layout rules directly. `upgradeState.ts` owns persistence and
 * `serverUpgrade.ts` sequences the actual stop / start / rollback steps.
 */
import { compareVersions } from './updatePolicy.js';

export type RuntimeRelation = 'same' | 'newer' | 'older' | 'unknown';

export interface RuntimeDescriptor {
  /** Content key: server code + web + depsKey. Equal means the same runtime. */
  buildKey?: string;
  depsKey?: string;
  /** `desktop@<appVersion>`; older servers / CLI may omit or leave empty. */
  buildId?: string;
  appVersion?: string;
  /** ISO stage build time; older markers omit it (state stores null). */
  builtAt?: string | null;
  platform?: string;
  arch?: string;
  /** Relative to home: `runtime/<name>`; no `..`, never absolute. */
  runtimeDir?: string;
}

export type UpgradePendingStatus = 'pending' | 'backoff' | 'paused';

export type UpgradeLastAttemptResult = 'failed' | 'rolled_back' | 'aborted';

export interface UpgradeLastAttempt {
  at: string;
  result: UpgradeLastAttemptResult;
  reason: string;
  manual: boolean;
  rolledBack: boolean;
}

export interface UpgradePendingRecord {
  target: RuntimeDescriptor;
  status: UpgradePendingStatus;
  attempts: number;
  nextEligibleAt: string | null;
  registeredAt: string;
  registeredBy: { appVersion: string; pid: number };
  notified: boolean;
  lastAttempt?: UpgradeLastAttempt;
  fallback?: RuntimeDescriptor;
}

export interface UpgradeActiveRecord extends RuntimeDescriptor {
  pid?: number;
  bootId?: string;
  observedAt: string;
}

export interface UpgradeStateV1 {
  version: 1;
  active: UpgradeActiveRecord | null;
  pending: UpgradePendingRecord | null;
}

export const UPGRADE_IDLE_POLL_MS = 10_000;
export const UPGRADE_IDLE_JITTER_MS = 2_000;
export const UPGRADE_MAX_AUTO_ATTEMPTS = 3;
export const UPGRADE_BACKOFF_BASE_MS = 60_000;
export const UPGRADE_BACKOFF_MAX_MS = 15 * 60_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validTimestamp(value: unknown): number | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

/** Version string from `appVersion`, else parsed from `desktop@<version>`. */
export function descriptorVersion(descriptor: RuntimeDescriptor): string | undefined {
  if (typeof descriptor.appVersion === 'string' && descriptor.appVersion.length > 0) {
    return descriptor.appVersion;
  }
  if (typeof descriptor.buildId === 'string' && descriptor.buildId.startsWith('desktop@')) {
    const version = descriptor.buildId.slice('desktop@'.length);
    if (version.length > 0) return version;
  }
  return undefined;
}

/** Whether a descriptor carries enough identity to be compared / recorded. */
export function hasRuntimeIdentity(descriptor: RuntimeDescriptor | null | undefined): descriptor is RuntimeDescriptor {
  return !!descriptor && (!!descriptor.buildKey || !!descriptor.runtimeDir);
}

/**
 * Compare a candidate runtime against the active one.
 *
 * 1. Known platform/arch mismatch is incomparable.
 * 2. Equal non-empty buildKey is the same content regardless of timestamps.
 * 3. Semver from appVersion / buildId decides different versions.
 * 4. Same version with different keys: builtAt decides; a missing builtAt is
 *    treated as older than any recorded timestamp.
 * 5. A missing buildKey outside the equal-key case is never auto-compared.
 */
export function compareRuntime(candidate: RuntimeDescriptor, active: RuntimeDescriptor): RuntimeRelation {
  if (candidate.platform && active.platform && candidate.platform !== active.platform) return 'unknown';
  if (candidate.arch && active.arch && candidate.arch !== active.arch) return 'unknown';
  const candidateKey = candidate.buildKey;
  const activeKey = active.buildKey;
  if (candidateKey && activeKey && candidateKey === activeKey) return 'same';
  // Rule 5: a missing content key cannot be proven comparable (only equal
  // keys above are `same`); never auto-switch on a partial record.
  if (!candidateKey || !activeKey) return 'unknown';
  const candidateVersion = descriptorVersion(candidate);
  const activeVersion = descriptorVersion(active);
  if (!candidateVersion || !activeVersion) return 'unknown';
  const versionCmp = compareVersions(candidateVersion, activeVersion);
  if (versionCmp === null) return 'unknown';
  if (versionCmp > 0) return 'newer';
  if (versionCmp < 0) return 'older';
  const candidateTime = validTimestamp(candidate.builtAt);
  const activeTime = validTimestamp(active.builtAt);
  if (candidateTime !== null && activeTime !== null) {
    if (candidateTime > activeTime) return 'newer';
    if (candidateTime < activeTime) return 'older';
    return 'unknown';
  }
  if (candidateTime !== null) return 'newer';
  if (activeTime !== null) return 'older';
  return 'unknown';
}

export interface RegistrationMismatch {
  relation: RuntimeRelation;
  serverBuildId: string;
  appBuildId: string;
  serverRuntimeKey?: string;
  appRuntimeKey?: string;
}

export interface RegistrationSkip {
  reason: string;
  ownBuildKey?: string;
  activeBuildKey?: string;
  pendingBuildKey?: string;
}

export interface RegistrationClear {
  reason: string;
  targetBuildKey?: string;
  activeBuildKey?: string;
}

export interface RegistrationDecision {
  state: UpgradeStateV1;
  relation: RuntimeRelation;
  action: 'none' | 'register' | 'refresh_pending' | 'clear_pending' | 'update_active' | 'skip';
  activeUpdated: boolean;
  registered: boolean;
  /** A different pending target (older) was replaced by this registration. */
  replaced: boolean;
  cleared?: RegistrationClear;
  skipped?: RegistrationSkip;
  mismatch?: RegistrationMismatch;
}

export interface DecideRegistrationInput {
  own: RuntimeDescriptor;
  /** Runtime of the currently attached server, or null when none is attached. */
  observed: (RuntimeDescriptor & { pid?: number; bootId?: string }) | null;
  state: UpgradeStateV1;
  now: string;
  registeredBy: { appVersion: string; pid: number };
}

/** Only an active descriptor with a valid relative runtimeDir can be stored. */
function activeFromObserved(
  observed: RuntimeDescriptor & { pid?: number; bootId?: string },
  now: string,
): UpgradeActiveRecord | null {
  if (!observed.runtimeDir) return null;
  return {
    ...(observed.buildKey ? { buildKey: observed.buildKey } : {}),
    ...(observed.depsKey ? { depsKey: observed.depsKey } : {}),
    ...(observed.buildId ? { buildId: observed.buildId } : {}),
    ...(observed.appVersion ? { appVersion: observed.appVersion } : {}),
    builtAt: validTimestamp(observed.builtAt) !== null ? (observed.builtAt as string) : null,
    ...(observed.platform ? { platform: observed.platform } : {}),
    ...(observed.arch ? { arch: observed.arch } : {}),
    runtimeDir: observed.runtimeDir,
    ...(observed.pid !== undefined ? { pid: observed.pid } : {}),
    ...(observed.bootId ? { bootId: observed.bootId } : {}),
    observedAt: now,
  };
}

function freshPending(
  own: RuntimeDescriptor,
  now: string,
  registeredBy: { appVersion: string; pid: number },
): UpgradePendingRecord {
  return {
    target: own,
    status: 'pending',
    attempts: 0,
    nextEligibleAt: null,
    registeredAt: now,
    registeredBy,
    notified: false,
  };
}

function sameRuntimeKey(left: RuntimeDescriptor, right: RuntimeDescriptor): boolean {
  return !!left.buildKey && !!right.buildKey && left.buildKey === right.buildKey;
}

function pendingIsStaleForActive(pending: UpgradePendingRecord, active: RuntimeDescriptor): RegistrationClear | null {
  if (sameRuntimeKey(pending.target, active)) {
    return {
      reason: 'active_matches_target',
      ...(pending.target.buildKey ? { targetBuildKey: pending.target.buildKey } : {}),
      ...(active.buildKey ? { activeBuildKey: active.buildKey } : {}),
    };
  }
  const relation = compareRuntime(pending.target, active);
  if (relation === 'same' || relation === 'older') {
    return {
      reason: relation === 'same' ? 'active_matches_target' : 'pending_stale',
      ...(pending.target.buildKey ? { targetBuildKey: pending.target.buildKey } : {}),
      ...(active.buildKey ? { activeBuildKey: active.buildKey } : {}),
    };
  }
  return null;
}

/**
 * Decide what the current attached shell should do with the persisted state.
 * Never lowers the active runtime, never overwrites a newer pending target,
 * and keeps attempts / backoff / notified when the same target re-registers.
 */
export function decideRegistration(input: DecideRegistrationInput): RegistrationDecision {
  const { own, observed, state, now, registeredBy } = input;
  const unchanged: UpgradeStateV1 = { version: 1, active: state.active, pending: state.pending };

  if (!observed) {
    return {
      state: unchanged,
      relation: 'unknown',
      action: 'none',
      activeUpdated: false,
      registered: false,
      replaced: false,
      skipped: { reason: 'no_server' },
    };
  }

  const mismatch: RegistrationMismatch | undefined =
    observed.buildId && own.buildId && observed.buildId !== own.buildId
      ? {
          relation: compareRuntime(observed, own),
          serverBuildId: observed.buildId,
          appBuildId: own.buildId,
          ...(observed.buildKey ? { serverRuntimeKey: observed.buildKey } : {}),
          ...(own.buildKey ? { appRuntimeKey: own.buildKey } : {}),
        }
      : undefined;

  if (!hasRuntimeIdentity(observed)) {
    return {
      state: unchanged,
      relation: 'unknown',
      action: 'skip',
      activeUpdated: false,
      registered: false,
      replaced: false,
      skipped: {
        reason: 'unknown_runtime',
        ...(own.buildKey ? { ownBuildKey: own.buildKey } : {}),
        ...(state.active?.buildKey ? { activeBuildKey: state.active.buildKey } : {}),
        ...(state.pending?.target.buildKey ? { pendingBuildKey: state.pending.target.buildKey } : {}),
      },
      ...(mismatch ? { mismatch } : {}),
    };
  }

  const nextActive = activeFromObserved(observed, now);
  const activeUpdated = nextActive !== null;
  const activeForCompare: UpgradeActiveRecord = nextActive ?? {
    ...observed,
    observedAt: state.active?.observedAt ?? now,
  };
  const relation = compareRuntime(own, activeForCompare);

  let pending = state.pending;
  let cleared: RegistrationClear | undefined;

  // A pending target that is already active or older than the active runtime
  // is stale (another shell finished switching, or an old record survived).
  if (pending) {
    const stale = pendingIsStaleForActive(pending, activeForCompare);
    if (stale) {
      pending = null;
      cleared = stale;
    }
  }

  const baseState = (nextPending: UpgradePendingRecord | null, activeUpdate: boolean): UpgradeStateV1 => ({
    version: 1,
    active: activeUpdate && nextActive ? nextActive : state.active,
    pending: nextPending,
  });

  if (relation === 'same') {
    let nextPending = pending;
    if (nextPending && !cleared) {
      const pendingRelation = compareRuntime(nextPending.target, own);
      if (pendingRelation === 'same' || pendingRelation === 'older' || sameRuntimeKey(nextPending.target, own)) {
        cleared = {
          reason: pendingRelation === 'same' ? 'active_matches_target' : 'pending_stale',
          ...(nextPending.target.buildKey ? { targetBuildKey: nextPending.target.buildKey } : {}),
          ...(own.buildKey ? { activeBuildKey: own.buildKey } : {}),
        };
        nextPending = null;
      }
    }
    const changedPending = nextPending !== state.pending;
    return {
      state: baseState(nextPending, activeUpdated),
      relation,
      action: changedPending ? 'clear_pending' : activeUpdated ? 'update_active' : 'none',
      activeUpdated,
      registered: false,
      replaced: false,
      ...(cleared ? { cleared } : {}),
      ...(mismatch ? { mismatch } : {}),
    };
  }

  if (relation === 'newer') {
    if (!pending) {
      return {
        state: baseState(freshPending(own, now, registeredBy), activeUpdated),
        relation,
        action: 'register',
        activeUpdated,
        registered: true,
        replaced: false,
        ...(cleared ? { cleared } : {}),
        ...(mismatch ? { mismatch } : {}),
      };
    }
    const pendingRelation = compareRuntime(own, pending.target);
    if (pendingRelation === 'same' || sameRuntimeKey(own, pending.target)) {
      const refreshed: UpgradePendingRecord = {
        ...pending,
        target: { ...pending.target, ...own },
      };
      return {
        state: baseState(refreshed, activeUpdated),
        relation,
        action: 'refresh_pending',
        activeUpdated,
        registered: false,
        replaced: false,
        ...(mismatch ? { mismatch } : {}),
      };
    }
    if (pendingRelation === 'newer') {
      return {
        state: baseState(freshPending(own, now, registeredBy), activeUpdated),
        relation,
        action: 'register',
        activeUpdated,
        registered: true,
        replaced: true,
        ...(mismatch ? { mismatch } : {}),
      };
    }
    return {
      state: baseState(pending, activeUpdated),
      relation,
      action: 'skip',
      activeUpdated,
      registered: false,
      replaced: false,
      skipped: {
        reason: pendingRelation === 'older' ? 'pending_newer' : 'pending_uncomparable',
        ...(own.buildKey ? { ownBuildKey: own.buildKey } : {}),
        ...(activeForCompare.buildKey ? { activeBuildKey: activeForCompare.buildKey } : {}),
        ...(pending.target.buildKey ? { pendingBuildKey: pending.target.buildKey } : {}),
      },
      ...(mismatch ? { mismatch } : {}),
    };
  }

  // older or unknown: never register, never overwrite a pending target.
  return {
    state: baseState(pending, activeUpdated),
    relation,
    action: 'skip',
    activeUpdated,
    registered: false,
    replaced: false,
    ...(cleared ? { cleared } : {}),
    skipped: {
      reason: relation === 'older' ? 'active_newer' : 'unknown_runtime',
      ...(own.buildKey ? { ownBuildKey: own.buildKey } : {}),
      ...(activeForCompare.buildKey ? { activeBuildKey: activeForCompare.buildKey } : {}),
      ...(pending?.target.buildKey ? { pendingBuildKey: pending.target.buildKey } : {}),
    },
    ...(mismatch ? { mismatch } : {}),
  };
}

export interface WorkCounts {
  activeRuns: number;
  activeTasks: number;
  activeTerminals: number | null;
}

/** Normalize health counts; missing runs/tasks mean the health is unusable. */
export function normalizeHealthCounts(health: unknown): WorkCounts | null {
  if (!isRecord(health)) return null;
  const runs = health.activeRuns;
  const tasks = health.activeTasks;
  if (typeof runs !== 'number' || !Number.isFinite(runs)) return null;
  if (typeof tasks !== 'number' || !Number.isFinite(tasks)) return null;
  const terminals =
    typeof health.activeTerminals === 'number' && Number.isFinite(health.activeTerminals)
      ? health.activeTerminals
      : null;
  return { activeRuns: runs, activeTasks: tasks, activeTerminals: terminals };
}

export function hasActiveWorkCounts(counts: WorkCounts | null): boolean {
  if (!counts) return true;
  return counts.activeRuns > 0 || counts.activeTasks > 0 || (counts.activeTerminals ?? 0) > 0;
}

export type AutoEligibility = 'eligible' | 'busy' | 'legacy_server' | 'terminals_unknown' | 'health_unavailable';

export function evaluateAutoEligibility(health: unknown, options: { supportsServerStop: boolean }): AutoEligibility {
  const counts = normalizeHealthCounts(health);
  if (!counts) return 'health_unavailable';
  if (!options.supportsServerStop) return 'legacy_server';
  if (counts.activeTerminals === null) return 'terminals_unknown';
  if (counts.activeRuns > 0 || counts.activeTasks > 0 || counts.activeTerminals > 0) return 'busy';
  return 'eligible';
}

export interface ManualConfirmPlan {
  needsConfirm: boolean;
  busy: boolean;
  counts: WorkCounts | null;
  legacyServer: boolean;
  terminalsUnknown: boolean;
  rollbackUnavailable: boolean;
}

/**
 * Risk wins over idleness: any of busy work, a legacy server without
 * `server_stop`, unknown terminal counts or no rollback layout asks the user
 * before a manual switch.
 */
export function planManualSwitchConfirm(input: {
  health: unknown;
  supportsServerStop: boolean;
  rollbackAvailable: boolean;
}): ManualConfirmPlan {
  const counts = normalizeHealthCounts(input.health);
  const legacyServer = !input.supportsServerStop;
  const terminalsUnknown = !counts || counts.activeTerminals === null;
  const busy = hasActiveWorkCounts(counts);
  const rollbackUnavailable = !input.rollbackAvailable;
  return {
    needsConfirm: busy || legacyServer || terminalsUnknown || rollbackUnavailable,
    busy,
    counts,
    legacyServer,
    terminalsUnknown,
    rollbackUnavailable,
  };
}

export function upgradeBackoffDelayMs(attempt: number): number {
  const step = Math.max(1, Math.trunc(attempt));
  return Math.min(UPGRADE_BACKOFF_MAX_MS, UPGRADE_BACKOFF_BASE_MS * 2 ** (step - 1));
}

/** Automatic retry eligibility: pending/backoff only, manual bypasses it. */
export function isPendingAutoEligible(pending: UpgradePendingRecord | null, nowMs: number): boolean {
  if (!pending) return false;
  if (pending.status === 'paused') return false;
  if (pending.status === 'pending') {
    if (!pending.nextEligibleAt) return true;
    const at = Date.parse(pending.nextEligibleAt);
    return Number.isNaN(at) ? true : at <= nowMs;
  }
  if (!pending.nextEligibleAt) return true;
  const at = Date.parse(pending.nextEligibleAt);
  return Number.isNaN(at) ? true : at <= nowMs;
}

export interface AttemptFailureInput {
  nowMs: number;
  reason: string;
  manual: boolean;
  /** `rolled_back` after a recovered rollback; `failed` for stop failures / rollback failure. */
  result: UpgradeLastAttemptResult;
  rolledBack: boolean;
  /** Rollback failure pauses automatic retries immediately. */
  pause?: boolean;
  /** Set (or replace) the fallback descriptor; `null` clears it. */
  fallback?: RuntimeDescriptor | null;
}

export function recordAttemptFailure(pending: UpgradePendingRecord, input: AttemptFailureInput): UpgradePendingRecord {
  const attempts = pending.attempts + 1;
  const delay = upgradeBackoffDelayMs(attempts);
  const paused = input.pause === true || attempts >= UPGRADE_MAX_AUTO_ATTEMPTS;
  let fallback = pending.fallback;
  if (input.fallback === null) fallback = undefined;
  else if (input.fallback !== undefined) fallback = input.fallback;
  const next: UpgradePendingRecord = {
    ...pending,
    status: paused ? 'paused' : 'backoff',
    attempts,
    nextEligibleAt: new Date(input.nowMs + delay).toISOString(),
    lastAttempt: {
      at: new Date(input.nowMs).toISOString(),
      result: input.result,
      reason: input.reason,
      manual: input.manual,
      rolledBack: input.rolledBack,
    },
  };
  if (fallback) next.fallback = fallback;
  else delete next.fallback;
  return next;
}

export type UpgradeFailureReason =
  | 'runtime_copy_failed'
  | 'runtime_incomplete'
  | 'busy_race'
  | 'user_stopped'
  | 'identity_changed'
  | 'lock_busy'
  | 'token_mismatch'
  | 'local_owner_required'
  | 'identity_mismatch'
  | 'unverifiable'
  | 'stop_timeout'
  | 'drain_timeout'
  | 'signal_failed'
  | 'stop_unsupported'
  | 'spawn_failed'
  | 'service_start_failed'
  | 'service_target_incompatible'
  | 'exited'
  | 'not_ready'
  | 'wrong_instance'
  | 'runtime_mismatch'
  | 'instance_busy'
  | 'port_foreign'
  | 'port_hermit'
  | 'health_invalid'
  | 'rollback_unavailable'
  | 'rollback_spawn_failed'
  | 'rollback_not_ready'
  | 'rollback_exited'
  | 'rollback_wrong_instance'
  | 'rollback_runtime_mismatch';

export type StopClassification =
  | { outcome: 'stopped' }
  | { outcome: 'deferred'; reason: 'busy_race' | 'user_stopped' | 'identity_changed' }
  | { outcome: 'ignored'; reason: 'external' }
  | { outcome: 'failed'; phase: 'stop'; reason: string };

const STOP_FAILURE_REASONS: Record<string, string> = {
  local_owner_required: 'local_owner_required',
  token_mismatch: 'token_mismatch',
  unverifiable: 'unverifiable',
  identity_mismatch: 'identity_mismatch',
  drain_timeout: 'drain_timeout',
  timeout: 'stop_timeout',
  signal_failed: 'signal_failed',
};

export function classifyStopResult(result: {
  ok: boolean;
  stopped: boolean;
  reason?: string;
  method?: string;
}): StopClassification {
  if (result.ok && result.stopped) return { outcome: 'stopped' };
  if (result.reason === 'external') return { outcome: 'ignored', reason: 'external' };
  if (result.reason === 'busy') return { outcome: 'deferred', reason: 'busy_race' };
  if (!result.ok) {
    return {
      outcome: 'failed',
      phase: 'stop',
      reason: STOP_FAILURE_REASONS[result.reason ?? ''] ?? 'stop_timeout',
    };
  }
  return { outcome: 'failed', phase: 'stop', reason: 'stop_timeout' };
}

const START_FAILURE_CODES: ReadonlySet<string> = new Set([
  'spawn_failed',
  'service_start_failed',
  'service_target_incompatible',
  'exited',
  'not_ready',
  'wrong_instance',
  'runtime_mismatch',
  'instance_busy',
  'port_foreign',
  'port_hermit',
  'drain_timeout',
  'health_invalid',
]);

export function upgradeErrorCode(error: unknown): string | undefined {
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && code.length > 0) return code;
  }
  return undefined;
}

/** Stable start failure code; unknown errors are treated as spawn failures. */
export function classifyStartFailure(error: unknown): { phase: 'start'; reason: UpgradeFailureReason } {
  const code = upgradeErrorCode(error);
  if (code && START_FAILURE_CODES.has(code)) return { phase: 'start', reason: code as UpgradeFailureReason };
  return { phase: 'start', reason: 'spawn_failed' };
}

const ROLLBACK_REASON_MAP: Record<string, UpgradeFailureReason> = {
  spawn_failed: 'rollback_spawn_failed',
  exited: 'rollback_exited',
  wrong_instance: 'rollback_wrong_instance',
  runtime_mismatch: 'rollback_runtime_mismatch',
  not_ready: 'rollback_not_ready',
  instance_busy: 'rollback_not_ready',
  port_foreign: 'rollback_not_ready',
  port_hermit: 'rollback_not_ready',
  drain_timeout: 'rollback_not_ready',
  health_invalid: 'rollback_not_ready',
};

export function rollbackFailureReason(startReason: UpgradeFailureReason | string): UpgradeFailureReason {
  return ROLLBACK_REASON_MAP[startReason] ?? 'rollback_spawn_failed';
}

export function isRollbackFailureReason(reason: string): boolean {
  return reason === 'rollback_unavailable' || reason.startsWith('rollback_');
}

export interface LockLookup {
  alive(pid: number): boolean;
  identityOf(pid: number): { startToken: string } | null;
}

export type LockHolderStatus = 'live' | 'stale' | 'unverifiable';

/** A lock holder is stale only when death or a changed lstart proves it. */
export function classifyLockHolder(
  owner: { pid: number; processStart?: string },
  lookup: LockLookup,
): LockHolderStatus {
  if (!lookup.alive(owner.pid)) return 'stale';
  const identity = lookup.identityOf(owner.pid);
  if (!identity) return 'unverifiable';
  if (!owner.processStart) return 'unverifiable';
  return identity.startToken === owner.processStart ? 'live' : 'stale';
}

export function isLockHeld(status: LockHolderStatus | null | undefined): boolean {
  return status === 'live' || status === 'unverifiable';
}

export type StaleLockRecoveryResult = 'completed' | 'aborted' | 'no_server';

export function decideStaleLockRecovery(input: {
  lock: { target: { buildKey?: string }; previous: { pid: number } };
  server: { pid: number; runtimeBuildKey?: string } | null;
}): StaleLockRecoveryResult {
  const { lock, server } = input;
  if (!server) return 'no_server';
  if (lock.target.buildKey && server.runtimeBuildKey === lock.target.buildKey) return 'completed';
  if (server.pid === lock.previous.pid) return 'aborted';
  return 'aborted';
}

export type SwitchDetectReason = 'marker_switch' | 'lock';

export function detectSwitchInProgress(input: {
  serverPid: number | null;
  marker: { reason: string; matches: boolean } | null;
  lock: { previous: { pid: number } } | null;
  lockHolder: LockHolderStatus | null;
}): { switching: boolean; reason?: SwitchDetectReason } {
  const { serverPid, marker, lock, lockHolder } = input;
  if (marker && marker.matches && marker.reason === 'switch') {
    return { switching: true, reason: 'marker_switch' };
  }
  if (lock && isLockHeld(lockHolder) && serverPid !== null && lock.previous.pid === serverPid) {
    return { switching: true, reason: 'lock' };
  }
  return { switching: false };
}

/**
 * Whether `pending.target` already failed an attempt and must not be picked
 * by an ordinary start / crash recovery. An untried target (`status:
 * 'pending'` with no failed attempt) is still a normal startup candidate;
 * retries of a failed target are driven only by the coordinator's backoff
 * timer or an explicit manual switch / downgrade / rollback path.
 */
export function isPendingTargetFailed(pending: UpgradePendingRecord | null | undefined): boolean {
  if (!pending) return false;
  if (pending.status === 'backoff' || pending.status === 'paused') return true;
  const last = pending.lastAttempt;
  if (!last) return false;
  return (
    last.rolledBack || last.result === 'rolled_back' || last.result === 'failed' || isRollbackFailureReason(last.reason)
  );
}

/** Whether `descriptor` is the known-failed pending target. */
export function isFailedPendingTarget(
  pending: UpgradePendingRecord | null | undefined,
  descriptor: RuntimeDescriptor,
): boolean {
  if (!pending || !isPendingTargetFailed(pending)) return false;
  const target = pending.target;
  if (target.buildKey && descriptor.buildKey) return target.buildKey === descriptor.buildKey;
  return !!target.runtimeDir && target.runtimeDir === descriptor.runtimeDir;
}

export interface LayoutSelection {
  source: 'explicit' | 'fallback' | 'target' | 'active' | 'own';
  descriptor: RuntimeDescriptor;
  valid: boolean;
}

/**
 * Choose the layout for a normal start / crash recovery / "start service".
 *
 * A pending target is only a startup candidate while it is still untried
 * (`status === 'pending'`, no failed attempt). After a failed attempt
 * (backoff / paused / rolled_back / rollback failure), every candidate with
 * the failed target's buildKey is excluded—including `own` when this shell
 * is the new app—so fallback → active → other valid layouts are used instead,
 * and every candidate must pass `isValid`.
 */
export function selectStartupLayout(input: {
  explicit?: RuntimeDescriptor | null;
  pending?: UpgradePendingRecord | null;
  active?: RuntimeDescriptor | null;
  own: RuntimeDescriptor;
  isValid: (descriptor: RuntimeDescriptor) => boolean;
}): LayoutSelection {
  if (input.explicit) {
    return { source: 'explicit', descriptor: input.explicit, valid: input.isValid(input.explicit) };
  }
  const pending = input.pending ?? null;
  if (pending?.fallback && input.isValid(pending.fallback)) {
    return { source: 'fallback', descriptor: pending.fallback, valid: true };
  }
  const failedTargetExcluded = isPendingTargetFailed(pending);
  const pool: Array<{ source: LayoutSelection['source']; descriptor: RuntimeDescriptor }> = [];
  if (pending && !failedTargetExcluded) pool.push({ source: 'target', descriptor: pending.target });
  if (input.active && !isFailedPendingTarget(pending, input.active)) {
    pool.push({ source: 'active', descriptor: input.active });
  }
  if (!isFailedPendingTarget(pending, input.own)) pool.push({ source: 'own', descriptor: input.own });
  const validPool = pool.filter((candidate) => input.isValid(candidate.descriptor));
  if (validPool.length === 0) {
    return { source: 'own', descriptor: input.own, valid: false };
  }
  let best = validPool[0]!;
  for (const candidate of validPool.slice(1)) {
    const relation = compareRuntime(candidate.descriptor, best.descriptor);
    if (relation === 'newer') best = candidate;
  }
  return { source: best.source, descriptor: best.descriptor, valid: true };
}

export function serverBuildMismatch(
  server: RuntimeDescriptor,
  own: RuntimeDescriptor,
): RegistrationMismatch | undefined {
  if (!server.buildId || !own.buildId || server.buildId === own.buildId) return undefined;
  return {
    relation: compareRuntime(server, own),
    serverBuildId: server.buildId,
    appBuildId: own.buildId,
    ...(server.buildKey ? { serverRuntimeKey: server.buildKey } : {}),
    ...(own.buildKey ? { appRuntimeKey: own.buildKey } : {}),
  };
}
