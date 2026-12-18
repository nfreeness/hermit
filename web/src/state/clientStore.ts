/**
 * Entity-indexed client store primitives.
 *
 * The plan (W1.2, list C) splits each state domain into:
 * - a mutable internal index (Map + order ids) that never crosses into React;
 * - immutable published entities, replaced copy-on-write one id at a time;
 * - an order snapshot copied only when membership or order changes;
 * - per-id, per-order and per-slice subscriptions plus version-keyed selectors.
 *
 * Nothing here keeps old generations alive: when `stats` is enabled, published
 * objects are only referenced through `WeakRef`, so tests can force GC and
 * prove that a replaced entity or a disposed store releases its data.
 */

export interface StoreStats {
  /** Bumped on every published mutation (entity, order, slice). */
  generations: number;
  /** New immutable entity objects published (items, summaries, run views). */
  entityCopies: number;
  /** Order snapshots copied (ids array). */
  orderCopies: number;
  /** Explicit O(N) scans over all current entities. */
  fullScans: number;
  /** Top-level state containers copied (e.g. a materialized RunsState). */
  topLevelCopies: number;
  /** Selector computations that missed their cache. */
  selectorEvaluations: number;
  /** Entities visited by selector computations. */
  selectorVisits: number;
  /** Listener invocations. */
  notifications: number;
  /** WeakRefs currently registered for generation observation. */
  weakTracked: number;
}

export function createStoreStats(): StoreStats {
  return {
    generations: 0,
    entityCopies: 0,
    orderCopies: 0,
    fullScans: 0,
    topLevelCopies: 0,
    selectorEvaluations: 0,
    selectorVisits: 0,
    notifications: 0,
    weakTracked: 0,
  };
}

export function resetStoreStats(stats: StoreStats | null | undefined): void {
  if (!stats) return;
  stats.entityCopies = 0;
  stats.orderCopies = 0;
  stats.fullScans = 0;
  stats.topLevelCopies = 0;
  stats.selectorEvaluations = 0;
  stats.selectorVisits = 0;
  stats.notifications = 0;
}

interface WeakRecord {
  generation: number;
  ref: WeakRef<object>;
}

/** Test-mode generation / WeakRef bookkeeping for published objects. */
export class StoreInstrumentation {
  private readonly records: WeakRecord[] = [];
  private generation = 0;
  readonly stats: StoreStats | null;

  constructor(stats: StoreStats | null) {
    this.stats = stats;
  }

  nextGeneration(): number {
    this.generation += 1;
    if (this.stats) this.stats.generations += 1;
    return this.generation;
  }

  track(value: object, generation = this.generation): void {
    if (!this.stats) return;
    this.records.push({ generation, ref: new WeakRef(value) });
    this.stats.weakTracked = this.records.length;
  }

  /** Number of tracked objects from `generation` still reachable. */
  aliveAt(generation: number): number {
    let alive = 0;
    for (const record of this.records) {
      if (record.generation !== generation) continue;
      if (record.ref.deref() !== undefined) alive += 1;
    }
    return alive;
  }

  /** Objects from older generations that are still reachable. */
  staleAlive(latestGeneration = this.generation): number {
    let alive = 0;
    for (const record of this.records) {
      if (record.generation >= latestGeneration) continue;
      if (record.ref.deref() !== undefined) alive += 1;
    }
    return alive;
  }

  /** Drop records whose target was collected; keeps long tests bounded. */
  prune(): void {
    let write = 0;
    for (const record of this.records) {
      if (record.ref.deref() === undefined) continue;
      this.records[write] = record;
      write += 1;
    }
    this.records.length = write;
    if (this.stats) this.stats.weakTracked = this.records.length;
  }

  clear(): void {
    this.records.length = 0;
    if (this.stats) this.stats.weakTracked = 0;
  }
}

/** Structural equality for JSON-like values (entities and snapshots). */
export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null || typeof a !== 'object') return Number.isNaN(a) && Number.isNaN(b);
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!sameValue(a[i], b[i])) return false;
    }
    return true;
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const aKeys = Object.keys(ao);
  const bKeys = Object.keys(bo);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    if (!Object.hasOwn(bo, key)) return false;
    if (!sameValue(ao[key], bo[key])) return false;
  }
  return true;
}

export interface BatchResult {
  changedIds: readonly string[];
  orderChanged: boolean;
}

export interface EntityTableOptions<T extends { id: string }> {
  stats?: StoreStats | null;
  instrumentation?: StoreInstrumentation;
  /** Shallow-freeze every published entity (default true). */
  freeze?: boolean;
  /** Equality used to keep the existing entity reference (default `sameValue`). */
  same?: (a: T, b: T) => boolean;
  /** Notified for each id whose entity was published or removed. */
  onEntityChange?: (id: string, previous: T | undefined, next: T | undefined) => void;
}

const EMPTY_IDS: readonly string[] = Object.freeze([]);

/**
 * Mutable id index with immutable entity publication.
 *
 * `map` and `ids` are internal and never handed to React; `get` returns the
 * current immutable entity (same reference while unchanged), `getOrder`
 * returns the published id snapshot that only changes on membership/order.
 */
export class EntityTable<T extends { id: string }> {
  private readonly map = new Map<string, T>();
  private ids: string[] = [];
  private idsSnapshot: readonly string[] = EMPTY_IDS;
  private contentVersion = 0;
  private orderVersion = 0;
  private readonly versions = new Map<string, number>();
  private versionSeq = 0;
  private readonly idListeners = new Map<string, Set<() => void>>();
  private readonly orderListeners = new Set<() => void>();
  private readonly anyListeners = new Set<() => void>();
  private deferDepth = 0;
  private pendingIdNotifications = new Set<string>();
  private pendingOrderNotification = false;
  private pendingAnyNotification = false;
  private disposed = false;
  private readonly stats: StoreStats | null;
  private readonly instrumentation: StoreInstrumentation | null;
  private readonly freezeEntities: boolean;
  private readonly same: (a: T, b: T) => boolean;
  private readonly onEntityChange: ((id: string, previous: T | undefined, next: T | undefined) => void) | null;

  constructor(options: EntityTableOptions<T> = {}) {
    this.stats = options.stats ?? null;
    this.instrumentation = options.instrumentation ?? null;
    this.freezeEntities = options.freeze ?? true;
    this.same = options.same ?? sameValue;
    this.onEntityChange = options.onEntityChange ?? null;
  }

  private changed(id: string, previous: T | undefined, next: T | undefined): void {
    this.onEntityChange?.(id, previous, next);
  }

  get size(): number {
    return this.map.size;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  has(id: string): boolean {
    return this.map.has(id);
  }

  get(id: string): T | undefined {
    return this.map.get(id);
  }

  /** Published immutable id order; same reference until membership/order changes. */
  getOrder(): readonly string[] {
    return this.idsSnapshot;
  }

  getContentVersion(): number {
    return this.contentVersion;
  }

  getOrderVersion(): number {
    return this.orderVersion;
  }

  /** Per-id revision, bumped whenever that entity is published or removed. */
  getEntityVersion(id: string): number {
    return this.versions.get(id) ?? 0;
  }

  /** Materialize the current entities in order (O(N) view read). */
  materialize(): T[] {
    const ids = this.ids;
    if (this.stats && ids.length > 0) this.stats.fullScans += 1;
    const out = new Array<T>(ids.length);
    for (let i = 0; i < ids.length; i += 1) {
      out[i] = this.map.get(ids[i]) as T;
    }
    return out;
  }

  private publish(entity: T): T {
    const next = this.freezeEntities && !Object.isFrozen(entity) ? Object.freeze(entity) : entity;
    this.instrumentation?.nextGeneration();
    this.instrumentation?.track(next, 0);
    if (this.stats) this.stats.entityCopies += 1;
    return next;
  }

  private bumpVersion(id: string): void {
    this.versionSeq += 1;
    this.versions.set(id, this.versionSeq);
  }

  private publishOrder(nextIds: string[]): void {
    this.ids = nextIds;
    this.idsSnapshot = Object.freeze(nextIds.slice());
    this.orderVersion += 1;
    if (this.stats) this.stats.orderCopies += 1;
  }

  /**
   * Insert or replace one entity. An equal entity keeps its old reference and
   * publishes nothing. Returns whether anything was published.
   */
  upsert(entity: T, options: { append?: boolean } = {}): boolean {
    if (this.disposed) return false;
    const existing = this.map.get(entity.id);
    if (existing && this.same(existing, entity)) return false;
    if (!existing && options.append === false) return false;
    const next = this.publish(entity);
    this.map.set(entity.id, next);
    this.changed(entity.id, existing, next);
    this.contentVersion += 1;
    this.bumpVersion(entity.id);
    if (!existing) {
      this.publishOrder([...this.ids, entity.id]);
    }
    this.emitId(entity.id);
    if (!existing) this.emitOrder();
    this.emitAny();
    return true;
  }

  /**
   * Batch upsert: existing ids are replaced copy-on-write; unknown ids are
   * appended when `appendUnknown` is true and ignored otherwise. The order
   * array is copied at most once for the whole batch.
   */
  upsertMany(entities: readonly T[], options: { appendUnknown?: boolean } = {}): BatchResult {
    if (this.disposed || entities.length === 0) return { changedIds: [], orderChanged: false };
    const appendUnknown = options.appendUnknown ?? false;
    const changed: string[] = [];
    const added: string[] = [];
    for (const entity of entities) {
      const existing = this.map.get(entity.id);
      if (existing) {
        if (this.same(existing, entity)) continue;
        const next = this.publish(entity);
        this.map.set(entity.id, next);
        this.changed(entity.id, existing, next);
        changed.push(entity.id);
        this.bumpVersion(entity.id);
        continue;
      }
      if (!appendUnknown) continue;
      const next = this.publish(entity);
      this.map.set(entity.id, next);
      this.changed(entity.id, undefined, next);
      changed.push(entity.id);
      added.push(entity.id);
      this.bumpVersion(entity.id);
    }
    if (changed.length === 0) return { changedIds: [], orderChanged: false };
    this.contentVersion += 1;
    if (added.length > 0) this.publishOrder([...this.ids, ...added]);
    for (const id of changed) this.emitId(id);
    if (added.length > 0) this.emitOrder();
    this.emitAny();
    return { changedIds: changed, orderChanged: added.length > 0 };
  }

  /**
   * Full structural replace: keep unchanged entity references, publish only
   * changed ids, and copy the order snapshot only when the id sequence differs.
   */
  replace(entities: readonly T[]): BatchResult {
    if (this.disposed) return { changedIds: [], orderChanged: false };
    if (this.stats) this.stats.fullScans += 1;
    const nextMap = new Map<string, T>();
    const nextIds: string[] = [];
    const changed: string[] = [];
    const removed: string[] = [];
    for (const entity of entities) {
      if (nextMap.has(entity.id)) continue;
      nextIds.push(entity.id);
      const existing = this.map.get(entity.id);
      if (existing) {
        if (this.same(existing, entity)) {
          nextMap.set(entity.id, existing);
          continue;
        }
        const next = this.publish(entity);
        nextMap.set(entity.id, next);
        this.changed(entity.id, existing, next);
        changed.push(entity.id);
        this.bumpVersion(entity.id);
        continue;
      }
      const next = this.publish(entity);
      nextMap.set(entity.id, next);
      this.changed(entity.id, undefined, next);
      changed.push(entity.id);
      this.bumpVersion(entity.id);
    }
    for (const id of this.ids) {
      if (nextMap.has(id)) continue;
      removed.push(id);
      changed.push(id);
      this.changed(id, this.map.get(id), undefined);
      this.bumpVersion(id);
    }
    const orderChanged = nextIds.length !== this.ids.length || nextIds.some((id, index) => this.ids[index] !== id);
    if (changed.length === 0 && !orderChanged) return { changedIds: [], orderChanged: false };
    this.map.clear();
    for (const [id, entity] of nextMap) this.map.set(id, entity);
    if (changed.length > 0) this.contentVersion += 1;
    if (orderChanged) this.publishOrder(nextIds);
    for (const id of changed) this.emitId(id);
    if (orderChanged) this.emitOrder();
    this.emitAny();
    return { changedIds: changed, orderChanged };
  }

  /**
   * Apply an incremental change set: only the named ids are removed/upserted.
   * With a comparator the order snapshot is rebuilt (one stable sort) only
   * when membership changes, an updated entity's sort key changes or
   * `resortOrder` is requested (e.g. a local edit changed a sort key earlier);
   * an in-place entity update copies no order array and scans nothing.
   */
  applyDelta(
    changes: { upserts?: readonly T[]; removed?: readonly string[] },
    options: { compare?: (a: T, b: T) => number; resortOrder?: boolean } = {},
  ): BatchResult {
    if (this.disposed) return { changedIds: [], orderChanged: false };
    const { upserts = [], removed = [] } = changes;
    const compare = options.compare;
    if (upserts.length === 0 && removed.length === 0 && !(compare && options.resortOrder)) {
      return { changedIds: [], orderChanged: false };
    }
    const changed: string[] = [];
    const changedSet = new Set<string>();
    const markChanged = (id: string): void => {
      if (changedSet.has(id)) return;
      changedSet.add(id);
      changed.push(id);
    };
    const removedIds: string[] = [];
    const removedSeen = new Set<string>();
    for (const id of removed) {
      if (removedSeen.has(id)) continue;
      removedSeen.add(id);
      const previous = this.map.get(id);
      if (previous === undefined) continue;
      this.map.delete(id);
      this.changed(id, previous, undefined);
      this.bumpVersion(id);
      removedIds.push(id);
      markChanged(id);
    }
    const pending = new Map<string, T>();
    for (const entity of upserts) pending.set(entity.id, entity);
    const added: string[] = [];
    let sortKeyChanged = false;
    for (const [id, entity] of pending) {
      const existing = this.map.get(id);
      if (existing) {
        if (this.same(existing, entity)) continue;
        const next = this.publish(entity);
        this.map.set(id, next);
        this.changed(id, existing, next);
        markChanged(id);
        this.bumpVersion(id);
        if (compare && compare(existing, next) !== 0) sortKeyChanged = true;
        continue;
      }
      const next = this.publish(entity);
      this.map.set(id, next);
      this.changed(id, undefined, next);
      added.push(id);
      markChanged(id);
      this.bumpVersion(id);
    }
    const membershipChanged = removedIds.length > 0 || added.length > 0;
    const resort = compare !== undefined && options.resortOrder === true;
    if (changed.length === 0 && !resort) return { changedIds: [], orderChanged: false };
    let orderChanged = false;
    if (compare) {
      if (membershipChanged || sortKeyChanged || resort) {
        if (this.stats) this.stats.fullScans += 1;
        const addedSet = new Set(added);
        const nextIds: string[] = [];
        for (const id of this.ids) {
          if (!this.map.has(id) || addedSet.has(id)) continue;
          nextIds.push(id);
        }
        for (const id of added) nextIds.push(id);
        nextIds.sort((a, b) => compare(this.map.get(a) as T, this.map.get(b) as T));
        orderChanged = nextIds.length !== this.ids.length || nextIds.some((id, index) => this.ids[index] !== id);
        if (orderChanged) this.publishOrder(nextIds);
      }
    } else if (membershipChanged) {
      const removedSet = new Set(removedIds);
      const nextIds = this.ids.filter((id) => !removedSet.has(id));
      for (const id of added) nextIds.push(id);
      orderChanged = nextIds.length !== this.ids.length || nextIds.some((id, index) => this.ids[index] !== id);
      if (orderChanged) this.publishOrder(nextIds);
    }
    if (changed.length === 0 && !orderChanged) return { changedIds: [], orderChanged: false };
    if (changed.length > 0) this.contentVersion += 1;
    for (const id of changed) this.emitId(id);
    if (orderChanged) this.emitOrder();
    this.emitAny();
    return { changedIds: changed, orderChanged };
  }

  /**
   * Keep only the given ids in that order (structural cut, e.g. window trim).
   * Counts one full scan: this is O(N) and only used by structural changes.
   */
  retain(ids: readonly string[]): BatchResult {
    if (this.disposed) return { changedIds: [], orderChanged: false };
    if (this.stats) this.stats.fullScans += 1;
    const kept = new Set<string>();
    const nextIds: string[] = [];
    for (const id of ids) {
      if (kept.has(id) || !this.map.has(id)) continue;
      kept.add(id);
      nextIds.push(id);
    }
    const removed: string[] = [];
    for (const id of this.ids) {
      if (kept.has(id)) continue;
      removed.push(id);
    }
    const orderChanged = nextIds.length !== this.ids.length || nextIds.some((id, index) => this.ids[index] !== id);
    if (removed.length === 0 && !orderChanged) return { changedIds: [], orderChanged: false };
    for (const id of removed) {
      this.changed(id, this.map.get(id), undefined);
      this.map.delete(id);
      this.bumpVersion(id);
    }
    this.contentVersion += 1;
    if (orderChanged) this.publishOrder(nextIds);
    for (const id of removed) this.emitId(id);
    if (orderChanged) this.emitOrder();
    this.emitAny();
    return { changedIds: removed, orderChanged };
  }

  remove(id: string): boolean {
    if (this.disposed || !this.map.has(id)) return false;
    if (this.stats) this.stats.fullScans += 1;
    const previous = this.map.get(id);
    this.map.delete(id);
    this.changed(id, previous, undefined);
    this.contentVersion += 1;
    this.bumpVersion(id);
    this.publishOrder(this.ids.filter((entry) => entry !== id));
    this.emitId(id);
    this.emitOrder();
    this.emitAny();
    return true;
  }

  clear(): void {
    if (this.disposed) return;
    if (this.map.size === 0 && this.ids.length === 0) return;
    if (this.stats) this.stats.fullScans += 1;
    const oldIds = this.ids;
    const previous = new Map(this.map);
    this.map.clear();
    this.contentVersion += 1;
    for (const id of oldIds) {
      this.changed(id, previous.get(id), undefined);
      this.bumpVersion(id);
    }
    this.publishOrder([]);
    for (const id of oldIds) this.emitId(id);
    this.emitOrder();
    this.emitAny();
  }

  subscribe(id: string, listener: () => void): () => void {
    if (this.disposed) return () => {};
    let set = this.idListeners.get(id);
    if (!set) {
      set = new Set();
      this.idListeners.set(id, set);
    }
    set.add(listener);
    return () => {
      const current = this.idListeners.get(id);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.idListeners.delete(id);
    };
  }

  subscribeOrder(listener: () => void): () => void {
    if (this.disposed) return () => {};
    this.orderListeners.add(listener);
    return () => {
      this.orderListeners.delete(listener);
    };
  }

  /** Any published change (entity, removal, order). */
  subscribeAny(listener: () => void): () => void {
    if (this.disposed) return () => {};
    this.anyListeners.add(listener);
    return () => {
      this.anyListeners.delete(listener);
    };
  }

  listenerCount(): number {
    let count = this.orderListeners.size + this.anyListeners.size;
    for (const set of this.idListeners.values()) count += set.size;
    return count;
  }

  /**
   * Hold item/order/any notifications until the owner has finished updating
   * the state those listeners read (e.g. transcript meta and detail snapshot).
   */
  beginDeferNotifications(): void {
    this.deferDepth += 1;
  }

  endDeferNotifications(): void {
    if (this.deferDepth === 0) return;
    this.deferDepth -= 1;
    if (this.deferDepth > 0) return;
    const ids = [...this.pendingIdNotifications];
    this.pendingIdNotifications.clear();
    const order = this.pendingOrderNotification;
    this.pendingOrderNotification = false;
    const any = this.pendingAnyNotification;
    this.pendingAnyNotification = false;
    for (const id of ids) this.emitId(id);
    if (order) this.emitOrder();
    if (any) this.emitAny();
  }

  private emitId(id: string): void {
    if (this.deferDepth > 0) {
      this.pendingIdNotifications.add(id);
      return;
    }
    const set = this.idListeners.get(id);
    if (!set || set.size === 0) return;
    for (const listener of [...set]) {
      if (this.stats) this.stats.notifications += 1;
      listener();
    }
  }

  private emitOrder(): void {
    if (this.deferDepth > 0) {
      this.pendingOrderNotification = true;
      return;
    }
    if (this.orderListeners.size === 0) return;
    for (const listener of [...this.orderListeners]) {
      if (this.stats) this.stats.notifications += 1;
      listener();
    }
  }

  private emitAny(): void {
    if (this.deferDepth > 0) {
      this.pendingAnyNotification = true;
      return;
    }
    if (this.anyListeners.size === 0) return;
    for (const listener of [...this.anyListeners]) {
      if (this.stats) this.stats.notifications += 1;
      listener();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.map.clear();
    this.ids = [];
    this.idsSnapshot = EMPTY_IDS;
    this.versions.clear();
    this.idListeners.clear();
    this.orderListeners.clear();
    this.anyListeners.clear();
    this.pendingIdNotifications.clear();
    this.pendingOrderNotification = false;
    this.pendingAnyNotification = false;
  }
}

interface SelectorEntry<V> {
  deps: readonly number[];
  value: V;
}

/** Dependency-version keyed selector cache with bounded LRU entries. */
export class SelectorCache<V = unknown> {
  private readonly entries = new Map<string, SelectorEntry<V>>();
  private readonly stats: StoreStats | null;
  private readonly maxEntries: number;

  constructor(options: { stats?: StoreStats | null; maxEntries?: number } = {}) {
    this.stats = options.stats ?? null;
    this.maxEntries = options.maxEntries ?? 64;
  }

  get size(): number {
    return this.entries.size;
  }

  select(key: string, deps: readonly number[], compute: () => V): V {
    const existing = this.entries.get(key);
    if (existing && sameDeps(existing.deps, deps)) {
      // Refresh LRU position.
      this.entries.delete(key);
      this.entries.set(key, existing);
      return existing.value;
    }
    if (this.stats) this.stats.selectorEvaluations += 1;
    const value = compute();
    this.entries.delete(key);
    this.entries.set(key, { deps: deps.slice(), value });
    if (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    return value;
  }

  invalidate(key?: string): void {
    if (key === undefined) this.entries.clear();
    else this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }
}

function sameDeps(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}
