import type {
  Block,
  ContextUsage,
  GoalState,
  Item,
  ModelInfo,
  QueueState,
  ServerMsg,
  SlashCommandInfo,
  Telemetry,
} from '@hermit/protocol';
import { t } from '@lingui/core/macro';
import {
  EntityTable,
  SelectorCache,
  StoreInstrumentation,
  createStoreStats,
  sameValue,
  type StoreStats,
} from './clientStore';
import { descFromItem, sameRowDesc, type RowDesc } from './rowDesc';
import { emptyRuns, runsReducer, settleStaleItemBlocks, type RunsAction, type RunsState, type RunView } from './runs';
import { awaitsModelResponse, latestStep } from '../utils/tools';

/** Structural run snapshot: row descriptors and their order only. */
export interface RunStructure {
  version: number;
  rows: readonly RowDesc[];
}

/** Run metadata index (no item arrays materialized). */
export interface RunsMetaIndex {
  order: readonly string[];
  metas: Readonly<Record<string, Omit<RunView, 'items'>>>;
}

export type RunsSlice =
  | 'runs'
  | 'telemetry'
  | 'models'
  | 'commands'
  | 'goals'
  | 'goalPending'
  | 'goalAwaiting'
  | 'goalEpoch'
  | 'goalLiveEpoch'
  | 'helloSeq'
  | 'contexts'
  | 'queues'
  | 'interrupted';

export type RunsDataSlice = Exclude<RunsSlice, 'runs'>;

const NON_RUN_SLICES: RunsDataSlice[] = [
  'telemetry',
  'models',
  'commands',
  'goals',
  'goalPending',
  'goalAwaiting',
  'goalEpoch',
  'goalLiveEpoch',
  'helloSeq',
  'contexts',
  'queues',
  'interrupted',
];

interface RunRecord {
  runId: string;
  meta: Omit<RunView, 'items'>;
  items: EntityTable<Item>;
  metaVersion: number;
  view: RunView | null;
  rowDescs: Map<string, RowDesc>;
  /** Assistant item ids per turn id, in insertion order. */
  assistantTurnIds: Map<string, string[]>;
  structureVersion: number;
  structureSnapshot: RunStructure | null;
  structureDirty: boolean;
  activityCache: { contentVersion: number; metaVersion: number; text: string | null } | null;
}

export interface RunsStoreOptions {
  stats?: boolean;
}

function parseBlockIndex(blockId: string): { itemId: string; index: number } | null {
  const split = blockId.lastIndexOf(':');
  if (split < 0) return null;
  const index = Number(blockId.slice(split + 1));
  if (!Number.isInteger(index) || index < 0) return null;
  return { itemId: blockId.slice(0, split), index };
}

function stripItems(view: RunView): Omit<RunView, 'items'> {
  const { items: _items, ...meta } = view;
  return meta;
}

function sameIdOrder(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Per-window runs store.
 *
 * Each run is an entity: its metadata snapshot and its item index live in a
 * mutable record. Streaming block events (`block_started`, `block_delta`,
 * `tool_input`, `tool_result`) update the single affected item copy-on-write —
 * no order-array copy, no scan over the run's items, no top-level state copy.
 * Every other action goes through the existing `runsReducer` and is diffed into
 * the entity records, so snapshot/ownedRuns/streaming/permission semantics stay
 * exactly the reducer's. Subscriptions are per run, per item, per slice and for
 * the legacy whole-state snapshot (`getState`, materialized lazily).
 */
export class RunsStore {
  readonly stats: StoreStats | null;
  readonly instrumentation: StoreInstrumentation;

  private readonly records = new Map<string, RunRecord>();
  private orderIds: string[] = [];
  private orderSnapshot: readonly string[] = [];
  private readonly selectors: SelectorCache<RunView | undefined>;
  private readonly metaSelectors: SelectorCache<Omit<RunView, 'items'> | undefined>;
  private readonly itemSelectors: SelectorCache<Item | undefined>;
  private readonly sliceSelectors: SelectorCache<unknown>;
  private readonly sessionRunSelectors: SelectorCache<string | undefined>;

  private telemetry: Telemetry | null = emptyRuns.telemetry;
  private models: Record<string, ModelInfo[]> = emptyRuns.models;
  private commands: Record<string, SlashCommandInfo[]> = emptyRuns.commands;
  private goals: Record<string, GoalState | null> = emptyRuns.goals;
  private goalPending: Record<string, true> = emptyRuns.goalPending;
  private goalAwaiting: Record<string, true> = emptyRuns.goalAwaiting;
  private goalEpoch: Record<string, number> = emptyRuns.goalEpoch;
  private goalLiveEpoch: Record<string, number> = emptyRuns.goalLiveEpoch;
  private helloSeq = emptyRuns.helloSeq;
  private contexts: Record<string, ContextUsage | null> = emptyRuns.contexts;
  private queues: Record<string, QueueState> = emptyRuns.queues;
  private interrupted: Record<string, true> = emptyRuns.interrupted;

  private stateSnapshot: RunsState | null = null;
  private runViewsSnapshot: { order: string[]; runs: Record<string, RunView> } | null = null;
  private runViewsVersion = -1;
  private metaIndexSnapshot: RunsMetaIndex | null = null;
  private metaIndexKey = '';
  private runsVersion = 0;
  private runMetaVersion = 0;
  private orderVersion = 0;
  private globalVersion = 0;
  private readonly sliceVersions: Record<RunsSlice, number> = {
    runs: 0,
    telemetry: 0,
    models: 0,
    commands: 0,
    goals: 0,
    goalPending: 0,
    goalAwaiting: 0,
    goalEpoch: 0,
    goalLiveEpoch: 0,
    helloSeq: 0,
    contexts: 0,
    queues: 0,
    interrupted: 0,
  };

  private readonly globalListeners = new Set<() => void>();
  private readonly orderListeners = new Set<() => void>();
  private readonly runListeners = new Map<string, Set<() => void>>();
  private readonly runMetaListeners = new Map<string, Set<() => void>>();
  private readonly runStructureListeners = new Map<string, Set<() => void>>();
  private readonly runItemsListeners = new Map<string, Set<() => void>>();
  private readonly runIndexListeners = new Set<() => void>();
  private readonly itemListeners = new Map<string, Map<string, Set<() => void>>>();
  private readonly sliceListeners: Record<RunsSlice, Set<() => void>> = {
    runs: new Set(),
    telemetry: new Set(),
    models: new Set(),
    commands: new Set(),
    goals: new Set(),
    goalPending: new Set(),
    goalAwaiting: new Set(),
    goalEpoch: new Set(),
    goalLiveEpoch: new Set(),
    helloSeq: new Set(),
    contexts: new Set(),
    queues: new Set(),
    interrupted: new Set(),
  };

  private batching = false;
  private pendingRunIds = new Set<string>();
  private pendingRunItemEvents = new Set<string>();
  private pendingItemIds = new Map<string, Set<string>>();
  private pendingSlices = new Set<RunsSlice>();
  private pendingOrder = false;
  private pendingGlobal = false;

  private disposed = false;

  constructor(options: RunsStoreOptions = {}) {
    this.stats = options.stats ? createStoreStats() : null;
    this.instrumentation = new StoreInstrumentation(this.stats);
    this.selectors = new SelectorCache<RunView | undefined>({ stats: this.stats });
    this.metaSelectors = new SelectorCache<Omit<RunView, 'items'> | undefined>({ stats: this.stats });
    this.itemSelectors = new SelectorCache<Item | undefined>({ stats: this.stats });
    this.sliceSelectors = new SelectorCache<unknown>({ stats: this.stats });
    this.sessionRunSelectors = new SelectorCache<string | undefined>({ stats: this.stats });
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  getRunIds(): readonly string[] {
    return this.orderSnapshot;
  }

  getRun(runId: string): RunView | undefined {
    const record = this.records.get(runId);
    return record ? this.viewOf(record) : undefined;
  }

  getItem(runId: string, itemId: string): Item | undefined {
    return this.records.get(runId)?.items.get(itemId);
  }

  /** Dependency-keyed selector for one run entity (materializes its view). */
  selectRun(runId: string): RunView | undefined {
    const record = this.records.get(runId);
    if (!record) return undefined;
    const deps = [record.metaVersion, record.items.getContentVersion(), record.items.getOrderVersion()];
    return this.selectors.select(`run:${runId}`, deps, () => {
      if (this.stats) this.stats.selectorVisits += 1;
      return this.viewOf(record);
    });
  }

  /** Run metadata without materializing its items (O(1), cached by meta version). */
  getRunMeta(runId: string): Omit<RunView, 'items'> | undefined {
    return this.records.get(runId)?.meta;
  }

  selectRunMeta(runId: string): Omit<RunView, 'items'> | undefined {
    const record = this.records.get(runId);
    if (!record) return undefined;
    return this.metaSelectors.select(`meta:${runId}`, [record.metaVersion], () => {
      if (this.stats) this.stats.selectorVisits += 1;
      return record.meta;
    });
  }

  /**
   * Run metadata index for all runs: order plus each run's metadata snapshot,
   * never an item array. Stable until run membership/order or a run's metadata
   * changes; streaming block deltas do not touch it.
   */
  getRunMetaIndex = (): RunsMetaIndex => {
    const key = `${this.runMetaVersion}:${this.orderVersion}`;
    if (this.metaIndexSnapshot && this.metaIndexKey === key) return this.metaIndexSnapshot;
    const metas: Record<string, Omit<RunView, 'items'>> = {};
    for (const runId of this.orderIds) {
      const record = this.records.get(runId);
      if (record) metas[runId] = record.meta;
    }
    this.metaIndexSnapshot = { order: this.orderSnapshot, metas };
    this.metaIndexKey = key;
    return this.metaIndexSnapshot;
  };

  /** Structural row descriptors for one run (cached until structure changes). */
  getRunStructure(runId: string): RunStructure | null {
    const record = this.records.get(runId);
    if (!record) return null;
    if (record.structureSnapshot) return record.structureSnapshot;
    const ids = record.items.getOrder();
    const rows = new Array<RowDesc>(ids.length);
    for (let i = 0; i < ids.length; i += 1) {
      const id = ids[i] as string;
      rows[i] = record.rowDescs.get(id) as RowDesc;
    }
    record.structureSnapshot = { version: record.structureVersion, rows: Object.freeze(rows) };
    return record.structureSnapshot;
  }

  getRunStructureVersion(runId: string): number {
    return this.records.get(runId)?.structureVersion ?? 0;
  }

  getRunItemsVersion(runId: string): number {
    return this.records.get(runId)?.items.getContentVersion() ?? 0;
  }

  /**
   * Live step label for one running session row. Computed from the run's
   * current-turn assistant rows only and cached by item/meta version, so a
   * token delta recomputes just the run that streamed.
   */
  selectActivity(runId: string): string | null {
    const record = this.records.get(runId);
    if (!record) return null;
    const meta = record.meta;
    if (meta.ended || meta.streaming !== true) return null;
    const contentVersion = record.items.getContentVersion();
    const cache = record.activityCache;
    if (cache && cache.contentVersion === contentVersion && cache.metaVersion === record.metaVersion) {
      return cache.text;
    }
    let text: string | null;
    if (meta.paused) {
      text = (meta.backgroundTasks ?? 0) > 0 ? t`等待后台任务` : t`继续处理中`;
    } else if (meta.permissions.length > 0 || meta.questions.length > 0 || meta.approvals.length > 0) {
      text = t`等待你处理`;
    } else {
      const turnId = meta.currentTurnId;
      const items = this.currentTurnAssistants(record);
      text = awaitsModelResponse(items, turnId) ? t`等待模型响应` : latestStep(items, turnId);
    }
    record.activityCache = { contentVersion, metaVersion: record.metaVersion, text };
    return text;
  }

  /** The newest run owned by a session, without scanning run items. */
  selectRunIdForSession(sessionId: string): string | undefined {
    return this.sessionRunSelectors.select(`session:${sessionId}`, [this.runMetaVersion, this.orderVersion], () => {
      if (this.stats) this.stats.selectorVisits += 1;
      for (let index = this.orderIds.length - 1; index >= 0; index -= 1) {
        const runId = this.orderIds[index];
        if (runId === undefined) continue;
        const record = this.records.get(runId);
        if (record?.meta.sessionId === sessionId) return runId;
      }
      return undefined;
    });
  }

  /** Current value of a non-run slice, cached by its own version. */
  selectSlice<S extends RunsDataSlice>(slice: S): RunsState[S] {
    return this.sliceSelectors.select(`slice:${slice}`, [this.sliceVersions[slice]], () => {
      if (this.stats) this.stats.selectorVisits += 1;
      return this.getSlice(slice);
    }) as RunsState[S];
  }

  getSlice<S extends RunsDataSlice>(slice: S): RunsState[S] {
    switch (slice) {
      case 'telemetry':
        return this.telemetry as RunsState[S];
      case 'models':
        return this.models as RunsState[S];
      case 'commands':
        return this.commands as RunsState[S];
      case 'goals':
        return this.goals as RunsState[S];
      case 'goalPending':
        return this.goalPending as RunsState[S];
      case 'goalAwaiting':
        return this.goalAwaiting as RunsState[S];
      case 'goalEpoch':
        return this.goalEpoch as RunsState[S];
      case 'goalLiveEpoch':
        return this.goalLiveEpoch as RunsState[S];
      case 'helloSeq':
        return this.helloSeq as RunsState[S];
      case 'contexts':
        return this.contexts as RunsState[S];
      case 'queues':
        return this.queues as RunsState[S];
      case 'interrupted':
        return this.interrupted as RunsState[S];
    }
  }

  /** Subscribe to run membership/meta index changes (session -> run lookup). */
  subscribeRunIndex = (listener: () => void): (() => void) => {
    if (this.disposed) return () => {};
    this.runIndexListeners.add(listener);
    return () => {
      this.runIndexListeners.delete(listener);
    };
  };

  /** Subscribe to one run's metadata only (item streaming does not notify). */
  subscribeRunMeta(runId: string, listener: () => void): () => void {
    if (this.disposed) return () => {};
    let set = this.runMetaListeners.get(runId);
    if (!set) {
      set = new Set();
      this.runMetaListeners.set(runId, set);
    }
    set.add(listener);
    return () => {
      const current = this.runMetaListeners.get(runId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.runMetaListeners.delete(runId);
    };
  }

  /** Subscribe to one run's structural row descriptors only. */
  subscribeRunStructure(runId: string, listener: () => void): () => void {
    if (this.disposed) return () => {};
    let set = this.runStructureListeners.get(runId);
    if (!set) {
      set = new Set();
      this.runStructureListeners.set(runId, set);
    }
    set.add(listener);
    return () => {
      const current = this.runStructureListeners.get(runId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.runStructureListeners.delete(runId);
    };
  }

  /** Subscribe to any item change of one run (activity and aggregate readers). */
  subscribeRunItems(runId: string, listener: () => void): () => void {
    if (this.disposed) return () => {};
    let set = this.runItemsListeners.get(runId);
    if (!set) {
      set = new Set();
      this.runItemsListeners.set(runId, set);
    }
    set.add(listener);
    return () => {
      const current = this.runItemsListeners.get(runId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.runItemsListeners.delete(runId);
    };
  }

  /** Dependency-keyed selector for one run item (O(1) visit). */
  selectItem(runId: string, itemId: string): Item | undefined {
    const record = this.records.get(runId);
    if (!record) return undefined;
    const dep = record.items.getEntityVersion(itemId);
    return this.itemSelectors.select(`item:${runId}:${itemId}`, [dep], () => {
      if (this.stats) this.stats.selectorVisits += 1;
      return record.items.get(itemId);
    });
  }

  /**
   * Run views keyed by id, cached by the runs version. Unlike `getState` it
   * does not touch the non-run slices, so a goals/queues/telemetry update does
   * not rebuild run views and vice versa.
   */
  getRunViews = (): { order: string[]; runs: Record<string, RunView> } => {
    if (this.runViewsSnapshot && this.runViewsVersion === this.runsVersion) return this.runViewsSnapshot;
    const runs: Record<string, RunView> = {};
    for (const runId of this.orderIds) {
      const record = this.records.get(runId);
      if (record) runs[runId] = this.viewOf(record);
    }
    this.runViewsSnapshot = { order: this.orderSnapshot.slice(), runs };
    this.runViewsVersion = this.runsVersion;
    return this.runViewsSnapshot;
  };

  /** Legacy whole-state snapshot for existing selectors and React consumers. */
  getState = (): RunsState => {
    if (this.stateSnapshot) return this.stateSnapshot;
    if (this.stats) this.stats.topLevelCopies += 1;
    const runs: Record<string, RunView> = {};
    const order: string[] = [];
    for (const runId of this.orderIds) {
      const record = this.records.get(runId);
      if (!record) continue;
      order.push(runId);
      runs[runId] = this.viewOf(record);
    }
    const state: RunsState = {
      runs,
      order,
      telemetry: this.telemetry,
      models: this.models,
      commands: this.commands,
      goals: this.goals,
      goalPending: this.goalPending,
      goalAwaiting: this.goalAwaiting,
      goalEpoch: this.goalEpoch,
      goalLiveEpoch: this.goalLiveEpoch,
      helloSeq: this.helloSeq,
      contexts: this.contexts,
      queues: this.queues,
      interrupted: this.interrupted,
    };
    this.stateSnapshot = state;
    return state;
  };

  dispatch = (action: RunsAction): void => {
    if (this.disposed) return;
    switch (action.type) {
      case 'event': {
        if (this.applyStreaming(action.message)) return;
        this.dispatchReducer(action);
        return;
      }
      case 'events': {
        if (action.messages.length === 0) return;
        this.batching = true;
        try {
          for (const message of action.messages) {
            if (this.applyStreaming(message)) continue;
            this.dispatchReducer({ type: 'event', message });
          }
        } finally {
          this.batching = false;
          this.flushBatch();
        }
        return;
      }
      default:
        this.dispatchReducer(action);
    }
  };

  subscribeAll = (listener: () => void): (() => void) => {
    if (this.disposed) return () => {};
    this.globalListeners.add(listener);
    return () => {
      this.globalListeners.delete(listener);
    };
  };

  subscribeOrder = (listener: () => void): (() => void) => {
    if (this.disposed) return () => {};
    this.orderListeners.add(listener);
    return () => {
      this.orderListeners.delete(listener);
    };
  };

  subscribeSlice(slice: RunsSlice, listener: () => void): () => void {
    if (this.disposed) return () => {};
    const set = this.sliceListeners[slice];
    set.add(listener);
    return () => {
      set.delete(listener);
    };
  }

  /** Subscribe to one run entity only. */
  subscribeRun(runId: string, listener: () => void): () => void {
    if (this.disposed) return () => {};
    let set = this.runListeners.get(runId);
    if (!set) {
      set = new Set();
      this.runListeners.set(runId, set);
    }
    set.add(listener);
    return () => {
      const current = this.runListeners.get(runId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.runListeners.delete(runId);
    };
  }

  /** Subscribe to one item entity of one run only. */
  subscribeItem(runId: string, itemId: string, listener: () => void): () => void {
    if (this.disposed) return () => {};
    let byItem = this.itemListeners.get(runId);
    if (!byItem) {
      byItem = new Map();
      this.itemListeners.set(runId, byItem);
    }
    let set = byItem.get(itemId);
    if (!set) {
      set = new Set();
      byItem.set(itemId, set);
    }
    set.add(listener);
    return () => {
      const current = this.itemListeners.get(runId)?.get(itemId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        const owner = this.itemListeners.get(runId);
        owner?.delete(itemId);
        if (owner && owner.size === 0) this.itemListeners.delete(runId);
      }
    };
  }

  getGlobalVersion(): number {
    return this.globalVersion;
  }

  getRunsVersion(): number {
    return this.runsVersion;
  }

  getOrderVersion(): number {
    return this.orderVersion;
  }

  getSliceVersion(slice: RunsSlice): number {
    return this.sliceVersions[slice];
  }

  listenerCount(): number {
    let count = this.globalListeners.size + this.orderListeners.size + this.runIndexListeners.size;
    for (const set of this.runListeners.values()) count += set.size;
    for (const set of this.runMetaListeners.values()) count += set.size;
    for (const set of this.runStructureListeners.values()) count += set.size;
    for (const set of this.runItemsListeners.values()) count += set.size;
    for (const byItem of this.itemListeners.values()) {
      for (const set of byItem.values()) count += set.size;
    }
    for (const slice of NON_RUN_SLICES) count += this.sliceListeners[slice].size;
    count += this.sliceListeners.runs.size;
    return count;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const record of this.records.values()) record.items.dispose();
    this.records.clear();
    this.orderIds = [];
    this.orderSnapshot = Object.freeze([]);
    this.stateSnapshot = null;
    this.runViewsSnapshot = null;
    this.globalListeners.clear();
    this.orderListeners.clear();
    this.runListeners.clear();
    this.runMetaListeners.clear();
    this.runStructureListeners.clear();
    this.runItemsListeners.clear();
    this.runIndexListeners.clear();
    this.itemListeners.clear();
    for (const slice of ['runs', ...NON_RUN_SLICES] as RunsSlice[]) this.sliceListeners[slice].clear();
    this.selectors.clear();
    this.metaSelectors.clear();
    this.itemSelectors.clear();
    this.sliceSelectors.clear();
    this.sessionRunSelectors.clear();
    this.pendingRunIds.clear();
    this.pendingRunItemEvents.clear();
    this.pendingItemIds.clear();
    this.pendingSlices.clear();
  }

  // ---------------------------------------------------------------- internals

  private viewOf(record: RunRecord): RunView {
    if (record.view) return record.view;
    const ids = record.items.getOrder();
    if (this.stats && ids.length > 0) this.stats.fullScans += 1;
    const items = new Array<Item>(ids.length);
    for (let i = 0; i < ids.length; i += 1) {
      items[i] = record.items.get(ids[i]) as Item;
    }
    const view = Object.freeze({ ...record.meta, items }) as RunView;
    record.view = view;
    this.instrumentation.track(view, 0);
    return view;
  }

  private invalidateState(): void {
    this.stateSnapshot = null;
  }

  private assistantTurnIdOf(item: Item | undefined): string | undefined {
    return item?.kind === 'assistant' && typeof item.turnId === 'string' && item.turnId.length > 0
      ? item.turnId
      : undefined;
  }

  private syncAssistantTurnIndex(
    record: RunRecord,
    id: string,
    previousTurnId: string | undefined,
    nextTurnId: string | undefined,
  ): void {
    if (previousTurnId === nextTurnId) return;
    if (previousTurnId !== undefined) {
      const ids = record.assistantTurnIds.get(previousTurnId);
      if (ids) {
        const at = ids.indexOf(id);
        if (at !== -1) ids.splice(at, 1);
        if (ids.length === 0) record.assistantTurnIds.delete(previousTurnId);
      }
    }
    if (nextTurnId !== undefined) {
      const ids = record.assistantTurnIds.get(nextTurnId) ?? [];
      if (!ids.includes(id)) ids.push(id);
      record.assistantTurnIds.set(nextTurnId, ids);
    }
  }

  private onRecordEntityChange(
    record: RunRecord,
    id: string,
    previousItem: Item | undefined,
    nextItem: Item | undefined,
  ): void {
    if (previousItem !== nextItem) {
      this.syncAssistantTurnIndex(record, id, this.assistantTurnIdOf(previousItem), this.assistantTurnIdOf(nextItem));
    }
    if (nextItem === undefined) {
      if (record.rowDescs.delete(id)) record.structureDirty = true;
      return;
    }
    const desc = descFromItem(nextItem);
    const previous = record.rowDescs.get(id);
    if (previous && sameRowDesc(previous, desc)) return;
    record.rowDescs.set(id, desc);
    record.structureDirty = true;
  }

  private bumpRecordStructure(record: RunRecord): void {
    record.structureVersion += 1;
    record.structureSnapshot = null;
    record.structureDirty = false;
  }

  private currentTurnAssistants(record: RunRecord): Item[] {
    const currentTurnId = record.meta.currentTurnId;
    if (currentTurnId) {
      const ids = record.assistantTurnIds.get(currentTurnId) ?? [];
      const out: Item[] = [];
      for (const id of ids) {
        const item = record.items.get(id);
        // Recheck the item itself so a stale index entry can never select a
        // row of another turn.
        if (item?.kind === 'assistant' && item.turnId === currentTurnId) out.push(item);
      }
      return out;
    }
    const ids = record.items.getOrder();
    let turnId: string | undefined;
    for (let i = ids.length - 1; i >= 0; i -= 1) {
      const desc = record.rowDescs.get(ids[i] as string);
      if (!desc) continue;
      if (desc.kind === 'assistant') {
        if (desc.turnId) turnId = desc.turnId;
        break;
      }
      if (desc.turnId) {
        turnId = desc.turnId;
        break;
      }
    }
    const out: Item[] = [];
    if (!turnId) {
      for (let i = ids.length - 1; i >= 0; i -= 1) {
        const item = record.items.get(ids[i] as string);
        if (item?.kind !== 'assistant') break;
        out.unshift(item);
      }
      return out;
    }
    for (let i = ids.length - 1; i >= 0; i -= 1) {
      const desc = record.rowDescs.get(ids[i] as string);
      if (!desc) continue;
      if (desc.turnId !== null && desc.turnId !== turnId) break;
      if (desc.kind === 'assistant' && desc.turnId === turnId) {
        const item = record.items.get(ids[i] as string);
        if (item) out.unshift(item);
      }
    }
    return out;
  }

  private ensureRecord(runId: string, view: RunView): { record: RunRecord; changedIds: readonly string[] } {
    const existing = this.records.get(runId);
    if (existing) return { record: existing, changedIds: [] };
    const meta = Object.freeze(stripItems(view));
    let record!: RunRecord;
    const table = new EntityTable<Item>({
      stats: this.stats,
      instrumentation: this.instrumentation,
      same: sameValue,
      onEntityChange: (id, previous, next) => this.onRecordEntityChange(record, id, previous, next),
    });
    record = {
      runId,
      meta,
      items: table,
      metaVersion: 1,
      view: null,
      rowDescs: new Map(),
      assistantTurnIds: new Map(),
      structureVersion: 0,
      structureSnapshot: null,
      structureDirty: false,
      activityCache: null,
    };
    this.records.set(runId, record);
    this.runMetaVersion += 1;
    if (this.stats) this.stats.entityCopies += 1;
    this.instrumentation.track(meta, 0);
    record.structureDirty = false;
    const result = table.replace(view.items);
    if (record.structureDirty || result.orderChanged) this.bumpRecordStructure(record);
    return { record, changedIds: result.changedIds };
  }

  private syncRun(
    runId: string,
    view: RunView,
    prevRun: RunView | undefined,
  ): { changed: boolean; metaChanged: boolean; itemIds: readonly string[]; structureChanged: boolean } {
    const record = this.records.get(runId);
    if (!record) {
      const created = this.ensureRecord(runId, view);
      return { changed: true, metaChanged: true, itemIds: created.changedIds, structureChanged: false };
    }
    const nextMeta = stripItems(view);
    let changed = false;
    let metaChanged = false;
    let itemIds: readonly string[] = [];
    let structureChanged = false;
    if (!sameValue(record.meta, nextMeta)) {
      record.meta = Object.freeze(nextMeta);
      record.metaVersion += 1;
      this.runMetaVersion += 1;
      record.view = null;
      changed = true;
      metaChanged = true;
      if (this.stats) this.stats.entityCopies += 1;
      this.instrumentation.track(record.meta, 0);
    }
    // A reducer action that did not touch items reuses the previous array
    // reference; skip the whole-table diff in that case.
    if (!prevRun || prevRun.items !== view.items) {
      record.structureDirty = false;
      const result = record.items.replace(view.items);
      if (result.changedIds.length > 0 || result.orderChanged) {
        record.view = null;
        changed = true;
        itemIds = result.changedIds;
      }
      if (record.structureDirty || result.orderChanged) {
        this.bumpRecordStructure(record);
        structureChanged = true;
      }
    }
    return { changed, metaChanged, itemIds, structureChanged };
  }

  /**
   * Apply one streaming block event directly to the item entity. Returns true
   * when the event is a streaming event and was handled (even if it was a
   * no-op); false means the caller must fall back to the reducer (e.g. the run
   * does not exist yet).
   */
  private applyStreaming(message: ServerMsg): boolean {
    if (
      message.type !== 'block_started' &&
      message.type !== 'block_delta' &&
      message.type !== 'tool_input' &&
      message.type !== 'tool_result'
    ) {
      return false;
    }
    const runId = 'runId' in message && typeof message.runId === 'string' ? message.runId : null;
    if (!runId) return false;
    const record = this.records.get(runId);
    if (!record) return false;

    let nextItem: Item | null = null;
    if (message.type === 'block_started') {
      const existing = record.items.get(message.itemId);
      if (existing?.kind !== 'assistant') return true;
      const parsed = parseBlockIndex(message.blockId);
      const index = parsed?.index ?? existing.blocks.length;
      const blocks = existing.blocks.slice();
      while (blocks.length < index) blocks.push({ kind: 'text', text: '' });
      if (blocks[index]) return true;
      blocks[index] = message.block;
      nextItem = { ...existing, blocks };
    } else {
      const parsed = parseBlockIndex(message.blockId);
      if (!parsed) return true;
      const existing = record.items.get(parsed.itemId);
      if (existing?.kind !== 'assistant') return true;
      const block = existing.blocks[parsed.index];
      if (!block) return true;
      let updated: Block = block;
      if (message.type === 'block_delta') {
        if (block.kind === 'text' && message.channel === 'text') {
          updated = { ...block, text: block.text + message.text };
        } else if (block.kind === 'thinking' && message.channel === 'thinking') {
          updated = { ...block, text: block.text + message.text };
        }
      } else if (message.type === 'tool_input') {
        if (block.kind === 'tool') updated = { ...block, input: message.input };
      } else if (block.kind === 'tool') {
        updated = {
          ...block,
          result: message.result,
          isError: message.isError,
          running: false,
          ...(message.images ? { images: message.images } : {}),
        };
      }
      if (updated === block) return true;
      const blocks = existing.blocks.slice();
      blocks[parsed.index] = updated;
      nextItem = { ...existing, blocks };
    }

    record.structureDirty = false;
    nextItem = settleStaleItemBlocks(nextItem, record.meta.currentTurnId);
    const result = record.items.upsertMany([nextItem], { appendUnknown: false });
    if (result.changedIds.length === 0) return true;
    record.view = null;
    this.runsVersion += 1;
    this.sliceVersions.runs += 1;
    this.globalVersion += 1;
    if (this.instrumentation) this.instrumentation.nextGeneration();
    else if (this.stats) this.stats.generations += 1;
    this.invalidateState();
    this.runViewsSnapshot = null;
    const structureChanged = record.structureDirty;
    if (structureChanged) this.bumpRecordStructure(record);
    this.notifyItemChanges(runId, result.changedIds);
    this.notifyRun(runId);
    if (structureChanged) this.emitRunStructure(runId);
    this.emitSlice('runs');
    this.emitGlobal();
    return true;
  }

  private dispatchReducer(action: RunsAction): void {
    const prev = this.getState();
    const next = runsReducer(prev, action);
    if (next === prev) return;
    this.syncFromState(prev, next);
  }

  private syncFromState(prev: RunsState, next: RunsState): void {
    const itemNotifications: Array<[string, readonly string[]]> = [];
    const structureNotifications: string[] = [];
    const runNotifications: string[] = [];
    const metaNotifications: string[] = [];
    let runsChanged = false;
    let orderChanged = false;
    let indexChanged = false;

    for (const runId of next.order) {
      const nextRun = next.runs[runId];
      if (!nextRun) continue;
      const prevRun = prev.runs[runId];
      const existing = this.records.get(runId);
      if (!existing) {
        const created = this.ensureRecord(runId, nextRun);
        Object.freeze(nextRun);
        if (created.changedIds.length > 0) itemNotifications.push([runId, created.changedIds]);
        structureNotifications.push(runId);
        runNotifications.push(runId);
        metaNotifications.push(runId);
        runsChanged = true;
        indexChanged = true;
        continue;
      }
      if (prevRun === nextRun) continue;
      const synced = this.syncRun(runId, nextRun, prevRun);
      Object.freeze(nextRun);
      if (synced.itemIds.length > 0) itemNotifications.push([runId, synced.itemIds]);
      if (synced.structureChanged) structureNotifications.push(runId);
      if (synced.changed) runNotifications.push(runId);
      if (synced.metaChanged) {
        metaNotifications.push(runId);
        indexChanged = true;
      }
      runsChanged = true;
    }

    const removed: string[] = [];
    for (const runId of this.orderIds) {
      if (next.runs[runId]) continue;
      removed.push(runId);
    }
    for (const runId of removed) {
      const record = this.records.get(runId);
      if (record) record.items.dispose();
      this.records.delete(runId);
      this.runMetaVersion += 1;
      runNotifications.push(runId);
      metaNotifications.push(runId);
      structureNotifications.push(runId);
      runsChanged = true;
      indexChanged = true;
    }

    if (!sameIdOrder(this.orderIds, next.order)) {
      this.orderIds = next.order.slice();
      this.orderSnapshot = Object.freeze(next.order.slice());
      this.orderVersion += 1;
      if (this.stats) this.stats.orderCopies += 1;
      orderChanged = true;
      runsChanged = true;
      indexChanged = true;
    }

    const changedSlices: Exclude<RunsSlice, 'runs'>[] = [];
    for (const slice of NON_RUN_SLICES) {
      if (prev[slice] === next[slice]) continue;
      this.assignSlice(slice, next[slice]);
      this.sliceVersions[slice] += 1;
      changedSlices.push(slice);
    }

    if (runsChanged || orderChanged) {
      this.runsVersion += 1;
      this.sliceVersions.runs += 1;
    }

    // Publish the full snapshot and versions before notifying anyone so a
    // listener reading getState()/versions never sees a half-applied state.
    this.stateSnapshot = next;
    if (runsChanged || orderChanged) this.runViewsSnapshot = null;
    if (runsChanged || orderChanged || changedSlices.length > 0) {
      this.globalVersion += 1;
    }

    for (const [runId, ids] of itemNotifications) this.notifyItemChanges(runId, ids);
    for (const runId of structureNotifications) this.emitRunStructure(runId);
    for (const runId of runNotifications) this.notifyRun(runId);
    for (const runId of metaNotifications) this.emitRunMeta(runId);
    if (indexChanged) this.emitRunIndex();
    if (orderChanged) this.emitOrder();
    for (const slice of changedSlices) this.emitSlice(slice);
    if (runsChanged || orderChanged) this.emitSlice('runs');
    if (runsChanged || orderChanged || changedSlices.length > 0) this.emitGlobal();
  }

  private assignSlice(slice: Exclude<RunsSlice, 'runs'>, value: unknown): void {
    switch (slice) {
      case 'telemetry':
        this.telemetry = value as Telemetry | null;
        break;
      case 'models':
        this.models = value as Record<string, ModelInfo[]>;
        break;
      case 'commands':
        this.commands = value as Record<string, SlashCommandInfo[]>;
        break;
      case 'goals':
        this.goals = value as Record<string, GoalState | null>;
        break;
      case 'goalPending':
        this.goalPending = value as Record<string, true>;
        break;
      case 'goalAwaiting':
        this.goalAwaiting = value as Record<string, true>;
        break;
      case 'goalEpoch':
        this.goalEpoch = value as Record<string, number>;
        break;
      case 'goalLiveEpoch':
        this.goalLiveEpoch = value as Record<string, number>;
        break;
      case 'helloSeq':
        this.helloSeq = value as number;
        break;
      case 'contexts':
        this.contexts = value as Record<string, ContextUsage | null>;
        break;
      case 'queues':
        this.queues = value as Record<string, QueueState>;
        break;
      case 'interrupted':
        this.interrupted = value as Record<string, true>;
        break;
    }
  }

  // -------------------------------------------------------------- notification

  private notifyItemChanges(runId: string, ids: readonly string[]): void {
    if (ids.length === 0) return;
    if (this.batching) {
      let set = this.pendingItemIds.get(runId);
      if (!set) {
        set = new Set();
        this.pendingItemIds.set(runId, set);
      }
      for (const id of ids) set.add(id);
      this.pendingRunItemEvents.add(runId);
      return;
    }
    for (const id of ids) {
      const set = this.itemListeners.get(runId)?.get(id);
      if (!set) continue;
      for (const listener of [...set]) {
        if (this.stats) this.stats.notifications += 1;
        listener();
      }
    }
    this.emitRunItems(runId);
  }

  private emitRunItems(runId: string): void {
    const set = this.runItemsListeners.get(runId);
    if (!set) return;
    for (const listener of [...set]) {
      if (this.stats) this.stats.notifications += 1;
      listener();
    }
  }

  private emitRunStructure(runId: string): void {
    const set = this.runStructureListeners.get(runId);
    if (!set) return;
    for (const listener of [...set]) {
      if (this.stats) this.stats.notifications += 1;
      listener();
    }
  }

  private notifyRun(runId: string): void {
    if (this.batching) {
      this.pendingRunIds.add(runId);
      return;
    }
    const set = this.runListeners.get(runId);
    if (!set) return;
    for (const listener of [...set]) {
      if (this.stats) this.stats.notifications += 1;
      listener();
    }
  }

  private emitRunMeta(runId: string): void {
    const set = this.runMetaListeners.get(runId);
    if (!set) return;
    for (const listener of [...set]) {
      if (this.stats) this.stats.notifications += 1;
      listener();
    }
  }

  private emitRunIndex(): void {
    for (const listener of [...this.runIndexListeners]) {
      if (this.stats) this.stats.notifications += 1;
      listener();
    }
  }

  private emitOrder(): void {
    if (this.batching) {
      this.pendingOrder = true;
      return;
    }
    for (const listener of [...this.orderListeners]) {
      if (this.stats) this.stats.notifications += 1;
      listener();
    }
  }

  private emitSlice(slice: RunsSlice): void {
    if (this.batching) {
      this.pendingSlices.add(slice);
      return;
    }
    const set = this.sliceListeners[slice];
    if (set.size === 0) return;
    for (const listener of [...set]) {
      if (this.stats) this.stats.notifications += 1;
      listener();
    }
  }

  private emitGlobal(): void {
    if (this.batching) {
      this.pendingGlobal = true;
      return;
    }
    for (const listener of [...this.globalListeners]) {
      if (this.stats) this.stats.notifications += 1;
      listener();
    }
  }

  private flushBatch(): void {
    const items = this.pendingItemIds;
    const runIds = this.pendingRunIds;
    const runItemEvents = this.pendingRunItemEvents;
    const slices = this.pendingSlices;
    const order = this.pendingOrder;
    const global = this.pendingGlobal;
    this.pendingItemIds = new Map();
    this.pendingRunIds = new Set();
    this.pendingRunItemEvents = new Set();
    this.pendingSlices = new Set();
    this.pendingOrder = false;
    this.pendingGlobal = false;

    for (const [runId, ids] of items) {
      for (const id of ids) {
        const set = this.itemListeners.get(runId)?.get(id);
        if (!set) continue;
        for (const listener of [...set]) {
          if (this.stats) this.stats.notifications += 1;
          listener();
        }
      }
    }
    for (const runId of runItemEvents) this.emitRunItems(runId);
    for (const runId of runIds) {
      const set = this.runListeners.get(runId);
      if (!set) continue;
      for (const listener of [...set]) {
        if (this.stats) this.stats.notifications += 1;
        listener();
      }
    }
    if (order) {
      for (const listener of [...this.orderListeners]) {
        if (this.stats) this.stats.notifications += 1;
        listener();
      }
    }
    for (const slice of slices) {
      const set = this.sliceListeners[slice];
      for (const listener of [...set]) {
        if (this.stats) this.stats.notifications += 1;
        listener();
      }
    }
    if (global) {
      for (const listener of [...this.globalListeners]) {
        if (this.stats) this.stats.notifications += 1;
        listener();
      }
    }
  }
}
