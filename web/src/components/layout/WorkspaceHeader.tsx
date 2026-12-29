import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { AgentBackendInfo, SessionSummary } from '@hermit/protocol';
import { SessionMenu } from '../SessionMenu';
import { HistoryControls } from './HistoryControls';
import { Kbd } from '../ui/Kbd';
import { useShortcutLabel } from '../../shortcuts/useShortcut';
import { Tip } from '../ui/Tooltip';
import { RunningRing } from '../ui/RunningRing';
import { TipGroup, TipItem } from '../ui/TooltipGroup';
import {
  EllipsisIcon,
  FileSearchIcon,
  PanelLeftIcon,
  PanelRightIcon,
  SquareActivityIcon,
  SquarePenIcon,
} from '../Icons';
import { t } from '@lingui/core/macro';

interface Props {
  title: string;
  pendingCount: number;
  /** Live, session-owned work; zero keeps the title-bar trigger off screen. */
  runningTasks: number;
  onOpenTasks?: () => void;
  rightOpen: boolean;
  session: SessionSummary | null;
  /** Registered runtimes; the session menu reads their declared features. */
  backends: AgentBackendInfo[] | null;
  sidebarCollapsed: boolean;
  /** Settings has no workbench or terminal, so their controls are hidden. */
  hidePanelControls?: boolean;
  /** The new-chat draft has no conversation for a workbench, so it carries no
      entry; a shortcut can still open the panel. */
  hideRightToggle?: boolean;
  /** Settings has no conversation sidebar, so it carries no trigger. */
  hideSidebarToggle?: boolean;
  /** Back/forward, only while the surface they move through is on screen. */
  showHistory?: boolean;
  /** Settings draws its own title in the navigation column. */
  hideTitle?: boolean;
  onToggleSidebar: () => void;
  /** Hover preview for a narrow window, where the toggle only floats the
      sidebar instead of docking it. */
  onSidebarPeekEnter?: () => void;
  onSidebarPeekLeave?: () => void;
  onToggleRight: () => void;
  /** Shown in the title bar only while the conversation sidebar is collapsed. */
  onNewChat?: () => void;
  onFind?: () => void;
  onOpenPending: () => void;
  onRename: (title: string) => void;
  onCopyId: () => void;
  onRevealFile: () => void;
  onOpenInNewWindow: () => void;
  onFork: () => void;
  onExportMarkdown: () => void;
  onExportHtml: () => void;
  onTogglePin: () => void;
  onToggleUnread?: () => void;
  onToggleArchive: () => void;
  onDelete: () => void;
}

export function WorkspaceHeader({
  title,
  pendingCount,
  runningTasks,
  onOpenTasks,
  rightOpen,
  session,
  backends,
  sidebarCollapsed,
  hidePanelControls = false,
  hideRightToggle = false,
  hideSidebarToggle = false,
  hideTitle = false,
  showHistory = false,
  onToggleSidebar,
  onSidebarPeekEnter,
  onSidebarPeekLeave,
  onToggleRight,
  onNewChat,
  onFind,
  onOpenPending,
  onRename,
  onCopyId,
  onRevealFile,
  onOpenInNewWindow,
  onFork,
  onExportMarkdown,
  onExportHtml,
  onTogglePin,
  onToggleUnread,
  onToggleArchive,
  onDelete,
}: Props) {
  const sidebarShortcut = useShortcutLabel('toggle-sidebar');
  const rightShortcut = useShortcutLabel('toggle-right');
  const findShortcut = useShortcutLabel('find-in-conversation');
  const [menu, setMenu] = useState<{ x: number; y: number; alignRight: boolean } | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [value, setValue] = useState(title);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const titleRef = useRef<HTMLDivElement | null>(null);
  // The title is cut in JS, not by `text-overflow`, so the mark can be a
  // literal "..." instead of CSS's "…".
  const [shownTitle, setShownTitle] = useState(title);
  const shownTitleRef = useRef(shownTitle);
  shownTitleRef.current = shownTitle;
  // Only a title that the bar actually cuts needs a way back to the full text;
  // a title that fits says everything already.
  const [titleClipped, setTitleClipped] = useState(false);

  useEffect(() => {
    setValue(title);
  }, [title]);

  useLayoutEffect(() => {
    const node = titleRef.current;
    if (!node) return;
    const chars = Array.from(title);
    const fit = () => {
      // Measure the full title in place: when it overflows, the box has already
      // shrunk to its `max-width`, which is the budget the cut has to respect.
      node.textContent = title;
      const limit = node.clientWidth;
      if (node.scrollWidth <= limit) {
        setTitleClipped(false);
        if (shownTitleRef.current !== title) setShownTitle(title);
        return;
      }
      setTitleClipped(true);
      let low = 0;
      let high = chars.length;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        node.textContent = `${chars.slice(0, mid).join('')}...`;
        if (node.scrollWidth <= limit) low = mid;
        else high = mid - 1;
      }
      const next = `${chars.slice(0, low).join('')}...`;
      node.textContent = next;
      if (shownTitleRef.current !== next) setShownTitle(next);
    };
    fit();
    // The available width changes with the window, the sidebar and the header's
    // own trailing controls; watch those, not the title, or cutting the text
    // would feed back into the observer.
    const header = node.closest('.workspace-header');
    const observer = new ResizeObserver(fit);
    if (header) observer.observe(header);
    const trailing = header?.querySelector('.head-right');
    if (trailing) observer.observe(trailing);
    return () => observer.disconnect();
  }, [title, runningTasks]);

  useEffect(() => {
    if (!renaming) return;
    const timer = window.setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 20);
    return () => window.clearTimeout(timer);
  }, [renaming]);

  const submit = () => {
    const next = value.trim();
    setRenaming(false);
    if (next && next !== title) onRename(next);
    else setValue(title);
  };

  const hasLead = !hideSidebarToggle || (sidebarCollapsed && !!onNewChat) || showHistory;
  const hasNewChat = sidebarCollapsed && !!onNewChat;

  return (
    <header
      className={`workspace-header${hasLead ? ' has-lead' : ''}${hasNewChat ? ' has-new-chat' : ''}${
        showHistory ? ' has-history' : ''
      }`}
    >
      {/* The window controls stay in the bar's left corner. While the
          conversation sidebar is open the lead spans that column, so the title
          starts at the sidebar's right edge instead of following the window
          controls; only a collapsed sidebar lets the title come back left. */}
      <div className="titlebar-lead">
        {/* The bar's own controls share one tip: collapsed they sit as one
            group, and expanded the trail's pair is still adjacent, so moving
            between them slides the bubble instead of popping a second one. */}
        <TipGroup>
          {/* The sidebar trigger always lives in the title bar. While the
              sidebar is open it collapses; while collapsed it expands, and a
              new-chat button joins it on the left. */}
          {!hideSidebarToggle && (
            <TipItem
              text={
                sidebarCollapsed ? (
                  sidebarShortcut ? (
                    <>
                      {t`展开主侧栏`} <Kbd>{sidebarShortcut}</Kbd>
                    </>
                  ) : (
                    t`展开主侧栏`
                  )
                ) : sidebarShortcut ? (
                  <>
                    {t`收起主侧栏`} <Kbd>{sidebarShortcut}</Kbd>
                  </>
                ) : (
                  t`收起主侧栏`
                )
              }
              side="bottom"
            >
              <button
                className="btn-icon sidebar-toggle"
                onClick={onToggleSidebar}
                onPointerEnter={(event) => {
                  if (event.pointerType === 'mouse') onSidebarPeekEnter?.();
                }}
                onPointerLeave={(event) => {
                  if (event.pointerType === 'mouse') onSidebarPeekLeave?.();
                }}
                aria-label={sidebarCollapsed ? t`展开主侧栏` : t`收起主侧栏`}
              >
                <PanelLeftIcon size={17} />
              </button>
            </TipItem>
          )}

          {/* Expanded, the trail sits at the sidebar column's right edge; the
              lead's width pushes it there, so it stays at the end of the column
              instead of next to the window controls. */}
          {showHistory && <HistoryControls />}

          {sidebarCollapsed && onNewChat && (
            <TipItem text={t`新会话`} side="bottom">
              <button className="btn-icon" onClick={onNewChat} aria-label={t`新会话`}>
                <SquarePenIcon size={17} />
              </button>
            </TipItem>
          )}
        </TipGroup>
      </div>

      {!hideTitle && (
        <div className="head-titles">
          {renaming ? (
            <input
              ref={inputRef}
              className="head-title-input"
              value={value}
              maxLength={200}
              aria-label={t`重命名会话`}
              onChange={(event) => setValue(event.target.value)}
              onBlur={submit}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  submit();
                } else if (event.key === 'Escape') {
                  event.preventDefault();
                  setValue(title);
                  setRenaming(false);
                }
              }}
            />
          ) : (
            <Tip text={title} disabled={!titleClipped} side="top" wide>
              <div
                className="head-title"
                ref={titleRef}
                onDoubleClick={() => {
                  if (!session) return;
                  setValue(title);
                  setRenaming(true);
                }}
              >
                {shownTitle}
              </div>
            </Tip>
          )}
        </div>
      )}

      {runningTasks > 0 && onOpenTasks && (
        <Tip text={t`${runningTasks} 个后台任务运行中`} side="bottom">
          <button
            type="button"
            className="task-pill"
            aria-label={t`${runningTasks} 个后台任务运行中，打开后台任务面板`}
            onClick={onOpenTasks}
          >
            <SquareActivityIcon size={13} className="task-pill-icon" />
            <span>{runningTasks}</span>
            <RunningRing className="task-pill-ring" />
          </button>
        </Tip>
      )}

      <div className="head-right">
        {pendingCount > 0 && (
          <Tip text={t`查看待处理的会话`}>
            <button className="pending-pill" onClick={onOpenPending}>
              <span className="pending-dot" />
              {pendingCount} {t`个待处理`}
            </button>
          </Tip>
        )}
        {/* One bubble for the header's icon row: moving between the session
            menu, 查找 and the panel toggle slides the same tip instead of
            popping a second one. */}
        <TipGroup>
          {session && !renaming && (
            <TipItem text={t`会话操作`} side="bottom">
              <button
                className="btn-icon"
                aria-label={t`会话操作`}
                onClick={(event) => {
                  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
                  // Left-align with the trigger when the menu fits; only flip to
                  // the button's right edge in a cramped window.
                  const alignRight = rect.left + 220 > window.innerWidth - 8;
                  setMenu({ x: alignRight ? rect.right : rect.left, y: rect.bottom + 4, alignRight });
                }}
              >
                <EllipsisIcon size={17} />
              </button>
            </TipItem>
          )}
          {session && onFind && (
            <TipItem
              text={
                findShortcut ? (
                  <>
                    {t`在对话中查找`} <Kbd>{findShortcut}</Kbd>
                  </>
                ) : (
                  t`在对话中查找`
                )
              }
              side="bottom"
            >
              <button className="btn-icon" data-find-trigger onClick={onFind} aria-label={t`在对话中查找`}>
                <FileSearchIcon size={17} />
              </button>
            </TipItem>
          )}
          {/* While the workbench is open its own tab bar carries the collapse
              button at the far right; the header only offers the way back in. */}
          {!hidePanelControls && !hideRightToggle && !rightOpen && (
            <TipItem
              text={
                rightShortcut ? (
                  <>
                    {t`展开辅助侧栏`} <Kbd>{rightShortcut}</Kbd>
                  </>
                ) : (
                  t`展开辅助侧栏`
                )
              }
              side="bottom"
            >
              <button className="btn-icon" onClick={onToggleRight} aria-label={t`展开辅助侧栏`}>
                <PanelRightIcon size={17} />
              </button>
            </TipItem>
          )}
        </TipGroup>
      </div>

      {menu && session && (
        <SessionMenu
          session={session}
          backends={backends}
          x={menu.x}
          y={menu.y}
          alignRight={menu.alignRight}
          onClose={() => setMenu(null)}
          onRename={() => {
            setMenu(null);
            setValue(title);
            setRenaming(true);
          }}
          onCopyId={() => {
            setMenu(null);
            onCopyId();
          }}
          onRevealFile={() => {
            setMenu(null);
            onRevealFile();
          }}
          onOpenInNewWindow={() => {
            setMenu(null);
            onOpenInNewWindow();
          }}
          onFork={() => {
            setMenu(null);
            onFork();
          }}
          onExportMarkdown={() => {
            setMenu(null);
            onExportMarkdown();
          }}
          onExportHtml={() => {
            setMenu(null);
            onExportHtml();
          }}
          onTogglePin={() => {
            setMenu(null);
            onTogglePin();
          }}
          onToggleUnread={
            onToggleUnread
              ? () => {
                  setMenu(null);
                  onToggleUnread();
                }
              : undefined
          }
          onToggleArchive={() => {
            setMenu(null);
            onToggleArchive();
          }}
          onDelete={() => {
            setMenu(null);
            onDelete();
          }}
        />
      )}
    </header>
  );
}
