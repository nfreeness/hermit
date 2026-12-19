/**
 * Renderer memory observability for the performance leak gate.
 *
 * `__HERMIT_PERF_OBSERVE__` is a build-time constant (Vite `define`): it is
 * only true when the bundle is built with `HERMIT_PERF_OBSERVE=1`. Release
 * builds fold every branch below to a dead path and expose no global.
 *
 * The protocol is intentionally weak: each published `sessions` array and
 * `detail` object is tagged with a generation and referenced only through
 * `WeakRef`. Nothing here keeps a snapshot alive, so after a forced GC an old
 * generation that is still reachable is reachable from somewhere else (a
 * stale closure, a listener, or React internals) — which is exactly what the
 * leak gate looks for.
 */

type SnapshotKind = 'context' | 'sessions' | 'detail';

interface SnapshotRecord {
  generation: number;
  kind: SnapshotKind;
  tag: string;
  ref: WeakRef<object>;
}

export interface RendererPerfStatus {
  generation: number;
  published: { context: number; sessions: number; detail: number };
  /** Last successful `sessions` or `detail` publish; `context` never moves it. */
  lastPublishAt: number | null;
  listenersActive: number;
  timers: { timeouts: number; intervals: number; animationFrames: number };
  domNodes: number;
}

export interface RendererPerfLiveRecord {
  kind: SnapshotKind;
  generation: number;
  /** True when this object is the newest published object of its kind. */
  latest: boolean;
  tag: string;
}

export interface RendererSnapshotStats {
  alive: number;
  aliveByKind: Record<SnapshotKind, number>;
  /** Alive objects that are not the newest published object of their kind. */
  staleAlive: number;
  staleAliveByKind: Record<SnapshotKind, number>;
  oldestAliveGeneration: number | null;
}

export interface RendererPerfSample {
  at: number;
  generation: number;
  snapshots: RendererSnapshotStats;
  lastTag: string | null;
  heap: { usedBytes: number; totalBytes: number; limitBytes: number } | null;
  domNodes: number;
  listeners: { active: number; added: number; removed: number };
  timers: { timeouts: number; intervals: number; animationFrames: number; added: number };
  longTasks: { count: number; totalMs: number; maxMs: number };
}

export interface RendererPerfApi {
  sample: () => RendererPerfSample;
  status: () => RendererPerfStatus;
  live: () => RendererPerfLiveRecord[];
  reset: () => void;
}

interface ListenerCounters {
  active: number;
  added: number;
  removed: number;
}

interface TimerCounters {
  timeouts: number;
  intervals: number;
  animationFrames: number;
  added: number;
}

interface LongTaskCounters {
  count: number;
  totalMs: number;
  maxMs: number;
}

interface ObserverState {
  generation: number;
  markerSeq: number;
  lastTag: string | null;
  records: SnapshotRecord[];
  seen: WeakMap<object, true>;
  latest: {
    context: WeakRef<object> | null;
    sessions: WeakRef<object> | null;
    detail: WeakRef<object> | null;
  };
  /** Monotonic publish counters; `reset()` intentionally keeps them. */
  published: { context: number; sessions: number; detail: number };
  /** `sessions`/`detail` only; `context` is rebuilt on every render. */
  lastPublishAt: number | null;
  listeners: ListenerCounters;
  timers: TimerCounters;
  longTasks: LongTaskCounters;
  activeListeners: WeakMap<object, Map<string, Set<number>>>;
  listenerIds: WeakMap<object, number>;
  nextListenerId: number;
  activeTimeouts: Set<unknown>;
  activeIntervals: Set<unknown>;
  activeFrames: Set<number>;
  installed: boolean;
}

declare global {
  interface Window {
    __hermitPerf?: RendererPerfApi;
  }
}

function emptyByKind(): Record<SnapshotKind, number> {
  return { context: 0, sessions: 0, detail: 0 };
}

function createObserver(): ObserverState {
  return {
    generation: 0,
    markerSeq: 0,
    lastTag: null,
    records: [],
    seen: new WeakMap(),
    latest: { context: null, sessions: null, detail: null },
    published: { context: 0, sessions: 0, detail: 0 },
    lastPublishAt: null,
    listeners: { active: 0, added: 0, removed: 0 },
    timers: { timeouts: 0, intervals: 0, animationFrames: 0, added: 0 },
    longTasks: { count: 0, totalMs: 0, maxMs: 0 },
    activeListeners: new WeakMap(),
    listenerIds: new WeakMap(),
    nextListenerId: 1,
    activeTimeouts: new Set(),
    activeIntervals: new Set(),
    activeFrames: new Set(),
    installed: false,
  };
}

function captureFlag(options: boolean | AddEventListenerOptions | EventListenerOptions | undefined): boolean {
  if (typeof options === 'boolean') return options;
  return options?.capture === true;
}

function listenerId(state: ObserverState, listener: EventListenerOrEventListenerObject | null): number {
  if (!listener) return 0;
  let id = state.listenerIds.get(listener);
  if (id === undefined) {
    id = state.nextListenerId;
    state.nextListenerId += 1;
    state.listenerIds.set(listener, id);
  }
  return id;
}

function installCounters(state: ObserverState): void {
  if (state.installed) return;
  state.installed = true;
  if (typeof EventTarget !== 'undefined') {
    const proto = EventTarget.prototype;
    const originalAdd = proto.addEventListener;
    const originalRemove = proto.removeEventListener;
    proto.addEventListener = function addEventListener(
      this: EventTarget,
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | AddEventListenerOptions,
    ): void {
      const key = `${type}:${captureFlag(options) ? 1 : 0}`;
      let byKey = state.activeListeners.get(this);
      if (!byKey) {
        byKey = new Map();
        state.activeListeners.set(this, byKey);
      }
      let ids = byKey.get(key);
      if (!ids) {
        ids = new Set();
        byKey.set(key, ids);
      }
      const id = listenerId(state, listener);
      if (!ids.has(id)) {
        ids.add(id);
        state.listeners.active += 1;
        state.listeners.added += 1;
      }
      originalAdd.call(this, type, listener, options);
    };
    proto.removeEventListener = function removeEventListener(
      this: EventTarget,
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | EventListenerOptions,
    ): void {
      const key = `${type}:${captureFlag(options) ? 1 : 0}`;
      const ids = state.activeListeners.get(this)?.get(key);
      const id = listenerId(state, listener);
      if (ids?.delete(id)) {
        state.listeners.active -= 1;
        state.listeners.removed += 1;
      }
      originalRemove.call(this, type, listener, options);
    };
  }

  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const originalSetInterval = globalThis.setInterval;
  const originalClearInterval = globalThis.clearInterval;
  const originalRaf = globalThis.requestAnimationFrame;
  const originalCancelRaf = globalThis.cancelAnimationFrame;

  globalThis.setTimeout = ((handler: TimerHandler, timeout?: number, ...args: unknown[]): unknown => {
    if (typeof handler !== 'function') return originalSetTimeout(handler, timeout, ...args);
    let id: unknown;
    const wrapped = function (this: unknown, ...callArgs: unknown[]): unknown {
      if (id !== undefined) state.activeTimeouts.delete(id);
      return (handler as (...a: unknown[]) => unknown).apply(this, callArgs);
    };
    id = originalSetTimeout(wrapped, timeout, ...args);
    state.activeTimeouts.add(id);
    state.timers.added += 1;
    return id;
  }) as unknown as typeof setTimeout;

  globalThis.clearTimeout = ((id?: unknown): void => {
    if (id !== undefined) state.activeTimeouts.delete(id);
    originalClearTimeout(id as Parameters<typeof clearTimeout>[0]);
  }) as unknown as typeof clearTimeout;

  globalThis.setInterval = ((handler: TimerHandler, timeout?: number, ...args: unknown[]): unknown => {
    const id = originalSetInterval(handler, timeout, ...args);
    state.activeIntervals.add(id);
    state.timers.added += 1;
    return id;
  }) as unknown as typeof setInterval;

  globalThis.clearInterval = ((id?: unknown): void => {
    if (id !== undefined) state.activeIntervals.delete(id);
    originalClearInterval(id as Parameters<typeof clearInterval>[0]);
  }) as unknown as typeof clearInterval;

  if (typeof originalRaf === 'function') {
    globalThis.requestAnimationFrame = ((callback: FrameRequestCallback): number => {
      let id: number | undefined;
      const wrapped: FrameRequestCallback = (time) => {
        if (id !== undefined) state.activeFrames.delete(id);
        callback(time);
      };
      id = originalRaf(wrapped);
      state.activeFrames.add(id);
      state.timers.added += 1;
      return id;
    }) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = ((id: number): void => {
      state.activeFrames.delete(id);
      originalCancelRaf(id);
    }) as typeof cancelAnimationFrame;
  }

  if (typeof PerformanceObserver === 'function') {
    try {
      const supported = PerformanceObserver.supportedEntryTypes ?? [];
      if (supported.includes('longtask')) {
        const observer = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            state.longTasks.count += 1;
            state.longTasks.totalMs += entry.duration;
            if (entry.duration > state.longTasks.maxMs) state.longTasks.maxMs = entry.duration;
          }
        });
        observer.observe({ entryTypes: ['longtask'] });
      }
    } catch {
      /* long-task sampling is optional diagnostics */
    }
  }
}

function readHeap(): RendererPerfSample['heap'] {
  const memory = (
    performance as Performance & {
      memory?: { usedJSHeapSize: number; totalJSHeapSize: number; jsHeapSizeLimit: number };
    }
  ).memory;
  if (!memory) return null;
  return {
    usedBytes: memory.usedJSHeapSize,
    totalBytes: memory.totalJSHeapSize,
    limitBytes: memory.jsHeapSizeLimit,
  };
}

function buildSample(state: ObserverState): RendererPerfSample {
  const aliveByKind = emptyByKind();
  const staleByKind = emptyByKind();
  const latest = {
    context: state.latest.context?.deref(),
    sessions: state.latest.sessions?.deref(),
    detail: state.latest.detail?.deref(),
  };
  let alive = 0;
  let staleAlive = 0;
  let oldestAliveGeneration: number | null = null;
  for (const record of state.records) {
    const target = record.ref.deref();
    if (target === undefined) continue;
    alive += 1;
    aliveByKind[record.kind] += 1;
    if (oldestAliveGeneration === null || record.generation < oldestAliveGeneration) {
      oldestAliveGeneration = record.generation;
    }
    if (target !== latest[record.kind]) {
      staleAlive += 1;
      staleByKind[record.kind] += 1;
    }
  }
  return {
    at: Date.now(),
    generation: state.generation,
    snapshots: {
      alive,
      aliveByKind,
      staleAlive,
      staleAliveByKind: staleByKind,
      oldestAliveGeneration,
    },
    lastTag: state.lastTag,
    heap: readHeap(),
    domNodes: typeof document === 'undefined' ? 0 : document.getElementsByTagName('*').length,
    listeners: { ...state.listeners },
    timers: {
      timeouts: state.activeTimeouts.size,
      intervals: state.activeIntervals.size,
      animationFrames: state.activeFrames.size,
      added: state.timers.added,
    },
    longTasks: { ...state.longTasks },
  };
}

function buildStatus(state: ObserverState): RendererPerfStatus {
  return {
    generation: state.generation,
    published: { ...state.published },
    lastPublishAt: state.lastPublishAt,
    listenersActive: state.listeners.active,
    timers: {
      timeouts: state.activeTimeouts.size,
      intervals: state.activeIntervals.size,
      animationFrames: state.activeFrames.size,
    },
    domNodes: typeof document === 'undefined' ? 0 : document.getElementsByTagName('*').length,
  };
}

function buildLive(state: ObserverState): RendererPerfLiveRecord[] {
  const latest = {
    context: state.latest.context?.deref(),
    sessions: state.latest.sessions?.deref(),
    detail: state.latest.detail?.deref(),
  };
  const out: RendererPerfLiveRecord[] = [];
  for (const record of state.records) {
    const target = record.ref.deref();
    if (target === undefined) continue;
    out.push({
      kind: record.kind,
      generation: record.generation,
      latest: target === latest[record.kind],
      tag: record.tag,
    });
  }
  return out;
}

function pruneRecords(state: ObserverState): void {
  if (state.records.length < 8192) return;
  state.records = state.records.filter((record) => record.ref.deref() !== undefined);
}

function recordPublished(state: ObserverState, kind: SnapshotKind, value: unknown): void {
  if (typeof value !== 'object' || value === null) return;
  if (kind === 'sessions' && !Array.isArray(value)) return;
  if (kind !== 'sessions' && Array.isArray(value)) return;
  if (state.seen.has(value)) return;
  state.seen.set(value, true);
  state.markerSeq += 1;
  const tag = `__hermitPerfSnapshot_${state.markerSeq}_${kind}_${state.generation}`;
  try {
    Object.defineProperty(value, tag, {
      value: kind,
      enumerable: false,
      configurable: true,
    });
    state.lastTag = tag;
  } catch {
    /* a frozen value is still observed through its WeakRef */
  }
  pruneRecords(state);
  state.records.push({ generation: state.generation, kind, tag, ref: new WeakRef(value) });
  state.latest[kind] = new WeakRef(value);
  state.published[kind] += 1;
  if (kind === 'sessions' || kind === 'detail') state.lastPublishAt = Date.now();
}

let observer: ObserverState | null = null;

function activeObserver(): ObserverState | null {
  if (!__HERMIT_PERF_OBSERVE__ || typeof window === 'undefined') return null;
  if (!observer) observer = createObserver();
  return observer;
}

/** Called from `main.tsx` before the first React render. */
export function installPerfObserver(): void {
  const state = activeObserver();
  if (!state) return;
  installCounters(state);
  window.__hermitPerf = {
    sample: () => buildSample(state),
    status: () => buildStatus(state),
    live: () => buildLive(state),
    reset: () => {
      // Keep the live counters (listeners/timers installed before the gate
      // starts) so growth is measured from the settled steady state; only the
      // snapshot registry and generation restart.
      state.records = [];
      state.seen = new WeakMap();
      state.latest = { context: null, sessions: null, detail: null };
      state.generation = 0;
      state.lastTag = null;
    },
  };
}

/**
 * Called once per App render with the snapshot the render received. Only the
 * newly published `sessions` array and `detail` object are registered; the
 * wrapper itself can be stable, so its identity says nothing about retention.
 */
export function observeRenderSnapshot(snapshot: { sessions: unknown; detail: unknown }): void {
  const state = activeObserver();
  if (!state) return;
  state.generation += 1;
  recordPublished(state, 'context', snapshot);
  recordPublished(state, 'sessions', snapshot.sessions);
  recordPublished(state, 'detail', snapshot.detail);
}
