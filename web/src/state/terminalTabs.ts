import { useEffect, useState } from 'react';
import { browserSessionStorage, readJson, removeKey } from './viewStorage';
import {
  EMPTY_SESSION_TABS,
  LEGACY_KEY,
  adoptDraftSession,
  findSessionOf,
  legacyTabs,
  moveTabsToPanel,
  pruneSessions,
  readLive,
  withoutSession,
  withoutTab,
  withSession,
  writeLive,
  type SessionTabs,
  type TabsBySession,
  type TerminalPanel,
  type TerminalTab,
} from './terminalTabsCore';

export {
  DRAFT_SESSION_KEY,
  EMPTY_SESSION_TABS,
  MAX_TABS_PER_SESSION,
  activeTabOfPanel,
  findSessionOf,
  newTerminalId,
  selectedTabOfPanel,
  tabsOfPanel,
  type SessionTabs,
  type TerminalPanel,
  type TerminalTab,
} from './terminalTabsCore';

/**
 * The conversation's terminal tabs, shared by every host that shows one.
 *
 * A module-level store (not panel state) because several places act on it:
 * the window-level terminal engine owns the socket, both panel surfaces render
 * tabs, and `App` adopts a new conversation's tabs when its first turn creates
 * a session. It also lets the panels unmount for Settings without losing which
 * conversations had terminals.
 *
 * The list is live view state only (`sessionStorage`): a reload keeps it, while
 * a new window or an app restart starts empty, matching the panels themselves.
 */
let snapshot: TabsBySession = pruneSessions(readLive(browserSessionStorage()));

const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function commit(next: TabsBySession): void {
  snapshot = pruneSessions(next);
  writeLive(browserSessionStorage(), snapshot);
  emit();
}

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getTabsSnapshot(): TabsBySession {
  return snapshot;
}

export function sessionTabs(key: string): SessionTabs {
  return snapshot[key] ?? EMPTY_SESSION_TABS;
}

export function useSessionTabs(key: string): SessionTabs {
  const [state, setState] = useState(getTabsSnapshot);
  useEffect(() => {
    const unsubscribe = subscribe(() => setState(getTabsSnapshot()));
    setState(getTabsSnapshot());
    return unsubscribe;
  }, []);
  return state[key] ?? EMPTY_SESSION_TABS;
}

export function updateSessionTabs(key: string, updater: (current: SessionTabs) => SessionTabs): void {
  const next = withSession(snapshot, key, updater);
  if (next !== snapshot) commit(next);
}

/** Add or refresh a tab the server just confirmed. */
export function ensureTerminalTab(key: string, tab: TerminalTab): void {
  updateSessionTabs(key, (current) => {
    if (current.tabs.some((item) => item.id === tab.id)) {
      return {
        ...current,
        tabs: current.tabs.map((item) =>
          item.id === tab.id ? { ...item, title: tab.title, cwd: tab.cwd, panel: tab.panel } : item,
        ),
      };
    }
    // A tab confirmed by the server was added optimistically by the create;
    // only a list restored without its create can arrive here. Leave the
    // panel's selection alone: a right panel showing files must not jump to
    // a terminal just because its shell reconnected.
    return { ...current, tabs: [...current.tabs, tab] };
  });
}

export function removeTerminalTab(terminalId: string): void {
  const key = findSessionOf(snapshot, terminalId);
  if (!key) return;
  commit(withoutTab(snapshot, terminalId));
}

export function setActiveTerminal(key: string, panel: TerminalPanel, terminalId: string | null): void {
  updateSessionTabs(key, (current) => ({
    ...current,
    activeIds: { ...current.activeIds, [panel]: terminalId },
  }));
}

/**
 * The conversation is gone, so its tabs are too. Returns the shell ids the
 * caller must terminate: a tab is the only way back to its shell, and a
 * deleted conversation must not leave `pnpm dev` running for the idle timeout.
 */
export function forgetSessionTabs(sessionId: string): string[] {
  const session = snapshot[sessionId];
  if (!session) return [];
  commit(withoutSession(snapshot, sessionId));
  return session.tabs.map((tab) => tab.id);
}

/** The first turn turned this window's new conversation into a real session. */
export function adoptDraftTerminals(sessionId: string): void {
  const next = adoptDraftSession(snapshot, sessionId);
  if (next === snapshot) return;
  commit(next);
}

/** The phone shell has only the workbench; keep its terminal tabs reachable. */
export function moveSessionTabsToPanel(sessionId: string, panel: TerminalPanel): void {
  const next = moveTabsToPanel(snapshot, sessionId, panel);
  if (next === snapshot) return;
  commit(next);
}

/**
 * The pre-per-session build kept one list for the whole window. Move it onto
 * the conversation this window is showing, once.
 */
export function migrateLegacyTabs(sessionKey: string): void {
  const storage = browserSessionStorage();
  const raw = readJson<unknown>(storage, LEGACY_KEY);
  if (raw === null) return;
  removeKey(storage, LEGACY_KEY);
  if (snapshot[sessionKey]) return;
  const legacy = legacyTabs(raw);
  if (!legacy) return;
  commit({ ...snapshot, [sessionKey]: legacy });
}
