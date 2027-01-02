/**
 * Runtime garbage collection.
 *
 * Everything is derived from disk state (upgrade.json, stable links, markers,
 * process snapshot and the short-lived runtime locks) so no extra state file
 * is ever written. The scan is asynchronous (fs/promises) and deletion runs
 * in bounded batches; a failed deletion is reported as deferred and never
 * blocks the rest of the round.
 */
import type { Stats } from 'node:fs';
import { lstatSync, readFileSync, unlinkSync } from 'node:fs';
import { lstat, readdir, readFile, readlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { HostAdapter } from '@hermit/platform';
import type { ProcessSnapshot } from '@hermit/platform/identity';
import { createDesktopLog, type DesktopLogData } from './log.js';
import {
  DEPS_MARKER_FILE,
  NODE_MARKER_FILE,
  RELEASE_MARKER_FILE,
  RUNTIME_FORMAT,
  RUNTIME_MARKER_FILE,
  apiDirName,
  isLegacyRuntimeMarker,
  nodeBinaryPath,
  nodeKeyFor,
  parseNodeMarker,
  parseReleaseManifest,
  parseRoleMarker,
  parseRuntimeMarker,
  runnerDirName,
  webDirName,
  type LegacyRuntimeMarker,
  type NodeRuntimeMarker,
  type ReleaseManifest,
  type RoleDirName,
  type RoleRuntimeMarker,
} from './manifest.js';
import type { HostPaths } from './paths.js';
import { parseRuntimeDir } from './runtime.js';
import { parseUpgradeLock, parseUpgradeState, upgradeLockPath, upgradeStatePath } from './upgradeState.js';
import type { RuntimeDescriptor, UpgradeStateV1 } from './upgradePolicy.js';

export const RUNTIME_GC_DEFAULT_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
export const RUNTIME_GC_TMP_MAX_AGE_MS = 60 * 60 * 1000;
export const RUNTIME_GC_STALE_LOCK_AGE_MS = 60 * 60 * 1000;
export const RUNTIME_GC_LOCK_MAX_UNVERIFIED_AGE_MS = 30 * 60 * 1000;
export const RUNTIME_GC_LOCK_DIR = '.locks';
export const RUNTIME_GC_LOCK_FILE = 'gc.lock';
export const RUNTIME_OPS_LOCK_FILE = 'ops.lock';
const LOCK_RECYCLE_SLACK_MS = 10_000;
const LOCK_POLL_MS = 100;
const LOCK_QUICK_RETRY_LIMIT = 4;

const KEY_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const NODE_KEY_PATTERN = /^node-[A-Za-z0-9._-]+$/;
const BUILD_PLATFORMS = new Set(['darwin', 'linux', 'win32']);
const BUILD_ARCHES = new Set(['arm64', 'x64']);

export type RuntimeGcLog = (msg: string, data?: Record<string, string | number | boolean | null | undefined>) => void;

export type RuntimeGcEntryKind =
  | 'build'
  | 'deps'
  | 'node'
  | 'tmp'
  | 'lock'
  | 'other'
  | 'role'
  | 'roleDeps'
  | 'roleNode'
  | 'generation';
export type RuntimeGcEntryAction = 'remove' | 'removed' | 'protected' | 'skipped' | 'deferred';

export interface RuntimeGcEntry {
  kind: RuntimeGcEntryKind;
  /** Relative to `<home>/runtime/` (generations: relative to `<home>/`). Never an absolute path. */
  name: string;
  action: RuntimeGcEntryAction;
  reasons: string[];
  sizeBytes?: number;
  /** Role dimension for `role` / `generation` entries. */
  role?: RoleDirName;
  generation?: number;
}

export interface RuntimeGcRemovedRoles {
  api: string[];
  web: string[];
  runner: string[];
  deps: string[];
  node: string[];
  generations: string[];
}

export interface RuntimeGcRemoved {
  builds: string[];
  deps: string[];
  nodes: string[];
  temps: string[];
  locks: string[];
  roles: RuntimeGcRemovedRoles;
}

export interface RuntimeGcRoleCounts {
  api: number;
  web: number;
  runner: number;
  deps: number;
  node: number;
  generations: number;
}

export interface RuntimeGcRoleActionCounts {
  removed: RuntimeGcRoleCounts;
  protected: RuntimeGcRoleCounts;
  skipped: RuntimeGcRoleCounts;
  deferred: RuntimeGcRoleCounts;
}

export interface RuntimeGcSummary {
  ok: boolean;
  dryRun: boolean;
  trigger: string;
  /** Whole-round skip reason (`lock_busy`, `ops_busy`, `snapshot_unavailable`, ...). */
  skipped: string | null;
  skippedReasons: string[];
  graceMs: number;
  durationMs: number;
  decisionMs: number;
  /** Candidates that are (or in dry-run would be) removed. */
  plan: RuntimeGcRemoved;
  removed: RuntimeGcRemoved;
  counts: {
    removedBuilds: number;
    removedDeps: number;
    removedNodes: number;
    removedTemps: number;
    removedLocks: number;
    protected: number;
    skipped: number;
    deferred: number;
    roles: RuntimeGcRoleActionCounts;
  };
  freedBytes: number;
  protectedBuilds: Array<{ name: string; reasons: string[] }>;
  entries: RuntimeGcEntry[];
  /** Whether the F4a role-layout GC path was used for this round. */
  roleLayout: boolean;
}

export interface RuntimeGcOptions {
  paths: HostPaths;
  host: HostAdapter;
  trigger: string;
  dryRun?: boolean;
  graceMs?: number;
  now?: () => number;
  log?: RuntimeGcLog;
  /** F4a role-layout GC path; defaults to `HERMIT_ROLE_LAYOUT` when omitted. */
  roleLayout?: boolean;
  /** Nonce of a `gc.lock` the caller already holds (Supervisor self-held lock). */
  heldGcLockNonce?: string;
}

interface LockOwnerRecord {
  pid: number;
  startedAt: string;
  nonce: string;
}

export interface RuntimeLockHandle {
  file: string;
  nonce: string;
  release(): void;
}

/** Grace period from `HERMIT_RUNTIME_GC_GRACE_MS` (acceptance/test override). */
export function runtimeGcGraceMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.HERMIT_RUNTIME_GC_GRACE_MS;
  if (raw === undefined || raw === '') return RUNTIME_GC_DEFAULT_GRACE_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return RUNTIME_GC_DEFAULT_GRACE_MS;
  return Math.floor(parsed);
}

function emptyRemovedRoles(): RuntimeGcRemovedRoles {
  return { api: [], web: [], runner: [], deps: [], node: [], generations: [] };
}

function emptyRemoved(): RuntimeGcRemoved {
  return { builds: [], deps: [], nodes: [], temps: [], locks: [], roles: emptyRemovedRoles() };
}

function emptyRoleCounts(): RuntimeGcRoleCounts {
  return { api: 0, web: 0, runner: 0, deps: 0, node: 0, generations: 0 };
}

function emptyRoleActionCounts(): RuntimeGcRoleActionCounts {
  return {
    removed: emptyRoleCounts(),
    protected: emptyRoleCounts(),
    skipped: emptyRoleCounts(),
    deferred: emptyRoleCounts(),
  };
}

function emptySummary(dryRun: boolean, trigger: string, graceMs: number): RuntimeGcSummary {
  return {
    ok: true,
    dryRun,
    trigger,
    skipped: null,
    skippedReasons: [],
    graceMs,
    durationMs: 0,
    decisionMs: 0,
    plan: emptyRemoved(),
    removed: emptyRemoved(),
    counts: {
      removedBuilds: 0,
      removedDeps: 0,
      removedNodes: 0,
      removedTemps: 0,
      removedLocks: 0,
      protected: 0,
      skipped: 0,
      deferred: 0,
      roles: emptyRoleActionCounts(),
    },
    freedBytes: 0,
    protectedBuilds: [],
    entries: [],
    roleLayout: false,
  };
}

/** F4a role-layout GC switch parsed with the same semantics as the server flag parser. */
export function runtimeGcRoleLayoutOn(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.HERMIT_ROLE_LAYOUT;
  if (raw === undefined) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === '1' || normalized === 'true';
}

function errorCodeOf(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
}

async function lstatOrNull(file: string): Promise<Stats | null> {
  try {
    return await lstat(file);
  } catch (error) {
    const code = errorCodeOf(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
}

function parseLockOwner(raw: string): LockOwnerRecord | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.pid !== 'number' || !Number.isInteger(record.pid) || record.pid <= 0) return null;
  if (typeof record.startedAt !== 'string' || Number.isNaN(Date.parse(record.startedAt))) return null;
  if (typeof record.nonce !== 'string' || record.nonce.length === 0) return null;
  return { pid: record.pid, startedAt: record.startedAt, nonce: record.nonce };
}

function tokenStartMs(token: string | undefined): number | undefined {
  if (!token) return undefined;
  if (token.startsWith('win32:')) {
    const value = Number(token.slice('win32:'.length));
    return Number.isFinite(value) ? value : undefined;
  }
  if (token.startsWith('linux:')) {
    const parts = token.split(':');
    const btime = Number(parts[1]);
    const starttime = Number(parts[2]);
    if (Number.isFinite(btime) && Number.isFinite(starttime)) {
      return btime * 1000 + Math.round(starttime * 10);
    }
    return undefined;
  }
  const parsed = Date.parse(token);
  return Number.isFinite(parsed) ? parsed : undefined;
}

type OwnerStatus = 'live' | 'stale' | 'unverifiable';

function snapshotOwnerStatus(owner: { pid: number; startedAt: string }, snapshot: ProcessSnapshot): OwnerStatus {
  if (owner.pid === process.pid) return 'live';
  const entry = snapshot.get(owner.pid);
  if (!entry) return 'stale';
  const liveStart = entry.identity.startedAtMs ?? tokenStartMs(entry.identity.startToken);
  if (liveStart === undefined || !Number.isFinite(liveStart)) return 'unverifiable';
  const recorded = Date.parse(owner.startedAt);
  if (!Number.isFinite(recorded)) return 'unverifiable';
  // A process that started well after the lock was written proves the pid was recycled.
  if (liveStart > recorded + LOCK_RECYCLE_SLACK_MS) return 'stale';
  return 'live';
}

function hostOwnerStatus(owner: LockOwnerRecord, host: HostAdapter): OwnerStatus {
  if (owner.pid === process.pid) return 'live';
  if (!host.isAlive(owner.pid)) return 'stale';
  const identity = host.identityOf(owner.pid);
  if (!identity) return 'unverifiable';
  const liveStart = identity.startedAtMs ?? tokenStartMs(identity.startToken);
  const recorded = Date.parse(owner.startedAt);
  if (liveStart === undefined || !Number.isFinite(liveStart) || !Number.isFinite(recorded)) return 'unverifiable';
  if (liveStart > recorded + LOCK_RECYCLE_SLACK_MS) return 'stale';
  return 'live';
}

function newNonce(): string {
  return `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function lockFile(runtimeRoot: string, name: string): string {
  return path.join(runtimeRoot, RUNTIME_GC_LOCK_DIR, name);
}

function lockPayload(nonce: string, now: number): string {
  return `${JSON.stringify({ pid: process.pid, startedAt: new Date(now).toISOString(), nonce })}\n`;
}

export type RuntimeLockReleaseResult = 'released' | 'missing' | 'not_owner' | 'failed';

/**
 * Release a lock handle only when the file still carries this handle's nonce.
 * Another owner's lock (or a corrupt/missing one) is never deleted.
 */
export function releaseRuntimeLock(handle: RuntimeLockHandle, host: HostAdapter): RuntimeLockReleaseResult {
  const file = host.fs.fsPath(handle.file);
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    return errorCodeOf(error) === 'ENOENT' ? 'missing' : 'failed';
  }
  const owner = parseLockOwner(raw);
  if (!owner || owner.nonce !== handle.nonce) return 'not_owner';
  try {
    unlinkSync(file);
    return 'released';
  } catch (error) {
    return errorCodeOf(error) === 'ENOENT' ? 'missing' : 'failed';
  }
}

function releaseLockHandle(handle: RuntimeLockHandle, host: HostAdapter): void {
  releaseRuntimeLock(handle, host);
}

function lockOwnerStatus(
  owner: LockOwnerRecord | null,
  mtimeMs: number | undefined,
  nowMs: number,
  maxUnverifiedAgeMs: number,
  host: HostAdapter,
  snapshot?: ProcessSnapshot,
): OwnerStatus {
  if (!owner) {
    const age = mtimeMs === undefined ? Infinity : nowMs - mtimeMs;
    return age > maxUnverifiedAgeMs ? 'stale' : 'unverifiable';
  }
  let status: OwnerStatus;
  if (owner.pid === process.pid) status = 'live';
  else if (snapshot?.has(owner.pid)) status = snapshotOwnerStatus(owner, snapshot);
  else status = hostOwnerStatus(owner, host);
  if (status === 'unverifiable' && mtimeMs !== undefined && nowMs - mtimeMs > maxUnverifiedAgeMs) {
    status = 'stale';
  }
  return status;
}

interface ReclaimCandidate {
  file: string;
  name: string;
  token: string;
  slot: number;
  pid: number;
  startedAtMs: number;
  nonce: string;
}

function candidateFileName(
  lockName: string,
  token: string,
  slot: number,
  pid: number,
  startedAtMs: number,
  nonce: string,
): string {
  return `.${lockName}.reclaim.${token}.${slot}.${pid}.${startedAtMs}.${nonce}.lock`;
}

function staleInstanceToken(owner: LockOwnerRecord | null, mtimeMs: number | undefined): string {
  if (owner) {
    const sanitized = owner.nonce.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48);
    return `o_${sanitized || 'owner'}`;
  }
  return `u${Math.floor(mtimeMs ?? 0)}`;
}

/**
 * Parse a reclaim-candidate file name:
 * `.<lock>.reclaim.<stale-instance-token>.<slot>.<pid>.<startedAtMs>.<nonce>.lock`.
 * Legacy single-segment reclaim/claim files do not match and are ignored.
 */
function parseCandidateName(lockName: string, entry: string): ReclaimCandidate | null {
  const prefix = `.${lockName}.reclaim.`;
  const suffix = '.lock';
  if (!entry.startsWith(prefix) || !entry.endsWith(suffix)) return null;
  const middle = entry.slice(prefix.length, entry.length - suffix.length);
  const parts = middle.split('.');
  if (parts.length !== 5) return null;
  const [token, slotText, pidText, startedText, nonce] = parts;
  if (!token || !nonce) return null;
  if (!/^[0-9]+$/.test(slotText ?? '') || !/^[0-9]+$/.test(pidText ?? '') || !/^[0-9]+$/.test(startedText ?? '')) {
    return null;
  }
  const slot = Number(slotText);
  const pid = Number(pidText);
  const startedAtMs = Number(startedText);
  if (!Number.isSafeInteger(slot) || !Number.isSafeInteger(pid) || pid <= 0 || !Number.isFinite(startedAtMs)) {
    return null;
  }
  return { file: '', name: entry, token, slot, pid, startedAtMs, nonce };
}

function compareCandidates(a: ReclaimCandidate, b: ReclaimCandidate): number {
  if (a.slot !== b.slot) return a.slot - b.slot;
  const nonceOrder = a.nonce.localeCompare(b.nonce);
  if (nonceOrder !== 0) return nonceOrder;
  if (a.pid !== b.pid) return a.pid - b.pid;
  return a.startedAtMs - b.startedAtMs;
}

function sameCandidate(a: ReclaimCandidate, b: ReclaimCandidate): boolean {
  return (
    a.token === b.token &&
    a.slot === b.slot &&
    a.pid === b.pid &&
    a.startedAtMs === b.startedAtMs &&
    a.nonce === b.nonce
  );
}

/**
 * Create a uniquely named candidacy file for reclaiming one stale lock
 * instance. Slot numbers are allocated as max(existing)+1 via atomic `wx`
 * creation, so the slot order matches creation order even when several
 * reclaimers race; crashed candidates keep their slot (their owner is dead)
 * and are ignored/cleaned by later reclaimers. A candidate carries its owner
 * identity in the file name itself, so a crash between create and payload
 * write still leaves a parseable, ignorable residue. Returns null on any
 * creation/listing error or bounded slot collisions; the caller then obeys
 * `waitMs` with polling.
 */
async function createReclaimCandidate(
  lockName: string,
  locksDir: string,
  token: string,
  host: HostAdapter,
  nowMs: number,
): Promise<ReclaimCandidate | null> {
  const startedAtMs = Math.max(0, Math.floor(nowMs));
  const nonce = newNonce();
  for (let attempt = 0; attempt < LOCK_QUICK_RETRY_LIMIT * 2; attempt += 1) {
    let entries: string[];
    try {
      entries = await readdir(host.fs.fsPath(locksDir));
    } catch {
      return null;
    }
    let maxSlot = 0;
    for (const entry of entries) {
      const parsed = parseCandidateName(lockName, entry);
      if (!parsed || parsed.token !== token) continue;
      if (parsed.slot > maxSlot) maxSlot = parsed.slot;
    }
    const slot = maxSlot + 1;
    const name = candidateFileName(lockName, token, slot, process.pid, startedAtMs, nonce);
    const file = path.join(locksDir, name);
    let created = false;
    try {
      created = host.fs.openExclusive(file, lockPayload(nonce, startedAtMs), { mode: 0o600 });
    } catch {
      return null;
    }
    if (created) return { file, name, token, slot, pid: process.pid, startedAtMs, nonce };
  }
  return null;
}

type ReclaimElection = 'leader' | 'wait' | 'missing' | 'blocked';

/**
 * Elect one reclaimer per stale lock instance. Live candidates for the same
 * instance compete by slot (creation order); dead/recycled/aged candidates
 * are stale residue and are cleaned. A candidate only leads when it is still
 * present and has the lowest candidate key, so at most one live process ever
 * removes the stale lock.
 */
async function electReclaimLeader(
  candidate: ReclaimCandidate,
  lockName: string,
  locksDir: string,
  host: HostAdapter,
  nowMs: number,
  maxUnverifiedAgeMs: number,
  snapshot?: ProcessSnapshot,
): Promise<ReclaimElection> {
  let entries: string[];
  try {
    entries = await readdir(host.fs.fsPath(locksDir));
  } catch {
    return 'blocked';
  }
  let ownPresent = false;
  let best: ReclaimCandidate | null = null;
  for (const entry of entries) {
    const parsed = parseCandidateName(lockName, entry);
    if (!parsed) continue;
    const fullPath = path.join(locksDir, entry);
    let mtimeMs: number | undefined;
    try {
      mtimeMs = (await lstat(host.fs.fsPath(fullPath))).mtimeMs;
    } catch (error) {
      if (errorCodeOf(error) === 'ENOENT') continue;
      if (parsed.token === candidate.token) {
        if (sameCandidate(parsed, candidate)) ownPresent = true;
        if (!best || compareCandidates(parsed, best) < 0) best = parsed;
      }
      continue;
    }
    if (sameCandidate(parsed, candidate)) {
      ownPresent = true;
      if (!best || compareCandidates(parsed, best) < 0) best = parsed;
      continue;
    }
    const owner: LockOwnerRecord = {
      pid: parsed.pid,
      startedAt: new Date(parsed.startedAtMs).toISOString(),
      nonce: parsed.nonce,
    };
    const status = lockOwnerStatus(owner, mtimeMs, nowMs, maxUnverifiedAgeMs, host, snapshot);
    if (status === 'stale') {
      try {
        unlinkSync(host.fs.fsPath(fullPath));
      } catch {
        /* best effort; unique candidate names never block the lock path */
      }
      continue;
    }
    if (parsed.token === candidate.token) {
      if (!best || compareCandidates(parsed, best) < 0) best = parsed;
    }
  }
  if (!ownPresent) return 'missing';
  if (!best) return 'blocked';
  return compareCandidates(best, candidate) === 0 ? 'leader' : 'wait';
}

type RemoveStaleOutcome = 'reclaimed' | 'gone' | 'changed' | 'blocked';

/**
 * Remove the stale lock only after synchronously re-verifying that the fixed
 * path still holds the exact instance judged stale (content + mtime for a
 * corrupt/ownerless lock). Only the elected reclaimer runs this, so no other
 * process can remove or replace the path between verification and unlink; a
 * fresh successor installed after an earlier removal does not match and is
 * never deleted.
 */
function removeStaleLock(
  file: string,
  raw: string,
  owner: LockOwnerRecord | null,
  mtimeMs: number | undefined,
  host: HostAdapter,
): RemoveStaleOutcome {
  const target = host.fs.fsPath(file);
  let currentRaw: string;
  try {
    currentRaw = readFileSync(target, 'utf8');
  } catch (error) {
    return errorCodeOf(error) === 'ENOENT' ? 'gone' : 'blocked';
  }
  if (currentRaw !== raw) return 'changed';
  if (owner === null) {
    let currentMtime: number;
    try {
      currentMtime = lstatSync(target).mtimeMs;
    } catch (error) {
      return errorCodeOf(error) === 'ENOENT' ? 'gone' : 'blocked';
    }
    if (mtimeMs === undefined || currentMtime !== mtimeMs) return 'changed';
  }
  try {
    unlinkSync(target);
  } catch (error) {
    return errorCodeOf(error) === 'ENOENT' ? 'gone' : 'blocked';
  }
  return 'reclaimed';
}

/**
 * Acquire one short-lived runtime lock (`gc.lock`/`ops.lock`). `waitMs` 0 is a
 * non-blocking try-lock. Stale owners are reclaimed by pid/identity evidence:
 * a dead pid, a recycled pid whose start time is after the lock, or an
 * unverifiable owner older than 30 minutes.
 */
export async function acquireRuntimeLock(
  runtimeRoot: string,
  name: string,
  host: HostAdapter,
  options: {
    snapshot?: ProcessSnapshot;
    now?: () => number;
    waitMs?: number;
    maxUnverifiedAgeMs?: number;
  } = {},
): Promise<RuntimeLockHandle | null> {
  const now = options.now ?? Date.now;
  const waitMs = options.waitMs ?? 0;
  const maxUnverifiedAge = options.maxUnverifiedAgeMs ?? RUNTIME_GC_LOCK_MAX_UNVERIFIED_AGE_MS;
  const file = lockFile(runtimeRoot, name);
  const locksDir = path.dirname(file);
  const deadline = now() + waitMs;
  let reclaimed = false;
  let quickRetries = 0;
  const quickRetry = (): boolean => {
    if (quickRetries >= LOCK_QUICK_RETRY_LIMIT) return false;
    quickRetries += 1;
    return true;
  };
  let candidate: ReclaimCandidate | null = null;
  const clearCandidate = (): void => {
    if (!candidate) return;
    const current = candidate;
    candidate = null;
    try {
      unlinkSync(host.fs.fsPath(current.file));
    } catch {
      /* best effort; a unique candidate name never blocks the fixed lock path */
    }
  };
  try {
    for (;;) {
      const nonce = newNonce();
      let acquired = false;
      let createFailed = false;
      try {
        acquired = host.fs.openExclusive(file, lockPayload(nonce, now()), { mode: 0o600 });
      } catch {
        createFailed = true;
      }
      if (acquired) {
        clearCandidate();
        const handle: RuntimeLockHandle = { file, nonce, release: () => {} };
        handle.release = () => releaseLockHandle(handle, host);
        return handle;
      }
      if (!createFailed) {
        let raw: string | null = null;
        let mtimeMs: number | undefined;
        let vanished = false;
        try {
          raw = await readFile(host.fs.fsPath(file), 'utf8');
          mtimeMs = (await lstat(host.fs.fsPath(file))).mtimeMs;
        } catch (error) {
          vanished = errorCodeOf(error) === 'ENOENT';
          raw = null;
          mtimeMs = undefined;
        }
        if (vanished) {
          clearCandidate();
          if (quickRetry()) continue;
        } else if (raw !== null) {
          const owner = parseLockOwner(raw);
          const status = lockOwnerStatus(owner, mtimeMs, now(), maxUnverifiedAge, host, options.snapshot);
          if (status === 'stale' && !reclaimed) {
            const token = staleInstanceToken(owner, mtimeMs);
            if (candidate && candidate.token !== token) clearCandidate();
            if (!candidate) {
              candidate = await createReclaimCandidate(name, locksDir, token, host, now());
            }
            if (candidate && candidate.token === token) {
              const election = await electReclaimLeader(
                candidate,
                name,
                locksDir,
                host,
                now(),
                maxUnverifiedAge,
                options.snapshot,
              );
              if (election === 'leader') {
                const outcome = removeStaleLock(file, raw, owner, mtimeMs, host);
                if (outcome === 'reclaimed') {
                  reclaimed = true;
                  clearCandidate();
                  continue;
                }
                if (outcome === 'gone' || outcome === 'changed') {
                  clearCandidate();
                  if (quickRetry()) continue;
                }
              } else if (election === 'missing') {
                clearCandidate();
                if (quickRetry()) continue;
              }
            }
          } else if (candidate) {
            clearCandidate();
          }
        }
      }
      if (now() >= deadline) {
        clearCandidate();
        return null;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, LOCK_POLL_MS));
    }
  } finally {
    clearCandidate();
  }
}

/**
 * Acquire `runtime/.locks/ops.lock` around layout selection -> spawn/start.
 * Startup waits at most `waitMs` (default 5s) for a running GC/switch; when
 * still busy it proceeds unlocked so startup is never blocked.
 */
export async function acquireRuntimeOpsLock(
  paths: Pick<HostPaths, 'home'>,
  host: HostAdapter,
  options: { waitMs?: number; now?: () => number } = {},
): Promise<RuntimeLockHandle | null> {
  const runtimeRoot = path.join(path.resolve(paths.home), 'runtime');
  return acquireRuntimeLock(runtimeRoot, RUNTIME_OPS_LOCK_FILE, host, {
    waitMs: options.waitMs ?? 5_000,
    ...(options.now ? { now: options.now } : {}),
  });
}

async function checkExistingLockStatus(
  runtimeRoot: string,
  name: string,
  host: HostAdapter,
  snapshot: ProcessSnapshot,
  now: number,
): Promise<OwnerStatus | null> {
  const file = lockFile(runtimeRoot, name);
  let raw: string;
  let mtimeMs: number;
  try {
    raw = await readFile(host.fs.fsPath(file), 'utf8');
    mtimeMs = (await lstat(host.fs.fsPath(file))).mtimeMs;
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') return null;
    return 'unverifiable';
  }
  return lockOwnerStatus(parseLockOwner(raw), mtimeMs, now, RUNTIME_GC_LOCK_MAX_UNVERIFIED_AGE_MS, host, snapshot);
}

async function readUpgradeLockBusy(home: string, host: HostAdapter, snapshot: ProcessSnapshot): Promise<boolean> {
  const file = upgradeLockPath(home);
  let text: string;
  try {
    text = await readFile(host.fs.fsPath(file), 'utf8');
  } catch {
    return false;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return true; // corrupt upgrade lock: do not race an unclear switch
  }
  const lock = parseUpgradeLock(raw);
  if (!lock) return true;
  if (lock.owner.pid === process.pid) return false;
  const entry = snapshot.get(lock.owner.pid);
  if (!entry) return false;
  if (lock.owner.processStart !== undefined) {
    if (entry.identity.startToken !== lock.owner.processStart) return false;
    return true;
  }
  return snapshotOwnerStatus({ pid: lock.owner.pid, startedAt: lock.owner.startedAt }, snapshot) !== 'stale';
}

async function readJsonFileAsync(
  file: string,
): Promise<{ exists: boolean; value?: unknown; mtimeMs?: number; unreadable?: boolean; invalidJson?: boolean }> {
  let stats: Stats;
  try {
    stats = await lstat(file);
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') return { exists: false };
    return { exists: true, unreadable: true };
  }
  if (stats.isSymbolicLink() || !stats.isFile()) return { exists: true, mtimeMs: stats.mtimeMs, unreadable: true };
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    return { exists: true, mtimeMs: stats.mtimeMs, unreadable: true };
  }
  try {
    return { exists: true, value: JSON.parse(text), mtimeMs: stats.mtimeMs };
  } catch {
    return { exists: true, mtimeMs: stats.mtimeMs, invalidJson: true };
  }
}

interface BuildNameParts {
  safeBuildId: string;
  platform: string;
  arch: string;
  buildKey: string;
}

function parseBuildDirName(name: string): BuildNameParts | null {
  const parts = name.split('-');
  if (parts.length < 4) return null;
  const buildKey = parts[parts.length - 1] as string;
  const arch = parts[parts.length - 2] as string;
  const platform = parts[parts.length - 3] as string;
  const safeBuildId = parts.slice(0, parts.length - 3).join('-');
  if (!safeBuildId) return null;
  if (!BUILD_PLATFORMS.has(platform) || !BUILD_ARCHES.has(arch)) return null;
  if (!KEY_PATTERN.test(buildKey)) return null;
  return { safeBuildId, platform, arch, buildKey };
}

function safeBuildId(value: string): string {
  return value.replace(/[^A-Za-z0-9._@-]+/g, '_');
}

function normalizePathForMatch(value: string): string {
  let result = value;
  if (result.startsWith('\\\\?\\')) result = result.slice(4);
  if (result.startsWith('//?/')) result = result.slice(4);
  return result.replace(/\\/g, '/');
}

function normalizeCommandForMatch(value: string): string {
  let result = value;
  if (result.startsWith('\\\\?\\')) result = result.slice(4);
  return result.replace(/\\/g, '/');
}

function isInsideAnyRoot(target: string, roots: string[]): boolean {
  for (const root of roots) {
    const relative = path.relative(root, target);
    if (relative === '') return true;
    if (!relative.startsWith('..') && !path.isAbsolute(relative)) return true;
  }
  return false;
}

async function canonicalPathFor(target: string): Promise<string> {
  try {
    return await realpath(target);
  } catch {
    return path.resolve(target);
  }
}

async function checkStructureAndSymlinks(buildDir: string, runtimeRoot: string): Promise<string | null> {
  const structural: Array<{ rel: string; kind: 'dir' | 'file' }> = [
    { rel: 'server', kind: 'dir' },
    { rel: 'server/src', kind: 'dir' },
    { rel: 'server/src/index.ts', kind: 'file' },
    { rel: 'web', kind: 'dir' },
    { rel: 'web/dist', kind: 'dir' },
    { rel: 'web/dist/index.html', kind: 'file' },
  ];
  for (const item of structural) {
    const stats = await lstatOrNull(path.join(buildDir, item.rel));
    if (!stats || stats.isSymbolicLink()) return 'structure_incomplete';
    if (item.kind === 'dir' && !stats.isDirectory()) return 'structure_incomplete';
    if (item.kind === 'file' && !stats.isFile()) return 'structure_incomplete';
  }
  const modules = await lstatOrNull(path.join(buildDir, 'server', 'node_modules'));
  if (!modules) return 'structure_incomplete';
  if (!modules.isDirectory() && !modules.isSymbolicLink()) return 'structure_incomplete';

  const lexicalRoot = path.resolve(runtimeRoot);
  const realRoot = await canonicalPathFor(lexicalRoot);
  const allowedRoots = [...new Set([lexicalRoot, realRoot])];
  const checkLink = async (linkPath: string): Promise<string | null> => {
    let raw: string;
    try {
      raw = await readlink(linkPath);
    } catch {
      return 'structure_incomplete';
    }
    const resolved = path.resolve(path.dirname(linkPath), raw);
    const realResolved = await canonicalPathFor(resolved);
    if (!isInsideAnyRoot(resolved, allowedRoots) && !isInsideAnyRoot(realResolved, allowedRoots)) {
      return 'symlink_escape';
    }
    return null;
  };
  if (modules.isSymbolicLink()) {
    const linkProblem = await checkLink(path.join(buildDir, 'server', 'node_modules'));
    if (linkProblem) return linkProblem;
  }
  // Walk the small code/web tree; skip the shared node_modules subtree.
  const queue = [''];
  let visited = 0;
  while (queue.length > 0) {
    const relativeDir = queue.shift() as string;
    const absoluteDir = relativeDir ? path.join(buildDir, relativeDir) : buildDir;
    let names: string[];
    try {
      names = await readdir(absoluteDir);
    } catch {
      return 'structure_incomplete';
    }
    for (const name of names) {
      const relative = relativeDir ? `${relativeDir}/${name}` : name;
      if (relative === 'server/node_modules') continue;
      visited += 1;
      if (visited > 20_000) return 'structure_incomplete';
      const absolute = path.join(absoluteDir, name);
      const stats = await lstatOrNull(absolute);
      if (!stats) return 'structure_incomplete';
      if (stats.isSymbolicLink()) {
        const linkProblem = await checkLink(absolute);
        if (linkProblem) return linkProblem;
      } else if (stats.isDirectory()) {
        queue.push(relative);
      }
    }
  }
  return null;
}

interface BuildCandidate {
  name: string;
  dir: string;
  verified: boolean;
  detail?: string;
  marker?: LegacyRuntimeMarker;
  parts: BuildNameParts;
  dirMtimeMs: number;
  markerMtimeMs: number;
}

interface DepsCandidate {
  key: string;
  relName: string;
  dir: string;
  verified: boolean;
  detail?: string;
  mtimeMs: number;
}

interface NodeCandidate {
  key: string;
  relName: string;
  dir: string;
  verified: boolean;
  detail?: string;
  marker?: NodeRuntimeMarker;
  mtimeMs: number;
}

interface TmpCandidate {
  relName: string;
  dir: string;
  mtimeMs: number;
  lockKey?: string;
  pid?: number;
}

interface LockCandidate {
  file: string;
  relName: string;
  owner: LockOwnerRecord | null;
  mtimeMs: number;
}

interface UpgradeRef {
  leaf: string;
  reason: string;
}

interface UpgradeScan {
  valid: boolean;
  refs: UpgradeRef[];
}

interface RuntimeInstanceRecord {
  pid: number;
  runtimeBuildKey?: string;
  runtimePlatform?: string;
  runtimeArch?: string;
  runtimeLauncher?: string;
}

interface RuntimeInstanceScan {
  state: 'absent' | 'invalid' | 'valid';
  record?: RuntimeInstanceRecord;
}

async function readRuntimeInstance(paths: HostPaths, host: HostAdapter): Promise<RuntimeInstanceScan> {
  let text: string;
  try {
    text = await readFile(host.fs.fsPath(paths.instanceFile), 'utf8');
  } catch (error) {
    return { state: errorCodeOf(error) === 'ENOENT' ? 'absent' : 'invalid' };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { state: 'invalid' };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { state: 'invalid' };
  const record = raw as Record<string, unknown>;
  if (record.app !== 'hermit') return { state: 'invalid' };
  if (typeof record.pid !== 'number' || !Number.isInteger(record.pid) || record.pid <= 0) {
    return { state: 'invalid' };
  }
  let runtimeBuildKey: string | undefined;
  if (record.runtimeBuildKey !== undefined) {
    if (typeof record.runtimeBuildKey !== 'string' || !KEY_PATTERN.test(record.runtimeBuildKey)) {
      return { state: 'invalid' };
    }
    runtimeBuildKey = record.runtimeBuildKey;
  }
  let runtimePlatform: string | undefined;
  if (record.runtimePlatform !== undefined) {
    if (typeof record.runtimePlatform !== 'string' || !BUILD_PLATFORMS.has(record.runtimePlatform)) {
      return { state: 'invalid' };
    }
    runtimePlatform = record.runtimePlatform;
  }
  let runtimeArch: string | undefined;
  if (record.runtimeArch !== undefined) {
    if (typeof record.runtimeArch !== 'string' || !BUILD_ARCHES.has(record.runtimeArch)) {
      return { state: 'invalid' };
    }
    runtimeArch = record.runtimeArch;
  }
  let runtimeLauncher: string | undefined;
  if (record.runtimeLauncher !== undefined) {
    if (record.runtimeLauncher !== 'node' && record.runtimeLauncher !== 'electron') {
      return { state: 'invalid' };
    }
    runtimeLauncher = record.runtimeLauncher;
  }
  return {
    state: 'valid',
    record: {
      pid: record.pid,
      ...(runtimeBuildKey ? { runtimeBuildKey } : {}),
      ...(runtimePlatform ? { runtimePlatform } : {}),
      ...(runtimeArch ? { runtimeArch } : {}),
      ...(runtimeLauncher ? { runtimeLauncher } : {}),
    },
  };
}

interface RuntimeInstanceProtection {
  /**
   * A live (or unreadable) instance record could not be mapped to a trusted
   * build layout; protect every verified build and skip deps/node.
   */
  unverified: boolean;
  /** Verified build directory names the live instance was launched from. */
  buildNames: string[];
}

function computeRuntimeInstanceProtection(
  scan: RuntimeInstanceScan,
  snapshot: ProcessSnapshot,
  builds: BuildCandidate[],
  rootVariants: Set<string>,
  caseFold: (value: string) => string,
): RuntimeInstanceProtection {
  if (scan.state === 'invalid') return { unverified: true, buildNames: [] };
  let stableServerProcess = false;
  for (const entry of snapshot.values()) {
    const command = caseFold(normalizeCommandForMatch(entry.identity.command));
    for (const root of rootVariants) {
      if (command.includes(`${root}/current/server/src/index.ts`)) {
        stableServerProcess = true;
        break;
      }
    }
    if (stableServerProcess) break;
  }
  if (scan.state === 'absent') {
    return stableServerProcess ? { unverified: true, buildNames: [] } : { unverified: false, buildNames: [] };
  }
  const record = scan.record;
  if (!record) return { unverified: true, buildNames: [] };
  if (!snapshot.has(record.pid) && !stableServerProcess) return { unverified: false, buildNames: [] };
  if (!record.runtimeBuildKey) return { unverified: true, buildNames: [] };
  const matches = builds.filter((build) => {
    if (build.parts.buildKey !== record.runtimeBuildKey) return false;
    if (record.runtimePlatform && build.parts.platform !== record.runtimePlatform) return false;
    if (record.runtimeArch && build.parts.arch !== record.runtimeArch) return false;
    if (record.runtimeLauncher && build.marker) {
      const launcher = build.marker.launcher ?? 'electron';
      if (launcher !== record.runtimeLauncher) return false;
    }
    return true;
  });
  if (matches.length === 0) return { unverified: true, buildNames: [] };
  if (matches.some((build) => !build.verified)) return { unverified: true, buildNames: [] };
  return { unverified: false, buildNames: matches.map((build) => build.name) };
}

async function readUpgradeRefs(home: string, host: HostAdapter): Promise<UpgradeScan> {
  let text: string;
  try {
    text = await readFile(host.fs.fsPath(upgradeStatePath(home)), 'utf8');
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') return { valid: true, refs: [] };
    return { valid: false, refs: [] };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { valid: false, refs: [] };
  }
  const parsed = parseUpgradeState(raw);
  if (!parsed.state) return { valid: false, refs: [] };
  const state: UpgradeStateV1 = parsed.state;
  const refs: UpgradeRef[] = [];
  const add = (descriptor: RuntimeDescriptor | null | undefined, reason: string): void => {
    if (!descriptor?.runtimeDir) return;
    const leaf = parseRuntimeDir(descriptor.runtimeDir);
    if (!leaf) return;
    refs.push({ leaf, reason });
  };
  add(state.active, 'upgrade_active');
  if (state.pending) {
    const statusReason =
      state.pending.status === 'backoff'
        ? 'upgrade_pending_backoff'
        : state.pending.status === 'paused'
          ? 'upgrade_pending_paused'
          : 'upgrade_pending';
    add(state.pending.target, statusReason);
    add(state.pending.fallback, 'upgrade_fallback');
  }
  return { valid: true, refs };
}

async function resolveStableLink(linkPath: string): Promise<{ status: 'missing' | 'link' | 'other'; target?: string }> {
  let stats: Stats | null;
  try {
    stats = await lstatOrNull(linkPath);
  } catch {
    return { status: 'other' };
  }
  if (!stats) return { status: 'missing' };
  if (!stats.isSymbolicLink()) return { status: 'other' };
  try {
    const raw = await readlink(linkPath);
    const resolved = path.resolve(path.dirname(linkPath), raw);
    return { status: 'link', target: await canonicalPathFor(resolved) };
  } catch {
    return { status: 'other' };
  }
}

async function measureTreeSize(target: string): Promise<number> {
  let total = 0;
  const queue = [target];
  let visited = 0;
  while (queue.length > 0) {
    const current = queue.shift() as string;
    visited += 1;
    if (visited > 100_000) break;
    let stats: Stats;
    try {
      stats = await lstat(current);
    } catch {
      continue;
    }
    if (stats.isSymbolicLink()) continue;
    total += stats.size;
    if (!stats.isDirectory()) continue;
    let names: string[];
    try {
      names = await readdir(current);
    } catch {
      continue;
    }
    for (const name of names) queue.push(path.join(current, name));
  }
  return total;
}

function tmpTargetName(baseName: string): { target?: string; pid?: number } {
  const match = /^\.tmp-(.+)-(\d+)-[A-Za-z0-9]+-[A-Za-z0-9]+$/.exec(baseName);
  if (!match) return {};
  const pid = Number(match[2]);
  return {
    target: match[1],
    ...(Number.isInteger(pid) && pid > 0 ? { pid } : {}),
  };
}

function removedBucket(kind: RuntimeGcEntryKind): 'builds' | 'deps' | 'nodes' | 'temps' | 'locks' | null {
  if (kind === 'build') return 'builds';
  if (kind === 'deps') return 'deps';
  if (kind === 'node') return 'nodes';
  if (kind === 'tmp') return 'temps';
  if (kind === 'lock') return 'locks';
  return null;
}

function resolveGcLog(options: RuntimeGcOptions, dryRun: boolean): RuntimeGcLog {
  if (options.log) return options.log;
  if (dryRun) return () => {};
  try {
    const writer = createDesktopLog(options.paths);
    writer.initDesktopLog({ env: process.env, echo: false });
    return (msg, data) => {
      try {
        writer.logDesktopEvent(msg, undefined, (data ?? {}) as DesktopLogData, { always: true });
      } catch {
        /* logging must never fail a GC round */
      }
    };
  } catch {
    return () => {};
  }
}

function addOnce(list: string[], name: string): void {
  if (!list.includes(name)) list.push(name);
}

export async function runRuntimeGc(options: RuntimeGcOptions): Promise<RuntimeGcSummary> {
  const roleLayout = options.roleLayout ?? runtimeGcRoleLayoutOn(process.env);
  if (roleLayout) return runRoleLayoutGc({ ...options, roleLayout: true });
  return runLegacyRuntimeGc(options);
}

async function runLegacyRuntimeGc(options: RuntimeGcOptions): Promise<RuntimeGcSummary> {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const dryRun = options.dryRun === true;
  const graceMs = options.graceMs ?? RUNTIME_GC_DEFAULT_GRACE_MS;
  const summary = emptySummary(dryRun, options.trigger, graceMs);
  const log = resolveGcLog(options, dryRun);
  const home = path.resolve(options.paths.home);
  const runtimeRoot = path.join(home, 'runtime');
  const host = options.host;
  const platform = host.platform;
  const caseFold = (value: string): string => (platform === 'win32' ? value.toLowerCase() : value);

  const finish = (): RuntimeGcSummary => {
    summary.durationMs = now() - startedAt;
    summary.protectedBuilds = summary.entries
      .filter((entry) => entry.kind === 'build' && entry.action === 'protected')
      .map((entry) => ({ name: entry.name, reasons: [...entry.reasons] }));
    summary.counts.removedBuilds = summary.removed.builds.length;
    summary.counts.removedDeps = summary.removed.deps.length;
    summary.counts.removedNodes = summary.removed.nodes.length;
    summary.counts.removedTemps = summary.removed.temps.length;
    summary.counts.removedLocks = summary.removed.locks.length;
    summary.counts.protected = summary.entries.filter((entry) => entry.action === 'protected').length;
    summary.counts.skipped = summary.entries.filter((entry) => entry.action === 'skipped').length;
    summary.counts.deferred = summary.entries.filter((entry) => entry.action === 'deferred').length;
    return summary;
  };

  const skipRound = (reason: string): RuntimeGcSummary => {
    summary.skipped = reason;
    if (!dryRun) log('runtime_gc_skipped', { reason });
    return finish();
  };

  const snapshot = await host.snapshot().catch(() => null);
  if (!snapshot) return skipRound('snapshot_unavailable');

  if (await readUpgradeLockBusy(home, host, snapshot)) return skipRound('lock_busy');

  let rootStats: Stats | null;
  try {
    rootStats = await lstatOrNull(host.fs.fsPath(runtimeRoot));
  } catch {
    rootStats = null;
  }
  const rootExists = rootStats !== null && rootStats.isDirectory() && !rootStats.isSymbolicLink();
  if (!rootExists) {
    if (!dryRun) {
      log('runtime_gc_started', { trigger: options.trigger, protectedCount: 0 });
      log('runtime_gc_completed', {
        trigger: options.trigger,
        removedBuilds: 0,
        removedDeps: 0,
        removedNodes: 0,
        removedTemps: 0,
        removedLocks: 0,
        freedBytes: 0,
        skipped: 0,
        durationMs: now() - startedAt,
      });
    }
    return finish();
  }

  let gcLock: RuntimeLockHandle | null = null;
  let opsLock: RuntimeLockHandle | null = null;
  const releaseLocks = (): void => {
    if (opsLock) {
      opsLock.release();
      opsLock = null;
    }
    if (gcLock) {
      gcLock.release();
      gcLock = null;
    }
  };

  try {
    if (dryRun) {
      const gcStatus = await checkExistingLockStatus(runtimeRoot, RUNTIME_GC_LOCK_FILE, host, snapshot, now());
      if (gcStatus === 'live' || gcStatus === 'unverifiable') return skipRound('lock_busy');
      const opsStatus = await checkExistingLockStatus(runtimeRoot, RUNTIME_OPS_LOCK_FILE, host, snapshot, now());
      if (opsStatus === 'live' || opsStatus === 'unverifiable') return skipRound('ops_busy');
    } else {
      gcLock = await acquireRuntimeLock(runtimeRoot, RUNTIME_GC_LOCK_FILE, host, { snapshot, now });
      if (!gcLock) return skipRound('lock_busy');
      if (await readUpgradeLockBusy(home, host, snapshot)) return skipRound('lock_busy');
      opsLock = await acquireRuntimeLock(runtimeRoot, RUNTIME_OPS_LOCK_FILE, host, { snapshot, now });
      if (!opsLock) return skipRound('ops_busy');
    }

    // ---- Scan (pure classification; no writes) ----
    const builds: BuildCandidate[] = [];
    const depsCandidates: DepsCandidate[] = [];
    const nodeCandidates: NodeCandidate[] = [];
    const tmpCandidates: TmpCandidate[] = [];
    const lockCandidates: LockCandidate[] = [];
    const otherEntries: Array<{ relName: string; kind: RuntimeGcEntryKind; reason: string }> = [];
    let unverifiedPresent = false;

    const rootReal = await canonicalPathFor(runtimeRoot);
    const buildEntriesByName = new Map<string, BuildCandidate>();

    const rootNames = await readdir(host.fs.fsPath(runtimeRoot)).catch(() => [] as string[]);
    for (const name of rootNames) {
      if (name === 'current' || name === 'upgrade.json' || name === 'upgrade.lock' || name === '.locks') continue;
      if (name === 'bin') continue; // installed CLI wrappers, Hermit-owned
      if (name === 'node' || name === 'deps') continue;
      const absolute = path.join(runtimeRoot, name);
      const stats = await lstatOrNull(absolute).catch(() => null);
      if (!stats) continue;
      if (name.startsWith('.tmp-')) {
        const { target, pid } = tmpTargetName(name);
        tmpCandidates.push({
          relName: name,
          dir: absolute,
          mtimeMs: stats.mtimeMs,
          ...(target ? { lockKey: `build-${target}` } : {}),
          ...(pid !== undefined ? { pid } : {}),
        });
        continue;
      }
      const parts = parseBuildDirName(name);
      if (!parts) {
        otherEntries.push({ relName: name, kind: 'other', reason: 'unknown' });
        continue;
      }
      if (!stats.isDirectory() || stats.isSymbolicLink()) {
        builds.push({
          name,
          dir: absolute,
          verified: false,
          detail: 'not_directory',
          parts,
          dirMtimeMs: stats.mtimeMs,
          markerMtimeMs: stats.mtimeMs,
        });
        unverifiedPresent = true;
        continue;
      }
      const markerRead = await readJsonFileAsync(path.join(absolute, RUNTIME_MARKER_FILE));
      const parsedMarker = markerRead.exists && !markerRead.unreadable ? parseRuntimeMarker(markerRead.value) : null;
      const marker = parsedMarker && isLegacyRuntimeMarker(parsedMarker) ? parsedMarker : null;
      let detail: string | undefined;
      if (!markerRead.exists) detail = 'marker_missing';
      else if (markerRead.unreadable) detail = 'marker_unreadable';
      else if (!marker) detail = 'marker_invalid';
      if (!detail && marker) {
        if (
          marker.buildKey !== parts.buildKey ||
          marker.platform !== parts.platform ||
          marker.arch !== parts.arch ||
          (marker.buildId !== undefined && safeBuildId(marker.buildId) !== parts.safeBuildId)
        ) {
          detail = 'marker_mismatch';
        } else if (
          marker.launcher === 'node' &&
          (!marker.nodeKey ||
            !marker.nodeVersion ||
            marker.nodeKey !== nodeKeyFor(marker.nodeVersion, marker.platform, marker.arch))
        ) {
          detail = 'marker_mismatch';
        }
      }
      if (!detail) {
        const problem = await checkStructureAndSymlinks(absolute, runtimeRoot).catch(() => 'structure_incomplete');
        if (problem) detail = problem;
      }
      const candidate: BuildCandidate = {
        name,
        dir: absolute,
        verified: !detail,
        ...(detail ? { detail } : {}),
        ...(marker ? { marker } : {}),
        parts,
        dirMtimeMs: stats.mtimeMs,
        markerMtimeMs: markerRead.mtimeMs ?? stats.mtimeMs,
      };
      if (!candidate.verified) unverifiedPresent = true;
      builds.push(candidate);
      buildEntriesByName.set(name, candidate);
    }

    // deps/
    const depsDir = path.join(runtimeRoot, 'deps');
    const depsStats = await lstatOrNull(depsDir).catch(() => null);
    const depsExists = depsStats !== null && depsStats.isDirectory() && !depsStats.isSymbolicLink();
    if (depsExists) {
      const names = await readdir(depsDir).catch(() => [] as string[]);
      for (const name of names) {
        const absolute = path.join(depsDir, name);
        const stats = await lstatOrNull(absolute).catch(() => null);
        if (!stats) continue;
        if (name.startsWith('.tmp-')) {
          const { target, pid } = tmpTargetName(name);
          tmpCandidates.push({
            relName: `deps/${name}`,
            dir: absolute,
            mtimeMs: stats.mtimeMs,
            ...(target ? { lockKey: `deps-${target}` } : {}),
            ...(pid !== undefined ? { pid } : {}),
          });
          continue;
        }
        if (!KEY_PATTERN.test(name)) {
          otherEntries.push({ relName: `deps/${name}`, kind: 'deps', reason: 'unknown' });
          continue;
        }
        if (!stats.isDirectory() || stats.isSymbolicLink()) {
          depsCandidates.push({
            key: name,
            relName: `deps/${name}`,
            dir: absolute,
            verified: false,
            detail: 'not_directory',
            mtimeMs: stats.mtimeMs,
          });
          unverifiedPresent = true;
          continue;
        }
        const markerRead = await readJsonFileAsync(path.join(absolute, DEPS_MARKER_FILE));
        let detail: string | undefined;
        if (!markerRead.exists) detail = 'marker_missing';
        else if (markerRead.unreadable) detail = 'marker_unreadable';
        else {
          const value = markerRead.value;
          const ok =
            Boolean(value) &&
            typeof value === 'object' &&
            !Array.isArray(value) &&
            (value as Record<string, unknown>).format === RUNTIME_FORMAT &&
            (value as Record<string, unknown>).depsKey === name;
          if (!ok) detail = 'marker_invalid';
        }
        const candidate: DepsCandidate = {
          key: name,
          relName: `deps/${name}`,
          dir: absolute,
          verified: !detail,
          ...(detail ? { detail } : {}),
          mtimeMs: Math.max(stats.mtimeMs, markerRead.mtimeMs ?? stats.mtimeMs),
        };
        if (!candidate.verified) unverifiedPresent = true;
        depsCandidates.push(candidate);
      }
    }

    // node/
    const nodeDir = path.join(runtimeRoot, 'node');
    const nodeStats = await lstatOrNull(nodeDir).catch(() => null);
    const nodeDirExists = nodeStats !== null && nodeStats.isDirectory() && !nodeStats.isSymbolicLink();
    if (nodeDirExists) {
      const names = await readdir(nodeDir).catch(() => [] as string[]);
      for (const name of names) {
        if (name === 'current') continue;
        const absolute = path.join(nodeDir, name);
        const stats = await lstatOrNull(absolute).catch(() => null);
        if (!stats) continue;
        if (name.startsWith('.tmp-')) {
          const { target, pid } = tmpTargetName(name);
          tmpCandidates.push({
            relName: `node/${name}`,
            dir: absolute,
            mtimeMs: stats.mtimeMs,
            ...(target ? { lockKey: `node-${target}` } : {}),
            ...(pid !== undefined ? { pid } : {}),
          });
          continue;
        }
        if (!NODE_KEY_PATTERN.test(name)) {
          otherEntries.push({ relName: `node/${name}`, kind: 'node', reason: 'unknown' });
          continue;
        }
        if (!stats.isDirectory() || stats.isSymbolicLink()) {
          nodeCandidates.push({
            key: name,
            relName: `node/${name}`,
            dir: absolute,
            verified: false,
            detail: 'not_directory',
            mtimeMs: stats.mtimeMs,
          });
          unverifiedPresent = true;
          continue;
        }
        const markerRead = await readJsonFileAsync(path.join(absolute, NODE_MARKER_FILE));
        const marker = markerRead.exists && !markerRead.unreadable ? parseNodeMarker(markerRead.value) : null;
        let detail: string | undefined;
        if (!markerRead.exists) detail = 'marker_missing';
        else if (markerRead.unreadable) detail = 'marker_unreadable';
        else if (!marker) detail = 'marker_invalid';
        else if (
          marker.nodeKey !== name ||
          marker.nodeKey !== nodeKeyFor(marker.nodeVersion, marker.platform, marker.arch)
        ) {
          detail = 'marker_mismatch';
        }
        const candidate: NodeCandidate = {
          key: name,
          relName: `node/${name}`,
          dir: absolute,
          verified: !detail,
          ...(detail ? { detail } : {}),
          ...(marker ? { marker } : {}),
          mtimeMs: Math.max(stats.mtimeMs, markerRead.mtimeMs ?? stats.mtimeMs),
        };
        if (!candidate.verified) unverifiedPresent = true;
        nodeCandidates.push(candidate);
      }
    }

    // .locks/
    const locksDir = path.join(runtimeRoot, RUNTIME_GC_LOCK_DIR);
    const locksStats = await lstatOrNull(locksDir).catch(() => null);
    const locksDirExists = locksStats !== null && locksStats.isDirectory() && !locksStats.isSymbolicLink();
    if (locksDirExists) {
      const names = await readdir(locksDir).catch(() => [] as string[]);
      for (const name of names) {
        const absolute = path.join(locksDir, name);
        const stats = await lstatOrNull(absolute).catch(() => null);
        if (!stats) continue;
        if (!name.endsWith('.lock') || !stats.isFile() || stats.isSymbolicLink()) {
          otherEntries.push({ relName: `${RUNTIME_GC_LOCK_DIR}/${name}`, kind: 'lock', reason: 'unknown' });
          continue;
        }
        let owner: LockOwnerRecord | null = null;
        try {
          owner = parseLockOwner(await readFile(absolute, 'utf8'));
        } catch {
          owner = null;
        }
        lockCandidates.push({
          file: absolute,
          relName: `${RUNTIME_GC_LOCK_DIR}/${name}`,
          owner,
          mtimeMs: stats.mtimeMs,
        });
      }
    }

    const liveLockKeys = new Set<string>();
    const lockStatusByRelName = new Map<string, OwnerStatus | null>();
    for (const lock of lockCandidates) {
      const base = path.basename(lock.file);
      if (base === RUNTIME_GC_LOCK_FILE || base === RUNTIME_OPS_LOCK_FILE) {
        lockStatusByRelName.set(lock.relName, 'live');
        continue;
      }
      if (!lock.owner) {
        lockStatusByRelName.set(lock.relName, null);
        continue;
      }
      const status = snapshotOwnerStatus(lock.owner, snapshot);
      lockStatusByRelName.set(lock.relName, status);
      if (status === 'live' || status === 'unverifiable') {
        liveLockKeys.add(base.replace(/\.lock$/, ''));
      }
    }
    // A live build copy whose target directory is not yet visible could
    // reference any deps/node key; treat the reference set as unverifiable.
    for (const key of liveLockKeys) {
      if (!key.startsWith('build-')) continue;
      const name = key.slice('build-'.length);
      const existing = buildEntriesByName.get(name);
      if (!existing || !existing.verified) unverifiedPresent = true;
    }

    // ---- Protection inputs ----
    const upgradeScan = await readUpgradeRefs(home, host);
    if (!upgradeScan.valid) unverifiedPresent = true;
    const upgradeReasonsByLeaf = new Map<string, string[]>();
    for (const ref of upgradeScan.refs) {
      const list = upgradeReasonsByLeaf.get(ref.leaf) ?? [];
      if (!list.includes(ref.reason)) list.push(ref.reason);
      upgradeReasonsByLeaf.set(ref.leaf, list);
      const target = buildEntriesByName.get(ref.leaf);
      if (!target || !target.verified) unverifiedPresent = true;
    }

    const currentLink = await resolveStableLink(path.join(runtimeRoot, 'current'));
    const currentNode = await resolveStableLink(path.join(nodeDir, 'current'));
    const buildCanonical = new Map<string, string>();
    for (const build of builds) {
      buildCanonical.set(build.name, await canonicalPathFor(build.dir));
    }
    let currentBuildName: string | null = null;
    if (currentLink.status === 'link' && currentLink.target) {
      for (const build of builds) {
        if (buildCanonical.get(build.name) === currentLink.target) {
          currentBuildName = build.name;
          break;
        }
      }
      if (!currentBuildName) {
        const relative = path.relative(rootReal, currentLink.target);
        const leaf =
          relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative.split(path.sep)[0] : null;
        if (leaf && buildEntriesByName.has(leaf)) currentBuildName = leaf;
        else {
          const insideRuntime =
            currentLink.target.startsWith(`${path.resolve(runtimeRoot)}${path.sep}`) ||
            currentLink.target.startsWith(`${rootReal}${path.sep}`);
          if (insideRuntime) unverifiedPresent = true;
        }
      }
    } else if (currentLink.status === 'other') {
      unverifiedPresent = true;
    }

    let nodeCurrentKey: string | null = null;
    if (currentNode.status === 'link' && currentNode.target) {
      const nodeReal = await canonicalPathFor(nodeDir);
      const relative = path.relative(nodeReal, currentNode.target);
      if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
        const leaf = relative.split(path.sep)[0] ?? null;
        if (leaf) nodeCurrentKey = leaf;
      } else {
        const insideNode =
          currentNode.target.startsWith(`${path.resolve(nodeDir)}${path.sep}`) ||
          currentNode.target.startsWith(`${nodeReal}${path.sep}`);
        if (insideNode) unverifiedPresent = true;
      }
      if (nodeCurrentKey) {
        const candidate = nodeCandidates.find((entry) => entry.key === nodeCurrentKey);
        if (!candidate || !candidate.verified) unverifiedPresent = true;
      }
    } else if (currentNode.status === 'other') {
      unverifiedPresent = true;
    }

    const rootVariants = new Set<string>();
    for (const root of [path.resolve(runtimeRoot), rootReal]) {
      rootVariants.add(caseFold(normalizePathForMatch(root)));
    }
    const commands = [...snapshot.values()].map((entry) => caseFold(normalizeCommandForMatch(entry.identity.command)));
    const commandReferences = (suffix: string, list: string[]): boolean => {
      const folded = caseFold(suffix);
      for (const command of list) {
        for (const root of rootVariants) {
          if (command.includes(`${root}/${folded}`)) return true;
        }
      }
      return false;
    };
    const pidAliveInSnapshot = (pid: number): boolean => snapshot.has(pid);

    // A server launched through runtime/current records the layout it booted
    // from in server.json; resolve that buildKey to the real build directory
    // instead of trusting the current link (which may already point at a new
    // build). Unreadable/ambiguous live records are protected conservatively.
    const instanceScan = await readRuntimeInstance(options.paths, host);
    const instanceProtection = computeRuntimeInstanceProtection(instanceScan, snapshot, builds, rootVariants, caseFold);
    const instanceBuildReasons = new Map<string, string>();
    if (instanceProtection.unverified) {
      unverifiedPresent = true;
      for (const build of builds) {
        if (build.verified) instanceBuildReasons.set(build.name, 'runtime_instance_unverified');
      }
    } else {
      for (const name of instanceProtection.buildNames) instanceBuildReasons.set(name, 'runtime_instance_running');
    }

    // ---- Build decisions ----
    const buildEntries = new Map<string, RuntimeGcEntry>();
    const buildCandidates: BuildCandidate[] = [];
    for (const build of builds) {
      const entry: RuntimeGcEntry = { kind: 'build', name: build.name, action: 'skipped', reasons: [] };
      buildEntries.set(build.name, entry);
      summary.entries.push(entry);
      if (!build.verified) {
        entry.reasons.push('unverified', build.detail ?? 'invalid');
        continue;
      }
      const reasons: string[] = [];
      for (const reason of upgradeReasonsByLeaf.get(build.name) ?? []) reasons.push(reason);
      if (currentBuildName === build.name) reasons.push('current_link');
      if (graceMs > 0 && now() - Math.max(build.dirMtimeMs, build.markerMtimeMs) < graceMs) {
        reasons.push('grace');
      }
      if (liveLockKeys.has(`build-${build.name}`)) reasons.push('copy_in_progress');
      if (commandReferences(`${build.name}/server/src/index.ts`, commands)) reasons.push('process_reference');
      const instanceReason = instanceBuildReasons.get(build.name);
      if (instanceReason) reasons.push(instanceReason);
      if (reasons.length > 0) {
        entry.action = 'protected';
        entry.reasons = reasons;
      } else {
        entry.action = 'remove';
        addOnce(summary.plan.builds, build.name);
        buildCandidates.push(build);
      }
    }
    if (!upgradeScan.valid) {
      for (const build of builds) {
        if (!build.verified) continue;
        const entry = buildEntries.get(build.name);
        if (!entry) continue;
        if (entry.action === 'remove') {
          summary.plan.builds = summary.plan.builds.filter((name) => name !== build.name);
          const index = buildCandidates.findIndex((candidate) => candidate.name === build.name);
          if (index >= 0) buildCandidates.splice(index, 1);
        }
        entry.action = 'protected';
        if (!entry.reasons.includes('upgrade_state_invalid')) entry.reasons.push('upgrade_state_invalid');
      }
    }

    summary.decisionMs = now() - startedAt;
    if (!dryRun) {
      log('runtime_gc_started', {
        trigger: options.trigger,
        protectedCount: builds.filter((build) => buildEntries.get(build.name)?.action === 'protected').length,
      });
    }
    if (unverifiedPresent) {
      summary.skippedReasons.push('unverified_present');
      if (!dryRun) log('runtime_gc_skipped', { reason: 'unverified_present' });
    }

    const removeEntry = async (
      entry: RuntimeGcEntry,
      targetPath: string,
      kind: RuntimeGcEntryKind,
      planList: string[],
    ): Promise<boolean> => {
      addOnce(planList, entry.name);
      if (dryRun) {
        entry.action = 'remove';
        return true;
      }
      const size = await measureTreeSize(targetPath);
      let removed = false;
      let failureReason = 'error';
      let failureCode: string | undefined;
      try {
        const result = await host.fs.removeTree(targetPath);
        removed = result.ok;
        if (!result.ok) {
          failureReason = result.reason ?? 'error';
          failureCode = result.code;
        }
      } catch (error) {
        removed = false;
        failureReason = 'error';
        failureCode = errorCodeOf(error) ?? 'error';
      }
      if (removed) {
        entry.action = 'removed';
        const bucket = removedBucket(kind);
        if (bucket) summary.removed[bucket].push(entry.name);
        summary.freedBytes += size;
        return true;
      }
      entry.action = 'deferred';
      const reason = failureReason === 'busy' ? 'busy' : (failureCode ?? failureReason);
      entry.reasons.push(reason);
      log('runtime_gc_entry_failed', { kind, name: entry.name, reason, result: 'deferred' });
      return false;
    };

    const dropPlan = (name: string): void => {
      summary.plan.builds = summary.plan.builds.filter((item) => item !== name);
    };

    // ---- Re-verify and delete builds ----
    let snapshotLost = false;
    for (const candidate of buildCandidates) {
      const entry = buildEntries.get(candidate.name);
      if (!entry) continue;
      if (!dryRun) {
        if (snapshotLost) {
          entry.action = 'skipped';
          entry.reasons.push('snapshot_unavailable');
          dropPlan(candidate.name);
          continue;
        }
        const freshSnapshot = await host.snapshot().catch(() => null);
        if (!freshSnapshot) {
          snapshotLost = true;
          entry.action = 'skipped';
          entry.reasons.push('snapshot_unavailable');
          dropPlan(candidate.name);
          continue;
        }
        const freshReasons: string[] = [];
        const freshUpgrade = await readUpgradeRefs(home, host);
        if (!freshUpgrade.valid) freshReasons.push('upgrade_state_invalid');
        for (const ref of freshUpgrade.refs) {
          if (ref.leaf === candidate.name) freshReasons.push(ref.reason);
        }
        const freshCurrent = await resolveStableLink(path.join(runtimeRoot, 'current'));
        const freshBuildCanonical = await canonicalPathFor(candidate.dir);
        if (freshCurrent.status === 'other') freshReasons.push('current_link_changed');
        if (freshCurrent.status === 'link' && freshCurrent.target) {
          if (freshCurrent.target === freshBuildCanonical) freshReasons.push('current_link');
          else {
            const relative = path.relative(rootReal, freshCurrent.target);
            const leaf =
              relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative.split(path.sep)[0] : null;
            if (leaf === candidate.name) freshReasons.push('current_link');
          }
        }
        if (graceMs > 0) {
          const dirStats = await lstatOrNull(candidate.dir).catch(() => null);
          const markerStats = await lstatOrNull(path.join(candidate.dir, RUNTIME_MARKER_FILE)).catch(() => null);
          const mtimeMs = Math.max(dirStats?.mtimeMs ?? 0, markerStats?.mtimeMs ?? 0);
          if (now() - mtimeMs < graceMs) freshReasons.push('grace');
        }
        const freshCommands = [...freshSnapshot.values()].map((item) =>
          caseFold(normalizeCommandForMatch(item.identity.command)),
        );
        if (commandReferences(`${candidate.name}/server/src/index.ts`, freshCommands)) {
          freshReasons.push('process_reference');
        }
        try {
          const lockText = await readFile(
            path.join(runtimeRoot, RUNTIME_GC_LOCK_DIR, `build-${candidate.name}.lock`),
            'utf8',
          );
          const copyLock = parseLockOwner(lockText);
          if (copyLock) {
            const status = snapshotOwnerStatus(copyLock, freshSnapshot);
            if (status === 'live' || status === 'unverifiable') freshReasons.push('copy_in_progress');
          }
        } catch {
          /* no build lock */
        }
        const freshInstanceScan = await readRuntimeInstance(options.paths, host);
        const freshInstanceProtection = computeRuntimeInstanceProtection(
          freshInstanceScan,
          freshSnapshot,
          builds,
          rootVariants,
          caseFold,
        );
        if (freshInstanceProtection.unverified) {
          freshReasons.push('runtime_instance_unverified');
          if (!unverifiedPresent) {
            unverifiedPresent = true;
            if (!summary.skippedReasons.includes('unverified_present')) {
              summary.skippedReasons.push('unverified_present');
            }
            log('runtime_gc_skipped', { reason: 'unverified_present' });
          }
        } else if (freshInstanceProtection.buildNames.includes(candidate.name)) {
          freshReasons.push('runtime_instance_running');
        }
        if (freshReasons.length > 0) {
          entry.action = 'protected';
          entry.reasons = [...new Set(freshReasons)];
          dropPlan(candidate.name);
          continue;
        }
      }
      await removeEntry(entry, candidate.dir, 'build', summary.plan.builds);
    }
    if (snapshotLost) {
      summary.skippedReasons.push('snapshot_unavailable');
      log('runtime_gc_skipped', { reason: 'snapshot_unavailable' });
    }

    // ---- Remaining builds / link targets define the reverse reference sets ----
    const plannedRemovedBuildNames = new Set(dryRun ? summary.plan.builds : summary.removed.builds);
    const remainingBuilds = builds.filter((build) => {
      if (dryRun) return !plannedRemovedBuildNames.has(build.name);
      return !summary.removed.builds.includes(build.name);
    });
    const retainedDeps = new Set<string>();
    const retainedNodes = new Set<string>();
    for (const build of remainingBuilds) {
      if (!build.verified || !build.marker) continue;
      retainedDeps.add(build.marker.depsKey);
      if (build.marker.nodeKey) retainedNodes.add(build.marker.nodeKey);
    }
    if (currentBuildName) {
      const currentBuild = buildEntriesByName.get(currentBuildName);
      if (currentBuild?.marker) {
        retainedDeps.add(currentBuild.marker.depsKey);
        if (currentBuild.marker.nodeKey) retainedNodes.add(currentBuild.marker.nodeKey);
      }
    }
    if (nodeCurrentKey) retainedNodes.add(nodeCurrentKey);

    const depsNodeSnapshot: ProcessSnapshot | null = snapshotLost ? null : await host.snapshot().catch(() => null);
    if (!depsNodeSnapshot && !snapshotLost) {
      snapshotLost = true;
      summary.skippedReasons.push('snapshot_unavailable');
      if (!dryRun) log('runtime_gc_skipped', { reason: 'snapshot_unavailable' });
    }
    const skipDepsNode = unverifiedPresent || snapshotLost;

    const depsEntries = new Map<string, RuntimeGcEntry>();
    for (const candidate of depsCandidates) {
      const entry: RuntimeGcEntry = { kind: 'deps', name: candidate.relName, action: 'skipped', reasons: [] };
      depsEntries.set(candidate.key, entry);
      summary.entries.push(entry);
      if (!candidate.verified) {
        entry.reasons.push('unverified', candidate.detail ?? 'invalid');
        continue;
      }
      if (skipDepsNode) {
        entry.reasons.push(unverifiedPresent ? 'unverified_present' : 'snapshot_unavailable');
        continue;
      }
      const reasons: string[] = [];
      if (retainedDeps.has(candidate.key)) reasons.push('referenced');
      if (graceMs > 0 && now() - candidate.mtimeMs < graceMs) reasons.push('grace');
      if (liveLockKeys.has(`deps-${candidate.key}`)) reasons.push('copy_in_progress');
      if (
        depsNodeSnapshot &&
        commandReferences(
          `deps/${candidate.key}`,
          [...depsNodeSnapshot.values()].map((item) => caseFold(normalizeCommandForMatch(item.identity.command))),
        )
      ) {
        reasons.push('process_reference');
      }
      if (reasons.length > 0) {
        entry.action = 'protected';
        entry.reasons = reasons;
      } else {
        entry.action = 'remove';
      }
    }

    const nodeEntries = new Map<string, RuntimeGcEntry>();
    for (const candidate of nodeCandidates) {
      const entry: RuntimeGcEntry = { kind: 'node', name: candidate.relName, action: 'skipped', reasons: [] };
      nodeEntries.set(candidate.key, entry);
      summary.entries.push(entry);
      if (!candidate.verified) {
        entry.reasons.push('unverified', candidate.detail ?? 'invalid');
        continue;
      }
      if (skipDepsNode) {
        entry.reasons.push(unverifiedPresent ? 'unverified_present' : 'snapshot_unavailable');
        continue;
      }
      const reasons: string[] = [];
      if (retainedNodes.has(candidate.key)) reasons.push('referenced');
      if (nodeCurrentKey === candidate.key) reasons.push('node_current_link');
      if (graceMs > 0 && now() - candidate.mtimeMs < graceMs) reasons.push('grace');
      if (liveLockKeys.has(`node-${candidate.key}`)) reasons.push('copy_in_progress');
      const binaryRel = candidate.marker ? nodeBinaryPath(candidate.marker.platform) : 'bin/node';
      if (
        depsNodeSnapshot &&
        commandReferences(
          `node/${candidate.key}/${binaryRel}`,
          [...depsNodeSnapshot.values()].map((item) => caseFold(normalizeCommandForMatch(item.identity.command))),
        )
      ) {
        reasons.push('process_reference');
      }
      if (reasons.length > 0) {
        entry.action = 'protected';
        entry.reasons = reasons;
      } else {
        entry.action = 'remove';
      }
    }

    // ---- Delete/plan deps & node ----
    if (!skipDepsNode) {
      for (const candidate of depsCandidates) {
        const entry = depsEntries.get(candidate.key);
        if (!entry || !candidate.verified || entry.action !== 'remove') continue;
        const dirStats = await lstatOrNull(candidate.dir).catch(() => null);
        const markerStats = await lstatOrNull(path.join(candidate.dir, DEPS_MARKER_FILE)).catch(() => null);
        const mtimeMs = Math.max(dirStats?.mtimeMs ?? 0, markerStats?.mtimeMs ?? 0);
        if (graceMs > 0 && now() - mtimeMs < graceMs) {
          entry.action = 'protected';
          entry.reasons.push('grace');
          continue;
        }
        try {
          const lockText = await readFile(
            path.join(runtimeRoot, RUNTIME_GC_LOCK_DIR, `deps-${candidate.key}.lock`),
            'utf8',
          );
          const copyLock = parseLockOwner(lockText);
          if (copyLock && depsNodeSnapshot) {
            const status = snapshotOwnerStatus(copyLock, depsNodeSnapshot);
            if (status === 'live' || status === 'unverifiable') {
              entry.action = 'protected';
              entry.reasons.push('copy_in_progress');
              continue;
            }
          }
        } catch {
          /* no deps lock */
        }
        await removeEntry(entry, candidate.dir, 'deps', summary.plan.deps);
      }
      for (const candidate of nodeCandidates) {
        const entry = nodeEntries.get(candidate.key);
        if (!entry || !candidate.verified || entry.action !== 'remove') continue;
        const dirStats = await lstatOrNull(candidate.dir).catch(() => null);
        const markerStats = await lstatOrNull(path.join(candidate.dir, NODE_MARKER_FILE)).catch(() => null);
        const mtimeMs = Math.max(dirStats?.mtimeMs ?? 0, markerStats?.mtimeMs ?? 0);
        if (graceMs > 0 && now() - mtimeMs < graceMs) {
          entry.action = 'protected';
          entry.reasons.push('grace');
          continue;
        }
        try {
          const lockText = await readFile(
            path.join(runtimeRoot, RUNTIME_GC_LOCK_DIR, `node-${candidate.key}.lock`),
            'utf8',
          );
          const copyLock = parseLockOwner(lockText);
          if (copyLock && depsNodeSnapshot) {
            const status = snapshotOwnerStatus(copyLock, depsNodeSnapshot);
            if (status === 'live' || status === 'unverifiable') {
              entry.action = 'protected';
              entry.reasons.push('copy_in_progress');
              continue;
            }
          }
        } catch {
          /* no node lock */
        }
        await removeEntry(entry, candidate.dir, 'node', summary.plan.nodes);
      }
    }

    // ---- Temp directories ----
    for (const tmp of tmpCandidates) {
      const entry: RuntimeGcEntry = { kind: 'tmp', name: tmp.relName, action: 'skipped', reasons: [] };
      summary.entries.push(entry);
      if (now() - tmp.mtimeMs <= RUNTIME_GC_TMP_MAX_AGE_MS) {
        entry.reasons.push('recent');
        continue;
      }
      if (tmp.lockKey && liveLockKeys.has(tmp.lockKey)) {
        entry.reasons.push('lock_active');
        continue;
      }
      if (tmp.pid !== undefined && pidAliveInSnapshot(tmp.pid)) {
        entry.reasons.push('lock_active');
        continue;
      }
      await removeEntry(entry, tmp.dir, 'tmp', summary.plan.temps);
    }

    // ---- Stale runtime locks ----
    for (const lock of lockCandidates) {
      const entry: RuntimeGcEntry = { kind: 'lock', name: lock.relName, action: 'skipped', reasons: [] };
      summary.entries.push(entry);
      const base = path.basename(lock.file);
      if (base === RUNTIME_GC_LOCK_FILE || base === RUNTIME_OPS_LOCK_FILE) {
        entry.reasons.push('gc_lock');
        continue;
      }
      const status = lockStatusByRelName.get(lock.relName);
      if (status === null || status === undefined) {
        entry.reasons.push('unverifiable');
        continue;
      }
      if (status !== 'stale') {
        entry.reasons.push(status === 'live' ? 'live' : 'unverifiable');
        continue;
      }
      if (now() - lock.mtimeMs <= RUNTIME_GC_STALE_LOCK_AGE_MS) {
        entry.reasons.push('recent');
        continue;
      }
      await removeEntry(entry, lock.file, 'lock', summary.plan.locks);
    }

    // ---- Other/unknown entries ----
    for (const other of otherEntries) {
      summary.entries.push({
        kind: other.kind,
        name: other.relName,
        action: 'skipped',
        reasons: [other.reason],
      });
    }

    summary.plan.builds = [...new Set(summary.plan.builds)];
    summary.plan.deps = [...new Set(summary.plan.deps)];
    summary.plan.nodes = [...new Set(summary.plan.nodes)];
    summary.plan.temps = [...new Set(summary.plan.temps)];
    summary.plan.locks = [...new Set(summary.plan.locks)];

    if (!dryRun) {
      log('runtime_gc_completed', {
        trigger: options.trigger,
        removedBuilds: summary.removed.builds.length,
        removedDeps: summary.removed.deps.length,
        removedNodes: summary.removed.nodes.length,
        removedTemps: summary.removed.temps.length,
        removedLocks: summary.removed.locks.length,
        freedBytes: summary.freedBytes,
        skipped: summary.entries.filter((entry) => entry.action === 'skipped').length,
        durationMs: now() - startedAt,
      });
    }
    return finish();
  } finally {
    releaseLocks();
  }
}

// ---------------------------------------------------------------------------
// F4a role-layout GC path (`roleLayout === true`). The legacy path above is
// kept byte-for-byte unchanged so F4a off preserves its exact behavior.
// ---------------------------------------------------------------------------

const ROLE_DIRS: readonly RoleDirName[] = ['api', 'web', 'runner'];
const API_STATES = new Set(['starting', 'ready', 'draining', 'stopped']);
const LEASE_STATES = new Set(['free', 'granted', 'held', 'releasing']);
const HANDOFF_STATES = new Set(['stable', 'prepared', 'committed', 'failed']);
const SUPERVISOR_RUNNER_STATES = new Set(['trial', 'active', 'draining', 'unresponsive', 'retired', 'dead']);
const SAFE_SEGMENT_PATTERN = /^[A-Za-z0-9._@-]+$/;
const KEY_SEGMENT_PATTERN = /^[A-Za-z0-9_-]+$/;

interface AnchorCandidate extends BuildCandidate {
  releaseManifest?: ReleaseManifest;
}

interface RoleCandidate {
  role: RoleDirName;
  name: string;
  relName: string;
  dir: string;
  verified: boolean;
  detail?: string;
  marker?: RoleRuntimeMarker;
  buildKey?: string;
  releaseBuildKey?: string;
  depsKey?: string;
  nodeKey?: string;
  dirMtimeMs: number;
  markerMtimeMs: number;
}

interface GenerationCandidate {
  generation: number;
  name: string;
  dir: string;
  usable: boolean;
  detail?: string;
  mtimeMs: number;
}

interface TmpCandidate {
  relName: string;
  dir: string;
  mtimeMs: number;
  lockKey?: string;
  lockPrefix?: string;
  pid?: number;
}

type SupervisorShape =
  | { state: 'missing' }
  | { state: 'invalid' }
  | {
      state: 'valid';
      ownerPid: number;
      rollbackTargetNonNull: boolean;
      activeRelease: {
        releaseAnchor: string;
        releaseBuildKey: string;
        buildId: string;
        version: string;
        apiDir: string;
        webDir: string;
      };
      rollbackTarget: GcRollbackTarget | null;
      runners: unknown[];
      activeExportsPresent: boolean;
      activeExportsRaw: unknown;
      activeExportsUnknown: boolean;
    };

/**
 * Cross-process record `supervisor.json.runners[].outboxDrained`, written by
 * the Supervisor only after it verified the API's ack `closed` cursor against
 * the outbox file. GC re-verifies the claim read-only (see
 * `verifyOutboxDrained`) and never writes supervisor/ack/outbox files.
 */
interface OutboxDrainedClaim {
  observedThroughSeq: number;
  appliedCriticalSeq: number;
  drainedAt: string;
  apiBootId: string;
}

interface GcRollbackTarget {
  releaseAnchorSeg: string;
  releaseBuildKey: string;
  buildId: string;
  apiSegments: string[];
  webSegments: string[];
  layout: 'role' | 'legacy';
}

interface AnalyzedRunnerRecord {
  generation: number;
  state: 'trial' | 'active' | 'draining' | 'unresponsive' | 'retired' | 'dead';
  buildKey: string;
  unresponsive: boolean;
  matchedRunnerRels: string[];
  /** Only set for `retired`/`dead` records with a syntactically valid claim. */
  outboxDrained: OutboxDrainedClaim | null;
}

interface SupervisorAnalysis {
  status: 'valid' | 'unverified';
  rollbackTargetNonNull: boolean;
  ownerPid: number | null;
  anchorReasons: Map<string, string[]>;
  roleReasons: Map<string, string[]>;
  runners: AnalyzedRunnerRecord[];
  activeExports: Set<string>;
  activeExportsUnknown: boolean;
  problems: string[];
}

interface SupervisorCandidateContext {
  anchorsByName: Map<string, BuildCandidate>;
  rolesByRel: Map<string, RoleCandidate>;
}

async function runRoleLayoutGc(options: RuntimeGcOptions): Promise<RuntimeGcSummary> {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const dryRun = options.dryRun === true;
  const graceMs = options.graceMs ?? RUNTIME_GC_DEFAULT_GRACE_MS;
  const summary = emptySummary(dryRun, options.trigger, graceMs);
  summary.roleLayout = true;
  const log = resolveGcLog(options, dryRun);
  const home = path.resolve(options.paths.home);
  const runtimeRoot = path.join(home, 'runtime');
  const host = options.host;
  const platform = host.platform;
  const caseFold = (value: string): string => (platform === 'win32' ? value.toLowerCase() : value);
  const emittedSkippedReasons = new Set<string>();

  const finish = (): RuntimeGcSummary => {
    summary.durationMs = now() - startedAt;
    summary.protectedBuilds = summary.entries
      .filter((entry) => entry.kind === 'build' && entry.action === 'protected')
      .map((entry) => ({ name: entry.name, reasons: [...entry.reasons] }));
    summary.counts.removedBuilds = summary.removed.builds.length;
    summary.counts.removedDeps = summary.removed.deps.length;
    summary.counts.removedNodes = summary.removed.nodes.length;
    summary.counts.removedTemps = summary.removed.temps.length;
    summary.counts.removedLocks = summary.removed.locks.length;
    summary.counts.protected = summary.entries.filter((entry) => entry.action === 'protected').length;
    summary.counts.skipped = summary.entries.filter((entry) => entry.action === 'skipped').length;
    summary.counts.deferred = summary.entries.filter((entry) => entry.action === 'deferred').length;
    summary.counts.roles = emptyRoleActionCounts();
    for (const entry of summary.entries) {
      let bucket: keyof RuntimeGcRoleCounts | null = null;
      if (entry.kind === 'role') bucket = entry.role ?? null;
      else if (entry.kind === 'roleDeps') bucket = 'deps';
      else if (entry.kind === 'roleNode') bucket = 'node';
      else if (entry.kind === 'generation') bucket = 'generations';
      if (!bucket) continue;
      if (entry.action === 'removed') summary.counts.roles.removed[bucket] += 1;
      else if (entry.action === 'protected') summary.counts.roles.protected[bucket] += 1;
      else if (entry.action === 'skipped') summary.counts.roles.skipped[bucket] += 1;
      else if (entry.action === 'deferred') summary.counts.roles.deferred[bucket] += 1;
    }
    return summary;
  };

  const skipRound = (reason: string): RuntimeGcSummary => {
    summary.skipped = reason;
    if (!dryRun) log('runtime_gc_skipped', { reason });
    return finish();
  };

  const emitSkippedReason = (reason: string): void => {
    if (!summary.skippedReasons.includes(reason)) summary.skippedReasons.push(reason);
    if (dryRun || emittedSkippedReasons.has(reason)) return;
    emittedSkippedReasons.add(reason);
    log('runtime_gc_skipped', { reason });
  };

  const snapshot = await host.snapshot().catch(() => null);
  if (!snapshot) return skipRound('snapshot_unavailable');

  // Shared gc.lock: before trying to take gc.lock, read supervisor.json. When a
  // live Supervisor other than this process owns gc.lock while a rollbackTarget
  // is armed, the whole round steps aside and never touches that lock.
  const initialLockProbe = await readGcLockProbe(runtimeRoot, host);
  const guardShape = await readSupervisorShape(home, host);
  if (
    guardShape.state === 'valid' &&
    guardShape.rollbackTargetNonNull &&
    initialLockProbe?.owner &&
    initialLockProbe.owner.pid !== process.pid &&
    initialLockProbe.owner.pid === guardShape.ownerPid &&
    snapshot.has(initialLockProbe.owner.pid)
  ) {
    return skipRound('lock_busy');
  }

  if (await readUpgradeLockBusy(home, host, snapshot)) return skipRound('lock_busy');

  let rootStats: Stats | null;
  try {
    rootStats = await lstatOrNull(host.fs.fsPath(runtimeRoot));
  } catch {
    rootStats = null;
  }
  const rootExists = rootStats !== null && rootStats.isDirectory() && !rootStats.isSymbolicLink();
  if (!rootExists) {
    if (!dryRun) {
      log('runtime_gc_started', {
        trigger: options.trigger,
        protectedCount: 0,
        roleLayout: true,
        protectedRoles: 0,
        protectedGenerations: 0,
      });
      log('runtime_gc_completed', {
        trigger: options.trigger,
        removedBuilds: 0,
        removedDeps: 0,
        removedNodes: 0,
        removedTemps: 0,
        removedLocks: 0,
        freedBytes: 0,
        skipped: 0,
        durationMs: now() - startedAt,
        roleLayout: true,
        removedApiRoles: 0,
        removedWebRoles: 0,
        removedRunnerRoles: 0,
        removedRoleDeps: 0,
        removedRoleNodes: 0,
        removedGenerations: 0,
      });
    }
    return finish();
  }

  const selfHeld =
    typeof options.heldGcLockNonce === 'string' &&
    options.heldGcLockNonce.length > 0 &&
    initialLockProbe?.owner?.nonce === options.heldGcLockNonce;

  let gcLock: RuntimeLockHandle | null = null;
  let opsLock: RuntimeLockHandle | null = null;
  const releaseLocks = (): void => {
    if (opsLock) {
      opsLock.release();
      opsLock = null;
    }
    if (gcLock) {
      gcLock.release();
      gcLock = null;
    }
  };

  try {
    if (dryRun) {
      if (!selfHeld) {
        const gcStatus = await checkExistingLockStatus(runtimeRoot, RUNTIME_GC_LOCK_FILE, host, snapshot, now());
        if (gcStatus === 'live' || gcStatus === 'unverifiable') return skipRound('lock_busy');
      }
      const opsStatus = await checkExistingLockStatus(runtimeRoot, RUNTIME_OPS_LOCK_FILE, host, snapshot, now());
      if (opsStatus === 'live' || opsStatus === 'unverifiable') return skipRound('ops_busy');
    } else {
      if (!selfHeld) {
        gcLock = await acquireRuntimeLock(runtimeRoot, RUNTIME_GC_LOCK_FILE, host, { snapshot, now });
        if (!gcLock) return skipRound('lock_busy');
      }
      if (await readUpgradeLockBusy(home, host, snapshot)) return skipRound('lock_busy');
      opsLock = await acquireRuntimeLock(runtimeRoot, RUNTIME_OPS_LOCK_FILE, host, { snapshot, now });
      if (!opsLock) return skipRound('ops_busy');
    }

    // ---- Scan phase (pure classification, no writes) ----
    let legacyUnverified = false;
    let roleUnverified = false;
    let supervisorUnverified = false;
    let upgradeInvalid = false;

    const rootReal = await canonicalPathFor(runtimeRoot);
    const builds: AnchorCandidate[] = [];
    const buildEntriesByName = new Map<string, AnchorCandidate>();
    const roles: RoleCandidate[] = [];
    const rolesByRel = new Map<string, RoleCandidate>();
    const roleDepsCandidates: Array<{
      key: string;
      relName: string;
      dir: string;
      verified: boolean;
      detail?: string;
      mtimeMs: number;
    }> = [];
    const roleNodeCandidates: Array<{
      key: string;
      relName: string;
      dir: string;
      verified: boolean;
      detail?: string;
      mtimeMs: number;
    }> = [];
    const legacyDepsCandidates: DepsCandidate[] = [];
    const legacyNodeCandidates: NodeCandidate[] = [];
    const tmpCandidates: TmpCandidate[] = [];
    const lockCandidates: LockCandidate[] = [];
    const otherEntries: Array<{ relName: string; kind: RuntimeGcEntryKind; reason: string }> = [];

    const rootNames = await readdir(host.fs.fsPath(runtimeRoot)).catch(() => [] as string[]);
    for (const name of rootNames) {
      if (name === 'current' || name === 'upgrade.json' || name === 'upgrade.lock' || name === '.locks') continue;
      if (name === 'bin') continue;
      if (name === 'supervisor.json') continue;
      if (
        name === 'node' ||
        name === 'deps' ||
        name === 'api' ||
        name === 'web' ||
        name === 'runner' ||
        name === 'roles'
      ) {
        continue;
      }
      const absolute = path.join(runtimeRoot, name);
      const stats = await lstatOrNull(absolute).catch(() => null);
      if (!stats) continue;
      if (name.startsWith('.tmp-')) {
        const { target, pid } = tmpTargetName(name);
        tmpCandidates.push({
          relName: name,
          dir: absolute,
          mtimeMs: stats.mtimeMs,
          ...(target ? { lockKey: `build-${target}` } : {}),
          ...(pid !== undefined ? { pid } : {}),
        });
        continue;
      }
      const parts = parseBuildDirName(name);
      if (!parts) {
        otherEntries.push({ relName: name, kind: 'other', reason: 'unknown' });
        continue;
      }
      if (!stats.isDirectory() || stats.isSymbolicLink()) {
        builds.push({
          name,
          dir: absolute,
          verified: false,
          detail: 'not_directory',
          parts,
          dirMtimeMs: stats.mtimeMs,
          markerMtimeMs: stats.mtimeMs,
        });
        legacyUnverified = true;
        continue;
      }
      const markerRead = await readJsonFileAsync(path.join(absolute, RUNTIME_MARKER_FILE));
      const parsedMarker = markerRead.exists && !markerRead.unreadable ? parseRuntimeMarker(markerRead.value) : null;
      const marker = parsedMarker && isLegacyRuntimeMarker(parsedMarker) ? parsedMarker : null;
      let detail: string | undefined;
      if (!markerRead.exists) detail = 'marker_missing';
      else if (markerRead.unreadable) detail = 'marker_unreadable';
      else if (!marker) detail = 'marker_invalid';
      if (!detail && marker) {
        if (
          marker.buildKey !== parts.buildKey ||
          marker.platform !== parts.platform ||
          marker.arch !== parts.arch ||
          (marker.buildId !== undefined && safeBuildId(marker.buildId) !== parts.safeBuildId)
        ) {
          detail = 'marker_mismatch';
        } else if (
          marker.launcher === 'node' &&
          (!marker.nodeKey ||
            !marker.nodeVersion ||
            marker.nodeKey !== nodeKeyFor(marker.nodeVersion, marker.platform, marker.arch))
        ) {
          detail = 'marker_mismatch';
        }
      }
      if (!detail) {
        const problem = await checkStructureAndSymlinks(absolute, runtimeRoot).catch(() => 'structure_incomplete');
        if (problem) detail = problem;
      }
      let releaseManifest: ReleaseManifest | undefined;
      let releaseMtimeMs: number | undefined;
      const releaseRead = await readJsonFileAsync(path.join(absolute, RELEASE_MARKER_FILE));
      if (releaseRead.exists) {
        releaseMtimeMs = releaseRead.mtimeMs;
        if (!detail) {
          if (releaseRead.unreadable) detail = 'release_manifest_unreadable';
          else if (releaseRead.invalidJson) detail = 'release_manifest_invalid';
          else {
            const manifest = parseReleaseManifest(releaseRead.value, { expectedDirName: name });
            if (!manifest) detail = 'release_manifest_invalid';
            else if (
              manifest.releaseBuildKey !== parts.buildKey ||
              safeBuildId(manifest.buildId) !== parts.safeBuildId ||
              manifest.platform !== parts.platform ||
              manifest.arch !== parts.arch
            ) {
              detail = 'release_manifest_mismatch';
            } else {
              releaseManifest = manifest;
            }
          }
        }
      }
      const candidate: AnchorCandidate = {
        name,
        dir: absolute,
        verified: !detail,
        ...(detail ? { detail } : {}),
        ...(marker ? { marker } : {}),
        ...(releaseManifest ? { releaseManifest } : {}),
        parts,
        dirMtimeMs: stats.mtimeMs,
        markerMtimeMs: Math.max(markerRead.mtimeMs ?? stats.mtimeMs, releaseMtimeMs ?? stats.mtimeMs),
      };
      if (!candidate.verified) legacyUnverified = true;
      builds.push(candidate);
      buildEntriesByName.set(name, candidate);
    }

    // Role roots: runtime/api, runtime/web, runtime/runner
    for (const role of ROLE_DIRS) {
      const roleRootDir = path.join(runtimeRoot, role);
      const stats = await lstatOrNull(roleRootDir).catch(() => null);
      if (!stats) continue;
      if (!stats.isDirectory() || stats.isSymbolicLink()) {
        roleUnverified = true;
        otherEntries.push({ relName: role, kind: 'other', reason: 'unverified_root' });
        continue;
      }
      const names = await readdir(roleRootDir).catch(() => [] as string[]);
      for (const name of names) {
        const absolute = path.join(roleRootDir, name);
        const itemStats = await lstatOrNull(absolute).catch(() => null);
        if (!itemStats) continue;
        if (name.startsWith('.tmp-')) {
          const { target, pid } = tmpTargetName(name);
          let lockKey: string | undefined;
          let lockPrefix: string | undefined;
          if (target) {
            if (role === 'web') lockPrefix = `role-web-${target}-`;
            else if (role === 'api') {
              const segs = target.split('-');
              if (segs.length >= 2) lockPrefix = `role-api-${segs[segs.length - 2]}-`;
            } else {
              const segs = target.split('-');
              if (segs.length >= 1) lockPrefix = `role-runner-${segs[segs.length - 1]}-`;
            }
          }
          tmpCandidates.push({
            relName: `${role}/${name}`,
            dir: absolute,
            mtimeMs: itemStats.mtimeMs,
            ...(lockKey ? { lockKey } : {}),
            ...(lockPrefix ? { lockPrefix } : {}),
            ...(pid !== undefined ? { pid } : {}),
          });
          continue;
        }
        if (!parseRoleDirNameShape(role, name)) {
          otherEntries.push({ relName: `${role}/${name}`, kind: 'other', reason: 'unknown' });
          continue;
        }
        if (!itemStats.isDirectory() || itemStats.isSymbolicLink()) {
          const candidate: RoleCandidate = {
            role,
            name,
            relName: `${role}/${name}`,
            dir: absolute,
            verified: false,
            detail: 'not_directory',
            dirMtimeMs: itemStats.mtimeMs,
            markerMtimeMs: itemStats.mtimeMs,
          };
          roleUnverified = true;
          roles.push(candidate);
          rolesByRel.set(candidate.relName, candidate);
          continue;
        }
        const markerRead = await readJsonFileAsync(path.join(absolute, RUNTIME_MARKER_FILE));
        const marker = markerRead.exists && !markerRead.unreadable ? parseRoleMarker(markerRead.value, role) : null;
        let detail: string | undefined;
        if (!markerRead.exists) detail = 'marker_missing';
        else if (markerRead.unreadable) detail = 'marker_unreadable';
        else if (!marker) detail = 'marker_invalid';
        if (!detail && marker) {
          if (marker.role === 'api') {
            if (
              apiDirName(marker.buildId, marker.platform, marker.arch, marker.apiBuildKey, marker.releaseBuildKey) !==
                name ||
              !BUILD_PLATFORMS.has(marker.platform) ||
              !BUILD_ARCHES.has(marker.arch) ||
              (marker.nodeVersion !== undefined &&
                marker.nodeKey !== nodeKeyFor(marker.nodeVersion, marker.platform, marker.arch))
            ) {
              detail = 'marker_mismatch';
            }
          } else if (marker.role === 'web') {
            if (webDirName(marker.webBuildKey) !== name) detail = 'marker_mismatch';
          } else {
            if (
              runnerDirName(marker.buildId, marker.platform, marker.arch, marker.runnerBuildKey) !== name ||
              !BUILD_PLATFORMS.has(marker.platform) ||
              !BUILD_ARCHES.has(marker.arch) ||
              (marker.nodeVersion !== undefined &&
                marker.nodeKey !== nodeKeyFor(marker.nodeVersion, marker.platform, marker.arch))
            ) {
              detail = 'marker_mismatch';
            }
          }
        }
        if (!detail) {
          const problem = await checkRoleStructureAndSymlinks(role, absolute, runtimeRoot).catch(
            () => 'structure_incomplete',
          );
          if (problem) detail = problem;
        }
        const candidate: RoleCandidate = {
          role,
          name,
          relName: `${role}/${name}`,
          dir: absolute,
          verified: !detail,
          ...(detail ? { detail } : {}),
          ...(marker ? { marker } : {}),
          buildKey: marker
            ? roleCandidateBuildKey({
                role,
                name,
                relName: `${role}/${name}`,
                dir: absolute,
                verified: true,
                dirMtimeMs: 0,
                markerMtimeMs: 0,
                marker,
              })
            : undefined,
          ...(marker ? { releaseBuildKey: marker.releaseBuildKey } : {}),
          ...(marker && marker.role !== 'web' ? { depsKey: marker.depsKey, nodeKey: marker.nodeKey } : {}),
          dirMtimeMs: itemStats.mtimeMs,
          markerMtimeMs: markerRead.mtimeMs ?? itemStats.mtimeMs,
        };
        if (!candidate.verified) roleUnverified = true;
        roles.push(candidate);
        rolesByRel.set(candidate.relName, candidate);
      }
    }

    // runtime/roles: independent deps/node namespaces
    const rolesRootDir = path.join(runtimeRoot, 'roles');
    const rolesRootStats = await lstatOrNull(rolesRootDir).catch(() => null);
    if (rolesRootStats) {
      if (!rolesRootStats.isDirectory() || rolesRootStats.isSymbolicLink()) {
        roleUnverified = true;
        otherEntries.push({ relName: 'roles', kind: 'other', reason: 'unverified_root' });
      } else {
        const rolesRootNames = await readdir(rolesRootDir).catch(() => [] as string[]);
        for (const name of rolesRootNames) {
          if (name !== 'deps' && name !== 'node') {
            otherEntries.push({ relName: `roles/${name}`, kind: 'other', reason: 'unknown' });
          }
        }
        const roleDepsRoot = path.join(rolesRootDir, 'deps');
        const roleDepsStats = await lstatOrNull(roleDepsRoot).catch(() => null);
        if (roleDepsStats) {
          if (!roleDepsStats.isDirectory() || roleDepsStats.isSymbolicLink()) {
            roleUnverified = true;
            otherEntries.push({ relName: 'roles/deps', kind: 'other', reason: 'unverified_root' });
          } else {
            const names = await readdir(roleDepsRoot).catch(() => [] as string[]);
            for (const name of names) {
              const absolute = path.join(roleDepsRoot, name);
              const itemStats = await lstatOrNull(absolute).catch(() => null);
              if (!itemStats) continue;
              if (name.startsWith('.tmp-')) {
                const { target, pid } = tmpTargetName(name);
                tmpCandidates.push({
                  relName: `roles/deps/${name}`,
                  dir: absolute,
                  mtimeMs: itemStats.mtimeMs,
                  ...(target ? { lockKey: `role-deps-${target}` } : {}),
                  ...(pid !== undefined ? { pid } : {}),
                });
                continue;
              }
              if (!KEY_PATTERN.test(name)) {
                otherEntries.push({ relName: `roles/deps/${name}`, kind: 'other', reason: 'unknown' });
                continue;
              }
              if (!itemStats.isDirectory() || itemStats.isSymbolicLink()) {
                roleDepsCandidates.push({
                  key: name,
                  relName: `roles/deps/${name}`,
                  dir: absolute,
                  verified: false,
                  detail: 'not_directory',
                  mtimeMs: itemStats.mtimeMs,
                });
                roleUnverified = true;
                continue;
              }
              const markerRead = await readJsonFileAsync(path.join(absolute, DEPS_MARKER_FILE));
              let detail: string | undefined;
              if (!markerRead.exists) detail = 'marker_missing';
              else if (markerRead.unreadable) detail = 'marker_unreadable';
              else {
                const value = markerRead.value;
                const ok =
                  Boolean(value) &&
                  typeof value === 'object' &&
                  !Array.isArray(value) &&
                  (value as Record<string, unknown>).format === RUNTIME_FORMAT &&
                  (value as Record<string, unknown>).depsKey === name;
                if (!ok) detail = 'marker_invalid';
              }
              const candidate = {
                key: name,
                relName: `roles/deps/${name}`,
                dir: absolute,
                verified: !detail,
                ...(detail ? { detail } : {}),
                mtimeMs: Math.max(itemStats.mtimeMs, markerRead.mtimeMs ?? itemStats.mtimeMs),
              };
              if (!candidate.verified) roleUnverified = true;
              roleDepsCandidates.push(candidate);
            }
          }
        }
        const roleNodeRoot = path.join(rolesRootDir, 'node');
        const roleNodeStats = await lstatOrNull(roleNodeRoot).catch(() => null);
        if (roleNodeStats) {
          if (!roleNodeStats.isDirectory() || roleNodeStats.isSymbolicLink()) {
            roleUnverified = true;
            otherEntries.push({ relName: 'roles/node', kind: 'other', reason: 'unverified_root' });
          } else {
            const names = await readdir(roleNodeRoot).catch(() => [] as string[]);
            for (const name of names) {
              const absolute = path.join(roleNodeRoot, name);
              const itemStats = await lstatOrNull(absolute).catch(() => null);
              if (!itemStats) continue;
              if (name.startsWith('.tmp-')) {
                const { target, pid } = tmpTargetName(name);
                tmpCandidates.push({
                  relName: `roles/node/${name}`,
                  dir: absolute,
                  mtimeMs: itemStats.mtimeMs,
                  ...(target ? { lockKey: `role-node-${target}` } : {}),
                  ...(pid !== undefined ? { pid } : {}),
                });
                continue;
              }
              if (!NODE_KEY_PATTERN.test(name)) {
                otherEntries.push({ relName: `roles/node/${name}`, kind: 'other', reason: 'unknown' });
                continue;
              }
              if (!itemStats.isDirectory() || itemStats.isSymbolicLink()) {
                roleNodeCandidates.push({
                  key: name,
                  relName: `roles/node/${name}`,
                  dir: absolute,
                  verified: false,
                  detail: 'not_directory',
                  mtimeMs: itemStats.mtimeMs,
                });
                roleUnverified = true;
                continue;
              }
              const markerRead = await readJsonFileAsync(path.join(absolute, NODE_MARKER_FILE));
              const marker = markerRead.exists && !markerRead.unreadable ? parseNodeMarker(markerRead.value) : null;
              let detail: string | undefined;
              if (!markerRead.exists) detail = 'marker_missing';
              else if (markerRead.unreadable) detail = 'marker_unreadable';
              else if (!marker) detail = 'marker_invalid';
              else if (
                marker.nodeKey !== name ||
                marker.nodeKey !== nodeKeyFor(marker.nodeVersion, marker.platform, marker.arch)
              ) {
                detail = 'marker_mismatch';
              }
              const candidate = {
                key: name,
                relName: `roles/node/${name}`,
                dir: absolute,
                verified: !detail,
                ...(detail ? { detail } : {}),
                mtimeMs: Math.max(itemStats.mtimeMs, markerRead.mtimeMs ?? itemStats.mtimeMs),
              };
              if (!candidate.verified) roleUnverified = true;
              roleNodeCandidates.push(candidate);
            }
          }
        }
      }
    }

    // Legacy top-level deps/
    const depsDir = path.join(runtimeRoot, 'deps');
    const depsStats = await lstatOrNull(depsDir).catch(() => null);
    if (depsStats) {
      if (!depsStats.isDirectory() || depsStats.isSymbolicLink()) {
        legacyUnverified = true;
        otherEntries.push({ relName: 'deps', kind: 'other', reason: 'unverified_root' });
      } else {
        const names = await readdir(depsDir).catch(() => [] as string[]);
        for (const name of names) {
          const absolute = path.join(depsDir, name);
          const stats = await lstatOrNull(absolute).catch(() => null);
          if (!stats) continue;
          if (name.startsWith('.tmp-')) {
            const { target, pid } = tmpTargetName(name);
            tmpCandidates.push({
              relName: `deps/${name}`,
              dir: absolute,
              mtimeMs: stats.mtimeMs,
              ...(target ? { lockKey: `deps-${target}` } : {}),
              ...(pid !== undefined ? { pid } : {}),
            });
            continue;
          }
          if (!KEY_PATTERN.test(name)) {
            otherEntries.push({ relName: `deps/${name}`, kind: 'deps', reason: 'unknown' });
            continue;
          }
          if (!stats.isDirectory() || stats.isSymbolicLink()) {
            legacyDepsCandidates.push({
              key: name,
              relName: `deps/${name}`,
              dir: absolute,
              verified: false,
              detail: 'not_directory',
              mtimeMs: stats.mtimeMs,
            });
            legacyUnverified = true;
            continue;
          }
          const markerRead = await readJsonFileAsync(path.join(absolute, DEPS_MARKER_FILE));
          let detail: string | undefined;
          if (!markerRead.exists) detail = 'marker_missing';
          else if (markerRead.unreadable) detail = 'marker_unreadable';
          else {
            const value = markerRead.value;
            const ok =
              Boolean(value) &&
              typeof value === 'object' &&
              !Array.isArray(value) &&
              (value as Record<string, unknown>).format === RUNTIME_FORMAT &&
              (value as Record<string, unknown>).depsKey === name;
            if (!ok) detail = 'marker_invalid';
          }
          const candidate: DepsCandidate = {
            key: name,
            relName: `deps/${name}`,
            dir: absolute,
            verified: !detail,
            ...(detail ? { detail } : {}),
            mtimeMs: Math.max(stats.mtimeMs, markerRead.mtimeMs ?? stats.mtimeMs),
          };
          if (!candidate.verified) legacyUnverified = true;
          legacyDepsCandidates.push(candidate);
        }
      }
    }

    // Legacy top-level node/
    const nodeDir = path.join(runtimeRoot, 'node');
    const nodeStats = await lstatOrNull(nodeDir).catch(() => null);
    const nodeDirExists = nodeStats !== null && nodeStats.isDirectory() && !nodeStats.isSymbolicLink();
    if (nodeStats && !nodeDirExists) {
      legacyUnverified = true;
      otherEntries.push({ relName: 'node', kind: 'other', reason: 'unverified_root' });
    }
    if (nodeDirExists) {
      const names = await readdir(nodeDir).catch(() => [] as string[]);
      for (const name of names) {
        if (name === 'current') continue;
        const absolute = path.join(nodeDir, name);
        const stats = await lstatOrNull(absolute).catch(() => null);
        if (!stats) continue;
        if (name.startsWith('.tmp-')) {
          const { target, pid } = tmpTargetName(name);
          tmpCandidates.push({
            relName: `node/${name}`,
            dir: absolute,
            mtimeMs: stats.mtimeMs,
            ...(target ? { lockKey: `node-${target}` } : {}),
            ...(pid !== undefined ? { pid } : {}),
          });
          continue;
        }
        if (!NODE_KEY_PATTERN.test(name)) {
          otherEntries.push({ relName: `node/${name}`, kind: 'node', reason: 'unknown' });
          continue;
        }
        if (!stats.isDirectory() || stats.isSymbolicLink()) {
          legacyNodeCandidates.push({
            key: name,
            relName: `node/${name}`,
            dir: absolute,
            verified: false,
            detail: 'not_directory',
            mtimeMs: stats.mtimeMs,
          });
          legacyUnverified = true;
          continue;
        }
        const markerRead = await readJsonFileAsync(path.join(absolute, NODE_MARKER_FILE));
        const marker = markerRead.exists && !markerRead.unreadable ? parseNodeMarker(markerRead.value) : null;
        let detail: string | undefined;
        if (!markerRead.exists) detail = 'marker_missing';
        else if (markerRead.unreadable) detail = 'marker_unreadable';
        else if (!marker) detail = 'marker_invalid';
        else if (
          marker.nodeKey !== name ||
          marker.nodeKey !== nodeKeyFor(marker.nodeVersion, marker.platform, marker.arch)
        ) {
          detail = 'marker_mismatch';
        }
        const candidate: NodeCandidate = {
          key: name,
          relName: `node/${name}`,
          dir: absolute,
          verified: !detail,
          ...(detail ? { detail } : {}),
          ...(marker ? { marker } : {}),
          mtimeMs: Math.max(stats.mtimeMs, markerRead.mtimeMs ?? stats.mtimeMs),
        };
        if (!candidate.verified) legacyUnverified = true;
        legacyNodeCandidates.push(candidate);
      }
    }

    // .locks/
    const locksDir = path.join(runtimeRoot, RUNTIME_GC_LOCK_DIR);
    const locksStats = await lstatOrNull(locksDir).catch(() => null);
    const locksDirExists = locksStats !== null && locksStats.isDirectory() && !locksStats.isSymbolicLink();
    if (locksDirExists) {
      const names = await readdir(locksDir).catch(() => [] as string[]);
      for (const name of names) {
        const absolute = path.join(locksDir, name);
        const stats = await lstatOrNull(absolute).catch(() => null);
        if (!stats) continue;
        if (!name.endsWith('.lock') || !stats.isFile() || stats.isSymbolicLink()) {
          otherEntries.push({ relName: `${RUNTIME_GC_LOCK_DIR}/${name}`, kind: 'lock', reason: 'unknown' });
          continue;
        }
        let owner: LockOwnerRecord | null = null;
        try {
          owner = parseLockOwner(await readFile(absolute, 'utf8'));
        } catch {
          owner = null;
        }
        lockCandidates.push({
          file: absolute,
          relName: `${RUNTIME_GC_LOCK_DIR}/${name}`,
          owner,
          mtimeMs: stats.mtimeMs,
        });
      }
    }

    const liveLockKeys = new Set<string>();
    const lockStatusByRelName = new Map<string, OwnerStatus | null>();
    for (const lock of lockCandidates) {
      const base = path.basename(lock.file);
      if (base === RUNTIME_GC_LOCK_FILE || base === RUNTIME_OPS_LOCK_FILE) {
        lockStatusByRelName.set(lock.relName, 'live');
        continue;
      }
      if (!lock.owner) {
        lockStatusByRelName.set(lock.relName, null);
        continue;
      }
      const status = snapshotOwnerStatus(lock.owner, snapshot);
      lockStatusByRelName.set(lock.relName, status);
      if (status === 'live' || status === 'unverifiable') {
        liveLockKeys.add(base.replace(/\.lock$/, ''));
      }
    }
    for (const key of liveLockKeys) {
      if (key.startsWith('build-')) {
        const name = key.slice('build-'.length);
        const existing = buildEntriesByName.get(name);
        if (!existing || !existing.verified) legacyUnverified = true;
      } else if (key.startsWith('role-api-') || key.startsWith('role-web-') || key.startsWith('role-runner-')) {
        const targets = roles.filter((candidate) => candidate.verified);
        const found = targets.some((candidate) => roleCandidateExpectedLockKey(candidate) === key);
        if (!found) roleUnverified = true;
      } else if (key.startsWith('role-deps-')) {
        const depsKey = key.slice('role-deps-'.length);
        if (!roleDepsCandidates.some((candidate) => candidate.verified && candidate.key === depsKey))
          roleUnverified = true;
      } else if (key.startsWith('role-node-')) {
        const nodeKey = key.slice('role-node-'.length);
        if (!roleNodeCandidates.some((candidate) => candidate.verified && candidate.key === nodeKey))
          roleUnverified = true;
      }
    }

    // Runner generations under <home>/runner/<generation>/
    const generationsDir = path.join(home, 'runner');
    const generationsStats = await lstatOrNull(generationsDir).catch(() => null);
    const generations: GenerationCandidate[] = [];
    if (generationsStats) {
      if (!generationsStats.isDirectory() || generationsStats.isSymbolicLink()) {
        supervisorUnverified = true;
        otherEntries.push({ relName: 'runner', kind: 'other', reason: 'unverified_root' });
      } else {
        const names = await readdir(generationsDir).catch(() => [] as string[]);
        for (const name of names) {
          const absolute = path.join(generationsDir, name);
          const stats = await lstatOrNull(absolute).catch(() => null);
          if (!stats) continue;
          if (!/^[1-9]\d*$/.test(name)) {
            otherEntries.push({ relName: `runner/${name}`, kind: 'generation', reason: 'unknown' });
            continue;
          }
          const generation = Number(name);
          if (!Number.isSafeInteger(generation)) {
            otherEntries.push({ relName: `runner/${name}`, kind: 'generation', reason: 'unknown' });
            continue;
          }
          if (!stats.isDirectory() || stats.isSymbolicLink()) {
            generations.push({
              generation,
              name: `runner/${name}`,
              dir: absolute,
              usable: false,
              detail: 'not_directory',
              mtimeMs: stats.mtimeMs,
            });
            supervisorUnverified = true;
            continue;
          }
          generations.push({
            generation,
            name: `runner/${name}`,
            dir: absolute,
            usable: true,
            mtimeMs: stats.mtimeMs,
          });
        }
      }
    }

    // ---- Protection inputs ----
    const upgradeScan = await readUpgradeRefs(home, host);
    if (!upgradeScan.valid) upgradeInvalid = true;
    const upgradeReasonsByLeaf = new Map<string, string[]>();
    for (const ref of upgradeScan.refs) {
      const list = upgradeReasonsByLeaf.get(ref.leaf) ?? [];
      if (!list.includes(ref.reason)) list.push(ref.reason);
      upgradeReasonsByLeaf.set(ref.leaf, list);
      const target = buildEntriesByName.get(ref.leaf);
      if (!target || !target.verified) legacyUnverified = true;
    }

    const currentLink = await resolveStableLink(path.join(runtimeRoot, 'current'));
    const currentNode = await resolveStableLink(path.join(nodeDir, 'current'));
    const buildCanonical = new Map<string, string>();
    for (const build of builds) {
      buildCanonical.set(build.name, await canonicalPathFor(build.dir));
    }
    let currentBuildName: string | null = null;
    if (currentLink.status === 'link' && currentLink.target) {
      for (const build of builds) {
        if (buildCanonical.get(build.name) === currentLink.target) {
          currentBuildName = build.name;
          break;
        }
      }
      if (!currentBuildName) {
        const relative = path.relative(rootReal, currentLink.target);
        const leaf =
          relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative.split(path.sep)[0] : null;
        if (leaf && buildEntriesByName.has(leaf)) currentBuildName = leaf;
        else {
          const insideRuntime =
            currentLink.target.startsWith(`${path.resolve(runtimeRoot)}${path.sep}`) ||
            currentLink.target.startsWith(`${rootReal}${path.sep}`);
          if (insideRuntime) legacyUnverified = true;
        }
      }
    } else if (currentLink.status === 'other') {
      legacyUnverified = true;
    }

    let nodeCurrentKey: string | null = null;
    if (currentNode.status === 'link' && currentNode.target) {
      const nodeReal = await canonicalPathFor(nodeDir);
      const relative = path.relative(nodeReal, currentNode.target);
      if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
        const leaf = relative.split(path.sep)[0] ?? null;
        if (leaf) nodeCurrentKey = leaf;
      } else {
        const insideNode =
          currentNode.target.startsWith(`${path.resolve(nodeDir)}${path.sep}`) ||
          currentNode.target.startsWith(`${nodeReal}${path.sep}`);
        if (insideNode) legacyUnverified = true;
      }
      if (nodeCurrentKey) {
        const candidate = legacyNodeCandidates.find((entry) => entry.key === nodeCurrentKey);
        if (!candidate || !candidate.verified) legacyUnverified = true;
      }
    } else if (currentNode.status === 'other') {
      legacyUnverified = true;
    }

    const rootVariants = new Set<string>();
    for (const root of [path.resolve(runtimeRoot), rootReal]) {
      rootVariants.add(caseFold(normalizePathForMatch(root)));
    }
    const commands = [...snapshot.values()].map((entry) => caseFold(normalizeCommandForMatch(entry.identity.command)));
    const commandReferences = (suffix: string, list: string[]): boolean => {
      const folded = caseFold(suffix);
      for (const command of list) {
        for (const root of rootVariants) {
          if (command.includes(`${root}/${folded}`)) return true;
        }
      }
      return false;
    };
    const commandReferencesList = (list: string[], commandList: string[] = commands): boolean => {
      for (const item of list) {
        const folded = caseFold(item);
        if (commandList.some((command) => command.includes(folded))) return true;
      }
      return false;
    };
    const snapshotCommands = (map: ProcessSnapshot): string[] =>
      [...map.values()].map((entry) => caseFold(normalizeCommandForMatch(entry.identity.command)));

    const instanceScan = await readRuntimeInstance(options.paths, host);
    const instanceProtection = computeRuntimeInstanceProtection(instanceScan, snapshot, builds, rootVariants, caseFold);
    const instanceBuildReasons = new Map<string, string>();
    if (instanceProtection.unverified) {
      legacyUnverified = true;
      for (const build of builds) {
        if (build.verified) instanceBuildReasons.set(build.name, 'runtime_instance_unverified');
      }
    } else {
      for (const name of instanceProtection.buildNames) instanceBuildReasons.set(name, 'runtime_instance_running');
    }

    const supervisorShape = await readSupervisorShape(home, host);
    const analysis = await analyzeSupervisorShape(
      supervisorShape,
      { anchorsByName: buildEntriesByName, rolesByRel },
      runtimeRoot,
      rootReal,
      home,
    );
    if (analysis.status !== 'valid') supervisorUnverified = true;

    const unverifiedPresent = legacyUnverified || roleUnverified || supervisorUnverified || upgradeInvalid;

    // ---- Anchor decisions ----
    const buildEntries = new Map<string, RuntimeGcEntry>();
    const anchorRemoveCandidates: AnchorCandidate[] = [];
    for (const build of builds) {
      const entry: RuntimeGcEntry = { kind: 'build', name: build.name, action: 'skipped', reasons: [] };
      buildEntries.set(build.name, entry);
      summary.entries.push(entry);
      if (!build.verified) {
        entry.reasons.push('unverified', build.detail ?? 'invalid');
        continue;
      }
      const reasons: string[] = [];
      for (const reason of upgradeReasonsByLeaf.get(build.name) ?? []) addUniqueReason(reasons, reason);
      if (analysis.status === 'valid') {
        for (const reason of analysis.anchorReasons.get(build.name) ?? []) addUniqueReason(reasons, reason);
      }
      if (upgradeInvalid) addUniqueReason(reasons, 'upgrade_state_invalid');
      if (supervisorUnverified && build.releaseManifest) addUniqueReason(reasons, 'runtime_instance_unverified');
      if (currentBuildName === build.name) addUniqueReason(reasons, 'current_link');
      if (graceMs > 0 && now() - Math.max(build.dirMtimeMs, build.markerMtimeMs) < graceMs) {
        addUniqueReason(reasons, 'grace');
      }
      if (liveLockKeys.has(`build-${build.name}`)) addUniqueReason(reasons, 'copy_in_progress');
      if (commandReferences(`${build.name}/server/src/index.ts`, commands))
        addUniqueReason(reasons, 'process_reference');
      const instanceReason = instanceBuildReasons.get(build.name);
      if (instanceReason) addUniqueReason(reasons, instanceReason);
      if (reasons.length > 0) {
        entry.action = 'protected';
        entry.reasons = reasons;
      } else {
        entry.action = 'remove';
        anchorRemoveCandidates.push(build);
      }
    }

    // ---- Generation decisions ----
    const runnerRecordsByGeneration = new Map<number, AnalyzedRunnerRecord>();
    for (const record of analysis.runners) runnerRecordsByGeneration.set(record.generation, record);
    const outboxAckFile = path.join(home, 'runner-outbox-ack.json');
    const rejectedDrainedLogged = new Set<string>();
    const protectionContextFor = (record: AnalyzedRunnerRecord): GenerationProtectionContext => ({
      ackFile: outboxAckFile,
      outboxDrained: record.state === 'retired' || record.state === 'dead' ? record.outboxDrained : null,
      onOutboxDrainedRejected: (reason) => {
        const key = `${record.generation}:${reason}`;
        if (dryRun || rejectedDrainedLogged.has(key)) return;
        rejectedDrainedLogged.add(key);
        log('runtime_gc_outbox_drained_rejected', {
          kind: 'generation',
          name: `runner/${record.generation}`,
          role: 'runner',
          generation: record.generation,
          reason,
        });
      },
    });
    const generationEntries = new Map<number, RuntimeGcEntry>();
    const generationRemoveCandidates: GenerationCandidate[] = [];
    for (const candidate of generations) {
      const entry: RuntimeGcEntry = {
        kind: 'generation',
        role: 'runner',
        generation: candidate.generation,
        name: candidate.name,
        action: 'skipped',
        reasons: [],
      };
      generationEntries.set(candidate.generation, entry);
      summary.entries.push(entry);
      if (!candidate.usable) {
        entry.reasons.push('unverified', candidate.detail ?? 'invalid');
        continue;
      }
      if (supervisorUnverified) {
        entry.action = 'protected';
        entry.reasons.push('runtime_instance_unverified');
        continue;
      }
      const record = runnerRecordsByGeneration.get(candidate.generation);
      if (!record) {
        entry.reasons.push('unknown');
        continue;
      }
      if (isLiveRunnerRecord(record)) {
        entry.action = 'protected';
        entry.reasons.push(liveRunnerReason(record));
        continue;
      }
      const reasons = await generationProtectionReasons(
        candidate.dir,
        candidate.mtimeMs,
        candidate.generation,
        analysis.activeExports,
        analysis.activeExportsUnknown,
        graceMs,
        now(),
        protectionContextFor(record),
      );
      if (reasons.length > 0) {
        entry.action = 'protected';
        entry.reasons = reasons;
      } else {
        entry.action = 'remove';
        generationRemoveCandidates.push(candidate);
      }
    }

    // ---- Initial role decisions ----
    const roleEntriesByRel = new Map<string, RuntimeGcEntry>();
    const roleRemoveCandidates: RoleCandidate[] = [];
    const addRoleReasons = (relName: string, reasons: string[], onlyIfRemovable = false): void => {
      const entry = roleEntriesByRel.get(relName);
      if (!entry || entry.action === 'skipped') return;
      if (onlyIfRemovable && entry.action !== 'remove') return;
      if (entry.action === 'remove') {
        entry.action = 'protected';
        entry.reasons = [];
      }
      for (const reason of reasons) addUniqueReason(entry.reasons, reason);
    };
    for (const candidate of roles) {
      const entry: RuntimeGcEntry = {
        kind: 'role',
        role: candidate.role,
        name: candidate.relName,
        action: 'skipped',
        reasons: [],
      };
      roleEntriesByRel.set(candidate.relName, entry);
      summary.entries.push(entry);
      if (!candidate.verified) {
        entry.reasons.push('unverified', candidate.detail ?? 'invalid');
        continue;
      }
      const reasons: string[] = [];
      for (const reason of analysis.status === 'valid' ? (analysis.roleReasons.get(candidate.relName) ?? []) : []) {
        addUniqueReason(reasons, reason);
      }
      if (supervisorUnverified) addUniqueReason(reasons, 'runtime_instance_unverified');
      if (upgradeInvalid) addUniqueReason(reasons, 'upgrade_state_invalid');
      if (graceMs > 0 && now() - Math.max(candidate.dirMtimeMs, candidate.markerMtimeMs) < graceMs) {
        addUniqueReason(reasons, 'grace');
      }
      const lockKey = roleCandidateExpectedLockKey(candidate);
      if (lockKey && liveLockKeys.has(lockKey)) addUniqueReason(reasons, 'copy_in_progress');
      if (commandReferencesList([`${candidate.relName}/`])) addUniqueReason(reasons, 'process_reference');
      if (reasons.length > 0) {
        entry.action = 'protected';
        entry.reasons = reasons;
      } else {
        entry.action = 'remove';
        roleRemoveCandidates.push(candidate);
      }
    }
    // Anchors protected at decision time keep their manifest roles.
    for (const build of builds) {
      if (!build.verified || !build.releaseManifest) continue;
      const buildEntry = buildEntries.get(build.name);
      if (!buildEntry || buildEntry.action !== 'protected') continue;
      const manifest = build.releaseManifest;
      const reasons = buildEntry.reasons;
      for (const rel of [manifest.dirs.api, manifest.dirs.web, manifest.dirs.runner]) {
        if (rel) addRoleReasons(rel, reasons);
      }
    }
    // Live runner records protect matched runner roles; protected retired/dead
    // generations keep their runner role until deletion outcome is known.
    for (const record of analysis.runners) {
      if (isLiveRunnerRecord(record)) {
        const reason = liveRunnerReason(record);
        for (const rel of record.matchedRunnerRels) addRoleReasons(rel, [reason]);
      } else {
        const genEntry = generationEntries.get(record.generation);
        if (genEntry && genEntry.action === 'protected') {
          for (const rel of record.matchedRunnerRels) addRoleReasons(rel, ['runner_generation']);
        }
      }
    }

    summary.decisionMs = now() - startedAt;
    if (!dryRun) {
      log('runtime_gc_started', {
        trigger: options.trigger,
        protectedCount: builds.filter((build) => buildEntries.get(build.name)?.action === 'protected').length,
        roleLayout: true,
        protectedRoles: summary.entries.filter(
          (entry) =>
            (entry.kind === 'role' || entry.kind === 'roleDeps' || entry.kind === 'roleNode') &&
            entry.action === 'protected',
        ).length,
        protectedGenerations: summary.entries.filter(
          (entry) => entry.kind === 'generation' && entry.action === 'protected',
        ).length,
      });
    }
    if (upgradeInvalid) emitSkippedReason('upgrade_state_invalid');
    if (supervisorUnverified) emitSkippedReason('runtime_instance_unverified');
    if (unverifiedPresent) emitSkippedReason('unverified_present');

    const noteRuntimeUnverified = (): void => {
      supervisorUnverified = true;
      emitSkippedReason('runtime_instance_unverified');
      const present = legacyUnverified || roleUnverified || supervisorUnverified || upgradeInvalid;
      if (present) emitSkippedReason('unverified_present');
    };

    const addPlanned = (entry: RuntimeGcEntry): string[] => {
      if (entry.kind === 'build') return summary.plan.builds;
      if (entry.kind === 'deps') return summary.plan.deps;
      if (entry.kind === 'node') return summary.plan.nodes;
      if (entry.kind === 'tmp') return summary.plan.temps;
      if (entry.kind === 'lock') return summary.plan.locks;
      if (entry.kind === 'role') return entry.role ? summary.plan.roles[entry.role] : [];
      if (entry.kind === 'roleDeps') return summary.plan.roles.deps;
      if (entry.kind === 'roleNode') return summary.plan.roles.node;
      return summary.plan.roles.generations;
    };
    const removedListFor = (entry: RuntimeGcEntry): string[] => {
      if (entry.kind === 'build') return summary.removed.builds;
      if (entry.kind === 'deps') return summary.removed.deps;
      if (entry.kind === 'node') return summary.removed.nodes;
      if (entry.kind === 'tmp') return summary.removed.temps;
      if (entry.kind === 'lock') return summary.removed.locks;
      if (entry.kind === 'role') return entry.role ? summary.removed.roles[entry.role] : [];
      if (entry.kind === 'roleDeps') return summary.removed.roles.deps;
      if (entry.kind === 'roleNode') return summary.removed.roles.node;
      return summary.removed.roles.generations;
    };
    const removeEntry = async (entry: RuntimeGcEntry, targetPath: string): Promise<boolean> => {
      addOnce(addPlanned(entry), entry.name);
      if (dryRun) {
        entry.action = 'remove';
        return true;
      }
      const size = await measureTreeSize(targetPath);
      let removed = false;
      let failureReason = 'error';
      let failureCode: string | undefined;
      try {
        const result = await host.fs.removeTree(targetPath);
        removed = result.ok;
        if (!result.ok) {
          failureReason = result.reason ?? 'error';
          failureCode = result.code;
        }
      } catch (error) {
        removed = false;
        failureReason = 'error';
        failureCode = errorCodeOf(error) ?? 'error';
      }
      if (removed) {
        entry.action = 'removed';
        addOnce(removedListFor(entry), entry.name);
        summary.freedBytes += size;
        return true;
      }
      entry.action = 'deferred';
      const reason = failureReason === 'busy' ? 'busy' : (failureCode ?? failureReason);
      entry.reasons.push(reason);
      if (entry.kind === 'role') {
        log('runtime_gc_entry_failed', {
          kind: entry.kind,
          name: entry.name,
          role: entry.role,
          reason,
          result: 'deferred',
        });
      } else if (entry.kind === 'generation') {
        log('runtime_gc_entry_failed', {
          kind: entry.kind,
          name: entry.name,
          role: 'runner',
          generation: entry.generation,
          reason,
          result: 'deferred',
        });
      } else {
        log('runtime_gc_entry_failed', { kind: entry.kind, name: entry.name, reason, result: 'deferred' });
      }
      return false;
    };

    const dropBuildPlan = (name: string): void => {
      summary.plan.builds = summary.plan.builds.filter((item) => item !== name);
    };

    // ---- Re-verify and delete generations ----
    let snapshotLost = false;
    for (const candidate of generationRemoveCandidates) {
      const entry = generationEntries.get(candidate.generation);
      if (!entry) continue;
      if (!dryRun) {
        if (snapshotLost) {
          entry.action = 'skipped';
          entry.reasons.push('snapshot_unavailable');
          continue;
        }
        const freshSnapshot = await host.snapshot().catch(() => null);
        if (!freshSnapshot) {
          snapshotLost = true;
          entry.action = 'skipped';
          entry.reasons.push('snapshot_unavailable');
          continue;
        }
        const freshShape = await readSupervisorShape(home, host);
        const freshAnalysis = await analyzeSupervisorShape(
          freshShape,
          { anchorsByName: buildEntriesByName, rolesByRel },
          runtimeRoot,
          rootReal,
          home,
        );
        const freshReasons: string[] = [];
        if (freshAnalysis.status !== 'valid') {
          freshReasons.push('runtime_instance_unverified');
          noteRuntimeUnverified();
        } else {
          const freshRecord = freshAnalysis.runners.find((item) => item.generation === candidate.generation);
          if (!freshRecord) freshReasons.push('runner_unregistered');
          else if (isLiveRunnerRecord(freshRecord)) freshReasons.push(liveRunnerReason(freshRecord));
          else {
            const dirStats = await lstatOrNull(candidate.dir).catch(() => null);
            if (!dirStats) {
              entry.action = 'skipped';
              entry.reasons.push('missing');
              continue;
            }
            const reasons = await generationProtectionReasons(
              candidate.dir,
              dirStats.mtimeMs,
              candidate.generation,
              freshAnalysis.activeExports,
              freshAnalysis.activeExportsUnknown,
              graceMs,
              now(),
              protectionContextFor(freshRecord),
            );
            for (const reason of reasons) addUniqueReason(freshReasons, reason);
          }
        }
        if (freshReasons.length > 0) {
          entry.action = 'protected';
          entry.reasons = freshReasons;
          continue;
        }
      }
      await removeEntry(entry, candidate.dir);
    }
    if (snapshotLost) emitSkippedReason('snapshot_unavailable');
    // Deferred or protected generations keep their runner role directories.
    for (const record of analysis.runners) {
      if (isLiveRunnerRecord(record)) continue;
      const genEntry = generationEntries.get(record.generation);
      if (!genEntry) continue;
      const removedGeneration = dryRun
        ? summary.plan.roles.generations.includes(genEntry.name)
        : summary.removed.roles.generations.includes(genEntry.name);
      if (removedGeneration) continue;
      for (const rel of record.matchedRunnerRels) addRoleReasons(rel, ['runner_generation']);
    }

    // ---- Re-verify and delete anchors ----
    for (const candidate of anchorRemoveCandidates) {
      const entry = buildEntries.get(candidate.name);
      if (!entry) continue;
      if (!dryRun) {
        if (snapshotLost) {
          entry.action = 'skipped';
          entry.reasons.push('snapshot_unavailable');
          dropBuildPlan(candidate.name);
          continue;
        }
        const freshSnapshot = await host.snapshot().catch(() => null);
        if (!freshSnapshot) {
          snapshotLost = true;
          entry.action = 'skipped';
          entry.reasons.push('snapshot_unavailable');
          dropBuildPlan(candidate.name);
          continue;
        }
        const freshReasons: string[] = [];
        const freshUpgrade = await readUpgradeRefs(home, host);
        if (!freshUpgrade.valid) freshReasons.push('upgrade_state_invalid');
        for (const ref of freshUpgrade.refs) {
          if (ref.leaf === candidate.name) freshReasons.push(ref.reason);
        }
        const freshCurrent = await resolveStableLink(path.join(runtimeRoot, 'current'));
        const freshBuildCanonical = await canonicalPathFor(candidate.dir);
        if (freshCurrent.status === 'other') freshReasons.push('current_link_changed');
        if (freshCurrent.status === 'link' && freshCurrent.target) {
          if (freshCurrent.target === freshBuildCanonical) freshReasons.push('current_link');
          else {
            const relative = path.relative(rootReal, freshCurrent.target);
            const leaf =
              relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative.split(path.sep)[0] : null;
            if (leaf === candidate.name) freshReasons.push('current_link');
          }
        }
        if (graceMs > 0) {
          const dirStats = await lstatOrNull(candidate.dir).catch(() => null);
          const markerStats = await lstatOrNull(path.join(candidate.dir, RUNTIME_MARKER_FILE)).catch(() => null);
          const releaseStats = await lstatOrNull(path.join(candidate.dir, RELEASE_MARKER_FILE)).catch(() => null);
          const mtimeMs = Math.max(dirStats?.mtimeMs ?? 0, markerStats?.mtimeMs ?? 0, releaseStats?.mtimeMs ?? 0);
          if (now() - mtimeMs < graceMs) freshReasons.push('grace');
        }
        const freshCommands = snapshotCommands(freshSnapshot);
        if (commandReferences(`${candidate.name}/server/src/index.ts`, freshCommands)) {
          freshReasons.push('process_reference');
        }
        try {
          const lockText = await readFile(
            path.join(runtimeRoot, RUNTIME_GC_LOCK_DIR, `build-${candidate.name}.lock`),
            'utf8',
          );
          const copyLock = parseLockOwner(lockText);
          if (copyLock) {
            const status = snapshotOwnerStatus(copyLock, freshSnapshot);
            if (status === 'live' || status === 'unverifiable') freshReasons.push('copy_in_progress');
          }
        } catch {
          /* no build lock */
        }
        const freshInstanceScan = await readRuntimeInstance(options.paths, host);
        const freshInstanceProtection = computeRuntimeInstanceProtection(
          freshInstanceScan,
          freshSnapshot,
          builds,
          rootVariants,
          caseFold,
        );
        if (freshInstanceProtection.unverified) {
          freshReasons.push('runtime_instance_unverified');
          noteRuntimeUnverified();
        } else if (freshInstanceProtection.buildNames.includes(candidate.name)) {
          freshReasons.push('runtime_instance_running');
        }
        if (candidate.releaseManifest) {
          const freshShape = await readSupervisorShape(home, host);
          const freshAnalysis = await analyzeSupervisorShape(
            freshShape,
            { anchorsByName: buildEntriesByName, rolesByRel },
            runtimeRoot,
            rootReal,
            home,
          );
          if (freshAnalysis.status !== 'valid') {
            freshReasons.push('runtime_instance_unverified');
            noteRuntimeUnverified();
          } else {
            for (const reason of freshAnalysis.anchorReasons.get(candidate.name) ?? []) freshReasons.push(reason);
          }
        }
        if (freshReasons.length > 0) {
          entry.action = 'protected';
          entry.reasons = [...new Set(freshReasons)];
          dropBuildPlan(candidate.name);
          continue;
        }
      }
      await removeEntry(entry, candidate.dir);
    }
    if (snapshotLost) {
      if (!summary.skippedReasons.includes('snapshot_unavailable')) emitSkippedReason('snapshot_unavailable');
    }

    // ---- Remaining anchors keep their manifest role directories ----
    const buildSurvives = (name: string): boolean =>
      dryRun ? !summary.plan.builds.includes(name) : !summary.removed.builds.includes(name);
    for (const build of builds) {
      if (!build.verified || !build.releaseManifest) continue;
      if (!buildSurvives(build.name)) continue;
      const buildEntry = buildEntries.get(build.name);
      if (!buildEntry) continue;
      const reasons = [...buildEntry.reasons];
      if (buildEntry.action !== 'protected' && !reasons.includes('anchor_retained')) reasons.push('anchor_retained');
      const manifest = build.releaseManifest;
      for (const rel of [manifest.dirs.api, manifest.dirs.web, manifest.dirs.runner]) {
        if (rel) addRoleReasons(rel, reasons);
      }
    }

    // ---- Re-verify and delete role directories ----
    let currentSupervisorValid = analysis.status === 'valid';
    const freshContextRolesByRel = rolesByRel;
    for (const candidate of roleRemoveCandidates) {
      const entry = roleEntriesByRel.get(candidate.relName);
      if (!entry || entry.action !== 'remove') continue;
      if (!dryRun) {
        if (snapshotLost) {
          entry.action = 'skipped';
          entry.reasons.push('snapshot_unavailable');
          continue;
        }
        const freshSnapshot = await host.snapshot().catch(() => null);
        if (!freshSnapshot) {
          snapshotLost = true;
          entry.action = 'skipped';
          entry.reasons.push('snapshot_unavailable');
          continue;
        }
        const freshReasons: string[] = [];
        const freshUpgrade = await readUpgradeRefs(home, host);
        if (!freshUpgrade.valid) {
          freshReasons.push('upgrade_state_invalid');
          emitSkippedReason('upgrade_state_invalid');
        } else {
          for (const ref of freshUpgrade.refs) {
            const targetBuild = buildEntriesByName.get(ref.leaf);
            if (!targetBuild || !targetBuild.verified) {
              freshReasons.push(ref.reason);
              continue;
            }
            if (!targetBuild.releaseManifest) continue;
            let dirs: Array<string | null> = [
              targetBuild.releaseManifest.dirs.api,
              targetBuild.releaseManifest.dirs.web,
              targetBuild.releaseManifest.dirs.runner,
            ];
            const freshManifestRead = await readJsonFileAsync(path.join(runtimeRoot, ref.leaf, RELEASE_MARKER_FILE));
            if (freshManifestRead.exists && !freshManifestRead.unreadable && !freshManifestRead.invalidJson) {
              const parsed = parseReleaseManifest(freshManifestRead.value, { expectedDirName: ref.leaf });
              if (parsed) dirs = [parsed.dirs.api, parsed.dirs.web, parsed.dirs.runner];
              else freshReasons.push(ref.reason);
            }
            if (dirs.includes(candidate.relName)) freshReasons.push(ref.reason);
          }
        }
        const freshCurrent = await resolveStableLink(path.join(runtimeRoot, 'current'));
        if (freshCurrent.status === 'other') freshReasons.push('current_link_changed');
        if (freshCurrent.status === 'link' && freshCurrent.target) {
          const freshCommands = snapshotCommands(freshSnapshot);
          let matchedAnchor: AnchorCandidate | null = null;
          for (const build of builds) {
            const canonical = await canonicalPathFor(build.dir);
            if (canonical === freshCurrent.target) {
              matchedAnchor = build;
              break;
            }
          }
          if (!matchedAnchor) {
            const relative = path.relative(rootReal, freshCurrent.target);
            const leaf =
              relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative.split(path.sep)[0] : null;
            if (leaf) matchedAnchor = buildEntriesByName.get(leaf) ?? null;
          }
          if (matchedAnchor?.releaseManifest) {
            const dirs = [
              matchedAnchor.releaseManifest.dirs.api,
              matchedAnchor.releaseManifest.dirs.web,
              matchedAnchor.releaseManifest.dirs.runner,
            ];
            if (dirs.includes(candidate.relName)) freshReasons.push('current_link');
          } else if (!matchedAnchor) {
            const insideRuntime =
              freshCurrent.target.startsWith(`${path.resolve(runtimeRoot)}${path.sep}`) ||
              freshCurrent.target.startsWith(`${rootReal}${path.sep}`);
            if (insideRuntime) freshReasons.push('current_link_changed');
          }
          void freshCommands;
        }
        if (graceMs > 0) {
          const dirStats = await lstatOrNull(candidate.dir).catch(() => null);
          const markerStats = await lstatOrNull(path.join(candidate.dir, RUNTIME_MARKER_FILE)).catch(() => null);
          const mtimeMs = Math.max(dirStats?.mtimeMs ?? 0, markerStats?.mtimeMs ?? 0);
          if (now() - mtimeMs < graceMs) freshReasons.push('grace');
        }
        const prefix = roleCandidateLockPrefix(candidate);
        if (prefix && (await hasFreshLiveRoleLock(runtimeRoot, host, freshSnapshot, [prefix]))) {
          freshReasons.push('copy_in_progress');
        }
        const freshCommands = snapshotCommands(freshSnapshot);
        if (commandReferencesList([`${candidate.relName}/`])) freshReasons.push('process_reference');
        const freshShape = await readSupervisorShape(home, host);
        const freshAnalysis = await analyzeSupervisorShape(
          freshShape,
          { anchorsByName: buildEntriesByName, rolesByRel: freshContextRolesByRel },
          runtimeRoot,
          rootReal,
          home,
        );
        currentSupervisorValid = freshAnalysis.status === 'valid';
        if (freshAnalysis.status !== 'valid') {
          freshReasons.push('runtime_instance_unverified');
          noteRuntimeUnverified();
        } else {
          for (const reason of freshAnalysis.roleReasons.get(candidate.relName) ?? []) freshReasons.push(reason);
          for (const record of freshAnalysis.runners) {
            if (!record.matchedRunnerRels.includes(candidate.relName)) continue;
            if (isLiveRunnerRecord(record)) {
              freshReasons.push(liveRunnerReason(record));
            } else {
              const genDir = path.join(home, 'runner', String(record.generation));
              const genStats = await lstatOrNull(genDir).catch(() => null);
              if (genStats) freshReasons.push('runner_generation');
            }
          }
        }
        void freshCommands;
        if (freshReasons.length > 0) {
          entry.action = 'protected';
          entry.reasons = [...new Set(freshReasons)];
          continue;
        }
      }
      await removeEntry(entry, candidate.dir);
    }
    if (snapshotLost) {
      if (!summary.skippedReasons.includes('snapshot_unavailable')) emitSkippedReason('snapshot_unavailable');
    }

    const roleSurvives = (candidate: RoleCandidate): boolean => {
      const entry = roleEntriesByRel.get(candidate.relName);
      if (!entry) return true;
      if (dryRun) return !summary.plan.roles[candidate.role].includes(candidate.relName);
      return !summary.removed.roles[candidate.role].includes(candidate.relName);
    };
    const remainingBuilds = builds.filter((build) => buildSurvives(build.name));

    // ---- Roles deps/node namespaces ----
    const retainRoleDeps = new Set<string>();
    const retainRoleNodes = new Set<string>();
    for (const build of remainingBuilds) {
      if (!build.verified || !build.releaseManifest) continue;
      retainRoleDeps.add(build.releaseManifest.depsKey);
      retainRoleNodes.add(build.releaseManifest.nodeKey);
    }
    for (const candidate of roles) {
      if (!candidate.verified || !candidate.marker) continue;
      if (!roleSurvives(candidate)) continue;
      if (candidate.marker.role === 'api' || candidate.marker.role === 'runner') {
        retainRoleDeps.add(candidate.marker.depsKey);
        retainRoleNodes.add(candidate.marker.nodeKey);
      }
    }

    const freshSnapshotForRoleDeps = snapshotLost ? null : await host.snapshot().catch(() => null);
    if (!freshSnapshotForRoleDeps && !snapshotLost) {
      snapshotLost = true;
      emitSkippedReason('snapshot_unavailable');
    }
    const skipRoleDepsNode = unverifiedPresent || supervisorUnverified || snapshotLost;

    const refreshRoleReferences = async (
      kind: 'deps' | 'node',
      key: string,
      candidateDir: string,
    ): Promise<string[]> => {
      const reasons: string[] = [];
      const freshUpgrade = await readUpgradeRefs(home, host);
      if (!freshUpgrade.valid) {
        reasons.push('upgrade_state_invalid');
        emitSkippedReason('upgrade_state_invalid');
        return reasons;
      }
      const manifestMatches = (manifest: ReleaseManifest): boolean =>
        kind === 'deps' ? manifest.depsKey === key : manifest.nodeKey === key;
      for (const ref of freshUpgrade.refs) {
        const targetBuild = buildEntriesByName.get(ref.leaf);
        if (targetBuild?.releaseManifest && manifestMatches(targetBuild.releaseManifest)) {
          reasons.push(ref.reason);
          continue;
        }
        const read = await readJsonFileAsync(path.join(runtimeRoot, ref.leaf, RELEASE_MARKER_FILE));
        if (read.exists && !read.unreadable && !read.invalidJson) {
          const parsed = parseReleaseManifest(read.value, { expectedDirName: ref.leaf });
          if (parsed && manifestMatches(parsed)) reasons.push(ref.reason);
        } else if (!targetBuild || !targetBuild.verified) {
          reasons.push(ref.reason);
        }
      }
      const freshShape = await readSupervisorShape(home, host);
      const freshAnalysis = await analyzeSupervisorShape(
        freshShape,
        { anchorsByName: buildEntriesByName, rolesByRel },
        runtimeRoot,
        rootReal,
        home,
      );
      if (freshAnalysis.status !== 'valid') {
        reasons.push('runtime_instance_unverified');
        noteRuntimeUnverified();
      } else {
        for (const leaf of freshAnalysis.anchorReasons.keys()) {
          const build = buildEntriesByName.get(leaf);
          if (build?.releaseManifest && manifestMatches(build.releaseManifest)) reasons.push('referenced');
        }
        for (const record of freshAnalysis.runners) {
          if (!isLiveRunnerRecord(record)) continue;
          const genDir = path.join(home, 'runner', String(record.generation));
          const genStats = await lstatOrNull(genDir).catch(() => null);
          if (!genStats) continue;
          for (const rel of record.matchedRunnerRels) {
            const role = rolesByRel.get(rel);
            if (!role?.marker || role.marker.role === 'web') continue;
            if (kind === 'deps' ? role.marker.depsKey === key : role.marker.nodeKey === key)
              reasons.push('runner_generation');
          }
        }
      }
      // Fresh scan of role markers: a role directory appearing mid-round may
      // reference this deps/node key.
      for (const role of ROLE_DIRS) {
        if (role === 'web') continue;
        const roleRootDir = path.join(runtimeRoot, role);
        const names = await readdir(roleRootDir).catch(() => [] as string[]);
        for (const name of names) {
          if (name.startsWith('.tmp-') || !parseRoleDirNameShape(role, name)) continue;
          const markerRead = await readJsonFileAsync(path.join(roleRootDir, name, RUNTIME_MARKER_FILE));
          if (!markerRead.exists || markerRead.unreadable || markerRead.invalidJson) continue;
          const marker = parseRoleMarker(markerRead.value, role);
          if (!marker) continue;
          if (kind === 'deps' ? marker.depsKey === key : marker.nodeKey === key) reasons.push('referenced');
        }
      }
      void candidateDir;
      return [...new Set(reasons)];
    };

    const roleDepsEntries = new Map<string, RuntimeGcEntry>();
    for (const candidate of roleDepsCandidates) {
      const entry: RuntimeGcEntry = { kind: 'roleDeps', name: candidate.relName, action: 'skipped', reasons: [] };
      roleDepsEntries.set(candidate.key, entry);
      summary.entries.push(entry);
      if (!candidate.verified) {
        entry.reasons.push('unverified', candidate.detail ?? 'invalid');
        continue;
      }
      if (skipRoleDepsNode) {
        if (supervisorUnverified) entry.reasons.push('runtime_instance_unverified');
        if (upgradeInvalid) entry.reasons.push('upgrade_state_invalid');
        entry.reasons.push(unverifiedPresent ? 'unverified_present' : 'snapshot_unavailable');
        continue;
      }
      const reasons: string[] = [];
      if (retainRoleDeps.has(candidate.key)) reasons.push('referenced');
      if (graceMs > 0 && now() - candidate.mtimeMs < graceMs) reasons.push('grace');
      if (liveLockKeys.has(`role-deps-${candidate.key}`)) reasons.push('copy_in_progress');
      if (commandReferencesList([`roles/deps/${candidate.key}`])) reasons.push('process_reference');
      if (reasons.length > 0) {
        entry.action = 'protected';
        entry.reasons = reasons;
      } else {
        entry.action = 'remove';
      }
    }
    const roleNodeEntries = new Map<string, RuntimeGcEntry>();
    for (const candidate of roleNodeCandidates) {
      const entry: RuntimeGcEntry = { kind: 'roleNode', name: candidate.relName, action: 'skipped', reasons: [] };
      roleNodeEntries.set(candidate.key, entry);
      summary.entries.push(entry);
      if (!candidate.verified) {
        entry.reasons.push('unverified', candidate.detail ?? 'invalid');
        continue;
      }
      if (skipRoleDepsNode) {
        if (supervisorUnverified) entry.reasons.push('runtime_instance_unverified');
        if (upgradeInvalid) entry.reasons.push('upgrade_state_invalid');
        entry.reasons.push(unverifiedPresent ? 'unverified_present' : 'snapshot_unavailable');
        continue;
      }
      const reasons: string[] = [];
      if (retainRoleNodes.has(candidate.key)) reasons.push('referenced');
      if (graceMs > 0 && now() - candidate.mtimeMs < graceMs) reasons.push('grace');
      if (liveLockKeys.has(`role-node-${candidate.key}`)) reasons.push('copy_in_progress');
      if (commandReferencesList([`roles/node/${candidate.key}/`])) reasons.push('process_reference');
      if (reasons.length > 0) {
        entry.action = 'protected';
        entry.reasons = reasons;
      } else {
        entry.action = 'remove';
      }
    }

    if (!skipRoleDepsNode) {
      for (const candidate of roleDepsCandidates) {
        const entry = roleDepsEntries.get(candidate.key);
        if (!entry || !candidate.verified || entry.action !== 'remove') continue;
        const dirStats = await lstatOrNull(candidate.dir).catch(() => null);
        const markerStats = await lstatOrNull(path.join(candidate.dir, DEPS_MARKER_FILE)).catch(() => null);
        const mtimeMs = Math.max(dirStats?.mtimeMs ?? 0, markerStats?.mtimeMs ?? 0);
        if (graceMs > 0 && now() - mtimeMs < graceMs) {
          entry.action = 'protected';
          entry.reasons.push('grace');
          continue;
        }
        if (!dryRun) {
          const freshSnapshot = freshSnapshotForRoleDeps;
          if (freshSnapshot) {
            try {
              const lockText = await readFile(
                path.join(runtimeRoot, RUNTIME_GC_LOCK_DIR, `role-deps-${candidate.key}.lock`),
                'utf8',
              );
              const copyLock = parseLockOwner(lockText);
              if (copyLock) {
                const status = snapshotOwnerStatus(copyLock, freshSnapshot);
                if (status === 'live' || status === 'unverifiable') {
                  entry.action = 'protected';
                  entry.reasons.push('copy_in_progress');
                  continue;
                }
              }
            } catch {
              /* no role deps lock */
            }
          }
          const freshReasons = await refreshRoleReferences('deps', candidate.key, candidate.dir);
          if (freshReasons.length > 0) {
            entry.action = 'protected';
            entry.reasons = freshReasons;
            continue;
          }
        }
        await removeEntry(entry, candidate.dir);
      }
      for (const candidate of roleNodeCandidates) {
        const entry = roleNodeEntries.get(candidate.key);
        if (!entry || !candidate.verified || entry.action !== 'remove') continue;
        const dirStats = await lstatOrNull(candidate.dir).catch(() => null);
        const markerStats = await lstatOrNull(path.join(candidate.dir, NODE_MARKER_FILE)).catch(() => null);
        const mtimeMs = Math.max(dirStats?.mtimeMs ?? 0, markerStats?.mtimeMs ?? 0);
        if (graceMs > 0 && now() - mtimeMs < graceMs) {
          entry.action = 'protected';
          entry.reasons.push('grace');
          continue;
        }
        if (!dryRun) {
          const freshSnapshot = freshSnapshotForRoleDeps;
          if (freshSnapshot) {
            try {
              const lockText = await readFile(
                path.join(runtimeRoot, RUNTIME_GC_LOCK_DIR, `role-node-${candidate.key}.lock`),
                'utf8',
              );
              const copyLock = parseLockOwner(lockText);
              if (copyLock) {
                const status = snapshotOwnerStatus(copyLock, freshSnapshot);
                if (status === 'live' || status === 'unverifiable') {
                  entry.action = 'protected';
                  entry.reasons.push('copy_in_progress');
                  continue;
                }
              }
            } catch {
              /* no role node lock */
            }
          }
          const freshReasons = await refreshRoleReferences('node', candidate.key, candidate.dir);
          if (freshReasons.length > 0) {
            entry.action = 'protected';
            entry.reasons = freshReasons;
            continue;
          }
        }
        await removeEntry(entry, candidate.dir);
      }
    }

    // ---- Legacy top-level deps/node (only anchor/legacy/stable links reference them) ----
    const retainLegacyDeps = new Set<string>();
    const retainLegacyNodes = new Set<string>();
    for (const build of remainingBuilds) {
      if (!build.verified || !build.marker) continue;
      retainLegacyDeps.add(build.marker.depsKey);
      if (build.marker.nodeKey) retainLegacyNodes.add(build.marker.nodeKey);
    }
    if (currentBuildName) {
      const currentBuild = buildEntriesByName.get(currentBuildName);
      if (currentBuild?.marker) {
        retainLegacyDeps.add(currentBuild.marker.depsKey);
        if (currentBuild.marker.nodeKey) retainLegacyNodes.add(currentBuild.marker.nodeKey);
      }
    }
    if (nodeCurrentKey) retainLegacyNodes.add(nodeCurrentKey);

    const legacySnapshot = snapshotLost ? null : await host.snapshot().catch(() => null);
    if (!legacySnapshot && !snapshotLost) {
      snapshotLost = true;
      emitSkippedReason('snapshot_unavailable');
    }
    const skipLegacyDepsNode = legacyUnverified || upgradeInvalid || snapshotLost;
    const legacyDepsEntries = new Map<string, RuntimeGcEntry>();
    for (const candidate of legacyDepsCandidates) {
      const entry: RuntimeGcEntry = { kind: 'deps', name: candidate.relName, action: 'skipped', reasons: [] };
      legacyDepsEntries.set(candidate.key, entry);
      summary.entries.push(entry);
      if (!candidate.verified) {
        entry.reasons.push('unverified', candidate.detail ?? 'invalid');
        continue;
      }
      if (skipLegacyDepsNode) {
        entry.reasons.push(unverifiedPresent ? 'unverified_present' : 'snapshot_unavailable');
        continue;
      }
      const reasons: string[] = [];
      if (retainLegacyDeps.has(candidate.key)) reasons.push('referenced');
      if (graceMs > 0 && now() - candidate.mtimeMs < graceMs) reasons.push('grace');
      if (liveLockKeys.has(`deps-${candidate.key}`)) reasons.push('copy_in_progress');
      if (legacySnapshot && commandReferences(`deps/${candidate.key}`, snapshotCommands(legacySnapshot))) {
        reasons.push('process_reference');
      }
      if (reasons.length > 0) {
        entry.action = 'protected';
        entry.reasons = reasons;
      } else {
        entry.action = 'remove';
      }
    }
    const legacyNodeEntries = new Map<string, RuntimeGcEntry>();
    for (const candidate of legacyNodeCandidates) {
      const entry: RuntimeGcEntry = { kind: 'node', name: candidate.relName, action: 'skipped', reasons: [] };
      legacyNodeEntries.set(candidate.key, entry);
      summary.entries.push(entry);
      if (!candidate.verified) {
        entry.reasons.push('unverified', candidate.detail ?? 'invalid');
        continue;
      }
      if (skipLegacyDepsNode) {
        entry.reasons.push(unverifiedPresent ? 'unverified_present' : 'snapshot_unavailable');
        continue;
      }
      const reasons: string[] = [];
      if (retainLegacyNodes.has(candidate.key)) reasons.push('referenced');
      if (nodeCurrentKey === candidate.key) reasons.push('node_current_link');
      if (graceMs > 0 && now() - candidate.mtimeMs < graceMs) reasons.push('grace');
      if (liveLockKeys.has(`node-${candidate.key}`)) reasons.push('copy_in_progress');
      const binaryRel = candidate.marker ? nodeBinaryPath(candidate.marker.platform) : 'bin/node';
      if (legacySnapshot && commandReferences(`node/${candidate.key}/${binaryRel}`, snapshotCommands(legacySnapshot))) {
        reasons.push('process_reference');
      }
      if (reasons.length > 0) {
        entry.action = 'protected';
        entry.reasons = reasons;
      } else {
        entry.action = 'remove';
      }
    }
    const refreshLegacyReferences = async (kind: 'deps' | 'node', key: string): Promise<string[]> => {
      const reasons: string[] = [];
      const matchesMarker = (marker: { depsKey: string; nodeKey?: string } | null | undefined): boolean => {
        if (!marker) return false;
        return kind === 'deps' ? marker.depsKey === key : marker.nodeKey === key;
      };
      const anchorMatches = async (leaf: string): Promise<boolean> => {
        const markerRead = await readJsonFileAsync(path.join(runtimeRoot, leaf, RUNTIME_MARKER_FILE));
        if (markerRead.exists && !markerRead.unreadable && !markerRead.invalidJson) {
          const marker = parseRuntimeMarker(markerRead.value);
          if (marker && isLegacyRuntimeMarker(marker) && matchesMarker(marker)) return true;
        }
        return false;
      };

      const freshUpgrade = await readUpgradeRefs(home, host);
      if (!freshUpgrade.valid) {
        reasons.push('upgrade_state_invalid');
        emitSkippedReason('upgrade_state_invalid');
        return reasons;
      }
      for (const ref of freshUpgrade.refs) {
        if (await anchorMatches(ref.leaf)) {
          reasons.push(ref.reason);
          continue;
        }
        const target = buildEntriesByName.get(ref.leaf);
        if (!target || !target.verified) reasons.push(ref.reason);
      }

      const freshShape = await readSupervisorShape(home, host);
      const freshAnalysis = await analyzeSupervisorShape(
        freshShape,
        { anchorsByName: buildEntriesByName, rolesByRel },
        runtimeRoot,
        rootReal,
        home,
      );
      if (freshAnalysis.status !== 'valid') {
        reasons.push('runtime_instance_unverified');
        noteRuntimeUnverified();
      } else {
        for (const leaf of freshAnalysis.anchorReasons.keys()) {
          if (await anchorMatches(leaf)) reasons.push('referenced');
        }
      }

      const freshCurrent = await resolveStableLink(path.join(runtimeRoot, 'current'));
      if (freshCurrent.status === 'other') {
        reasons.push('current_link_changed');
      } else if (freshCurrent.status === 'link' && freshCurrent.target) {
        const relative = path.relative(rootReal, freshCurrent.target);
        const leaf =
          relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative.split(path.sep)[0] : null;
        if (leaf && parseBuildDirName(leaf) && (await anchorMatches(leaf))) reasons.push('current_link');
      }
      if (kind === 'node') {
        const freshNodeCurrent = await resolveStableLink(path.join(runtimeRoot, 'node', 'current'));
        const nodeReal = await canonicalPathFor(path.join(runtimeRoot, 'node'));
        if (freshNodeCurrent.status === 'other') {
          reasons.push('current_link_changed');
        } else if (freshNodeCurrent.status === 'link' && freshNodeCurrent.target) {
          const relative = path.relative(nodeReal, freshNodeCurrent.target);
          if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
            const leaf = relative.split(path.sep)[0] ?? null;
            if (leaf === key) reasons.push('node_current_link');
          }
        }
      }

      // A new anchor directory published mid-round may reference this key even
      // before it shows up in upgrade.json or supervisor.json.
      const rootNames = await readdir(host.fs.fsPath(runtimeRoot)).catch(() => [] as string[]);
      const freshMatches = new Set<string>();
      for (const name of rootNames) {
        if (name.startsWith('.tmp-') || !parseBuildDirName(name)) continue;
        if (await anchorMatches(name)) freshMatches.add(name);
      }
      if (freshMatches.size > 0) reasons.push('referenced');
      return [...new Set(reasons)];
    };

    if (!skipLegacyDepsNode) {
      for (const candidate of legacyDepsCandidates) {
        const entry = legacyDepsEntries.get(candidate.key);
        if (!entry || !candidate.verified || entry.action !== 'remove') continue;
        const dirStats = await lstatOrNull(candidate.dir).catch(() => null);
        const markerStats = await lstatOrNull(path.join(candidate.dir, DEPS_MARKER_FILE)).catch(() => null);
        const mtimeMs = Math.max(dirStats?.mtimeMs ?? 0, markerStats?.mtimeMs ?? 0);
        if (graceMs > 0 && now() - mtimeMs < graceMs) {
          entry.action = 'protected';
          entry.reasons.push('grace');
          continue;
        }
        try {
          const lockText = await readFile(
            path.join(runtimeRoot, RUNTIME_GC_LOCK_DIR, `deps-${candidate.key}.lock`),
            'utf8',
          );
          const copyLock = parseLockOwner(lockText);
          if (copyLock && legacySnapshot) {
            const status = snapshotOwnerStatus(copyLock, legacySnapshot);
            if (status === 'live' || status === 'unverifiable') {
              entry.action = 'protected';
              entry.reasons.push('copy_in_progress');
              continue;
            }
          }
        } catch {
          /* no deps lock */
        }
        if (!dryRun) {
          const freshReasons = await refreshLegacyReferences('deps', candidate.key);
          if (freshReasons.length > 0) {
            entry.action = 'protected';
            entry.reasons = freshReasons;
            continue;
          }
        }
        await removeEntry(entry, candidate.dir);
      }
      for (const candidate of legacyNodeCandidates) {
        const entry = legacyNodeEntries.get(candidate.key);
        if (!entry || !candidate.verified || entry.action !== 'remove') continue;
        const dirStats = await lstatOrNull(candidate.dir).catch(() => null);
        const markerStats = await lstatOrNull(path.join(candidate.dir, NODE_MARKER_FILE)).catch(() => null);
        const mtimeMs = Math.max(dirStats?.mtimeMs ?? 0, markerStats?.mtimeMs ?? 0);
        if (graceMs > 0 && now() - mtimeMs < graceMs) {
          entry.action = 'protected';
          entry.reasons.push('grace');
          continue;
        }
        try {
          const lockText = await readFile(
            path.join(runtimeRoot, RUNTIME_GC_LOCK_DIR, `node-${candidate.key}.lock`),
            'utf8',
          );
          const copyLock = parseLockOwner(lockText);
          if (copyLock && legacySnapshot) {
            const status = snapshotOwnerStatus(copyLock, legacySnapshot);
            if (status === 'live' || status === 'unverifiable') {
              entry.action = 'protected';
              entry.reasons.push('copy_in_progress');
              continue;
            }
          }
        } catch {
          /* no node lock */
        }
        if (!dryRun) {
          const freshReasons = await refreshLegacyReferences('node', candidate.key);
          if (freshReasons.length > 0) {
            entry.action = 'protected';
            entry.reasons = freshReasons;
            continue;
          }
        }
        await removeEntry(entry, candidate.dir);
      }
    }

    // ---- Temp directories ----
    for (const tmp of tmpCandidates) {
      const entry: RuntimeGcEntry = { kind: 'tmp', name: tmp.relName, action: 'skipped', reasons: [] };
      summary.entries.push(entry);
      if (now() - tmp.mtimeMs <= RUNTIME_GC_TMP_MAX_AGE_MS) {
        entry.reasons.push('recent');
        continue;
      }
      if (tmp.lockKey && liveLockKeys.has(tmp.lockKey)) {
        entry.reasons.push('lock_active');
        continue;
      }
      if (tmp.lockPrefix && [...liveLockKeys].some((key) => key.startsWith(tmp.lockPrefix as string))) {
        entry.reasons.push('lock_active');
        continue;
      }
      if (tmp.pid !== undefined && snapshot.has(tmp.pid)) {
        entry.reasons.push('lock_active');
        continue;
      }
      await removeEntry(entry, tmp.dir);
    }

    // ---- Stale runtime locks ----
    for (const lock of lockCandidates) {
      const entry: RuntimeGcEntry = { kind: 'lock', name: lock.relName, action: 'skipped', reasons: [] };
      summary.entries.push(entry);
      const base = path.basename(lock.file);
      if (base === RUNTIME_GC_LOCK_FILE || base === RUNTIME_OPS_LOCK_FILE) {
        entry.reasons.push('gc_lock');
        continue;
      }
      const status = lockStatusByRelName.get(lock.relName);
      if (status === null || status === undefined) {
        entry.reasons.push('unverifiable');
        continue;
      }
      if (status !== 'stale') {
        entry.reasons.push(status === 'live' ? 'live' : 'unverifiable');
        continue;
      }
      if (now() - lock.mtimeMs <= RUNTIME_GC_STALE_LOCK_AGE_MS) {
        entry.reasons.push('recent');
        continue;
      }
      await removeEntry(entry, lock.file);
    }

    // ---- Other/unknown entries ----
    for (const other of otherEntries) {
      summary.entries.push({
        kind: other.kind,
        name: other.relName,
        action: 'skipped',
        reasons: [other.reason],
      });
    }

    summary.plan.builds = [...new Set(summary.plan.builds)];
    summary.plan.deps = [...new Set(summary.plan.deps)];
    summary.plan.nodes = [...new Set(summary.plan.nodes)];
    summary.plan.temps = [...new Set(summary.plan.temps)];
    summary.plan.locks = [...new Set(summary.plan.locks)];
    for (const key of ['api', 'web', 'runner', 'deps', 'node', 'generations'] as const) {
      summary.plan.roles[key] = [...new Set(summary.plan.roles[key])];
    }

    const roleCounts = emptyRoleActionCounts();
    for (const entry of summary.entries) {
      let bucket: keyof RuntimeGcRoleCounts | null = null;
      if (entry.kind === 'role') bucket = entry.role ?? null;
      else if (entry.kind === 'roleDeps') bucket = 'deps';
      else if (entry.kind === 'roleNode') bucket = 'node';
      else if (entry.kind === 'generation') bucket = 'generations';
      if (!bucket) continue;
      if (entry.action === 'removed') roleCounts.removed[bucket] += 1;
    }
    if (!dryRun) {
      log('runtime_gc_completed', {
        trigger: options.trigger,
        removedBuilds: summary.removed.builds.length,
        removedDeps: summary.removed.deps.length,
        removedNodes: summary.removed.nodes.length,
        removedTemps: summary.removed.temps.length,
        removedLocks: summary.removed.locks.length,
        freedBytes: summary.freedBytes,
        skipped: summary.entries.filter((entry) => entry.action === 'skipped').length,
        durationMs: now() - startedAt,
        roleLayout: true,
        removedApiRoles: roleCounts.removed.api,
        removedWebRoles: roleCounts.removed.web,
        removedRunnerRoles: roleCounts.removed.runner,
        removedRoleDeps: roleCounts.removed.deps,
        removedRoleNodes: roleCounts.removed.node,
        removedGenerations: roleCounts.removed.generations,
      });
    }
    void currentSupervisorValid;
    return finish();
  } finally {
    releaseLocks();
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyStr(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isPosIntValue(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function isNonNegIntValue(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function addReasonToMap(map: Map<string, string[]>, key: string, reason: string): void {
  const list = map.get(key) ?? [];
  if (!list.includes(reason)) list.push(reason);
  map.set(key, list);
}

function addUniqueReason(list: string[], reason: string): void {
  if (!list.includes(reason)) list.push(reason);
}

function gcRelativeSegments(value: unknown): string[] | null {
  if (!nonEmptyStr(value)) return null;
  if (value.includes('\\') || value.includes('\0') || path.isAbsolute(value) || /^[A-Za-z]:/.test(value)) return null;
  const segments = value.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..' || !SAFE_SEGMENT_PATTERN.test(segment)) return null;
  }
  return segments;
}

function parseAnchorSegmentsGc(
  anchorSeg: string,
  buildId: string,
  releaseBuildKey: string,
): { prefix: string; platform: string; arch: string } | null {
  const safeId = safeBuildId(buildId);
  const prefix = `${safeId}-`;
  const suffix = `-${releaseBuildKey}`;
  if (!anchorSeg.startsWith(prefix) || !anchorSeg.endsWith(suffix)) return null;
  const middle = anchorSeg.slice(prefix.length, anchorSeg.length - suffix.length);
  const parts = middle.split('-');
  if (parts.length !== 2) return null;
  const [platform, arch] = parts;
  if (!platform || !arch || !/^[A-Za-z0-9_]+$/.test(platform) || !/^[A-Za-z0-9_]+$/.test(arch)) return null;
  return { prefix, platform, arch };
}

/** Mirrors `parseRollbackTarget` from server/src/supervisor/schema.ts (packages cannot import server). */
function parseGcRollbackTarget(raw: unknown): GcRollbackTarget | null {
  if (!isPlainRecord(raw)) return null;
  if (!nonEmptyStr(raw.buildId) || !SAFE_SEGMENT_PATTERN.test(raw.buildId)) return null;
  if (!nonEmptyStr(raw.releaseBuildKey) || !KEY_SEGMENT_PATTERN.test(raw.releaseBuildKey)) return null;
  const anchorSegments = gcRelativeSegments(raw.releaseAnchor);
  if (!anchorSegments) return null;
  let anchorSeg: string;
  if (anchorSegments.length === 2 && anchorSegments[0] === 'runtime') {
    anchorSeg = anchorSegments[1] as string;
  } else if (anchorSegments.length === 1) {
    anchorSeg = anchorSegments[0] as string;
  } else {
    return null;
  }
  const anchorParts = parseAnchorSegmentsGc(anchorSeg, raw.buildId, raw.releaseBuildKey);
  if (!anchorParts) return null;
  const apiSegments = gcRelativeSegments(raw.apiDir);
  const webSegments = gcRelativeSegments(raw.webDir);
  if (!apiSegments || !webSegments) return null;
  let layout: 'role' | 'legacy';
  if (apiSegments.length === 3 && apiSegments[0] === 'runtime' && apiSegments[1] === 'api') {
    const apiSeg = apiSegments[2] as string;
    const expectedPrefix = `${anchorParts.prefix}${anchorParts.platform}-${anchorParts.arch}-`;
    const expectedSuffix = `-${raw.releaseBuildKey}`;
    if (!apiSeg.startsWith(expectedPrefix) || !apiSeg.endsWith(expectedSuffix)) return null;
    const apiBuildKey = apiSeg.slice(expectedPrefix.length, apiSeg.length - expectedSuffix.length);
    if (!apiBuildKey || !KEY_SEGMENT_PATTERN.test(apiBuildKey)) return null;
    layout = 'role';
  } else if (apiSegments.length === 2 && apiSegments[0] === 'runtime' && apiSegments[1] === anchorSeg) {
    layout = 'legacy';
  } else {
    return null;
  }
  if (layout === 'role') {
    if (webSegments.length !== 3 || webSegments[0] !== 'runtime' || webSegments[1] !== 'web') return null;
    const webSeg = webSegments[2] as string;
    if (!KEY_SEGMENT_PATTERN.test(webSeg)) return null;
  } else if (
    !(
      webSegments.length === 4 &&
      webSegments[0] === 'runtime' &&
      webSegments[1] === anchorSeg &&
      webSegments[2] === 'web' &&
      webSegments[3] === 'dist'
    )
  ) {
    return null;
  }
  return {
    releaseAnchorSeg: anchorSeg,
    releaseBuildKey: raw.releaseBuildKey,
    buildId: raw.buildId,
    apiSegments,
    webSegments,
    layout,
  };
}

function parseGcSupervisorShape(raw: unknown): SupervisorShape {
  if (!isPlainRecord(raw)) return { state: 'invalid' };
  if (raw.version !== 1) return { state: 'invalid' };
  if (!isPlainRecord(raw.owner)) return { state: 'invalid' };
  const owner = raw.owner;
  if (!isPosIntValue(owner.pid) || !nonEmptyStr(owner.bootId) || !nonEmptyStr(owner.startedAt)) {
    return { state: 'invalid' };
  }
  if (owner.processStart !== undefined && !nonEmptyStr(owner.processStart)) return { state: 'invalid' };
  if (typeof raw.supervisorBuildKey !== 'string') return { state: 'invalid' };
  if (!isPlainRecord(raw.activeRelease)) return { state: 'invalid' };
  const active = raw.activeRelease;
  if (
    !nonEmptyStr(active.releaseAnchor) ||
    typeof active.releaseBuildKey !== 'string' ||
    typeof active.buildId !== 'string' ||
    typeof active.version !== 'string' ||
    !nonEmptyStr(active.apiDir) ||
    !nonEmptyStr(active.webDir)
  ) {
    return { state: 'invalid' };
  }
  for (const field of ['runtimeBuildKey', 'runtimeBuiltAt', 'runtimePlatform', 'runtimeArch'] as const) {
    if (active[field] !== undefined && !nonEmptyStr(active[field])) return { state: 'invalid' };
  }
  if (
    active.runtimeLauncher !== undefined &&
    active.runtimeLauncher !== 'node' &&
    active.runtimeLauncher !== 'electron'
  ) {
    return { state: 'invalid' };
  }
  let rollbackTarget: GcRollbackTarget | null = null;
  let apiActiveExportsPresent = false;
  let apiActiveExportsRaw: unknown;
  let apiActiveExportsUnknown = false;
  if (raw.api !== null && raw.api !== undefined) {
    if (!isPlainRecord(raw.api)) return { state: 'invalid' };
    const api = raw.api;
    if (!nonEmptyStr(api.apiBootId) || !isPosIntValue(api.pid) || typeof api.buildKey !== 'string') {
      return { state: 'invalid' };
    }
    if (typeof api.state !== 'string' || !API_STATES.has(api.state)) return { state: 'invalid' };
    if (api.socketPath !== undefined && !nonEmptyStr(api.socketPath)) return { state: 'invalid' };
    if (api.startedAt !== undefined && !nonEmptyStr(api.startedAt)) return { state: 'invalid' };
    if (api.processStart !== undefined && !nonEmptyStr(api.processStart)) return { state: 'invalid' };
    if (api.rollbackTarget === undefined) return { state: 'invalid' };
    if (api.rollbackTarget !== null) {
      rollbackTarget = parseGcRollbackTarget(api.rollbackTarget);
      if (!rollbackTarget) return { state: 'invalid' };
    }
    apiActiveExportsPresent = Object.hasOwn(api, 'activeExports') && api.activeExports !== undefined;
    apiActiveExportsRaw = api.activeExports;
    apiActiveExportsUnknown = api.activeExportsUnknown === true;
  }
  if (!Array.isArray(raw.runners)) return { state: 'invalid' };
  if (!isNonNegIntValue(raw.nextGeneration)) return { state: 'invalid' };
  if (!isPlainRecord(raw.writeLease)) return { state: 'invalid' };
  const lease = raw.writeLease;
  if (!isNonNegIntValue(lease.epoch) || typeof lease.state !== 'string' || !LEASE_STATES.has(lease.state)) {
    return { state: 'invalid' };
  }
  if (lease.holder !== null && lease.holder !== undefined) {
    if (!isPlainRecord(lease.holder)) return { state: 'invalid' };
    if (
      !nonEmptyStr(lease.holder.apiBootId) ||
      !isPosIntValue(lease.holder.pid) ||
      typeof lease.holder.buildKey !== 'string'
    ) {
      return { state: 'invalid' };
    }
  }
  if (lease.state === 'held' && (lease.holder === null || lease.holder === undefined)) return { state: 'invalid' };
  if (raw.attempt !== null && raw.attempt !== undefined && !isPlainRecord(raw.attempt)) return { state: 'invalid' };
  if (raw.trial !== null && raw.trial !== undefined && !isPlainRecord(raw.trial)) return { state: 'invalid' };
  if (!isPlainRecord(raw.handoff) || typeof raw.handoff.state !== 'string' || !HANDOFF_STATES.has(raw.handoff.state)) {
    return { state: 'invalid' };
  }
  if (raw.lastRollback !== null && raw.lastRollback !== undefined && !isPlainRecord(raw.lastRollback)) {
    return { state: 'invalid' };
  }
  if (!nonEmptyStr(raw.ipcSocketPath)) return { state: 'invalid' };
  if (raw.apiSocketPath !== null && raw.apiSocketPath !== undefined && typeof raw.apiSocketPath !== 'string') {
    return { state: 'invalid' };
  }
  const topActiveExportsPresent = Object.hasOwn(raw, 'activeExports') && raw.activeExports !== undefined;
  // `activeExportsUnknown` is the P2c conservative flag: top-level wins; a
  // malformed value is treated as unknown (protect every generation) instead
  // of loosening protection. Legacy files without the field keep the old
  // `api.activeExports` fallback semantics.
  const topActiveExportsUnknownRaw = Object.hasOwn(raw, 'activeExportsUnknown') ? raw.activeExportsUnknown : undefined;
  const activeExportsUnknown =
    topActiveExportsUnknownRaw !== undefined ? topActiveExportsUnknownRaw !== false : apiActiveExportsUnknown;
  return {
    state: 'valid',
    ownerPid: owner.pid,
    rollbackTargetNonNull: rollbackTarget !== null,
    activeRelease: {
      releaseAnchor: active.releaseAnchor,
      releaseBuildKey: active.releaseBuildKey,
      buildId: active.buildId,
      version: active.version,
      apiDir: active.apiDir,
      webDir: active.webDir,
    },
    rollbackTarget,
    runners: raw.runners,
    activeExportsPresent: topActiveExportsPresent || apiActiveExportsPresent,
    activeExportsRaw: topActiveExportsPresent ? raw.activeExports : apiActiveExportsRaw,
    activeExportsUnknown,
  };
}

async function readSupervisorShape(home: string, host: HostAdapter): Promise<SupervisorShape> {
  const file = path.join(home, 'runtime', 'supervisor.json');
  let text: string;
  try {
    text = await readFile(host.fs.fsPath(file), 'utf8');
  } catch (error) {
    return errorCodeOf(error) === 'ENOENT' ? { state: 'missing' } : { state: 'invalid' };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { state: 'invalid' };
  }
  return parseGcSupervisorShape(raw);
}

interface GcLockProbe {
  owner: LockOwnerRecord | null;
  mtimeMs: number;
}

async function readGcLockProbe(runtimeRoot: string, host: HostAdapter): Promise<GcLockProbe | null> {
  const file = lockFile(runtimeRoot, RUNTIME_GC_LOCK_FILE);
  let raw: string;
  let mtimeMs: number;
  try {
    raw = await readFile(host.fs.fsPath(file), 'utf8');
    mtimeMs = (await lstat(host.fs.fsPath(file))).mtimeMs;
  } catch (error) {
    if (errorCodeOf(error) === 'ENOENT') return null;
    return { owner: null, mtimeMs: 0 };
  }
  return { owner: parseLockOwner(raw), mtimeMs };
}

async function relativeRuntimeSegments(
  runtimeRoot: string,
  rootReal: string,
  targetPath: string,
): Promise<string[] | null> {
  const targets = [path.resolve(targetPath)];
  const realTarget = await canonicalPathFor(targetPath);
  if (!targets.includes(realTarget)) targets.push(realTarget);
  const roots = [path.resolve(runtimeRoot), rootReal];
  for (const target of targets) {
    for (const root of roots) {
      const rel = path.relative(root, target);
      if (rel === '') return [];
      if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
      const segments = rel.split(path.sep).filter((segment) => segment.length > 0);
      if (segments.length > 0 && segments.every((segment) => segment !== '.' && segment !== '..')) return segments;
    }
  }
  return null;
}

function parseRoleDirNameShape(role: RoleDirName, name: string): boolean {
  if (role === 'web') return KEY_PATTERN.test(name);
  const parts = name.split('-');
  if (role === 'api') {
    if (parts.length < 5) return false;
    const releaseKey = parts[parts.length - 1] as string;
    const apiKey = parts[parts.length - 2] as string;
    const arch = parts[parts.length - 3] as string;
    const platform = parts[parts.length - 4] as string;
    const safeId = parts.slice(0, parts.length - 4).join('-');
    return (
      safeId.length > 0 &&
      BUILD_PLATFORMS.has(platform) &&
      BUILD_ARCHES.has(arch) &&
      KEY_PATTERN.test(apiKey) &&
      KEY_PATTERN.test(releaseKey)
    );
  }
  if (parts.length < 4) return false;
  const runnerKey = parts[parts.length - 1] as string;
  const arch = parts[parts.length - 2] as string;
  const platform = parts[parts.length - 3] as string;
  const safeId = parts.slice(0, parts.length - 3).join('-');
  return safeId.length > 0 && BUILD_PLATFORMS.has(platform) && BUILD_ARCHES.has(arch) && KEY_PATTERN.test(runnerKey);
}

async function checkRoleStructureAndSymlinks(
  role: RoleDirName,
  roleDir: string,
  runtimeRoot: string,
): Promise<string | null> {
  const structural: Array<{ rel: string; kind: 'dir' | 'file' }> =
    role === 'web'
      ? [{ rel: 'index.html', kind: 'file' }]
      : [
          { rel: 'server', kind: 'dir' },
          { rel: 'server/src', kind: 'dir' },
          { rel: 'server/src/roles', kind: 'dir' },
          { rel: `server/src/roles/${role}-main.ts`, kind: 'file' },
        ];
  for (const item of structural) {
    const stats = await lstatOrNull(path.join(roleDir, item.rel));
    if (!stats || stats.isSymbolicLink()) return 'structure_incomplete';
    if (item.kind === 'dir' && !stats.isDirectory()) return 'structure_incomplete';
    if (item.kind === 'file' && !stats.isFile()) return 'structure_incomplete';
  }
  let modules: Stats | null = null;
  if (role !== 'web') {
    modules = await lstatOrNull(path.join(roleDir, 'server', 'node_modules'));
    if (!modules) return 'structure_incomplete';
    if (!modules.isDirectory() && !modules.isSymbolicLink()) return 'structure_incomplete';
  }
  const lexicalRoot = path.resolve(runtimeRoot);
  const realRoot = await canonicalPathFor(lexicalRoot);
  const allowedRoots = [...new Set([lexicalRoot, realRoot])];
  const checkLink = async (linkPath: string): Promise<string | null> => {
    let raw: string;
    try {
      raw = await readlink(linkPath);
    } catch {
      return 'structure_incomplete';
    }
    const resolved = path.resolve(path.dirname(linkPath), raw);
    const realResolved = await canonicalPathFor(resolved);
    if (!isInsideAnyRoot(resolved, allowedRoots) && !isInsideAnyRoot(realResolved, allowedRoots)) {
      return 'symlink_escape';
    }
    return null;
  };
  if (modules?.isSymbolicLink()) {
    const linkProblem = await checkLink(path.join(roleDir, 'server', 'node_modules'));
    if (linkProblem) return linkProblem;
  }
  const queue = [''];
  let visited = 0;
  while (queue.length > 0) {
    const relativeDir = queue.shift() as string;
    const absoluteDir = relativeDir ? path.join(roleDir, relativeDir) : roleDir;
    let names: string[];
    try {
      names = await readdir(absoluteDir);
    } catch {
      return 'structure_incomplete';
    }
    for (const name of names) {
      const relative = relativeDir ? `${relativeDir}/${name}` : name;
      if (relative === 'server/node_modules') continue;
      visited += 1;
      if (visited > 20_000) return 'structure_incomplete';
      const absolute = path.join(absoluteDir, name);
      const stats = await lstatOrNull(absolute);
      if (!stats) return 'structure_incomplete';
      if (stats.isSymbolicLink()) {
        const linkProblem = await checkLink(absolute);
        if (linkProblem) return linkProblem;
      } else if (stats.isDirectory()) {
        queue.push(relative);
      }
    }
  }
  return null;
}

function roleCandidateBuildKey(candidate: RoleCandidate): string | undefined {
  if (!candidate.marker) return undefined;
  if (candidate.marker.role === 'api') return candidate.marker.apiBuildKey;
  if (candidate.marker.role === 'web') return candidate.marker.webBuildKey;
  return candidate.marker.runnerBuildKey;
}

function roleCandidateExpectedLockKey(candidate: RoleCandidate): string | null {
  const marker = candidate.marker;
  if (!marker) return null;
  if (marker.role === 'api') return `role-api-${marker.apiBuildKey}-${marker.releaseBuildKey}`;
  if (marker.role === 'web') return `role-web-${marker.webBuildKey}-${marker.releaseBuildKey}`;
  return `role-runner-${marker.runnerBuildKey}-${marker.releaseBuildKey}`;
}

function roleCandidateLockPrefix(candidate: RoleCandidate): string | null {
  const marker = candidate.marker;
  if (!marker) return null;
  if (marker.role === 'api') return `role-api-${marker.apiBuildKey}-`;
  if (marker.role === 'web') return `role-web-${marker.webBuildKey}-`;
  return `role-runner-${marker.runnerBuildKey}-`;
}

function isLiveRunnerRecord(record: AnalyzedRunnerRecord): boolean {
  return (
    record.unresponsive ||
    record.state === 'trial' ||
    record.state === 'active' ||
    record.state === 'draining' ||
    record.state === 'unresponsive'
  );
}

function liveRunnerReason(record: AnalyzedRunnerRecord): string {
  if (record.unresponsive || record.state === 'unresponsive') return 'runner_unresponsive';
  return `runner_${record.state}`;
}

type OutboxDrainedRejectReason =
  | 'ack_unreadable'
  | 'ack_closed_missing'
  | 'ack_observed_short'
  | 'ack_critical_short'
  | 'outbox_tail_unreadable'
  | 'meta_unreadable';

function isSafeNonNegInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function parseGcOutboxDrained(raw: unknown): OutboxDrainedClaim | null {
  if (!isPlainRecord(raw)) return null;
  if (!isSafeNonNegInt(raw.observedThroughSeq) || !isSafeNonNegInt(raw.appliedCriticalSeq)) return null;
  if (!nonEmptyStr(raw.drainedAt) || !nonEmptyStr(raw.apiBootId)) return null;
  return {
    observedThroughSeq: raw.observedThroughSeq,
    appliedCriticalSeq: raw.appliedCriticalSeq,
    drainedAt: raw.drainedAt,
    apiBootId: raw.apiBootId,
  };
}

function parseJsonRecordText(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return isPlainRecord(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Read-only scan of `outbox.jsonl` for the seq of its last *complete* line.
 *
 * The trailing fragment after the final newline (crash mid-append) is ignored;
 * seq is allocated before the append, so a complete line is the only evidence
 * that the event is durably in the file. Any malformed complete line makes the
 * tail unreadable (conservative: the drained claim is rejected).
 */
async function readOutboxTailSeq(
  outboxPath: string,
  stats: Stats,
): Promise<{ ok: true; tailSeq: number } | { ok: false }> {
  if (stats.isSymbolicLink() || !stats.isFile()) return { ok: false };
  if (stats.size === 0) return { ok: true, tailSeq: 0 };
  let text: string;
  try {
    text = await readFile(outboxPath, 'utf8');
  } catch {
    return { ok: false };
  }
  const lastNewline = text.lastIndexOf('\n');
  if (lastNewline < 0) return { ok: true, tailSeq: 0 };
  let tailSeq = 0;
  for (const line of text.slice(0, lastNewline).split('\n')) {
    if (line.length === 0) continue;
    const record = parseJsonRecordText(line);
    if (!record || !isPosIntValue(record.seq) || !Number.isSafeInteger(record.seq)) return { ok: false };
    tailSeq = record.seq;
  }
  return { ok: true, tailSeq };
}

async function readOutboxMetaLastSeq(
  metaPath: string,
): Promise<{ readable: true; lastSeq: number } | { readable: false }> {
  const stats = await lstatOrNull(metaPath).catch(() => null);
  if (!stats || stats.isSymbolicLink() || !stats.isFile()) return { readable: false };
  try {
    const root = parseJsonRecordText(await readFile(metaPath, 'utf8'));
    if (!root || root.v !== 1 || !isSafeNonNegInt(root.lastSeq)) return { readable: false };
    return { readable: true, lastSeq: root.lastSeq };
  } catch {
    return { readable: false };
  }
}

async function readAckClosed(
  ackFile: string,
  generation: number,
): Promise<
  | { ok: true; appliedSeq: number; appliedCriticalSeq: number; observedThroughSeq: number }
  | { ok: false; reason: 'ack_unreadable' | 'ack_closed_missing' }
> {
  const stats = await lstatOrNull(ackFile).catch(() => null);
  if (!stats || stats.isSymbolicLink() || !stats.isFile()) return { ok: false, reason: 'ack_unreadable' };
  let root: Record<string, unknown> | null;
  try {
    root = parseJsonRecordText(await readFile(ackFile, 'utf8'));
  } catch {
    return { ok: false, reason: 'ack_unreadable' };
  }
  if (!root || root.v !== 1 || !isPlainRecord(root.generations)) return { ok: false, reason: 'ack_unreadable' };
  const entry = root.generations[String(generation)];
  if (!isPlainRecord(entry) || !isPlainRecord(entry.closed)) return { ok: false, reason: 'ack_closed_missing' };
  if (!isSafeNonNegInt(entry.closed.observedThroughSeq)) return { ok: false, reason: 'ack_closed_missing' };
  if (!isSafeNonNegInt(entry.appliedSeq) || !isSafeNonNegInt(entry.appliedCriticalSeq)) {
    return { ok: false, reason: 'ack_unreadable' };
  }
  return {
    ok: true,
    appliedSeq: entry.appliedSeq,
    appliedCriticalSeq: entry.appliedCriticalSeq,
    observedThroughSeq: entry.closed.observedThroughSeq,
  };
}

/**
 * Re-verify a Supervisor `outboxDrained` claim read-only against
 * `runner/<generation>/outbox.{jsonl,meta.json}` and `<home>/runner-outbox-ack.json`.
 *
 * - `outboxDrained` never clears on its own: the ack must have `closed`, the
 *   last complete outbox line's seq must be <= `closed.observedThroughSeq`, and
 *   the ack's `appliedCriticalSeq` must cover the claim.
 * - `outbox.meta.json` can lag behind the outbox tail when the Runner crashed
 *   between append and meta write, so `meta.lastSeq` is only a necessary lower
 *   bound, never sufficient; when the outbox is non-empty and meta is
 *   unreadable/corrupt the claim is rejected.
 * - When the outbox was compacted empty, the baseline falls back to
 *   `meta.lastSeq` / ack `appliedSeq`.
 * - Any mismatch rejects the claim and the generation stays protected (plus a
 *   structured `runtime_gc_outbox_drained_rejected` log), so even a 0-byte
 *   outbox is not cleared while a stale claim fails verification.
 */
async function verifyOutboxDrained(
  dir: string,
  generation: number,
  ackFile: string,
  claim: OutboxDrainedClaim,
  outboxStats: Stats | null,
): Promise<{ cleared: true } | { cleared: false; reason: OutboxDrainedRejectReason }> {
  let tailSeq = 0;
  let hasOutboxContent = false;
  if (outboxStats) {
    if (outboxStats.isSymbolicLink() || !outboxStats.isFile()) {
      return { cleared: false, reason: 'outbox_tail_unreadable' };
    }
    hasOutboxContent = outboxStats.size > 0;
    const tail = await readOutboxTailSeq(path.join(dir, 'outbox.jsonl'), outboxStats);
    if (!tail.ok) return { cleared: false, reason: 'outbox_tail_unreadable' };
    tailSeq = tail.tailSeq;
  }
  const meta = await readOutboxMetaLastSeq(path.join(dir, 'outbox.meta.json'));
  if (!meta.readable && hasOutboxContent) return { cleared: false, reason: 'meta_unreadable' };
  const ack = await readAckClosed(ackFile, generation);
  if (!ack.ok) return { cleared: false, reason: ack.reason };
  const requiredObserved = Math.max(
    claim.observedThroughSeq,
    tailSeq,
    ack.appliedSeq,
    meta.readable ? meta.lastSeq : 0,
  );
  if (ack.observedThroughSeq < requiredObserved) return { cleared: false, reason: 'ack_observed_short' };
  if (ack.appliedCriticalSeq < claim.appliedCriticalSeq) return { cleared: false, reason: 'ack_critical_short' };
  return { cleared: true };
}

async function readGenerationConditions(
  dir: string,
  generation: number,
  drained?: { claim: OutboxDrainedClaim; ackFile: string },
): Promise<{
  outbox: 'cleared' | 'pending';
  outboxDrainedRejectReason?: OutboxDrainedRejectReason;
  interrupted: 'cleared' | 'unacked' | 'unreadable';
}> {
  let outbox: 'cleared' | 'pending' = 'cleared';
  let outboxDrainedRejectReason: OutboxDrainedRejectReason | undefined;
  // undefined = lstat failed (unreadable); null = file absent.
  const outboxStats = await lstatOrNull(path.join(dir, 'outbox.jsonl')).catch(() => undefined);
  if (drained) {
    const check =
      outboxStats === undefined
        ? ({ cleared: false, reason: 'outbox_tail_unreadable' } as const)
        : await verifyOutboxDrained(dir, generation, drained.ackFile, drained.claim, outboxStats);
    if (!check.cleared) {
      outbox = 'pending';
      outboxDrainedRejectReason = check.reason;
    }
  } else if (outboxStats === undefined) {
    outbox = 'pending';
  } else if (outboxStats) {
    if (outboxStats.isSymbolicLink() || !outboxStats.isFile() || outboxStats.size > 0) outbox = 'pending';
  }
  let interrupted: 'cleared' | 'unacked' | 'unreadable' = 'cleared';
  const interruptedPath = path.join(dir, 'interrupted.json');
  const interruptedStats = await lstatOrNull(interruptedPath).catch(() => null);
  if (interruptedStats) {
    if (interruptedStats.isSymbolicLink() || !interruptedStats.isFile()) {
      interrupted = 'unreadable';
    } else {
      try {
        const value: unknown = JSON.parse(await readFile(interruptedPath, 'utf8'));
        if (!Array.isArray(value)) interrupted = 'unreadable';
        else {
          for (const item of value) {
            if (!isPlainRecord(item)) {
              interrupted = 'unreadable';
              break;
            }
            if (!(typeof item.ackedAt === 'string' && item.ackedAt.length > 0)) {
              interrupted = 'unacked';
              break;
            }
          }
        }
      } catch {
        interrupted = 'unreadable';
      }
    }
  }
  return { outbox, ...(outboxDrainedRejectReason ? { outboxDrainedRejectReason } : {}), interrupted };
}

interface GenerationProtectionContext {
  ackFile: string;
  outboxDrained: OutboxDrainedClaim | null;
  onOutboxDrainedRejected?: (reason: OutboxDrainedRejectReason) => void;
}

async function generationProtectionReasons(
  dir: string,
  mtimeMs: number,
  generation: number,
  activeExports: Set<string>,
  activeExportsUnknown: boolean,
  graceMs: number,
  nowMs: number,
  context?: GenerationProtectionContext,
): Promise<string[]> {
  const reasons: string[] = [];
  const conditions = await readGenerationConditions(
    dir,
    generation,
    context?.outboxDrained ? { claim: context.outboxDrained, ackFile: context.ackFile } : undefined,
  );
  if (conditions.outboxDrainedRejectReason) context?.onOutboxDrainedRejected?.(conditions.outboxDrainedRejectReason);
  if (conditions.outbox !== 'cleared') reasons.push('runner_outbox_pending');
  if (conditions.interrupted === 'unacked') reasons.push('runner_interrupted_unacked');
  else if (conditions.interrupted === 'unreadable') reasons.push('runner_interrupted_unreadable');
  if (activeExportsUnknown) reasons.push('runner_active_exports_unknown');
  else if (activeExports.has(String(generation))) reasons.push('runner_export_ref');
  if (graceMs > 0 && nowMs - mtimeMs < graceMs) reasons.push('grace');
  return reasons;
}

async function analyzeSupervisorShape(
  shape: SupervisorShape,
  context: SupervisorCandidateContext,
  runtimeRoot: string,
  rootReal: string,
  stateDir: string,
): Promise<SupervisorAnalysis> {
  const empty: SupervisorAnalysis = {
    status: 'unverified',
    rollbackTargetNonNull: false,
    ownerPid: null,
    anchorReasons: new Map(),
    roleReasons: new Map(),
    runners: [],
    activeExports: new Set(),
    activeExportsUnknown: false,
    problems: [],
  };
  if (shape.state !== 'valid') return empty;
  const result: SupervisorAnalysis = {
    status: 'valid',
    rollbackTargetNonNull: shape.rollbackTargetNonNull,
    ownerPid: shape.ownerPid,
    anchorReasons: new Map(),
    roleReasons: new Map(),
    runners: [],
    activeExports: new Set(),
    activeExportsUnknown: false,
    problems: [],
  };
  const problem = (code: string): void => {
    if (!result.problems.includes(code)) result.problems.push(code);
  };
  const anchorByLeaf = (leaf: string): AnchorCandidate | null => {
    const candidate = context.anchorsByName.get(leaf);
    return candidate && candidate.verified ? (candidate as AnchorCandidate) : null;
  };
  const validateAnchorManifestRoles = async (anchor: AnchorCandidate, reason: string): Promise<void> => {
    if (!anchor.releaseManifest) return;
    for (const rel of [
      anchor.releaseManifest.dirs.api,
      anchor.releaseManifest.dirs.web,
      anchor.releaseManifest.dirs.runner,
    ]) {
      if (rel === null) continue;
      const role = context.rolesByRel.get(rel);
      if (!role || !role.verified) {
        problem('manifest_role_unverified');
        continue;
      }
      addReasonToMap(result.roleReasons, rel, reason);
    }
  };
  // activeRelease
  {
    const active = shape.activeRelease;
    const segs = await relativeRuntimeSegments(runtimeRoot, rootReal, active.releaseAnchor);
    if (!segs || segs.length !== 1) {
      problem('active_anchor_unmapped');
    } else {
      const leaf = segs[0] as string;
      const anchor = anchorByLeaf(leaf);
      if (!anchor) {
        problem('active_anchor_unverified');
      } else {
        if (active.releaseBuildKey.length > 0 && anchor.parts.buildKey !== active.releaseBuildKey) {
          problem('active_anchor_mismatch');
        }
        if (active.buildId.length > 0 && safeBuildId(active.buildId) !== anchor.parts.safeBuildId) {
          problem('active_anchor_mismatch');
        }
        addReasonToMap(result.anchorReasons, leaf, 'supervisor_active_release');
        await validateAnchorManifestRoles(anchor, 'supervisor_active_release');
        const apiSegs = await relativeRuntimeSegments(runtimeRoot, rootReal, active.apiDir);
        if (!apiSegs || apiSegs.length === 0) problem('active_api_unmapped');
        else if (apiSegs.length === 1 && apiSegs[0] === leaf) {
          /* legacy anchor layout */
        } else if (apiSegs.length === 2 && apiSegs[0] === 'api') {
          const rel = `api/${apiSegs[1]}`;
          const role = context.rolesByRel.get(rel);
          if (!role || !role.verified || role.role !== 'api') problem('active_api_unverified');
          else addReasonToMap(result.roleReasons, rel, 'supervisor_active_release');
        } else problem('active_api_unmapped');
        const webSegs = await relativeRuntimeSegments(runtimeRoot, rootReal, active.webDir);
        if (!webSegs || webSegs.length === 0) problem('active_web_unmapped');
        else if (webSegs.length === 3 && webSegs[0] === leaf && webSegs[1] === 'web' && webSegs[2] === 'dist') {
          /* legacy anchor layout */
        } else if (webSegs.length === 2 && webSegs[0] === 'web') {
          const rel = `web/${webSegs[1]}`;
          const role = context.rolesByRel.get(rel);
          if (!role || !role.verified || role.role !== 'web') problem('active_web_unverified');
          else addReasonToMap(result.roleReasons, rel, 'supervisor_active_release');
        } else problem('active_web_unmapped');
      }
    }
  }
  if (shape.rollbackTarget) {
    const target = shape.rollbackTarget;
    const anchor = anchorByLeaf(target.releaseAnchorSeg);
    if (!anchor) {
      problem('rollback_anchor_unverified');
    } else {
      if (
        anchor.parts.buildKey !== target.releaseBuildKey ||
        safeBuildId(target.buildId) !== anchor.parts.safeBuildId
      ) {
        problem('rollback_anchor_mismatch');
      }
      if (
        anchor.releaseManifest &&
        (anchor.releaseManifest.releaseBuildKey !== target.releaseBuildKey ||
          anchor.releaseManifest.buildId !== target.buildId)
      ) {
        problem('rollback_anchor_mismatch');
      }
      addReasonToMap(result.anchorReasons, anchor.name, 'rollback_target');
      await validateAnchorManifestRoles(anchor, 'rollback_target');
      if (target.layout === 'role') {
        const apiRel = `api/${target.apiSegments[2] as string}`;
        const apiRole = context.rolesByRel.get(apiRel);
        if (!apiRole || !apiRole.verified || apiRole.role !== 'api') problem('rollback_api_unverified');
        else addReasonToMap(result.roleReasons, apiRel, 'rollback_target');
        const webRel = `web/${target.webSegments[2] as string}`;
        const webRole = context.rolesByRel.get(webRel);
        if (!webRole || !webRole.verified || webRole.role !== 'web') problem('rollback_web_unverified');
        else addReasonToMap(result.roleReasons, webRel, 'rollback_target');
      }
    }
  }
  for (const raw of shape.runners) {
    if (!isPlainRecord(raw)) {
      problem('runner_record_invalid');
      continue;
    }
    if (!isPosIntValue(raw.generation)) {
      problem('runner_generation_invalid');
      continue;
    }
    if (typeof raw.state !== 'string' || !SUPERVISOR_RUNNER_STATES.has(raw.state)) {
      problem('runner_state_invalid');
      continue;
    }
    if (raw.unresponsive !== undefined && typeof raw.unresponsive !== 'boolean') {
      problem('runner_unresponsive_invalid');
      continue;
    }
    let buildKey: string | null = null;
    if (typeof raw.buildKey === 'string' && KEY_PATTERN.test(raw.buildKey)) buildKey = raw.buildKey;
    else if (typeof raw.runnerBuildKey === 'string' && KEY_PATTERN.test(raw.runnerBuildKey)) {
      buildKey = raw.runnerBuildKey;
    }
    if (!buildKey) {
      problem('runner_build_key_missing');
      continue;
    }
    const matchedRunnerRels: string[] = [];
    for (const role of context.rolesByRel.values()) {
      if (role.role !== 'runner' || !role.verified || !role.marker) continue;
      if (role.marker.role !== 'runner') continue;
      if (role.marker.runnerBuildKey === buildKey) matchedRunnerRels.push(role.relName);
    }
    if (matchedRunnerRels.length === 0) {
      // A retired/dead record whose generation dir is already gone is a
      // swept historical record (the Supervisor keeps the most recent 32 and
      // would otherwise keep `runner_unmapped` sticky forever): ignore it. A
      // live record, or one whose generation dir still exists without a
      // matching runner role, stays conservative.
      const historical = raw.state === 'retired' || raw.state === 'dead';
      if (historical) {
        const generationDir = path.join(stateDir, 'runner', String(raw.generation));
        const genStats = await lstatOrNull(generationDir).catch(() => null);
        if (!genStats) continue;
      }
      problem('runner_unmapped');
      continue;
    }
    let outboxDrained: OutboxDrainedClaim | null = null;
    if (raw.outboxDrained !== undefined && raw.outboxDrained !== null) {
      // A malformed claim never clears anything: fall back to the outbox file
      // size rule (and the claim is re-verified read-only before honouring it).
      outboxDrained = parseGcOutboxDrained(raw.outboxDrained);
    }
    result.runners.push({
      generation: raw.generation,
      state: raw.state as AnalyzedRunnerRecord['state'],
      buildKey,
      unresponsive: raw.unresponsive === true,
      matchedRunnerRels,
      outboxDrained,
    });
  }
  if (shape.activeExportsPresent) {
    const value = shape.activeExportsRaw;
    if (
      Array.isArray(value) &&
      value.every((item) => typeof item === 'string' || (typeof item === 'number' && Number.isFinite(item)))
    ) {
      for (const item of value) result.activeExports.add(String(item));
    } else {
      result.activeExportsUnknown = true;
    }
  }
  // Top-level `activeExportsUnknown: true` (heartbeat timeout / API
  // unreachable / no holder / Supervisor startup) protects every generation.
  if (shape.activeExportsUnknown) result.activeExportsUnknown = true;
  if (result.problems.length > 0) result.status = 'unverified';
  return result;
}

async function hasFreshLiveRoleLock(
  runtimeRoot: string,
  host: HostAdapter,
  snapshot: ProcessSnapshot,
  prefixes: string[],
): Promise<boolean> {
  const dir = path.join(runtimeRoot, RUNTIME_GC_LOCK_DIR);
  const names = await readdir(host.fs.fsPath(dir)).catch(() => [] as string[]);
  for (const name of names) {
    if (!name.endsWith('.lock')) continue;
    const base = name.slice(0, -'.lock'.length);
    if (base === RUNTIME_GC_LOCK_FILE || base === RUNTIME_OPS_LOCK_FILE) continue;
    if (!prefixes.some((prefix) => base.startsWith(prefix))) continue;
    let owner: LockOwnerRecord | null = null;
    try {
      owner = parseLockOwner(await readFile(path.join(dir, name), 'utf8'));
    } catch {
      continue;
    }
    if (!owner) return true;
    const status = snapshotOwnerStatus(owner, snapshot);
    if (status === 'live' || status === 'unverifiable') return true;
  }
  return false;
}
