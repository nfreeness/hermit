import { randomBytes } from 'node:crypto';
import { chmod, copyFile, lstat, mkdir, open, readdir, readFile, rename, rm, rmdir, unlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  createHostAdapter,
  parseInstanceLock,
  recordedProcessStatus,
  type ClaimLookup,
  type HostAdapter,
} from '@hermit/platform';
import { acquireRuntimeOpsLock, type RuntimeLockHandle } from '@hermit/runtime/gc';
import { groupAlive, groupStillOurs, isAlive, snapshot } from '../process/tree.js';
import { parseProcessRecords, sameProcess, type ProcessRecord } from '../process/registry.js';
import type { ProcessSnapshot } from '../process/tree.js';
import { runnerRootDir } from './paths.js';
import { errorReason } from './outbox.js';
import type { RunnerIdleInput } from './idle.js';

/**
 * Storage layout migration (architecture §5.4 steps 1–3).
 *
 * Legacy single-process files (STATE_DIR/queue.json, runs.json, processes.json,
 * DATA_DIR/task-inventory, STATE_DIR/run-spool) are backed up, copied into
 * `runner/<gen0>/`, then moved into `migrated-legacy/<stamp>/`. The state file
 * `STATE_DIR/state-migration.json` records `prepared` → `committed` →
 * `rolled_back`; `committed` is written before any legacy file moves so a
 * crash during the move can be resumed idempotently from the entry list.
 *
 * Entries only list what existed at preparation time (S-d): a missing optional
 * directory is never a permanent inconsistency.
 */
export const STATE_MIGRATION_FILE = 'state-migration.json';
export const MIGRATED_LEGACY_DIR = 'migrated-legacy';
export const BACKUPS_DIR = 'backups';
export const MIGRATION_BACKUP_PREFIX = 'state-migration-';
export const LEGACY_FILE_ENTRIES = ['queue.json', 'runs.json', 'processes.json'] as const;
export const LEGACY_DIR_ENTRIES = ['task-inventory', 'run-spool'] as const;
export const LEGACY_ENTRIES = [...LEGACY_FILE_ENTRIES, ...LEGACY_DIR_ENTRIES] as const;
export type LegacyEntry = (typeof LEGACY_ENTRIES)[number];
/** Entries copied into the new generation directory (spool stays legacy-only). */
export const NEW_GEN_ENTRIES: readonly LegacyEntry[] = ['queue.json', 'runs.json', 'processes.json', 'task-inventory'];

export type MigrationState = 'prepared' | 'committed' | 'rolled_back';

export interface MigrationRecord {
  version: 1;
  stamp: string;
  state: MigrationState;
  backupDir: string;
  checksums: Record<string, string>;
  entries: LegacyEntry[];
}

export type MigrationErrorCode = 'state_migration_failed' | 'state_migration_committed' | 'export_legacy_failed';

export class MigrationError extends Error {
  readonly code: MigrationErrorCode;
  readonly reason: string;
  readonly state?: MigrationState | 'none';
  readonly details?: Record<string, unknown>;

  constructor(
    code: MigrationErrorCode,
    message: string,
    options: { reason: string; state?: MigrationState | 'none'; details?: Record<string, unknown> } = {
      reason: 'failed',
    },
  ) {
    super(message);
    this.name = 'MigrationError';
    this.code = code;
    this.reason = options.reason;
    this.state = options.state;
    this.details = options.details;
  }
}

export interface MigrationLog {
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
}

export interface ProcessLookup {
  isAlive?(pid: number): boolean;
  groupAlive?(pgid: number): boolean;
  snapshot?(): Promise<ProcessSnapshot | null>;
}

export interface MigrationHooks {
  afterPreparedWritten?(): void | Promise<void>;
  /** After the backup temp tree is copied and verified, before its rename. */
  duringBackup?(): void | Promise<void>;
  afterBackupWritten?(): void | Promise<void>;
  /** After the generation temp tree is copied and verified, before its rename. */
  duringBuild?(): void | Promise<void>;
  afterBuildVerified?(): void | Promise<void>;
  afterCommitWritten?(): void | Promise<void>;
  beforeMoveEntry?(entry: LegacyEntry): void | Promise<void>;
  afterMoveEntry?(entry: LegacyEntry): void | Promise<void>;
}

export type MigrationActiveWork = Partial<
  Pick<RunnerIdleInput, 'activeRuns' | 'backgroundTasks' | 'pendingCards' | 'terminals' | 'activeExports'>
>;

export interface MigrationOptions {
  stateDir: string;
  dataDir?: string;
  /** New-layout generation (P1a F1 generation, default 1). */
  generation: number;
  log?: MigrationLog;
  host?: HostAdapter;
  now?: () => number;
  lockWaitMs?: number;
  lookup?: ProcessLookup;
  /** pid of the server that already owns `instance.lock` and runs this migration. */
  selfPid?: number;
  activeWork?: MigrationActiveWork;
  hooks?: MigrationHooks;
}

export interface MigrationOutcome {
  status: 'migrated' | 'already_committed';
  state: MigrationState;
  generation: number;
  entries: number;
  migratedNow: boolean;
}

export type MigrationRecordReading =
  | { kind: 'absent' }
  | { kind: 'invalid'; reason: string }
  | { kind: 'ok'; record: MigrationRecord };

export interface CommittedInspection {
  classification: 'complete' | 'half' | 'inconsistent';
  entries: number;
  moved: number;
  pending: number;
  inconsistentEntries: LegacyEntry[];
}

export interface LegacyGateDecision {
  allowed: boolean;
  state: MigrationState | 'none';
  code?: 'state_migration_committed';
  reason?: string;
  message?: string;
  inspection?: CommittedInspection;
}

const NOOP_LOG: MigrationLog = { info: () => {}, warn: () => {} };
const SHA256 = /^[a-f0-9]{64}$/;
const SAFE_NAME = /^[A-Za-z0-9._-]+$/;

function errorCode(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
}

async function lstatOrNull(file: string): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  try {
    return await lstat(file);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
}

async function readFileIfExists(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
}

async function rmrfIfExists(target: string): Promise<void> {
  await rm(target, { recursive: true, force: true });
}

async function atomicWriteJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(temp, 'wx', 0o600);
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temp, file);
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    await unlink(temp).catch(() => {});
    throw error;
  }
}

async function fileSha256(file: string): Promise<string> {
  const data = await readFile(file);
  return createHash('sha256').update(data).digest('hex');
}

async function collectTree(root: string, prefix = ''): Promise<{ dirs: string[]; files: string[] }> {
  const dirs: string[] = [];
  const files: string[] = [];
  const entries = await readdir(path.join(root, prefix), { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) {
      const error = new Error('unsupported_symlink') as NodeJS.ErrnoException;
      error.code = 'unsupported_symlink';
      throw error;
    }
    if (entry.isDirectory()) {
      dirs.push(rel);
      const nested = await collectTree(root, rel);
      dirs.push(...nested.dirs);
      files.push(...nested.files);
    } else if (entry.isFile()) {
      files.push(rel);
    } else {
      const error = new Error('unsupported_entry') as NodeJS.ErrnoException;
      error.code = 'unsupported_entry';
      throw error;
    }
  }
  return { dirs, files };
}

export async function checksumPath(target: string): Promise<string> {
  const stat = await lstat(target);
  if (stat.isDirectory()) {
    const tree = await collectTree(target);
    const hash = createHash('sha256');
    for (const dir of tree.dirs) hash.update(`D ${dir}\n`);
    for (const file of tree.files) {
      hash.update(`F ${file} ${await fileSha256(path.join(target, file))}\n`);
    }
    return hash.digest('hex');
  }
  if (stat.isFile()) return fileSha256(target);
  const error = new Error('unsupported_entry') as NodeJS.ErrnoException;
  error.code = 'unsupported_entry';
  throw error;
}

async function copyFileMode(source: string, target: string): Promise<void> {
  await copyFile(source, target);
  await chmod(target, 0o600);
}

async function copyDirectory(source: string, target: string): Promise<void> {
  await mkdir(target, { recursive: true, mode: 0o700 });
  const entries = (await readdir(source, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    if (entry.isDirectory()) await copyDirectory(from, to);
    else if (entry.isFile()) await copyFileMode(from, to);
    else {
      const error = new Error('unsupported_entry') as NodeJS.ErrnoException;
      error.code = 'unsupported_entry';
      throw error;
    }
  }
}

export async function copyEntry(source: string, target: string): Promise<void> {
  const stat = await lstat(source);
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  if (stat.isDirectory()) await copyDirectory(source, target);
  else if (stat.isFile()) await copyFileMode(source, target);
  else {
    const error = new Error('unsupported_entry') as NodeJS.ErrnoException;
    error.code = 'unsupported_entry';
    throw error;
  }
}

export function legacyEntryPath(entry: LegacyEntry, stateDir: string, dataDir: string): string {
  if (entry === 'task-inventory') return path.join(dataDir, 'task-inventory');
  return path.join(stateDir, entry);
}

export function migratedEntryPath(stateDir: string, stamp: string, entry: LegacyEntry): string {
  return path.join(stateDir, MIGRATED_LEGACY_DIR, stamp, entry);
}

export function backupEntryPath(stateDir: string, backupDir: string, entry: LegacyEntry): string {
  return path.join(stateDir, backupDir, entry);
}

export function generationDirPath(stateDir: string, generation: number): string {
  return path.join(runnerRootDir(stateDir), String(generation));
}

export function stateMigrationFilePath(stateDir: string): string {
  return path.join(stateDir, STATE_MIGRATION_FILE);
}

export function parseMigrationRecord(raw: unknown): MigrationRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (value.version !== 1) return null;
  if (typeof value.stamp !== 'string' || value.stamp.length === 0 || !SAFE_NAME.test(value.stamp)) return null;
  if (value.state !== 'prepared' && value.state !== 'committed' && value.state !== 'rolled_back') return null;
  if (typeof value.backupDir !== 'string' || value.backupDir.length === 0) return null;
  if (path.isAbsolute(value.backupDir) || value.backupDir.split(/[\\/]/).includes('..')) return null;
  // The backup directory is always derived from the stamp; anything else could
  // point cleanup (rm -rf) at unrelated state files.
  if (value.backupDir !== path.join(BACKUPS_DIR, `${MIGRATION_BACKUP_PREFIX}${value.stamp}`)) return null;
  if (!Array.isArray(value.entries)) return null;
  const entries: LegacyEntry[] = [];
  for (const item of value.entries) {
    if (typeof item !== 'string' || !(LEGACY_ENTRIES as readonly string[]).includes(item)) return null;
    if (entries.includes(item as LegacyEntry)) return null;
    entries.push(item as LegacyEntry);
  }
  if (!value.checksums || typeof value.checksums !== 'object' || Array.isArray(value.checksums)) return null;
  const checksums: Record<string, string> = {};
  for (const [key, checksum] of Object.entries(value.checksums as Record<string, unknown>)) {
    if (typeof checksum !== 'string' || !SHA256.test(checksum)) return null;
    checksums[key] = checksum;
  }
  for (const entry of entries) {
    if (!checksums[entry]) return null;
  }
  return { version: 1, stamp: value.stamp, state: value.state, backupDir: value.backupDir, checksums, entries };
}

export async function readMigrationRecord(stateDir: string): Promise<MigrationRecordReading> {
  let text: string | null;
  try {
    text = await readFileIfExists(stateMigrationFilePath(stateDir));
  } catch {
    return { kind: 'invalid', reason: 'state_file_unreadable' };
  }
  if (text === null) return { kind: 'absent' };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { kind: 'invalid', reason: 'state_file_malformed' };
  }
  const record = parseMigrationRecord(raw);
  if (!record) return { kind: 'invalid', reason: 'state_file_invalid' };
  return { kind: 'ok', record };
}

function formatStamp(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:.]/g, '');
}

async function newMigrationStamp(stateDir: string, now: number): Promise<string> {
  let ms = Math.floor(now);
  for (;;) {
    const stamp = formatStamp(ms);
    const backup = path.join(stateDir, BACKUPS_DIR, `${MIGRATION_BACKUP_PREFIX}${stamp}`);
    const migrated = path.join(stateDir, MIGRATED_LEGACY_DIR, stamp);
    if ((await lstatOrNull(backup)) === null && (await lstatOrNull(migrated)) === null) return stamp;
    ms += 1;
  }
}

function isFileEntry(entry: LegacyEntry): boolean {
  return entry === 'queue.json' || entry === 'runs.json' || entry === 'processes.json';
}

/** File shape validation applied before anything is moved. */
export function validateLegacyContent(entry: LegacyEntry, text: string): string | null {
  if (entry === 'task-inventory' || entry === 'run-spool') return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return 'parse_failed';
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'shape_invalid';
  const value = raw as Record<string, unknown>;
  if (entry === 'queue.json') return Array.isArray(value.queues) ? null : 'shape_invalid';
  if (entry === 'runs.json') {
    if (!Array.isArray(value.runs)) return 'shape_invalid';
    return value.runs.every((run) => run && typeof run === 'object' && !Array.isArray(run)) ? null : 'shape_invalid';
  }
  // processes.json: legacy records are validated one by one when read; the array must exist.
  return Array.isArray(value.processes) ? null : 'shape_invalid';
}

async function validateTaskInventory(dir: string): Promise<string | null> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return 'task_inventory_unreadable';
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const text = await readFile(path.join(dir, name), 'utf8').catch(() => null);
    if (text === null) return 'parse_failed';
    try {
      const raw = JSON.parse(text) as unknown;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'shape_invalid';
    } catch {
      return 'parse_failed';
    }
  }
  return null;
}

interface LegacyLayoutScan {
  entries: LegacyEntry[];
  checksums: Record<string, string>;
}

/**
 * Scan the current legacy layout: which entries exist, their checksums and
 * content shape. Used both to prepare a fresh migration and to verify that a
 * prepared record still describes the current old files.
 */
async function scanLegacyLayout(dirs: MigrationDirs, state: MigrationState | 'none'): Promise<LegacyLayoutScan> {
  const entries: LegacyEntry[] = [];
  const checksums: Record<string, string> = {};
  for (const entry of LEGACY_ENTRIES) {
    const source = legacyEntryPath(entry, dirs.stateDir, dirs.dataDir);
    const stat = await lstatOrNull(source);
    if (!stat) continue;
    if (isFileEntry(entry)) {
      if (!stat.isFile()) {
        throw new MigrationError('state_migration_failed', `旧条目类型不符（${entry}）`, {
          reason: 'invalid_content',
          state,
          details: { entry },
        });
      }
      const text = await readFile(source, 'utf8');
      const contentReason = validateLegacyContent(entry, text);
      if (contentReason) {
        throw new MigrationError('state_migration_failed', `旧内容无法解析（${entry}: ${contentReason}）`, {
          reason: 'invalid_content',
          state,
          details: { entry, contentReason },
        });
      }
      entries.push(entry);
      checksums[entry] = await checksumPath(source);
    } else {
      if (!stat.isDirectory()) {
        throw new MigrationError('state_migration_failed', `旧条目类型不符（${entry}）`, {
          reason: 'invalid_content',
          state,
          details: { entry },
        });
      }
      const nameCount = (await readdir(source)).length;
      if (nameCount === 0) continue;
      entries.push(entry);
      checksums[entry] = await checksumPath(source);
    }
  }
  return { entries, checksums };
}

function layoutMatchesRecord(layout: LegacyLayoutScan, record: MigrationRecord): boolean {
  if (layout.entries.length !== record.entries.length) return false;
  for (let index = 0; index < layout.entries.length; index += 1) {
    const entry = layout.entries[index];
    if (entry !== record.entries[index]) return false;
    if (layout.checksums[entry] !== record.checksums[entry]) return false;
  }
  return true;
}

interface MigrationDirs {
  stateDir: string;
  dataDir: string;
  generation: number;
}

function dirsOf(options: MigrationOptions): MigrationDirs {
  return {
    stateDir: path.resolve(options.stateDir),
    dataDir: path.resolve(options.dataDir ?? options.stateDir),
    generation: options.generation,
  };
}

function defaultHost(options: MigrationOptions, stateDir: string): HostAdapter {
  return options.host ?? createHostAdapter({ home: stateDir, defaultHome: stateDir, now: options.now });
}

async function acquireOpsLock(options: MigrationOptions, stateDir: string): Promise<RuntimeLockHandle | null> {
  return acquireRuntimeOpsLock({ home: stateDir }, defaultHost(options, stateDir), {
    waitMs: options.lockWaitMs ?? 3_000,
    ...(options.now ? { now: options.now } : {}),
  });
}

function hasActiveWork(active?: MigrationActiveWork): boolean {
  if (!active) return false;
  return (
    (active.activeRuns ?? 0) > 0 ||
    (active.backgroundTasks ?? 0) > 0 ||
    (active.pendingCards ?? 0) > 0 ||
    (active.terminals ?? 0) > 0 ||
    (active.activeExports ?? 0) > 0
  );
}

function assertNoActiveWork(options: MigrationOptions): void {
  if (!hasActiveWork(options.activeWork)) return;
  const error = new MigrationError('state_migration_failed', '存在活跃工作，迁移中止', {
    reason: 'active_work',
    details: { ...options.activeWork },
  });
  throw error;
}

/* ------------------------------ process checks ----------------------------- */

async function readProcessRecordsFile(
  file: string,
): Promise<{ exists: boolean; records: ProcessRecord[]; reason?: string }> {
  const text = await readFileIfExists(file);
  if (text === null) return { exists: false, records: [] };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { exists: true, records: [], reason: 'parse_failed' };
  }
  if (
    !raw ||
    typeof raw !== 'object' ||
    Array.isArray(raw) ||
    !Array.isArray((raw as { processes?: unknown }).processes)
  ) {
    return { exists: true, records: [], reason: 'shape_invalid' };
  }
  return { exists: true, records: parseProcessRecords(raw) };
}

export async function findLiveProcessRecords(
  records: readonly ProcessRecord[],
  lookup?: ProcessLookup,
): Promise<ProcessRecord[]> {
  if (records.length === 0) return [];
  const alive = lookup?.isAlive ?? isAlive;
  const group = lookup?.groupAlive ?? groupAlive;
  const takeSnapshot = lookup?.snapshot ?? snapshot;
  let cached: Promise<ProcessSnapshot | null> | undefined;
  const getTable = (): Promise<ProcessSnapshot | null> => {
    cached ??= takeSnapshot().catch(() => null);
    return cached;
  };
  const live: ProcessRecord[] = [];
  for (const record of records) {
    let pidAlive = false;
    let groupAliveNow = false;
    try {
      pidAlive = alive(record.pid);
    } catch {
      pidAlive = true;
    }
    try {
      groupAliveNow = group(record.pgid);
    } catch {
      groupAliveNow = true;
    }
    if (!pidAlive && !groupAliveNow) continue;
    const table = await getTable();
    if (!table) {
      live.push(record);
      continue;
    }
    const startedMs = Date.parse(record.startedAt);
    if (pidAlive) {
      const entry = table.get(record.pid);
      if (!entry) {
        // The process exists but ps could not describe it: treat as unverified live.
        live.push(record);
        continue;
      }
      if (sameProcess(entry, record)) {
        live.push(record);
        continue;
      }
      if (groupAliveNow && groupStillOurs(table, record.pgid, Number.isNaN(startedMs) ? undefined : startedMs)) {
        live.push(record);
      }
      continue;
    }
    if (groupAliveNow && groupStillOurs(table, record.pgid, Number.isNaN(startedMs) ? undefined : startedMs)) {
      live.push(record);
    }
  }
  return live;
}

async function assertNoLiveProcesses(
  file: string,
  options: MigrationOptions,
  state: MigrationState | 'none',
): Promise<void> {
  const parsed = await readProcessRecordsFile(file);
  if (!parsed.exists) return;
  if (parsed.reason) {
    throw new MigrationError('state_migration_failed', `进程记录无法解析（${parsed.reason}）`, {
      reason: 'invalid_content',
      state,
      details: { entry: 'processes.json' },
    });
  }
  const live = await findLiveProcessRecords(parsed.records, options.lookup);
  if (live.length > 0) {
    throw new MigrationError('state_migration_failed', '旧进程记录中存在仍在运行的子进程，迁移中止', {
      reason: 'live_processes',
      state,
      details: { liveProcesses: live.length },
    });
  }
}

export interface LiveInstanceResult {
  live: boolean;
  lock: boolean;
  server: boolean;
}

/**
 * Read-only liveness probe for the legacy single-process ownership files.
 * Used before startup migration so a second instance never starts migrating.
 */
export async function probeLiveInstance(
  stateDir: string,
  lookup?: ClaimLookup,
  ignorePid?: number,
): Promise<LiveInstanceResult> {
  let lockLive = false;
  const lockText = await readFileIfExists(path.join(stateDir, 'instance.lock'));
  if (lockText !== null) {
    try {
      const lock = parseInstanceLock(JSON.parse(lockText));
      if (lock && lock.pid !== ignorePid) {
        const status = recordedProcessStatus(lock, { requireHermitCommand: !lock.processStart }, lookup);
        lockLive = status !== 'stale';
      }
    } catch {
      lockLive = false;
    }
  }
  let serverLive = false;
  const serverText = await readFileIfExists(path.join(stateDir, 'server.json'));
  if (serverText !== null) {
    try {
      const raw = JSON.parse(serverText) as Record<string, unknown>;
      if (
        raw &&
        typeof raw === 'object' &&
        raw.app === 'hermit' &&
        typeof raw.pid === 'number' &&
        Number.isInteger(raw.pid) &&
        raw.pid > 0 &&
        raw.pid !== ignorePid &&
        typeof raw.startedAt === 'string'
      ) {
        const status = recordedProcessStatus(
          {
            pid: raw.pid,
            startedAt: raw.startedAt,
            ...(typeof raw.processStart === 'string' ? { processStart: raw.processStart } : {}),
          },
          { requireHermitCommand: true },
          lookup,
        );
        serverLive = status !== 'stale';
      }
    } catch {
      serverLive = false;
    }
  }
  return { live: lockLive || serverLive, lock: lockLive, server: serverLive };
}

/* ------------------------------ backup & build ----------------------------- */

async function pruneBackups(stateDir: string, keepStamp: string): Promise<void> {
  const backupsRoot = path.join(stateDir, BACKUPS_DIR);
  let names: string[];
  try {
    names = await readdir(backupsRoot);
  } catch {
    return;
  }
  const backups = names.filter((name) => name.startsWith(MIGRATION_BACKUP_PREFIX) && !name.startsWith('.tmp-')).sort();
  const currentName = `${MIGRATION_BACKUP_PREFIX}${keepStamp}`;
  const others = backups.filter((name) => name !== currentName);
  // Keep the current backup plus the newest other backup (two total).
  const toRemove = others.slice(0, Math.max(0, others.length - 1));
  for (const name of toRemove) {
    await rmrfIfExists(path.join(backupsRoot, name)).catch(() => {});
  }
}

async function verifyBackup(record: MigrationRecord, stateDir: string): Promise<boolean> {
  const backupRoot = path.join(stateDir, record.backupDir);
  for (const entry of record.entries) {
    const target = backupEntryPath(stateDir, record.backupDir, entry);
    if ((await lstatOrNull(target)) === null) return false;
    try {
      const checksum = await checksumPath(target);
      if (checksum !== record.checksums[entry]) return false;
    } catch {
      return false;
    }
  }
  const stat = await lstatOrNull(backupRoot);
  return stat?.isDirectory() ?? false;
}

async function assertSourcesMatchRecord(record: MigrationRecord, dirs: MigrationDirs): Promise<void> {
  for (const entry of record.entries) {
    const source = legacyEntryPath(entry, dirs.stateDir, dirs.dataDir);
    if ((await lstatOrNull(source)) === null) {
      throw new MigrationError('state_migration_failed', `旧文件缺失，无法继续迁移（${entry}）`, {
        reason: 'source_missing',
        state: 'prepared',
        details: { entry },
      });
    }
    const checksum = await checksumPath(source).catch(() => null);
    if (checksum !== record.checksums[entry]) {
      throw new MigrationError('state_migration_failed', `旧文件在校验后发生变化（${entry}）`, {
        reason: 'source_changed',
        state: 'prepared',
        details: { entry },
      });
    }
  }
}

async function ensureBackup(options: MigrationOptions, record: MigrationRecord, dirs: MigrationDirs): Promise<void> {
  // A valid backup never excuses a stale source: sources must still match the
  // preparation checksums before the backup can be reused or rebuilt.
  await assertSourcesMatchRecord(record, dirs);
  if (await verifyBackup(record, dirs.stateDir)) return;
  const backupsRoot = path.join(dirs.stateDir, BACKUPS_DIR);
  await mkdir(backupsRoot, { recursive: true, mode: 0o700 });
  const backupTarget = path.join(dirs.stateDir, record.backupDir);
  await rmrfIfExists(backupTarget);
  const temp = path.join(
    backupsRoot,
    `.tmp-${MIGRATION_BACKUP_PREFIX}${record.stamp}-${randomBytes(4).toString('hex')}`,
  );
  try {
    await mkdir(temp, { recursive: true, mode: 0o700 });
    for (const entry of record.entries) {
      const source = legacyEntryPath(entry, dirs.stateDir, dirs.dataDir);
      const target = path.join(temp, entry);
      await copyEntry(source, target);
      const checksum = await checksumPath(target);
      if (checksum !== record.checksums[entry]) {
        throw new MigrationError('state_migration_failed', `备份校验失败（${entry}）`, {
          reason: 'backup_verify_failed',
          state: 'prepared',
          details: { entry },
        });
      }
    }
    await options.hooks?.duringBackup?.();
    await rename(temp, backupTarget);
  } catch (error) {
    await rmrfIfExists(temp).catch(() => {});
    await rmrfIfExists(backupTarget).catch(() => {});
    if (error instanceof MigrationError) throw error;
    throw new MigrationError('state_migration_failed', '备份写入失败', {
      reason: errorReason(error, 'backup_failed'),
      state: 'prepared',
    });
  }
  await pruneBackups(dirs.stateDir, record.stamp);
  await options.hooks?.afterBackupWritten?.();
}

async function validateBackupContent(record: MigrationRecord, stateDir: string): Promise<void> {
  for (const entry of record.entries) {
    const target = backupEntryPath(stateDir, record.backupDir, entry);
    if (isFileEntry(entry)) {
      const text = await readFile(target, 'utf8');
      const reason = validateLegacyContent(entry, text);
      if (reason) {
        throw new MigrationError('state_migration_failed', `备份内容校验失败（${entry}: ${reason}）`, {
          reason: 'invalid_content',
          state: 'prepared',
          details: { entry, contentReason: reason },
        });
      }
    } else if (entry === 'task-inventory') {
      const reason = await validateTaskInventory(target);
      if (reason) {
        throw new MigrationError('state_migration_failed', `任务清单内容校验失败（${reason}）`, {
          reason: 'invalid_content',
          state: 'prepared',
          details: { entry, contentReason: reason },
        });
      }
    }
  }
}

async function genMatches(
  genDir: string,
  expectedEntries: readonly LegacyEntry[],
  checksums: Record<string, string>,
): Promise<boolean> {
  let names: string[];
  try {
    names = await readdir(genDir);
  } catch {
    return false;
  }
  const expected = [...expectedEntries].sort();
  if (names.length !== expected.length || [...names].sort().some((name, index) => name !== expected[index])) {
    return false;
  }
  for (const entry of expectedEntries) {
    try {
      if ((await checksumPath(path.join(genDir, entry))) !== checksums[entry]) return false;
    } catch {
      return false;
    }
  }
  return true;
}

async function cleanupTempGenerationDirs(stateDir: string, generation: number): Promise<void> {
  const root = runnerRootDir(stateDir);
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return;
  }
  const prefix = `.tmp-${generation}-`;
  for (const name of names) {
    if (name.startsWith(prefix)) await rmrfIfExists(path.join(root, name)).catch(() => {});
  }
}

async function cleanupTempBackupDirs(stateDir: string): Promise<void> {
  const backupsRoot = path.join(stateDir, BACKUPS_DIR);
  let names: string[];
  try {
    names = await readdir(backupsRoot);
  } catch {
    return;
  }
  for (const name of names) {
    if (name.startsWith('.tmp-state-migration-')) await rmrfIfExists(path.join(backupsRoot, name)).catch(() => {});
  }
}

async function buildGeneration(options: MigrationOptions, record: MigrationRecord, dirs: MigrationDirs): Promise<void> {
  const expectedEntries = record.entries.filter((entry) => NEW_GEN_ENTRIES.includes(entry));
  const genDir = generationDirPath(dirs.stateDir, dirs.generation);
  const existing = await lstatOrNull(genDir);
  if (existing) {
    if (existing.isDirectory() && (await genMatches(genDir, expectedEntries, record.checksums))) {
      await options.hooks?.afterBuildVerified?.();
      return;
    }
    await rmrfIfExists(genDir);
  }
  await mkdir(runnerRootDir(dirs.stateDir), { recursive: true, mode: 0o700 });
  const temp = path.join(runnerRootDir(dirs.stateDir), `.tmp-${dirs.generation}-${randomBytes(4).toString('hex')}`);
  try {
    await mkdir(temp, { recursive: true, mode: 0o700 });
    for (const entry of expectedEntries) {
      const source = backupEntryPath(dirs.stateDir, record.backupDir, entry);
      await copyEntry(source, path.join(temp, entry));
    }
    for (const entry of expectedEntries) {
      const checksum = await checksumPath(path.join(temp, entry));
      if (checksum !== record.checksums[entry]) {
        throw new MigrationError('state_migration_failed', `新代构建校验失败（${entry}）`, {
          reason: 'build_verify_failed',
          state: 'prepared',
          details: { entry },
        });
      }
    }
    await options.hooks?.duringBuild?.();
    await rename(temp, genDir);
  } catch (error) {
    await rmrfIfExists(temp).catch(() => {});
    await rmrfIfExists(genDir).catch(() => {});
    await rmdir(runnerRootDir(dirs.stateDir)).catch(() => {});
    if (error instanceof MigrationError) throw error;
    throw new MigrationError('state_migration_failed', '新代目录构建失败', {
      reason: errorReason(error, 'build_failed'),
      state: 'prepared',
    });
  }
  if (!(await genMatches(genDir, expectedEntries, record.checksums))) {
    await rmrfIfExists(genDir).catch(() => {});
    throw new MigrationError('state_migration_failed', '新代目录校验失败', {
      reason: 'build_verify_failed',
      state: 'prepared',
    });
  }
  await options.hooks?.afterBuildVerified?.();
}

/* ------------------------------ move & inspect ----------------------------- */

async function moveEntryIdempotent(
  entry: LegacyEntry,
  record: MigrationRecord,
  dirs: MigrationDirs,
): Promise<'moved' | 'already'> {
  const source = legacyEntryPath(entry, dirs.stateDir, dirs.dataDir);
  const target = migratedEntryPath(dirs.stateDir, record.stamp, entry);
  const expected = record.checksums[entry];
  const sourceStat = await lstatOrNull(source);
  const targetStat = await lstatOrNull(target);
  if (targetStat) {
    const targetChecksum = await checksumPath(target).catch(() => null);
    if (targetChecksum !== expected) {
      throw new MigrationError('state_migration_failed', `已迁移目标校验不一致（${entry}）`, {
        reason: 'move_inconsistent',
        state: 'committed',
        details: { entry },
      });
    }
  }
  if (sourceStat) {
    const sourceChecksum = await checksumPath(source).catch(() => null);
    if (sourceChecksum !== expected) {
      throw new MigrationError('state_migration_failed', `待迁移源文件校验不一致（${entry}）`, {
        reason: 'move_inconsistent',
        state: 'committed',
        details: { entry },
      });
    }
  }
  if (!sourceStat && targetStat) return 'already';
  if (!sourceStat && !targetStat) {
    throw new MigrationError('state_migration_failed', `迁移源与目标均缺失（${entry}）`, {
      reason: 'move_inconsistent',
      state: 'committed',
      details: { entry },
    });
  }
  if (sourceStat && targetStat) {
    // Interrupted after cross-volume copy renamed the target but before the
    // source was removed: the hashes already match, finish by removing source.
    await rmrfIfExists(source);
    return 'moved';
  }
  // source exists, target does not
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  try {
    await rename(source, target);
  } catch (error) {
    if (errorCode(error) !== 'EXDEV') {
      throw new MigrationError('state_migration_failed', `移动旧文件失败（${entry}）`, {
        reason: errorReason(error, 'move_failed'),
        state: 'committed',
        details: { entry },
      });
    }
    const temp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      await copyEntry(source, temp);
      const checksum = await checksumPath(temp);
      if (checksum !== expected) {
        throw new MigrationError('state_migration_failed', `跨卷复制校验失败（${entry}）`, {
          reason: 'move_inconsistent',
          state: 'committed',
          details: { entry },
        });
      }
      await rename(temp, target);
      await rmrfIfExists(source);
    } catch (copyError) {
      await rmrfIfExists(temp).catch(() => {});
      if (copyError instanceof MigrationError) throw copyError;
      throw new MigrationError('state_migration_failed', `跨卷移动失败（${entry}）`, {
        reason: errorReason(copyError, 'move_failed'),
        state: 'committed',
        details: { entry },
      });
    }
  }
  const finalChecksum = await checksumPath(target).catch(() => null);
  if (finalChecksum !== expected) {
    throw new MigrationError('state_migration_failed', `迁移后目标校验不一致（${entry}）`, {
      reason: 'move_inconsistent',
      state: 'committed',
      details: { entry },
    });
  }
  return 'moved';
}

export async function inspectCommittedMoves(
  stateDir: string,
  dataDir: string,
  record: MigrationRecord,
): Promise<CommittedInspection> {
  let moved = 0;
  let pending = 0;
  const inconsistentEntries: LegacyEntry[] = [];
  for (const entry of record.entries) {
    const source = legacyEntryPath(entry, stateDir, dataDir);
    const target = migratedEntryPath(stateDir, record.stamp, entry);
    const sourceStat = await lstatOrNull(source);
    const targetStat = await lstatOrNull(target);
    const expected = record.checksums[entry];
    let inconsistent = false;
    let targetValid = false;
    if (targetStat) {
      const checksum = await checksumPath(target).catch(() => null);
      if (checksum === expected) targetValid = true;
      else inconsistent = true;
    }
    if (sourceStat) {
      const checksum = await checksumPath(source).catch(() => null);
      if (checksum !== expected) inconsistent = true;
    }
    if (inconsistent) {
      inconsistentEntries.push(entry);
      continue;
    }
    if (targetValid) moved += 1;
    else if (sourceStat) pending += 1;
    else inconsistentEntries.push(entry);
  }
  const classification: CommittedInspection['classification'] =
    inconsistentEntries.length > 0 ? 'inconsistent' : pending > 0 ? 'half' : 'complete';
  return { classification, entries: record.entries.length, moved, pending, inconsistentEntries };
}

/* ------------------------------ log helpers -------------------------------- */

function logStarted(
  log: MigrationLog,
  action: 'migrate' | 'export_legacy',
  generation: number,
  fromState: MigrationState | 'none',
  resume: boolean,
): void {
  log.info('state_migration_started', {
    action,
    generation,
    state: fromState,
    resume,
    result: 'started',
  });
}

function logFailed(
  log: MigrationLog,
  action: 'migrate' | 'export_legacy',
  generation: number,
  state: MigrationState | 'none',
  reason: string,
): void {
  log.warn('state_migration_failed', {
    action,
    generation,
    state,
    reason,
    result: 'failed',
  });
}

function logCompleted(
  log: MigrationLog,
  action: 'migrate' | 'export_legacy',
  generation: number,
  state: MigrationState,
  entries: number,
): void {
  log.info('state_migration_completed', {
    action,
    generation,
    state,
    entries,
    result: 'completed',
  });
}

/* ------------------------------- state machine ----------------------------- */

interface StateBox {
  state: MigrationState | 'none';
}

async function commitAndMove(
  options: MigrationOptions,
  record: MigrationRecord,
  dirs: MigrationDirs,
  log: MigrationLog,
  box: StateBox,
): Promise<MigrationOutcome> {
  const sourceProcesses = legacyEntryPath('processes.json', dirs.stateDir, dirs.dataDir);
  await assertNoLiveProcesses(sourceProcesses, options, box.state);
  assertNoActiveWork(options);
  // Never commit to a snapshot that no longer matches the legacy layout.
  const current = await scanLegacyLayout(dirs, 'prepared');
  if (!layoutMatchesRecord(current, record)) {
    throw new MigrationError('state_migration_failed', '旧布局在提交前发生变化，等待重新准备', {
      reason: 'source_changed',
      state: 'prepared',
    });
  }

  const committed: MigrationRecord = { ...record, state: 'committed' };
  await atomicWriteJson(stateMigrationFilePath(dirs.stateDir), committed);
  box.state = 'committed';
  await options.hooks?.afterCommitWritten?.();

  for (const entry of committed.entries) {
    await options.hooks?.beforeMoveEntry?.(entry);
    await moveEntryIdempotent(entry, committed, dirs);
    await options.hooks?.afterMoveEntry?.(entry);
  }
  logCompleted(log, 'migrate', dirs.generation, 'committed', committed.entries.length);
  return {
    status: 'migrated',
    state: 'committed',
    generation: dirs.generation,
    entries: committed.entries.length,
    migratedNow: true,
  };
}

async function freshMigration(
  options: MigrationOptions,
  dirs: MigrationDirs,
  log: MigrationLog,
  box: StateBox,
  scanState: MigrationState | 'none' = 'none',
): Promise<MigrationOutcome> {
  assertNoActiveWork(options);
  await cleanupTempGenerationDirs(dirs.stateDir, dirs.generation);
  await cleanupTempBackupDirs(dirs.stateDir);
  const { entries, checksums } = await scanLegacyLayout(dirs, scanState);
  await assertNoLiveProcesses(
    legacyEntryPath('processes.json', dirs.stateDir, dirs.dataDir),
    options,
    scanState === 'prepared' ? 'prepared' : 'none',
  );

  const stamp = await newMigrationStamp(dirs.stateDir, (options.now ?? Date.now)());
  const record: MigrationRecord = {
    version: 1,
    stamp,
    state: 'prepared',
    backupDir: path.join(BACKUPS_DIR, `${MIGRATION_BACKUP_PREFIX}${stamp}`),
    checksums,
    entries,
  };
  await atomicWriteJson(stateMigrationFilePath(dirs.stateDir), record);
  box.state = 'prepared';
  await options.hooks?.afterPreparedWritten?.();

  await ensureBackup(options, record, dirs);
  await validateBackupContent(record, dirs.stateDir);
  await buildGeneration(options, record, dirs);
  return commitAndMove(options, record, dirs, log, box);
}

async function resumePrepared(
  options: MigrationOptions,
  record: MigrationRecord,
  dirs: MigrationDirs,
  log: MigrationLog,
  box: StateBox,
): Promise<MigrationOutcome> {
  await cleanupTempGenerationDirs(dirs.stateDir, dirs.generation);
  await cleanupTempBackupDirs(dirs.stateDir);
  // The saved prepared record describes a snapshot taken earlier. A legacy
  // entry may have written while prepared (for example a legacy task-inventory
  // fix or a queue update), leaving the backup stale. Re-scan the current
  // layout before trusting the snapshot; on any difference drop the stale
  // backup/temp generation and re-prepare from the current files.
  const current = await scanLegacyLayout(dirs, 'prepared');
  if (!layoutMatchesRecord(current, record)) {
    await rmrfIfExists(generationDirPath(dirs.stateDir, dirs.generation)).catch(() => {});
    await rmrfIfExists(path.join(dirs.stateDir, record.backupDir)).catch(() => {});
    return freshMigration(options, dirs, log, box, 'prepared');
  }
  await ensureBackup(options, record, dirs);
  await validateBackupContent(record, dirs.stateDir);
  await buildGeneration(options, record, dirs);
  return commitAndMove(options, record, dirs, log, box);
}

async function resumeCommitted(
  options: MigrationOptions,
  record: MigrationRecord,
  dirs: MigrationDirs,
  log: MigrationLog,
): Promise<MigrationOutcome> {
  const genDir = generationDirPath(dirs.stateDir, dirs.generation);
  if ((await lstatOrNull(genDir)) === null) {
    throw new MigrationError('state_migration_failed', '已提交但新代目录缺失', {
      reason: 'generation_missing',
      state: 'committed',
      details: { generation: dirs.generation },
    });
  }
  await assertNoLiveProcesses(legacyEntryPath('processes.json', dirs.stateDir, dirs.dataDir), options, 'committed');
  if (record.entries.includes('processes.json')) {
    await assertNoLiveProcesses(migratedEntryPath(dirs.stateDir, record.stamp, 'processes.json'), options, 'committed');
  }
  const inspection = await inspectCommittedMoves(dirs.stateDir, dirs.dataDir, record);
  if (inspection.classification === 'inconsistent') {
    throw new MigrationError('state_migration_failed', '迁移状态不一致，需人工诊断或导出回退', {
      reason: 'move_inconsistent',
      state: 'committed',
      details: { entries: inspection.inconsistentEntries },
    });
  }
  if (inspection.classification === 'complete') {
    return {
      status: 'already_committed',
      state: 'committed',
      generation: dirs.generation,
      entries: record.entries.length,
      migratedNow: false,
    };
  }
  for (const entry of record.entries) {
    await options.hooks?.beforeMoveEntry?.(entry);
    await moveEntryIdempotent(entry, record, dirs);
    await options.hooks?.afterMoveEntry?.(entry);
  }
  logCompleted(log, 'migrate', dirs.generation, 'committed', record.entries.length);
  return {
    status: 'migrated',
    state: 'committed',
    generation: dirs.generation,
    entries: record.entries.length,
    migratedNow: true,
  };
}

export async function runStartupMigration(options: MigrationOptions): Promise<MigrationOutcome> {
  const dirs = dirsOf(options);
  const log = options.log ?? NOOP_LOG;
  const box: StateBox = { state: 'none' };
  // Every decision (already committed, prepared resume, committed resume,
  // fresh/rolled_back) is made while holding ops.lock, so a concurrent
  // export-legacy or legacy cleanup can never race a stale read.
  const lock = await acquireOpsLock(options, dirs.stateDir);
  if (!lock) {
    const initial = await readMigrationRecord(dirs.stateDir);
    const state: MigrationState | 'none' = initial.kind === 'ok' ? initial.record.state : 'none';
    box.state = state;
    logStarted(log, 'migrate', dirs.generation, state, state === 'prepared' || state === 'committed');
    logFailed(log, 'migrate', dirs.generation, state, 'ops_lock_busy');
    throw new MigrationError('state_migration_failed', '迁移未执行：ops.lock 被占用', {
      reason: 'ops_lock_busy',
      state,
    });
  }
  try {
    const current = await readMigrationRecord(dirs.stateDir);
    if (current.kind === 'invalid') {
      logStarted(log, 'migrate', dirs.generation, 'none', false);
      throw new MigrationError('state_migration_failed', `迁移状态文件无效（${current.reason}）`, {
        reason: 'state_file_invalid',
        state: 'none',
      });
    }
    const state: MigrationState | 'none' = current.kind === 'ok' ? current.record.state : 'none';
    box.state = state;
    const resume = state === 'prepared' || state === 'committed';
    const live = await probeLiveInstance(dirs.stateDir, undefined, options.selfPid);
    if (live.live) {
      logStarted(log, 'migrate', dirs.generation, state, resume);
      throw new MigrationError('state_migration_failed', '存在运行中的实例，迁移中止', {
        reason: 'instance_running',
        state,
      });
    }
    if (current.kind === 'ok' && current.record.state === 'committed') {
      const genDir = generationDirPath(dirs.stateDir, dirs.generation);
      if ((await lstatOrNull(genDir)) !== null) {
        const inspection = await inspectCommittedMoves(dirs.stateDir, dirs.dataDir, current.record);
        if (inspection.classification === 'complete') {
          return {
            status: 'already_committed',
            state: 'committed',
            generation: dirs.generation,
            entries: current.record.entries.length,
            migratedNow: false,
          };
        }
      }
      logStarted(log, 'migrate', dirs.generation, 'committed', true);
      return await resumeCommitted(options, current.record, dirs, log);
    }
    if (current.kind === 'ok' && current.record.state === 'prepared') {
      logStarted(log, 'migrate', dirs.generation, 'prepared', true);
      return await resumePrepared(options, current.record, dirs, log, box);
    }
    // absent or rolled_back: a fresh migration (rolled_back means the old
    // layout was exported back and the feature is being enabled again).
    logStarted(log, 'migrate', dirs.generation, state, false);
    return await freshMigration(options, dirs, log, box);
  } catch (error) {
    const reason = error instanceof MigrationError ? error.reason : errorReason(error, 'migration_failed');
    logFailed(log, 'migrate', dirs.generation, box.state, reason);
    if (error instanceof MigrationError) throw error;
    throw new MigrationError('state_migration_failed', `迁移失败（${reason}）`, {
      reason,
      state: box.state,
    });
  } finally {
    lock.release();
  }
}

export async function evaluateLegacyEntryGate(
  stateDir: string,
  options: { dataDir?: string } = {},
): Promise<LegacyGateDecision> {
  const resolvedStateDir = path.resolve(stateDir);
  const resolvedDataDir = path.resolve(options.dataDir ?? stateDir);
  const reading = await readMigrationRecord(resolvedStateDir);
  if (reading.kind === 'absent') return { allowed: true, state: 'none' };
  if (reading.kind === 'invalid') {
    return {
      allowed: false,
      state: 'none',
      code: 'state_migration_committed',
      reason: 'state_file_invalid',
      message:
        `旧入口拒绝启动（state_migration_committed：迁移状态文件不可读，${reading.reason}）。` +
        '请运行 hermit export-legacy --state-dir <STATE_DIR> 导出回退，或开启 F1（HERMIT_RUNNER_STORAGE=1）。',
    };
  }
  const { record } = reading;
  if (record.state === 'prepared' || record.state === 'rolled_back') {
    return { allowed: true, state: record.state };
  }
  const inspection = await inspectCommittedMoves(resolvedStateDir, resolvedDataDir, record);
  const reason =
    inspection.classification === 'complete'
      ? 'legacy_moved'
      : inspection.classification === 'half'
        ? 'move_incomplete'
        : 'move_inconsistent';
  return {
    allowed: false,
    state: 'committed',
    code: 'state_migration_committed',
    reason,
    inspection,
    message:
      `旧入口拒绝启动（state_migration_committed：${reason}）。` +
      '旧布局已迁移到新布局；请运行 hermit export-legacy --state-dir <STATE_DIR> 导出回退，' +
      '或开启 F1（HERMIT_RUNNER_STORAGE=1）使用新布局。',
  };
}
