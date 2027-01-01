import { useCallback, useEffect, useMemo, useState } from 'react';
import { browserSessionStorage, readJson, readRecord, writeJson, type StorageLike } from './viewStorage';
import { t } from '@lingui/core/macro';

const LAYOUT_KEY = 'hermit.layout.v1';
const RSB_KEY = 'hermit.rsb.v1';
/**
 * The old whole-table key. It is still read once as a migration source; the
 * live view keeps using it in `sessionStorage`, where one window's map cannot
 * collide with another's.
 */
const SESSION_LAYOUT_KEY = 'session-layout.v1';
/** Bound the live per-window map. */
const MAX_SESSION_LAYOUTS = 200;

interface LayoutState {
  sidebarOpen: boolean;
  sidebarWidth: number;
  rightOpen: boolean;
  rightWidth: number;
  rightMaximized: boolean;
  terminalOpen: boolean;
  terminalHeight: number;
}

const DEFAULT_LAYOUT: LayoutState = {
  sidebarOpen: true,
  sidebarWidth: 260,
  rightOpen: false,
  rightWidth: 380,
  rightMaximized: false,
  terminalOpen: false,
  terminalHeight: 240,
};

export const SIDEBAR_MIN = 220;
export const SIDEBAR_MAX = 360;
export const RIGHT_MIN = 280;
/* The chat column keeps at least this much room on desktop, so the workbench
   stops growing there even on a wide screen. */
export const CHAT_MIN = 320;
/* Once the pointer travels this far past that stop, the workbench takes the
   whole workspace instead of the chat column shrinking further. */
export const RIGHT_MAXIMIZE_OVERSHOOT = 240;
/* Dragging this far past a panel's minimum closes it instead of clamping. The
   extra travel keeps a normal resize from collapsing the panel by accident. */
export const PANEL_COLLAPSE_OVERSHOOT = 80;
export const TERMINAL_MIN = 160;
export const TERMINAL_MAX = 640;

const RIGHT_CEILING = 2000;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function sanitizeLayout(value: unknown): LayoutState {
  const raw = (value && typeof value === 'object' ? value : {}) as Partial<LayoutState>;
  const rightOpen = raw.rightOpen === true;
  return {
    sidebarOpen: raw.sidebarOpen !== false,
    sidebarWidth: clamp(Number(raw.sidebarWidth) || DEFAULT_LAYOUT.sidebarWidth, SIDEBAR_MIN, SIDEBAR_MAX),
    rightOpen,
    rightWidth: clamp(Number(raw.rightWidth) || DEFAULT_LAYOUT.rightWidth, RIGHT_MIN, RIGHT_CEILING),
    // Maximizing is a mode of an open panel, not a state of its own.
    rightMaximized: rightOpen && raw.rightMaximized === true,
    terminalOpen: raw.terminalOpen === true,
    terminalHeight: clamp(Number(raw.terminalHeight) || DEFAULT_LAYOUT.terminalHeight, TERMINAL_MIN, TERMINAL_MAX),
  };
}

/**
 * This window's `sessionStorage`, and nothing else: a reload keeps the layout,
 * while a new window or an app restart starts from the defaults.
 */
function loadLayout(): LayoutState {
  return sanitizeLayout({
    ...DEFAULT_LAYOUT,
    ...readRecord(browserSessionStorage(), LAYOUT_KEY),
  });
}

/**
 * The window owns its frame: the left sidebar's open state and width, and the
 * right column's width. Every conversation is read inside that same frame, so
 * switching conversations must not resize or collapse it. What belongs to a
 * conversation is the right sidebar's presentation and the terminal: a
 * conversation that has never opened them starts from the shared defaults,
 * one that has restores its own.
 */
const SESSION_FLAG_KEYS = ['rightOpen', 'rightMaximized', 'terminalOpen'] as const;
const SESSION_GEOMETRY_KEYS = ['terminalHeight'] as const;

type SessionGeometryKey = (typeof SESSION_GEOMETRY_KEYS)[number];

const SESSION_GEOMETRY_BOUNDS: Record<SessionGeometryKey, [number, number]> = {
  terminalHeight: [TERMINAL_MIN, TERMINAL_MAX],
};

type SessionLayouts = Record<string, Partial<LayoutState>>;

/**
 * The composer's new-conversation view has no session id yet, but the panels
 * it opens are still conversation-level: they must not land in the shared base
 * state, where every conversation without its own entry would inherit them.
 */
const DRAFT_LAYOUT_ID = '__draft__';

/**
 * A stored entry may predate the split between window and conversation state:
 * window-level keys are ignored here, so an old per-conversation sidebar width
 * cannot shrink the frame again.
 */
function sanitizeLayoutEntry(value: unknown): Partial<LayoutState> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const patch: Partial<LayoutState> = {};
  for (const key of SESSION_FLAG_KEYS) {
    const flag = record[key];
    if (typeof flag === 'boolean') patch[key] = flag;
  }
  for (const key of SESSION_GEOMETRY_KEYS) {
    const size = record[key];
    if (typeof size !== 'number' || !Number.isFinite(size)) continue;
    const [min, max] = SESSION_GEOMETRY_BOUNDS[key];
    patch[key] = clamp(size, min, max);
  }
  if (patch.rightOpen === false) patch.rightMaximized = false;
  if (patch.rightMaximized === true) patch.rightOpen = true;
  return Object.keys(patch).length > 0 ? patch : null;
}

export function sanitizeSessionLayouts(value: unknown): SessionLayouts {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const result: SessionLayouts = {};
  for (const [id, entry] of Object.entries(value as Record<string, unknown>)) {
    const patch = sanitizeLayoutEntry(entry);
    if (patch) result[id] = patch;
  }
  return result;
}

function trimSessionLayouts(value: SessionLayouts): SessionLayouts {
  const keys = Object.keys(value);
  if (keys.length <= MAX_SESSION_LAYOUTS) return value;
  const trimmed: SessionLayouts = {};
  for (const key of keys.slice(keys.length - MAX_SESSION_LAYOUTS)) {
    trimmed[key] = value[key]!;
  }
  return trimmed;
}

function loadSessionLayouts(): SessionLayouts {
  const live = sanitizeSessionLayouts(readJson(browserSessionStorage(), SESSION_LAYOUT_KEY));
  return trimSessionLayouts(live);
}

/** A window opened on one conversation starts on that conversation alone. */
const FOCUSED_PANELS: Pick<LayoutState, 'sidebarOpen' | 'rightOpen' | 'rightMaximized' | 'terminalOpen'> = {
  sidebarOpen: false,
  rightOpen: false,
  rightMaximized: false,
  terminalOpen: false,
};

/**
 * Drop every persisted panel flag, so a focused window does not inherit a
 * sidebar, workbench or terminal that another window left open for this
 * conversation. Widths and heights are geometry and stay.
 */
function withoutPanelFlags(layouts: SessionLayouts): SessionLayouts {
  const stripped: SessionLayouts = {};
  for (const [id, entry] of Object.entries(layouts)) {
    const next: Partial<LayoutState> = { ...entry };
    for (const key of SESSION_FLAG_KEYS) delete next[key];
    if (Object.keys(next).length > 0) stripped[id] = next;
  }
  return stripped;
}

interface LayoutOptions {
  /**
   * A window opened through 「在新窗口打开」 / 「新建窗口」 shows the
   * conversation alone: panels start collapsed and this initial state is not
   * written back as anyone's default.
   */
  startFocused?: boolean;
}

export function useLayout(sessionId: string | null, options: LayoutOptions = {}) {
  const startFocused = options.startFocused === true;
  const [base, setBase] = useState<LayoutState>(() =>
    startFocused ? { ...loadLayout(), ...FOCUSED_PANELS } : loadLayout(),
  );
  const [sessionLayouts, setSessionLayouts] = useState<SessionLayouts>(() => {
    const loaded = loadSessionLayouts();
    return startFocused ? withoutPanelFlags(loaded) : loaded;
  });
  useEffect(() => {
    const timer = window.setTimeout(() => {
      writeJson(browserSessionStorage(), LAYOUT_KEY, base);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [base]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      writeJson(browserSessionStorage(), SESSION_LAYOUT_KEY, trimSessionLayouts(sessionLayouts));
    }, 400);
    return () => window.clearTimeout(timer);
  }, [sessionLayouts]);

  const override = sessionLayouts[sessionId ?? DRAFT_LAYOUT_ID];
  const layout = useMemo(() => (override ? { ...base, ...override } : base), [base, override]);

  const patch = useCallback(
    (value: Partial<LayoutState>) => {
      const entry: Partial<LayoutState> = {};
      for (const key of SESSION_FLAG_KEYS) {
        if (typeof value[key] === 'boolean') entry[key] = value[key];
      }
      for (const key of SESSION_GEOMETRY_KEYS) {
        if (typeof value[key] === 'number') entry[key] = value[key];
      }
      // Keep the panel's state legal here rather than at every call site: a
      // closed panel is never maximized, and maximizing implies it is open. A
      // contradictory patch closes the panel — a close must not be undone by a
      // stale maximize flag.
      if (value.rightOpen !== false && entry.rightMaximized === true) entry.rightOpen = true;
      if (value.rightOpen === false) entry.rightMaximized = false;
      // A conversation panel flag must not leak into the base state: otherwise
      // switching to a conversation without an override would inherit whatever
      // the previous one had open. Frame values stay shared.
      const basePatch: Partial<LayoutState> = { ...value };
      for (const key of SESSION_FLAG_KEYS) delete basePatch[key];
      if (Object.keys(basePatch).length > 0) {
        setBase((current) => ({ ...current, ...basePatch }));
      }
      if (Object.keys(entry).length === 0) return;
      const key = sessionId ?? DRAFT_LAYOUT_ID;
      setSessionLayouts((current) => ({
        ...current,
        [key]: { ...current[key], ...entry },
      }));
    },
    [sessionId],
  );

  const toggleSidebar = useCallback(() => {
    patch({ sidebarOpen: !layout.sidebarOpen });
  }, [layout.sidebarOpen, patch]);
  const toggleRight = useCallback(() => {
    patch({ rightOpen: !layout.rightOpen });
  }, [layout.rightOpen, patch]);
  const toggleRightMaximized = useCallback(() => {
    patch({ rightMaximized: !layout.rightMaximized });
  }, [layout.rightMaximized, patch]);
  const toggleTerminal = useCallback(() => {
    patch({ terminalOpen: !layout.terminalOpen });
  }, [layout.terminalOpen, patch]);
  /**
   * The composer's new-conversation view becomes a real session when its first
   * turn starts. Its panel flags belong to that session from then on, so the
   * panels do not snap back to the defaults the moment the id arrives.
   */
  const adoptDraftLayout = useCallback((id: string) => {
    setSessionLayouts((current) => {
      const draft = current[DRAFT_LAYOUT_ID];
      if (!draft || current[id]) return current;
      return { ...current, [id]: draft };
    });
  }, []);

  const resetSidebar = useCallback(() => patch({ sidebarWidth: DEFAULT_LAYOUT.sidebarWidth }), [patch]);
  const resetRight = useCallback(() => patch({ rightWidth: DEFAULT_LAYOUT.rightWidth }), [patch]);
  const resetTerminal = useCallback(() => patch({ terminalHeight: DEFAULT_LAYOUT.terminalHeight }), [patch]);

  return {
    layout,
    patch,
    adoptDraftLayout,
    toggleSidebar,
    toggleRight,
    toggleRightMaximized,
    toggleTerminal,
    resetSidebar,
    resetRight,
    resetTerminal,
  };
}

/* ----------------------------- right sidebar ----------------------------- */

export type RsbTabKind = 'files' | 'changes' | 'tasks' | 'sidechat';

interface RsbTab {
  id: string;
  kind: RsbTabKind;
  title: string;
  filePath?: string;
  /** Line to reveal in the file preview (a code link from the transcript). */
  line?: number;
}

interface RsbTabSet {
  tabs: RsbTab[];
  activeId: string | null;
}

interface RsbState {
  tabSets: Record<string, RsbTabSet>;
}

const MAX_TABS = 20;
const EMPTY_TAB_SET: RsbTabSet = { tabs: [], activeId: null };

const RSB_KINDS = new Set<RsbTabKind>(['files', 'changes', 'tasks', 'sidechat']);

export function rightSidebarKey(sessionId: string | null, projectPath: string | null): string {
  return sessionId || `draft:${projectPath ?? 'global'}`;
}

/**
 * Persisted tabs can outlive a removed tool kind (the browser tab was dropped).
 * Keep only known kinds and repair `activeId`, so a stored entry cannot render
 * an unknown tab through the fallback branch.
 *
 * Subagents and background tasks used to be two tabs. Their stored kinds merge
 * into the one 后台任务 tab; a set that had both keeps the first position.
 */
function sanitizeTabSet(value: unknown): RsbTabSet {
  if (!value || typeof value !== 'object') return EMPTY_TAB_SET;
  const record = value as { tabs?: unknown; activeId?: unknown };
  const tabs: RsbTab[] = [];
  if (Array.isArray(record.tabs)) {
    for (const value of record.tabs) {
      if (!value || typeof value !== 'object') continue;
      const tab = value as Partial<RsbTab>;
      const rawKind = (value as { kind?: unknown }).kind;
      const kind =
        rawKind === 'subagents'
          ? 'tasks'
          : typeof rawKind === 'string' && RSB_KINDS.has(rawKind as RsbTabKind)
            ? (rawKind as RsbTabKind)
            : null;
      if (!kind) continue;
      // The merged task tab is one instance; older sets may hold both sources.
      // Other kinds can repeat: two files are two tabs.
      if (kind === 'tasks' && tabs.some((existing) => existing.kind === 'tasks')) continue;
      tabs.push({
        ...tab,
        id: typeof tab.id === 'string' ? tab.id : uid(),
        kind,
        title: kind === 'tasks' ? t`后台任务` : (tab.title ?? ''),
      });
    }
  }
  const activeId =
    typeof record.activeId === 'string' && tabs.some((tab) => tab.id === record.activeId)
      ? record.activeId
      : (tabs[0]?.id ?? null);
  return { tabs, activeId };
}

function hasTabs(tabSet: RsbTabSet): boolean {
  return tabSet.tabs.length > 0 || tabSet.activeId !== null;
}

/**
 * Read a persisted map of tab sets. The table used to spell this field
 * `buckets`; both spellings are accepted so a table written by an older build
 * still loads after the rename.
 */
function readTabSets(value: unknown): Record<string, RsbTabSet> | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as { tabSets?: unknown; buckets?: unknown };
  const isMap = (candidate: unknown): candidate is Record<string, unknown> =>
    typeof candidate === 'object' && candidate !== null && !Array.isArray(candidate);
  const source = [record.tabSets, record.buckets].find(isMap);
  if (!source) return null;
  const tabSets: Record<string, RsbTabSet> = {};
  for (const [key, tabSet] of Object.entries(source)) {
    const parsed = sanitizeTabSet(tabSet);
    if (hasTabs(parsed)) tabSets[key] = parsed;
  }
  return tabSets;
}

/** The live whole map, kept in this window's `sessionStorage`. */
function readRsbLive(storage: StorageLike | null): RsbState {
  return { tabSets: readTabSets(readJson(storage, RSB_KEY)) ?? {} };
}

function loadRsb(): RsbState {
  return readRsbLive(browserSessionStorage());
}

function uid(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID();
  return `tab-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function createTab(kind: RsbTabKind, patch: Partial<RsbTab> = {}): RsbTab {
  const base: Record<RsbTabKind, string> = {
    files: t`文件`,
    changes: t`变更`,
    tasks: t`后台任务`,
    sidechat: t`侧边提问`,
  };
  return {
    id: uid(),
    kind,
    title: base[kind],
    ...patch,
  };
}

export function useRightSidebar(tabSetKey: string) {
  const [state, setState] = useState<RsbState>(loadRsb);

  useEffect(() => {
    writeJson(browserSessionStorage(), RSB_KEY, state);
  }, [state]);

  const current = state.tabSets[tabSetKey] ?? EMPTY_TAB_SET;

  const setTabSet = useCallback(
    (updater: (tabSet: RsbTabSet) => RsbTabSet) => {
      setState((prev) => {
        const existing = prev.tabSets[tabSetKey] ?? EMPTY_TAB_SET;
        return {
          ...prev,
          tabSets: { ...prev.tabSets, [tabSetKey]: updater(existing) },
        };
      });
    },
    [tabSetKey],
  );

  const openTool = useCallback(
    (kind: RsbTabKind, patch: Partial<RsbTab> = {}) => {
      setTabSet((currentTabs) => {
        const existing = currentTabs.tabs.find((tab) => tab.kind === kind);
        if (existing) {
          return {
            tabs: currentTabs.tabs.map((tab) => (tab.id === existing.id ? { ...tab, ...patch } : tab)),
            activeId: existing.id,
          };
        }
        const tab = createTab(kind, patch);
        const tabs = [...currentTabs.tabs, tab].slice(-MAX_TABS);
        return { tabs, activeId: tab.id };
      });
    },
    [setTabSet],
  );

  const addTab = useCallback(
    (kind: RsbTabKind, patch: Partial<RsbTab> = {}) => {
      const tab = createTab(kind, patch);
      setTabSet((currentTabs) => ({
        tabs: [...currentTabs.tabs, tab].slice(-MAX_TABS),
        activeId: tab.id,
      }));
      return tab;
    },
    [setTabSet],
  );

  const closeTab = useCallback(
    (tabId: string) => {
      setTabSet((currentTabs) => {
        const index = currentTabs.tabs.findIndex((tab) => tab.id === tabId);
        if (index < 0) return currentTabs;
        const tabs = currentTabs.tabs.filter((tab) => tab.id !== tabId);
        let activeId = currentTabs.activeId;
        if (activeId === tabId) {
          activeId = tabs[Math.max(0, index - 1)]?.id ?? tabs[0]?.id ?? null;
        }
        return { tabs, activeId };
      });
    },
    [setTabSet],
  );

  const setActive = useCallback(
    (tabId: string) => {
      setTabSet((currentTabs) => ({ ...currentTabs, activeId: tabId }));
    },
    [setTabSet],
  );

  const updateTab = useCallback(
    (tabId: string, patch: Partial<RsbTab>) => {
      setTabSet((currentTabs) => ({
        ...currentTabs,
        tabs: currentTabs.tabs.map((tab) => (tab.id === tabId ? { ...tab, ...patch } : tab)),
      }));
    },
    [setTabSet],
  );

  const activeTab = useMemo(() => current.tabs.find((tab) => tab.id === current.activeId) ?? null, [current]);

  return {
    tabs: current.tabs,
    activeId: current.activeId,
    activeTab,
    openTool,
    addTab,
    closeTab,
    setActive,
    updateTab,
  };
}
