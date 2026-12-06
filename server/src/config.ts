import { randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { processAlive } from './process/alive.js';
import {
  AGENT_BACKENDS,
  applyShortcutPatch,
  DEFAULT_APPEARANCE,
  DEFAULT_DISPLAY,
  DEFAULT_NOTIFICATIONS,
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
 * The dev-only "share the production data" switch. It lives in the instance
 * directory, not `config.json`: the config file's location is exactly what the
 * switch decides, so it cannot live inside it.
 */
const DEV_FILE = path.join(STATE_DIR, 'dev.json');

interface DevSettings {
  /** Read the production config/state/attachments instead of the dev ones. */
  shareData: boolean;
}

export function readDevSettings(): DevSettings {
  const raw = readJson<{ shareData?: unknown }>(DEV_FILE, {});
  return { shareData: raw?.shareData === true };
}

/** Writes the switch; the caller must restart the server for it to apply. */
export function writeDevSettings(patch: Partial<DevSettings>): DevSettings {
  const next = readDevSettings();
  if (typeof patch.shareData === 'boolean') next.shareData = patch.shareData;
  writeJsonAtomic(DEV_FILE, next);
  return next;
}

/**
 * User data — projects, preferences, per-session state, attachments. A dev
 * instance can point this at the production directory so both see the same
 * data. Instance identity (token, server.json, processes) and live state
 * (queue/runs) never move: two servers sharing them would fight over one
 * claim.
 */
/** The switch value this process booted with; a later write needs a restart. */
export const DEV_SHARE_DATA_AT_BOOT = OWNER === 'dev' && readDevSettings().shareData;
/** An explicit `HERMIT_DATA_DIR` outranks the switch, which then does nothing. */
export const DATA_DIR_OVERRIDDEN = Boolean(process.env.HERMIT_DATA_DIR);
export const DATA_DIR = process.env.HERMIT_DATA_DIR || (DEV_SHARE_DATA_AT_BOOT ? PRODUCTION_DATA_DIR : STATE_DIR);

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
export const INSTANCE_FILE = path.join(STATE_DIR, 'server.json');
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
  // The target directory is not always STATE_DIR: a dev server writes the
  // shared `~/.hermit-ai/config.json`, and that directory may not exist yet.
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  renameSync(temp, file);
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
 * Dev with `shareData` and the packaged app write the same `state.json` /
 * `config.json`; without this, an older snapshot on one side silently drops the
 * other's acknowledgement. The wait is async so a lock held by a another
 * process never blocks this server's event loop.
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
  const lockFile = `${file}.lock`;
  const timeoutMs = options.timeoutMs ?? 1_000;
  const retryMs = options.retryMs ?? 10;
  const nonce = randomBytes(8).toString('hex');
  const deadline = Date.now() + timeoutMs;
  // The shared data directory may not exist yet (dev points at a production
  // folder before the packaged app ever ran).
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

/**
 * Read-modify-write `config.json` under the cross-process lock. `loadConfig`
 * stays lock-free for readers; writers must go through this.
 */
export async function updateConfig<T>(mutator: (config: AppConfig) => T): Promise<T> {
  return withFileLock(CONFIG_FILE, () => {
    const config = loadConfig();
    const result = mutator(config);
    saveConfig(config);
    return result;
  });
}

export function loadConfig(): AppConfig {
  const config = readJson<AppConfig>(CONFIG_FILE, { projects: [] });
  if (!Array.isArray(config.projects)) config.projects = [];
  return config;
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

export function saveConfig(config: AppConfig): void {
  writeJsonAtomic(CONFIG_FILE, config);
}

/** Identifies this server process; a client resets revisions when it changes. */
const PREFERENCES_EPOCH = randomUUID();

export function getPreferences(): Preferences {
  const config = loadConfig();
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
    preferencesRevision: config.preferencesRevision ?? 0,
    preferencesEpoch: PREFERENCES_EPOCH,
    projectVisibility: normalizeProjectVisibility(config.projectVisibility),
    hiddenProjects: normalizeHiddenProjects(config.hiddenProjects),
    projectMerges: normalizeProjectMerges(config.projectMerges),
  };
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
  config.preferencesRevision = (config.preferencesRevision ?? 0) + 1;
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
        let id = randomUUID();
        while (sections.some((item) => item.id === id)) id = randomUUID();
        sections.push({ id, name, sessionIds: [] });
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
        const nextPinned = pinned.filter((id) => id !== command.sessionId);
        if (nextPinned.length !== pinned.length) {
          pinned = nextPinned;
          changed = true;
        }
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
        const nextPinned = pinned.filter((id) => id !== command.sessionId);
        if (nextPinned.length !== pinned.length) {
          pinned = nextPinned;
          changed = true;
        }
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
    if (!changed) return { error: null, changed: false };

    config.sessionSortMode = mode;
    config.projectSessionOrder = projectOrder;
    config.sidebarSections = sections;
    config.sidebarBlockOrder = blocks;
    config.pinnedOrder = pinned;
    config.preferencesRevision = (config.preferencesRevision ?? 0) + 1;
    return { error: null, changed: true };
  });

  if (outcome.error) return { ok: false, error: outcome.error };
  return { ok: true, preferences: getPreferences(), changed: outcome.changed };
}

/** Drop one id from the pinned rank. Returns whether anything changed. */
export async function removePinnedOrderEntry(sessionId: string): Promise<boolean> {
  return updateConfig((config) => {
    const current = Array.isArray(config.pinnedOrder) ? config.pinnedOrder : [];
    const next = current.filter((id) => id !== sessionId);
    if (next.length === current.length) return false;
    config.pinnedOrder = next;
    config.preferencesRevision = (config.preferencesRevision ?? 0) + 1;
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
    config.preferencesRevision = (config.preferencesRevision ?? 0) + 1;
    return true;
  });
}

/** Replace the token file with restrictive permissions. */
export function writeTokenFile(token: string): void {
  ensureStateDir();
  writeFileSync(TOKEN_FILE, token + '\n', { mode: 0o600 });
  try {
    chmodSync(TOKEN_FILE, 0o600);
  } catch {
    /* the mode is best effort on filesystems that do not support it */
  }
}

export function getToken(): string {
  if (process.env.HERMIT_TOKEN) return process.env.HERMIT_TOKEN;
  ensureStateDir();
  if (existsSync(TOKEN_FILE)) {
    const existing = readFileSync(TOKEN_FILE, 'utf8').trim();
    if (existing) return existing;
  }
  const token = randomBytes(24).toString('base64url');
  writeTokenFile(token);
  return token;
}
