import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { TerminalInfo, TermServerMsg } from '@hermit/protocol';
import {
  MAX_TABS_PER_SESSION,
  activeTabOfPanel,
  ensureTerminalTab,
  getTabsSnapshot,
  migrateLegacyTabs,
  newTerminalId,
  removeTerminalTab,
  selectedTabOfPanel,
  sessionTabs,
  setActiveTerminal,
  tabsOfPanel,
  updateSessionTabs,
  type TerminalPanel,
  type TerminalTab,
} from '../../state/terminalTabs';
import { disposeTerminal, fitTerminal, resetTerminal, writeTerminal } from './xtermPoolCore';
import { useTerminalSocket, type TerminalSocketStatus } from './useTerminalSocket';
import { t } from '@lingui/core/macro';
import { errorText } from '../../i18n/server-errors';
import type { ToastNotify } from '../ui/Toast';

/**
 * Tabs this window closed whose shell the server has not confirmed gone.
 * Closing is a terminate, but a create may still be in flight (a slow or
 * reconnecting socket); without the tombstone its late `terminal_created`
 * would bring the tab back and leave the shell running.
 */
const CLOSED_KEY = 'hermit.term.closed';
/** Bounds the tombstone list; a person cannot close anywhere near this many. */
const MAX_CLOSED = 50;

function loadClosed(): Set<string> {
  try {
    const raw = sessionStorage.getItem(CLOSED_KEY);
    const list = raw ? (JSON.parse(raw) as unknown) : [];
    return new Set(Array.isArray(list) ? list.filter((id): id is string => typeof id === 'string') : []);
  } catch {
    return new Set();
  }
}

function saveClosed(ids: Set<string>): void {
  try {
    sessionStorage.setItem(CLOSED_KEY, JSON.stringify([...ids].slice(-MAX_CLOSED)));
  } catch {
    /* ignore */
  }
}

interface EngineContextValue {
  status: TerminalSocketStatus;
  connected: boolean;
  /**
   * Bumped whenever a new socket session starts. A mounted xterm must ask for
   * its shell again after a reconnect, because it missed the output the server
   * kept in its buffer.
   */
  epoch: number;
  running: Record<string, boolean>;
  present: Record<string, boolean>;
  /** Add another tab to this panel. The panel itself is opened by the caller. */
  createTab: (panel: TerminalPanel) => void;
  /** Activate a panel's last tab, or create its first. */
  openTab: (panel: TerminalPanel) => void;
  selectTab: (terminalId: string) => void;
  /** Ask for the shell behind a tab that just became visible. */
  activate: (terminalId: string) => void;
  /** Close the tab and terminate its shell. */
  closeTab: (terminalId: string) => void;
  restart: (terminalId: string) => void;
  input: (terminalId: string, data: string) => void;
  resize: (terminalId: string, cols: number, rows: number) => void;
}

const TerminalEngineContext = createContext<EngineContextValue | null>(null);

export function useTerminalEngine(): EngineContextValue {
  const value = useContext(TerminalEngineContext);
  if (!value) throw new Error('useTerminalEngine must be used inside TerminalEngineProvider');
  return value;
}

interface ProviderProps {
  /** Conversation whose tabs this window is showing. */
  sessionKey: string;
  cwd: string | null;
  onToast: ToastNotify;
  /** The phone shell connects only when its workbench can actually show one. */
  terminalSocketEnabled?: boolean;
  children: ReactNode;
}

/**
 * One terminal engine per window.
 *
 * The socket, server reconciliation and shell lifecycle are window-scoped, not
 * panel-scoped: two panels may each show a terminal, and the same terminal id
 * must never be mounted twice. The engine therefore sits above both surfaces
 * and only the engine talks to `/ws/term`; `TerminalPane` is a view over it.
 */
export function TerminalEngineProvider({
  sessionKey,
  cwd,
  onToast,
  terminalSocketEnabled = true,
  children,
}: ProviderProps) {
  const keyRef = useRef(sessionKey);
  const cwdRef = useRef(cwd);
  const toastRef = useRef(onToast);
  keyRef.current = sessionKey;
  cwdRef.current = cwd;
  toastRef.current = onToast;

  const [epoch, setEpoch] = useState(0);
  const [present, setPresent] = useState<Record<string, boolean>>({});
  const presentRef = useRef(new Set<string>());
  const [running, setRunning] = useState<Record<string, boolean>>({});
  /** In-flight creates: terminal id → the conversation and panel that asked. */
  const creatingRef = useRef(new Map<string, { key: string; panel: TerminalPanel }>());
  const closedRef = useRef(loadClosed());

  const setTabRunning = useCallback((id: string, value: boolean) => {
    setRunning((current) => (current[id] === value ? current : { ...current, [id]: value }));
  }, []);

  const forgetClosed = useCallback((id: string) => {
    if (closedRef.current.delete(id)) saveClosed(closedRef.current);
  }, []);

  const markClosed = useCallback((id: string) => {
    closedRef.current.add(id);
    saveClosed(closedRef.current);
  }, []);

  const markPresent = useCallback((id: string, value: boolean) => {
    if (value) presentRef.current.add(id);
    else presentRef.current.delete(id);
    setPresent((current) => {
      if (Boolean(current[id]) === value) return current;
      const next = { ...current };
      if (value) next[id] = true;
      else delete next[id];
      return next;
    });
  }, []);

  const findTab = useCallback((id: string): { key: string; tab: TerminalTab } | null => {
    for (const [key, session] of Object.entries(getTabsSnapshot())) {
      const tab = session.tabs.find((item) => item.id === id);
      if (tab) return { key, tab };
    }
    return null;
  }, []);

  const { connected, status, send } = useTerminalSocket((message) => {
    handleMessage(message);
  }, terminalSocketEnabled);

  const createTerminal = useCallback(
    (id: string, key: string, panel: TerminalPanel, terminalCwd: string, title: string) => {
      if (creatingRef.current.has(id)) return;
      creatingRef.current.set(id, { key, panel });
      forgetClosed(id);
      // The tab is the user's workspace: it exists before the shell does, so a
      // dropped connection cannot lose what they asked for.
      updateSessionTabs(key, (current) => {
        const tabs = current.tabs.some((tab) => tab.id === id)
          ? current.tabs.map((tab) => (tab.id === id ? { ...tab, title, cwd: terminalCwd, panel } : tab))
          : [...current.tabs, { id, title, cwd: terminalCwd, panel }];
        return {
          tabs,
          activeIds: { ...current.activeIds, [panel]: id },
        };
      });
      // A failed send leaves the create marked; `hello` clears the marks and
      // reconcile asks again, so this cannot spin.
      send({
        type: 'terminal_create',
        terminalId: id,
        cwd: terminalCwd,
        cols: 90,
        rows: 24,
        title,
      });
    },
    [forgetClosed, send],
  );

  const createTab = useCallback(
    (panel: TerminalPanel) => {
      const key = keyRef.current;
      const tabs = sessionTabs(key).tabs;
      if (tabs.length >= MAX_TABS_PER_SESSION) {
        // The store would drop the oldest tab without terminating its shell, so
        // refuse the add instead of leaving an invisible process behind.
        toastRef.current(t`每个会话最多 ${MAX_TABS_PER_SESSION} 个终端`, { tone: 'error' });
        return;
      }
      const id = newTerminalId();
      const index = tabs.filter((tab) => tab.panel === panel).length + 1;
      createTerminal(id, key, panel, cwdRef.current ?? '', t`终端 ${index}`);
    },
    [createTerminal],
  );

  const openTab = useCallback(
    (panel: TerminalPanel) => {
      const key = keyRef.current;
      const session = sessionTabs(key);
      const existing =
        panel === 'right'
          ? (selectedTabOfPanel(session, panel) ?? tabsOfPanel(session, panel).slice(-1)[0] ?? null)
          : activeTabOfPanel(session, panel);
      if (existing) {
        setActiveTerminal(key, panel, existing.id);
        return;
      }
      createTab(panel);
    },
    [createTab],
  );

  const selectTab = useCallback(
    (terminalId: string) => {
      const found = findTab(terminalId);
      if (!found) return;
      setActiveTerminal(found.key, found.tab.panel, terminalId);
    },
    [findTab],
  );

  const activate = useCallback(
    (terminalId: string) => {
      if (closedRef.current.has(terminalId)) {
        send({ type: 'terminal_terminate', terminalId });
        return;
      }
      const found = findTab(terminalId);
      if (!found) return;
      if (presentRef.current.has(terminalId)) {
        // Attaching replays the server's cumulative buffer, which is also how a
        // remounted xterm recovers output it missed while it had no host.
        send({ type: 'terminal_attach', terminalId });
        return;
      }
      if (creatingRef.current.has(terminalId)) return;
      createTerminal(terminalId, found.key, found.tab.panel, found.tab.cwd, found.tab.title);
    },
    [createTerminal, findTab, send],
  );

  const closeTab = useCallback(
    (terminalId: string) => {
      // Closing a tab terminates its shell. The tab leaves the conversation at
      // once; the tombstone finishes the job if the terminate is lost or the
      // create is still in flight.
      const found = findTab(terminalId);
      markClosed(terminalId);
      send({ type: 'terminal_terminate', terminalId });
      creatingRef.current.delete(terminalId);
      disposeTerminal(terminalId);
      setRunning((current) => {
        if (!(terminalId in current)) return current;
        const next = { ...current };
        delete next[terminalId];
        return next;
      });
      if (found) removeTerminalTab(terminalId);
    },
    [findTab, markClosed, send],
  );

  const restart = useCallback(
    (terminalId: string) => {
      // Restart at the size the xterm is actually showing; the old 90x24
      // default made the new PTY disagree with the view.
      const size = fitTerminal(terminalId);
      send({
        type: 'terminal_restart',
        terminalId,
        cols: size?.cols ?? 90,
        rows: size?.rows ?? 24,
      });
    },
    [send],
  );

  const input = useCallback(
    (terminalId: string, data: string) => {
      send({ type: 'terminal_input', terminalId, data });
    },
    [send],
  );

  const resize = useCallback(
    (terminalId: string, cols: number, rows: number) => {
      send({ type: 'terminal_resize', terminalId, cols, rows });
    },
    [send],
  );

  const ensureTab = useCallback(
    (key: string, info: TerminalInfo, panel: TerminalPanel) => {
      ensureTerminalTab(key, {
        id: info.terminalId,
        title: info.title || t`终端`,
        cwd: info.cwd,
        panel,
      });
      setTabRunning(info.terminalId, info.running);
      markPresent(info.terminalId, true);
    },
    [markPresent, setTabRunning],
  );

  /**
   * The server's list is per window, not per conversation. It tells us which
   * shells exist and keeps restored tabs alive; the mounted view asks for its
   * own shell when it becomes visible, so a panel that is off screen never
   * creates or attaches one.
   */
  const reconcile = useCallback(
    (list: TerminalInfo[]) => {
      const byId = new Map(list.map((item) => [item.terminalId, item]));
      presentRef.current = new Set(byId.keys());
      setPresent(Object.fromEntries([...byId.keys()].map((id) => [id, true])));
      // A tombstoned id the server no longer has is settled: the terminate
      // landed while we were disconnected, and there is nothing to replay.
      for (const id of [...closedRef.current]) {
        if (!byId.has(id)) closedRef.current.delete(id);
      }
      saveClosed(closedRef.current);
      const key = keyRef.current;
      for (const tab of sessionTabs(key).tabs) {
        const info = byId.get(tab.id);
        if (!info) continue;
        if (closedRef.current.has(tab.id)) {
          // The close raced a reconnect; finish what the user asked for.
          send({ type: 'terminal_terminate', terminalId: tab.id });
          continue;
        }
        ensureTab(key, info, tab.panel);
      }
    },
    [ensureTab, send],
  );

  const handleMessage = useCallback(
    (message: TermServerMsg) => {
      switch (message.type) {
        case 'hello':
          // A new connection has no in-flight creates from the old one; keeping
          // them would leave a dead tab forever. A close sent while disconnected
          // never reached the server.
          creatingRef.current.clear();
          for (const id of closedRef.current) {
            send({ type: 'terminal_terminate', terminalId: id });
          }
          reconcile(message.terminals);
          // Mounted views hydrate again: output may have happened while the
          // socket was down. Bumping after reconcile means the next render
          // already knows which shells exist.
          setEpoch((current) => current + 1);
          return;
        case 'terminal_list':
          reconcile(message.terminals);
          return;
        case 'terminal_created': {
          const id = message.terminal.terminalId;
          const asked = creatingRef.current.get(id);
          creatingRef.current.delete(id);
          if (closedRef.current.has(id)) {
            // The user closed the tab while this create was in flight; the
            // shell must not outlive the tab that asked for it.
            send({ type: 'terminal_terminate', terminalId: id });
            return;
          }
          const found = findTab(id);
          ensureTab(
            found?.key ?? asked?.key ?? keyRef.current,
            message.terminal,
            found?.tab.panel ?? asked?.panel ?? 'bottom',
          );
          return;
        }
        case 'terminal_attached': {
          const id = message.terminal.terminalId;
          const asked = creatingRef.current.get(id);
          // A create that lost a race is answered with attach, not created;
          // clearing here keeps a later reconcile able to recreate it.
          creatingRef.current.delete(id);
          if (closedRef.current.has(id)) {
            send({ type: 'terminal_terminate', terminalId: id });
            return;
          }
          const found = findTab(id);
          ensureTab(
            found?.key ?? asked?.key ?? keyRef.current,
            message.terminal,
            found?.tab.panel ?? asked?.panel ?? 'bottom',
          );
          // Replace the view with the server's cumulative buffer instead of
          // stacking a second copy of the same output.
          resetTerminal(id);
          if (message.data) writeTerminal(id, message.data);
          // The PTY may have kept the size from before the reconnect while the
          // view mounted at a new one; tell it the size it is actually shown at.
          const size = fitTerminal(id);
          if (size) {
            send({ type: 'terminal_resize', terminalId: id, cols: size.cols, rows: size.rows });
          }
          return;
        }
        case 'terminal_data':
          writeTerminal(message.terminalId, message.data);
          return;
        case 'terminal_exit':
          writeTerminal(
            message.terminalId,
            t`\r\n\x1b[90m[进程已退出${
              message.exitCode !== null && message.exitCode !== undefined ? t`，退出码 ${message.exitCode}` : ''
            }]\x1b[0m\r\n`,
          );
          setTabRunning(message.terminalId, false);
          return;
        case 'terminal_removed': {
          const id = message.terminalId;
          creatingRef.current.delete(id);
          forgetClosed(id);
          markPresent(id, false);
          disposeTerminal(id);
          setRunning((current) => {
            if (!(id in current)) return current;
            const next = { ...current };
            delete next[id];
            return next;
          });
          removeTerminalTab(id);
          return;
        }
        case 'error': {
          const id = message.requestId;
          // `creatingRef` marks the one create in flight for an id, and the
          // socket is FIFO: the first error naming it is the create's own
          // answer. A create failure is final for that id, so the optimistic
          // tab can never attach — drop it instead of leaving a dead tab.
          const asked = id ? creatingRef.current.get(id) : undefined;
          if (id && asked) {
            creatingRef.current.delete(id);
            forgetClosed(id);
            disposeTerminal(id);
            removeTerminalTab(id);
          }
          toastRef.current(errorText(message.code, message.message, message.detail), { tone: 'error' });
          return;
        }
        default:
          return;
      }
    },
    [ensureTab, findTab, forgetClosed, markPresent, reconcile, send, setTabRunning],
  );

  // A lost connection takes any pending create with it: the response will
  // never arrive, and the id would stay blocked in `creatingRef`.
  useEffect(() => {
    if (connected) return;
    creatingRef.current.clear();
    presentRef.current.clear();
    setPresent({});
  }, [connected]);

  // The socket outlives this component, so a remount does not get a fresh
  // `hello`. Ask for this window's list and re-attach on every connection.
  useEffect(() => {
    if (!connected) return;
    send({ type: 'terminal_list' });
  }, [connected, send]);

  // A conversation switch disposes the xterms of the one left behind, so the
  // new view must ask for its buffers again even though the socket never
  // detached from those shells. `terminal_list` gives us the server's view.
  useEffect(() => {
    migrateLegacyTabs(sessionKey);
    if (!connected) return;
    send({ type: 'terminal_list' });
  }, [connected, send, sessionKey]);

  // Menu actions live in `App`, outside this provider's subtree. They call the
  // module-level request function, which this registration answers.
  useEffect(() => {
    registerTerminalOpen(openTab);
    return () => registerTerminalOpen(null);
  }, [openTab]);

  const value: EngineContextValue = {
    status,
    connected,
    epoch,
    running,
    present,
    createTab,
    openTab,
    selectTab,
    activate,
    closeTab,
    restart,
    input,
    resize,
  };

  return <TerminalEngineContext.Provider value={value}>{children}</TerminalEngineContext.Provider>;
}

type OpenTerminal = (panel: TerminalPanel) => void;

let openTerminal: OpenTerminal | null = null;
const queuedPanels = new Set<TerminalPanel>();

/**
 * Ask the window's engine to open a terminal tab. The caller opens the panel
 * itself (the engine does not own layout); this only makes sure the panel has a
 * tab to show.
 */
export function requestTerminalTab(panel: TerminalPanel): void {
  if (openTerminal) {
    openTerminal(panel);
    return;
  }
  queuedPanels.add(panel);
}

/**
 * Registered by the provider, so a request made before it mounted (or while a
 * full-page destination unmounted it) is not lost. A module-level slot matches
 * the one-engine-per-window model and keeps `App`'s layout callbacks
 * independent of the provider's subtree.
 */
function registerTerminalOpen(open: OpenTerminal | null): void {
  openTerminal = open;
  if (!open || queuedPanels.size === 0) return;
  const panels = [...queuedPanels];
  queuedPanels.clear();
  for (const panel of panels) open(panel);
}
