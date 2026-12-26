import type { ProjectInfo, SessionActivity, SessionControl, SessionSummary } from '@hermit/protocol';
import {
  EntityTable,
  SelectorCache,
  StoreInstrumentation,
  createStoreStats,
  sameValue,
  type BatchResult,
  type StoreStats,
} from './clientStore';
import type { ActivityOverrides, LocalOverlay } from './sessionListSync';
import { applySessionPatch, compareSessions } from './sessionListSync';
import { controlShowsRunning } from '../utils/sessionControl.ts';

/**
 * Compare two live activity values; `null` clears the field. Kept here so the
 * store and the list sync agree on when an activity frame actually changes a
 * row (a repeated step must not publish a new summary entity).
 */
export function sameActivityValue(a: SessionSummary['activity'] | undefined, b: SessionActivity | null): boolean {
  const next = b ?? undefined;
  if (a === next) return true;
  if (!a || !next || a.kind !== next.kind) return false;
  if (a.kind === 'waiting' && next.kind === 'waiting') return a.reason === next.reason && a.stage === next.stage;
  if (a.kind === 'thinking' && next.kind === 'thinking') return a.text === next.text;
  if (a.kind === 'reply' && next.kind === 'reply') return a.text === next.text;
  if (a.kind === 'tool' && next.kind === 'tool') {
    if (a.name !== next.name) return false;
    const aKeys = Object.keys(a.input);
    const bKeys = Object.keys(next.input);
    return aKeys.length === bKeys.length && aKeys.every((key) => a.input[key] === next.input[key]);
  }
  return false;
}

/**
 * Fields a list-structure consumer (sidebar sections, activity view, attention
 * badges, search palette) reads. Row-local fields such as `preview`,
 * `messageCount`, `activity` or `costUsd` are deliberately excluded: a row
 * subscribes to its own entity and updates without invalidating the structure
 * snapshot or notifying the rest of the list. `control` itself is not listed:
 * its revision and fork token churn with stream/refresh traffic, so only the
 * derived running signal it contributes is compared below.
 */
const STRUCTURE_FIELDS = [
  'projectId',
  'projectPath',
  'backend',
  'title',
  'createdAt',
  'updatedAt',
  'pinnedAt',
  'archivedAt',
  'running',
  'held',
  'heldBy',
  'turnEnded',
  'unreadAt',
  'waitingEpisode',
  'waitingAcked',
] as const;

function sameStructure(a: SessionSummary, b: SessionSummary): boolean {
  for (const field of STRUCTURE_FIELDS) {
    if (a[field] !== b[field]) return false;
  }
  // The sidebar's running set reads control; compare its derived signal so a
  // running toggle notifies structure listeners while fork/revision-only
  // changes stay row-local.
  return controlShowsRunning(a) === controlShowsRunning(b);
}

export interface SessionListStoreOptions {
  /** Enable structural copy counters and WeakRef generation tracking. */
  stats?: boolean;
}

/**
 * Per-window session list store.
 *
 * Internal state is a mutable id index; published `SessionSummary` entities
 * are immutable and replaced one at a time. The id order snapshot is copied
 * only when the server changes membership/order (or a local removal), never
 * when one summary changes in place. Sync bookkeeping (ETag, listing revision,
 * local overlays, activity clock, pending change ids) lives on this instance so
 * two windows never share it.
 */
export class SessionListStore {
  readonly stats: StoreStats | null;
  readonly instrumentation: StoreInstrumentation;
  readonly table: EntityTable<SessionSummary>;
  private readonly selectors: SelectorCache<SessionSummary | undefined>;

  /** Conditional GET validator for the last full list body. */
  etag: string | null = null;
  /** Highest listing revision whose server state has been applied. */
  appliedRevision = -1;
  /** Listing revision last observed from broadcasts or hello. */
  observedRevision = -1;
  lastHelloRevision: number | null = null;
  /** Local optimistic writes, keyed by session id. */
  localEpoch = 0;
  overlays = new Map<string, LocalOverlay>();
  /**
   * Last server-authoritative row accepted for each id, without local overlays.
   * Only list responses, deltas and mutation confirmations write here; the
   * optimistic queue reads it to capture rollback values.
   */
  serverRows = new Map<string, SessionSummary>();
  /**
   * Ids whose server row (or removal) was blocked by a sticky local overlay.
   * The queue refetches them as soon as the last sticky intent clears.
   */
  stickyBlockedIds = new Set<string>();
  /** Local clock stamping `session_activity` frames. */
  activityClock = 0;
  activityUpdates = new Map<string, { at: number; value: SessionActivity | null }>();
  /** Ids named by broadcasts while waiting to be fetched as one delta. */
  pendingChangeIds = new Set<string>();
  /** A server without the incremental endpoint: every broadcast uses the full list. */
  changesUnsupported = false;
  private deltaTimer: ReturnType<typeof setTimeout> | null = null;

  private projects: ProjectInfo[] = [];
  private rawProjects: ProjectInfo[] = [];
  /** Pending local project aliases shown until the rename response lands. */
  readonly projectNameOverrides = new Map<string, string>();
  private readonly projectsListeners = new Set<() => void>();
  private readonly structureListeners = new Set<() => void>();
  private structureVersion = 0;
  private structureSnapshot: SessionSummary[] | null = null;
  private structureOrderVersion = -1;
  private structureVersionSeen = -1;
  /** Bumped on every structure notification; lets hooks subscribe without
   * keeping the materialized snapshot array in React state. */
  private structureEpoch = 0;
  private listSnapshot: SessionSummary[] = [];
  private listSnapshotOrderVersion = -1;
  private listSnapshotContentVersion = -1;
  /** A local replace changed a sort key without moving the row. */
  private orderDirty = false;
  private disposed = false;

  constructor(options: SessionListStoreOptions = {}) {
    this.stats = options.stats ? createStoreStats() : null;
    this.instrumentation = new StoreInstrumentation(this.stats);
    this.table = new EntityTable<SessionSummary>({
      stats: this.stats,
      instrumentation: this.instrumentation,
      same: sameValue,
      onEntityChange: (_id, previous, next) => {
        if (previous && next && sameStructure(previous, next)) return;
        if (!previous && !next) return;
        this.structureVersion += 1;
        this.structureSnapshot = null;
      },
    });
    this.selectors = new SelectorCache<SessionSummary | undefined>({ stats: this.stats });
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  get(id: string): SessionSummary | undefined {
    return this.table.get(id);
  }

  has(id: string): boolean {
    return this.table.has(id);
  }

  get size(): number {
    return this.table.size;
  }

  /** Id order snapshot; stable reference until membership/order changes. */
  getOrderIds(): readonly string[] {
    return this.table.getOrder();
  }

  /**
   * Snapshot for structural consumers: rebuilt only when membership/order or a
   * structure field changes, not when a row-local field updates. The returned
   * array keeps its identity across row-local updates so structural components
   * do not re-render for a single row's preview/activity change.
   */
  getStructureSnapshot(): SessionSummary[] {
    const orderVersion = this.table.getOrderVersion();
    if (
      this.structureSnapshot &&
      this.structureOrderVersion === orderVersion &&
      this.structureVersionSeen === this.structureVersion
    ) {
      return this.structureSnapshot;
    }
    this.structureSnapshot = this.table.materialize();
    this.structureOrderVersion = orderVersion;
    this.structureVersionSeen = this.structureVersion;
    return this.structureSnapshot;
  }

  getStructureVersion(): number {
    return this.structureVersion;
  }

  /**
   * Monotonic primitive that changes exactly when `getStructureSnapshot()` may
   * return a different array. Hooks subscribe to this number and read the
   * snapshot during render, so React never stores the array in fiber state.
   */
  getStructureEpoch = (): number => this.structureEpoch;

  /** Subscribe to structure (membership/order/grouping/attention field) changes only. */
  subscribeStructure = (listener: () => void): (() => void) => {
    if (this.disposed) return () => {};
    this.structureListeners.add(listener);
    return () => {
      this.structureListeners.delete(listener);
    };
  };

  /** Current list snapshot, materialized lazily and cached by table versions. */
  getListSnapshot(): SessionSummary[] {
    const orderVersion = this.table.getOrderVersion();
    const contentVersion = this.table.getContentVersion();
    if (this.listSnapshotOrderVersion === orderVersion && this.listSnapshotContentVersion === contentVersion) {
      return this.listSnapshot;
    }
    this.listSnapshot = this.table.materialize();
    this.listSnapshotOrderVersion = orderVersion;
    this.listSnapshotContentVersion = contentVersion;
    return this.listSnapshot;
  }

  getProjects(): ProjectInfo[] {
    return this.projects;
  }

  private namedProjects(projects: ProjectInfo[]): ProjectInfo[] {
    if (this.projectNameOverrides.size === 0) return projects;
    let changed = false;
    const named = projects.map((project) => {
      const override = this.projectNameOverrides.get(project.id);
      if (override === undefined || override === project.name) return project;
      changed = true;
      return { ...project, name: override };
    });
    return changed ? named : projects;
  }

  private commitProjects(next: ProjectInfo[]): boolean {
    if (this.disposed) return false;
    if (next === this.projects || sameValue(next, this.projects)) return false;
    this.projects = next;
    this.emitProjects();
    return true;
  }

  setProjects(projects: ProjectInfo[]): boolean {
    if (this.disposed) return false;
    this.rawProjects = projects;
    return this.commitProjects(this.namedProjects(projects));
  }

  overrideProjectName(projectId: string, name: string | null): void {
    if (this.disposed) return;
    if (name === null) this.projectNameOverrides.delete(projectId);
    else this.projectNameOverrides.set(projectId, name);
    this.commitProjects(this.namedProjects(this.rawProjects));
  }

  /** Commit the renamed alias as the new base name and drop the override. */
  commitProjectName(projectId: string, name: string): void {
    if (this.disposed) return;
    this.projectNameOverrides.delete(projectId);
    let changed = false;
    const raw = this.rawProjects.map((project) => {
      if (project.id !== projectId || project.name === name) return project;
      changed = true;
      return { ...project, name };
    });
    if (changed) this.rawProjects = raw;
    this.commitProjects(this.namedProjects(this.rawProjects));
  }

  /** Replace the list with the merged server/cache result (structural). */
  replaceAll(sessions: SessionSummary[]): BatchResult {
    if (this.disposed) return { changedIds: [], orderChanged: false };
    this.orderDirty = false;
    const version = this.structureVersion;
    const orderVersion = this.table.getOrderVersion();
    const result = this.table.replace(sessions);
    this.emitStructureIfChanged(version, orderVersion);
    return result;
  }

  /**
   * Apply an incremental server change set: only the named ids are removed or
   * upserted. An in-place summary update is O(1); the order snapshot is rebuilt
   * (stable sort by the sidebar comparator) only when membership or a sort key
   * changes (including a pending local sort-key change).
   */
  applyDelta(changes: { upserts?: readonly SessionSummary[]; removed?: readonly string[] }): BatchResult {
    if (this.disposed) return { changedIds: [], orderChanged: false };
    const resort = this.orderDirty;
    this.orderDirty = false;
    const version = this.structureVersion;
    const orderVersion = this.table.getOrderVersion();
    const result = this.table.applyDelta(changes, { compare: compareSessions, resortOrder: resort });
    this.emitStructureIfChanged(version, orderVersion);
    return result;
  }

  /**
   * Local replace-only update of one row (same sidebar position). Unknown ids
   * are ignored: a locally updated session must not reappear in another group.
   */
  updateLocal(session: SessionSummary): boolean {
    if (this.disposed || !this.table.has(session.id)) return false;
    const existing = this.table.get(session.id) as SessionSummary;
    const version = this.structureVersion;
    const orderVersion = this.table.getOrderVersion();
    const changed = this.table.upsert(session);
    if (changed && compareSessions(existing, session) !== 0) this.orderDirty = true;
    this.emitStructureIfChanged(version, orderVersion);
    return changed;
  }

  /** Local partial patch of one row. */
  patchLocal(sessionId: string, patch: Partial<SessionSummary>): boolean {
    if (this.disposed) return false;
    const existing = this.table.get(sessionId);
    if (!existing) return false;
    const next = applySessionPatch(existing, patch);
    const version = this.structureVersion;
    const orderVersion = this.table.getOrderVersion();
    const changed = this.table.upsert(next);
    if (changed && compareSessions(existing, next) !== 0) this.orderDirty = true;
    this.emitStructureIfChanged(version, orderVersion);
    return changed;
  }

  /**
   * Apply a server live-activity frame: stamps the local activity clock and
   * updates the row entity copy-on-write. Returns whether the row changed.
   */
  applyServerActivity(sessionId: string, activity: SessionActivity | null): boolean {
    if (this.disposed) return false;
    this.activityClock += 1;
    this.activityUpdates.set(sessionId, { at: this.activityClock, value: activity });
    const current = this.table.get(sessionId);
    if (!current || sameActivityValue(current.activity, activity)) return false;
    const version = this.structureVersion;
    const orderVersion = this.table.getOrderVersion();
    const changed =
      activity === null
        ? this.table.upsert((({ activity: _removed, ...rest }) => rest)(current))
        : this.table.upsert({ ...current, activity });
    this.emitStructureIfChanged(version, orderVersion);
    return changed;
  }

  /**
   * Apply a server-published control value to one row copy-on-write. This is
   * server state rather than a local overlay: a stale optimistic patch must
   * never outlive the next list snapshot. A change that flips the derived
   * running signal is structural and notifies structure listeners; other
   * control changes (revision, fork token) only reach entity subscribers.
   */
  applyServerControl(sessionId: string, control: SessionControl | null): boolean {
    if (this.disposed) return false;
    const current = this.table.get(sessionId);
    if (!current) return false;
    if (control === null ? current.control === undefined : sameValue(current.control, control)) return false;
    const version = this.structureVersion;
    const orderVersion = this.table.getOrderVersion();
    const changed =
      control === null
        ? this.table.upsert((({ control: _removed, ...rest }) => rest)(current))
        : this.table.upsert({ ...current, control });
    this.emitStructureIfChanged(version, orderVersion);
    return changed;
  }

  removeLocal(id: string): boolean {
    if (this.disposed) return false;
    this.activityUpdates.delete(id);
    this.serverRows.delete(id);
    this.stickyBlockedIds.delete(id);
    const version = this.structureVersion;
    const orderVersion = this.table.getOrderVersion();
    const removed = this.table.remove(id);
    this.emitStructureIfChanged(version, orderVersion);
    return removed;
  }

  beginLocalEpoch(): number {
    this.localEpoch += 1;
    return this.localEpoch;
  }

  /** Activity frames newer than the request clock, applied over its rows. */
  activityOverridesSince(requestClock: number): ActivityOverrides | undefined {
    let overrides: Map<string, SessionActivity | null> | undefined;
    for (const [sessionId, update] of this.activityUpdates) {
      if (update.at <= requestClock) continue;
      overrides ??= new Map();
      overrides.set(sessionId, update.value);
    }
    return overrides;
  }

  /**
   * Coalesce `sessions_changed` broadcasts. The timer belongs to this window's
   * store so disposing the provider cancels it.
   */
  scheduleDeltaFlush(delay: number, callback: () => void): void {
    if (this.disposed) return;
    if (this.deltaTimer !== null) {
      if (delay > 0) return;
      clearTimeout(this.deltaTimer);
      this.deltaTimer = null;
    }
    this.deltaTimer = setTimeout(() => {
      this.deltaTimer = null;
      if (!this.disposed) callback();
    }, delay);
  }

  clearDeltaFlush(): void {
    if (this.deltaTimer === null) return;
    clearTimeout(this.deltaTimer);
    this.deltaTimer = null;
  }

  hasDeltaFlush(): boolean {
    return this.deltaTimer !== null;
  }

  /** Dependency-keyed selector for one session entity (O(1) visit). */
  selectSession(id: string): SessionSummary | undefined {
    const dep = this.table.getEntityVersion(id);
    return this.selectors.select(`session:${id}`, [dep], () => {
      if (this.stats) this.stats.selectorVisits += 1;
      return this.table.get(id);
    });
  }

  /** Subscribe to any change in the list (entities or order). */
  subscribeList = (listener: () => void): (() => void) => this.table.subscribeAny(listener);

  /** Subscribe to one session entity only; unrelated rows never notify. */
  subscribeSession(id: string, listener: () => void): () => void {
    return this.table.subscribe(id, listener);
  }

  /** Subscribe to the id order snapshot only (membership/order changes). */
  subscribeOrder = (listener: () => void): (() => void) => this.table.subscribeOrder(listener);

  subscribeProjects = (listener: () => void): (() => void) => {
    if (this.disposed) return () => {};
    this.projectsListeners.add(listener);
    return () => {
      this.projectsListeners.delete(listener);
    };
  };

  private emitStructureIfChanged(version: number, orderVersion: number): void {
    if (this.structureVersion === version && this.table.getOrderVersion() === orderVersion) return;
    this.structureEpoch += 1;
    for (const listener of [...this.structureListeners]) {
      if (this.stats) this.stats.notifications += 1;
      listener();
    }
  }

  private emitProjects(): void {
    for (const listener of [...this.projectsListeners]) {
      if (this.stats) this.stats.notifications += 1;
      listener();
    }
  }

  listenerCount(): number {
    return this.table.listenerCount() + this.projectsListeners.size + this.structureListeners.size;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearDeltaFlush();
    this.table.dispose();
    this.projectsListeners.clear();
    this.structureListeners.clear();
    this.structureSnapshot = null;
    this.selectors.clear();
    this.pendingChangeIds.clear();
    this.activityUpdates.clear();
    this.overlays.clear();
    this.serverRows.clear();
    this.stickyBlockedIds.clear();
    this.listSnapshot = [];
    this.projects = [];
    this.rawProjects = [];
    this.projectNameOverrides.clear();
    this.orderDirty = false;
  }
}
