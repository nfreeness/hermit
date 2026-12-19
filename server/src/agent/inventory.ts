import { existsSync, realpathSync, watch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import type { AgentBackend, CodexMcpServerInfo, CommandInfo, SkillRef } from '@hermit/protocol';
import { INVENTORY_FILE, readJson, writeJsonAtomic } from '../config.js';

/**
 * The one read-through store for a runtime's skill and command inventory.
 *
 * Every consumer asks this module; a backend registers one source that knows
 * how to read its runtime. Codex's skill and MCP reads live in its source and
 * nowhere else. Claude reports its runtime skills through the SDK init
 * handshake (written to the capability cache) and keeps the file scan in its
 * extension provider.
 *
 * Freshness is event-driven: runtime notifications, file watchers and write
 * results invalidate a snapshot. A read returns the last snapshot immediately
 * and refreshes behind it; only a missing snapshot waits for the runtime.
 * Skills are the first answer; an optional live section (MCP status) reads on
 * its own and merges into the snapshot later, so it never blocks first paint.
 * The projection is disposable and persisted to `STATE_DIR/inventory.json` with
 * the source's binary/home fingerprint, so a cold start paints the previous
 * list before the runtime answers. A failed refresh keeps that list and marks
 * it `stale`; a failed live section only fills `mcpError`.
 */

export type InventoryInvalidation = 'skills' | 'mcp' | 'all';

export type InventoryRefreshReason =
  | 'missing'
  | 'ttl'
  | 'manual'
  | 'startup'
  | 'fingerprint'
  | 'skills-changed'
  | 'mcp-changed'
  | 'invalidated';

interface InventorySkillError {
  path: string;
  message: string;
}

/** What one source read returned. Missing fields keep the previous snapshot. */
interface InventoryReadResult {
  skills: SkillRef[];
  commands?: CommandInfo[];
  skillErrors?: InventorySkillError[];
}

/** The live section a source reads separately, so it never blocks skills. */
interface InventoryLiveResult {
  mcpServers: CodexMcpServerInfo[];
  mcpError?: string | null;
}

interface InventoryReadRequest {
  /** Directory the view is filtered to; null for an overview read. */
  cwd: string | null;
  /** A machine-wide view over every registered project directory. */
  overview: boolean;
  /** The directories an overview covers; a per-project read gets its cwd. */
  cwds: string[];
  /** The caller asked for a fresh read (manual refresh). */
  force: boolean;
  reason: InventoryRefreshReason;
  /** The snapshot this read replaces, so a source can keep sections it did not read. */
  previous: InventorySnapshot | null;
}

/**
 * One backend's inventory reader. The source is the only place that talks to
 * its runtime; the store owns caching, persistence and invalidation.
 */
export interface InventorySource {
  backend: AgentBackend;
  /** Binary/version/home identity; a changed value invalidates a persisted read. */
  fingerprint(): string | null;
  read(request: InventoryReadRequest): Promise<InventoryReadResult>;
  /**
   * Read the slow live section (MCP status) on its own. The store merges the
   * result into the snapshot later; a first read never waits for it.
   */
  readLive?(request: InventoryReadRequest): Promise<InventoryLiveResult>;
  /** Skill files this runtime watches; each change invalidates in the store. */
  watchPaths?(cwd: string | null): string[];
}

export interface InventorySnapshot {
  backend: AgentBackend;
  cwd: string | null;
  /** Present on an overview snapshot: the project directories it covers. */
  cwds?: string[];
  skills: SkillRef[];
  commands: CommandInfo[];
  skillErrors: InventorySkillError[];
  mcpServers: CodexMcpServerInfo[];
  mcpError: string | null;
  generatedAt: string;
  /** The last read failed (or the fingerprint changed); the rows above are older. */
  stale: boolean;
  error?: { code: string; message: string };
}

const INVENTORY_VERSION = 1;
const INVENTORY_TTL_MS = 5 * 60_000;
/** After a failed refresh, reads keep the snapshot without retrying for this long. */
const INVENTORY_RETRY_MS = 5_000;

const STORE_TTL_FALLBACK_MS = INVENTORY_TTL_MS;

interface PersistedEntry {
  backend: AgentBackend;
  cwd: string | null;
  cwds?: string[];
  fingerprint: string | null;
  skills: SkillRef[];
  commands: CommandInfo[];
  skillErrors: InventorySkillError[];
  mcpServers: CodexMcpServerInfo[];
  mcpError: string | null;
  generatedAt: string;
}

interface PersistedFile {
  version: number;
  entries: Record<string, PersistedEntry>;
}

interface InventoryStoreOptions {
  /** Persistence target; null keeps the store in memory only (tests). */
  file?: string | null;
  ttlMs?: number;
  now?: () => number;
}

type Listener = (snapshot: InventorySnapshot) => void;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeCwd(cwd: string | null): string | null {
  if (!cwd) return null;
  const resolved = path.resolve(cwd);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function keyOf(backend: AgentBackend, cwd: string | null): string {
  return `${backend}|${cwd ?? ''}`;
}

/**
 * The overview scope is separate from every per-directory scope: switching the
 * conversation must not change what the extension page shows, and a page read
 * must not overwrite the catalog the composer filters by cwd.
 */
function overviewKeyOf(backend: AgentBackend): string {
  return `${backend}|\u0000overview`;
}

/** The live section has its own in-flight/cache identity inside one snapshot. */
function liveKeyOf(key: string): string {
  return `${key}\u0000mcp`;
}

function normalizeDirectories(cwds: readonly string[]): string[] {
  const seen = new Set<string>();
  for (const cwd of cwds) {
    const normalized = normalizeCwd(cwd);
    if (normalized) seen.add(normalized);
  }
  return [...seen].sort();
}

function sameDirectories(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((dir, index) => dir === right[index]);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function emptySnapshot(
  backend: AgentBackend,
  cwd: string | null,
  generatedAt: string,
  error?: InventorySnapshot['error'],
): InventorySnapshot {
  return {
    backend,
    cwd,
    skills: [],
    commands: [],
    skillErrors: [],
    mcpServers: [],
    mcpError: null,
    generatedAt,
    stale: Boolean(error),
    ...(error ? { error } : {}),
  };
}

function isSkillRef(value: unknown): value is SkillRef {
  return isRecord(value) && typeof value.name === 'string' && value.name !== '';
}

function isCommandInfo(value: unknown): value is CommandInfo {
  return isRecord(value) && typeof value.name === 'string' && value.name !== '';
}

function isSkillError(value: unknown): value is InventorySkillError {
  return isRecord(value) && typeof value.path === 'string' && typeof value.message === 'string';
}

function isMcpServer(value: unknown): value is CodexMcpServerInfo {
  return isRecord(value) && typeof value.name === 'string';
}

function readPersistedEntry(value: unknown): PersistedEntry | null {
  if (!isRecord(value)) return null;
  const backend = value.backend;
  if (backend !== 'claude-code' && backend !== 'codex') return null;
  if (value.cwd !== null && typeof value.cwd !== 'string') return null;
  if (typeof value.generatedAt !== 'string') return null;
  const skills = Array.isArray(value.skills) ? value.skills.filter(isSkillRef) : [];
  const commands = Array.isArray(value.commands) ? value.commands.filter(isCommandInfo) : [];
  const skillErrors = Array.isArray(value.skillErrors) ? value.skillErrors.filter(isSkillError) : [];
  const mcpServers = Array.isArray(value.mcpServers) ? value.mcpServers.filter(isMcpServer) : [];
  const cwds = Array.isArray(value.cwds)
    ? value.cwds.filter((entry): entry is string => typeof entry === 'string' && entry !== '')
    : undefined;
  return {
    backend,
    cwd: value.cwd as string | null,
    ...(cwds !== undefined ? { cwds } : {}),
    fingerprint: typeof value.fingerprint === 'string' ? value.fingerprint : null,
    skills,
    commands,
    skillErrors,
    mcpServers,
    mcpError: typeof value.mcpError === 'string' ? value.mcpError : null,
    generatedAt: value.generatedAt,
  };
}

/**
 * A disposable read-through cache for one or more backends. The server owns one
 * instance; tests build their own with a temporary file and clock.
 */
export class InventoryStore {
  private readonly file: string | null;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly sources = new Map<AgentBackend, InventorySource>();
  private readonly snapshots = new Map<string, InventorySnapshot>();
  private readonly fingerprints = new Map<string, string | null>();
  private readonly lastReadAt = new Map<string, number>();
  private readonly inflight = new Map<string, Promise<InventorySnapshot>>();
  /** The directories an in-flight scan was started for, to detect a changed overview scope. */
  private readonly inflightCwds = new Map<string, string[]>();
  private readonly inflightReasons = new Map<string, InventoryRefreshReason>();
  /** A refresh signal that arrived while another read was in flight. */
  private readonly dirty = new Map<string, InventoryRefreshReason>();
  private readonly liveInflight = new Map<string, Promise<void>>();
  private readonly liveDirty = new Map<string, InventoryRefreshReason>();
  private readonly liveReadAt = new Map<string, number>();
  private readonly listeners = new Set<Listener>();
  private readonly watchers = new Map<string, FSWatcher>();
  private readonly pendingInvalidations = new Map<AgentBackend, InventoryInvalidation>();
  private readonly invalidationTimers = new Map<AgentBackend, NodeJS.Timeout>();
  /** Registered project directories the overview read queries. */
  private directories: string[] = [];
  private loaded = false;

  constructor(options: InventoryStoreOptions = {}) {
    this.file = options.file === undefined ? INVENTORY_FILE : options.file;
    this.ttlMs = options.ttlMs ?? STORE_TTL_FALLBACK_MS;
    this.now = options.now ?? Date.now;
  }

  /** Register the one reader for a backend; a second is a wiring bug. */
  registerSource(source: InventorySource): void {
    if (this.sources.has(source.backend)) {
      throw new Error(`inventory source already registered for ${source.backend}`);
    }
    this.sources.set(source.backend, source);
  }

  hasSource(backend: AgentBackend): boolean {
    return this.sources.has(backend);
  }

  /** Every backend with a reader, for the startup warm-up. */
  backends(): AgentBackend[] {
    return [...this.sources.keys()];
  }

  /**
   * The project directories an overview covers. The extension router supplies
   * its full known-project set; startup warms the configured projects.
   */
  setDirectories(cwds: readonly string[]): void {
    this.directories = normalizeDirectories(cwds);
  }

  private directorySet(): string[] {
    return [...this.directories];
  }

  /** Subscribe to every refreshed snapshot, successful or stale. */
  onChange(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The last snapshot without triggering a read; null when none is known. */
  peek(backend: AgentBackend, cwd: string | null): InventorySnapshot | null {
    this.loadPersisted();
    const normalized = normalizeCwd(cwd);
    return this.snapshots.get(keyOf(backend, normalized)) ?? null;
  }

  /** The machine-wide projection, without triggering a read. */
  peekOverview(backend: AgentBackend): InventorySnapshot | null {
    this.loadPersisted();
    return this.snapshots.get(overviewKeyOf(backend)) ?? null;
  }

  /** The skill projection for a capability read; undefined means never reported. */
  peekSkills(backend: AgentBackend, cwd: string | null): SkillRef[] | undefined {
    return this.peek(backend, cwd)?.skills;
  }

  /**
   * Read the inventory. A known snapshot is returned at once (fresh or stale);
   * a stale one is refreshed behind the answer. Only a first read and a scope
   * change wait for the runtime. `force` waits for a fresh read, for an
   * explicit refresh.
   */
  async read(
    backend: AgentBackend,
    cwd: string | null,
    options: {
      force?: boolean;
      overview?: boolean;
      cwds?: readonly string[];
      reason?: InventoryRefreshReason;
      /**
       * Sections a manual refresh must re-read. Absent means every section;
       * the extension page's per-module refresh uses it so refreshing skills
       * does not restart the MCP read (and the other way round).
       */
      sections?: InventoryInvalidation;
    } = {},
  ): Promise<InventorySnapshot> {
    const source = this.sources.get(backend);
    const overview = options.overview === true;
    const normalized = overview ? null : normalizeCwd(cwd);
    this.loadPersisted();
    if (overview && options.cwds) this.setDirectories(options.cwds);
    if (!source) {
      const empty = emptySnapshot(backend, normalized, new Date(this.now()).toISOString(), {
        code: 'inventory_unsupported',
        message: '这个运行时没有技能清单',
      });
      if (overview) empty.cwds = this.directorySet();
      return empty;
    }
    const key = overview ? overviewKeyOf(backend) : keyOf(backend, normalized);
    const snapshot = this.snapshots.get(key) ?? null;
    const currentDirectories = this.directorySet();
    const scopeChanged = overview && snapshot !== null && !sameDirectories(snapshot.cwds ?? [], currentDirectories);
    const reason = options.reason ?? 'missing';
    // Watch before any branch: a first-ever read must install the file
    // invalidation too, not only a subsequent one.
    if (overview) {
      for (const dir of this.directorySet()) this.ensureWatched(source, dir);
    } else {
      this.ensureWatched(source, normalized);
    }
    if (options.force) {
      const sections = options.sections ?? 'all';
      // An MCP-only refresh still needs a container to merge into; a first
      // read has none, and a changed project set belongs to another scope, so
      // both read the skill section too.
      const refreshSkills = sections !== 'mcp' || !this.snapshots.get(key) || scopeChanged;
      const forced = refreshSkills
        ? await this.forceRefresh(source, key, normalized, overview)
        : (this.snapshots.get(key) as InventorySnapshot);
      // A manual refresh covers the requested sections only: refreshing
      // skills must not restart the MCP read, and the other way round.
      if (sections !== 'skills') await this.ensureLive(source, key, normalized, overview, true);
      return this.snapshots.get(key) ?? forced;
    }
    if (!snapshot || scopeChanged) {
      if (overview) {
        // A newly added or removed project changes the overview's identity,
        // and a first scan might still cover an older scope. Wait for the
        // running scan unless it already covers the current directories; then
        // either share that answer or start one for the current scope.
        while (this.inflight.has(key)) {
          const running = this.inflightCwds.get(key);
          if (running && sameDirectories(running, this.directorySet())) break;
          await this.inflight.get(key)?.catch(() => {
            // A failed old-scope scan is replaced below.
          });
        }
        const current = this.directorySet();
        const latest = this.snapshots.get(key);
        if (latest && sameDirectories(latest.cwds ?? [], current)) {
          void this.ensureLive(source, key, normalized, overview);
          return latest;
        }
      }
      // A failed scope-change scan keeps the old rows, but records the scope
      // it was asked for so the next read backs off instead of rescanning.
      const base = snapshot ?? this.snapshots.get(key) ?? null;
      const previous = overview && base ? { ...base, cwds: this.directorySet() } : base;
      const first = await this.refresh(
        source,
        key,
        normalized,
        overview,
        scopeChanged ? 'invalidated' : reason,
        previous,
      );
      // The first answer is the skill rows; MCP arrives in the background.
      void this.ensureLive(source, key, normalized, overview);
      return first;
    }
    void this.ensureLive(source, key, normalized, overview);
    const lastRead = this.lastReadAt.get(key) ?? 0;
    const since = this.now() - lastRead;
    if (!snapshot.stale) {
      if (since < this.ttlMs) return snapshot;
      // Keep the last list on screen and refresh behind it.
      this.scheduleRefresh(source, key, normalized, overview, 'ttl', snapshot);
      return snapshot;
    }
    if (since >= INVENTORY_RETRY_MS) {
      // A stale snapshot from a previous run (or a failed refresh) refreshes
      // once; repeated reads inside the retry window do not spawn again.
      this.scheduleRefresh(source, key, normalized, overview, 'fingerprint', snapshot);
    }
    return snapshot;
  }

  /**
   * Mark snapshots stale and refresh them in the background. The invalidation
   * kind picks which runtime sections a source must re-read; the previous rows
   * stay visible until the refresh answers.
   */
  invalidate(backend: AgentBackend, modules: InventoryInvalidation = 'all'): void {
    const source = this.sources.get(backend);
    this.loadPersisted();
    const skillsChanged = modules !== 'mcp';
    const liveChanged = modules !== 'skills';
    if (source) {
      // A first read has no snapshot yet, so the loop below sees nothing. A
      // signal that arrives while any read is in flight must still re-read
      // after it lands.
      const prefix = `${backend}|`;
      if (skillsChanged) {
        const reason = modules === 'skills' ? 'skills-changed' : 'invalidated';
        for (const key of this.inflight.keys()) {
          if (key.startsWith(prefix)) this.dirty.set(key, reason);
        }
      }
      if (liveChanged) {
        const reason = modules === 'mcp' ? 'mcp-changed' : 'invalidated';
        for (const key of this.liveInflight.keys()) {
          if (key.startsWith(prefix)) this.liveDirty.set(key, reason);
        }
      }
    }
    for (const [key, snapshot] of this.snapshots) {
      if (snapshot.backend !== backend) continue;
      const overview = snapshot.cwds !== undefined;
      if (skillsChanged) {
        if (!snapshot.stale) this.snapshots.set(key, { ...snapshot, stale: true });
        if (!source) continue;
        const reason = modules === 'skills' ? 'skills-changed' : 'invalidated';
        this.scheduleRefresh(source, key, overview ? null : snapshot.cwd, overview, reason, snapshot);
      }
      if (liveChanged && source) {
        // The live section is independent: its failure must not make the skill
        // rows stale, and re-reading it must not re-read skills.
        void this.scheduleLiveRefresh(
          source,
          key,
          overview ? null : snapshot.cwd,
          overview,
          modules === 'mcp' ? 'mcp-changed' : 'invalidated',
          snapshot,
        );
      }
    }
  }

  /** Startup warm-up: refresh the machine-wide projection behind the first page load. */
  async warm(cwds: readonly string[]): Promise<void> {
    this.setDirectories(cwds);
    for (const backend of this.sources.keys()) {
      try {
        await this.read(backend, null, { overview: true, reason: 'startup' });
      } catch {
        // A warm-up is an optimization; the next read retries.
      }
    }
  }

  private fingerprintOf(source: InventorySource): string | null {
    try {
      return source.fingerprint();
    } catch {
      return null;
    }
  }

  /**
   * An explicit refresh must not coalesce into an in-flight non-forced read.
   * Wait for that read, then issue a real forced read; if the in-flight read is
   * itself forced, its answer is the manual answer.
   */
  private async forceRefresh(
    source: InventorySource,
    key: string,
    cwd: string | null,
    overview: boolean,
  ): Promise<InventorySnapshot> {
    while (this.inflight.has(key)) {
      const running = this.inflight.get(key)!;
      const wasManual = this.inflightReasons.get(key) === 'manual';
      await running.catch(() => {
        // A failed non-forced read is replaced by the forced one below.
      });
      if (wasManual) {
        const latest = this.snapshots.get(key);
        if (latest && (!overview || sameDirectories(latest.cwds ?? [], this.directorySet()))) {
          return latest;
        }
      }
    }
    const latest = this.snapshots.get(key) ?? null;
    const previous = overview && latest ? { ...latest, cwds: this.directorySet() } : latest;
    return this.refresh(source, key, cwd, overview, 'manual', previous);
  }

  /**
   * Start the live section when it is due. Non-forced reads fire and forget;
   * a forced read awaits a fresh live answer so a manual refresh can return it.
   */
  private ensureLive(
    source: InventorySource,
    key: string,
    cwd: string | null,
    overview: boolean,
    force = false,
  ): Promise<void> {
    if (!source.readLive) return Promise.resolve();
    if (force) return this.forceLiveRefresh(source, key, cwd, overview);
    const liveKey = liveKeyOf(key);
    if (this.now() - (this.liveReadAt.get(liveKey) ?? 0) < this.ttlMs) return Promise.resolve();
    return this.scheduleLiveRefresh(source, key, cwd, overview, 'ttl', this.snapshots.get(key) ?? null);
  }

  /** Wait out any in-flight live read, then issue one that starts after it. */
  private async forceLiveRefresh(
    source: InventorySource,
    key: string,
    cwd: string | null,
    overview: boolean,
  ): Promise<void> {
    if (!source.readLive) return;
    const liveKey = liveKeyOf(key);
    while (this.liveInflight.has(liveKey)) {
      await this.liveInflight.get(liveKey)!.catch(() => {
        // A failed live read is replaced by the forced one below.
      });
    }
    await this.refreshLive(source, key, cwd, overview, 'manual', this.snapshots.get(key) ?? null).catch(() => {
      // The failure is reported through `mcpError` on the snapshot.
    });
    // A signal that arrived while the forced live read ran queued a follow-up;
    // the manual response must not beat it.
    while (this.liveInflight.has(liveKey)) {
      await this.liveInflight.get(liveKey)!.catch(() => {});
    }
  }

  private scheduleRefresh(
    source: InventorySource,
    key: string,
    cwd: string | null,
    overview: boolean,
    reason: InventoryRefreshReason,
    previous: InventorySnapshot,
  ): void {
    if (this.inflight.has(key)) {
      // The in-flight answer is from before this signal; re-read once it lands.
      this.dirty.set(key, reason);
      return;
    }
    void this.refresh(source, key, cwd, overview, reason, previous).catch(() => {
      // The refresh reports its own failure through the snapshot.
    });
  }

  private scheduleLiveRefresh(
    source: InventorySource,
    key: string,
    cwd: string | null,
    overview: boolean,
    reason: InventoryRefreshReason,
    previous: InventorySnapshot | null,
  ): Promise<void> {
    if (!source.readLive) return Promise.resolve();
    const liveKey = liveKeyOf(key);
    if (this.liveInflight.has(liveKey)) {
      this.liveDirty.set(liveKey, reason);
      return this.liveInflight.get(liveKey)!;
    }
    const task = this.refreshLive(source, key, cwd, overview, reason, previous);
    void task.catch(() => {
      // The live section reports its own failure through `mcpError`.
    });
    return task;
  }

  private async refresh(
    source: InventorySource,
    key: string,
    cwd: string | null,
    overview: boolean,
    reason: InventoryRefreshReason,
    previous: InventorySnapshot | null,
  ): Promise<InventorySnapshot> {
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const cwds = overview ? this.directorySet() : cwd ? [cwd] : [];
    const task = Promise.resolve().then(async (): Promise<InventorySnapshot> => {
      const fingerprint = this.fingerprintOf(source);
      try {
        const result = await source.read({
          cwd,
          overview,
          cwds,
          force: reason === 'manual',
          reason,
          previous: previous ?? this.snapshots.get(key) ?? null,
        });
        const before = previous ?? this.snapshots.get(key) ?? null;
        // A live-section read may have merged while this skill read was in
        // flight; keep that newer row instead of restoring the older one.
        const latest = this.snapshots.get(key) ?? before;
        const snapshot: InventorySnapshot = {
          backend: source.backend,
          cwd,
          ...(overview ? { cwds } : {}),
          skills: result.skills ?? [],
          commands: result.commands ?? before?.commands ?? [],
          skillErrors: result.skillErrors ?? [],
          mcpServers: latest?.mcpServers ?? [],
          mcpError: latest?.mcpError ?? null,
          generatedAt: new Date(this.now()).toISOString(),
          stale: false,
        };
        this.snapshots.set(key, snapshot);
        this.fingerprints.set(key, fingerprint);
        this.lastReadAt.set(key, this.now());
        // A skill root that did not exist before the read can now be watched.
        if (overview) {
          for (const dir of cwds) this.ensureWatched(source, dir);
        } else {
          this.ensureWatched(source, cwd);
        }
        this.persist();
        this.emit(snapshot);
        return snapshot;
      } catch (error) {
        // Skills keep the pre-refresh rows, but live data may have merged
        // while this skills read was in flight; never roll that back.
        const current = this.snapshots.get(key) ?? null;
        const base = previous ?? current ?? emptySnapshot(source.backend, cwd, new Date(this.now()).toISOString());
        const stale: InventorySnapshot = {
          ...base,
          ...(overview && base.cwds === undefined ? { cwds } : {}),
          mcpServers: current?.mcpServers ?? base.mcpServers,
          mcpError: current?.mcpError ?? base.mcpError,
          stale: true,
          error: { code: 'inventory_read_failed', message: messageOf(error) },
        };
        this.snapshots.set(key, stale);
        this.lastReadAt.set(key, this.now());
        this.emit(stale);
        return stale;
      } finally {
        this.inflight.delete(key);
        this.inflightCwds.delete(key);
        this.inflightReasons.delete(key);
        const pending = this.dirty.get(key);
        if (pending) {
          this.dirty.delete(key);
          const latest = this.snapshots.get(key);
          if (latest) this.scheduleRefresh(source, key, cwd, overview, pending, latest);
        }
      }
    });
    this.inflight.set(key, task);
    this.inflightCwds.set(key, cwds);
    this.inflightReasons.set(key, reason);
    return task;
  }

  private async refreshLive(
    source: InventorySource,
    key: string,
    cwd: string | null,
    overview: boolean,
    reason: InventoryRefreshReason,
    previous: InventorySnapshot | null,
  ): Promise<void> {
    const liveKey = liveKeyOf(key);
    const existing = this.liveInflight.get(liveKey);
    if (existing) return existing;
    const task = Promise.resolve().then(async (): Promise<void> => {
      const cwds = overview ? this.directorySet() : cwd ? [cwd] : [];
      try {
        const result = await source.readLive!({
          cwd,
          overview,
          cwds,
          force: reason === 'manual',
          reason,
          previous: previous ?? this.snapshots.get(key) ?? null,
        });
        const current = this.snapshots.get(key);
        if (!current) return;
        const next: InventorySnapshot = {
          ...current,
          mcpServers: result.mcpServers,
          mcpError: result.mcpError ?? null,
        };
        this.snapshots.set(key, next);
        this.liveReadAt.set(liveKey, this.now());
        this.persist();
        this.emit(next);
      } catch (error) {
        const current = this.snapshots.get(key);
        if (!current) return;
        // A live failure keeps the skill rows usable and their `stale` flag
        // untouched; only the MCP row reports the failure.
        const next: InventorySnapshot = { ...current, mcpError: messageOf(error) };
        this.snapshots.set(key, next);
        this.liveReadAt.set(liveKey, this.now());
        this.persist();
        this.emit(next);
      } finally {
        this.liveInflight.delete(liveKey);
        const pending = this.liveDirty.get(liveKey);
        if (pending) {
          this.liveDirty.delete(liveKey);
          const latest = this.snapshots.get(key);
          if (latest) void this.scheduleLiveRefresh(source, key, cwd, overview, pending, latest);
        }
      }
    });
    this.liveInflight.set(liveKey, task);
    return task;
  }

  private emit(snapshot: InventorySnapshot): void {
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // A consumer's failure is not the inventory's.
      }
    }
  }

  private ensureWatched(source: InventorySource, cwd: string | null): void {
    const paths = source.watchPaths?.(cwd) ?? [];
    for (const dir of paths) {
      if (this.watchers.has(dir) || !existsSync(dir)) continue;
      try {
        const watcher = watch(dir, { recursive: true }, () => this.scheduleInvalidate(source.backend, 'skills'));
        watcher.on('error', () => {
          try {
            watcher.close();
          } catch {
            /* already closed */
          }
          this.watchers.delete(dir);
        });
        watcher.unref?.();
        this.watchers.set(dir, watcher);
      } catch {
        // Watching is best effort; the runtime's own notification still invalidates.
      }
    }
  }

  private scheduleInvalidate(backend: AgentBackend, modules: InventoryInvalidation): void {
    const pending = this.pendingInvalidations.get(backend);
    const next = pending === undefined || pending === modules ? modules : 'all';
    this.pendingInvalidations.set(backend, next);
    const existing = this.invalidationTimers.get(backend);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.invalidationTimers.delete(backend);
      const requested = this.pendingInvalidations.get(backend) ?? 'all';
      this.pendingInvalidations.delete(backend);
      this.invalidate(backend, requested);
    }, 200);
    timer.unref?.();
    this.invalidationTimers.set(backend, timer);
  }

  private loadPersisted(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.file) return;
    const raw = readJson<unknown>(this.file, {});
    if (!isRecord(raw) || raw.version !== INVENTORY_VERSION || !isRecord(raw.entries)) return;
    for (const [key, value] of Object.entries(raw.entries)) {
      const entry = readPersistedEntry(value);
      if (!entry) continue;
      const snapshot: InventorySnapshot = {
        backend: entry.backend,
        cwd: entry.cwd,
        ...(entry.cwds !== undefined ? { cwds: entry.cwds } : {}),
        skills: entry.skills,
        commands: entry.commands,
        skillErrors: entry.skillErrors,
        mcpServers: entry.mcpServers,
        mcpError: entry.mcpError,
        generatedAt: entry.generatedAt,
        stale: false,
      };
      const source = this.sources.get(entry.backend);
      const fingerprintChanged = source ? this.fingerprintOf(source) !== entry.fingerprint : false;
      if (fingerprintChanged) snapshot.stale = true;
      this.snapshots.set(key, snapshot);
      this.fingerprints.set(key, entry.fingerprint);
      const at = Date.parse(entry.generatedAt);
      // A changed runtime must refresh on the first read, not after the
      // failure backoff; the old projection is only there to paint first.
      const readAt = fingerprintChanged || !Number.isFinite(at) ? 0 : at;
      this.lastReadAt.set(key, readAt);
      this.liveReadAt.set(liveKeyOf(key), readAt);
      if (source) {
        if (entry.cwds !== undefined) {
          for (const dir of entry.cwds) this.ensureWatched(source, dir);
        } else {
          this.ensureWatched(source, normalizeCwd(entry.cwd));
        }
      }
    }
  }

  private persist(): void {
    if (!this.file) return;
    const entries: Record<string, PersistedEntry> = {};
    for (const [key, snapshot] of this.snapshots) {
      entries[key] = {
        backend: snapshot.backend,
        cwd: snapshot.cwd,
        ...(snapshot.cwds !== undefined ? { cwds: snapshot.cwds } : {}),
        fingerprint: this.fingerprints.get(key) ?? null,
        skills: snapshot.skills,
        commands: snapshot.commands,
        skillErrors: snapshot.skillErrors,
        mcpServers: snapshot.mcpServers,
        mcpError: snapshot.mcpError,
        generatedAt: snapshot.generatedAt,
      };
    }
    try {
      writeJsonAtomic(this.file, { version: INVENTORY_VERSION, entries } satisfies PersistedFile);
    } catch {
      // The projection is disposable; a failing disk must not fail the read.
    }
  }
}

/** The server's instance: every backend registers here once. */
export const inventory = new InventoryStore();

export function registerInventorySource(source: InventorySource): void {
  inventory.registerSource(source);
}

export function hasInventorySource(backend: AgentBackend): boolean {
  return inventory.hasSource(backend);
}

export function readInventory(
  backend: AgentBackend,
  cwd: string | null,
  options?: {
    force?: boolean;
    overview?: boolean;
    cwds?: readonly string[];
    reason?: InventoryRefreshReason;
    sections?: InventoryInvalidation;
  },
): Promise<InventorySnapshot> {
  return inventory.read(backend, cwd, options);
}

export function peekInventorySkills(backend: AgentBackend, cwd: string | null): SkillRef[] | undefined {
  return inventory.peekSkills(backend, cwd);
}

export function peekInventoryOverview(backend: AgentBackend): InventorySnapshot | null {
  return inventory.peekOverview(backend);
}

export function invalidateInventory(backend: AgentBackend, modules: InventoryInvalidation = 'all'): void {
  inventory.invalidate(backend, modules);
}

/** Refresh every configured project once the server is up. */
export function warmInventories(cwds: readonly string[]): Promise<void> {
  return inventory.warm(cwds);
}
