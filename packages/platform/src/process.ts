import { execFileSync, spawn as nodeSpawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  IDENTITY_START_SLACK_MS,
  createIdentityOps,
  isHermitServerCommand,
  isProcessAlive,
  parseLstart,
  recordedIdentityMatches,
  type AsyncExec,
  type ExecOutput,
  type HostPlatform,
  type IdentityOps,
  type ProcessEntry,
  type ProcessIdentity,
  type ProcessSnapshot,
  type ProcReader,
  type RecordedOwner,
  type SyncExec,
} from './identity.js';

/**
 * Verified process termination and process-tree helpers for POSIX and Windows.
 *
 * POSIX keeps the existing contract: a process group is only signalled with
 * `-pgid` when the recorded `pgid === pid`; SIGTERM is followed by a fresh
 * identity check before SIGKILL; unverifiable targets are left alone.
 *
 * Windows has no signals, no process groups and no `taskkill /T`. Every kill
 * is a positive-pid `process.kill(pid)` (TerminateProcess) preceded by a fresh
 * single-pid CIM identity lookup whose token must equal the snapshot/record
 * token. Queries that fail, time out, return an empty command line, or show a
 * changed token abort the remaining kills and report `unverifiable` / `false`.
 * Tree members are collected from snapshot ppid ancestry from a verified root;
 * CreationDate is only an auxiliary gate, never the sole reuse check.
 */

export type TerminatePhase = 'terminate' | 'force';
export type TerminateOutcome = 'done' | 'failed' | 'unverifiable';

export const POLL_MS = 50;
export const KILL_GRACE_MS = 1_500;
export const POST_KILL_MS = 500;
/** `lstart` has second precision; a leader started later than this is reused. */
export const LEADER_REUSE_SLACK_MS = 2_000;
export const WINDOWS_CREATION_SLACK_MS = 2_000;
const PORT_TIMEOUT_MS = 2_000;
const MAX_BUFFER = 4 * 1024 * 1024;

export interface VerifiedTarget extends RecordedOwner {
  pid: number;
  /** Token captured from the snapshot/record; must match the fresh lookup. */
  processStart?: string;
  startedAt?: string;
  startedAtMs?: number;
  command?: string;
}

export interface VerifiedTree {
  root: number;
  /** Targets ordered deepest-first; the root is last. */
  targets: VerifiedTarget[];
  startedAt?: number;
}

export interface ReapOptions {
  graceMs?: number;
  /** Epoch ms when the tree was spawned; a younger leader is a reused pid. */
  startedAt?: number;
  /** Start tokens from the pre-signal snapshot; only matching pids are killed. */
  identities?: Map<number, string>;
  table?: ProcessSnapshot | null;
  takeTable?: () => Promise<ProcessSnapshot | null>;
}

export interface ReapVerifiedOptions {
  graceMs?: number;
}

export interface GroupTarget {
  pgid: number;
  startedAt: number;
}

export interface KeepAwakeOptions {
  onWarn?: (message: string) => void;
}

export interface KeepAwakeHandle {
  stop(): void;
}

interface SpawnedKeepAwake {
  kill(signal?: NodeJS.Signals | number): unknown;
  unref?(): void;
  stdin?: { end?(): void; destroy?(): void } | null;
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export type SpawnProcessFn = (file: string, args: string[], options: Record<string, unknown>) => SpawnedKeepAwake;

export type KillFn = (pid: number, signal?: NodeJS.Signals | 0) => unknown;

export interface ProcessOpsOptions {
  platform?: HostPlatform;
  identity?: IdentityOps;
  exec?: AsyncExec;
  execSync?: SyncExec;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  proc?: ProcReader;
  kill?: KillFn;
  alive?: (pid: number) => boolean;
  sleep?: (ms: number) => Promise<void>;
  spawn?: SpawnProcessFn;
  pathExists?: (file: string) => boolean;
  warn?: (message: string) => void;
}

export interface ProcessOperations {
  readonly platform: HostPlatform;
  readonly identity: IdentityOps;
  snapshot(): Promise<ProcessSnapshot | null>;
  identityOf(pid: number): ProcessIdentity | null;
  isAlive(pid: number): boolean;
  groupAlive(pgid: number): boolean;
  listDescendants(rootPid: number): Promise<number[]>;
  groupStillOurs(table: ProcessSnapshot, groupId: number, startedAt?: number): boolean;
  collectGroups(table: ProcessSnapshot, roots: Array<{ pid: number; startedAt: number }>): GroupTarget[];
  killGroupNow(pgid: number, startedAt: number, table: ProcessSnapshot): void;
  reapPids(pids: number[], options?: ReapOptions): Promise<boolean>;
  reapGroup(pgid: number, options?: ReapOptions): Promise<boolean>;
  reapProcess(pid: number, pgid?: number, options?: ReapOptions): Promise<boolean>;
  terminateVerified(record: RecordedOwner, phase: TerminatePhase): Promise<TerminateOutcome>;
  reapVerified(targets: VerifiedTree, options?: ReapVerifiedOptions): Promise<boolean>;
  describePort(port: number): string | null;
  keepAwake(pid: number, options?: KeepAwakeOptions): KeepAwakeHandle | null;
  defaultShell(): { file: string; args: string[] };
}

function hostPlatform(): HostPlatform {
  return process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux';
}

function throwCode(error: unknown): string | number | undefined {
  return (error as { code?: string | number } | undefined)?.code;
}

function defaultSyncExec(
  file: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): ExecOutput {
  try {
    const stdout = execFileSync(file, args, {
      encoding: 'utf8',
      env: options.env,
      timeout: options.timeoutMs ?? PORT_TIMEOUT_MS,
      maxBuffer: MAX_BUFFER,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { stdout: stdout ?? '', stderr: '' };
  } catch (error) {
    const failure = error as { code?: string | number; message?: string };
    const wrapped = new Error(failure.message ?? String(error)) as Error & { code?: string | number };
    wrapped.code = failure.code;
    throw wrapped;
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

export interface CollectedTarget extends VerifiedTarget {
  depth: number;
}

/**
 * Snapshot-derived tree targets, deepest-first, including the root when
 * present. Missing intermediate entries mean their subtree is unreachable from
 * the root (skipped). CreationDate gates are auxiliary: members earlier than
 * the root (or earlier than record start minus slack) are excluded with their
 * subtree.
 */
export function collectTargets(
  table: ProcessSnapshot,
  rootPid: number,
  options: { startedAt?: number } = {},
): CollectedTarget[] {
  const children = new Map<number, ProcessEntry[]>();
  for (const entry of table.values()) {
    const list = children.get(entry.ppid);
    if (list) list.push(entry);
    else children.set(entry.ppid, [entry]);
  }
  const root = table.get(rootPid);
  const rootMs = root?.identity.startedAtMs;
  const results: CollectedTarget[] = [];
  const seen = new Set<number>();
  const queue: Array<{ entry: ProcessEntry; depth: number }> = [];
  if (root) queue.push({ entry: root, depth: 0 });
  else {
    // A dead leader can leave children whose ppid still points at it; those
    // are one level below the (missing) root.
    for (const child of children.get(rootPid) ?? []) queue.push({ entry: child, depth: 1 });
  }
  while (queue.length > 0) {
    const { entry, depth } = queue.shift()!;
    if (seen.has(entry.pid)) continue;
    seen.add(entry.pid);
    const entryMs = entry.identity.startedAtMs;
    const recordStart = options.startedAt;
    if (
      entry.pid !== rootPid &&
      recordStart !== undefined &&
      Number.isFinite(recordStart) &&
      entryMs !== undefined &&
      entryMs < recordStart - WINDOWS_CREATION_SLACK_MS
    ) {
      continue;
    }
    if (
      entry.pid !== rootPid &&
      rootMs !== undefined &&
      entryMs !== undefined &&
      entryMs + WINDOWS_CREATION_SLACK_MS < rootMs
    ) {
      continue;
    }
    results.push({
      pid: entry.pid,
      processStart: entry.identity.startToken,
      startedAtMs: entryMs,
      command: entry.identity.command,
      depth,
    });
    for (const child of children.get(entry.pid) ?? []) {
      queue.push({ entry: child, depth: depth + 1 });
    }
  }
  return results.sort((a, b) => b.depth - a.depth);
}

/** Window group membership for platforms without process groups. */
function treeMembers(table: ProcessSnapshot, rootPid: number): ProcessEntry[] {
  const found: ProcessEntry[] = [];
  const root = table.get(rootPid);
  if (root) found.push(root);
  for (const pid of descendantsOf(table, rootPid)) {
    const entry = table.get(pid);
    if (entry) found.push(entry);
  }
  return found;
}

export function parseNetstatWindowsOutput(stdout: string, port: number): string | null {
  const matches: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 5 || parts[0]?.toUpperCase() !== 'TCP') continue;
    const local = parts[1] ?? '';
    const state = parts[3] ?? '';
    if (!local.endsWith(`:${port}`)) continue;
    if (state.toUpperCase() !== 'LISTENING') continue;
    matches.push(trimmed);
  }
  return matches.length > 0 ? matches.join('\n') : null;
}

export function filterSsOutput(stdout: string, port: number): string | null {
  const matches: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.trim().split(/\s+/);
    if (parts.length < 4) continue;
    const local = parts[3] ?? '';
    if (!local.endsWith(`:${port}`)) continue;
    matches.push(line.trim());
  }
  return matches.length > 0 ? matches.join('\n') : null;
}

export function createProcessOps(options: ProcessOpsOptions = {}): ProcessOperations {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const platform = options.platform ?? options.identity?.platform ?? hostPlatform();
  const identity =
    options.identity ??
    createIdentityOps({
      platform,
      exec: options.exec,
      execSync: options.execSync,
      env,
      now,
      proc: options.proc,
      alive: options.alive,
    });
  const defaultKill: KillFn = (pid, signal) => process.kill(pid, signal);
  const kill = options.kill ?? defaultKill;
  const alive = options.alive ?? isProcessAlive;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const syncExec = options.execSync ?? defaultSyncExec;
  const spawnProcess: SpawnProcessFn =
    options.spawn ?? ((file, args, spawnOptions) => nodeSpawn(file, args, spawnOptions) as unknown as SpawnedKeepAwake);
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const pathExists = options.pathExists ?? defaultPathExists(env, platform);

  const isAlive = (pid: number): boolean => alive(pid);

  const signalPid = (pid: number, signal: NodeJS.Signals): boolean => {
    try {
      kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  };

  const signalGroup = (pgid: number, signal: NodeJS.Signals): boolean => {
    try {
      kill(-pgid, signal);
      return true;
    } catch {
      return false;
    }
  };

  const groupAlivePosix = (pgid: number): boolean => {
    if (!Number.isInteger(pgid) || pgid <= 0) return false;
    try {
      kill(-pgid, 0);
      return true;
    } catch {
      return false;
    }
  };

  const groupAlive = (pgid: number): boolean => {
    if (!Number.isInteger(pgid) || pgid <= 0) return false;
    if (platform !== 'win32') return groupAlivePosix(pgid);
    const table = identity.snapshotSync();
    if (!table) return true; // cannot tell: stay conservative
    return treeMembers(table, pgid).length > 0;
  };

  const listDescendants = async (rootPid: number): Promise<number[]> => {
    if (!Number.isInteger(rootPid) || rootPid <= 0) return [];
    const table = await identity.snapshot();
    return table ? descendantsOf(table, rootPid) : [];
  };

  const groupStillOurs = (table: ProcessSnapshot, groupId: number, startedAt?: number): boolean => {
    let members: ProcessEntry[];
    if (platform === 'win32') members = treeMembers(table, groupId);
    else members = [...table.values()].filter((entry) => entry.groupId === groupId);
    if (members.length === 0) return false;
    if (startedAt === undefined) return true;
    const leader = table.get(groupId);
    if (!leader) return true;
    const started = leader.identity.startedAtMs ?? parseLstart(leader.identity.startToken);
    return Number.isNaN(started) || started <= startedAt + LEADER_REUSE_SLACK_MS;
  };

  const collectGroups = (table: ProcessSnapshot, roots: Array<{ pid: number; startedAt: number }>): GroupTarget[] => {
    const found = new Map<number, number>();
    for (const root of roots) {
      for (const pid of [root.pid, ...descendantsOf(table, root.pid)]) {
        const entry = table.get(pid);
        if (!entry) continue;
        const groupId = entry.groupId ?? root.pid;
        if (found.has(groupId)) continue;
        const leader = table.get(groupId);
        const started = leader ? (leader.identity.startedAtMs ?? parseLstart(leader.identity.startToken)) : Number.NaN;
        found.set(groupId, Number.isNaN(started) ? root.startedAt : started);
      }
    }
    return [...found].map(([pgid, startedAt]) => ({ pgid, startedAt }));
  };

  const killGroupNow = (pgid: number, startedAt: number, table: ProcessSnapshot): void => {
    if (platform === 'win32') return;
    if (!groupAlivePosix(pgid)) return;
    if (!groupStillOurs(table, pgid, startedAt)) return;
    signalGroup(pgid, 'SIGKILL');
  };

  const waitGone = async (gone: () => boolean, timeoutMs: number): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (gone()) return true;
      const left = deadline - Date.now();
      if (left <= 0) return false;
      await sleep(Math.min(POLL_MS, left));
    }
  };

  const takeTableOf = (reapOptions: ReapOptions): (() => Promise<ProcessSnapshot | null>) =>
    reapOptions.takeTable ?? identity.snapshot;

  const reapPidsPosix = async (pids: number[], reapOptions: ReapOptions): Promise<boolean> => {
    const graceMs = reapOptions.graceMs ?? KILL_GRACE_MS;
    const targets = [...new Set(pids)].filter((pid) => isAlive(pid)).reverse();
    if (targets.length === 0) return true;

    for (const pid of targets) signalPid(pid, 'SIGTERM');
    if (await waitGone(() => !targets.some(isAlive), graceMs)) return true;

    let survivors = targets.filter(isAlive);
    if (reapOptions.identities) {
      const table = await takeTableOf(reapOptions)();
      if (!table) return false;
      survivors = survivors.filter((pid) => {
        const recorded = reapOptions.identities!.get(pid);
        return recorded !== undefined && table.get(pid)?.identity.startToken === recorded;
      });
    }
    if (survivors.length === 0) return true;

    for (const pid of survivors) signalPid(pid, 'SIGKILL');
    await waitGone(() => !survivors.some(isAlive), POST_KILL_MS);
    return !survivors.some(isAlive);
  };

  const reapGroupPosix = async (pgid: number, reapOptions: ReapOptions): Promise<boolean> => {
    if (!groupAlivePosix(pgid)) return true;
    const graceMs = reapOptions.graceMs ?? KILL_GRACE_MS;
    signalGroup(pgid, 'SIGTERM');
    if (await waitGone(() => !groupAlivePosix(pgid), graceMs)) return true;

    const table = await takeTableOf(reapOptions)();
    if (!table) return false;
    if (!groupStillOurs(table, pgid, reapOptions.startedAt)) return true;
    signalGroup(pgid, 'SIGKILL');
    await waitGone(() => !groupAlivePosix(pgid), POST_KILL_MS);
    return !groupAlivePosix(pgid);
  };

  const reapProcessPosix = async (
    pid: number,
    pgid: number | undefined,
    reapOptions: ReapOptions,
  ): Promise<boolean> => {
    if (!Number.isInteger(pid) || pid <= 0) return true;
    const take = takeTableOf(reapOptions);
    let cached: Promise<ProcessSnapshot | null> | null = null;
    const takeShared = (): Promise<ProcessSnapshot | null> => (cached ??= take());
    const table = reapOptions.table !== undefined ? reapOptions.table : await takeShared();
    const descendants = table ? descendantsOf(table, pid) : [];
    const identities = new Map<number, string>();
    if (table) {
      for (const candidate of [pid, ...descendants]) {
        const entry = table.get(candidate);
        if (entry) identities.set(candidate, entry.identity.startToken);
      }
    }
    const subOptions: ReapOptions = { ...reapOptions, identities, takeTable: takeShared };
    const group = pgid && pgid > 0 ? pgid : pid;
    // Only signal `-pgid` when the group id is the process id itself; a record
    // whose pgid differs must not reach an outer group.
    const groupPromise = group === pid ? reapGroupPosix(group, subOptions) : Promise.resolve(true);
    const [groupSettled, pidsSettled] = await Promise.all([
      groupPromise,
      reapPidsPosix([pid, ...descendants], subOptions),
    ]);
    return groupSettled && pidsSettled && table !== null;
  };

  const observeOrNull = async (pid: number): Promise<'absent' | 'unverifiable' | ProcessIdentity> => {
    const observed = await identity.observeAsync(pid);
    if (observed.status === 'absent') return 'absent';
    if (observed.status === 'unverifiable') return 'unverifiable';
    return observed.identity;
  };

  const reapVerifiedDetailed = async (
    tree: VerifiedTree,
    reapOptions: ReapVerifiedOptions = {},
  ): Promise<{ settled: boolean; outcome: TerminateOutcome }> => {
    const graceMs = reapOptions.graceMs ?? KILL_GRACE_MS;
    const unique = new Map<number, VerifiedTarget>();
    for (const target of tree.targets) {
      if (!Number.isInteger(target.pid) || target.pid <= 0) continue;
      if (!unique.has(target.pid)) unique.set(target.pid, target);
    }
    // Preserve caller order (deepest-first), root last.
    let targets = [...unique.values()].filter((target) => isAlive(target.pid));
    if (targets.length === 0) return { settled: true, outcome: 'done' };

    if (platform !== 'win32') {
      const verified: VerifiedTarget[] = [];
      for (const target of targets) {
        const observed = await observeOrNull(target.pid);
        if (observed === 'absent') continue;
        if (observed === 'unverifiable') return { settled: false, outcome: 'unverifiable' };
        const record: RecordedOwner = {
          pid: target.pid,
          ...(target.processStart ? { processStart: target.processStart } : {}),
          ...(target.startedAt ? { startedAt: target.startedAt } : {}),
        };
        if (!recordedIdentityMatches(record, observed)) {
          if (!target.processStart && target.startedAtMs !== undefined && observed.startedAtMs !== undefined) {
            if (Math.abs(observed.startedAtMs - target.startedAtMs) > IDENTITY_START_SLACK_MS) {
              return { settled: false, outcome: 'unverifiable' };
            }
          } else {
            return { settled: false, outcome: 'unverifiable' };
          }
        }
        verified.push(target);
      }
      targets = verified;
      if (targets.length === 0) return { settled: true, outcome: 'done' };
      for (const target of targets) {
        const observed = await observeOrNull(target.pid);
        if (observed === 'unverifiable') return { settled: false, outcome: 'unverifiable' };
        if (observed === 'absent') continue;
        const record: RecordedOwner = {
          pid: target.pid,
          ...(target.processStart ? { processStart: target.processStart } : {}),
        };
        if (target.processStart && !recordedIdentityMatches(record, observed)) {
          return { settled: false, outcome: 'unverifiable' };
        }
        signalPid(target.pid, 'SIGTERM');
      }
      if (await waitGone(() => !targets.some((target) => isAlive(target.pid)), graceMs)) {
        return { settled: true, outcome: 'done' };
      }
      for (const target of targets.filter((candidate) => isAlive(candidate.pid))) {
        const observed = await observeOrNull(target.pid);
        if (observed === 'unverifiable') return { settled: false, outcome: 'unverifiable' };
        if (observed === 'absent') continue;
        if (
          target.processStart &&
          !recordedIdentityMatches({ pid: target.pid, processStart: target.processStart }, observed)
        ) {
          continue;
        }
        signalPid(target.pid, 'SIGKILL');
      }
      await waitGone(() => !targets.some((target) => isAlive(target.pid)), POST_KILL_MS);
      const settled = !targets.some((target) => isAlive(target.pid));
      return { settled, outcome: settled ? 'done' : 'failed' };
    }

    // Preflight: every target must have a fresh identity matching its token
    // before any kill happens. Missing/changed tokens abort the whole batch so
    // a replaced intermediate node can never lead to killing its subtree.
    for (const target of targets) {
      if (!target.processStart) return { settled: false, outcome: 'unverifiable' };
      const observed = await observeOrNull(target.pid);
      if (observed === 'absent' || observed === 'unverifiable') return { settled: false, outcome: 'unverifiable' };
      if (observed.startToken !== target.processStart) return { settled: false, outcome: 'unverifiable' };
    }

    const killed: VerifiedTarget[] = [];
    for (const target of targets) {
      const observed = await observeOrNull(target.pid);
      if (observed === 'unverifiable') return { settled: false, outcome: 'unverifiable' };
      if (observed === 'absent') continue;
      if (observed.startToken !== target.processStart) return { settled: false, outcome: 'unverifiable' };
      try {
        kill(target.pid, 'SIGTERM');
        killed.push(target);
      } catch (error) {
        if (throwCode(error) === 'ESRCH') continue;
        return { settled: false, outcome: 'failed' };
      }
    }
    if (killed.length === 0) return { settled: true, outcome: 'done' };
    if (await waitGone(() => !killed.some((target) => isAlive(target.pid)), graceMs)) {
      return { settled: true, outcome: 'done' };
    }
    const survivors = killed.filter((target) => isAlive(target.pid));
    for (const target of survivors) {
      const observed = await observeOrNull(target.pid);
      if (observed === 'unverifiable') return { settled: false, outcome: 'unverifiable' };
      if (observed === 'absent') continue;
      if (observed.startToken !== target.processStart) return { settled: false, outcome: 'unverifiable' };
      try {
        kill(target.pid, 'SIGKILL');
      } catch (error) {
        if (throwCode(error) !== 'ESRCH') return { settled: false, outcome: 'failed' };
      }
    }
    await waitGone(() => !survivors.some((target) => isAlive(target.pid)), POST_KILL_MS);
    const settled = !survivors.some((target) => isAlive(target.pid));
    return { settled, outcome: settled ? 'done' : 'failed' };
  };

  const reapVerified = async (tree: VerifiedTree, reapOptions: ReapVerifiedOptions = {}): Promise<boolean> => {
    const result = await reapVerifiedDetailed(tree, reapOptions);
    return result.settled;
  };

  const windowsTargetsForTree = (
    table: ProcessSnapshot,
    rootPid: number,
    opts: { startedAt?: number; identities?: Map<number, string> } = {},
  ): CollectedTarget[] | null => {
    const targets = collectTargets(table, rootPid, { startedAt: opts.startedAt });
    if (targets.length === 0) return [];
    const root = table.get(rootPid);
    if (root && targets[targets.length - 1]?.pid !== rootPid) return null;
    for (const target of targets) {
      const recordedToken = opts.identities?.get(target.pid);
      if (recordedToken !== undefined && recordedToken !== target.processStart) return null;
    }
    return targets;
  };

  const windowsReapTree = async (rootPid: number, reapOptions: ReapOptions, pgid?: number): Promise<boolean> => {
    const take = takeTableOf(reapOptions);
    const table = reapOptions.table !== undefined ? reapOptions.table : await take();
    if (!table) return false;
    const targets = windowsTargetsForTree(table, rootPid, {
      startedAt: reapOptions.startedAt,
      identities: reapOptions.identities,
    });
    if (!targets) return false;
    if (targets.length === 0) return !isAlive(rootPid);
    if (!table.get(rootPid) && isAlive(rootPid)) return false;
    const root = table.get(rootPid);
    const rootMs = root?.identity.startedAtMs;
    if (
      reapOptions.startedAt !== undefined &&
      rootMs !== undefined &&
      rootMs > reapOptions.startedAt + LEADER_REUSE_SLACK_MS
    ) {
      // A newer leader means the pid was reused; never touch that tree.
      return true;
    }
    void pgid;
    return reapVerified(
      {
        root: rootPid,
        targets: targets.map((target) => ({
          pid: target.pid,
          processStart: target.processStart,
          startedAtMs: target.startedAtMs,
          command: target.command,
        })),
        startedAt: reapOptions.startedAt,
      },
      { graceMs: reapOptions.graceMs },
    );
  };

  const reapPids = async (pids: number[], reapOptions: ReapOptions = {}): Promise<boolean> => {
    if (platform !== 'win32') return reapPidsPosix(pids, reapOptions);
    if (!reapOptions.identities) return false;
    const targets: VerifiedTarget[] = [];
    for (const pid of [...new Set(pids)].reverse()) {
      if (!isAlive(pid)) continue;
      const token = reapOptions.identities.get(pid);
      if (!token) return false;
      targets.push({ pid, processStart: token });
    }
    if (targets.length === 0) return true;
    return reapVerified(
      { root: pids[0] ?? 0, targets, startedAt: reapOptions.startedAt },
      { graceMs: reapOptions.graceMs },
    );
  };

  const reapGroup = async (pgid: number, reapOptions: ReapOptions = {}): Promise<boolean> => {
    if (platform !== 'win32') return reapGroupPosix(pgid, reapOptions);
    if (!Number.isInteger(pgid) || pgid <= 0) return true;
    return windowsReapTree(pgid, reapOptions, pgid);
  };

  const reapProcess = async (pid: number, pgid?: number, reapOptions: ReapOptions = {}): Promise<boolean> => {
    if (platform !== 'win32') return reapProcessPosix(pid, pgid, reapOptions);
    if (!Number.isInteger(pid) || pid <= 0) return true;
    return windowsReapTree(pid, reapOptions, pgid);
  };

  const terminateVerified = async (record: RecordedOwner, phase: TerminatePhase): Promise<TerminateOutcome> => {
    if (!Number.isInteger(record.pid) || record.pid <= 0) return 'unverifiable';
    if (platform !== 'win32') {
      const observed = await observeOrNull(record.pid);
      if (observed === 'absent') return 'done';
      if (observed === 'unverifiable') return 'unverifiable';
      if (!recordedIdentityMatches(record, observed)) return 'unverifiable';
      const signal: NodeJS.Signals = phase === 'force' ? 'SIGKILL' : 'SIGTERM';
      try {
        kill(record.pid, signal);
        return 'done';
      } catch (error) {
        return throwCode(error) === 'ESRCH' ? 'done' : 'failed';
      }
    }
    const table = await identity.snapshot();
    if (!table) return 'unverifiable';
    const root = table.get(record.pid);
    if (!root) return 'unverifiable';
    if (!isHermitServerCommand(root.identity.command)) return 'unverifiable';
    if (!record.processStart || root.identity.startToken !== record.processStart) return 'unverifiable';
    const targets = collectTargets(table, record.pid, {
      startedAt: record.startedAt ? Date.parse(record.startedAt) : undefined,
    });
    if (targets.length === 0 || targets[targets.length - 1]?.pid !== record.pid) return 'unverifiable';
    const result = await reapVerifiedDetailed({
      root: record.pid,
      targets: targets.map((target) => ({
        pid: target.pid,
        processStart: target.processStart,
        startedAtMs: target.startedAtMs,
        command: target.command,
      })),
      startedAt: record.startedAt ? Date.parse(record.startedAt) : undefined,
    });
    return result.settled ? 'done' : result.outcome === 'unverifiable' ? 'unverifiable' : 'failed';
  };

  const describePort = (port: number): string | null => {
    if (!Number.isInteger(port) || port <= 0) return null;
    if (platform === 'win32') {
      try {
        const { stdout } = syncExec('netstat', ['-ano', '-p', 'tcp'], { timeoutMs: PORT_TIMEOUT_MS });
        const parsed = parseNetstatWindowsOutput(stdout, port);
        if (parsed) return parsed;
      } catch {
        /* fall back to PowerShell */
      }
      try {
        const script = `Get-NetTCPConnection -State Listen -LocalPort ${port} | Select-Object LocalAddress,LocalPort,OwningProcess | Format-Table -AutoSize | Out-String`;
        const { stdout } = syncExec(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
          { timeoutMs: PORT_TIMEOUT_MS },
        );
        const text = stdout.trim();
        return text.length > 0 ? text : null;
      } catch {
        return null;
      }
    }
    try {
      const { stdout } = syncExec('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN'], {
        timeoutMs: PORT_TIMEOUT_MS,
      });
      const text = stdout.trim();
      if (text.length > 0) return text;
    } catch {
      /* lsof missing or no listener */
    }
    try {
      const { stdout } = syncExec('ss', ['-ltnp'], { timeoutMs: PORT_TIMEOUT_MS });
      return filterSsOutput(stdout, port);
    } catch {
      return null;
    }
  };

  let keepAwakeUnavailable = false;
  let keepAwakeWarned = false;

  const keepAwake = (pid: number, keepOptions: KeepAwakeOptions = {}): KeepAwakeHandle | null => {
    if (!Number.isInteger(pid) || pid <= 0) return null;
    if (keepAwakeUnavailable) return null;
    const onWarn = keepOptions.onWarn ?? warn;
    const warnOnce = (reason: string, detail?: unknown): void => {
      keepAwakeUnavailable = true;
      if (keepAwakeWarned) return;
      keepAwakeWarned = true;
      const suffix = detail instanceof Error ? `: ${detail.message}` : detail ? `: ${String(detail)}` : '';
      onWarn(`[platform] keep-awake unavailable (${reason})${suffix}; skipping`);
    };
    let stopped = false;
    let child: SpawnedKeepAwake;
    try {
      if (platform === 'darwin') {
        child = spawnProcess('/usr/bin/caffeinate', ['-i', '-s', '-w', String(pid)], {
          env,
          stdio: 'ignore',
          windowsHide: true,
        });
      } else if (platform === 'linux') {
        child = spawnProcess(
          'systemd-inhibit',
          ['--what=idle:sleep', '--who=Hermit', '--why=Hermit server keeps awake', '--mode=block', 'cat'],
          { env, stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true },
        );
      } else {
        const script = [
          'Add-Type -TypeDefinition \'using System; using System.Runtime.InteropServices; public static class HermitSleepGuard { [DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint esFlags); }\';',
          '[HermitSleepGuard]::SetThreadExecutionState(0x80000001) | Out-Null;',
          `Wait-Process -Id ${pid} -ErrorAction SilentlyContinue;`,
          '[HermitSleepGuard]::SetThreadExecutionState(0x80000000) | Out-Null;',
        ].join(' ');
        child = spawnProcess(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
          { env, stdio: 'ignore', windowsHide: true },
        );
      }
    } catch (error) {
      warnOnce('spawn failed', error);
      return null;
    }
    child.on?.('error', (error) => {
      if (!stopped) warnOnce('command missing or failed', error);
    });
    if (platform === 'linux') {
      child.on?.('exit', (code) => {
        if (!stopped && typeof code === 'number' && code !== 0) {
          warnOnce('systemd-inhibit exited', `code ${code}`);
        }
      });
    }
    const stop = (): void => {
      if (stopped) return;
      stopped = true;
      try {
        child.stdin?.end?.();
      } catch {
        /* ignore */
      }
      try {
        child.stdin?.destroy?.();
      } catch {
        /* ignore */
      }
      try {
        child.kill('SIGTERM');
      } catch {
        /* already gone */
      }
    };
    return { stop };
  };

  const defaultShell = (): { file: string; args: string[] } => {
    if (platform !== 'win32') {
      const shell = env.SHELL?.trim();
      return { file: shell && shell.length > 0 ? shell : '/bin/bash', args: ['-l'] };
    }
    const comspec = (env.ComSpec ?? env.COMSPEC ?? '').trim();
    if (comspec.length > 0) return { file: comspec, args: ['/K'] };
    for (const candidate of ['pwsh.exe', 'powershell.exe']) {
      if (pathExists(candidate)) return { file: candidate, args: ['-NoLogo'] };
    }
    return { file: 'cmd.exe', args: ['/K'] };
  };

  return {
    platform,
    identity,
    snapshot: () => identity.snapshot(),
    identityOf: (pid) => identity.identityOf(pid),
    isAlive,
    groupAlive,
    listDescendants,
    groupStillOurs,
    collectGroups,
    killGroupNow,
    reapPids,
    reapGroup,
    reapProcess,
    terminateVerified,
    reapVerified,
    describePort,
    keepAwake,
    defaultShell,
  };
}

function defaultPathExists(env: NodeJS.ProcessEnv, platform: HostPlatform): (file: string) => boolean {
  return (file: string): boolean => {
    if (path.isAbsolute(file) || file.includes('/') || file.includes('\\')) return existsSync(file);
    const pathValue = env.PATH ?? env.Path ?? '';
    const dirs = pathValue.split(path.delimiter).filter(Boolean);
    const extensions =
      platform === 'win32' ? ['', ...(env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)] : [''];
    for (const dir of dirs) {
      for (const extension of extensions) {
        if (existsSync(path.join(dir, `${file}${extension}`))) return true;
      }
    }
    return false;
  };
}

/** POSIX/Windows-safe signal target: only `-pgid` when pgid === pid on POSIX. */
export function resolveSignalTarget(
  pid: number,
  pgid?: number | null,
  platform: HostPlatform = hostPlatform(),
): number {
  if (platform !== 'win32' && pgid !== undefined && pgid !== null && pgid === pid && pgid > 0) return -pgid;
  return pid;
}

export function signalTarget(
  pid: number,
  signal: NodeJS.Signals | number,
  pgid?: number | null,
  platform: HostPlatform = hostPlatform(),
  killFn: KillFn = (targetPid, targetSignal) => process.kill(targetPid, targetSignal),
): boolean {
  try {
    killFn(resolveSignalTarget(pid, pgid, platform), signal as NodeJS.Signals);
    return true;
  } catch {
    return false;
  }
}

/** Executable name of a command line, for pid-reuse checks. */
export function executableOf(command: string | null | undefined): string {
  if (!command) return '';
  const first = command.trim().split(/\s+/)[0] ?? '';
  return path.basename(first).toLowerCase();
}

const DEFAULT_PROCESS_OPS = createProcessOps();

export function snapshot(): Promise<ProcessSnapshot | null> {
  return DEFAULT_PROCESS_OPS.snapshot();
}

export function isAlive(pid: number): boolean {
  return DEFAULT_PROCESS_OPS.isAlive(pid);
}

export function groupAlive(pgid: number): boolean {
  return DEFAULT_PROCESS_OPS.groupAlive(pgid);
}

export function listDescendants(rootPid: number): Promise<number[]> {
  return DEFAULT_PROCESS_OPS.listDescendants(rootPid);
}

export function groupStillOurs(table: ProcessSnapshot, groupId: number, startedAt?: number): boolean {
  return DEFAULT_PROCESS_OPS.groupStillOurs(table, groupId, startedAt);
}

export function collectGroups(table: ProcessSnapshot, roots: Array<{ pid: number; startedAt: number }>): GroupTarget[] {
  return DEFAULT_PROCESS_OPS.collectGroups(table, roots);
}

export function killGroupNow(pgid: number, startedAt: number, table: ProcessSnapshot): void {
  DEFAULT_PROCESS_OPS.killGroupNow(pgid, startedAt, table);
}

export function reapPids(pids: number[], options: ReapOptions = {}): Promise<boolean> {
  return DEFAULT_PROCESS_OPS.reapPids(pids, options);
}

export function reapGroup(pgid: number, options: ReapOptions = {}): Promise<boolean> {
  return DEFAULT_PROCESS_OPS.reapGroup(pgid, options);
}

export function reapProcess(pid: number, pgid?: number, options: ReapOptions = {}): Promise<boolean> {
  return DEFAULT_PROCESS_OPS.reapProcess(pid, pgid, options);
}

export function terminateVerified(record: RecordedOwner, phase: TerminatePhase): Promise<TerminateOutcome> {
  return DEFAULT_PROCESS_OPS.terminateVerified(record, phase);
}

export function reapVerified(targets: VerifiedTree, options?: ReapVerifiedOptions): Promise<boolean> {
  return DEFAULT_PROCESS_OPS.reapVerified(targets, options);
}

export function describePort(port: number): string | null {
  return DEFAULT_PROCESS_OPS.describePort(port);
}

export function keepAwake(pid: number, options?: KeepAwakeOptions): KeepAwakeHandle | null {
  return DEFAULT_PROCESS_OPS.keepAwake(pid, options);
}

export function defaultShell(): { file: string; args: string[] } {
  return DEFAULT_PROCESS_OPS.defaultShell();
}
