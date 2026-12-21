import { execFile, execFileSync } from 'node:child_process';
import path from 'node:path';
import { childProcessEnv } from './host-env.js';

/**
 * Process-group reaping for the children a run owns.
 *
 * A run's Claude Code process starts MCP servers and Bash tool children of its
 * own. Killing only the direct child leaves those behind, so every process we
 * spawn is a process-group leader and is torn down as a group.
 *
 * None of the waiting below runs on the event loop: signals are sent
 * synchronously (so an abort that exits immediately still delivered the
 * request), the grace period is a chain of short timers, and the only I/O is
 * an async `ps` snapshot. A child that ignores SIGTERM must never be able to
 * stall HTTP/WS, the terminal, or the shutdown deadline.
 *
 * A `ps` failure is reported as `null`, never as an empty table: the difference
 * is "nothing is running" versus "we cannot tell", and only the former may
 * justify deleting the breadcrumb that lets the next boot retry.
 */

const SUPPORTED = process.platform === 'darwin' || process.platform === 'linux';
const PS_TIMEOUT_MS = 2_000;
const PS_MAX_BUFFER = 16 * 1024 * 1024;
const POLL_MS = 50;
const KILL_GRACE_MS = 1_500;
const POST_KILL_MS = 500;
/** `lstart` has second precision; a leader started later than this is reused. */
const LEADER_REUSE_SLACK_MS = 2_000;

let warned = false;
let psWarned = false;

function supported(): boolean {
  if (SUPPORTED) return true;
  if (!warned) {
    warned = true;
    console.warn('[process] 进程回收只在 macOS/Linux 生效，已跳过');
  }
  return false;
}

export interface ProcessEntry {
  pid: number;
  ppid: number;
  pgid: number;
  /** Start time as printed by `ps -o lstart=`; stable identity for a pid. */
  lstart: string;
  command: string;
}

export type ProcessSnapshot = Map<number, ProcessEntry>;

// Force the C locale so `lstart` is always `Fri Oct 30 10:43:16 2026`
// (the default locale puts the day before the month), and UTC so the field
// does not shift by an hour when a run outlives a DST switch.
function psEnv(): NodeJS.ProcessEnv {
  return childProcessEnv(process.env, { LC_ALL: 'C', TZ: 'UTC' });
}

function runPs(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'ps',
      args,
      {
        encoding: 'utf8',
        timeout: PS_TIMEOUT_MS,
        maxBuffer: PS_MAX_BUFFER,
        env: psEnv(),
      },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      },
    );
  });
}

const LSTART_PATTERN = String.raw`\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4}`;
const PS_LINE = new RegExp(`^\\s*(\\d+)\\s+(\\d+)\\s+(\\d+)\\s+(${LSTART_PATTERN})\\s+(.*)$`);
const PS_IDENTITY_LINE = new RegExp(`^\\s*(${LSTART_PATTERN})\\s+(.*)$`);

/** Epoch ms of a `ps -o lstart=` value. `ps` runs with TZ=UTC, so parse as UTC. */
export function parseLstart(lstart: string): number {
  const utc = Date.parse(`${lstart} UTC`);
  return Number.isNaN(utc) ? Date.parse(lstart) : utc;
}

export interface ProcessIdentity {
  /** `ps -o lstart=` start time: a stable identity for a pid. */
  lstart: string;
  command: string;
}

/**
 * Synchronous identity lookup for one pid (ownership files are read and
 * written synchronously at startup/exit). `null` when the pid is gone, `ps`
 * failed, or the platform is unsupported — callers cannot prove a mismatch
 * from `null`.
 */
export function processIdentityOf(pid: number): ProcessIdentity | null {
  if (!SUPPORTED || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    const stdout = execFileSync('ps', ['-p', String(pid), '-o', 'lstart=,command='], {
      encoding: 'utf8',
      timeout: PS_TIMEOUT_MS,
      maxBuffer: PS_MAX_BUFFER,
      env: psEnv(),
    });
    for (const line of stdout.split('\n')) {
      const match = PS_IDENTITY_LINE.exec(line);
      if (match) {
        return { lstart: match[1]!.replace(/\s+/g, ' '), command: match[2]!.trim() };
      }
    }
    return null;
  } catch {
    return null;
  }
}

/** pid -> process table entry. `null` when `ps` is unavailable or failed. */
export async function snapshot(): Promise<ProcessSnapshot | null> {
  if (!supported()) return null;
  try {
    const stdout = await runPs(['-A', '-o', 'pid=,ppid=,pgid=,lstart=,command=']);
    const table: ProcessSnapshot = new Map();
    for (const line of stdout.split('\n')) {
      const match = PS_LINE.exec(line);
      if (!match) continue;
      const pid = Number(match[1]);
      table.set(pid, {
        pid,
        ppid: Number(match[2]),
        pgid: Number(match[3]),
        lstart: match[4].replace(/\s+/g, ' '),
        command: match[5].trim(),
      });
    }
    return table;
  } catch {
    if (!psWarned) {
      psWarned = true;
      console.warn('[process] 读取进程表失败（ps），本轮回收跳过');
    }
    return null;
  }
}

export function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: alive but owned by someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function groupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
}

function signalPid(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    /* already gone */
  }
}

function signalGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch {
    /* already gone */
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Non-blocking poll. Resolves true as soon as `gone()` does. */
async function waitGone(gone: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (gone()) return true;
    const left = deadline - Date.now();
    if (left <= 0) return false;
    await delay(Math.min(POLL_MS, left));
  }
}

function descendantsOf(table: ProcessSnapshot, rootPid: number): number[] {
  const children = new Map<number, number[]>();
  for (const entry of table.values()) {
    const list = children.get(entry.ppid);
    if (list) list.push(entry.pid);
    else children.set(entry.ppid, [entry.pid]);
  }

  const seen = new Set<number>();
  const queue = [rootPid];
  const descendants: number[] = [];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const child of children.get(current) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      descendants.push(child);
      queue.push(child);
    }
  }
  return descendants;
}

/** Every descendant of `rootPid`, shallowest first. Empty when `ps` fails. */
export async function listDescendants(rootPid: number): Promise<number[]> {
  if (!supported() || !Number.isInteger(rootPid) || rootPid <= 0) return [];
  const table = await snapshot();
  return table ? descendantsOf(table, rootPid) : [];
}

interface ReapOptions {
  graceMs?: number;
  /** Epoch ms when the tree was spawned; a younger leader is a reused pid. */
  startedAt?: number;
  /** Start times from the pre-signal snapshot; only matching pids are killed. */
  identities?: Map<number, string>;
  /** Reuse a snapshot the caller already took (sweep/shutdown batch). */
  table?: ProcessSnapshot | null;
  /**
   * Source for the post-grace identity check. Batch callers share one memoized
   * source so N records cost one `ps`; tests inject a failing one.
   */
  takeTable?: () => Promise<ProcessSnapshot | null>;
}

/**
 * The group still existed at the last check, but we waited for it, so its id
 * may have been recycled. A brand-new leader has a start time after ours; a
 * group that outlived its leader still holds its pgid, so it is ours.
 */
export function groupStillOurs(table: ProcessSnapshot, pgid: number, startedAt?: number): boolean {
  const members = [...table.values()].filter((entry) => entry.pgid === pgid);
  if (members.length === 0) return false;
  if (startedAt === undefined) return true;
  const leader = table.get(pgid);
  if (!leader) return true;
  const started = parseLstart(leader.lstart);
  return Number.isNaN(started) || started <= startedAt + LEADER_REUSE_SLACK_MS;
}

function takeTableOf(options: ReapOptions): () => Promise<ProcessSnapshot | null> {
  return options.takeTable ?? snapshot;
}

/**
 * SIGTERM then SIGKILL a known set of pids. `pids` is shallowest first; signals
 * go deepest first so a dying parent cannot orphan its children mid-sweep.
 *
 * Returns whether the pids are settled: gone, or proven not to be ours. A pid
 * that is still alive but whose start time no longer matches the snapshot is
 * not ours any more; it is left alone and counts as settled.
 */
export async function reapPids(pids: number[], options: ReapOptions = {}): Promise<boolean> {
  if (!supported()) return true;
  const graceMs = options.graceMs ?? KILL_GRACE_MS;
  const targets = [...new Set(pids)].filter((pid) => isAlive(pid)).reverse();
  if (targets.length === 0) return true;

  for (const pid of targets) signalPid(pid, 'SIGTERM');
  if (await waitGone(() => !targets.some(isAlive), graceMs)) return true;

  let survivors = targets.filter(isAlive);
  if (options.identities) {
    const table = await takeTableOf(options)();
    // Without a fresh table we cannot prove identity, and killing a recycled
    // pid is worse than retrying next boot.
    if (!table) return false;
    survivors = survivors.filter((pid) => {
      const recorded = options.identities!.get(pid);
      return recorded !== undefined && table.get(pid)?.lstart === recorded;
    });
  }
  if (survivors.length === 0) return true;

  for (const pid of survivors) signalPid(pid, 'SIGKILL');
  // A killed child can linger as a zombie until its new parent reaps it.
  await waitGone(() => !survivors.some(isAlive), POST_KILL_MS);
  return !survivors.some(isAlive);
}

/** SIGTERM then SIGKILL a whole process group. Missing group is not an error. */
export async function reapGroup(pgid: number, options: ReapOptions = {}): Promise<boolean> {
  if (!supported() || !groupAlive(pgid)) return true;
  const graceMs = options.graceMs ?? KILL_GRACE_MS;

  // No await before this line: an abort handler that exits immediately still
  // delivers the request before the process goes away.
  signalGroup(pgid, 'SIGTERM');
  if (await waitGone(() => !groupAlive(pgid), graceMs)) return true;

  const table = await takeTableOf(options)();
  if (!table) return false;
  if (!groupStillOurs(table, pgid, options.startedAt)) return true;
  signalGroup(pgid, 'SIGKILL');
  await waitGone(() => !groupAlive(pgid), POST_KILL_MS);
  return !groupAlive(pgid);
}

/**
 * Snapshot descendants, kill the group, then mop up anything that escaped it
 * (a child that called `setsid` before the group signal). `pgid` defaults to
 * `pid`; a terminal passes its shell pid.
 *
 * The snapshot happens before any signal on purpose: a terminal shell's
 * foreground job has its own pgid, so once the shell dies the job is
 * reparented and can no longer be found by ancestry.
 *
 * Returns whether both halves settled; callers keep the breadcrumb otherwise.
 */
export async function reapProcess(pid: number, pgid?: number, options: ReapOptions = {}): Promise<boolean> {
  if (!supported() || !Number.isInteger(pid) || pid <= 0) return true;

  const take = takeTableOf(options);
  let cached: Promise<ProcessSnapshot | null> | null = null;
  const takeShared = (): Promise<ProcessSnapshot | null> => (cached ??= take());
  const table = options.table !== undefined ? options.table : await takeShared();
  const descendants = table ? descendantsOf(table, pid) : [];
  const identities = new Map<number, string>();
  if (table) {
    for (const candidate of [pid, ...descendants]) {
      const entry = table.get(candidate);
      if (entry) identities.set(candidate, entry.lstart);
    }
  }

  const reapOptions: ReapOptions = { ...options, identities, takeTable: takeShared };
  const group = pgid && pgid > 0 ? pgid : pid;
  const [groupSettled, pidsSettled] = await Promise.all([
    reapGroup(group, reapOptions),
    reapPids([pid, ...descendants], reapOptions),
  ]);
  // Without a pre-signal table the descendants are unknown, so nothing here
  // can claim the tree is settled.
  return groupSettled && pidsSettled && table !== null;
}

interface GroupTarget {
  pgid: number;
  startedAt: number;
}

/**
 * Groups covering `roots` and their descendants in a snapshot. Used by the
 * shutdown deadline: a terminal's foreground job runs in its own group, which
 * the recorded shell pgid cannot reach once the shell is gone.
 */
export function collectGroups(table: ProcessSnapshot, roots: Array<{ pid: number; startedAt: number }>): GroupTarget[] {
  const found = new Map<number, number>();
  for (const root of roots) {
    for (const pid of [root.pid, ...descendantsOf(table, root.pid)]) {
      const entry = table.get(pid);
      if (!entry || found.has(entry.pgid)) continue;
      const leader = table.get(entry.pgid);
      const started = leader ? parseLstart(leader.lstart) : Number.NaN;
      found.set(entry.pgid, Number.isNaN(started) ? root.startedAt : started);
    }
  }
  return [...found].map(([pgid, startedAt]) => ({ pgid, startedAt }));
}

/**
 * Shutdown deadline only: SIGKILL a group if `table` proves it is the one we
 * started. No waiting afterwards — the process is about to exit.
 */
export function killGroupNow(pgid: number, startedAt: number, table: ProcessSnapshot): void {
  if (!supported() || !groupAlive(pgid)) return;
  if (!groupStillOurs(table, pgid, startedAt)) return;
  signalGroup(pgid, 'SIGKILL');
}

/** Executable name of a command line, for pid-reuse checks. */
export function executableOf(command: string | null | undefined): string {
  if (!command) return '';
  const first = command.trim().split(/\s+/)[0] ?? '';
  return path.basename(first).toLowerCase();
}
