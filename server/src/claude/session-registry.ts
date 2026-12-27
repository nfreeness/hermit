import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, type Stats } from 'node:fs';
import { readdir as readdirAsync, readFile as readFileAsync, stat as statAsync } from 'node:fs/promises';
import path from 'node:path';
import { CLAUDE_CONFIG_DIR } from '../config.js';
import { processAlive } from '../process/alive.js';
import { list as ownProcesses, listAsync as ownProcessesAsync } from '../process/registry.js';
import { childProcessEnv } from '../process/host-env.js';
import { bumpRuntimeVersion } from '../state/runtime-version.js';

/**
 * Where an external writer comes from, for the status label the UI shows.
 * `sdk-ts` / `sdk-py` only say "the Agent SDK started this" — Hermit uses it,
 * but so does every other SDK app — so it gets the neutral `external` rather
 * than being called another Hermit. An SDK row whose process has a controlling
 * terminal is a CLI running in a terminal, not another SDK app; see
 * `probeInteractiveTty()`.
 */
type ExternalSource = 'terminal' | 'desktop' | 'external' | 'unknown';

const DESKTOP_ENTRYPOINTS = new Set([
  'claude-desktop',
  'claude-desktop-3p',
  'local-agent',
  'local_agent',
  'remote_desktop',
  'remote_mobile',
]);
const EXTERNAL_ENTRYPOINTS = new Set(['sdk-ts', 'sdk-py', 'sdk-cli']);
const TERMINAL_ENTRYPOINTS = new Set([
  'cli',
  'mcp',
  'claude-vscode',
  'ssh-remote',
  'claude-code-github-action',
  'claude-coworker',
  'claude-coworker-terminal',
  'claude_in_slack',
  'claude-in-slack',
  'claude-in-teams',
]);

export function externalSource(entrypoint: string | undefined): ExternalSource {
  if (!entrypoint) return 'unknown';
  if (DESKTOP_ENTRYPOINTS.has(entrypoint)) return 'desktop';
  if (EXTERNAL_ENTRYPOINTS.has(entrypoint)) return 'external';
  if (TERMINAL_ENTRYPOINTS.has(entrypoint)) return 'terminal';
  return 'unknown';
}

export interface ExternalSession {
  sessionId: string;
  cwd: string;
  pid: number;
  status: string;
  entrypoint: string;
  source: ExternalSource;
  /** The CLI process is generating (`busy`). */
  busy: boolean;
  /**
   * The process owns the turn, whether it is generating or blocked on a
   * question/permission prompt. A CLI sitting on `waiting` still holds the
   * transcript, so starting a Hermit run would write the same jsonl twice.
   */
  held: boolean;
  /** The pending prompt the CLI is blocked on, when the registry names it. */
  waitingFor: string | null;
  /**
   * The process exists, even while it is idle. An idle app still manages the
   * background tasks it started, so its session must not be read as dead.
   */
  alive: boolean;
  /**
   * When that process started (ms epoch). Background tasks and subagents die
   * with the process that launched them, so anything older than this belongs
   * to a previous writer and must not be revived as live.
   */
  startedAt: number | null;
  /** Any registry write. Advances while a CLI sits on a prompt. */
  updatedAt: number;
  /**
   * The last time the status (or its waiting reason) changed. Unlike
   * `updatedAt`, this does not move while the CLI heartbeats, so it delimits
   * one stay on a prompt.
   */
  statusUpdatedAt: number;
  /**
   * Whether the process has a controlling terminal. `null` means it has not
   * been probed yet (or cannot be: no `startedAt`, or the process is dead).
   * Hermit's own SDK children run with pipes, so they have no tty even though
   * they write `kind: "interactive"` like the CLI in a terminal does.
   */
  hasTty: boolean | null;
  /**
   * `source` became `terminal` because of the tty probe rather than the
   * entrypoint. Used to keep completion fallbacks from treating a Hermit turn
   * that merely shares the transcript as an external writer's turn.
   */
  interactiveByTty: boolean;
  /** Registry row kind (`interactive`, `bg`, …), when recorded. */
  kind: string | null;
  /** Background job shortId for a `bg` daemon row. */
  jobId: string | null;
}

interface RegistryRow {
  sessionId?: unknown;
  cwd?: unknown;
  pid?: unknown;
  status?: unknown;
  entrypoint?: unknown;
  kind?: unknown;
  jobId?: unknown;
  waitingFor?: unknown;
  startedAt?: unknown;
  updatedAt?: unknown;
  statusUpdatedAt?: unknown;
}

interface RegistryEntry {
  sessionId: string;
  cwd: string;
  pid: number;
  status: string;
  entrypoint: string;
  kind: string | null;
  jobId: string | null;
  waitingFor: string | null;
  updatedAt: number;
  startedAt: number | null;
  statusUpdatedAt: number;
}

const REGISTRY_DIR = path.join(CLAUDE_CONFIG_DIR, 'sessions');
const CACHE_MS = 400;

let cached: { at: number; rows: Map<string, ExternalSession>; ok: boolean; reason?: string } | null = null;
/** `pid:startedAt` → has a controlling terminal. A process's tty never changes. */
const ttyCache = new Map<string, boolean>();
let ttyProbe: Promise<boolean> | null = null;

function ttyKey(pid: number, startedAt: number): string {
  return `${pid}:${startedAt}`;
}

/** Terminal devices worth treating as a person's terminal; `?` and `ttyS0` are not. */
export function hasControllingTty(tty: string): boolean {
  return /^(?:ttys\d+|pts\/\d+|tty\d+|console)$/.test(tty);
}

/** Parse the two whitespace-separated columns of `ps -A -o pid=,tty=`. */
export function parseTtyTable(output: string): Map<number, string> {
  const table = new Map<number, string>();
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\S+)\s*$/.exec(line);
    if (!match) continue;
    table.set(Number(match[1]), match[2]);
  }
  return table;
}

function runPs(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'ps',
      ['-A', '-o', 'pid=,tty='],
      {
        timeout: 2_000,
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'utf8',
        env: childProcessEnv(process.env, { LC_ALL: 'C' }),
      },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      },
    );
  });
}

/** Pids of CLIs this server spawned; those rows are Hermit itself, not an external writer. */
function ownPids(): Set<number> {
  return new Set(
    ownProcesses()
      .filter((record) => record.kind === 'claude')
      .map((record) => record.pid),
  );
}

async function ownPidsAsync(): Promise<Set<number>> {
  return new Set((await ownProcessesAsync()).filter((record) => record.kind === 'claude').map((record) => record.pid));
}

// Single textual call sites for the reviewed sync census. Targeted reads reuse
// the per-file cache so the write guard re-reads only the session's files or
// newly appeared files.
function syncRegistryExists(dir: string): boolean {
  return existsSync(dir);
}

function syncRegistryReaddir(dir: string): string[] {
  return readdirSync(dir);
}

function syncRegistryRead(file: string): string {
  return readFileSync(file, 'utf8');
}

function syncRegistryStat(file: string): Stats {
  return statSync(file);
}

function parseRegistryEntry(raw: string, fallbackMtime: number): RegistryEntry | null {
  try {
    const row = JSON.parse(raw) as RegistryRow;
    if (typeof row.sessionId !== 'string' || !row.sessionId) return null;
    const pid = Number(row.pid);
    const updatedAt = Number(row.updatedAt) || fallbackMtime;
    const startedAt = Number(row.startedAt);
    return {
      sessionId: row.sessionId,
      cwd: typeof row.cwd === 'string' ? row.cwd : '',
      pid,
      status: typeof row.status === 'string' ? row.status : '',
      entrypoint: typeof row.entrypoint === 'string' ? row.entrypoint : '',
      kind: typeof row.kind === 'string' ? row.kind : null,
      jobId: typeof row.jobId === 'string' && row.jobId.trim() ? row.jobId.trim() : null,
      waitingFor:
        typeof row.waitingFor === 'string' && row.waitingFor.trim() ? row.waitingFor.trim().slice(0, 128) : null,
      updatedAt,
      startedAt: Number.isFinite(startedAt) && startedAt > 0 ? startedAt : null,
      // Older rows predate `statusUpdatedAt`; falling back to `updatedAt`
      // keeps them working, at the cost of a heartbeat looking like a new
      // prompt.
      statusUpdatedAt: Number(row.statusUpdatedAt) || updatedAt,
    };
  } catch {
    return null;
  }
}

interface CachedRegistryFile {
  mtimeMs: number;
  size: number;
  entry: RegistryEntry | null;
}

const fileCache = new Map<string, CachedRegistryFile>();
let lastRegistryFiles = new Set<string>();

function refreshRegistryFileSync(file: string, useCache: boolean): RegistryEntry | null {
  const full = path.join(REGISTRY_DIR, file);
  let info: Stats | null = null;
  try {
    info = syncRegistryStat(full);
  } catch {
    fileCache.delete(file);
    return null;
  }
  const cached = fileCache.get(file);
  if (useCache && cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached.entry;
  let raw: string;
  try {
    raw = syncRegistryRead(full);
  } catch {
    // A registry file can be mid-write.
    fileCache.delete(file);
    return null;
  }
  const entry = parseRegistryEntry(raw, info.mtimeMs);
  fileCache.set(file, { mtimeMs: info.mtimeMs, size: info.size, entry });
  return entry;
}

async function refreshRegistryFileAsync(file: string): Promise<RegistryEntry | null> {
  const full = path.join(REGISTRY_DIR, file);
  let info: Stats | null = null;
  try {
    info = await statAsync(full);
  } catch {
    fileCache.delete(file);
    return null;
  }
  const cached = fileCache.get(file);
  if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached.entry;
  let raw: string;
  try {
    raw = await readFileAsync(full, 'utf8');
  } catch {
    fileCache.delete(file);
    return null;
  }
  const entry = parseRegistryEntry(raw, info.mtimeMs);
  fileCache.set(file, { mtimeMs: info.mtimeMs, size: info.size, entry });
  return entry;
}

function listRegistryFilesSync(): { files: string[]; ok: boolean; reason?: string } {
  if (!syncRegistryExists(REGISTRY_DIR)) return { files: [], ok: true };
  try {
    return {
      files: syncRegistryReaddir(REGISTRY_DIR).filter((file) => file.endsWith('.json')),
      ok: true,
    };
  } catch (error) {
    return { files: [], ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

function readRegistryEntries(): { entries: RegistryEntry[]; ok: boolean; reason?: string } {
  const listed = listRegistryFilesSync();
  if (!listed.ok) return { entries: [], ok: false, reason: listed.reason };
  const entries: RegistryEntry[] = [];
  for (const file of listed.files) {
    const entry = refreshRegistryFileSync(file, false);
    if (entry) entries.push(entry);
  }
  const current = new Set(listed.files);
  for (const file of [...fileCache.keys()]) {
    if (!current.has(file)) fileCache.delete(file);
  }
  lastRegistryFiles = current;
  return { entries, ok: true };
}

/**
 * Fresh read limited to one session's registry rows: known files are re-read
 * only when their stat changed, and newly appeared files are parsed once.
 */
function readRegistryEntriesForSessionSync(sessionId: string): {
  entries: RegistryEntry[];
  ok: boolean;
  reason?: string;
} {
  const listed = listRegistryFilesSync();
  if (!listed.ok) return { entries: [], ok: false, reason: listed.reason };
  const candidates = new Set<string>();
  for (const file of listed.files) {
    const cached = fileCache.get(file);
    if (cached?.entry?.sessionId === sessionId || !lastRegistryFiles.has(file)) candidates.add(file);
  }
  for (const file of candidates) refreshRegistryFileSync(file, true);
  const current = new Set(listed.files);
  for (const file of [...fileCache.keys()]) {
    if (!current.has(file)) fileCache.delete(file);
  }
  lastRegistryFiles = current;
  const entries: RegistryEntry[] = [];
  for (const cached of fileCache.values()) {
    if (cached.entry?.sessionId === sessionId) entries.push(cached.entry);
  }
  return { entries, ok: true };
}

async function readRegistryEntriesForSessionAsync(
  sessionId?: string,
): Promise<{ entries: RegistryEntry[]; ok: boolean; reason?: string }> {
  let files: string[];
  try {
    files = (await readdirAsync(REGISTRY_DIR)).filter((file) => file.endsWith('.json'));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { entries: [], ok: true };
    return { entries: [], ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  const candidates = new Set<string>();
  for (const file of files) {
    const cached = fileCache.get(file);
    if (sessionId === undefined) {
      if (!cached) candidates.add(file);
      else {
        // Full async refresh still checks changed files.
        candidates.add(file);
      }
    } else if (cached?.entry?.sessionId === sessionId || !lastRegistryFiles.has(file)) {
      candidates.add(file);
    }
  }
  await Promise.all([...candidates].map((file) => refreshRegistryFileAsync(file)));
  const current = new Set(files);
  for (const file of [...fileCache.keys()]) {
    if (!current.has(file)) fileCache.delete(file);
  }
  lastRegistryFiles = current;
  const entries: RegistryEntry[] = [];
  for (const cached of fileCache.values()) {
    if (!cached.entry) continue;
    if (sessionId === undefined || cached.entry.sessionId === sessionId) entries.push(cached.entry);
  }
  return { entries, ok: true };
}

/**
 * One transcript can have several registry rows: a desktop app keeps its
 * process open while the same session is resumed from a terminal, so both
 * write a row for the same id. The row that owns the turn describes the
 * session; when neither does, a live process outranks a dead one — a crashed
 * row is not the current writer and must not hide the app that still holds the
 * session. Only then does freshness decide, so `readdir` order can never pick
 * which app the UI names.
 */
function outranks(candidate: ExternalSession, current: ExternalSession): boolean {
  if (candidate.held !== current.held) return candidate.held;
  if (candidate.alive !== current.alive) return candidate.alive;
  return candidate.updatedAt >= current.updatedAt;
}

/** Sessions currently held by a terminal Claude Code process. */
export function externalSessions(): Map<string, ExternalSession> {
  const now = Date.now();
  if (cached && now - cached.at < CACHE_MS) return cached.rows;
  // A registry row for a CLI this server spawned is Hermit itself. `sdk-ts`
  // cannot tell its own child from another SDK app, but the process
  // breadcrumb can: without this, a run that just ended (or is paused on
  // background work) would be reported as an external writer, and the UI
  // would label its turns "由外部会话发起".
  const read = readRegistryEntries();
  const rows = buildExternalRows(read.entries, ownPids());
  cached = { at: now, rows, ok: read.ok, reason: read.reason };
  bumpRuntimeVersion();
  return rows;
}

/** Async variant of `externalSessions` for watcher callbacks. */
export async function externalSessionsAsync(): Promise<Map<string, ExternalSession>> {
  const now = Date.now();
  if (cached && now - cached.at < CACHE_MS) return cached.rows;
  const read = await readRegistryEntriesForSessionAsync();
  const rows = buildExternalRows(read.entries, await ownPidsAsync());
  cached = { at: now, rows, ok: read.ok, reason: read.reason };
  bumpRuntimeVersion();
  return rows;
}

function buildExternalRows(entries: readonly RegistryEntry[], own: ReadonlySet<number>): Map<string, ExternalSession> {
  const rows = new Map<string, ExternalSession>();
  for (const entry of entries) {
    if (own.has(entry.pid)) continue;
    const alive = processAlive(entry.pid);
    const baseSource = externalSource(entry.entrypoint);
    // Only probe results for live rows count. A dead pid's stale row must keep
    // reading as a vanished writer, not inherit a terminal verdict from before.
    const hasTty =
      alive && entry.startedAt !== null ? (ttyCache.get(ttyKey(entry.pid, entry.startedAt)) ?? null) : null;
    const interactiveByTty = (baseSource === 'external' || baseSource === 'unknown') && hasTty === true;
    const source: ExternalSource = interactiveByTty ? 'terminal' : baseSource;
    const busy = entry.status === 'busy' && alive;
    const held =
      alive &&
      (entry.status === 'busy' || entry.status === 'waiting' || entry.status === 'held' || entry.waitingFor !== null);
    const candidate: ExternalSession = {
      sessionId: entry.sessionId,
      cwd: entry.cwd,
      pid: entry.pid,
      status: entry.status,
      entrypoint: entry.entrypoint,
      source,
      busy,
      held,
      waitingFor: entry.waitingFor,
      alive,
      startedAt: entry.startedAt,
      updatedAt: entry.updatedAt,
      statusUpdatedAt: entry.statusUpdatedAt,
      hasTty,
      interactiveByTty,
      kind: entry.kind,
      jobId: entry.jobId,
    };
    const existing = rows.get(candidate.sessionId);
    if (!existing || outranks(candidate, existing)) rows.set(candidate.sessionId, candidate);
  }
  return rows;
}

export interface ExternalSessionsState {
  ok: boolean;
  rows: Map<string, ExternalSession>;
  reason?: string;
}

/**
 * Same snapshot as `externalSessions()`, but exposes a registry read failure
 * instead of treating it as empty. `fresh` bypasses the short cache so a
 * caller reacting to an action sees rows that changed right after it returned,
 * while still reporting read failures.
 */
export function externalSessionsState(fresh = false, sessionId?: string): ExternalSessionsState {
  if (fresh && sessionId) {
    const read = readRegistryEntriesForSessionSync(sessionId);
    if (!read.ok) return { ok: false, rows: new Map(), reason: read.reason };
    return { ok: true, rows: buildExternalRows(read.entries, ownPids()) };
  }
  if (fresh) cached = null;
  externalSessions();
  if (!cached) return { ok: true, rows: new Map() };
  return { ok: cached.ok, rows: cached.rows, reason: cached.reason };
}

/** Async fresh registry read for async occupancy/guard refreshes (no sync fs). */
export async function externalSessionsStateAsync(sessionId?: string): Promise<ExternalSessionsState> {
  const read = await readRegistryEntriesForSessionAsync(sessionId);
  if (!read.ok) return { ok: false, rows: new Map(), reason: read.reason };
  const own = await ownPidsAsync();
  return { ok: true, rows: buildExternalRows(read.entries, own) };
}

interface TtyProbe {
  /** Test seam: returns raw `ps -A -o pid=,tty=` output. */
  runPs?: () => Promise<string>;
}

/**
 * Resolve whether SDK / unknown registry writers have a controlling terminal.
 *
 * `kind: "interactive"` cannot answer this: Hermit's own SDK children write the
 * same value with pipes instead of a tty. The tty is the only direct signal, so
 * this reads the whole process table once (never `ps -p <pids>`: all-dead pids
 * make it exit 1, which would look like a failed probe).
 *
 * Only rows with a `startedAt` are probed; without it the pid could be reused
 * between reads and a cached answer would describe a different process. The
 * result is cached per `pid:startedAt`, and a failed probe changes nothing.
 */
export function probeInteractiveTty(deps: TtyProbe = {}): Promise<boolean> {
  if (ttyProbe) return ttyProbe;
  const run = runTtyProbe(deps);
  ttyProbe = run;
  void run.finally(() => {
    if (ttyProbe === run) ttyProbe = null;
  });
  return run;
}

async function runTtyProbe(deps: TtyProbe): Promise<boolean> {
  try {
    const own = await ownPidsAsync();
    const read = await readRegistryEntriesForSessionAsync();
    if (!read.ok) return false;
    const candidates = read.entries.flatMap((entry) => {
      if (own.has(entry.pid)) return [];
      if (entry.startedAt === null) return [];
      if (entry.kind !== null && entry.kind !== 'interactive') return [];
      const baseSource = externalSource(entry.entrypoint);
      if (baseSource !== 'external' && baseSource !== 'unknown') return [];
      if (!processAlive(entry.pid)) return [];
      const key = ttyKey(entry.pid, entry.startedAt);
      return ttyCache.has(key) ? [] : [{ entry, key }];
    });
    // Nothing to learn: do not start a process, and leave the cache alone.
    if (candidates.length === 0) return false;

    const table = parseTtyTable(deps.runPs ? await deps.runPs() : await runPs());
    // Drop answers for pids that are gone, so a reused pid cannot inherit one.
    for (const key of ttyCache.keys()) {
      const pid = Number(key.slice(0, key.indexOf(':')));
      if (!table.has(pid)) ttyCache.delete(key);
    }
    let changed = false;
    for (const { entry, key } of candidates) {
      const tty = table.get(entry.pid);
      // A live pid missing from the table is a race, not an answer.
      if (tty === undefined) continue;
      const value = hasControllingTty(tty);
      if (ttyCache.get(key) !== value) {
        ttyCache.set(key, value);
        changed = true;
      }
    }
    if (changed) {
      cached = null;
      bumpRuntimeVersion();
    }
    return changed;
  } catch {
    // `ps` missing, timed out or unparsable: keep the previous conclusions.
    return false;
  }
}

/**
 * Force a registry read, bypassing the short shared cache. The waiting-notice
 * timer runs 3s after the transition and must not be answered by a snapshot
 * another caller filled moments earlier.
 */
export function externalSessionsFresh(): Map<string, ExternalSession> {
  cached = null;
  return externalSessions();
}

/** Async fresh registry read for timers/background callbacks (no sync fs). */
export async function externalSessionsFreshAsync(): Promise<Map<string, ExternalSession>> {
  cached = null;
  const read = await readRegistryEntriesForSessionAsync();
  const rows = buildExternalRows(read.entries, await ownPidsAsync());
  cached = { at: Date.now(), rows, ok: read.ok, reason: read.reason };
  bumpRuntimeVersion();
  return rows;
}
