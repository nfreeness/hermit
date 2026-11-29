import { readJson, writeJson, type StorageLike } from './viewStorage.ts';
import { t } from '@lingui/core/macro';

/**
 * Terminal tabs belong to a conversation, the way its right-sidebar tabs do.
 *
 * Tabs are also split by panel: a terminal opened in the bottom panel and one
 * opened in the workbench are independent, and each panel remembers its own
 * active tab. The list is live view state only — this window's `sessionStorage`
 * — so a reload keeps it, while a new window or an app restart starts with no
 * tabs at all.
 */

export type TerminalPanel = 'bottom' | 'right';

export interface TerminalTab {
  id: string;
  title: string;
  cwd: string;
  /** Which surface owns this tab. A tab is never shown in both. */
  panel: TerminalPanel;
}

export interface SessionTabs {
  tabs: TerminalTab[];
  /** The visible tab per panel; `null` means that panel has nothing selected. */
  activeIds: Record<TerminalPanel, string | null>;
}

export type TabsBySession = Record<string, SessionTabs>;

export function emptyActiveIds(): Record<TerminalPanel, string | null> {
  return { bottom: null, right: null };
}

export const EMPTY_SESSION_TABS: SessionTabs = {
  tabs: [],
  activeIds: emptyActiveIds(),
};

/** The composer's new-conversation view; adopted by its first real session. */
export const DRAFT_SESSION_KEY = '__draft__';

export const MAX_TABS_PER_SESSION = 12;
export const MAX_SESSIONS = 200;

/** This window's live lists (sessionStorage, one whole map). */
export const LIVE_KEY = 'hermit.term.tabs';
/** The single global list before tabs became per-session. */
export const LEGACY_KEY = 'hermit.term.tabs.v1';

export function newTerminalId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID().replace(/-/g, '').slice(0, 24);
  }
  return `t${Date.now()}${Math.random().toString(36).slice(2, 8)}`;
}

function isPanel(value: unknown): value is TerminalPanel {
  return value === 'bottom' || value === 'right';
}

function parseTab(value: unknown): TerminalTab | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== 'string' || !record.id) return null;
  if (typeof record.cwd !== 'string') return null;
  return {
    id: record.id,
    cwd: record.cwd,
    title: typeof record.title === 'string' && record.title ? record.title : t`终端`,
    // Lists written before panels existed were the bottom panel's.
    panel: isPanel(record.panel) ? record.panel : 'bottom',
  };
}

/**
 * A stored list. An empty list is a value, not "missing".
 *
 * `activeIds` is the current shape. The older `activeId` names one tab for the
 * whole conversation; it is restored onto that tab's panel so an upgraded
 * window keeps the tab it was looking at.
 */
export function parseSessionTabs(value: unknown): SessionTabs | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.tabs)) return null;
  const tabs = record.tabs
    .map(parseTab)
    .filter((tab): tab is TerminalTab => tab !== null)
    .slice(-MAX_TABS_PER_SESSION);
  const activeIds = emptyActiveIds();
  const stored = record.activeIds;
  if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
    const active = stored as Record<string, unknown>;
    for (const panel of ['bottom', 'right'] as const) {
      const id = active[panel];
      if (typeof id === 'string' && tabs.some((tab) => tab.id === id && tab.panel === panel)) {
        activeIds[panel] = id;
      }
    }
    return { tabs, activeIds };
  }
  const legacyId =
    typeof record.activeId === 'string' && tabs.some((tab) => tab.id === record.activeId) ? record.activeId : null;
  if (legacyId) {
    const tab = tabs.find((item) => item.id === legacyId);
    if (tab) activeIds[tab.panel] = tab.id;
  }
  for (const panel of ['bottom', 'right'] as const) {
    if (activeIds[panel]) continue;
    activeIds[panel] = tabs.find((tab) => tab.panel === panel)?.id ?? null;
  }
  return { tabs, activeIds };
}

export function parseLive(value: unknown): TabsBySession {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const record = value as Record<string, unknown>;
  const sessions = record.sessions;
  if (!sessions || typeof sessions !== 'object' || Array.isArray(sessions)) return {};
  const result: TabsBySession = {};
  for (const [key, raw] of Object.entries(sessions as Record<string, unknown>)) {
    if (!key) continue;
    const session = parseSessionTabs(raw);
    if (session) result[key] = session;
  }
  return result;
}

export function readLive(storage: StorageLike | null): TabsBySession {
  return parseLive(readJson(storage, LIVE_KEY));
}

export function writeLive(storage: StorageLike | null, state: TabsBySession): void {
  writeJson(storage, LIVE_KEY, { sessions: state });
}

export function pruneSessions(state: TabsBySession): TabsBySession {
  const keys = Object.keys(state);
  if (keys.length <= MAX_SESSIONS) return state;
  const next: TabsBySession = {};
  for (const key of keys.slice(keys.length - MAX_SESSIONS)) {
    next[key] = state[key]!;
  }
  return next;
}

export function tabsOfPanel(session: SessionTabs, panel: TerminalPanel): TerminalTab[] {
  return session.tabs.filter((tab) => tab.panel === panel);
}

/** The selected tab of a panel, without a fallback to another tab. */
export function selectedTabOfPanel(session: SessionTabs, panel: TerminalPanel): TerminalTab | null {
  const id = session.activeIds[panel];
  if (!id) return null;
  return session.tabs.find((tab) => tab.id === id && tab.panel === panel) ?? null;
}

/** The selected tab, or the first one in that panel. Used by the bottom bar. */
export function activeTabOfPanel(session: SessionTabs, panel: TerminalPanel): TerminalTab | null {
  return selectedTabOfPanel(session, panel) ?? tabsOfPanel(session, panel)[0] ?? null;
}

function sameSession(left: SessionTabs, right: SessionTabs): boolean {
  if (
    left.activeIds.bottom !== right.activeIds.bottom ||
    left.activeIds.right !== right.activeIds.right ||
    left.tabs.length !== right.tabs.length
  ) {
    return false;
  }
  return left.tabs.every(
    (tab, index) =>
      tab.id === right.tabs[index]?.id &&
      tab.title === right.tabs[index]?.title &&
      tab.cwd === right.tabs[index]?.cwd &&
      tab.panel === right.tabs[index]?.panel,
  );
}

function normalize(session: SessionTabs): SessionTabs {
  const tabs = session.tabs.slice(-MAX_TABS_PER_SESSION);
  const activeIds = emptyActiveIds();
  for (const panel of ['bottom', 'right'] as const) {
    const id = session.activeIds[panel];
    if (id && tabs.some((tab) => tab.id === id && tab.panel === panel)) {
      activeIds[panel] = id;
    }
  }
  return { tabs, activeIds };
}

/**
 * Replace one session's list. The changed key moves to the end of the map so
 * pruning keeps recently used conversations.
 */
export function withSession(
  state: TabsBySession,
  key: string,
  updater: (current: SessionTabs) => SessionTabs,
): TabsBySession {
  const current = state[key] ?? EMPTY_SESSION_TABS;
  const next = normalize(updater(current));
  if (state[key] && sameSession(current, next)) return state;
  const { [key]: _previous, ...rest } = state;
  return { ...rest, [key]: next };
}

export function withoutSession(state: TabsBySession, sessionId: string): TabsBySession {
  if (!state[sessionId]) return state;
  const { [sessionId]: _drop, ...rest } = state;
  return rest;
}

/** Move the new-conversation list onto the session its first turn created. */
export function adoptDraftSession(state: TabsBySession, sessionId: string): TabsBySession {
  const draft = state[DRAFT_SESSION_KEY];
  if (!draft || draft.tabs.length === 0 || state[sessionId]) return state;
  const { [DRAFT_SESSION_KEY]: _drop, ...rest } = state;
  return { ...rest, [sessionId]: draft };
}

export function findSessionOf(state: TabsBySession, terminalId: string): string | null {
  for (const [key, session] of Object.entries(state)) {
    if (session.tabs.some((tab) => tab.id === terminalId)) return key;
  }
  return null;
}

/** Drop one terminal from whichever conversation owns it. */
export function withoutTab(state: TabsBySession, terminalId: string): TabsBySession {
  let changed = false;
  const next: TabsBySession = {};
  for (const [key, session] of Object.entries(state)) {
    const index = session.tabs.findIndex((tab) => tab.id === terminalId);
    if (index < 0) {
      next[key] = session;
      continue;
    }
    changed = true;
    const removed = session.tabs[index]!;
    const tabs = session.tabs.filter((tab) => tab.id !== terminalId);
    const activeIds = { ...session.activeIds };
    if (activeIds[removed.panel] === terminalId) {
      const before = session.tabs.filter((tab) => tab.panel === removed.panel);
      const panelIndex = before.findIndex((tab) => tab.id === terminalId);
      const remaining = before.filter((tab) => tab.id !== terminalId);
      activeIds[removed.panel] = remaining[Math.min(panelIndex, remaining.length - 1)]?.id ?? null;
    }
    next[key] = { tabs, activeIds };
  }
  return changed ? next : state;
}

/**
 * A phone has no bottom panel. Move any tabs created there (a layout restored
 * from the desktop shell, or a window rotated into the phone shell) into the
 * workbench so they stay reachable.
 */
export function moveTabsToPanel(state: TabsBySession, key: string, to: TerminalPanel): TabsBySession {
  const session = state[key];
  if (!session || !session.tabs.some((tab) => tab.panel !== to)) return state;
  const tabs = session.tabs.map((tab) => ({ ...tab, panel: to }));
  const activeId =
    session.activeIds[to] ??
    (to === 'right' ? session.activeIds.bottom : session.activeIds.right) ??
    tabs[0]?.id ??
    null;
  const activeIds = emptyActiveIds();
  activeIds[to] = activeId;
  return { ...state, [key]: { tabs, activeIds } };
}

/** The old global list belongs to the conversation this window is showing. */
export function legacyTabs(value: unknown): SessionTabs | null {
  const session = parseSessionTabs(value);
  return session && session.tabs.length > 0 ? session : null;
}
