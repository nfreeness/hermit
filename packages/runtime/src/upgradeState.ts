/**
 * Persistence for deferred server upgrades: `<home>/runtime/upgrade.json`
 * (schema v1, atomic 0600 write) and the short-lived `<home>/runtime/upgrade.lock`.
 *
 * Both files live under the shared runtime directory so every shell on the
 * same home sees the same pending target and switch holder. Nothing here
 * stores tokens, payloads, command lines or absolute paths.
 */
import { randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import path from 'node:path';
import { isProcessAlive, processIdentityOf } from '@hermit/platform/identity';
import {
  classifyLockHolder,
  type LockHolderStatus,
  type LockLookup,
  type RuntimeDescriptor,
  type UpgradeActiveRecord,
  type UpgradeLastAttempt,
  type UpgradePendingRecord,
  type UpgradePendingStatus,
  type UpgradeStateV1,
} from './upgradePolicy.js';
import { isValidRuntimeDir } from './runtime.js';

export const UPGRADE_STATE_VERSION = 1;
export const UPGRADE_STATE_FILE = 'upgrade.json';
export const UPGRADE_LOCK_FILE = 'upgrade.lock';

export function upgradeStatePath(home: string): string {
  return path.join(home, 'runtime', UPGRADE_STATE_FILE);
}

export function upgradeLockPath(home: string): string {
  return path.join(home, 'runtime', UPGRADE_LOCK_FILE);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function validTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !Number.isNaN(Date.parse(value));
}

const SAFE_KEY_PATTERN = /^[A-Za-z0-9._@-]{1,128}$/;

function safeKey(value: unknown): value is string {
  return typeof value === 'string' && SAFE_KEY_PATTERN.test(value) && !value.includes('..');
}

function safeLabel(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 200 && !/[\s\0]/.test(value);
}

interface DescriptorOptions {
  requireBuildKey?: boolean;
  requireRuntimeDir?: boolean;
}

export function parseRuntimeDescriptor(raw: unknown, options: DescriptorOptions = {}): RuntimeDescriptor | null {
  if (!isRecord(raw)) return null;
  let buildKey: string | undefined;
  if (raw.buildKey !== undefined) {
    if (!safeKey(raw.buildKey)) return null;
    buildKey = raw.buildKey;
  } else if (options.requireBuildKey) {
    return null;
  }
  let depsKey: string | undefined;
  if (raw.depsKey !== undefined) {
    if (!safeKey(raw.depsKey)) return null;
    depsKey = raw.depsKey;
  }
  let buildId: string | undefined;
  if (raw.buildId !== undefined) {
    if (!safeLabel(raw.buildId)) return null;
    buildId = raw.buildId;
  }
  let appVersion: string | undefined;
  if (raw.appVersion !== undefined) {
    if (!safeLabel(raw.appVersion)) return null;
    appVersion = raw.appVersion;
  }
  let builtAt: string | null = null;
  if (raw.builtAt === null || raw.builtAt === undefined) {
    builtAt = null;
  } else if (validTimestamp(raw.builtAt)) {
    builtAt = raw.builtAt;
  } else {
    return null;
  }
  let platform: string | undefined;
  if (raw.platform !== undefined) {
    if (!safeKey(raw.platform)) return null;
    platform = raw.platform;
  }
  let arch: string | undefined;
  if (raw.arch !== undefined) {
    if (!safeKey(raw.arch)) return null;
    arch = raw.arch;
  }
  let runtimeDir: string | undefined;
  if (raw.runtimeDir !== undefined) {
    if (!isValidRuntimeDir(raw.runtimeDir)) return null;
    runtimeDir = raw.runtimeDir;
  } else if (options.requireRuntimeDir) {
    return null;
  }
  return {
    ...(buildKey ? { buildKey } : {}),
    ...(depsKey ? { depsKey } : {}),
    ...(buildId ? { buildId } : {}),
    ...(appVersion ? { appVersion } : {}),
    builtAt,
    ...(platform ? { platform } : {}),
    ...(arch ? { arch } : {}),
    ...(runtimeDir ? { runtimeDir } : {}),
  };
}

function parseActiveRecord(raw: unknown): UpgradeActiveRecord | null {
  if (!isRecord(raw)) return null;
  const descriptor = parseRuntimeDescriptor(raw, { requireRuntimeDir: true });
  if (!descriptor) return null;
  if (!validTimestamp(raw.observedAt)) return null;
  let pid: number | undefined;
  if (raw.pid !== undefined) {
    if (typeof raw.pid !== 'number' || !Number.isInteger(raw.pid) || raw.pid <= 0) return null;
    pid = raw.pid;
  }
  let bootId: string | undefined;
  if (raw.bootId !== undefined) {
    if (!nonEmptyString(raw.bootId)) return null;
    bootId = raw.bootId;
  }
  return {
    ...descriptor,
    ...(pid !== undefined ? { pid } : {}),
    ...(bootId ? { bootId } : {}),
    observedAt: raw.observedAt,
  };
}

const PENDING_STATUSES: readonly UpgradePendingStatus[] = ['pending', 'backoff', 'paused'];
const LAST_ATTEMPT_RESULTS: readonly UpgradeLastAttempt['result'][] = ['failed', 'rolled_back', 'aborted'];

function parseLastAttempt(raw: unknown): UpgradeLastAttempt | null {
  if (!isRecord(raw)) return null;
  if (!validTimestamp(raw.at)) return null;
  if (!LAST_ATTEMPT_RESULTS.includes(raw.result as UpgradeLastAttempt['result'])) return null;
  if (!nonEmptyString(raw.reason) || raw.reason.length > 200) return null;
  if (typeof raw.manual !== 'boolean' || typeof raw.rolledBack !== 'boolean') return null;
  return {
    at: raw.at,
    result: raw.result as UpgradeLastAttempt['result'],
    reason: raw.reason,
    manual: raw.manual,
    rolledBack: raw.rolledBack,
  };
}

function parsePendingRecord(raw: unknown): UpgradePendingRecord | null {
  if (!isRecord(raw)) return null;
  const target = parseRuntimeDescriptor(raw.target, { requireBuildKey: true, requireRuntimeDir: true });
  if (!target) return null;
  if (!PENDING_STATUSES.includes(raw.status as UpgradePendingStatus)) return null;
  if (typeof raw.attempts !== 'number' || !Number.isInteger(raw.attempts) || raw.attempts < 0) return null;
  let nextEligibleAt: string | null;
  if (raw.nextEligibleAt === null) nextEligibleAt = null;
  else if (validTimestamp(raw.nextEligibleAt)) nextEligibleAt = raw.nextEligibleAt;
  else return null;
  if (!validTimestamp(raw.registeredAt)) return null;
  if (!isRecord(raw.registeredBy)) return null;
  if (!nonEmptyString(raw.registeredBy.appVersion)) return null;
  if (
    typeof raw.registeredBy.pid !== 'number' ||
    !Number.isInteger(raw.registeredBy.pid) ||
    raw.registeredBy.pid <= 0
  ) {
    return null;
  }
  if (typeof raw.notified !== 'boolean') return null;
  let lastAttempt: UpgradeLastAttempt | undefined;
  if (raw.lastAttempt !== undefined) {
    const parsed = parseLastAttempt(raw.lastAttempt);
    if (!parsed) return null;
    lastAttempt = parsed;
  }
  let fallback: RuntimeDescriptor | undefined;
  if (raw.fallback !== undefined) {
    const parsed = parseRuntimeDescriptor(raw.fallback, { requireBuildKey: true, requireRuntimeDir: true });
    if (!parsed) return null;
    fallback = parsed;
  }
  return {
    target,
    status: raw.status as UpgradePendingStatus,
    attempts: raw.attempts,
    nextEligibleAt,
    registeredAt: raw.registeredAt,
    registeredBy: { appVersion: raw.registeredBy.appVersion, pid: raw.registeredBy.pid },
    notified: raw.notified,
    ...(lastAttempt ? { lastAttempt } : {}),
    ...(fallback ? { fallback } : {}),
  };
}

export type UpgradeStateInvalidReason = 'unsupported_version' | 'invalid_schema' | 'corrupt_json' | 'unreadable';

export function parseUpgradeState(raw: unknown): { state?: UpgradeStateV1; reason?: UpgradeStateInvalidReason } {
  if (!isRecord(raw)) return { reason: 'invalid_schema' };
  if (raw.version !== UPGRADE_STATE_VERSION) return { reason: 'unsupported_version' };
  if (!('active' in raw) || !('pending' in raw)) return { reason: 'invalid_schema' };
  let active: UpgradeActiveRecord | null;
  if (raw.active === null) active = null;
  else {
    const parsed = parseActiveRecord(raw.active);
    if (!parsed) return { reason: 'invalid_schema' };
    active = parsed;
  }
  let pending: UpgradePendingRecord | null;
  if (raw.pending === null) pending = null;
  else {
    const parsed = parsePendingRecord(raw.pending);
    if (!parsed) return { reason: 'invalid_schema' };
    pending = parsed;
  }
  return { state: { version: UPGRADE_STATE_VERSION, active, pending } };
}

export interface UpgradeStateReadResult {
  state: UpgradeStateV1 | null;
  invalid?: UpgradeStateInvalidReason;
}

export function readUpgradeStateFile(file: string): UpgradeStateReadResult {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: null };
    return { state: null, invalid: 'unreadable' };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { state: null, invalid: 'corrupt_json' };
  }
  const parsed = parseUpgradeState(raw);
  if (!parsed.state) return { state: null, invalid: parsed.reason ?? 'invalid_schema' };
  return { state: parsed.state };
}

export function readUpgradeState(home: string): UpgradeStateReadResult {
  return readUpgradeStateFile(upgradeStatePath(home));
}

/** Atomic 0600 write: temp sibling + rename so readers never see partial JSON. */
export function writeUpgradeStateFile(file: string, state: UpgradeStateV1): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
  const fd = openSync(temp, 'wx', 0o600);
  try {
    writeSync(fd, `${JSON.stringify(state)}\n`);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(temp, file);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      /* ignore */
    }
    throw error;
  }
}

export function writeUpgradeState(home: string, state: UpgradeStateV1): void {
  writeUpgradeStateFile(upgradeStatePath(home), state);
}

export function emptyUpgradeState(): UpgradeStateV1 {
  return { version: UPGRADE_STATE_VERSION, active: null, pending: null };
}

export interface UpgradeLockOwner {
  pid: number;
  processStart?: string;
  startedAt: string;
}

export interface UpgradeLockTarget {
  buildKey: string;
  buildId?: string;
  runtimeDir: string;
}

export interface UpgradeLockPrevious {
  pid: number;
  bootId?: string;
  buildId?: string;
  runtimeBuildKey?: string;
  runtimeDir?: string;
  exitMethod: 'api' | 'signal';
}

export interface UpgradeLockV1 {
  version: 1;
  owner: UpgradeLockOwner;
  acquiredAt: string;
  target: UpgradeLockTarget;
  previous: UpgradeLockPrevious;
  manual: boolean;
}

export function parseUpgradeLock(raw: unknown): UpgradeLockV1 | null {
  if (!isRecord(raw)) return null;
  if (raw.version !== UPGRADE_STATE_VERSION) return null;
  if (!validTimestamp(raw.acquiredAt)) return null;
  if (typeof raw.manual !== 'boolean') return null;
  if (!isRecord(raw.owner)) return null;
  if (
    typeof raw.owner.pid !== 'number' ||
    !Number.isInteger(raw.owner.pid) ||
    raw.owner.pid <= 0 ||
    !validTimestamp(raw.owner.startedAt)
  ) {
    return null;
  }
  if (raw.owner.processStart !== undefined && !nonEmptyString(raw.owner.processStart)) return null;
  if (!isRecord(raw.target)) return null;
  if (!safeKey(raw.target.buildKey) || !isValidRuntimeDir(raw.target.runtimeDir)) return null;
  if (raw.target.buildId !== undefined && !safeLabel(raw.target.buildId)) return null;
  if (!isRecord(raw.previous)) return null;
  if (
    typeof raw.previous.pid !== 'number' ||
    !Number.isInteger(raw.previous.pid) ||
    raw.previous.pid <= 0 ||
    (raw.previous.exitMethod !== 'api' && raw.previous.exitMethod !== 'signal')
  ) {
    return null;
  }
  for (const field of ['bootId', 'buildId', 'runtimeBuildKey'] as const) {
    if (raw.previous[field] !== undefined && !safeLabel(raw.previous[field])) return null;
  }
  if (raw.previous.runtimeDir !== undefined && !isValidRuntimeDir(raw.previous.runtimeDir)) return null;
  return {
    version: UPGRADE_STATE_VERSION,
    owner: {
      pid: raw.owner.pid,
      ...(typeof raw.owner.processStart === 'string' ? { processStart: raw.owner.processStart } : {}),
      startedAt: raw.owner.startedAt,
    },
    acquiredAt: raw.acquiredAt,
    target: {
      buildKey: raw.target.buildKey,
      ...(typeof raw.target.buildId === 'string' ? { buildId: raw.target.buildId } : {}),
      runtimeDir: raw.target.runtimeDir,
    },
    previous: {
      pid: raw.previous.pid,
      ...(typeof raw.previous.bootId === 'string' ? { bootId: raw.previous.bootId } : {}),
      ...(typeof raw.previous.buildId === 'string' ? { buildId: raw.previous.buildId } : {}),
      ...(typeof raw.previous.runtimeBuildKey === 'string' ? { runtimeBuildKey: raw.previous.runtimeBuildKey } : {}),
      ...(typeof raw.previous.runtimeDir === 'string' ? { runtimeDir: raw.previous.runtimeDir } : {}),
      exitMethod: raw.previous.exitMethod,
    },
    manual: raw.manual,
  };
}

export type UpgradeLockInvalidReason = 'corrupt_json' | 'invalid_schema' | 'unreadable';

export type UpgradeLockRead =
  | { status: 'missing' }
  | { status: 'invalid'; reason: UpgradeLockInvalidReason }
  | { status: 'present'; lock: UpgradeLockV1; holder: LockHolderStatus };

export const DEFAULT_LOCK_LOOKUP: LockLookup = {
  alive: isProcessAlive,
  identityOf: (pid) => processIdentityOf(pid),
};

export function lockHolderStatus(lock: UpgradeLockV1, lookup: LockLookup = DEFAULT_LOCK_LOOKUP): LockHolderStatus {
  return classifyLockHolder(lock.owner, lookup);
}

export function readUpgradeLockFile(file: string, lookup: LockLookup = DEFAULT_LOCK_LOOKUP): UpgradeLockRead {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'missing' };
    return { status: 'invalid', reason: 'unreadable' };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { status: 'invalid', reason: 'corrupt_json' };
  }
  const lock = parseUpgradeLock(raw);
  if (!lock) return { status: 'invalid', reason: 'invalid_schema' };
  return { status: 'present', lock, holder: lockHolderStatus(lock, lookup) };
}

export function readUpgradeLock(home: string, lookup: LockLookup = DEFAULT_LOCK_LOOKUP): UpgradeLockRead {
  return readUpgradeLockFile(upgradeLockPath(home), lookup);
}

/** Exclusive creation (`wx`, 0600). Returns false when a lock already exists. */
export function acquireUpgradeLock(file: string, lock: UpgradeLockV1): boolean {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  let fd: number;
  try {
    fd = openSync(file, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
  try {
    writeSync(fd, `${JSON.stringify(lock)}\n`);
    return true;
  } catch (error) {
    try {
      unlinkSync(file);
    } catch {
      /* ignore */
    }
    throw error;
  } finally {
    closeSync(fd);
  }
}

/** Remove the lock only when it still belongs to `owner` (or unowned release). */
export function releaseUpgradeLock(
  file: string,
  owner?: { pid: number; startedAt: string; processStart?: string },
): boolean {
  let current: UpgradeLockV1 | null = null;
  try {
    current = parseUpgradeLock(JSON.parse(readFileSync(file, 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
  }
  if (owner) {
    if (!current) return false;
    if (
      current.owner.pid !== owner.pid ||
      current.owner.startedAt !== owner.startedAt ||
      (owner.processStart !== undefined && current.owner.processStart !== owner.processStart)
    ) {
      return false;
    }
  }
  try {
    unlinkSync(file);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

/** Remove an invalid or proven-stale lock; a live/unverifiable holder stays. */
export function clearStaleUpgradeLockFile(
  file: string,
  lookup: LockLookup = DEFAULT_LOCK_LOOKUP,
): { removed: boolean; reason?: 'invalid' | 'stale'; lock?: UpgradeLockV1 } {
  const read = readUpgradeLockFile(file, lookup);
  if (read.status === 'missing') return { removed: false };
  if (read.status === 'invalid') {
    try {
      unlinkSync(file);
      return { removed: true, reason: 'invalid' };
    } catch {
      return { removed: false };
    }
  }
  if (read.holder !== 'stale') return { removed: false, lock: read.lock };
  try {
    unlinkSync(file);
    return { removed: true, reason: 'stale', lock: read.lock };
  } catch {
    return { removed: false, lock: read.lock };
  }
}

/** Test/helper: whether a pending record is currently due for automatic retry. */
export type { UpgradeStateV1 };
