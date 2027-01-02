import type {
  BackgroundTaskInfo,
  Branch,
  ContentOrder,
  Item,
  SessionDetail,
  SessionSummary,
  TurnInfo,
} from '@hermit/protocol';
import {
  EntityTable,
  SelectorCache,
  StoreInstrumentation,
  createStoreStats,
  sameValue,
  type BatchResult,
  type StoreStats,
} from './clientStore';
import { descFromItem, sameRowDesc, type RowDesc } from './rowDesc';
import { isLocalRow } from './transcriptPage';

export type TranscriptMeta = Omit<SessionDetail, 'items'>;

/** Structural transcript snapshot: row descriptors and their order only. */
export interface TranscriptStructure {
  version: number;
  rows: readonly RowDesc[];
}

export interface TranscriptDeltaInput {
  summary: SessionSummary;
  /** Rows from the cursor on: existing ids are replaced in place, new ids append. */
  items: Item[];
  /** Rows before the cursor rewritten in place; unknown ids are ignored. */
  updatedItems?: Item[];
  turns?: TurnInfo[];
  tasks?: BackgroundTaskInfo[];
  tasksStale?: boolean;
  tasksComplete?: boolean;
  branches?: Branch[];
  /** Tail-window cap applied after the delta (same rules as `trimTailWindow`). */
  trim?: { maxRows: number; pinned?: ReadonlySet<string> | null } | null;
  /** Versioned response fields carried on a delta. */
  metaVersion?: string;
  contentOrder?: ContentOrder;
  stateOrder?: SessionDetail['stateOrder'];
  metadataComplete?: boolean;
  updatedItemsComplete?: boolean;
}

export interface TranscriptDeltaResult {
  changed: boolean;
  changedIds: readonly string[];
  orderChanged: boolean;
  metaChanged: boolean;
  trimmed: boolean;
}

export interface TranscriptStoreOptions {
  stats?: boolean;
}

function stripMeta(detail: SessionDetail): TranscriptMeta {
  const { items: _items, ...meta } = detail;
  return meta;
}

/**
 * Per-window transcript store for the active conversation.
 *
 * Streaming deltas update existing rows as single-entity copy-on-write writes
 * into the mutable item index: no order-array copy and no full scan. Appends,
 * prepends, window trims and wholesale window replacements are structural and
 * publish a new order snapshot (O(N), never on the token path). Consumers read
 * rows by id (`getItem` / `selectItem`) or subscribe to the order snapshot; the
 * full `SessionDetail` snapshot is materialized lazily for legacy callers.
 *
 * Row descriptors form a second, cheaper structure snapshot. A token delta
 * that changes only assistant text leaves its descriptor equal, so structure
 * subscribers are not notified and no descriptor array is rebuilt.
 */
export class TranscriptStore {
  readonly stats: StoreStats | null;
  readonly instrumentation: StoreInstrumentation;
  readonly table: EntityTable<Item>;
  private readonly selectors: SelectorCache<Item | undefined>;

  private meta: TranscriptMeta | null = null;
  private metaVersion = 0;
  private detailSnapshot: SessionDetail | null = null;
  private detailGeneration = 0;
  private readonly detailListeners = new Set<() => void>();
  private readonly metaListeners = new Set<() => void>();

  private readonly rowDescs = new Map<string, RowDesc>();
  private structureVersion = 0;
  private structureSnapshot: TranscriptStructure | null = null;
  private structureDirty = false;
  private readonly structureListeners = new Set<() => void>();

  private disposed = false;

  constructor(options: TranscriptStoreOptions = {}) {
    this.stats = options.stats ? createStoreStats() : null;
    this.instrumentation = new StoreInstrumentation(this.stats);
    this.table = new EntityTable<Item>({
      stats: this.stats,
      instrumentation: this.instrumentation,
      same: sameValue,
      onEntityChange: (id, _previous, next) => {
        if (next === undefined) {
          if (this.rowDescs.delete(id)) this.structureDirty = true;
          return;
        }
        const desc = descFromItem(next);
        const previous = this.rowDescs.get(id);
        if (previous && sameRowDesc(previous, desc)) return;
        this.rowDescs.set(id, desc);
        this.structureDirty = true;
      },
    });
    this.selectors = new SelectorCache<Item | undefined>({ stats: this.stats });
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  hasDetail(): boolean {
    return this.meta !== null;
  }

  getMeta(): TranscriptMeta | null {
    return this.meta;
  }

  getMetaVersion(): number {
    return this.metaVersion;
  }

  getStructure(): TranscriptStructure | null {
    if (!this.meta) return null;
    if (this.structureSnapshot) return this.structureSnapshot;
    const ids = this.table.getOrder();
    const rows = new Array<RowDesc>(ids.length);
    for (let i = 0; i < ids.length; i += 1) {
      const id = ids[i] as string;
      rows[i] = this.rowDescs.get(id) as RowDesc;
    }
    this.structureSnapshot = { version: this.structureVersion, rows: Object.freeze(rows) };
    return this.structureSnapshot;
  }

  getStructureVersion(): number {
    return this.structureVersion;
  }

  getItem(id: string): Item | undefined {
    return this.table.get(id);
  }

  getOrderIds(): readonly string[] {
    return this.table.getOrder();
  }

  get size(): number {
    return this.table.size;
  }

  /** Full detail snapshot (materialized on demand, stable until the next change). */
  getDetail(): SessionDetail | null {
    if (this.detailSnapshot) return this.detailSnapshot;
    if (!this.meta) return null;
    const items = this.table.materialize();
    const snapshot: SessionDetail = { ...this.meta, items };
    this.detailGeneration = this.instrumentation.nextGeneration();
    this.instrumentation.track(snapshot, this.detailGeneration);
    this.detailSnapshot = snapshot;
    return snapshot;
  }

  /** Current WeakRef generation of the published detail snapshot. */
  getDetailGeneration(): number {
    return this.detailGeneration;
  }

  /** Dependency-keyed selector for one item entity (O(1) visit). */
  selectItem(id: string): Item | undefined {
    const dep = this.table.getEntityVersion(id);
    return this.selectors.select(`item:${id}`, [dep], () => {
      if (this.stats) this.stats.selectorVisits += 1;
      return this.table.get(id);
    });
  }

  /** Replace the whole window (page load, cache paint, prepend, trim, switch). */
  replace(detail: SessionDetail | null): BatchResult {
    if (this.disposed) return { changedIds: [], orderChanged: false };
    if (!detail) {
      const changedIds = this.table.getOrder();
      if (!this.meta && changedIds.length === 0) return { changedIds: [], orderChanged: false };
      this.structureDirty = false;
      this.table.beginDeferNotifications();
      try {
        this.table.clear();
        this.meta = null;
        this.invalidateDetail();
        this.metaVersion += 1;
      } finally {
        this.table.endDeferNotifications();
      }
      if (this.structureDirty || changedIds.length > 0) this.bumpStructure();
      this.emitMeta();
      this.emitDetail();
      return { changedIds, orderChanged: changedIds.length > 0 };
    }
    const nextMeta = stripMeta(detail);
    const metaChanged = !this.meta || !sameValue(this.meta, nextMeta);
    this.structureDirty = false;
    let result: BatchResult;
    this.table.beginDeferNotifications();
    try {
      result = this.table.replace(detail.items);
      if (metaChanged) {
        this.meta = nextMeta;
        this.metaVersion += 1;
      }
      if (metaChanged || result.changedIds.length > 0 || result.orderChanged) {
        this.invalidateDetail();
      }
    } finally {
      this.table.endDeferNotifications();
    }
    const structureChanged = this.structureDirty || result.orderChanged;
    if (structureChanged) this.bumpStructure();
    if (metaChanged || result.changedIds.length > 0 || result.orderChanged) {
      if (metaChanged) this.emitMeta();
      this.emitDetail();
    }
    if (structureChanged) this.emitStructure();
    return result;
  }

  /**
   * Apply one incremental transcript delta.
   *
   * A token/delta update to an existing row publishes exactly one new item
   * entity, zero order-array copies and zero scans. Only appended rows copy the
   * order snapshot; only a requested tail trim scans (structural O(N)).
   * Item/order notifications are held until meta and the detail snapshot are
   * updated so listeners never observe a torn (new items, old meta) state.
   */
  applyDelta(input: TranscriptDeltaInput): TranscriptDeltaResult {
    if (this.disposed || !this.meta) {
      return { changed: false, changedIds: [], orderChanged: false, metaChanged: false, trimmed: false };
    }
    const changedIds: string[] = [];
    let orderChanged = false;
    let metaChanged = false;
    let trimmed = false;
    let changed = false;
    this.structureDirty = false;

    this.table.beginDeferNotifications();
    try {
      if (input.items.length > 0) {
        const items = this.table.upsertMany(input.items, { appendUnknown: true });
        for (const id of items.changedIds) changedIds.push(id);
        orderChanged = orderChanged || items.orderChanged;
      }
      if (input.updatedItems && input.updatedItems.length > 0) {
        const updated = this.table.upsertMany(input.updatedItems, { appendUnknown: false });
        for (const id of updated.changedIds) changedIds.push(id);
      }

      const previousMeta = this.meta;
      let nextMeta: TranscriptMeta = {
        ...previousMeta,
        summary: input.summary,
        ...(input.turns ? { turns: input.turns } : {}),
        ...(input.tasks !== undefined ? { tasks: input.tasks } : {}),
        ...(input.tasksStale !== undefined ? { tasksStale: input.tasksStale } : {}),
        ...(input.tasksComplete !== undefined ? { tasksComplete: input.tasksComplete } : {}),
        ...(input.branches !== undefined ? { branches: input.branches } : {}),
        ...(input.metaVersion !== undefined ? { metaVersion: input.metaVersion } : {}),
        ...(input.contentOrder !== undefined ? { contentOrder: input.contentOrder } : {}),
        ...(input.stateOrder !== undefined ? { stateOrder: input.stateOrder } : {}),
        ...(input.metadataComplete !== undefined ? { metadataComplete: input.metadataComplete } : {}),
        ...(input.updatedItemsComplete !== undefined ? { updatedItemsComplete: input.updatedItemsComplete } : {}),
      };
      metaChanged = !sameValue(previousMeta, nextMeta);

      if (input.trim) {
        const ids = this.table.getOrder();
        const { maxRows, pinned } = input.trim;
        if (ids.length > maxRows) {
          let cut = ids.length - maxRows;
          if (pinned && pinned.size > 0) {
            for (let index = 0; index < cut; index += 1) {
              const id = ids[index];
              const item = id === undefined ? undefined : this.table.get(id);
              if (item && pinned.has(item.id)) {
                cut = index;
                break;
              }
            }
          }
          if (cut > 0) {
            const kept = ids.slice(cut);
            let first: string | undefined;
            for (const id of kept) {
              const item = this.table.get(id);
              if (item && !isLocalRow(item)) {
                first = id;
                break;
              }
            }
            nextMeta = { ...nextMeta, before: first ?? nextMeta.before ?? null, hasMoreBefore: true };
            metaChanged = true;
            const retained = this.table.retain(kept);
            for (const id of retained.changedIds) changedIds.push(id);
            orderChanged = orderChanged || retained.orderChanged;
            trimmed = true;
          }
        }
      }

      if (metaChanged) {
        this.meta = nextMeta;
        this.metaVersion += 1;
      }
      changed = changedIds.length > 0 || orderChanged || metaChanged;
      if (changed) this.invalidateDetail();
    } finally {
      this.table.endDeferNotifications();
    }
    const structureChanged = this.structureDirty || orderChanged;
    if (structureChanged) this.bumpStructure();
    if (changed) {
      if (metaChanged) this.emitMeta();
      this.emitDetail();
    }
    if (structureChanged) this.emitStructure();
    return { changed, changedIds, orderChanged, metaChanged, trimmed };
  }

  /**
   * Replace one already-present item in place (e.g. hydrating a bounded
   * truncated item with its full content). Unknown ids are ignored and the
   * row order never changes.
   */
  updateItem(item: Item): boolean {
    if (this.disposed || !this.meta || !this.table.get(item.id)) return false;
    this.structureDirty = false;
    let changed = false;
    this.table.beginDeferNotifications();
    try {
      const result = this.table.upsertMany([item], { appendUnknown: false });
      changed = result.changedIds.length > 0;
      if (changed) this.invalidateDetail();
    } finally {
      this.table.endDeferNotifications();
    }
    if (this.structureDirty) this.bumpStructure();
    if (changed) this.emitDetail();
    return changed;
  }

  /**
   * Replace only the summary snapshot (local edit / activity frame): no item
   * table work, no order copy.
   */
  updateSummary(summary: SessionSummary): boolean {
    if (this.disposed || !this.meta) return false;
    if (sameValue(this.meta.summary, summary)) return false;
    this.meta = { ...this.meta, summary };
    this.metaVersion += 1;
    this.invalidateDetail();
    this.emitMeta();
    this.emitDetail();
    return true;
  }

  /** Patch non-summary window metadata (e.g. exhausted older pages) in place. */
  updateMeta(patch: Partial<Omit<TranscriptMeta, 'summary'>>): boolean {
    if (this.disposed || !this.meta) return false;
    const next = { ...this.meta, ...patch };
    if (sameValue(this.meta, next)) return false;
    this.meta = next;
    this.metaVersion += 1;
    this.invalidateDetail();
    this.emitMeta();
    this.emitDetail();
    return true;
  }

  subscribeDetail = (listener: () => void): (() => void) => {
    if (this.disposed) return () => {};
    this.detailListeners.add(listener);
    return () => {
      this.detailListeners.delete(listener);
    };
  };

  subscribeMeta(listener: () => void): () => void {
    if (this.disposed) return () => {};
    this.metaListeners.add(listener);
    return () => {
      this.metaListeners.delete(listener);
    };
  }

  subscribeStructure = (listener: () => void): (() => void) => {
    if (this.disposed) return () => {};
    this.structureListeners.add(listener);
    return () => {
      this.structureListeners.delete(listener);
    };
  };

  /** Subscribe to one row entity only; unrelated rows never notify. */
  subscribeItem(id: string, listener: () => void): () => void {
    return this.table.subscribe(id, listener);
  }

  /** Subscribe to the id order snapshot only (structure changes). */
  subscribeOrder = (listener: () => void): (() => void) => this.table.subscribeOrder(listener);

  /** Subscribe to any item content change (search index / aggregate readers). */
  subscribeAny(listener: () => void): () => void {
    return this.table.subscribeAny(listener);
  }

  /** Content version of the item table (bumped on any item change). */
  getItemsVersion(): number {
    return this.table.getContentVersion();
  }

  listenerCount(): number {
    return (
      this.table.listenerCount() + this.detailListeners.size + this.metaListeners.size + this.structureListeners.size
    );
  }

  private invalidateDetail(): void {
    this.detailSnapshot = null;
  }

  private bumpStructure(): void {
    this.structureVersion += 1;
    this.structureSnapshot = null;
  }

  private emitDetail(): void {
    for (const listener of [...this.detailListeners]) {
      if (this.stats) this.stats.notifications += 1;
      listener();
    }
  }

  private emitMeta(): void {
    for (const listener of [...this.metaListeners]) {
      if (this.stats) this.stats.notifications += 1;
      listener();
    }
  }

  private emitStructure(): void {
    for (const listener of [...this.structureListeners]) {
      if (this.stats) this.stats.notifications += 1;
      listener();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.table.dispose();
    this.detailListeners.clear();
    this.metaListeners.clear();
    this.structureListeners.clear();
    this.selectors.clear();
    this.rowDescs.clear();
    this.meta = null;
    this.detailSnapshot = null;
    this.structureSnapshot = null;
  }
}
