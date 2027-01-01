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
  RUNTIME_FORMAT,
  RUNTIME_MARKER_FILE,
  isLegacyRuntimeMarker,
  nodeBinaryPath,
  nodeKeyFor,
  parseNodeMarker,
  parseRuntimeMarker,
  type LegacyRuntimeMarker,
  type NodeRuntimeMarker,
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

export type RuntimeGcEntryKind = 'build' | 'deps' | 'node' | 'tmp' | 'lock' | 'other';
export type RuntimeGcEntryAction = 'remove' | 'removed' | 'protected' | 'skipped' | 'deferred';

export interface RuntimeGcEntry {
  kind: RuntimeGcEntryKind;
  /** Relative to `<home>/runtime/`; never an absolute path. */
  name: string;
  action: RuntimeGcEntryAction;
  reasons: string[];
  sizeBytes?: number;
}

export interface RuntimeGcRemoved {
  builds: string[];
  deps: string[];
  nodes: string[];
  temps: string[];
  locks: string[];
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
  };
  freedBytes: number;
  protectedBuilds: Array<{ name: string; reasons: string[] }>;
  entries: RuntimeGcEntry[];
}

export interface RuntimeGcOptions {
  paths: HostPaths;
  host: HostAdapter;
  trigger: string;
  dryRun?: boolean;
  graceMs?: number;
  now?: () => number;
  log?: RuntimeGcLog;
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

function emptyRemoved(): RuntimeGcRemoved {
  return { builds: [], deps: [], nodes: [], temps: [], locks: [] };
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
    },
    freedBytes: 0,
    protectedBuilds: [],
    entries: [],
  };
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

function removedBucket(kind: RuntimeGcEntryKind): keyof RuntimeGcRemoved | null {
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
