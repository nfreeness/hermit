import { existsSync } from 'node:fs';
import { readFile as readFileAsync } from 'node:fs/promises';
import { readJson, writeJsonAtomic } from '../config.js';
import { processesFilePath } from '../runner/paths.js';
import { canWritePersistentState } from '../supervisor/writer-gate.js';
import {
  executableOf,
  groupAlive,
  groupStillOurs,
  isAlive,
  parseLstart,
  reapGroup,
  reapProcess,
  snapshot,
  type ProcessEntry,
  type ProcessSnapshot,
} from './tree.js';

/**
 * Breadcrumb of the processes this server started, so a crashed or killed
 * server can be cleaned up by the next one (or by the desktop shell).
 *
 * Only the process that owns this `STATE_DIR` writes to it; formal and dev
 * instances have separate directories and never sweep each other's children.
 */

type ProcessKind = 'claude' | 'terminal';

export interface ProcessRecord {
  id: string;
  kind: ProcessKind;
  pid: number;
  pgid: number;
  runId?: string;
  sessionId?: string;
  terminalId?: string;
  /** Command line as spawned; only its executable name is used for checks. */
  command: string;
  startedAt: string;
}

interface RegistryFile {
  processes: ProcessRecord[];
}

/** `startedAt` is recorded just after spawn; `lstart` has one-second precision. */
const START_SLACK_MS = 5_000;

function isRecord(value: unknown): value is ProcessRecord {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<ProcessRecord>;
  return (
    typeof record.id === 'string' &&
    (record.kind === 'claude' || record.kind === 'terminal') &&
    typeof record.pid === 'number' &&
    typeof record.pgid === 'number' &&
    typeof record.command === 'string' &&
    typeof record.startedAt === 'string'
  );
}

function recordsOf(file: RegistryFile): ProcessRecord[] {
  const list = Array.isArray(file.processes) ? file.processes : [];
  return list.filter(isRecord);
}

/** Parse a `{processes: []}` file body, dropping malformed records. */
export function parseProcessRecords(value: unknown): ProcessRecord[] {
  if (!value || typeof value !== 'object') return [];
  return recordsOf(value as RegistryFile);
}

function read(): ProcessRecord[] {
  return recordsOf(readJson<RegistryFile>(processesFilePath(), { processes: [] }));
}

async function readAsync(): Promise<ProcessRecord[]> {
  try {
    const file = JSON.parse(await readFileAsync(processesFilePath(), 'utf8')) as RegistryFile;
    return recordsOf(file);
  } catch {
    return [];
  }
}

function write(records: ProcessRecord[]): void {
  // A draining / trial / read-only API must not mutate persistent state; child
  // exit callbacks still fire there, so skip the breadcrumb write instead of
  // throwing into an event handler. The next writer's sweep reconciles it.
  if (!canWritePersistentState()) return;
  const file = processesFilePath();
  if (records.length === 0) {
    // Leave an empty registry behind rather than a stale one.
    if (existsSync(file)) writeJsonAtomic(file, { processes: [] });
    return;
  }
  writeJsonAtomic(file, { processes: records });
}

export function list(): ProcessRecord[] {
  return read();
}

export async function listAsync(): Promise<ProcessRecord[]> {
  return readAsync();
}

export function add(entry: ProcessRecord): void {
  const records = read().filter((record) => record.pid !== entry.pid && record.id !== entry.id);
  records.push(entry);
  write(records);
}

export function removeById(id: string): void {
  const records = read();
  const next = records.filter((record) => record.id !== id);
  if (next.length !== records.length) write(next);
}

interface SweepOptions {
  /** How long a terminated group gets before SIGKILL. */
  graceMs?: number;
  /**
   * Stop waiting after this long and let the rest of the sweep finish in the
   * background. Startup must stay inside the desktop shell's 10s readiness
   * window even when `ps` is slow; unsettled records stay for the next boot.
   */
  budgetMs?: number;
  /** Pre-taken process table; `null` means `ps` failed (tests can force it). */
  table?: ProcessSnapshot | null;
  /** Shared source for the post-grace identity check (tests can inject). */
  takeTable?: () => Promise<ProcessSnapshot | null>;
}

/**
 * Whether the live pid still runs the process recorded at spawn. The
 * executable name alone is too weak for terminals (`zsh` matches every shell);
 * the start time is what separates our incarnation from a recycled pid.
 */
export function sameProcess(entry: ProcessEntry, record: ProcessRecord): boolean {
  const expected = executableOf(record.command);
  if (expected && executableOf(entry.identity.command) !== expected) return false;
  const actual = entry.identity.startedAtMs ?? parseLstart(entry.identity.startToken);
  const recorded = Date.parse(record.startedAt);
  if (Number.isNaN(actual) || Number.isNaN(recorded)) return false;
  return Math.abs(actual - recorded) <= START_SLACK_MS;
}

/**
 * Kill whatever the previous incarnation of this server left running, then
 * drop the records that are settled.
 *
 * A pid whose executable or start time no longer matches the recorded one was
 * reused by an unrelated process: drop the entry, never signal that pid. A
 * group that still has members after its leader died is different — the kernel
 * keeps the pgid reserved while the group exists, so it can only be ours; that
 * is how MCP/tool children which ignored SIGTERM get caught at the next boot.
 *
 * A record whose `ps` lookups failed is kept for the next boot instead of being
 * cleared blindly (startup must stay under the desktop shell's 10s readiness
 * window). That is also why `reapProcess` reports whether it settled.
 *
 * The caller gets control back after `budgetMs` even if reaping is still in
 * flight; the remainder then finishes in the background and leaves the
 * registry untouched, so a late write cannot clobber a record added by a run
 * that started in the meantime.
 */
export async function sweepOrphans(options: SweepOptions = {}): Promise<void> {
  const records = read();
  if (records.length === 0) return;

  const budgetMs = options.budgetMs ?? 3_000;
  let expired = false;
  let timer: NodeJS.Timeout | undefined;
  const budget = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      expired = true;
      resolve();
    }, budgetMs);
  });
  try {
    await Promise.race([sweepRecords(records, options, () => expired), budget]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (expired) {
    console.warn(`[process] 启动清扫超过 ${budgetMs}ms，未完成的记录留到下次启动`);
  }
}

async function sweepRecords(records: ProcessRecord[], options: SweepOptions, expired: () => boolean): Promise<void> {
  const graceMs = options.graceMs ?? 700;
  const table = options.table !== undefined ? options.table : await snapshot();
  const source = options.takeTable ?? snapshot;
  let upgrade: Promise<ProcessSnapshot | null> | null = null;
  const takeTable = (): Promise<ProcessSnapshot | null> => (upgrade ??= source());

  const remaining = await Promise.all(
    records.map(async (record): Promise<ProcessRecord | null> => {
      try {
        const alive = isAlive(record.pid);
        if (!alive && !groupAlive(record.pgid)) return null;

        if (alive) {
          // `ps` failed or did not list the pid: keep the breadcrumb so the
          // next boot can retry instead of signalling an unverified pid.
          if (!table) return record;
          const entry = table.get(record.pid);
          if (!entry) return record;
          if (!sameProcess(entry, record)) {
            // The pid is somebody else's, and so may be its group id. Only act
            // when the table says this is the leaderless group we started (a
            // pgid stays reserved while members remain); a live leader that
            // started later than the record is not ours to touch.
            if (!groupAlive(record.pgid) || !groupStillOurs(table, record.pgid, Date.parse(record.startedAt))) {
              return null;
            }
            const settled = await reapGroup(record.pgid, {
              startedAt: Date.parse(record.startedAt),
              takeTable,
            });
            return settled ? null : record;
          }
        }

        const settled = await reapProcess(record.pid, record.pgid, {
          graceMs,
          startedAt: Date.parse(record.startedAt),
          table,
          takeTable,
        });
        return settled ? null : record;
      } catch {
        return record;
      }
    }),
  );

  // Past the budget the caller has already started listening; writing now
  // could race a new run's `add()`. The records stay and the next boot retries.
  if (expired()) return;
  write(remaining.filter((record): record is ProcessRecord => record !== null));
}

/**
 * Shutdown path: kill everything still registered. These entries come from
 * this very process, so the pid-reuse check is not needed; the shorter grace
 * is safe because the SDK already had its own window. The registry is cleared
 * only for records that settled, so a crash mid-way leaves breadcrumbs for the
 * next boot.
 */
export async function reapAll(options: SweepOptions = {}): Promise<void> {
  const records = read();
  if (records.length === 0) return;

  const graceMs = options.graceMs ?? 500;
  const table = options.table !== undefined ? options.table : await snapshot();
  const source = options.takeTable ?? snapshot;
  let upgrade: Promise<ProcessSnapshot | null> | null = null;
  const takeTable = (): Promise<ProcessSnapshot | null> => (upgrade ??= source());
  const ids = new Set(records.map((record) => record.id));
  const failed = new Set<string>();
  await Promise.allSettled(
    records.map(async (record) => {
      if (!isAlive(record.pid) && !groupAlive(record.pgid)) return;
      try {
        const settled = await reapProcess(record.pid, record.pgid, {
          graceMs,
          startedAt: Date.parse(record.startedAt),
          table,
          takeTable,
        });
        if (!settled) failed.add(record.id);
      } catch {
        failed.add(record.id);
      }
    }),
  );

  // Keep a record that appeared after the snapshot (a request that slipped in
  // just before shutdown) and anything we could not settle. Shutdown's hard
  // deadline still has the in-memory copy.
  const remaining = read().filter((record) => !ids.has(record.id) || failed.has(record.id));
  write(remaining);
}
