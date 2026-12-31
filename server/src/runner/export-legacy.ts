import { randomBytes } from 'node:crypto';
import { lstat, open, readdir, readFile, rm, rename } from 'node:fs/promises';
import path from 'node:path';
import { createHostAdapter, type HostAdapter } from '@hermit/platform';
import { acquireRuntimeOpsLock, type RuntimeLockHandle } from '@hermit/runtime/gc';
import { parseProcessRecords } from '../process/registry.js';
import { errorReason } from './outbox.js';
import {
  countUnackedCriticalOutbox,
  evaluateRunnerIdle,
  readRevokePendingCount,
  type RunnerIdleInput,
} from './idle.js';
import {
  checksumPath,
  copyEntry,
  findLiveProcessRecords,
  generationDirPath,
  legacyEntryPath,
  MigrationError,
  probeLiveInstance,
  readMigrationRecord,
  stateMigrationFilePath,
  type LegacyEntry,
  type MigrationLog,
  type MigrationRecord,
  type MigrationState,
  type ProcessLookup,
} from './migration.js';

/**
 * Export rollback (architecture §5.4 step 4) and `hermit export-legacy`.
 *
 * Only when no runner work is active: the current generation's
 * queue/runs/processes/task-inventory are copied back to the legacy paths,
 * verified, `state-migration.json` becomes `rolled_back`, and the new
 * generation directory is removed. Backups and `migrated-legacy/` stay.
 * Any failure before the state write leaves `committed` untouched.
 */
export interface ExportLegacyOptions {
  stateDir: string;
  dataDir?: string;
  generation?: number;
  host?: HostAdapter;
  now?: () => number;
  lockWaitMs?: number;
  log?: MigrationLog;
  lookup?: ProcessLookup;
  /** In-memory work counts a CLI cannot observe (tests also use this). */
  activeWork?: Partial<RunnerIdleInput>;
  hooks?: {
    afterExportWritten?(entry: LegacyEntry): void | Promise<void>;
    beforeStateWrite?(): void | Promise<void>;
  };
}

export interface ExportLegacyResult {
  ok: true;
  result: 'exported' | 'no_export_needed' | 'already_rolled_back';
  state: MigrationState | 'none';
  generation: number;
  exported: LegacyEntry[];
  cleanedGeneration: boolean;
}

const EXPORT_ENTRIES: readonly LegacyEntry[] = ['queue.json', 'runs.json', 'processes.json', 'task-inventory'];
const NOOP_LOG: MigrationLog = { info: () => {}, warn: () => {} };

function errorCode(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return typeof code === 'string' ? code : undefined;
}

async function lstatOrNull(target: string): Promise<Awaited<ReturnType<typeof lstat>> | null> {
  try {
    return await lstat(target);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw error;
  }
}

async function rmrfIfExists(target: string): Promise<void> {
  await rm(target, { recursive: true, force: true });
}

async function acquireOpsLock(options: ExportLegacyOptions, stateDir: string): Promise<RuntimeLockHandle | null> {
  const host = options.host ?? createHostAdapter({ home: stateDir, defaultHome: stateDir, now: options.now });
  return acquireRuntimeOpsLock({ home: stateDir }, host, {
    waitMs: options.lockWaitMs ?? 3_000,
    ...(options.now ? { now: options.now } : {}),
  });
}

async function readJsonFileIfExists(file: string): Promise<{ exists: boolean; value?: unknown; reason?: string }> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    const code = errorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') return { exists: false };
    return { exists: true, reason: 'unreadable' };
  }
  try {
    return { exists: true, value: JSON.parse(text) };
  } catch {
    return { exists: true, reason: 'parse_failed' };
  }
}

async function countTreeEntries(dir: string): Promise<number> {
  let total = 0;
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) total += await countTreeEntries(path.join(dir, entry.name));
    else total += 1;
  }
  return total;
}

function fail(
  reason: string,
  message: string,
  state: MigrationState | 'none',
  details?: Record<string, unknown>,
): never {
  throw new MigrationError('export_legacy_failed', message, { reason, state, ...(details ? { details } : {}) });
}

function logStarted(log: MigrationLog, generation: number, state: MigrationState | 'none'): void {
  log.info('state_migration_started', {
    action: 'export_legacy',
    generation,
    state,
    result: 'started',
  });
}

function logFailed(log: MigrationLog, generation: number, state: MigrationState | 'none', reason: string): void {
  log.warn('state_migration_failed', {
    action: 'export_legacy',
    generation,
    state,
    reason,
    result: 'failed',
  });
}

function logCompleted(log: MigrationLog, generation: number, entries: number): void {
  log.info('state_migration_completed', {
    action: 'export_legacy',
    generation,
    state: 'rolled_back',
    entries,
    result: 'completed',
  });
}

async function writeRolledBack(stateDir: string, record: MigrationRecord): Promise<void> {
  const next: MigrationRecord = { ...record, state: 'rolled_back' };
  const file = stateMigrationFilePath(stateDir);
  // Reuse the migration module's atomic writer through a tiny local copy to
  // keep permissions (0600) and temp+rename semantics identical.
  const temp = `${file}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(temp, 'wx', 0o600);
    await handle.writeFile(`${JSON.stringify(next, null, 2)}\n`, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await rename(temp, file);
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

async function exportCommitted(
  options: ExportLegacyOptions,
  record: MigrationRecord,
  stateDir: string,
  dataDir: string,
  generation: number,
  log: MigrationLog,
  lock: RuntimeLockHandle,
): Promise<ExportLegacyResult> {
  const genDir = generationDirPath(stateDir, generation);
  try {
    const live = await probeLiveInstance(stateDir);
    const blockers: string[] = [];
    if (live.live) blockers.push('server_running');

    const processesReading = await readJsonFileIfExists(path.join(genDir, 'processes.json'));
    if (processesReading.exists) {
      if (processesReading.reason || !processesReading.value || typeof processesReading.value !== 'object') {
        fail('invalid_generation', '当前代际的 processes.json 无法解析', 'committed');
      }
      const raw = processesReading.value as Record<string, unknown>;
      if (!Array.isArray(raw.processes)) {
        fail('invalid_generation', '当前代际的 processes.json 形状无效', 'committed');
      }
      const records = parseProcessRecords(processesReading.value);
      const liveProcesses = await findLiveProcessRecords(records, options.lookup);
      if (liveProcesses.length > 0) blockers.push('live_processes');
    }

    const queueReading = await readJsonFileIfExists(path.join(genDir, 'queue.json'));
    let queuedMessages = 0;
    if (queueReading.exists) {
      if (queueReading.reason) fail('invalid_generation', '当前代际的 queue.json 无法解析', 'committed');
      const raw = queueReading.value as Record<string, unknown> | null;
      if (!raw || typeof raw !== 'object' || !Array.isArray(raw.queues)) {
        fail('invalid_generation', '当前代际的 queue.json 形状无效', 'committed');
      }
      for (const queue of raw.queues) {
        if (queue && typeof queue === 'object') {
          const items = (queue as { items?: unknown }).items;
          if (Array.isArray(items)) queuedMessages += items.length;
        }
      }
    }

    const runsReading = await readJsonFileIfExists(path.join(genDir, 'runs.json'));
    let activeRuns = 0;
    if (runsReading.exists) {
      if (runsReading.reason) fail('invalid_generation', '当前代际的 runs.json 无法解析', 'committed');
      const raw = runsReading.value as Record<string, unknown> | null;
      if (!raw || typeof raw !== 'object' || !Array.isArray(raw.runs)) {
        fail('invalid_generation', '当前代际的 runs.json 形状无效', 'committed');
      }
      activeRuns = raw.runs.length;
    }

    const spoolPath = path.join(genDir, 'run-spool');
    const spoolStat = await lstatOrNull(spoolPath);
    let spoolEntries = 0;
    if (spoolStat?.isDirectory()) spoolEntries = await countTreeEntries(spoolPath).catch(() => 1);
    if (spoolEntries > 0) blockers.push('run_spool_nonempty');

    const revokePending = await readRevokePendingCount(stateDir);
    const unackedCriticalOutbox = await countUnackedCriticalOutbox({ stateDir, generation });
    const extra = options.activeWork ?? {};
    const idleInput: RunnerIdleInput = {
      activeRuns: Math.max(activeRuns, extra.activeRuns ?? 0),
      backgroundTasks: extra.backgroundTasks ?? 0,
      monitorObligations: extra.monitorObligations ?? 0,
      pendingCards: extra.pendingCards ?? 0,
      queuedMessages: Math.max(queuedMessages, extra.queuedMessages ?? 0),
      terminals: extra.terminals ?? 0,
      activeExports: extra.activeExports ?? 0,
      activeResyncs: extra.activeResyncs ?? 0,
      revokePending: Math.max(revokePending, extra.revokePending ?? 0),
      unackedCriticalOutbox: Math.max(unackedCriticalOutbox, extra.unackedCriticalOutbox ?? 0),
    };
    const decision = evaluateRunnerIdle(idleInput);
    const idleBlockers = decision.reasons.map((reason) => reason.code as string);
    const allBlockers = [...blockers, ...idleBlockers];
    if (allBlockers.length > 0 || !decision.canExitIdle) {
      fail('active_work', '存在活跃工作，禁止导出回退', 'committed', {
        blockers: allBlockers,
        idle: decision.reasons,
        liveInstance: live.live,
        spoolEntries,
      });
    }

    // Every exported entry must exist in the new generation. Optional entries
    // that never existed (not in `entries`) are normally absent too; if the
    // new generation created one since, it is exported as well.
    const present: LegacyEntry[] = [];
    for (const entry of EXPORT_ENTRIES) {
      const source = path.join(genDir, entry);
      const stat = await lstatOrNull(source);
      if (!stat) {
        if (record.entries.includes(entry)) {
          fail('generation_incomplete', `当前代际缺少待导出条目（${entry}）`, 'committed', { entry });
        }
        continue;
      }
      if (entry === 'task-inventory' ? !stat.isDirectory() : !stat.isFile()) {
        fail('invalid_generation', `当前代际条目类型不符（${entry}）`, 'committed', { entry });
      }
      present.push(entry);
    }

    for (const entry of present) {
      const source = path.join(genDir, entry);
      const target = legacyEntryPath(entry, stateDir, dataDir);
      const sourceChecksum = await checksumPath(source).catch(() => null);
      if (!sourceChecksum) fail('export_failed', `读取待导出条目失败（${entry}）`, 'committed', { entry });
      // A legacy target must be absent, hold the same content as the exported
      // source, or still hold the migration snapshot (idempotent move). Any
      // other content belongs to a legacy entry that wrote after preparation;
      // overwriting it silently would lose that data.
      if (await lstatOrNull(target)) {
        const targetChecksum = await checksumPath(target).catch(() => null);
        if (targetChecksum !== sourceChecksum && targetChecksum !== record.checksums[entry]) {
          fail('legacy_target_changed', `旧目标已存在且内容与迁移快照不同（${entry}），拒绝覆盖`, 'committed', {
            entry,
          });
        }
      }
      const temp = `${target}.export-${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
      try {
        await copyEntry(source, temp);
        if ((await checksumPath(temp).catch(() => null)) !== sourceChecksum) {
          fail('export_verify_failed', `导出副本校验失败（${entry}）`, 'committed', { entry });
        }
        await rmrfIfExists(target);
        await rename(temp, target);
        if ((await checksumPath(target).catch(() => null)) !== sourceChecksum) {
          fail('export_verify_failed', `导出目标校验失败（${entry}）`, 'committed', { entry });
        }
      } catch (error) {
        await rmrfIfExists(temp).catch(() => {});
        if (error instanceof MigrationError) throw error;
        fail(errorReason(error, 'export_failed'), `导出条失败（${entry}）`, 'committed', { entry });
      }
      await options.hooks?.afterExportWritten?.(entry);
    }

    await options.hooks?.beforeStateWrite?.();
    try {
      await writeRolledBack(stateDir, record);
    } catch (error) {
      fail(errorReason(error, 'state_write_failed'), '写入 rolled_back 状态失败', 'committed');
    }

    let cleanedGeneration = false;
    try {
      await rmrfIfExists(genDir);
      cleanedGeneration = true;
    } catch (error) {
      logFailed(log, generation, 'rolled_back', 'cleanup_failed');
      throw new MigrationError(
        'export_legacy_failed',
        '已导出并标记回退，但清理新代目录失败；可重新运行 export-legacy 清理',
        {
          reason: 'cleanup_failed',
          state: 'rolled_back',
          details: { error: errorReason(error, 'cleanup_failed') },
        },
      );
    }
    logCompleted(log, generation, present.length);
    return {
      ok: true,
      result: 'exported',
      state: 'rolled_back',
      generation,
      exported: present,
      cleanedGeneration,
    };
  } catch (error) {
    if (error instanceof MigrationError && error.reason === 'cleanup_failed') throw error;
    const reason = error instanceof MigrationError ? error.reason : errorReason(error, 'export_failed');
    logFailed(log, generation, 'committed', reason);
    if (error instanceof MigrationError) throw error;
    throw new MigrationError('export_legacy_failed', `导出回退失败（${reason}）`, {
      reason,
      state: 'committed',
    });
  } finally {
    lock.release();
  }
}

export async function exportLegacy(options: ExportLegacyOptions): Promise<ExportLegacyResult> {
  const stateDir = path.resolve(options.stateDir);
  const dataDir = path.resolve(options.dataDir ?? options.stateDir);
  const generation = options.generation ?? 1;
  const log = options.log ?? NOOP_LOG;
  const reading = await readMigrationRecord(stateDir);
  if (reading.kind === 'invalid') {
    logFailed(log, generation, 'none', 'state_file_invalid');
    throw new MigrationError('export_legacy_failed', `迁移状态文件无效（${reading.reason}）`, {
      reason: 'state_file_invalid',
      state: 'none',
    });
  }
  if (reading.kind === 'absent' || reading.record.state === 'prepared') {
    return {
      ok: true,
      result: 'no_export_needed',
      state: reading.kind === 'absent' ? 'none' : reading.record.state,
      generation,
      exported: [],
      cleanedGeneration: false,
    };
  }
  const genDir = generationDirPath(stateDir, generation);
  if (reading.record.state === 'rolled_back' && !(await lstatOrNull(genDir))) {
    return {
      ok: true,
      result: 'already_rolled_back',
      state: 'rolled_back',
      generation,
      exported: [],
      cleanedGeneration: false,
    };
  }

  // Every decision that writes legacy files, changes state, or deletes the new
  // generation happens under ops.lock after re-reading the state record.
  const lock = await acquireOpsLock(options, stateDir);
  if (!lock) {
    const state = reading.record.state;
    logStarted(log, generation, state);
    logFailed(log, generation, state, 'ops_lock_busy');
    throw new MigrationError('export_legacy_failed', '导出回退未执行：ops.lock 被占用', {
      reason: 'ops_lock_busy',
      state,
    });
  }
  let handedOff = false;
  try {
    const latest = await readMigrationRecord(stateDir);
    if (latest.kind === 'invalid') {
      logFailed(log, generation, reading.record.state, 'state_file_invalid');
      throw new MigrationError('export_legacy_failed', `迁移状态文件无效（${latest.reason}）`, {
        reason: 'state_file_invalid',
        state: reading.record.state,
      });
    }
    if (latest.kind === 'absent' || latest.record.state === 'prepared') {
      return {
        ok: true,
        result: 'no_export_needed',
        state: latest.kind === 'absent' ? 'none' : latest.record.state,
        generation,
        exported: [],
        cleanedGeneration: false,
      };
    }
    if (latest.record.state === 'rolled_back') {
      let cleanedGeneration = false;
      try {
        if (await lstatOrNull(genDir)) {
          await rmrfIfExists(genDir);
          cleanedGeneration = true;
        }
      } catch (error) {
        logFailed(log, generation, 'rolled_back', 'cleanup_failed');
        throw new MigrationError(
          'export_legacy_failed',
          `清理残留新代目录失败（${errorReason(error, 'cleanup_failed')}）`,
          {
            reason: 'cleanup_failed',
            state: 'rolled_back',
          },
        );
      }
      return {
        ok: true,
        result: 'already_rolled_back',
        state: 'rolled_back',
        generation,
        exported: [],
        cleanedGeneration,
      };
    }
    logStarted(log, generation, 'committed');
    handedOff = true;
    return await exportCommitted(options, latest.record, stateDir, dataDir, generation, log, lock);
  } finally {
    if (!handedOff) lock.release();
  }
}
