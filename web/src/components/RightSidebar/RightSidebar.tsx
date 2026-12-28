import { lazy, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ReactNode } from 'react';
import { useRightSidebar } from '../../state/layout';
import type { RsbTabKind } from '../../state/layout';
import {
  DRAFT_SESSION_KEY,
  selectedTabOfPanel,
  setActiveTerminal,
  tabsOfPanel,
  useSessionTabs,
} from '../../state/terminalTabs';
import { useOverlayBack } from '../../utils/overlayBack';
import { useShortcutLabel } from '../../shortcuts/useShortcut';
import type { ShortcutId } from '../../shortcuts/registry';
import type {
  AgentBackend,
  AgentBackendInfo,
  BackgroundTaskInfo,
  SubagentInfo,
  ThemeFamily,
  TurnInfo,
} from '@hermit/protocol';
import type { ResolvedTheme } from '../../theme/appearance';
import type { ToastNotify } from '../ui/Toast';
import { supportsFeature } from '../../utils/backend';
import {
  EllipsisIcon,
  FileDiffIcon,
  FileIcon,
  FoldersIcon,
  MaximizeIcon,
  MinimizeIcon,
  PanelRightIcon,
  PlusIcon,
  SideChatIcon,
  SquareActivityIcon,
  SquareTerminalIcon,
  XIcon,
} from '../Icons';
import { Kbd } from '../ui/Kbd';
import { LazyBoundary } from '../ui/LazyBoundary';
import { TabLabel } from '../ui/TabLabel';
import { Tip } from '../ui/Tooltip';
import { PopoverLayer } from '../ui/PopoverLayer';
import { isInsideFloatingLayer } from '../ui/floatingLayers';
import { useRevealActiveTab } from '../../utils/tabStrip';
import { TitlebarPanelSlot } from '../layout/titlebarSlots';
import { TipGroup, TipItem } from '../ui/TooltipGroup';
import { useTerminalEngine } from '../terminal/TerminalEngine';
import { ChangesTab } from './ChangesTab';
import { TasksTab } from './TasksTab';
import { SideChatTab } from './SideChatTab';
import type { SideChatState } from './SideChatTab';
import { FilesTab } from './FilesTab';
import { t } from '@lingui/core/macro';
import { i18n } from '../../i18n/core';

/**
 * The workbench is part of the desktop shell, but its terminal surface is not:
 * xterm only arrives when a terminal tab is actually active (~80 KB gzipped).
 */
const TerminalPane = lazy(() =>
  import('../terminal/TerminalPane').then((module) => ({
    default: module.TerminalPane,
  })),
);

interface TabBarProps {
  tabs: { id: string; kind: string; title: string }[];
  activeId: string | null;
  maximized: boolean;
  /** The phone sheet owns a nav bar above this strip; its close button replaces
      the desktop maximize/collapse pair. */
  phone?: boolean;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onNew: (anchor: HTMLElement) => void;
  onToggleMaximize: () => void;
  onClosePanel: () => void;
}

const TOOL_ICONS: Record<string, ReactNode> = {
  files: <FoldersIcon size={13} />,
  changes: <FileDiffIcon size={13} />,
  tasks: <SquareActivityIcon size={13} />,
  sidechat: <SideChatIcon size={13} />,
  terminal: <SquareTerminalIcon size={13} />,
};

function TabBar({
  tabs,
  activeId,
  maximized,
  phone = false,
  onSelect,
  onClose,
  onNew,
  onToggleMaximize,
  onClosePanel,
}: TabBarProps) {
  const stripRef = useRef<HTMLDivElement | null>(null);
  const maximizeShortcut = useShortcutLabel('toggle-right-maximize');
  const rightShortcut = useShortcutLabel('toggle-right');

  // A tab created past the right edge would stay clipped, and titles that grow
  // the strip can push the active one out later. Keep the active pill in view:
  // the strip scrolls, pushing the earlier tabs left.
  useRevealActiveTab(stripRef, activeId, tabs.length);

  return (
    <div className={`rsb-tabbar${phone ? ' is-phone' : ''}`}>
      {maximized && <span className="panel-bar-divider" aria-hidden />}
      <div className="rsb-tabs hm-scroll-hidden" ref={stripRef}>
        {tabs.map((tab) => (
          <div
            key={tab.id}
            className={`hm-tab rsb-tab ${activeId === tab.id ? 'active' : ''}`}
            role="tab"
            aria-selected={activeId === tab.id}
            tabIndex={0}
            onClick={() => onSelect(tab.id)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') onSelect(tab.id);
            }}
          >
            <span className="hm-tab-icon">{TOOL_ICONS[tab.kind] ?? <FileIcon size={13} />}</span>
            <TabLabel>{tab.title}</TabLabel>
            <button
              className="hm-tab-close"
              onClick={(event) => {
                event.stopPropagation();
                onClose(tab.id);
              }}
              aria-label={t`关闭标签页`}
            >
              <XIcon size={10} />
            </button>
          </div>
        ))}
      </div>
      {/* With no tabs the strip is empty and the panel shows its tool list,
          which already offers every way in; a "+" beside nothing only reads as
          a stray control. */}
      {tabs.length > 0 && (
        <Tip text={t`新建标签页`} side="bottom">
          <button
            className="btn-icon rsb-new"
            onClick={(event) => onNew(event.currentTarget)}
            aria-label={t`新建标签页`}
          >
            <PlusIcon size={14} />
          </button>
        </Tip>
      )}
      {/* The two trailing controls stay pinned to the right edge as one group.
          The auto margin lives here, not on the maximize button, because that
          button is hidden on narrow layouts — and its disappearance used to
          leave the collapse control trailing the "+" instead of the edge.
          A phone has its own single collapse control in the nav bar. */}
      {!phone && (
        <div className="rsb-actions">
          <TipGroup>
            {/* Maximized, the bar is the window's title bar: one control, and it
                puts the workbench back the way it was. Closing it while it owns
                the whole window would leave nothing to close back to. */}
            {maximized ? (
              <TipItem
                text={
                  maximizeShortcut ? (
                    <>
                      {t`退出全屏`} <Kbd>{maximizeShortcut}</Kbd>
                    </>
                  ) : (
                    t`退出全屏`
                  )
                }
                side="bottom"
              >
                <button
                  className="btn-icon rsb-maximize"
                  onClick={onToggleMaximize}
                  aria-label={t`退出全屏`}
                  aria-pressed
                >
                  <MinimizeIcon size={15} />
                </button>
              </TipItem>
            ) : (
              <>
                <TipItem
                  text={
                    maximizeShortcut ? (
                      <>
                        {t`全屏`} <Kbd>{maximizeShortcut}</Kbd>
                      </>
                    ) : (
                      t`全屏`
                    )
                  }
                  side="bottom"
                >
                  <button
                    className="btn-icon rsb-maximize"
                    onClick={onToggleMaximize}
                    aria-label={t`全屏`}
                    aria-pressed={false}
                  >
                    <MaximizeIcon size={15} />
                  </button>
                </TipItem>
                <TipItem
                  text={
                    rightShortcut ? (
                      <>
                        {t`收起辅助侧栏`} <Kbd>{rightShortcut}</Kbd>
                      </>
                    ) : (
                      t`收起辅助侧栏`
                    )
                  }
                  side="bottom"
                >
                  <button className="btn-icon rsb-panel-toggle" onClick={onClosePanel} aria-label={t`收起辅助侧栏`}>
                    <PanelRightIcon size={17} />
                  </button>
                </TipItem>
              </>
            )}
          </TipGroup>
        </div>
      )}
    </div>
  );
}

type ToolEntry = {
  id: string;
  /** Tab kind; absent for actions such as the bottom terminal. */
  kind?: RsbTabKind;
  title: string;
  icon: ReactNode;
  shortcut?: ShortcutId;
};

/**
 * The one ordered tool list. The empty state and the "+" menu both render it,
 * so their order and shortcut labels cannot drift apart.
 */
function buildToolEntries(): ToolEntry[] {
  return [
    {
      id: 'changes',
      kind: 'changes',
      title: t`变更`,
      icon: <FileDiffIcon size={18} />,
      shortcut: 'open-changes',
    },
    {
      id: 'terminal',
      title: t`终端`,
      icon: <SquareTerminalIcon size={18} />,
      shortcut: 'open-terminal',
    },
    {
      id: 'files',
      kind: 'files',
      title: t`文件`,
      icon: <FoldersIcon size={18} />,
      shortcut: 'open-files',
    },
    {
      id: 'tasks',
      kind: 'tasks',
      title: t`后台任务`,
      icon: <SquareActivityIcon size={18} />,
      shortcut: 'open-tasks',
    },
  ];
}

let TOOL_ENTRIES = buildToolEntries();
i18n.on('change', () => {
  TOOL_ENTRIES = buildToolEntries();
});

function ToolRow({
  name,
  title,
  icon,
  shortcut,
  disabled,
  onClick,
}: {
  name: string;
  title: string;
  icon: ReactNode;
  shortcut?: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <Tip text={disabled ? t`先选择一个项目` : undefined}>
      <button className="rsb-tool-card" data-tool={name} onClick={onClick} disabled={disabled}>
        <span className="rsb-tool-icon">{icon}</span>
        <span className="rsb-tool-title">{title}</span>
        {shortcut && <Kbd className="rsb-tool-kbd">{shortcut}</Kbd>}
      </button>
    </Tip>
  );
}

/**
 * The terminal row has two entries in one hover surface: the card opens a
 * workbench terminal tab, while the trailing menu opens the bottom panel. The
 * extra button is desktop-only; a phone has no bottom terminal.
 */
function TerminalToolRow({
  title,
  icon,
  shortcut,
  bottomShortcut,
  phone,
  onClick,
  onOpenBottom,
}: {
  title: string;
  icon: ReactNode;
  shortcut?: string;
  bottomShortcut: string;
  phone: boolean;
  onClick: () => void;
  onOpenBottom: () => void;
}) {
  const [menu, setMenu] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const moreRef = useRef<HTMLButtonElement | null>(null);
  useOverlayBack(menu, () => setMenu(false));

  useEffect(() => {
    if (!menu) return;
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (moreRef.current?.contains(target) || isInsideFloatingLayer(target)) return;
      setMenu(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenu(false);
    };
    const onScroll = () => setMenu(false);
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onScroll);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onScroll);
    };
  }, [menu]);

  return (
    <div className="rsb-tool-row">
      <button className="rsb-tool-card" data-tool="terminal" onClick={onClick}>
        <span className="rsb-tool-icon">{icon}</span>
        <span className="rsb-tool-title">{title}</span>
        {shortcut && <Kbd className="rsb-tool-kbd">{shortcut}</Kbd>}
      </button>
      {!phone && (
        <button
          ref={moreRef}
          className="btn-icon rsb-tool-more"
          aria-label={t`终端选项`}
          aria-haspopup="menu"
          aria-expanded={menu}
          onClick={() => setMenu((open) => !open)}
        >
          <EllipsisIcon size={16} />
        </button>
      )}
      {menu && (
        <PopoverLayer
          anchor={moreRef.current}
          placement="bottom-end"
          maxWidth={320}
          maxHeight={430}
          phonePlacement="floating"
          className="ctx-menu is-compact rsb-terminal-menu"
          role="menu"
          aria-label={t`终端选项`}
          panelRef={menuRef}
        >
          <button
            role="menuitem"
            onClick={() => {
              setMenu(false);
              onOpenBottom();
            }}
          >
            <SquareTerminalIcon size={14} />
            <span className="ctx-menu-label">{t`打开底部终端`}</span>
            <span className="ctx-menu-shortcut">{bottomShortcut}</span>
          </button>
        </PopoverLayer>
      )}
    </div>
  );
}

function EmptyState({
  onOpen,
  onOpenTerminal,
  onOpenBottomTerminal,
  hasProject,
  shortcuts,
  bottomShortcut,
  phone,
}: {
  onOpen: (kind: RsbTabKind) => void;
  onOpenTerminal: () => void;
  onOpenBottomTerminal: () => void;
  hasProject: boolean;
  /** Shortcut labels keyed by tool entry id. */
  shortcuts: Record<string, string>;
  bottomShortcut: string;
  phone: boolean;
}) {
  return (
    <div className="rsb-empty hm-scroll-auto">
      <div className="rsb-empty-title">{t`工具`}</div>
      <div className="rsb-tool-list">
        {TOOL_ENTRIES.map((entry) =>
          entry.id === 'terminal' ? (
            <TerminalToolRow
              key={entry.id}
              title={entry.title}
              icon={entry.icon}
              shortcut={shortcuts[entry.id]}
              bottomShortcut={bottomShortcut}
              phone={phone}
              onClick={onOpenTerminal}
              onOpenBottom={onOpenBottomTerminal}
            />
          ) : (
            <ToolRow
              key={entry.id}
              name={entry.id}
              title={entry.title}
              icon={entry.icon}
              shortcut={entry.shortcut ? shortcuts[entry.id] : undefined}
              disabled={!hasProject && (entry.kind === 'files' || entry.kind === 'changes')}
              onClick={() => (entry.kind ? onOpen(entry.kind) : onOpenTerminal())}
            />
          ),
        )}
      </div>
    </div>
  );
}

interface RightSidebarProps {
  tabSetKey: string;
  cwd: string | null;
  sessionId: string | null;
  /** The runtimes this server declared; the side-question tab follows it. */
  backends: readonly AgentBackendInfo[] | null;
  /** The runtime that owns the session on screen. */
  backend: AgentBackend | null;
  /** The transcript's turns, for the changes tab's per-turn review. */
  turns: TurnInfo[];
  /** The turns above belong to the current session and have finished loading. */
  turnsLoaded: boolean;
  agentVersion: number;
  /** The session's agents, fetched by the app so the chat can share the list. */
  agents: SubagentInfo[];
  agentsLoading: boolean;
  /** The transcript's internal-events switch; subagent rows follow it too. */
  showInternalEvents: boolean;
  sideChat: SideChatState | null;
  onAskSide: (text: string) => boolean;
  /** Tasks of the session on screen, live and settled alike. */
  tasks: BackgroundTaskInfo[];
  /** Those tasks are the last known inventory; the runtime could not be asked. */
  tasksStale?: boolean;
  /** The run those tasks belong to, or null when nothing is running. */
  taskRunId: string | null;
  onStopTask: (taskId: string) => void;
  onPreviewImage?: (sources: string[], index: number, name?: string) => void;
  onPreviewFile?: (path: string) => void;
  intent?: {
    kind: RsbTabKind;
    nonce: number;
    filePath?: string;
    line?: number;
    /** Open this agent in the merged task pane, or its edits in changes. */
    agentId?: string;
    /** Open this task in the merged task pane. */
    taskId?: string;
    /** Focus this turn in the changes tab. */
    turnId?: string;
    /** The panel was already open: a second click on the same entry closes it. */
    toggle?: boolean;
  } | null;
  /** Bumped by ⌘1–9 when the number row targets tabs. */
  tabRequest?: { index: number; nonce: number } | null;
  maximized: boolean;
  /** The panel is on screen; hidden tabs must not fit or focus a terminal. */
  open: boolean;
  /** Full-screen phone sheet: its header is the mobile nav bar, not the desktop strip. */
  phone?: boolean;
  resolvedTheme: ResolvedTheme;
  themeFamily: ThemeFamily;
  codeFontSize: number;
  onOpenTerminal: () => void;
  /** Desktop only: the terminal row's options menu opens the bottom panel. */
  onOpenBottomTerminal?: () => void;
  onToggleMaximize: () => void;
  onClose: () => void;
  onToast: ToastNotify;
}

export function RightSidebar({
  tabSetKey,
  cwd,
  sessionId,
  backends,
  backend,
  turns,
  turnsLoaded,
  agentVersion,
  agents,
  agentsLoading,
  showInternalEvents,
  sideChat,
  onAskSide,
  tasks,
  tasksStale,
  taskRunId,
  onStopTask,
  onPreviewImage,
  onPreviewFile,
  intent,
  tabRequest,
  maximized,
  open,
  phone = false,
  resolvedTheme,
  themeFamily,
  codeFontSize,
  onOpenTerminal,
  onOpenBottomTerminal,
  onToggleMaximize,
  onClose,
  onToast,
}: RightSidebarProps) {
  const rsb = useRightSidebar(tabSetKey);
  const engine = useTerminalEngine();
  const terminalKey = sessionId ?? DRAFT_SESSION_KEY;
  const terminalSession = useSessionTabs(terminalKey);
  const rightTabs = tabsOfPanel(terminalSession, 'right');
  const terminalActive = selectedTabOfPanel(terminalSession, 'right');
  // Side questions carry the session's context into a separate run, which only
  // a runtime that implements them can do. An unknown backend list reads as
  // the Claude Code baseline, like every other capability check.
  const sideQuestionSupported = supportsFeature(backends, backend, 'sideQuestion');
  const displayedTabs = useMemo(() => {
    const tabs = [...rsb.tabs, ...rightTabs.map((tab) => ({ id: tab.id, kind: 'terminal', title: tab.title }))];
    // A runtime without side questions rejects every ask, so a tab restored
    // from an older build would be an entry that only produces an error. It is
    // not in the "+" list, so hiding it removes the only way back to it.
    return sideQuestionSupported ? tabs : tabs.filter((tab) => tab.kind !== 'sidechat');
  }, [rsb.tabs, rightTabs, sideQuestionSupported]);
  const activeDisplayId = terminalActive?.id ?? rsb.activeId;
  /** The detail the tasks tab currently shows, reported by the tab itself. */
  const taskOpenId = useRef<string | null>(null);
  const reportTaskOpen = useCallback((id: string | null) => {
    taskOpenId.current = id;
  }, []);
  const bottomTerminal = onOpenBottomTerminal ?? onOpenTerminal;
  const [newOpen, setNewOpen] = useState(false);
  const newRef = useRef<HTMLDivElement | null>(null);
  const newBtnRef = useRef<HTMLElement | null>(null);
  // The "+" menu floats inside the workbench: back closes it before the sheet.
  useOverlayBack(newOpen, () => setNewOpen(false));
  const changesShortcut = useShortcutLabel('open-changes');
  const terminalShortcut = useShortcutLabel('open-terminal');
  const bottomTerminalShortcut = useShortcutLabel('toggle-terminal');
  const filesShortcut = useShortcutLabel('open-files');
  const tasksShortcut = useShortcutLabel('open-tasks');
  const shortcuts: Record<string, string> = {
    changes: changesShortcut,
    terminal: terminalShortcut,
    files: filesShortcut,
    tasks: tasksShortcut,
  };

  const clearTerminal = useCallback(() => {
    setActiveTerminal(terminalKey, 'right', null);
  }, [terminalKey]);

  const selectDisplayed = useCallback(
    (id: string) => {
      if (rightTabs.some((tab) => tab.id === id)) {
        setActiveTerminal(terminalKey, 'right', id);
        return;
      }
      // Selecting a normal tab takes the body back from the terminal.
      setActiveTerminal(terminalKey, 'right', null);
      rsb.setActive(id);
    },
    [rightTabs, rsb.setActive, terminalKey],
  );

  const closeDisplayed = useCallback(
    (id: string) => {
      if (rightTabs.some((tab) => tab.id === id)) {
        engine.closeTab(id);
        return;
      }
      rsb.closeTab(id);
    },
    [engine, rightTabs, rsb.closeTab],
  );

  // Closing the last tab leaves the workbench with nothing to show, so it
  // collapses like the terminal panel — including when it owns the window in
  // the maximized state. Terminal tabs live in the same strip and count too.
  // The previous tab-set key keeps a session switch from being mistaken for a
  // close: switching also lands on zero tabs.
  const previousTabs = useRef({ key: tabSetKey, count: displayedTabs.length });
  useLayoutEffect(() => {
    const previous = previousTabs.current;
    previousTabs.current = { key: tabSetKey, count: displayedTabs.length };
    if (previous.key !== tabSetKey) return;
    if (previous.count > 0 && displayedTabs.length === 0) onClose();
  }, [tabSetKey, displayedTabs.length, onClose]);

  // With no ordinary tabs left, the workbench should still show its terminal
  // instead of an empty tool list. With no terminal selected, an ordinary tab
  // (or the empty state) owns the body.
  useEffect(() => {
    if (rightTabs.length === 0) {
      if (terminalSession.activeIds.right) setActiveTerminal(terminalKey, 'right', null);
      return;
    }
    if (terminalActive) return;
    if (rsb.tabs.length === 0) {
      setActiveTerminal(terminalKey, 'right', rightTabs[rightTabs.length - 1]?.id);
    }
  }, [rightTabs, rsb.tabs.length, terminalActive, terminalKey, terminalSession.activeIds.right]);

  useEffect(() => {
    if (!intent) return;
    if ((intent.kind === 'files' || intent.kind === 'changes') && !cwd) {
      onToast(t`先选择一个项目`);
      return;
    }
    /* The task trigger is a toggle: with nothing but the task tab in the
       strip, clicking the same transcript entry again closes it. A different
       entry switches to its detail instead of collapsing the panel. The
       background-task dock names no entry, so it keeps its own toggle. */
    const target = intent.agentId ?? intent.taskId ?? null;
    if (
      intent.toggle &&
      displayedTabs.length === 1 &&
      displayedTabs[0]?.kind === 'tasks' &&
      (target === null || target === taskOpenId.current)
    ) {
      closeDisplayed(displayedTabs[0].id);
      return;
    }
    clearTerminal();
    rsb.openTool(intent.kind, intent.filePath ? { filePath: intent.filePath, line: intent.line } : {});
  }, [intent?.nonce]);

  useEffect(() => {
    if (!tabRequest) return;
    const tab = displayedTabs[tabRequest.index];
    if (tab) selectDisplayed(tab.id);
    // Only the request nonce is an event; the tab list is read from the
    // render that delivered it.
  }, [tabRequest?.nonce]);

  // The plus sits at the end of the scrolling tab strip, so the menu follows
  // its measured rect rather than a fixed corner of the panel.
  useEffect(() => {
    if (!newOpen) return;
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (newBtnRef.current?.contains(target) || isInsideFloatingLayer(target)) return;
      setNewOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setNewOpen(false);
    };
    // The button is pinned outside every scroller, so a scroll never moves the
    // menu away from it. Do not dismiss on scroll: on a phone, tapping "+"
    // while the terminal has focus closes the keyboard, and the resulting
    // viewport/scroll settling would swallow the menu the same tap opened.
    document.addEventListener('pointerdown', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [newOpen]);

  const toggleNewMenu = (anchor: HTMLElement) => {
    if (newOpen) {
      setNewOpen(false);
      return;
    }
    newBtnRef.current = anchor;
    setNewOpen(true);
  };

  const openTool = (kind: RsbTabKind) => {
    if ((kind === 'files' || kind === 'changes') && !cwd) {
      onToast(t`先选择一个项目`);
      return;
    }
    if (kind === 'sidechat' && !sideQuestionSupported) return;
    clearTerminal();
    rsb.openTool(kind);
    setNewOpen(false);
  };

  // A hidden side-chat tab must not keep rendering its composer: fall through
  // to the empty state, which offers the tools this runtime does support.
  const active = rsb.activeTab?.kind === 'sidechat' && !sideQuestionSupported ? null : rsb.activeTab;
  const panelSlot = useContext(TitlebarPanelSlot);

  const tabBar = (
    <TabBar
      tabs={displayedTabs}
      activeId={activeDisplayId}
      maximized={maximized}
      phone={phone}
      onSelect={selectDisplayed}
      onClose={closeDisplayed}
      onNew={toggleNewMenu}
      onToggleMaximize={onToggleMaximize}
      onClosePanel={onClose}
    />
  );

  return (
    <aside className={`right-sidebar ${maximized ? 'maximized' : ''}`} aria-label={t`辅助侧栏`}>
      {phone ? (
        // The phone sheet has no title of its own: the tab strip and "+" are
        // the header, and one collapse control keeps the way out on the right.
        <header className="mobile-nav-head is-workbench">
          <div className="mobile-workbench-tabs">{tabBar}</div>
          <button type="button" className="mobile-head-btn" aria-label={t`收起辅助侧栏`} onClick={onClose}>
            <PanelRightIcon size={20} />
          </button>
        </header>
      ) : panelSlot ? (
        createPortal(tabBar, panelSlot)
      ) : (
        tabBar
      )}
      {newOpen && (
        <PopoverLayer
          anchor={newBtnRef.current}
          placement="bottom-start"
          maxWidth={214}
          maxHeight={430}
          phonePlacement="floating"
          className="rsb-new-menu"
          role="menu"
          aria-label={t`新建标签页`}
          panelRef={newRef}
        >
          {TOOL_ENTRIES.map((entry) => {
            const reused = entry.kind ? rsb.tabs.some((tab) => tab.kind === entry.kind) : false;
            const shortcut = entry.shortcut ? shortcuts[entry.id] : '';
            return (
              <button
                key={entry.id}
                className="rsb-new-item"
                data-tool={entry.id}
                onClick={() => {
                  if (entry.kind) {
                    openTool(entry.kind);
                  } else if (entry.id === 'terminal') {
                    // The "+" menu adds a tab, so a terminal already in the
                    // strip must not swallow the request as a switch.
                    setNewOpen(false);
                    engine.createTab('right');
                  } else {
                    setNewOpen(false);
                    onOpenTerminal();
                  }
                }}
              >
                <span className="rsb-tool-icon">{entry.icon}</span>
                <span>{entry.title}</span>
                {(reused || shortcut) && (
                  <span className="rsb-new-meta">
                    {reused && <span className="rsb-reuse">{t`切换`}</span>}
                    {shortcut && <Kbd className="rsb-tool-kbd">{shortcut}</Kbd>}
                  </span>
                )}
              </button>
            );
          })}
        </PopoverLayer>
      )}

      <div className="rsb-body">
        {terminalActive ? (
          <LazyBoundary fallback={<div className="terminal-body rsb-terminal-body" />}>
            <TerminalPane
              panel="right"
              sessionKey={terminalKey}
              cwd={cwd}
              active={open}
              activeTabId={terminalActive.id}
              resolvedTheme={resolvedTheme}
              themeFamily={themeFamily}
              codeFontSize={codeFontSize}
            />
          </LazyBoundary>
        ) : !active ? (
          <EmptyState
            hasProject={Boolean(cwd)}
            onOpen={openTool}
            onOpenTerminal={onOpenTerminal}
            onOpenBottomTerminal={bottomTerminal}
            shortcuts={shortcuts}
            bottomShortcut={bottomTerminalShortcut}
            phone={phone}
          />
        ) : active.kind === 'files' ? (
          <FilesTab cwd={cwd} tab={active} onUpdate={(patch) => rsb.updateTab(active.id, patch)} />
        ) : active.kind === 'changes' ? (
          <ChangesTab
            cwd={cwd}
            sessionId={sessionId}
            turns={turns}
            turnsLoaded={turnsLoaded}
            agents={agents}
            focusTurnId={intent?.kind === 'changes' ? intent.turnId : undefined}
            focusAgentId={intent?.kind === 'changes' ? intent.agentId : undefined}
            focusFile={intent?.kind === 'changes' ? intent.filePath : undefined}
            focusNonce={intent?.kind === 'changes' ? intent.nonce : undefined}
          />
        ) : active.kind === 'tasks' ? (
          <TasksTab
            sessionId={sessionId}
            runId={taskRunId}
            tasks={tasks}
            stale={tasksStale}
            agents={agents}
            loading={agentsLoading}
            version={agentVersion}
            showInternalEvents={showInternalEvents}
            focusTaskId={intent?.taskId}
            focusAgentId={intent?.agentId}
            focusNonce={intent?.nonce}
            onOpenChange={reportTaskOpen}
            onStopTask={onStopTask}
            onPreviewImage={onPreviewImage}
            onPreviewFile={onPreviewFile}
            onToast={onToast}
          />
        ) : (
          <SideChatTab sessionId={sessionId} chat={sideChat} onAsk={onAskSide} />
        )}
      </div>
    </aside>
  );
}
