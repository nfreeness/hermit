import type { Item, SessionSummary } from '@hermit/protocol';
import { i18n } from '../i18n/core';
import type { RunsDataSlice, RunsMetaIndex, RunsStore, RunStructure } from './runsStore';
import type { EditAnchor, RunView, RunsState } from './runs';
import type { LiveRowRef } from './rowDesc';
import type { SessionListStore } from './sessionStore';
import type { TranscriptMeta, TranscriptStore, TranscriptStructure } from './transcriptStore';

/**
 * Stable snapshot channels for the client stores.
 *
 * `useSyncExternalStore` needs a stable subscribe/snapshot pair; these
 * channels are cached per store + key so a hook re-render never resubscribes.
 * They are plain objects with no React dependency, so the production
 * subscription path can be exercised directly by unit tests.
 */
export interface SnapshotChannel<T> {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => T;
}

/** Inactive per-entity channels kept per store; live subscriptions are never evicted. */
const CHANNEL_CACHE_LIMIT = 512;

interface ChannelEntry {
  channel: SnapshotChannel<unknown>;
  active: number;
}

const channels = new WeakMap<object, Map<string, ChannelEntry>>();

function trimChannels(map: Map<string, ChannelEntry>, keepKey: string): void {
  if (map.size <= CHANNEL_CACHE_LIMIT) return;
  for (const [key, entry] of map) {
    if (map.size <= CHANNEL_CACHE_LIMIT) break;
    if (key === keepKey || entry.active > 0) continue;
    map.delete(key);
  }
}

function channel<T>(owner: object, key: string, create: () => SnapshotChannel<T>): SnapshotChannel<T> {
  let map = channels.get(owner);
  if (!map) {
    map = new Map();
    channels.set(owner, map);
  }
  const existing = map.get(key);
  if (existing) {
    // Refresh LRU order so eviction drops the least recently used inactive key.
    map.delete(key);
    map.set(key, existing);
    return existing.channel as SnapshotChannel<T>;
  }
  const created = create();
  const entry: ChannelEntry = { channel: created as SnapshotChannel<unknown>, active: 0 };
  const wrapped: SnapshotChannel<T> = {
    subscribe: (listener) => {
      entry.active += 1;
      let unsubscribe: () => void;
      try {
        unsubscribe = created.subscribe(listener);
      } catch (error) {
        entry.active = Math.max(0, entry.active - 1);
        throw error;
      }
      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        entry.active = Math.max(0, entry.active - 1);
        unsubscribe();
      };
    },
    getSnapshot: () => created.getSnapshot(),
  };
  entry.channel = wrapped as SnapshotChannel<unknown>;
  map.set(key, entry);
  trimChannels(map, key);
  return wrapped;
}

/** Drop a store's cached channels when the store itself is disposed. */
export function clearClientStoreChannels(owner: object): void {
  channels.delete(owner);
}

/** One session entity; unrelated rows never notify. */
export function sessionEntityChannel(store: SessionListStore, id: string): SnapshotChannel<SessionSummary | undefined> {
  return channel(store, `session:${id}`, () => ({
    subscribe: (listener) => store.subscribeSession(id, listener),
    getSnapshot: () => store.selectSession(id),
  }));
}

/** Structural session list snapshot (membership/order/structure fields only). */
export function sessionStructureChannel(store: SessionListStore): SnapshotChannel<SessionSummary[]> {
  return channel(store, 'sessions:structure', () => ({
    subscribe: (listener) => store.subscribeStructure(listener),
    getSnapshot: () => store.getStructureSnapshot(),
  }));
}

export function sessionOrderChannel(store: SessionListStore): SnapshotChannel<readonly string[]> {
  return channel(store, 'sessions:order', () => ({
    subscribe: (listener) => store.subscribeOrder(listener),
    getSnapshot: () => store.getOrderIds(),
  }));
}

export function transcriptItemChannel(store: TranscriptStore, id: string): SnapshotChannel<Item | undefined> {
  return channel(store, `item:${id}`, () => ({
    subscribe: (listener) => store.subscribeItem(id, listener),
    getSnapshot: () => store.selectItem(id),
  }));
}

export function transcriptMetaChannel(store: TranscriptStore): SnapshotChannel<TranscriptMeta | null> {
  return channel(store, 'transcript:meta', () => ({
    subscribe: (listener) => store.subscribeMeta(listener),
    getSnapshot: () => store.getMeta(),
  }));
}

export function transcriptStructureChannel(store: TranscriptStore): SnapshotChannel<TranscriptStructure | null> {
  return channel(store, 'transcript:structure', () => ({
    subscribe: (listener) => store.subscribeStructure(listener),
    getSnapshot: () => store.getStructure(),
  }));
}

export function transcriptOrderChannel(store: TranscriptStore): SnapshotChannel<readonly string[]> {
  return channel(store, 'transcript:order', () => ({
    subscribe: (listener) => store.subscribeOrder(listener),
    getSnapshot: () => store.getOrderIds(),
  }));
}

export function runMetaChannel(store: RunsStore, runId: string): SnapshotChannel<Omit<RunView, 'items'> | undefined> {
  return channel(store, `run-meta:${runId}`, () => ({
    subscribe: (listener) => store.subscribeRunMeta(runId, listener),
    getSnapshot: () => store.selectRunMeta(runId),
  }));
}

export function runChannel(store: RunsStore, runId: string): SnapshotChannel<RunView | undefined> {
  return channel(store, `run:${runId}`, () => ({
    subscribe: (listener) => store.subscribeRun(runId, listener),
    getSnapshot: () => store.selectRun(runId),
  }));
}

export function runItemChannel(store: RunsStore, runId: string, itemId: string): SnapshotChannel<Item | undefined> {
  return channel(store, `run-item:${runId}:${itemId}`, () => ({
    subscribe: (listener) => store.subscribeItem(runId, itemId, listener),
    getSnapshot: () => store.selectItem(runId, itemId),
  }));
}

export function runIdForSessionChannel(store: RunsStore, sessionId: string): SnapshotChannel<string | undefined> {
  return channel(store, `run-session:${sessionId}`, () => ({
    subscribe: (listener) => store.subscribeRunIndex(listener),
    getSnapshot: () => store.selectRunIdForSession(sessionId),
  }));
}

export function runsMetaIndexChannel(store: RunsStore): SnapshotChannel<RunsMetaIndex> {
  return channel(store, 'runs:meta-index', () => ({
    subscribe: (listener) => store.subscribeRunIndex(listener),
    getSnapshot: () => store.getRunMetaIndex(),
  }));
}

export function runStructureChannel(store: RunsStore, runId: string): SnapshotChannel<RunStructure | null> {
  return channel(store, `run-structure:${runId}`, () => ({
    subscribe: (listener) => store.subscribeRunStructure(runId, listener),
    getSnapshot: () => store.getRunStructure(runId),
  }));
}

export function runActivityChannel(store: RunsStore, runId: string): SnapshotChannel<string | null> {
  return channel(store, `run-activity:${runId}`, () => ({
    subscribe: (listener) => {
      if (!runId) return () => {};
      const offItems = store.subscribeRunItems(runId, listener);
      const offMeta = store.subscribeRunMeta(runId, listener);
      const offIndex = store.subscribeRunIndex(listener);
      // Labels are translated at read time; a locale switch must repaint the
      // row even though the run itself did not change.
      const offLocale = i18n.on('change', listener);
      return () => {
        offItems();
        offMeta();
        offIndex();
        offLocale();
      };
    },
    getSnapshot: () => (runId ? store.selectActivity(runId) : null),
  }));
}

export function runViewsChannel(store: RunsStore): SnapshotChannel<{
  order: string[];
  runs: Record<string, RunView>;
}> {
  return channel(store, 'runs:views', () => ({
    subscribe: (listener) => store.subscribeSlice('runs', listener),
    getSnapshot: () => store.getRunViews(),
  }));
}

export function runsSliceChannel<S extends RunsDataSlice>(store: RunsStore, slice: S): SnapshotChannel<RunsState[S]> {
  return channel(store, `runs-slice:${slice}`, () => ({
    subscribe: (listener) => store.subscribeSlice(slice, listener),
    getSnapshot: () => store.selectSlice(slice),
  }));
}

/**
 * Structural live rows for one session: either the latest run's descriptors or
 * (during an edit anchor) every run from the anchor onward. Subscribes to the
 * run index and the relevant runs' structure channels only; a streamed text
 * delta changes no descriptor, so this snapshot stays still on the token path.
 */
export function sessionLiveRowsChannel(
  store: RunsStore,
  sessionId: string,
  runId: string | null,
  anchor: EditAnchor | null,
): SnapshotChannel<readonly LiveRowRef[]> {
  const key = anchor
    ? `live-rows:${sessionId}:a:${anchor.runId}:${anchor.editFrom}:${anchor.editFromAt ?? ''}`
    : `live-rows:${sessionId}:r:${runId ?? ''}`;
  return channel(store, key, () => {
    const listeners = new Set<() => void>();
    const structureOffs = new Map<string, () => void>();
    let indexOff: (() => void) | null = null;
    let snapshot: readonly LiveRowRef[] | null = null;

    const relevantRunIds = (): string[] => {
      if (!sessionId) return [];
      if (anchor) {
        const order = store.getRunIds();
        const start = order.indexOf(anchor.runId);
        if (start === -1) return [];
        const ids: string[] = [];
        for (let i = start; i < order.length; i += 1) {
          const id = order[i];
          if (!id) continue;
          const meta = store.getRunMeta(id);
          if (!meta || meta.sessionId !== sessionId) continue;
          if (typeof meta.editFrom === 'string' && meta.editFrom !== anchor.editFrom) continue;
          ids.push(id);
        }
        return ids;
      }
      if (!runId) return [];
      const meta = store.getRunMeta(runId);
      return meta && meta.sessionId === sessionId ? [runId] : [];
    };

    const bump = () => {
      snapshot = null;
      for (const listener of [...listeners]) listener();
    };

    const syncStructureSubs = () => {
      const wanted = new Set(relevantRunIds());
      for (const [id, off] of structureOffs) {
        if (wanted.has(id)) continue;
        off();
        structureOffs.delete(id);
      }
      for (const id of wanted) {
        if (structureOffs.has(id)) continue;
        structureOffs.set(id, store.subscribeRunStructure(id, bump));
      }
    };

    const compute = (): readonly LiveRowRef[] => {
      const ids = relevantRunIds();
      if (ids.length === 0) return [];
      if (!anchor) {
        const structure = store.getRunStructure(ids[0] as string);
        if (!structure) return [];
        return structure.rows.map((desc) => ({ runId: ids[0] as string, desc }));
      }
      const rows: LiveRowRef[] = [];
      const seen = new Set<string>();
      for (const id of ids) {
        const structure = store.getRunStructure(id);
        if (!structure) continue;
        for (const desc of structure.rows) {
          if (seen.has(desc.id)) continue;
          seen.add(desc.id);
          rows.push({ runId: id, desc });
        }
      }
      return rows;
    };

    return {
      subscribe: (listener) => {
        listeners.add(listener);
        if (listeners.size === 1) {
          indexOff = store.subscribeRunIndex(() => {
            syncStructureSubs();
            bump();
          });
          syncStructureSubs();
        }
        return () => {
          listeners.delete(listener);
          if (listeners.size > 0) return;
          indexOff?.();
          indexOff = null;
          for (const off of structureOffs.values()) off();
          structureOffs.clear();
        };
      },
      getSnapshot: () => {
        if (snapshot === null) snapshot = compute();
        return snapshot;
      },
    };
  });
}
