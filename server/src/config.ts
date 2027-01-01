import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import {
  mkdir as mkdirAsync,
  open as openAsync,
  readFile as readFileAsync,
  rename as renameAsync,
  stat as statAsync,
  unlink as unlinkAsync,
  writeFile as writeFileAsync,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { processAlive } from './process/alive.js';
import { SerialTaskQueue } from './process/serial-queue.js';
import { assertCanWritePersistentState, canWritePersistentState } from './supervisor/writer-gate.js';
import { CodedError } from './coded-error.js';
import {
  AGENT_BACKENDS,
  applyShortcutPatch,
  DEFAULT_APPEARANCE,
  DEFAULT_DISPLAY,
  DEFAULT_NOTIFICATIONS,
  DEFAULT_SIDEBAR_NAV_ORDER,
  isEffortLevel,
  isKnownEffortLevel,
  isSafeSidebarKey,
  mergeProjectOrder,
  mergeSectionOrder,
  normalizeAppearance,
  normalizeDisplay,
  normalizeNotifications,
  normalizeProjectSessionOrder,
  normalizeSessionSortMode,
  normalizeSidebarBlockOrder,
  normalizeSidebarNavHidden,
  normalizeSidebarNavOrder,
  normalizeSidebarLayout,
  normalizeSidebarSections,
  countSidebarIds,
  SIDEBAR_BLOCK_PINNED,
  SIDEBAR_BLOCK_PROJECTS,
  SIDEBAR_LIMITS,
  type DisplayPreferences,
  type SidebarCommand,
  type SidebarSection,
} from '@hermit/protocol';
import type {
  AgentBackend,
  AppearancePreferences,
  BackendSelection,
  ConfigRecoveryInfo,
  EffortLevel,
  NotificationPreferences,
  NumberShortcutTarget,
  PermissionMode,
  Preferences,
  ProjectMerge,
  ProjectVisibility,
  SessionSortMode,
  ShortcutBinding,
  ShortcutOverrides,
  ShortcutPatch,
} from '@hermit/protocol';

export { normalizeAppearance, normalizeDisplay, normalizeNotifications };

type Owner = 'desktop' | 'dev' | 'cli';
const OWNER: Owner =
  process.env.HERMIT_OWNER === 'desktop' || process.env.HERMIT_OWNER === 'dev' ? process.env.HERMIT_OWNER : 'cli';

export const HOME = homedir();
export const CLAUDE_CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(HOME, '.claude');
export const CLAUDE_PROJECTS_DIR = path.join(CLAUDE_CONFIG_DIR, 'projects');
/** Where a packaged/production instance keeps user data. */
export const PRODUCTION_DATA_DIR = path.join(HOME, '.hermit-ai');
/**
 * Instance state. A dev instance gets its own directory even when it is
 * started without the supervisor (`dev:fast`), so it never claims the
 * production `server.json`, port or token.
 */
export const STATE_DIR =
  process.env.HERMIT_STATE_DIR || (OWNER === 'dev' ? path.join(HOME, '.hermit-ai-dev') : PRODUCTION_DATA_DIR);

/**
 * User data — projects, preferences, per-session state, attachments. It
 * defaults to the instance state directory; `HERMIT_DATA_DIR` can point it
 * elsewhere (e.g. an isolated test directory). Instance identity (token,
 * server.json, processes) and live state (queue/runs) always stay in
 * `STATE_DIR`.
 */
export const DATA_DIR = process.env.HERMIT_DATA_DIR || STATE_DIR;

export const CONFIG_FILE = process.env.HERMIT_CONFIG_FILE || path.join(DATA_DIR, 'config.json');
export const STATE_FILE = path.join(DATA_DIR, 'state.json');
export const CAPABILITIES_FILE = path.join(STATE_DIR, 'models.json');
/** Skill/command projections, keyed by runtime and directory (disposable). */
export const INVENTORY_FILE = path.join(STATE_DIR, 'inventory.json');
/** Extension module containers, keyed by runtime and scope (disposable). */
export const EXTENSIONS_FILE = path.join(STATE_DIR, 'extensions.json');
export const ATTACHMENTS_DIR = path.join(DATA_DIR, 'attachments');
export const QUEUE_FILE = path.join(STATE_DIR, 'queue.json');
export const RUNS_FILE = path.join(STATE_DIR, 'runs.json');
const TOKEN_FILE = path.join(STATE_DIR, 'token');
export const LOGS_DIR = path.join(STATE_DIR, 'logs');
/** Structured server log (JSON lines); see `logging/`. */
export const SERVER_LOG_FILE = path.join(LOGS_DIR, 'server.jsonl');
/** Client-reported events accepted from the web renderer (JSON lines). */
export const CLIENT_LOG_FILE = path.join(LOGS_DIR, 'client.jsonl');
/** Desktop shell events (JSON lines, written by the shell process). */
export const DESKTOP_LOG_FILE = path.join(LOGS_DIR, 'desktop.log');
/** Persistent log-level baseline read at startup; edit by hand and restart. */
export const LOG_CONFIG_FILE = path.join(LOGS_DIR, 'config.json');
/** Marker of the running server boot; removed on a clean exit. */
export const LAST_RUN_FILE = path.join(LOGS_DIR, 'last-run.json');
/** Service-manager busy skip records; appended only when HERMIT_SERVICE_MANAGED=1, never rotated or read by diagnostics. */
export const SERVICE_LOG_FILE = path.join(LOGS_DIR, 'service.log');
export const INSTANCE_FILE = path.join(STATE_DIR, 'server.json');
/** Exclusive ownership of `STATE_DIR` held from before boot commit until exit. */
export const INSTANCE_LOCK_FILE = path.join(STATE_DIR, 'instance.lock');
/** Explicit-stop intent marker; written on API/SIGTERM/SIGINT, cleared by the next clean boot. */
export const STOP_MARKER_FILE = path.join(STATE_DIR, 'server.stop.json');
export const PROCESSES_FILE = path.join(STATE_DIR, 'processes.json');

export const PORT = Number(process.env.PORT || 8787);
/**
 * Secure by default: a plain `pnpm start` listens on loopback only. Remote
 * access is an explicit opt-in — either `HERMIT_REMOTE=1` (dual-stack, then
 * filtered by the source allow-list in `http/auth.ts`) or an explicit `HOST`.
 */
const REMOTE_ENABLED = process.env.HERMIT_REMOTE === '1';
export const HOST = process.env.HOST || (REMOTE_ENABLED ? '::' : '127.0.0.1');
export const TERMINAL_DISABLED = process.env.HERMIT_TERMINAL_DISABLED === '1';
const OWNER_GRACE_RAW = Number(process.env.HERMIT_TERMINAL_OWNER_GRACE_MS);
/**
 * How long a window may stay disconnected before its shells are terminated.
 * The window keeps its view id in sessionStorage, so a refresh reconnects
 * inside this budget; a closed tab never comes back.
 */
export const TERMINAL_OWNER_GRACE_MS =
  Number.isFinite(OWNER_GRACE_RAW) && OWNER_GRACE_RAW >= 0 ? OWNER_GRACE_RAW : 30_000;

export const KEEP_AWAKE = process.env.HERMIT_KEEP_AWAKE === '1';
export const LOG_FILE = process.env.HERMIT_LOG_FILE || '';

export interface AppConfig {
  projects: { path: string; name: string; addedAt: string }[];
  defaultModel?: string | null;
  lastModel?: string | null;
  /**
   * Per-runtime memory for the last created conversation. `lastModel` /
   * `lastEffort` remain the Claude Code compatibility fields (P4 removes
   * them).
   */
  lastBackend?: AgentBackend;
  lastSelection?: Partial<Record<AgentBackend, BackendSelection>>;
  pinnedBackends?: AgentBackend[];
  lastPermissionMode?: PermissionMode | null;
  lastEffort?: EffortLevel | null;
  /** Default system prompt for new conversations, per harness backend. */
  defaultSystemPromptIds?: Partial<Record<AgentBackend, string>>;
  appearance?: AppearancePreferences;
  display?: DisplayPreferences;
  notifications?: NotificationPreferences;
  shortcuts?: ShortcutOverrides;
  primaryNumberShortcutTarget?: NumberShortcutTarget;
  /** Persisted sidebar project order; unknown/removed paths are ignored by the UI. */
  projectOrder?: string[];
  /** Persisted sidebar pinned-session order; stale ids are ignored by the UI. */
  pinnedOrder?: string[];
  /** Project lists follow recency or a saved manual order. */
  sessionSortMode?: SessionSortMode;
  /** Manual session order per project path; kept when the mode is `updated`. */
  projectSessionOrder?: Record<string, string[]>;
  /** User-created sections, ordered as displayed. */
  sidebarSections?: SidebarSection[];
  /** Top-level block order: `@pinned`, `@projects`, and section ids. */
  sidebarBlockOrder?: string[];
  /** Shared order of configurable sidebar destinations (visible and hidden). */
  sidebarNavOrder?: string[];
  /** Destination ids hidden under More; absent means the default set. */
  sidebarNavHidden?: string[];
  /** Monotonic snapshot revision; clients discard older snapshots. */
  preferencesRevision?: number;
  /** Which projects the sidebar lists; absent means the claimed set only. */
  projectVisibility?: ProjectVisibility;
  /**
   * Projects the user removed from the sidebar. A tombstone: discovery never
   * brings one back, and adding the project again clears it.
   */
  hiddenProjects?: string[];
  /** Manual project grouping; sources are shown as their target. */
  projectMerges?: ProjectMerge[];
}

const PERMISSION_MODES: PermissionMode[] = ['default', 'plan', 'acceptEdits', 'bypassPermissions', 'dontAsk', 'auto'];

export function isPermissionMode(value: unknown): value is PermissionMode {
  return typeof value === 'string' && (PERMISSION_MODES as string[]).includes(value);
}

/** Unknown values fall back to the claimed-only view, never to discovery. */
export function normalizeProjectVisibility(value: unknown): ProjectVisibility {
  return value === 'all' ? 'all' : 'manual';
}

/** Bounds the tombstone list; a human cannot remove anywhere near this many. */
const MAX_HIDDEN_PROJECTS = 500;

/** Absolute paths only, deduplicated and bounded. */
export function normalizeHiddenProjects(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || !path.isAbsolute(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_HIDDEN_PROJECTS) break;
  }
  return out;
}

/** Bounds the merge list; a human cannot merge anywhere near this many. */
const MAX_PROJECT_MERGES = 200;

/**
 * Absolute paths only, one entry per source, no self-merge. Chains and cycles
 * need `canonicalPath`, so they are filtered by the resolver at read time and
 * rejected by the write endpoint under the config lock.
 */
export function normalizeProjectMerges(value: unknown): ProjectMerge[] {
  if (!Array.isArray(value)) return [];
  const out: ProjectMerge[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as Partial<ProjectMerge>;
    if (typeof raw.from !== 'string' || typeof raw.to !== 'string') continue;
    const from = raw.from.trim();
    const to = raw.to.trim();
    if (!from || !to || !path.isAbsolute(from) || !path.isAbsolute(to) || from === to || seen.has(from)) continue;
    seen.add(from);
    out.push({ from, to });
    if (out.length >= MAX_PROJECT_MERGES) break;
  }
  return out;
}

const SHORTCUT_CODE = /^[A-Za-z][A-Za-z0-9]{0,31}$/;

/** Bounds a preference write; a human cannot bind anywhere near this many. */
const MAX_SHORTCUT_OVERRIDES = 128;

function normalizeShortcutBinding(value: unknown): ShortcutBinding | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Partial<ShortcutBinding>;
  if (typeof raw.code !== 'string' || !SHORTCUT_CODE.test(raw.code)) return null;
  return {
    code: raw.code,
    ...(typeof raw.key === 'string' && raw.key.length <= 32 ? { key: raw.key } : {}),
    meta: raw.meta === true,
    ctrl: raw.ctrl === true,
    alt: raw.alt === true,
    shift: raw.shift === true,
  };
}

/**
 * Structural validation only. The renderer's registry knows which ids exist
 * and which are rebindable, and filters stale entries on read; the server just
 * guarantees that what it stores can never break a client.
 *
 * `null` means unbound. A list is the pre-single-binding shape (one action
 * could carry several keys); it is read as its first valid entry so configs
 * written by older clients still load.
 */
function normalizeShortcutValue(value: unknown): ShortcutBinding | null | undefined {
  if (value === null) return null;
  const list = Array.isArray(value) ? value : [value];
  for (const item of list) {
    const binding = normalizeShortcutBinding(item);
    if (binding) return binding;
  }
  return undefined;
}

export function normalizeShortcuts(value: unknown): ShortcutOverrides {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const result: ShortcutOverrides = {};
  let count = 0;
  for (const [id, binding] of Object.entries(value as Record<string, unknown>)) {
    if (count >= MAX_SHORTCUT_OVERRIDES) break;
    if (!/^[a-z0-9-]{1,64}$/.test(id)) continue;
    const normalized = normalizeShortcutValue(binding);
    if (normalized === undefined) continue;
    result[id] = normalized;
    count += 1;
  }
  return result;
}

export function ensureStateDir(): string {
  if (!existsSync(STATE_DIR)) mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  if (!existsSync(LOGS_DIR)) mkdirSync(LOGS_DIR, { recursive: true, mode: 0o700 });
  return STATE_DIR;
}

/** Atomic JSON write with restrictive permissions (0600). */
export function writeJsonAtomic(file: string, value: unknown): void {
  assertCanWritePersistentState();
  // The target directory is not always STATE_DIR: a dev server writes the
  // shared `~/.hermit-ai/config.json`, and that directory may not exist yet.
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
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

/** Async counterpart of `writeJsonAtomic` for request/background write paths. */
export async function writeJsonAtomicAsync(file: string, value: unknown): Promise<void> {
  assertCanWritePersistentState();
  await mkdirAsync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await writeFileAsync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
    await renameAsync(temp, file);
  } catch (error) {
    try {
      await unlinkAsync(temp);
    } catch {
      /* ignore */
    }
    throw error;
  }
}

export function readJson<T>(file: string, fallback: T): T {
  if (!existsSync(file)) return fallback;
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Remove a lock after re-checking it under a short-lived "reclaim" door.
 * Without the door two processes that both saw the same stale lock could
 * delete a fresh one created between their check and `unlink`, leaving two
 * writers outside the lock. The door is also the only path that deletes.
 */
function reclaimStaleLock(lockFile: string): boolean {
  const door = `${lockFile}.reclaim`;
  let fd: number;
  try {
    fd = openSync(door, 'wx', 0o600);
  } catch {
    // A crashed reclaimer can leave the door behind; age it out once.
    try {
      if (Date.now() - statSync(door).mtimeMs > 10_000) unlinkSync(door);
    } catch {
      /* another process already cleaned it */
    }
    return false;
  }
  try {
    try {
      closeSync(fd);
    } catch {
      /* ignore */
    }
    let raw: { pid?: unknown } | null = null;
    let text: string | null = null;
    try {
      text = readFileSync(lockFile, 'utf8');
      raw = JSON.parse(text) as { pid?: unknown };
    } catch {
      raw = null;
    }
    if (raw) {
      const pid = typeof raw.pid === 'number' ? raw.pid : NaN;
      // A live holder is never stale, even when paused in the critical section
      // by a debugger or machine sleep. Stealing its lock would let two
      // writers run at once; waiting and timing out is the honest failure.
      if (processAlive(pid)) return false;
    } else {
      // Empty/partial: this is only safe to remove once it is clearly older
      // than any write a live holder could still be doing.
      if (text === null) return false;
      try {
        if (Date.now() - statSync(lockFile).mtimeMs <= 10_000) return false;
      } catch {
        return false;
      }
    }
    try {
      // Re-read immediately before unlinking: the dead holder's lock may have
      // been replaced while we held the door. The nonce makes content unique.
      if (readFileSync(lockFile, 'utf8') !== text) return false;
      unlinkSync(lockFile);
      return true;
    } catch {
      return false;
    }
  } finally {
    try {
      unlinkSync(door);
    } catch {
      /* ignore */
    }
  }
}

/**
 * Serialize a read-modify-write of a shared JSON file across processes.
 *
 * Different processes (e.g. two instances pointed at one `HERMIT_DATA_DIR`
 * during testing) may write the same `state.json` / `config.json`; without
 * this, an older snapshot on one side silently drops the other's
 * acknowledgement. The wait is async so a lock held by another process never
 * blocks this server's event loop.
 *
 * A crashed holder leaves a lock behind. A lock whose pid is gone, or an
 * empty lock older than 10s, is removed — after re-reading it under a door,
 * so a living holder (even one paused in the critical section) is never
 * deleted by mistake.
 */
export async function withFileLock<T>(
  file: string,
  fn: () => T | Promise<T>,
  options: { timeoutMs?: number; retryMs?: number } = {},
): Promise<T> {
  assertCanWritePersistentState();
  const lockFile = `${file}.lock`;
  const timeoutMs = options.timeoutMs ?? 1_000;
  const retryMs = options.retryMs ?? 10;
  const nonce = randomBytes(8).toString('hex');
  const deadline = Date.now() + timeoutMs;
  // The data directory may not exist yet (e.g. an explicit `HERMIT_DATA_DIR`
  // pointing at a fresh folder).
  mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });

  for (;;) {
    try {
      const fd = openSync(lockFile, 'wx', 0o600);
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), nonce }));
      } finally {
        closeSync(fd);
      }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
      try {
        const raw = JSON.parse(readFileSync(lockFile, 'utf8')) as {
          pid?: unknown;
        };
        const pid = typeof raw.pid === 'number' ? raw.pid : NaN;
        if (!processAlive(pid)) {
          reclaimStaleLock(lockFile);
          continue;
        }
      } catch {
        // A holder killed between `open` and `write` leaves an empty lock with
        // no pid to check. The reclaim path re-checks its age under the door.
        if (reclaimStaleLock(lockFile)) continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`等待文件锁超时: ${path.basename(file)}`);
      }
      await sleep(retryMs);
    }
  }

  try {
    return await fn();
  } finally {
    try {
      const raw = JSON.parse(readFileSync(lockFile, 'utf8')) as { nonce?: unknown };
      if (raw.nonce === nonce) unlinkSync(lockFile);
    } catch {
      /* the lock is already gone */
    }
  }
}

/* ------------------------- config recovery store ------------------------- */

export const CONFIG_BACKUPS_DIR = path.join(path.dirname(CONFIG_FILE), 'config-backups');
export const LAST_GOOD_FILE = path.join(CONFIG_BACKUPS_DIR, 'last-good.json');
export const CONFIG_INTENT_FILE = `${CONFIG_FILE}.intent.json`;
export const CONFIG_FLOOR_FILE = `${CONFIG_FILE}.revision-floor.json`;

const REVISION_LIMIT = 1_000_000_000;
const EXTERNAL_REVISION_MAX = 100_000_000;
const MAX_STORED_REVISION = REVISION_LIMIT - 1;
const EMPTY_DETECTED_AT = '1970-01-01T00:00:00.000Z';
export const MAX_RECOVERY_BACKUPS = 20;
export const MAX_RECOVERY_BACKUP_BYTES = 20 * 1024 * 1024;

export class ConfigRecoveryPendingError extends CodedError {
  constructor(message = '配置已被外部修改，请先确认恢复') {
    super('config_recovery_pending', message);
  }
}

export class ConfigRecoveryStaleError extends CodedError {
  constructor(message = '配置状态已变化，请刷新后重试') {
    super('config_recovery_stale', message);
  }
}

export class ConfigNotAdoptableError extends CodedError {
  constructor(message = '外部配置无法作为配置保留') {
    super('config_not_adoptable', message);
  }
}

export class ConfigBackupUnavailableError extends CodedError {
  readonly backupDir: string;
  constructor(message = '无法保存配置备份，配置未修改') {
    super('config_backup_unavailable', message);
    this.backupDir = CONFIG_BACKUPS_DIR;
  }
}

export class ConfigRevisionLimitError extends CodedError {
  constructor() {
    super('config_revision_limit_reached', '配置修订版本已达上限，已拒绝写入');
  }
}

export function normalizeStoredRevision(value: unknown): number {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_STORED_REVISION) {
    return value;
  }
  if (value !== undefined && value !== null) console.warn('[config] 拒绝非法已存 revision:', value);
  return 0;
}

export function normalizeExternalRevision(value: unknown): number {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= EXTERNAL_REVISION_MAX) {
    return value;
  }
  if (value !== undefined && value !== null) console.warn('[config] 忽略非法外部 revision:', value);
  return 0;
}

export function incrementRevision(value: number): number {
  const current = normalizeStoredRevision(value);
  if (current >= MAX_STORED_REVISION) throw new ConfigRevisionLimitError();
  return current + 1;
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) out[key] = canonicalValue(record[key]);
    return out;
  }
  return value;
}

function semanticHash(value: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(canonicalValue(value)))
    .digest('hex');
}

function rawTextHash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function writeTextAtomic(file: string, text: string): void {
  assertCanWritePersistentState();
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(temp, text, { mode: 0o600 });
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

interface RawConfigFile {
  exists: boolean;
  text: string;
  valid: boolean;
  parsed: Record<string, unknown> | null;
  semanticHash: string | null;
  rawHash: string | null;
  mtime: string;
  readError?: string;
}

function parseRawConfigText(text: string, mtime: string): RawConfigFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      exists: true,
      text,
      valid: false,
      parsed: null,
      semanticHash: null,
      rawHash: rawTextHash(text),
      mtime,
    };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      exists: true,
      text,
      valid: false,
      parsed: null,
      semanticHash: null,
      rawHash: rawTextHash(text),
      mtime,
    };
  }
  const obj = parsed as Record<string, unknown>;
  return {
    exists: true,
    text,
    valid: true,
    parsed: obj,
    semanticHash: semanticHash(obj),
    rawHash: rawTextHash(text),
    mtime,
  };
}

function missingRawConfig(): RawConfigFile {
  return { exists: false, text: '', valid: false, parsed: null, semanticHash: null, rawHash: null, mtime: '' };
}

function readRawConfig(): RawConfigFile {
  const exists = existsSync(CONFIG_FILE);
  if (!exists) return missingRawConfig();
  let mtime = EMPTY_DETECTED_AT;
  try {
    mtime = statSync(CONFIG_FILE).mtime.toISOString();
  } catch {
    /* keep fallback */
  }
  try {
    const text = readFileSync(CONFIG_FILE, 'utf8');
    return parseRawConfigText(text, mtime);
  } catch (error) {
    return {
      exists: true,
      text: '',
      valid: false,
      parsed: null,
      semanticHash: null,
      rawHash: rawTextHash(''),
      mtime,
      readError: error instanceof Error ? error.message : String(error),
    };
  }
}

async function readRawConfigAsync(): Promise<RawConfigFile> {
  let mtime = EMPTY_DETECTED_AT;
  try {
    mtime = (await statAsync(CONFIG_FILE)).mtime.toISOString();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return missingRawConfig();
    return {
      exists: true,
      text: '',
      valid: false,
      parsed: null,
      semanticHash: null,
      rawHash: rawTextHash(''),
      mtime,
      readError: error instanceof Error ? error.message : String(error),
    };
  }
  try {
    const text = await readFileAsync(CONFIG_FILE, 'utf8');
    return parseRawConfigText(text, mtime);
  } catch (error) {
    return {
      exists: true,
      text: '',
      valid: false,
      parsed: null,
      semanticHash: null,
      rawHash: rawTextHash(''),
      mtime,
      readError: error instanceof Error ? error.message : String(error),
    };
  }
}

interface LastGood {
  savedAt: string;
  hash: string;
  text: string;
}

interface LastGoodState {
  entry: LastGood;
  parsed: Record<string, unknown>;
  config: AppConfig;
}

interface WriteIntent {
  targetHash: string;
  previousHash: string;
  at: string;
}

function normalizeConfigObject(value: Record<string, unknown>): AppConfig {
  const config = { ...value } as unknown as AppConfig;
  if (!Array.isArray(config.projects)) config.projects = [];
  return config;
}

function emptyConfig(): AppConfig {
  return { projects: [] };
}

function parseLastGoodText(rawText: string): LastGoodState | null {
  try {
    const raw = JSON.parse(rawText) as Partial<LastGood>;
    if (!raw || typeof raw.text !== 'string' || typeof raw.hash !== 'string' || typeof raw.savedAt !== 'string') {
      return null;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.text);
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (semanticHash(obj) !== raw.hash) return null;
    return {
      entry: { savedAt: raw.savedAt, hash: raw.hash, text: raw.text },
      parsed: obj,
      config: normalizeConfigObject(obj),
    };
  } catch {
    return null;
  }
}

function readLastGood(): LastGoodState | null {
  try {
    if (!existsSync(LAST_GOOD_FILE)) return null;
    return parseLastGoodText(readFileSync(LAST_GOOD_FILE, 'utf8'));
  } catch {
    return null;
  }
}

async function readLastGoodAsync(): Promise<LastGoodState | null> {
  try {
    return parseLastGoodText(await readFileAsync(LAST_GOOD_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function tryWriteLastGood(text: string, hash: string): LastGoodState | null {
  try {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (semanticHash(obj) !== hash) return null;
    const entry: LastGood = { savedAt: new Date().toISOString(), hash, text };
    writeJsonAtomic(LAST_GOOD_FILE, entry);
    return { entry, parsed: obj, config: normalizeConfigObject(obj) };
  } catch (error) {
    console.error('[config] 写入 last-good 失败', error);
    return null;
  }
}

function parseIntentText(rawText: string): WriteIntent | null {
  try {
    const raw = JSON.parse(rawText) as Partial<WriteIntent>;
    if (
      !raw ||
      typeof raw.targetHash !== 'string' ||
      typeof raw.previousHash !== 'string' ||
      typeof raw.at !== 'string'
    ) {
      return null;
    }
    return { targetHash: raw.targetHash, previousHash: raw.previousHash, at: raw.at };
  } catch {
    return null;
  }
}

function readIntent(): WriteIntent | null {
  try {
    if (!existsSync(CONFIG_INTENT_FILE)) return null;
    return parseIntentText(readFileSync(CONFIG_INTENT_FILE, 'utf8'));
  } catch {
    return null;
  }
}

async function readIntentAsync(): Promise<WriteIntent | null> {
  try {
    return parseIntentText(await readFileAsync(CONFIG_INTENT_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function sameIntent(left: WriteIntent | null, right: WriteIntent | null): boolean {
  if (!left || !right) return left === right;
  return left.targetHash === right.targetHash && left.previousHash === right.previousHash && left.at === right.at;
}

function parseFloorText(rawText: string): number {
  try {
    const raw = JSON.parse(rawText) as { revision?: unknown };
    return normalizeStoredRevision(raw?.revision);
  } catch {
    return 0;
  }
}

function readFloorFile(): number {
  try {
    if (!existsSync(CONFIG_FLOOR_FILE)) return 0;
    return parseFloorText(readFileSync(CONFIG_FLOOR_FILE, 'utf8'));
  } catch {
    return 0;
  }
}

async function readFloorFileAsync(): Promise<number> {
  try {
    return parseFloorText(await readFileAsync(CONFIG_FLOOR_FILE, 'utf8'));
  } catch {
    return 0;
  }
}

let memoryFloor = 0;

/** Refresh the cached floor from disk; only write/recovery/startup paths call it. */
function refreshFloorFromDisk(): void {
  const disk = readFloorFile();
  if (disk > memoryFloor) memoryFloor = disk;
}

/** Hot-path floor: memory only after startup/commit/recovery published it. */
function currentFloor(): number {
  return memoryFloor;
}

function persistFloorBestEffort(revision: number): void {
  const target = normalizeStoredRevision(revision);
  if (target > memoryFloor) memoryFloor = target;
  if (target <= readFloorFile()) return;
  try {
    writeJsonAtomic(CONFIG_FLOOR_FILE, { revision: target });
    memoryFloor = Math.max(memoryFloor, target);
  } catch (error) {
    console.error('[config] 写入 revision-floor 失败', error);
  }
}

let lastIssuedRevision = -1;
let lastIssuedFingerprint: string | null = null;

/** Test hook: forget process-level issuance and floor memory. */
export function __resetConfigRecoveryForTests(): void {
  memoryFloor = 0;
  lastIssuedRevision = -1;
  lastIssuedFingerprint = null;
  cachedConfigState = null;
  publishedConfigFingerprint = null;
}

export function issuedFloor(): number {
  return Math.max(currentFloor(), lastIssuedRevision, 0);
}

export function bumpPreferencesRevision(config: AppConfig): void {
  config.preferencesRevision = incrementRevision(
    Math.max(normalizeStoredRevision(config.preferencesRevision), issuedFloor()),
  );
}

function externalBackupPath(externalHash: string): string | null {
  if (externalHash === 'missing') return null;
  if (externalHash.startsWith('raw:')) {
    return path.join(CONFIG_BACKUPS_DIR, `external-raw-${externalHash.slice(4)}.json`);
  }
  return path.join(CONFIG_BACKUPS_DIR, `external-${externalHash}.json`);
}

function orphanBackupPath(rawHex: string): string {
  return path.join(CONFIG_BACKUPS_DIR, `orphan-${rawHex}.json`);
}

function isRegularFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

async function isRegularFileAsync(file: string): Promise<boolean> {
  try {
    return (await statAsync(file)).isFile();
  } catch {
    return false;
  }
}

function ensureBackupFile(file: string, text: string): boolean {
  try {
    if (isRegularFile(file)) return true;
    mkdirSync(CONFIG_BACKUPS_DIR, { recursive: true, mode: 0o700 });
    writeTextAtomic(file, text);
    const saved = isRegularFile(file);
    if (saved) pruneRecoveryBackupsLocked(file);
    return saved;
  } catch (error) {
    console.error('[config] 写入配置备份失败', file, error);
    return false;
  }
}

/**
 * Preserve an unreadable config by renaming it into the backup directory.
 * Renaming needs only directory permissions, not read access to the file, so
 * a permission error on config.json cannot block restore/reset.
 */
function quarantineUnreadableLocked(raw: RawConfigFile, prefix: string): boolean {
  if (!raw.exists) return true;
  if (!raw.readError) return false;
  try {
    mkdirSync(CONFIG_BACKUPS_DIR, { recursive: true, mode: 0o700 });
    const target = path.join(
      CONFIG_BACKUPS_DIR,
      `${prefix}-unreadable-${Date.now()}-${randomBytes(4).toString('hex')}.json`,
    );
    renameSync(CONFIG_FILE, target);
    try {
      chmodSync(target, 0o600);
    } catch {
      /* best effort: the backup is still preserved */
    }
    const moved = isRegularFile(target);
    if (moved) pruneRecoveryBackupsLocked(target);
    return moved;
  } catch (error) {
    console.error('[config] 隔离不可读配置失败', error);
    return false;
  }
}

interface BackupEntry {
  file: string;
  mtimeMs: number;
  size: number;
}

/** Keep the recovery backup directory bounded: newest N files and a byte cap. */
function pruneRecoveryBackupsLocked(keepFile?: string): void {
  const entries: BackupEntry[] = [];
  let names: string[];
  try {
    names = readdirSync(CONFIG_BACKUPS_DIR);
  } catch {
    return;
  }
  for (const name of names) {
    if (name === 'last-good.json') continue;
    if (!/^(?:external|orphan)-/.test(name)) continue;
    const file = path.join(CONFIG_BACKUPS_DIR, name);
    try {
      const stat = statSync(file);
      if (!stat.isFile()) continue;
      entries.push({ file, mtimeMs: stat.mtimeMs, size: stat.size });
    } catch {
      /* a concurrent prune removed it */
    }
  }
  entries.sort((left, right) => {
    if (keepFile && left.file === keepFile) return -1;
    if (keepFile && right.file === keepFile) return 1;
    if (right.mtimeMs !== left.mtimeMs) return right.mtimeMs - left.mtimeMs;
    return right.file.localeCompare(left.file);
  });
  // Evict oldest first: keep a newest-first prefix once the count or byte cap
  // is hit. The newest backup (preferring the one just written) is always
  // kept, even when it alone exceeds the byte cap: deleting it to retain older
  // snapshots would throw away the most relevant recovery point.
  const protectedFile = keepFile ?? entries[0]?.file;
  let totalBytes = 0;
  let kept = 0;
  let full = false;
  for (const entry of entries) {
    if (entry.file === protectedFile) {
      totalBytes += entry.size;
      kept += 1;
      continue;
    }
    if (full || kept >= MAX_RECOVERY_BACKUPS || totalBytes + entry.size > MAX_RECOVERY_BACKUP_BYTES) {
      full = true;
      try {
        unlinkSync(entry.file);
      } catch {
        /* another process already pruned it */
      }
      continue;
    }
    totalBytes += entry.size;
    kept += 1;
  }
}

function externalHashOf(raw: RawConfigFile): string {
  if (!raw.exists) return 'missing';
  if (raw.valid && raw.semanticHash) return raw.semanticHash;
  return `raw:${raw.rawHash ?? rawTextHash(raw.text)}`;
}

export interface ConfigReadState {
  state: 'normal' | 'pending' | 'unreadable';
  config: AppConfig;
  trusted: boolean;
  fingerprint: string;
  recovery?: ConfigRecoveryInfo;
  externalHash?: string;
  detectedAt?: string;
  adoptable?: boolean;
  lastGoodHash: string | null;
  lastGoodRevision: number;
  externalRevision: number;
  raw: RawConfigFile;
  lastGood: LastGoodState | null;
  backupPath?: string;
}

function makeNormalState(
  config: AppConfig,
  trusted: boolean,
  configHash: string,
  raw: RawConfigFile,
  lastGood: LastGoodState | null,
): ConfigReadState {
  return {
    state: 'normal',
    config,
    trusted,
    fingerprint: JSON.stringify(['normal', configHash]),
    lastGoodHash: lastGood?.entry.hash ?? null,
    lastGoodRevision: lastGood ? normalizeStoredRevision(lastGood.parsed.preferencesRevision) : 0,
    externalRevision: 0,
    raw,
    lastGood,
  };
}

function makePendingState(raw: RawConfigFile, lastGood: LastGoodState, backup: string | undefined): ConfigReadState {
  const externalHash = externalHashOf(raw);
  const detectedAt = raw.exists ? raw.mtime || EMPTY_DETECTED_AT : lastGood.entry.savedAt || EMPTY_DETECTED_AT;
  const externalRevision = raw.valid && raw.parsed ? normalizeExternalRevision(raw.parsed.preferencesRevision) : 0;
  const lastGoodRevision = normalizeStoredRevision(lastGood.parsed.preferencesRevision);
  const projectCount = Array.isArray(lastGood.parsed.projects) ? lastGood.parsed.projects.length : 0;
  const sectionCount = normalizeSidebarSections(lastGood.parsed.sidebarSections).length;
  const backupPath = backup;
  const adoptable = raw.exists && raw.valid && !raw.readError;
  const reason: ConfigRecoveryInfo['reason'] = raw.readError ? 'unreadable' : 'external_change';
  const recovery: ConfigRecoveryInfo = {
    detectedAt,
    externalHash,
    adoptable,
    reason,
    candidate: { savedAt: lastGood.entry.savedAt, projectCount, sectionCount },
    ...(backupPath ? { backupPath } : {}),
  };
  const fingerprint = JSON.stringify([
    'pending',
    reason,
    lastGood.entry.hash,
    lastGood.entry.savedAt,
    externalHash,
    detectedAt,
    adoptable,
    projectCount,
    sectionCount,
    backupPath ?? '',
  ]);
  return {
    state: 'pending',
    config: lastGood.config,
    trusted: true,
    fingerprint,
    recovery,
    externalHash,
    detectedAt,
    adoptable,
    lastGoodHash: lastGood.entry.hash,
    lastGoodRevision,
    externalRevision,
    raw,
    lastGood,
    ...(backupPath ? { backupPath } : {}),
  };
}

function makeUnreadableState(raw: RawConfigFile, backup: string | undefined): ConfigReadState {
  const externalHash = externalHashOf(raw);
  const detectedAt = raw.exists ? raw.mtime || EMPTY_DETECTED_AT : EMPTY_DETECTED_AT;
  const backupPath = backup;
  const recovery: ConfigRecoveryInfo = {
    detectedAt,
    externalHash,
    adoptable: false,
    reason: 'unreadable',
    ...(backupPath ? { backupPath } : {}),
  };
  const fingerprint = JSON.stringify(['unreadable', externalHash, detectedAt, backupPath ?? '']);
  return {
    state: 'unreadable',
    config: emptyConfig(),
    trusted: false,
    fingerprint,
    recovery,
    externalHash,
    detectedAt,
    adoptable: false,
    lastGoodHash: null,
    lastGoodRevision: 0,
    externalRevision: 0,
    raw,
    lastGood: null,
    ...(backupPath ? { backupPath } : {}),
  };
}

function pendingBackupFor(raw: RawConfigFile): string | undefined {
  const backup = externalBackupPath(externalHashOf(raw));
  return backup && isRegularFile(backup) ? backup : undefined;
}

function unreadableBackupFor(raw: RawConfigFile): string | undefined {
  const orphan = raw.exists && raw.rawHash && !raw.readError ? orphanBackupPath(raw.rawHash) : null;
  return orphan && isRegularFile(orphan) ? orphan : undefined;
}

function makePendingStateSync(raw: RawConfigFile, lastGood: LastGoodState): ConfigReadState {
  return makePendingState(raw, lastGood, pendingBackupFor(raw));
}

function makeUnreadableStateSync(raw: RawConfigFile): ConfigReadState {
  return makeUnreadableState(raw, unreadableBackupFor(raw));
}

function classifyConfig(
  raw: RawConfigFile,
  lastGood: LastGoodState | null,
  intent: WriteIntent | null,
): ConfigReadState {
  if (!raw.valid || !raw.parsed || !raw.semanticHash) {
    if (lastGood) return makePendingStateSync(raw, lastGood);
    return makeUnreadableStateSync(raw);
  }
  const currentHash = raw.semanticHash;
  const config = normalizeConfigObject(raw.parsed);
  if (lastGood) {
    if (currentHash === lastGood.entry.hash) return makeNormalState(config, true, currentHash, raw, lastGood);
    // With a baseline, only the write's target proves a committed change;
    // matching `previousHash` is not a trusted state unless it equals last-good
    // (handled above).
    if (intent && currentHash === intent.targetHash) {
      return makeNormalState(config, true, currentHash, raw, lastGood);
    }
    return makePendingStateSync(raw, lastGood);
  }
  return makeNormalState(config, false, currentHash, raw, null);
}

function computeConfigState(): ConfigReadState {
  const raw = readRawConfig();
  const lastGood = readLastGood();
  if (raw.valid && raw.semanticHash && (!lastGood || raw.semanticHash === lastGood.entry.hash)) {
    const config = raw.parsed ? normalizeConfigObject(raw.parsed) : emptyConfig();
    return makeNormalState(config, Boolean(lastGood), raw.semanticHash, raw, lastGood);
  }
  if (!raw.valid || !raw.semanticHash) {
    return lastGood ? makePendingStateSync(raw, lastGood) : makeUnreadableStateSync(raw);
  }
  const intent = readIntent();
  const fast = classifyConfig(raw, lastGood, intent);
  if (fast.state !== 'pending') return fast;

  let previousSignature = '';
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const intentBefore = readIntent();
    const configRaw = readRawConfig();
    const lastGoodNow = readLastGood();
    const intentAfter = readIntent();
    if (!sameIntent(intentBefore, intentAfter)) continue;
    const state = classifyConfig(configRaw, lastGoodNow, intentBefore);
    if (state.state !== 'pending') return state;
    const signature = JSON.stringify([
      configRaw.exists,
      configRaw.readError ?? '',
      configRaw.text,
      lastGoodNow?.entry.text ?? null,
      intentBefore,
    ]);
    if (signature === previousSignature) return state;
    previousSignature = signature;
  }
  const fallbackLastGood = readLastGood();
  if (fallbackLastGood) {
    return makeNormalState(fallbackLastGood.config, true, fallbackLastGood.entry.hash, raw, fallbackLastGood);
  }
  const fallbackRaw = readRawConfig();
  if (fallbackRaw.valid && fallbackRaw.parsed && fallbackRaw.semanticHash) {
    return makeNormalState(
      normalizeConfigObject(fallbackRaw.parsed),
      false,
      fallbackRaw.semanticHash,
      fallbackRaw,
      null,
    );
  }
  return makeUnreadableStateSync(fallbackRaw);
}

async function makePendingStateAsync(raw: RawConfigFile, lastGood: LastGoodState): Promise<ConfigReadState> {
  const backup = externalBackupPath(externalHashOf(raw));
  return makePendingState(raw, lastGood, backup && (await isRegularFileAsync(backup)) ? backup : undefined);
}

async function makeUnreadableStateAsync(raw: RawConfigFile): Promise<ConfigReadState> {
  const orphan = raw.exists && raw.rawHash && !raw.readError ? orphanBackupPath(raw.rawHash) : null;
  return makeUnreadableState(raw, orphan && (await isRegularFileAsync(orphan)) ? orphan : undefined);
}

async function classifyConfigAsync(
  raw: RawConfigFile,
  lastGood: LastGoodState | null,
  intent: WriteIntent | null,
): Promise<ConfigReadState> {
  if (!raw.valid || !raw.parsed || !raw.semanticHash) {
    if (lastGood) return makePendingStateAsync(raw, lastGood);
    return makeUnreadableStateAsync(raw);
  }
  const currentHash = raw.semanticHash;
  const config = normalizeConfigObject(raw.parsed);
  if (lastGood) {
    if (currentHash === lastGood.entry.hash) return makeNormalState(config, true, currentHash, raw, lastGood);
    if (intent && currentHash === intent.targetHash) {
      return makeNormalState(config, true, currentHash, raw, lastGood);
    }
    return makePendingStateAsync(raw, lastGood);
  }
  return makeNormalState(config, false, currentHash, raw, null);
}

async function computeConfigStateAsync(): Promise<ConfigReadState> {
  const raw = await readRawConfigAsync();
  const lastGood = await readLastGoodAsync();
  if (raw.valid && raw.semanticHash && (!lastGood || raw.semanticHash === lastGood.entry.hash)) {
    const config = raw.parsed ? normalizeConfigObject(raw.parsed) : emptyConfig();
    return makeNormalState(config, Boolean(lastGood), raw.semanticHash, raw, lastGood);
  }
  if (!raw.valid || !raw.semanticHash) {
    return lastGood ? makePendingStateAsync(raw, lastGood) : makeUnreadableStateAsync(raw);
  }
  const intent = await readIntentAsync();
  const fast = await classifyConfigAsync(raw, lastGood, intent);
  if (fast.state !== 'pending') return fast;

  let previousSignature = '';
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const intentBefore = await readIntentAsync();
    const configRaw = await readRawConfigAsync();
    const lastGoodNow = await readLastGoodAsync();
    const intentAfter = await readIntentAsync();
    if (!sameIntent(intentBefore, intentAfter)) continue;
    const state = await classifyConfigAsync(configRaw, lastGoodNow, intentBefore);
    if (state.state !== 'pending') return state;
    const signature = JSON.stringify([
      configRaw.exists,
      configRaw.readError ?? '',
      configRaw.text,
      lastGoodNow?.entry.text ?? null,
      intentBefore,
    ]);
    if (signature === previousSignature) return state;
    previousSignature = signature;
  }
  const fallbackLastGood = await readLastGoodAsync();
  if (fallbackLastGood) {
    return makeNormalState(fallbackLastGood.config, true, fallbackLastGood.entry.hash, raw, fallbackLastGood);
  }
  const fallbackRaw = await readRawConfigAsync();
  if (fallbackRaw.valid && fallbackRaw.parsed && fallbackRaw.semanticHash) {
    return makeNormalState(
      normalizeConfigObject(fallbackRaw.parsed),
      false,
      fallbackRaw.semanticHash,
      fallbackRaw,
      null,
    );
  }
  return makeUnreadableStateAsync(fallbackRaw);
}

async function refreshFloorFromDiskAsync(): Promise<void> {
  const disk = await readFloorFileAsync();
  if (disk > memoryFloor) memoryFloor = disk;
}

let cachedConfigState: ConfigReadState | null = null;
let publishedConfigFingerprint: string | null = null;

/**
 * Publish a freshly read disk state into the in-process snapshot. Layout and
 * read-model caches watch the commit counter; a changed state advances it.
 */
function publishResolvedState(state: ConfigReadState): ConfigReadState {
  const previous = cachedConfigState;
  cachedConfigState = state;
  if (previous === null || previous.fingerprint !== state.fingerprint) {
    publishedConfigFingerprint = state.fingerprint;
    configCommitRevision += 1;
  } else if (publishedConfigFingerprint === null) {
    publishedConfigFingerprint = state.fingerprint;
  }
  return state;
}

function publishConfigState(state: ConfigReadState): ConfigReadState {
  refreshFloorFromDisk();
  return publishResolvedState(state);
}

async function publishConfigStateAsync(state: ConfigReadState): Promise<ConfigReadState> {
  await refreshFloorFromDiskAsync();
  return publishResolvedState(state);
}

/** Authoritative disk read; write/recovery/watcher/startup paths use this. */
export function readConfigState(): ConfigReadState {
  return publishConfigState(computeConfigState());
}

/** Re-read and publish the config snapshot (watcher and test helpers). */
export function reloadConfigFromDisk(): ConfigReadState {
  return readConfigState();
}

/** Async disk reload for watcher/timer callbacks (no main-thread sync fs). */
export async function reloadConfigFromDiskAsync(): Promise<ConfigReadState> {
  return publishConfigStateAsync(await computeConfigStateAsync());
}

/** Current in-memory snapshot; lazily initializes once at startup. */
function ensureConfigState(): ConfigReadState {
  return cachedConfigState ?? readConfigState();
}

function repairIntentLocked(
  raw: RawConfigFile,
  lastGood: LastGoodState | null,
): { intent: WriteIntent | null; lastGood: LastGoodState | null } {
  const intent = readIntent();
  if (!intent) return { intent: null, lastGood };
  const currentHash = raw.valid ? raw.semanticHash : null;
  const matchesTarget = currentHash !== null && currentHash === intent.targetHash;
  // A previous state is only trustworthy when there is no baseline yet or it
  // is the baseline itself; never let an interrupt between intent and config
  // replace install an external config as last-good.
  const matchesBaseline = currentHash !== null && (!lastGood || lastGood.entry.hash === currentHash);
  const acceptedByIntent =
    currentHash !== null && (matchesTarget || (currentHash === intent.previousHash && matchesBaseline));
  if (acceptedByIntent && raw.valid) {
    const nextLastGood =
      lastGood && lastGood.entry.hash === currentHash ? lastGood : tryWriteLastGood(raw.text, currentHash);
    if (nextLastGood) {
      try {
        unlinkSync(CONFIG_INTENT_FILE);
      } catch {
        /* already gone */
      }
      return { intent: null, lastGood: nextLastGood };
    }
    return { intent, lastGood };
  }
  if (currentHash !== null && lastGood && currentHash === lastGood.entry.hash) {
    try {
      unlinkSync(CONFIG_INTENT_FILE);
    } catch {
      /* already gone */
    }
    return { intent: null, lastGood };
  }
  if (currentHash !== null) {
    try {
      unlinkSync(CONFIG_INTENT_FILE);
    } catch {
      /* already gone */
    }
    return { intent: null, lastGood };
  }
  return { intent, lastGood };
}

export interface ConfigInspection {
  state: 'normal' | 'pending' | 'unreadable';
  config: AppConfig;
  baselineHash: string;
}

/**
 * Authoritative state check and best-effort repair under `CONFIG_FILE.lock`.
 * Never throws because recovery is pending/unreadable; callers decide whether
 * to report state or reject a write. Never replaces a damaged config.
 */
export function inspectAndRepairConfigLocked(): ConfigInspection {
  try {
    return inspectAndRepairConfigLockedInner();
  } finally {
    // A lock holder may repair/back up/commit; publish what the disk now says.
    readConfigState();
  }
}

function inspectAndRepairConfigLockedInner(): ConfigInspection {
  refreshFloorFromDisk();
  let raw = readRawConfig();
  let lastGood = readLastGood();
  ({ lastGood } = repairIntentLocked(raw, lastGood));
  raw = readRawConfig();
  const remainingIntent = readIntent();
  const classified = classifyConfig(raw, lastGood, remainingIntent);

  if (classified.state === 'pending' && lastGood) {
    const externalHash = externalHashOf(raw);
    if (raw.exists && !raw.readError) {
      const backup = externalBackupPath(externalHash);
      if (backup) ensureBackupFile(backup, raw.text);
    }
    const pendingRevision = Math.max(classified.lastGoodRevision, classified.externalRevision, currentFloor());
    persistFloorBestEffort(Math.max(pendingRevision, Math.max(0, lastIssuedRevision)));
    return { state: 'pending', config: lastGood.config, baselineHash: lastGood.entry.hash };
  }

  if (classified.state === 'unreadable') {
    if (raw.exists && raw.rawHash && !raw.readError) {
      ensureBackupFile(orphanBackupPath(raw.rawHash), raw.text);
    }
    persistFloorBestEffort(Math.max(currentFloor(), Math.max(0, lastIssuedRevision)));
    return { state: 'unreadable', config: emptyConfig(), baselineHash: '' };
  }

  if (!raw.valid || !raw.parsed || !raw.semanticHash) {
    // A concurrent writer changed the file between classification and here.
    return { state: 'normal', config: emptyConfig(), baselineHash: '' };
  }

  let config = normalizeConfigObject(raw.parsed);
  let baselineHash = raw.semanticHash;
  if (!lastGood) {
    let text = raw.text;
    let hash = raw.semanticHash;
    let canBaseline = true;
    const rawRevision = raw.parsed.preferencesRevision;
    const normalizedRevision = normalizeExternalRevision(rawRevision);
    const revisionNeedsFix = rawRevision !== undefined && normalizedRevision !== rawRevision;
    if (revisionNeedsFix) {
      const fixed = { ...raw.parsed, preferencesRevision: normalizedRevision };
      const fixedText = `${JSON.stringify(fixed, null, 2)}\n`;
      const fixedHash = semanticHash(fixed);
      try {
        writeTextAtomic(CONFIG_FILE, fixedText);
        noteConfigCommit();
        text = fixedText;
        hash = fixedHash;
        config = normalizeConfigObject(fixed);
      } catch (error) {
        console.error('[config] 修正基准 revision 失败', error);
        canBaseline = false;
      }
    }
    if (canBaseline && text) {
      const created = tryWriteLastGood(text, hash);
      if (created) lastGood = created;
    }
    baselineHash = hash;
  }
  persistFloorBestEffort(Math.max(currentFloor(), Math.max(0, lastIssuedRevision)));
  return {
    state: 'normal',
    config,
    baselineHash: revisionBaselineHash(raw, config, baselineHash),
  };
}

function revisionBaselineHash(raw: RawConfigFile, config: AppConfig, hash: string): string {
  if (raw.valid && raw.semanticHash === hash) return hash;
  return hash || semanticHash(config);
}

/**
 * Monotonic in-process config commit counter. Read-model layout caches use it
 * as an in-memory invalidation signal without touching the config file; direct
 * file edits are caught by the model's signature check or the watcher, which
 * republishes the config snapshot and advances this counter.
 */
let configCommitRevision = 0;

export function getConfigCommitRevision(): number {
  return configCommitRevision;
}

export function noteConfigCommit(): void {
  configCommitRevision += 1;
}

function writeCommittedConfigLocked(config: AppConfig, finalRevision: number, previousHash: string): void {
  config.preferencesRevision = finalRevision;
  const text = `${JSON.stringify(config, null, 2)}\n`;
  // `semanticHash` canonicalizes and JSON-encodes the value itself, so the
  // JSON.parse(JSON.stringify(...)) round-trip that used to precede it was
  // redundant: undefined properties and array holes stringify identically.
  const targetHash = semanticHash(config);
  const intent: WriteIntent = { targetHash, previousHash, at: new Date().toISOString() };
  writeJsonAtomic(CONFIG_INTENT_FILE, intent);
  try {
    writeTextAtomic(CONFIG_FILE, text);
  } catch (error) {
    try {
      unlinkSync(CONFIG_INTENT_FILE);
    } catch {
      /* ignore */
    }
    throw error;
  }
  persistFloorBestEffort(finalRevision);
  const lastGood = tryWriteLastGood(text, targetHash);
  noteConfigCommit();
  if (lastGood) {
    try {
      unlinkSync(CONFIG_INTENT_FILE);
    } catch {
      /* ignore */
    }
  }
  // The write is committed; publish it so request paths see the new config
  // without touching disk again.
  readConfigState();
}

const configWriteQueue = new SerialTaskQueue();

/**
 * Single locked config writer. Refuses to write while recovery is pending or
 * the config is unreadable; drops the mutation if another writer changed the
 * file while the async mutator ran. In-process callers are additionally
 * serialized by the same FIFO queue used for app-state writes, so concurrent
 * preference requests do not spin on the cross-process lock.
 */
export async function updateConfig<T>(mutator: (config: AppConfig) => T | Promise<T>): Promise<T> {
  return configWriteQueue.run(() =>
    withFileLock(CONFIG_FILE, async () => {
      const inspection = inspectAndRepairConfigLocked();
      if (inspection.state === 'pending') throw new ConfigRecoveryPendingError();
      if (inspection.state === 'unreadable') {
        throw new ConfigRecoveryPendingError('配置无法读取，已保留原文件，等待确认恢复');
      }
      const config = inspection.config;
      const beforeMutationHash = semanticHash(config);
      const result = await mutator(config);
      if (semanticHash(config) === beforeMutationHash) return result;
      const current = readRawConfig();
      if (!current.valid || !current.exists || current.semanticHash !== inspection.baselineHash) {
        if (current.exists && !current.readError) {
          const hash = externalHashOf(current);
          const backup = externalBackupPath(hash);
          if (backup) ensureBackupFile(backup, current.text);
        }
        throw new ConfigRecoveryPendingError();
      }
      let finalRevision = normalizeStoredRevision(config.preferencesRevision);
      const minimumRevision = Math.max(currentFloor(), Math.max(0, lastIssuedRevision));
      if (finalRevision <= minimumRevision) finalRevision = incrementRevision(minimumRevision);
      writeCommittedConfigLocked(config, finalRevision, inspection.baselineHash);
      return result;
    }),
  );
}

export function loadConfig(): AppConfig {
  return ensureConfigState().config;
}

export async function assertConfigWritable(): Promise<void> {
  await withFileLock(CONFIG_FILE, () => {
    const inspection = inspectAndRepairConfigLocked();
    if (inspection.state !== 'normal') {
      throw new ConfigRecoveryPendingError(
        inspection.state === 'unreadable'
          ? '配置无法读取，已保留原文件，等待确认恢复'
          : '配置已被外部修改，请先确认恢复',
      );
    }
  });
}

/**
 * Startup initialization after the single-instance check and before serving.
 * Fresh installs create an empty baseline; corrupt configs without a baseline
 * keep their bytes and are only backed up as orphans (or refuse startup when
 * that backup cannot be written).
 */
export async function initializeConfigRecovery(): Promise<void> {
  await withFileLock(CONFIG_FILE, () => {
    const raw = readRawConfig();
    const lastGood = readLastGood();
    if (!raw.exists && !lastGood) {
      const config = emptyConfig();
      const text = `${JSON.stringify(config, null, 2)}\n`;
      try {
        writeTextAtomic(CONFIG_FILE, text);
        noteConfigCommit();
      } catch (error) {
        throw new Error(`初始化配置失败（${CONFIG_FILE}）：${error instanceof Error ? error.message : String(error)}`);
      }
      tryWriteLastGood(text, semanticHash(config));
      return;
    }
    if (raw.exists && !raw.valid && !lastGood) {
      if (raw.readError) {
        if (!quarantineUnreadableLocked(raw, 'orphan')) {
          throw new Error(`config.json 无法读取且无法隔离，已保留原文件：${CONFIG_FILE}`);
        }
        return;
      }
      if (!raw.rawHash) {
        throw new Error(`config.json 无法读取且无法备份，已保留原文件：${CONFIG_FILE}`);
      }
      const orphan = orphanBackupPath(raw.rawHash);
      if (!isRegularFile(orphan) && !ensureBackupFile(orphan, raw.text)) {
        throw new Error(`config.json 已损坏且无法写入备份，已保留原文件：${CONFIG_FILE}`);
      }
      return;
    }
    inspectAndRepairConfigLocked();
  });
  reloadConfigFromDisk();
}

export async function applyConfigRecovery(
  action: 'restore' | 'adopt' | 'reset',
  externalHash: string,
): Promise<Preferences> {
  return withFileLock(CONFIG_FILE, () => {
    inspectAndRepairConfigLocked();
    const state = readConfigState();
    if (state.state === 'normal') return getPreferences();
    if (!state.externalHash || state.externalHash !== externalHash) {
      throw new ConfigRecoveryStaleError();
    }
    const raw = readRawConfig();
    const lastGood = readLastGood();

    if (action === 'restore') {
      if (state.state !== 'pending' || !lastGood) {
        throw new ConfigBackupUnavailableError('没有可恢复的配置备份');
      }
      if (state.externalHash !== 'missing') {
        if (!raw.exists) throw new ConfigBackupUnavailableError();
        if (raw.readError) {
          if (!quarantineUnreadableLocked(raw, 'external')) {
            throw new ConfigBackupUnavailableError('无法隔离不可读的 config.json，配置未修改');
          }
        } else {
          const backup = externalBackupPath(state.externalHash);
          if (!backup || !ensureBackupFile(backup, raw.text)) throw new ConfigBackupUnavailableError();
        }
      }
      const finalConfig = normalizeConfigObject(lastGood.parsed);
      const base = Math.max(
        normalizeStoredRevision(lastGood.parsed.preferencesRevision),
        normalizeExternalRevision(raw.valid && raw.parsed ? raw.parsed.preferencesRevision : 0),
        currentFloor(),
        Math.max(0, lastIssuedRevision),
      );
      const finalRevision = incrementRevision(base);
      writeCommittedConfigLocked(finalConfig, finalRevision, lastGood.entry.hash);
      return getPreferences();
    }

    if (action === 'adopt') {
      if (state.state !== 'pending' || !state.adoptable || !raw.exists || !raw.valid || !raw.parsed || raw.readError) {
        throw new ConfigNotAdoptableError();
      }
      const backup = externalBackupPath(state.externalHash);
      if (!backup || !ensureBackupFile(backup, raw.text)) throw new ConfigBackupUnavailableError();
      const finalConfig = normalizeConfigObject(raw.parsed);
      const base = Math.max(
        normalizeExternalRevision(raw.parsed.preferencesRevision),
        normalizeStoredRevision(lastGood?.parsed.preferencesRevision ?? 0),
        currentFloor(),
        Math.max(0, lastIssuedRevision),
      );
      const finalRevision = incrementRevision(base);
      writeCommittedConfigLocked(finalConfig, finalRevision, lastGood?.entry.hash ?? 'none');
      return getPreferences();
    }

    if (state.state !== 'unreadable') throw new ConfigRecoveryStaleError('当前状态不可重置');
    if (raw.exists) {
      if (raw.readError) {
        if (!quarantineUnreadableLocked(raw, 'orphan')) {
          throw new ConfigBackupUnavailableError('无法隔离不可读的 config.json，配置未修改');
        }
      } else {
        if (!raw.rawHash) throw new ConfigBackupUnavailableError();
        const orphan = orphanBackupPath(raw.rawHash);
        if (!ensureBackupFile(orphan, raw.text)) throw new ConfigBackupUnavailableError();
      }
    }
    const finalConfig = emptyConfig();
    const finalRevision = incrementRevision(Math.max(currentFloor(), Math.max(0, lastIssuedRevision)));
    writeCommittedConfigLocked(finalConfig, finalRevision, 'none');
    return getPreferences();
  });
}

function normalizeDefaultSystemPromptIds(value: unknown): Partial<Record<AgentBackend, string>> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Partial<Record<AgentBackend, string>> = {};
  for (const backend of AGENT_BACKENDS) {
    const id = (value as Record<string, unknown>)[backend];
    if (typeof id !== 'string') continue;
    const trimmed = id.trim();
    if (!trimmed || trimmed.length > 200) continue;
    out[backend] = trimmed;
  }
  return out;
}

function isBackend(value: unknown): value is AgentBackend {
  return typeof value === 'string' && (AGENT_BACKENDS as readonly string[]).includes(value);
}

/** Unknown keys and malformed values are dropped; the survive keys keep their order. */
function normalizeBackendSelection(value: unknown): BackendSelection | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const out: BackendSelection = {};
  if ('model' in record) {
    const model = record.model;
    if (model === null) out.model = null;
    else if (typeof model === 'string') out.model = model.trim() ? model : null;
  }
  if ('effort' in record) {
    const effort = record.effort;
    if (effort === null) out.effort = null;
    else if (isEffortLevel(effort)) out.effort = effort;
  }
  if ('fastMode' in record) {
    const fastMode = record.fastMode;
    if (fastMode === null) out.fastMode = null;
    else if (typeof fastMode === 'boolean') out.fastMode = fastMode;
  }
  if ('ultracode' in record) {
    const ultracode = record.ultracode;
    if (ultracode === null) out.ultracode = null;
    else if (typeof ultracode === 'boolean') out.ultracode = ultracode;
  }
  return Object.keys(out).length > 0 ? out : null;
}

export function normalizeLastSelection(value: unknown): Partial<Record<AgentBackend, BackendSelection>> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Partial<Record<AgentBackend, BackendSelection>> = {};
  const record = value as Record<string, unknown>;
  // Iterate the known list, not the input's keys: an unknown runtime's entry
  // must not survive into preferences a client reads.
  for (const backend of AGENT_BACKENDS) {
    if (!Object.hasOwn(record, backend)) continue;
    const selection = normalizeBackendSelection(record[backend]);
    if (selection) out[backend] = selection;
  }
  return out;
}

const MAX_PINNED_BACKENDS = 2;

export function normalizePinnedBackends(value: unknown): AgentBackend[] {
  if (!Array.isArray(value)) return [];
  const out: AgentBackend[] = [];
  for (const item of value) {
    if (!isBackend(item) || out.includes(item)) continue;
    out.push(item);
    if (out.length >= MAX_PINNED_BACKENDS) break;
  }
  return out;
}

/**
 * The stored selection, with the pre-per-backend fields as the Claude Code
 * fallback. Only a missing `lastSelection` is migrated: an explicit empty
 * object means the user has no remembered selection.
 */
function readLastSelection(config: AppConfig): Partial<Record<AgentBackend, BackendSelection>> {
  if (config.lastSelection !== undefined) return normalizeLastSelection(config.lastSelection);
  const model = typeof config.lastModel === 'string' ? config.lastModel : null;
  const effort = isEffortLevel(config.lastEffort) ? config.lastEffort : null;
  if (model === null && effort === null) return {};
  return { 'claude-code': { model, effort } };
}

function normalizeLastBackend(value: unknown): AgentBackend {
  return isBackend(value) ? value : 'claude-code';
}

/**
 * Keeps the pre-per-backend fields readable by older clients. A custom effort
 * has no legacy spelling, so only a known level survives in `lastEffort`.
 * Without a Claude Code entry there is nothing newer to translate, so the old
 * fields keep their value instead of being cleared.
 */
function writeClaudeCompat(config: AppConfig, selection: BackendSelection | undefined): void {
  if (!selection) return;
  const effort = selection.effort ?? null;
  config.lastModel = selection.model ?? null;
  config.lastEffort = isEffortLevel(effort) ? effort : null;
}

/** Identifies this server process; a client resets revisions when it changes. */
const PREFERENCES_EPOCH = randomUUID();

function buildPreferences(config: AppConfig, revision: number): Preferences {
  const layout = normalizeSidebarLayout({
    projectSessionOrder: config.projectSessionOrder,
    sidebarSections: config.sidebarSections,
  });
  // One top-level order drives rendering and the section array. Older configs
  // have no block order; normalization yields the historical layout.
  const sidebarBlockOrder = normalizeSidebarBlockOrder(config.sidebarBlockOrder, layout.sidebarSections);
  const sectionById = new Map(layout.sidebarSections.map((section) => [section.id, section]));
  const sidebarSections = sidebarBlockOrder
    .map((id) => sectionById.get(id))
    .filter((section): section is SidebarSection => Boolean(section));
  return {
    defaultModel: config.defaultModel ?? null,
    lastModel: config.lastModel ?? null,
    lastBackend: normalizeLastBackend(config.lastBackend),
    lastSelection: readLastSelection(config),
    pinnedBackends: normalizePinnedBackends(config.pinnedBackends),
    lastPermissionMode: isPermissionMode(config.lastPermissionMode) ? config.lastPermissionMode : null,
    lastEffort: isKnownEffortLevel(config.lastEffort) ? config.lastEffort : null,
    defaultSystemPromptIds: normalizeDefaultSystemPromptIds(config.defaultSystemPromptIds),
    appearance: config.appearance ? normalizeAppearance(config.appearance) : { ...DEFAULT_APPEARANCE },
    display: config.display ? normalizeDisplay(config.display) : { ...DEFAULT_DISPLAY },
    notifications: config.notifications ? normalizeNotifications(config.notifications) : { ...DEFAULT_NOTIFICATIONS },
    shortcuts: normalizeShortcuts(config.shortcuts),
    primaryNumberShortcutTarget: config.primaryNumberShortcutTarget === 'tabs' ? 'tabs' : 'chats',
    projectOrder: Array.isArray(config.projectOrder)
      ? config.projectOrder.filter((item): item is string => typeof item === 'string')
      : [],
    pinnedOrder: Array.isArray(config.pinnedOrder)
      ? config.pinnedOrder.filter((item): item is string => typeof item === 'string')
      : [],
    sessionSortMode: normalizeSessionSortMode(config.sessionSortMode),
    projectSessionOrder: layout.projectSessionOrder,
    sidebarSections,
    sidebarBlockOrder,
    sidebarNavOrder: normalizeSidebarNavOrder(config.sidebarNavOrder),
    sidebarNavHidden: normalizeSidebarNavHidden(config.sidebarNavHidden),
    preferencesRevision: revision,
    preferencesEpoch: PREFERENCES_EPOCH,
    projectVisibility: normalizeProjectVisibility(config.projectVisibility),
    hiddenProjects: normalizeHiddenProjects(config.hiddenProjects),
    projectMerges: normalizeProjectMerges(config.projectMerges),
  };
}

export function getPreferences(): Preferences {
  const state = ensureConfigState();
  const floor = currentFloor();
  let candidate: number;
  if (state.state === 'pending') {
    candidate = Math.max(state.lastGoodRevision, state.externalRevision, floor);
  } else if (state.state === 'unreadable') {
    candidate = Math.max(floor, Math.max(0, lastIssuedRevision));
  } else {
    const revision = state.trusted
      ? normalizeStoredRevision(state.config.preferencesRevision)
      : normalizeExternalRevision(state.config.preferencesRevision);
    candidate = Math.max(revision, floor);
  }
  if (candidate > MAX_STORED_REVISION) throw new ConfigRevisionLimitError();
  let issued = candidate;
  if (lastIssuedFingerprint !== null && state.fingerprint !== lastIssuedFingerprint && issued <= lastIssuedRevision) {
    if (lastIssuedRevision >= MAX_STORED_REVISION) throw new ConfigRevisionLimitError();
    issued = lastIssuedRevision + 1;
  } else if (issued < lastIssuedRevision) {
    issued = lastIssuedRevision;
  }
  lastIssuedRevision = issued;
  lastIssuedFingerprint = state.fingerprint;
  const preferences = buildPreferences(state.config, issued);
  if (state.recovery) preferences.configRecovery = { ...state.recovery };
  return preferences;
}

export interface PreferencesPatch extends Preferences {
  /**
   * An explicit shortcut edit. Merged under the same lock as the rest of the
   * patch, so two clients changing different ids cannot lose each other.
   * Mutually exclusive with `shortcuts`, which keeps the legacy whole-table
   * semantics for older clients.
   */
  shortcutsPatch?: ShortcutPatch;
  /**
   * Per-backend default prompt edits. `null` removes one backend's key; unlike
   * `Preferences.defaultSystemPromptIds`, the patch may therefore carry nulls.
   * Kept separate so the stored/returned shape stays string-only.
   */
  defaultSystemPromptIdsPatch?: Partial<Record<AgentBackend, string | null>>;
}

export function applyPreferencesPatch(config: AppConfig, patch: PreferencesPatch): void {
  if ('defaultModel' in patch) config.defaultModel = patch.defaultModel ?? null;
  if ('lastBackend' in patch) config.lastBackend = normalizeLastBackend(patch.lastBackend);
  if ('lastModel' in patch || 'lastEffort' in patch || patch.lastSelection !== undefined) {
    const next = readLastSelection(config);
    if ('lastModel' in patch || 'lastEffort' in patch) {
      const claude: BackendSelection = { ...(next['claude-code'] ?? {}) };
      if ('lastModel' in patch) {
        const model = patch.lastModel;
        claude.model = typeof model === 'string' && model.trim() ? model : null;
      }
      if ('lastEffort' in patch) claude.effort = isEffortLevel(patch.lastEffort) ? patch.lastEffort : null;
      next['claude-code'] = claude;
    }
    if (patch.lastSelection !== undefined) {
      const normalized = normalizeLastSelection(patch.lastSelection);
      for (const backend of AGENT_BACKENDS) {
        if (Object.hasOwn(normalized, backend)) next[backend] = normalized[backend];
      }
    }
    for (const backend of AGENT_BACKENDS) {
      const entry = next[backend];
      if (entry && Object.keys(entry).length === 0) delete next[backend];
    }
    config.lastSelection = next;
    writeClaudeCompat(config, next['claude-code']);
  }
  if (patch.pinnedBackends !== undefined) {
    config.pinnedBackends = normalizePinnedBackends(patch.pinnedBackends);
  }
  if ('lastPermissionMode' in patch) {
    config.lastPermissionMode = isPermissionMode(patch.lastPermissionMode) ? patch.lastPermissionMode : null;
  }
  if (patch.defaultSystemPromptIds !== undefined) {
    config.defaultSystemPromptIds = normalizeDefaultSystemPromptIds(patch.defaultSystemPromptIds);
  }
  if (patch.defaultSystemPromptIdsPatch !== undefined) {
    const next = { ...normalizeDefaultSystemPromptIds(config.defaultSystemPromptIds) };
    for (const backend of AGENT_BACKENDS) {
      if (!Object.hasOwn(patch.defaultSystemPromptIdsPatch, backend)) continue;
      const id = patch.defaultSystemPromptIdsPatch[backend];
      if (id === null) delete next[backend];
      else if (typeof id === 'string' && id.trim() && id.length <= 200) next[backend] = id.trim();
    }
    config.defaultSystemPromptIds = next;
  }
  if (patch.appearance !== undefined) {
    config.appearance = normalizeAppearance(patch.appearance);
  }
  if (patch.display !== undefined) {
    config.display = normalizeDisplay(patch.display);
  }
  if (patch.notifications !== undefined) {
    config.notifications = normalizeNotifications(patch.notifications);
  }
  if (patch.shortcuts !== undefined) {
    config.shortcuts = normalizeShortcuts(patch.shortcuts);
  } else if (patch.shortcutsPatch !== undefined) {
    config.shortcuts = normalizeShortcuts(applyShortcutPatch(config.shortcuts, patch.shortcutsPatch));
  }
  if (patch.primaryNumberShortcutTarget !== undefined) {
    config.primaryNumberShortcutTarget = patch.primaryNumberShortcutTarget === 'tabs' ? 'tabs' : 'chats';
  }
  if (patch.projectOrder !== undefined) {
    config.projectOrder = patch.projectOrder.filter((item): item is string => typeof item === 'string');
  }
  if (patch.projectVisibility !== undefined) {
    config.projectVisibility = normalizeProjectVisibility(patch.projectVisibility);
  }
  if (patch.hiddenProjects !== undefined) {
    config.hiddenProjects = normalizeHiddenProjects(patch.hiddenProjects);
  }
  // `projectMerges` is deliberately not writable here: a merge needs
  // canonical and chain validation under the same lock, and has its own
  // endpoints. Older clients sending the field must not bypass that.
  bumpPreferencesRevision(config);
}

export async function savePreferences(patch: PreferencesPatch): Promise<Preferences> {
  await updateConfig((config) => applyPreferencesPatch(config, patch));
  return getPreferences();
}

export type SidebarCommandError =
  | 'request_malformed'
  | 'section_missing'
  | 'section_limit'
  | 'section_duplicate'
  | 'section_name_required'
  | 'section_order_invalid'
  | 'sidebar_limit';

type SidebarCommandResult =
  | { ok: true; preferences: Preferences; changed: boolean }
  | { ok: false; error: SidebarCommandError };

function uniqueOrder(value: unknown, limit: number): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const id = item.trim();
    if (!id || id.length > 200 || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= limit) break;
  }
  return out;
}

function normalizeSectionName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  if (!name || name.length > SIDEBAR_LIMITS.sectionName) return null;
  return name;
}

function sameOrder(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

function sameSectionName(a: string, b: string): boolean {
  return a.toLocaleLowerCase() === b.toLocaleLowerCase();
}

/**
 * Apply one sidebar command under the config lock. Each branch touches a
 * single container, so two devices reordering different projects (or editing
 * different sections) never overwrite each other's work.
 */
export async function applySidebarCommand(
  command: SidebarCommand,
  options: { pinnedIds?: string[] } = {},
): Promise<SidebarCommandResult> {
  const outcome = await updateConfig((config): { error: SidebarCommandError | null; changed: boolean } => {
    let mode = normalizeSessionSortMode(config.sessionSortMode);
    const projectOrder = normalizeProjectSessionOrder(config.projectSessionOrder);
    let sections = normalizeSidebarSections(config.sidebarSections);
    // The section array follows the block order's section subsequence; keeping
    // both in one canonical order means every consumer (menus, older clients,
    // the flattening for number shortcuts) agrees without a second sort.
    let blocks = normalizeSidebarBlockOrder(config.sidebarBlockOrder, sections);
    {
      const sectionById = new Map(sections.map((section) => [section.id, section]));
      const ordered = blocks
        .map((id) => sectionById.get(id))
        .filter((section): section is SidebarSection => Boolean(section));
      if (ordered.length === sections.length) sections = ordered;
    }
    let pinned = Array.isArray(config.pinnedOrder)
      ? config.pinnedOrder.filter((id): id is string => typeof id === 'string')
      : [];
    let navOrder = normalizeSidebarNavOrder(config.sidebarNavOrder);
    let navHidden = normalizeSidebarNavHidden(config.sidebarNavHidden);
    let navChanged = false;
    let changed = false;
    let error: SidebarCommandError | null = null;

    switch (command.type) {
      case 'set-sort-mode': {
        const next = normalizeSessionSortMode(command.mode);
        if (next !== mode) {
          mode = next;
          changed = true;
        }
        break;
      }
      case 'reorder-project-sessions': {
        const path = typeof command.projectPath === 'string' ? command.projectPath.trim() : '';
        if (!path || !isSafeSidebarKey(path)) {
          error = 'request_malformed';
          break;
        }
        const submitted = uniqueOrder(command.order, SIDEBAR_LIMITS.projectSessions);
        const next = mergeProjectOrder(projectOrder[path] ?? [], submitted);
        if (!sameOrder(next, projectOrder[path] ?? [])) changed = true;
        projectOrder[path] = next;
        if (mode !== 'manual') {
          mode = 'manual';
          changed = true;
        }
        break;
      }
      case 'restore-project-sort': {
        const path = typeof command.projectPath === 'string' ? command.projectPath.trim() : '';
        if (!path || !isSafeSidebarKey(path)) {
          error = 'request_malformed';
          break;
        }
        if (command.order === null) {
          if (Object.hasOwn(projectOrder, path)) {
            delete projectOrder[path];
            changed = true;
          }
        } else {
          const next = uniqueOrder(command.order, SIDEBAR_LIMITS.projectSessions);
          if (!sameOrder(next, projectOrder[path] ?? [])) changed = true;
          projectOrder[path] = next;
        }
        const nextMode = normalizeSessionSortMode(command.mode);
        if (nextMode !== mode) {
          mode = nextMode;
          changed = true;
        }
        break;
      }
      case 'reorder-pinned': {
        // Pinned membership lives in session state, not in the rank array:
        // newly pinned sessions have no rank yet. The route supplies the ids
        // that are actually pinned so a reorder can insert them without
        // letting a crafted client append arbitrary ids.
        const allowed = options.pinnedIds ? new Set(options.pinnedIds) : null;
        const submitted = uniqueOrder(command.order, SIDEBAR_LIMITS.projectSessions).filter(
          (id) => !allowed || allowed.has(id),
        );
        // Without a membership list (a direct caller) only ranked ids may move;
        // the HTTP route always passes the pinned ids from session state.
        const next = allowed ? mergeProjectOrder(pinned, submitted) : mergeSectionOrder(pinned, submitted);
        if (!sameOrder(next, pinned)) {
          pinned = next;
          changed = true;
        }
        break;
      }
      case 'reorder-section-sessions': {
        const section = sections.find((item) => item.id === command.sectionId);
        if (!section) {
          error = 'section_missing';
          break;
        }
        const submitted = uniqueOrder(command.order, SIDEBAR_LIMITS.sectionSessions);
        const next = mergeSectionOrder(section.sessionIds, submitted);
        if (!sameOrder(next, section.sessionIds)) {
          section.sessionIds = next;
          changed = true;
        }
        break;
      }
      case 'create-section': {
        const moveSessionId =
          typeof command.sessionId === 'string' && command.sessionId.length > 0 ? command.sessionId : null;
        if (command.sessionId !== undefined && !moveSessionId) {
          error = 'request_malformed';
          break;
        }
        const name = normalizeSectionName(command.name);
        if (!name) {
          error = 'section_name_required';
          break;
        }
        if (sections.length >= SIDEBAR_LIMITS.sections) {
          error = 'section_limit';
          break;
        }
        if (sections.some((item) => sameSectionName(item.name, name))) {
          error = 'section_duplicate';
          break;
        }
        if (moveSessionId) {
          let detached = false;
          sections = sections.map((item) => {
            if (!item.sessionIds.includes(moveSessionId)) return item;
            detached = true;
            return { ...item, sessionIds: item.sessionIds.filter((id) => id !== moveSessionId) };
          });
          if (detached) changed = true;
        }
        // A client may propose the id of a section it optimistically inserted,
        // so the confirmed row keeps the same identity. Accept only a simple
        // token that collides with nothing; otherwise mint a server id.
        const requestedId = command.id;
        const requestedUsable =
          typeof requestedId === 'string' &&
          requestedId.length > 0 &&
          requestedId.length <= 64 &&
          /^[A-Za-z0-9_-]+$/.test(requestedId) &&
          requestedId !== SIDEBAR_BLOCK_PINNED &&
          requestedId !== SIDEBAR_BLOCK_PROJECTS &&
          !sections.some((item) => item.id === requestedId) &&
          !blocks.includes(requestedId);
        let id = requestedUsable && typeof requestedId === 'string' ? requestedId : randomUUID();
        while (sections.some((item) => item.id === id)) id = randomUUID();
        sections.push({ id, name, sessionIds: moveSessionId ? [moveSessionId] : [] });
        // New sections land after the last existing section, just above 项目
        // when the user has not moved the project group. `null` means there is
        // no section at all — distinct from "the last block is a section",
        // which also yields an insert index equal to the array length.
        let insertAt: number | null = null;
        for (let index = blocks.length - 1; index >= 0; index -= 1) {
          const blockId = blocks[index]!;
          if (blockId !== SIDEBAR_BLOCK_PINNED && blockId !== SIDEBAR_BLOCK_PROJECTS) {
            insertAt = index + 1;
            break;
          }
        }
        if (insertAt === null) {
          const projects = blocks.indexOf(SIDEBAR_BLOCK_PROJECTS);
          insertAt = projects >= 0 ? projects : blocks.length;
        }
        blocks.splice(insertAt, 0, id);
        changed = true;
        break;
      }
      case 'rename-section': {
        const section = sections.find((item) => item.id === command.sectionId);
        if (!section) {
          error = 'section_missing';
          break;
        }
        const name = normalizeSectionName(command.name);
        if (!name) {
          error = 'section_name_required';
          break;
        }
        if (sections.some((item) => item.id !== section.id && sameSectionName(item.name, name))) {
          error = 'section_duplicate';
          break;
        }
        if (section.name !== name) {
          section.name = name;
          changed = true;
        }
        break;
      }
      case 'delete-section': {
        const index = sections.findIndex((item) => item.id === command.sectionId);
        if (index < 0) {
          error = 'section_missing';
          break;
        }
        sections.splice(index, 1);
        blocks = blocks.filter((id) => id !== command.sectionId);
        changed = true;
        break;
      }
      case 'reorder-sections': {
        const submitted = uniqueOrder(command.order, SIDEBAR_LIMITS.sections);
        const byId = new Map(sections.map((item) => [item.id, item]));
        if (submitted.length !== sections.length || submitted.some((id) => !byId.has(id))) {
          error = 'section_order_invalid';
          break;
        }
        const next = submitted.map((id) => byId.get(id)!);
        if (
          !sameOrder(
            next.map((item) => item.id),
            sections.map((item) => item.id),
          )
        )
          changed = true;
        sections = next;
        // Older clients only know the section order; map it into the block
        // slots so 置顶 and 项目 keep their positions.
        const mapped = mergeProjectOrder(blocks, submitted);
        if (!sameOrder(mapped, blocks)) {
          blocks = mapped;
          changed = true;
        }
        break;
      }
      case 'reorder-blocks': {
        if (!Array.isArray(command.order)) {
          error = 'request_malformed';
          break;
        }
        // Tolerate a client that has not seen a section created or removed on
        // another device: unknown ids are dropped and unseen blocks keep their
        // slots instead of failing the whole drag.
        const known = new Set(blocks);
        const submitted = uniqueOrder(command.order, SIDEBAR_LIMITS.sections + 2).filter((id) => known.has(id));
        const next = mergeProjectOrder(blocks, submitted);
        if (!sameOrder(next, blocks)) {
          blocks = next;
          changed = true;
          const sectionById = new Map(sections.map((section) => [section.id, section]));
          sections = blocks
            .map((id) => sectionById.get(id))
            .filter((section): section is SidebarSection => Boolean(section));
        }
        break;
      }
      case 'set-nav': {
        if (!Array.isArray(command.order) || !Array.isArray(command.hidden)) {
          error = 'request_malformed';
          break;
        }
        // Each customize edit saves the whole order and hidden set at once.
        // Unknown ids from another device are dropped; unseen destination ids
        // keep their slots, like the other sidebar order commands.
        const submitted = uniqueOrder(command.order, SIDEBAR_LIMITS.navItems);
        const base = navOrder.length > 0 ? navOrder : [...DEFAULT_SIDEBAR_NAV_ORDER];
        const nextOrder = mergeProjectOrder(base, submitted);
        const nextHidden = normalizeSidebarNavHidden(command.hidden);
        if (!sameOrder(nextOrder, base) || !sameOrder(nextHidden, navHidden)) {
          navOrder = nextOrder;
          navHidden = nextHidden;
          navChanged = true;
        }
        break;
      }
      case 'move-session-to-section': {
        if (!sections.some((item) => item.id === command.sectionId)) {
          error = 'section_missing';
          break;
        }
        const nextSections = sections.map((item) => ({
          ...item,
          sessionIds:
            item.id === command.sectionId
              ? [command.sessionId, ...item.sessionIds.filter((id) => id !== command.sessionId)]
              : item.sessionIds.filter((id) => id !== command.sessionId),
        }));
        nextSections.forEach((item, index) => {
          const before = sections[index];
          if (!before || !sameOrder(item.sessionIds, before.sessionIds)) changed = true;
        });
        sections = nextSections;
        // Pin is an independent state; section membership never edits the
        // pinned rank or the session's pinnedAt.
        break;
      }
      case 'move-session-to-project': {
        const nextSections = sections.map((item) => ({
          ...item,
          sessionIds: item.sessionIds.filter((id) => id !== command.sessionId),
        }));
        nextSections.forEach((item, index) => {
          const before = sections[index];
          if (!before || !sameOrder(item.sessionIds, before.sessionIds)) changed = true;
        });
        sections = nextSections;
        break;
      }
      default: {
        error = 'request_malformed';
        break;
      }
    }

    if (error) return { error, changed: false };
    if (countSidebarIds(projectOrder, sections, pinned) > SIDEBAR_LIMITS.totalSessions) {
      return { error: 'sidebar_limit', changed: false };
    }
    if (!changed && !navChanged) return { error: null, changed: false };

    config.sessionSortMode = mode;
    config.projectSessionOrder = projectOrder;
    config.sidebarSections = sections;
    config.sidebarBlockOrder = blocks;
    config.pinnedOrder = pinned;
    if (navChanged) {
      config.sidebarNavOrder = navOrder.length > 0 ? navOrder : undefined;
      config.sidebarNavHidden = navHidden;
    }
    bumpPreferencesRevision(config);
    return { error: null, changed: true };
  });

  if (outcome.error) return { ok: false, error: outcome.error };
  return { ok: true, preferences: getPreferences(), changed: outcome.changed };
}

/** Drop one id from the pinned rank. Returns whether anything changed. */
export async function removePinnedOrderEntry(sessionId: string): Promise<boolean> {
  // Most pin toggles have no manual rank to clean up. Read once without the
  // lock first; if the id is absent, skip the locked inspect+rewrite pass.
  // A concurrent writer adding the same id only leaves a benign stale entry
  // (readers filter it and the next pin/move cleans it).
  const config = loadConfig();
  const current = Array.isArray(config.pinnedOrder) ? config.pinnedOrder : [];
  if (!current.includes(sessionId)) return false;
  return updateConfig((config) => {
    const existing = Array.isArray(config.pinnedOrder) ? config.pinnedOrder : [];
    const next = existing.filter((id) => id !== sessionId);
    if (next.length === existing.length) return false;
    config.pinnedOrder = next;
    bumpPreferencesRevision(config);
    return true;
  });
}

/**
 * A deleted transcript must not leave ranks behind. Stale ids are otherwise
 * harmless (readers filter them), but a later drag would keep carrying them.
 */
export async function pruneSessionFromSidebar(sessionId: string): Promise<boolean> {
  return updateConfig((config) => {
    let changed = false;
    const pinned = (Array.isArray(config.pinnedOrder) ? config.pinnedOrder : []).filter((id) => id !== sessionId);
    if (pinned.length !== (config.pinnedOrder ?? []).length) changed = true;

    const projectOrder = normalizeProjectSessionOrder(config.projectSessionOrder);
    for (const key of Object.keys(projectOrder)) {
      const current = projectOrder[key] ?? [];
      const next = current.filter((id) => id !== sessionId);
      if (next.length === current.length) continue;
      changed = true;
      if (next.length === 0) delete projectOrder[key];
      else projectOrder[key] = next;
    }

    const sections = normalizeSidebarSections(config.sidebarSections);
    for (const section of sections) {
      const next = section.sessionIds.filter((id) => id !== sessionId);
      if (next.length === section.sessionIds.length) continue;
      section.sessionIds = next;
      changed = true;
    }

    if (!changed) return false;
    config.pinnedOrder = pinned;
    config.projectSessionOrder = projectOrder;
    config.sidebarSections = sections;
    bumpPreferencesRevision(config);
    return true;
  });
}

/** Token the file-backed instance currently uses; requests read it from memory. */
let cachedToken: string | null = null;
/** Inode/size/mtime identity of the token file backing `cachedToken`. */
let tokenFileStamp: string | null = null;

function tokenStampOf(stat: { ino: bigint; size: bigint; mtimeNs: bigint }): string {
  return `${stat.ino}:${stat.size}:${stat.mtimeNs}`;
}

/**
 * Open the token file and read its bytes through the same descriptor that
 * supplies the cache stamp, so a concurrent atomic rename can never pair one
 * file's stamp with another file's content (and a reader never sees a truncated
 * write).
 */
async function readTokenFileSnapshotAsync(): Promise<{ token: string; stamp: string } | null> {
  let handle;
  try {
    handle = await openAsync(TOKEN_FILE, 'r');
  } catch {
    return null;
  }
  try {
    const stat = await handle.stat({ bigint: true });
    const token = (await handle.readFile('utf8')).trim();
    return { token, stamp: tokenStampOf(stat) };
  } catch {
    return null;
  } finally {
    try {
      await handle.close();
    } catch {
      /* ignore */
    }
  }
}

/** Replace the token file atomically with restrictive permissions. */
export function writeTokenFile(token: string): void {
  assertCanWritePersistentState();
  ensureStateDir();
  // Reuse the reviewed atomic-write helper (temp + rename + failure cleanup) so
  // the token path adds no new synchronous sink sites.
  writeTextAtomic(TOKEN_FILE, token + '\n');
  cachedToken = token;
  // The stamp is read lazily by the next async refresh; no synchronous stat.
  tokenFileStamp = null;
  try {
    chmodSync(TOKEN_FILE, 0o600);
  } catch {
    /* the mode is best effort on filesystems that do not support it */
  }
}

function loadToken(): string {
  if (process.env.HERMIT_TOKEN) return process.env.HERMIT_TOKEN;
  if (cachedToken) return cachedToken;
  if (canWritePersistentState()) ensureStateDir();
  try {
    if (existsSync(TOKEN_FILE)) {
      const existing = readFileSync(TOKEN_FILE, 'utf8').trim();
      if (existing) {
        cachedToken = existing;
        tokenFileStamp = null;
        return existing;
      }
    }
  } catch {
    /* unreadable/missing token stays empty until the writer grant */
  }
  if (!canWritePersistentState()) return '';
  const token = randomBytes(24).toString('base64url');
  writeTokenFile(token);
  return token;
}

export function getToken(): string {
  return loadToken();
}

/** Read-only token load for trial/read-only API boot (never creates the file). */
export function getTokenReadOnly(): string {
  return loadToken();
}

/** Writer activation reloads token from disk and persists one if missing. */
export function reloadTokenForWriter(): string {
  if (process.env.HERMIT_TOKEN) return process.env.HERMIT_TOKEN;
  cachedToken = null;
  tokenFileStamp = null;
  return loadToken();
}

/**
 * Re-read the token file synchronously (startup/writer-activation path).
 * Request paths use `refreshTokenFromFileAsync` so they never block on disk.
 */
export function refreshTokenFromFile(): string {
  if (process.env.HERMIT_TOKEN) return process.env.HERMIT_TOKEN;
  cachedToken = null;
  tokenFileStamp = null;
  return loadToken();
}

async function refreshTokenFromFileAsyncInner(): Promise<string> {
  if (process.env.HERMIT_TOKEN) return process.env.HERMIT_TOKEN;
  let pathStamp: string | null = null;
  try {
    pathStamp = tokenStampOf(await statAsync(TOKEN_FILE, { bigint: true }));
  } catch {
    pathStamp = null;
  }
  if (pathStamp !== null && cachedToken !== null && tokenFileStamp === pathStamp) return cachedToken;
  const snapshot = await readTokenFileSnapshotAsync();
  if (snapshot?.token) {
    cachedToken = snapshot.token;
    tokenFileStamp = snapshot.stamp;
    return snapshot.token;
  }
  // Missing, unreadable or empty/truncated: fall back to the synchronous load
  // path (never returns an empty token to an authorized check; a writable
  // process regenerates it, a read-only one stays empty).
  cachedToken = null;
  tokenFileStamp = null;
  return loadToken();
}

let tokenRefreshTail: Promise<unknown> = Promise.resolve();

/**
 * Re-read the token file without blocking the event loop. The Supervisor uses
 * this before answering health/stop so a rotation performed by the API is
 * accepted immediately. An unchanged file (inode/size/mtime) is served from
 * cache after one async stat; a replaced file is read back through a single
 * descriptor. Refreshes are serialized so an older read can never overwrite a
 * newer token in the cache.
 */
export function refreshTokenFromFileAsync(): Promise<string> {
  const run = tokenRefreshTail.then(refreshTokenFromFileAsyncInner, refreshTokenFromFileAsyncInner);
  tokenRefreshTail = run.catch(() => undefined);
  return run;
}

/** Keep the cached token in step with a rotation written by another role process. */
export async function syncTokenCacheFromFile(): Promise<void> {
  if (process.env.HERMIT_TOKEN) return;
  await refreshTokenFromFileAsync();
}
