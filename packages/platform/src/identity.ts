import { execFile, execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, unlinkSync } from 'node:fs';

/**
 * Process identity, liveness and ownership-file classification for the three
 * supported host platforms.
 *
 * macOS uses `ps -o lstart=,command=` (UTF-8 locale, TZ=UTC). Linux prefers
 * `/proc` (last `)` split, btime / uptime fallback, USER_HZ=100) and falls
 * back to `ps`; both unavailable reads as `null`. Windows asks PowerShell for
 * a projected `Get-CimInstance Win32_Process` row with UTC ISO creation time
 * and a command line; an empty command line cannot identify a process and is
 * reported as `null` (callers stay conservative).
 *
 * This module deliberately has no runtime imports besides Node built-ins so
 * `.mjs` build/install scripts can import it directly with Node's type
 * stripping (no tsx loader required).
 */

export type HostPlatform = 'darwin' | 'linux' | 'win32';

/** Host OS family used by the platform adapters; anything not darwin/win32 is linux. */
export function hostPlatform(): HostPlatform {
  return process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux';
}

export interface ProcessIdentity {
  /** Stable per-platform identity token: normalized lstart, linux:b:s or win32:ms. */
  startToken: string;
  /** Comparable start time in epoch milliseconds (for legacy record tolerance). */
  startedAtMs?: number;
  command: string;
}

export interface ProcessEntry {
  pid: number;
  ppid: number;
  /** POSIX process group id; `null` on Windows (no process groups). */
  groupId: number | null;
  identity: ProcessIdentity;
}

export type ProcessSnapshot = Map<number, ProcessEntry>;

export interface RecordedOwner {
  pid: number;
  /** Legacy field: process start time recorded just after spawn. */
  startedAt?: string;
  /** Identity token of the recorded process (`ps lstart` legacy or new token). */
  processStart?: string;
}

export interface InstanceLockRecord extends RecordedOwner {
  bootId: string;
  startedAt: string;
}

export interface ClaimLookup {
  alive(pid: number): boolean;
  identityOf(pid: number): ProcessIdentity | null;
}

export type ClaimStatus = 'live' | 'stale' | 'unverifiable';

export interface AsyncExecOptions {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxBuffer?: number;
  cwd?: string;
  input?: string;
}

export interface ExecOutput {
  stdout: string;
  stderr: string;
}

export type AsyncExec = (file: string, args: string[], options?: AsyncExecOptions) => Promise<ExecOutput>;
export type SyncExec = (file: string, args: string[], options?: AsyncExecOptions) => ExecOutput;

export interface ProcReader {
  readText(path: string): string | null;
  readBuffer(path: string): Buffer | null;
  list(path: string): string[] | null;
}

export interface IdentityContext {
  platform: HostPlatform;
  exec?: AsyncExec;
  execSync?: SyncExec;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  proc?: ProcReader;
  alive?: (pid: number) => boolean;
}

/** `lstart` has second precision; `startedAt` is taken slightly after exec. */
export const IDENTITY_START_SLACK_MS = 10_000;

const PS_TIMEOUT_MS = 2_000;
const PS_MAX_BUFFER = 16 * 1024 * 1024;
export const WINDOWS_CIM_TIMEOUT_MS = 4_000;

const LSTART_PATTERN = String.raw`\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4}`;
const PS_LINE = new RegExp(`^\\s*(\\d+)\\s+(\\d+)\\s+(\\d+)\\s+(${LSTART_PATTERN})\\s+(.*)$`);
const PS_IDENTITY_LINE = new RegExp(`^\\s*(${LSTART_PATTERN})\\s+(.*)$`);
const LEGACY_LSTART_RE = /^\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4}$/;

/** Epoch ms of a `ps -o lstart=` value; `ps` runs with TZ=UTC, so parse as UTC. */
export function parseLstart(lstart: string): number {
  const utc = Date.parse(`${lstart} UTC`);
  return Number.isNaN(utc) ? Date.parse(lstart) : utc;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: alive but owned by someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function normalizeLstart(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

function normalizedCommand(command: string): string {
  return String(command ?? '')
    .replace(/\s+/g, ' ')
    .replace(/\\/g, '/');
}

/** Role value from `--role=<value>` or `--role <value>`, when present. */
export function parseCommandRole(command: string): string | null {
  const match = /(?:^|\s)--role(?:=|\s+)([^\s]+)/.exec(normalizedCommand(command));
  return match?.[1] ?? null;
}

function namesRoleEntry(normalized: string, role: 'api' | 'runner'): boolean {
  return new RegExp(`(?:^|\\s)(?:\\S*\\/)?roles\\/${role}-main\\.ts(?:\\s|$)`).test(normalized);
}

function namesServerIndex(normalized: string): boolean {
  return /(?:^|\s)(?:\S*\/)?src\/index\.ts(?:\s|$)/.test(normalized);
}

/**
 * Whether a command line belongs to a Hermit server process. Accepts `/` and
 * `\` separators (Windows `node.exe --import tsx ...\server\src\index.ts`),
 * the relative `pnpm dev|start` form, the packaged Electron form, and the
 * supervised role entries `roles/api-main.ts` / `roles/runner-main.ts`.
 */
export function isHermitServerCommand(command: string): boolean {
  const normalized = normalizedCommand(command);
  if (namesServerIndex(normalized)) {
    if (/\btsx\b/.test(normalized)) return true;
    return /(?:^|\/)server\/src\/index\.ts(?:\s|$)/.test(normalized) && /hermit/i.test(normalized);
  }
  for (const role of ['api', 'runner'] as const) {
    if (!namesRoleEntry(normalized, role)) continue;
    if (/\btsx\b/.test(normalized)) return true;
    if (
      new RegExp(`(?:^|/)server/src/roles/${role}-main\\.ts(?:\\s|$)`).test(normalized) &&
      (/hermit/i.test(normalized) || new RegExp(`--role(?:=|\\s+)${role}(?:\\s|$)`).test(normalized))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Whether a command line is the anchor entry acting as Supervisor: `src/index.ts`
 * with `--role=supervisor` or without any role. Role entries (`--role=api|runner`)
 * and `roles/*-main.ts` are not Supervisor commands.
 */
export function isHermitSupervisorCommand(command: string): boolean {
  const normalized = normalizedCommand(command);
  if (!isHermitServerCommand(normalized)) return false;
  if (namesRoleEntry(normalized, 'api') || namesRoleEntry(normalized, 'runner')) return false;
  if (!namesServerIndex(normalized)) return false;
  const role = parseCommandRole(normalized);
  return role === null || role === 'supervisor';
}

/** Whether a command line is one of the API/Runner role process forms. */
export function isHermitRoleCommand(command: string, role?: 'api' | 'runner'): boolean {
  const normalized = normalizedCommand(command);
  if (isHermitServerCommand(normalized)) {
    const explicit = parseCommandRole(normalized);
    const namedRole = namesRoleEntry(normalized, 'api')
      ? 'api'
      : namesRoleEntry(normalized, 'runner')
        ? 'runner'
        : null;
    const effective = namedRole ?? (explicit === 'api' || explicit === 'runner' ? explicit : null);
    if (effective !== null) return role === undefined || effective === role;
  }
  if (role !== undefined) {
    return isHermitServerCommand(normalized) && parseCommandRole(normalized) === role;
  }
  return false;
}

function psEnv(platform: HostPlatform, env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  // Keep lstart English while preserving UTF-8 command lines: the C locale
  // escapes non-ASCII paths (e.g. Chinese state directories) into `M-...`,
  // which breaks runtime-descriptor matching for those homes.
  const locale = platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8';
  return { ...(env ?? process.env), LC_ALL: locale, TZ: 'UTC' };
}

function defaultAsyncExec(file: string, args: string[], options: AsyncExecOptions = {}): Promise<ExecOutput> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        encoding: 'utf8',
        env: options.env,
        cwd: options.cwd,
        timeout: options.timeoutMs,
        maxBuffer: options.maxBuffer ?? PS_MAX_BUFFER,
      },
      (error, stdout, stderr) => {
        if (error) reject(error);
        else resolve({ stdout: stdout ?? '', stderr: stderr ?? '' });
      },
    );
  });
}

function defaultSyncExec(file: string, args: string[], options: AsyncExecOptions = {}): ExecOutput {
  try {
    const stdout = execFileSync(file, args, {
      encoding: 'utf8',
      env: options.env,
      cwd: options.cwd,
      timeout: options.timeoutMs,
      maxBuffer: options.maxBuffer ?? PS_MAX_BUFFER,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { stdout: stdout ?? '', stderr: '' };
  } catch (error) {
    const failure = error as Error & { stdout?: string | Buffer; stderr?: string | Buffer; code?: string | number };
    const stderr = failure.stderr === undefined ? '' : String(failure.stderr);
    const enriched = new Error(failure.message) as Error & {
      code?: string | number;
      stdout?: string;
      stderr?: string;
    };
    enriched.code = failure.code;
    enriched.stdout = failure.stdout === undefined ? '' : String(failure.stdout);
    enriched.stderr = stderr;
    throw enriched;
  }
}

function defaultProcReader(): ProcReader {
  return {
    readText(path: string): string | null {
      try {
        return readFileSync(path, 'utf8');
      } catch {
        return null;
      }
    },
    readBuffer(path: string): Buffer | null {
      try {
        return readFileSync(path);
      } catch {
        return null;
      }
    },
    list(path: string): string[] | null {
      try {
        return readdirSync(path);
      } catch {
        return null;
      }
    },
  };
}

export interface LinuxProcStat {
  pid: number;
  comm: string;
  state: string;
  ppid: number;
  pgrp: number;
  starttime: number;
}

/**
 * Parse `/proc/<pid>/stat`. The comm field is wrapped in parentheses and may
 * itself contain spaces or `)`; split at the LAST `)`.
 */
export function parseLinuxProcStat(raw: string): LinuxProcStat | null {
  const open = raw.indexOf('(');
  const close = raw.lastIndexOf(')');
  if (open < 0 || close < open) return null;
  const pid = Number(raw.slice(0, open).trim());
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const comm = raw.slice(open + 1, close);
  const rest = raw
    .slice(close + 1)
    .trim()
    .split(/\s+/);
  // rest[0]=state(3), rest[1]=ppid(4), rest[2]=pgrp(5), ..., rest[19]=starttime(22)
  if (rest.length < 20) return null;
  const ppid = Number(rest[1]);
  const pgrp = Number(rest[2]);
  const starttime = Number(rest[19]);
  if (!Number.isFinite(ppid) || !Number.isFinite(pgrp) || !Number.isFinite(starttime)) return null;
  return { pid, comm, state: rest[0] ?? '', ppid, pgrp, starttime };
}

/** `btime` from /proc/stat, falling back to /proc/uptime against `nowMs`. */
export function parseLinuxBootTime(proc: ProcReader, nowMs: number): number | null {
  const stat = proc.readText('/proc/stat');
  if (stat) {
    const match = /^btime\s+(\d+)/m.exec(stat);
    if (match?.[1]) {
      const value = Number(match[1]);
      if (Number.isInteger(value) && value > 0) return value;
    }
  }
  const uptime = proc.readText('/proc/uptime');
  if (uptime) {
    const first = Number(uptime.trim().split(/\s+/)[0]);
    if (Number.isFinite(first) && first >= 0) return Math.floor(nowMs / 1000 - first);
  }
  return null;
}

const LINUX_USER_HZ = 100;

export function linuxIdentityFromProc(proc: ProcReader, pid: number, btime: number): ProcessIdentity | null {
  const statText = proc.readText(`/proc/${pid}/stat`);
  if (!statText) return null;
  const stat = parseLinuxProcStat(statText);
  if (!stat || stat.pid !== pid) return null;
  const cmdline = proc.readBuffer(`/proc/${pid}/cmdline`);
  if (!cmdline) return null;
  const command = cmdline.toString('utf8').replace(/\0+/g, ' ').trim();
  const startedAtMs = btime * 1000 + Math.round((stat.starttime * 1000) / LINUX_USER_HZ);
  return {
    startToken: `linux:${btime}:${stat.starttime}`,
    startedAtMs,
    command,
  };
}

interface ParsedPsIdentity {
  lstart: string;
  command: string;
}

export function parsePsIdentity(stdout: string): ParsedPsIdentity | null {
  for (const line of stdout.split('\n')) {
    const match = PS_IDENTITY_LINE.exec(line);
    if (match?.[1] && match[2] !== undefined) {
      return { lstart: normalizeLstart(match[1]), command: match[2].trim() };
    }
  }
  return null;
}

export function parsePsSnapshot(stdout: string): ProcessSnapshot {
  const table: ProcessSnapshot = new Map();
  for (const line of stdout.split('\n')) {
    const match = PS_LINE.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const lstart = normalizeLstart(match[4]!);
    table.set(pid, {
      pid,
      ppid: Number(match[2]),
      groupId: Number(match[3]),
      identity: {
        startToken: lstart,
        startedAtMs: parseLstart(lstart),
        command: match[5]!.trim(),
      },
    });
  }
  return table;
}

function psIdentityFromOutput(stdout: string): ProcessIdentity | null {
  const parsed = parsePsIdentity(stdout);
  if (!parsed) return null;
  return {
    startToken: parsed.lstart,
    startedAtMs: parseLstart(parsed.lstart),
    command: parsed.command,
  };
}

function windowsCimScript(pid?: number): string {
  const query =
    pid === undefined ? 'Get-CimInstance Win32_Process' : `Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"`;
  return [
    "$ErrorActionPreference = 'Stop';",
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;',
    '$OutputEncoding = [System.Text.Encoding]::UTF8;',
    'try { chcp 65001 | Out-Null } catch { };',
    `${query} | Select-Object ProcessId,ParentProcessId,CreationDate,CommandLine | ForEach-Object {`,
    "  $created = if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { '' };",
    "  $cmd = if ($null -eq $_.CommandLine) { '' } else { ($_.CommandLine -replace \"[\\r\\n\\t]\", ' ') };",
    '  [Console]::Out.WriteLine(("{0}`t{1}`t{2}`t{3}" -f $_.ProcessId, $_.ParentProcessId, $created, $cmd));',
    '}',
  ].join('\n');
}

export function windowsCimArgs(pid?: number): string[] {
  return ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', windowsCimScript(pid)];
}

const CIM_LINE = /^(\d+)\t(\d+)\t([^\t]*)\t?(.*)$/;

export interface WindowsCimRow {
  pid: number;
  ppid: number;
  createdAtMs: number;
  command: string;
}

/** Raw rows, including rows whose CommandLine is empty (identity unavailable). */
export function parseWindowsCimRawRows(stdout: string): WindowsCimRow[] {
  const rows: WindowsCimRow[] = [];
  const text = stdout.replace(/^\uFEFF/, '');
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = CIM_LINE.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(ppid) || ppid < 0) continue;
    rows.push({
      pid,
      ppid,
      createdAtMs: Date.parse(match[3] ?? ''),
      command: (match[4] ?? '').trim(),
    });
  }
  return rows;
}

export function parseWindowsCimRows(stdout: string): WindowsCimRow[] {
  return parseWindowsCimRawRows(stdout).filter((row) => Number.isFinite(row.createdAtMs) && row.command.length > 0);
}

export function parseWindowsCimEntries(stdout: string): ProcessEntry[] {
  return parseWindowsCimRows(stdout).map((row) => ({
    pid: row.pid,
    ppid: row.ppid,
    groupId: null,
    identity: {
      startToken: `win32:${row.createdAtMs}`,
      startedAtMs: row.createdAtMs,
      command: row.command,
    },
  }));
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('command timeout')), timeoutMs);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function errorCode(error: unknown): string | number | undefined {
  return (error as { code?: string | number } | undefined)?.code;
}

function isBareInvalidPid(pid: number): boolean {
  return !Number.isInteger(pid) || pid <= 0;
}

export type IdentityObservation =
  | { status: 'found'; identity: ProcessIdentity }
  | { status: 'absent' }
  | { status: 'unverifiable' };

export interface IdentityOps {
  readonly platform: HostPlatform;
  identityOf(pid: number): ProcessIdentity | null;
  identityOfAsync(pid: number): Promise<ProcessIdentity | null>;
  observeAsync(pid: number): Promise<IdentityObservation>;
  snapshot(): Promise<ProcessSnapshot | null>;
  snapshotSync(): ProcessSnapshot | null;
  processGroupOf(pid: number): number | null;
}

export function createIdentityOps(context: IdentityContext): IdentityOps {
  const platform = context.platform;
  const env = context.env ?? process.env;
  const now = context.now ?? Date.now;
  const proc = context.proc ?? defaultProcReader();
  const asyncExec = context.exec ?? defaultAsyncExec;
  const syncExec = context.execSync ?? defaultSyncExec;

  const syncPsIdentity = (pid: number): ProcessIdentity | null => {
    try {
      const { stdout } = syncExec('ps', ['-p', String(pid), '-o', 'lstart=,command='], {
        env: psEnv(platform, env),
        timeoutMs: PS_TIMEOUT_MS,
        maxBuffer: PS_MAX_BUFFER,
      });
      return psIdentityFromOutput(stdout);
    } catch {
      return null;
    }
  };

  const syncPsSnapshot = (): ProcessSnapshot | null => {
    try {
      const { stdout } = syncExec('ps', ['-A', '-o', 'pid=,ppid=,pgid=,lstart=,command='], {
        env: psEnv(platform, env),
        timeoutMs: PS_TIMEOUT_MS,
        maxBuffer: PS_MAX_BUFFER,
      });
      return parsePsSnapshot(stdout);
    } catch {
      return null;
    }
  };

  const asyncPsSnapshot = async (): Promise<ProcessSnapshot | null> => {
    try {
      const { stdout } = await withTimeout(
        asyncExec('ps', ['-A', '-o', 'pid=,ppid=,pgid=,lstart=,command='], {
          env: psEnv(platform, env),
          timeoutMs: PS_TIMEOUT_MS,
          maxBuffer: PS_MAX_BUFFER,
        }),
        PS_TIMEOUT_MS + 1_000,
      );
      return parsePsSnapshot(stdout);
    } catch {
      return null;
    }
  };

  const linuxSnapshot = (): ProcessSnapshot | null => {
    const names = proc.list('/proc');
    if (!names) return null;
    const btime = parseLinuxBootTime(proc, now());
    if (btime === null) return null;
    const table: ProcessSnapshot = new Map();
    let numeric = 0;
    for (const name of names) {
      if (!/^\d+$/.test(name)) continue;
      numeric += 1;
      const pid = Number(name);
      if (!Number.isSafeInteger(pid) || pid <= 0) continue;
      const statText = proc.readText(`/proc/${pid}/stat`);
      if (!statText) continue;
      const stat = parseLinuxProcStat(statText);
      if (!stat || stat.pid !== pid) continue;
      const cmdline = proc.readBuffer(`/proc/${pid}/cmdline`);
      if (!cmdline) continue;
      const command = cmdline.toString('utf8').replace(/\0+/g, ' ').trim();
      table.set(pid, {
        pid,
        ppid: stat.ppid,
        groupId: stat.pgrp,
        identity: {
          startToken: `linux:${btime}:${stat.starttime}`,
          startedAtMs: btime * 1000 + Math.round((stat.starttime * 1000) / LINUX_USER_HZ),
          command,
        },
      });
    }
    // A readable /proc that yielded nothing (hidepid and the like) is not a
    // complete table: fall back to ps instead of reporting "nothing running".
    if (numeric > 0 && table.size === 0) return null;
    return table;
  };

  const linuxIdentity = (pid: number): ProcessIdentity | null => {
    const btime = parseLinuxBootTime(proc, now());
    if (btime === null) return null;
    return linuxIdentityFromProc(proc, pid, btime);
  };

  const windowsIdentitySync = (pid: number): ProcessIdentity | null => {
    try {
      const { stdout } = syncExec('powershell.exe', windowsCimArgs(pid), {
        timeoutMs: WINDOWS_CIM_TIMEOUT_MS,
        maxBuffer: PS_MAX_BUFFER,
      });
      const row = parseWindowsCimRows(stdout).find((candidate) => candidate.pid === pid);
      if (!row) return null;
      return { startToken: `win32:${row.createdAtMs}`, startedAtMs: row.createdAtMs, command: row.command };
    } catch {
      return null;
    }
  };

  const windowsIdentityAsync = async (pid: number): Promise<ProcessIdentity | null> => {
    try {
      const { stdout } = await withTimeout(
        asyncExec('powershell.exe', windowsCimArgs(pid), {
          timeoutMs: WINDOWS_CIM_TIMEOUT_MS,
          maxBuffer: PS_MAX_BUFFER,
        }),
        WINDOWS_CIM_TIMEOUT_MS,
      );
      const row = parseWindowsCimRows(stdout).find((candidate) => candidate.pid === pid);
      if (!row) return null;
      return { startToken: `win32:${row.createdAtMs}`, startedAtMs: row.createdAtMs, command: row.command };
    } catch {
      return null;
    }
  };

  const windowsSnapshotSync = (): ProcessSnapshot | null => {
    try {
      const { stdout } = syncExec('powershell.exe', windowsCimArgs(), {
        timeoutMs: WINDOWS_CIM_TIMEOUT_MS,
        maxBuffer: PS_MAX_BUFFER,
      });
      const table: ProcessSnapshot = new Map();
      for (const entry of parseWindowsCimEntries(stdout)) table.set(entry.pid, entry);
      return table;
    } catch {
      return null;
    }
  };

  const windowsSnapshot = async (): Promise<ProcessSnapshot | null> => {
    try {
      const { stdout } = await withTimeout(
        asyncExec('powershell.exe', windowsCimArgs(), {
          timeoutMs: WINDOWS_CIM_TIMEOUT_MS,
          maxBuffer: PS_MAX_BUFFER,
        }),
        WINDOWS_CIM_TIMEOUT_MS,
      );
      const table: ProcessSnapshot = new Map();
      for (const entry of parseWindowsCimEntries(stdout)) table.set(entry.pid, entry);
      return table;
    } catch {
      return null;
    }
  };

  const identityOf = (pid: number): ProcessIdentity | null => {
    if (isBareInvalidPid(pid)) return null;
    if (platform === 'darwin') return syncPsIdentity(pid);
    if (platform === 'linux') return linuxIdentity(pid) ?? syncPsIdentity(pid);
    return windowsIdentitySync(pid);
  };

  const identityOfAsync = async (pid: number): Promise<ProcessIdentity | null> => {
    if (isBareInvalidPid(pid)) return null;
    if (platform === 'win32') return windowsIdentityAsync(pid);
    return identityOf(pid);
  };

  const alive = context.alive ?? isProcessAlive;

  const observeAsync = async (pid: number): Promise<IdentityObservation> => {
    if (isBareInvalidPid(pid)) return { status: 'unverifiable' };
    if (platform !== 'win32') {
      if (!alive(pid)) return { status: 'absent' };
      const identity = identityOf(pid);
      return identity ? { status: 'found', identity } : { status: 'unverifiable' };
    }
    let stdout: string;
    try {
      const output = await withTimeout(
        asyncExec('powershell.exe', windowsCimArgs(pid), {
          timeoutMs: WINDOWS_CIM_TIMEOUT_MS,
          maxBuffer: PS_MAX_BUFFER,
        }),
        WINDOWS_CIM_TIMEOUT_MS,
      );
      stdout = output.stdout;
    } catch {
      return { status: 'unverifiable' };
    }
    const raw = parseWindowsCimRawRows(stdout);
    const row = raw.find((candidate) => candidate.pid === pid);
    if (!row) return { status: 'absent' };
    if (!Number.isFinite(row.createdAtMs) || row.command.length === 0) {
      return { status: 'unverifiable' };
    }
    return {
      status: 'found',
      identity: {
        startToken: `win32:${row.createdAtMs}`,
        startedAtMs: row.createdAtMs,
        command: row.command,
      },
    };
  };

  const snapshot = async (): Promise<ProcessSnapshot | null> => {
    if (platform === 'darwin') return asyncPsSnapshot();
    if (platform === 'linux') return linuxSnapshot() ?? asyncPsSnapshot();
    return windowsSnapshot();
  };

  const snapshotSync = (): ProcessSnapshot | null => {
    if (platform === 'darwin') return syncPsSnapshot();
    if (platform === 'linux') return linuxSnapshot() ?? syncPsSnapshot();
    return windowsSnapshotSync();
  };

  const processGroupOf = (pid: number): number | null => {
    if (isBareInvalidPid(pid)) return null;
    if (platform === 'win32') return null;
    if (platform === 'linux') {
      const text = proc.readText(`/proc/${pid}/stat`);
      const stat = text ? parseLinuxProcStat(text) : null;
      if (stat && stat.pid === pid) return stat.pgrp > 0 ? stat.pgrp : null;
    }
    try {
      const { stdout } = syncExec('ps', ['-p', String(pid), '-o', 'pgid='], {
        env: psEnv(platform, env),
        timeoutMs: PS_TIMEOUT_MS,
        maxBuffer: PS_MAX_BUFFER,
      });
      const value = Number.parseInt(stdout.trim(), 10);
      return Number.isInteger(value) && value > 0 ? value : null;
    } catch {
      return null;
    }
  };

  return { platform, identityOf, identityOfAsync, observeAsync, snapshot, snapshotSync, processGroupOf };
}

const DEFAULT_IDENTITY_OPS = createIdentityOps({
  platform: process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux',
});

export function processIdentityOf(pid: number): ProcessIdentity | null {
  return DEFAULT_IDENTITY_OPS.identityOf(pid);
}

export function processIdentityOfAsync(pid: number): Promise<ProcessIdentity | null> {
  return DEFAULT_IDENTITY_OPS.identityOfAsync(pid);
}

export function snapshotProcesses(): Promise<ProcessSnapshot | null> {
  return DEFAULT_IDENTITY_OPS.snapshot();
}

export function processGroupOf(pid: number): number | null {
  return DEFAULT_IDENTITY_OPS.processGroupOf(pid);
}

export function isLegacyLstartToken(token: string | undefined): boolean {
  return typeof token === 'string' && LEGACY_LSTART_RE.test(normalizeLstart(token));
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
      return btime * 1000 + Math.round((starttime * 1000) / LINUX_USER_HZ);
    }
    return undefined;
  }
  const parsed = parseLstart(token);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Compare a recorded ownership claim with a live identity. */
export function recordedIdentityMatches(record: RecordedOwner, live: ProcessIdentity): boolean {
  if (record.processStart) {
    if (record.processStart === live.startToken) return true;
    const recordLegacy = isLegacyLstartToken(record.processStart);
    const liveLegacy = isLegacyLstartToken(live.startToken);
    // Same-format tokens must match exactly. Only an old `ps lstart` record
    // against a newer token format falls back to start-time tolerance.
    if (recordLegacy === liveLegacy) return false;
    const recordedMs = recordLegacy ? parseLstart(record.processStart) : tokenStartMs(record.processStart);
    const liveMs = live.startedAtMs ?? tokenStartMs(live.startToken);
    if (recordedMs === undefined || liveMs === undefined) return false;
    if (Number.isNaN(recordedMs) || Number.isNaN(liveMs)) return false;
    return Math.abs(liveMs - recordedMs) <= IDENTITY_START_SLACK_MS;
  }
  const recorded = record.startedAt ? Date.parse(record.startedAt) : Number.NaN;
  const liveMs = live.startedAtMs ?? tokenStartMs(live.startToken);
  if (!Number.isFinite(recorded) || liveMs === undefined || !Number.isFinite(liveMs)) return false;
  return Math.abs(liveMs - recorded) <= IDENTITY_START_SLACK_MS;
}

const defaultLookup: ClaimLookup = {
  alive: isProcessAlive,
  identityOf: processIdentityOf,
};

/**
 * `live`: the recorded process identity still matches.
 * `stale`: the pid is dead, or the live process's start time / command line
 * proves it is not the recorded owner (recycled pid).
 * `unverifiable`: the pid is alive but the platform could not tell; callers
 * must not kill or reclaim it.
 */
export function recordedProcessStatus(
  record: RecordedOwner,
  options: { requireHermitCommand: boolean },
  lookup: ClaimLookup = defaultLookup,
): ClaimStatus {
  if (!lookup.alive(record.pid)) return 'stale';
  const live = lookup.identityOf(record.pid);
  if (!live) return 'unverifiable';
  if (options.requireHermitCommand && !isHermitServerCommand(live.command)) return 'stale';
  return recordedIdentityMatches(record, live) ? 'live' : 'stale';
}

/** Parse `instance.lock` content with the server/desktop validation rules. */
export function parseInstanceLock(raw: unknown): InstanceLockRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.pid !== 'number' || !Number.isInteger(record.pid) || record.pid <= 0) return null;
  if (typeof record.bootId !== 'string' || record.bootId.length === 0) return null;
  if (typeof record.startedAt !== 'string' || Number.isNaN(Date.parse(record.startedAt))) return null;
  if (
    record.processStart !== undefined &&
    (typeof record.processStart !== 'string' || record.processStart.length === 0)
  ) {
    return null;
  }
  return {
    pid: record.pid,
    bootId: record.bootId,
    startedAt: record.startedAt,
    ...(typeof record.processStart === 'string' ? { processStart: record.processStart } : {}),
  };
}

function unlinkQuietly(file: string): void {
  try {
    unlinkSync(file);
  } catch {
    /* already gone */
  }
}

/**
 * Remove `instance.lock` only when its own recorded identity is proven stale
 * (unreadable content, dead pid, or a live process whose start time / Hermit
 * command line no longer matches). A matching or unverifiable live holder is
 * left for the server's own identity check to reclaim or reject.
 */
export function clearStaleInstanceLock(file: string, lookup: ClaimLookup = defaultLookup): void {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return;
    unlinkQuietly(file);
    return;
  }
  const lock = parseInstanceLock(raw);
  if (!lock) {
    unlinkQuietly(file);
    return;
  }
  const status = recordedProcessStatus(lock, { requireHermitCommand: !lock.processStart }, lookup);
  if (status === 'stale') unlinkQuietly(file);
}

export { errorCode as execErrorCode };
