import { useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { ResizeHandle } from './ResizeHandle';
import { TitlebarPanelSlot } from './titlebarSlots';
import { useResizablePanel } from './useResizablePanel';
import {
  CHAT_MIN,
  PANEL_COLLAPSE_OVERSHOOT,
  RIGHT_MAXIMIZE_OVERSHOOT,
  RIGHT_MIN,
  SIDEBAR_MAX,
  TERMINAL_MAX,
  TERMINAL_MIN,
} from '../../state/layout';
import { t } from '@lingui/core/macro';

interface Props {
  /** The window-level bar across the full width. Every pane's header row is
      registered into it instead of drawing its own. */
  titlebar?: ReactNode;
  /** Fixed navigation rail left of the content card. */
  rail?: ReactNode;
  sidebar: ReactNode;
  chat: ReactNode;
  right: ReactNode;
  terminal: ReactNode;
  sidebarOpen: boolean;
  /** The collapsed sidebar is floating over the chat (hover peek or a pinned
      narrow-window sheet); it must not take a column. */
  sidebarFloating?: boolean;
  /** The floating sidebar is pinned open, so an outside press dismisses it. */
  sidebarPinned?: boolean;
  /** A closing float lands in the flex column at zero width in one paint. */
  sidebarSnap?: boolean;
  rightOpen: boolean;
  rightMaximized: boolean;
  /** The open workbench draws its tab strip in the title bar. A maximized or
      phone-sized workbench has no fixed width to line that slot up with, so it
      keeps the tab strip inside the pane. */
  panelInTitlebar?: boolean;
  /** The rule between the sidebar and the chat column in the title bar. The
      new-chat page has no conversation column to separate, so it drops it. */
  showTitlebarEdge?: boolean;
  /** The view registers a header that renders nothing (settings); a phone
      collapses the bar instead of paying for an empty row. */
  titlebarEmpty?: boolean;
  terminalOpen: boolean;
  /** Switching conversations swaps every panel at once; skip their transitions. */
  instant?: boolean;
  sidebarWidth: number;
  rightWidth: number;
  terminalHeight: number;
  onSidebarWidth: (value: number) => void;
  onRightWidth: (value: number) => void;
  onRightMaximize: () => void;
  onTerminalHeight: (value: number) => void;
  onResetSidebar: () => void;
  onResetRight: () => void;
  onResetTerminal: () => void;
  /** Dragging a panel past its minimum closes it. */
  onSidebarCollapse?: () => void;
  onRightCollapse?: () => void;
  onTerminalCollapse?: () => void;
  /** The same drag reversing out of the closed zone reopens the panel. */
  onSidebarExpand?: () => void;
  onRightExpand?: () => void;
  onTerminalExpand?: () => void;
  /** The same drag reversing out of the maximized zone restores the width. */
  onRightRestore?: () => void;
}

export function AppShell({
  titlebar,
  rail,
  sidebar,
  chat,
  right,
  terminal,
  sidebarOpen,
  sidebarFloating = false,
  sidebarPinned = false,
  sidebarSnap = false,
  rightOpen,
  rightMaximized,
  panelInTitlebar = true,
  showTitlebarEdge = true,
  titlebarEmpty = false,
  terminalOpen,
  instant = false,
  sidebarWidth,
  rightWidth,
  terminalHeight,
  onSidebarWidth,
  onRightWidth,
  onRightMaximize,
  onTerminalHeight,
  onResetSidebar,
  onResetRight,
  onResetTerminal,
  onSidebarCollapse,
  onRightCollapse,
  onTerminalCollapse,
  onSidebarExpand,
  onRightExpand,
  onTerminalExpand,
  onRightRestore,
}: Props) {
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const [bodyWidth, setBodyWidth] = useState(0);
  const [panelSlot, setPanelSlot] = useState<HTMLElement | null>(null);

  // The workbench's ceiling comes from the space it actually shares with the
  // chat column, so it follows the window and the left sidebar.
  useLayoutEffect(() => {
    const element = bodyRef.current;
    if (!element) return;
    const measure = () => setBodyWidth(element.clientWidth);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const rightMax = bodyWidth > 0 ? Math.max(RIGHT_MIN, bodyWidth - CHAT_MIN) : rightWidth;
  // A window narrowed while the workbench sat at its ceiling gives the chat its
  // 320px back; the stored width returns when there is room for it again.
  const shownRightWidth = Math.min(rightWidth, rightMax);

  const sidebarResize = useResizablePanel({
    value: sidebarWidth,
    min: 220,
    max: SIDEBAR_MAX,
    axis: 'x',
    onChange: onSidebarWidth,
    onReset: onResetSidebar,
    underflow: PANEL_COLLAPSE_OVERSHOOT,
    onUnderflow: onSidebarCollapse,
    onUnderflowReturn: onSidebarExpand,
  });
  const rightResize = useResizablePanel({
    value: shownRightWidth,
    min: RIGHT_MIN,
    max: rightMax,
    axis: 'x',
    invert: true,
    onChange: onRightWidth,
    onReset: onResetRight,
    overflow: RIGHT_MAXIMIZE_OVERSHOOT,
    onOverflow: onRightMaximize,
    onOverflowReturn: onRightRestore,
    underflow: PANEL_COLLAPSE_OVERSHOOT,
    onUnderflow: onRightCollapse,
    onUnderflowReturn: onRightExpand,
  });
  const terminalResize = useResizablePanel({
    value: terminalHeight,
    min: TERMINAL_MIN,
    max: TERMINAL_MAX,
    axis: 'y',
    invert: true,
    onChange: onTerminalHeight,
    onReset: onResetTerminal,
    underflow: PANEL_COLLAPSE_OVERSHOOT,
    onUnderflow: onTerminalCollapse,
    onUnderflowReturn: onTerminalExpand,
  });

  const style = {
    '--sidebar-width': `${sidebarWidth}px`,
    '--rsb-width': `${shownRightWidth}px`,
    '--term-height': `${terminalHeight}px`,
  } as CSSProperties;

  return (
    <div
      className={`app-shell ${sidebarOpen ? '' : 'sidebar-collapsed'} ${
        sidebarFloating ? 'sidebar-floating' : ''
      } ${rightOpen ? 'right-open' : ''} ${rightOpen && rightMaximized ? 'right-maximized' : ''} ${
        terminalOpen ? 'terminal-open' : ''
      } ${sidebarSnap ? 'sidebar-snap' : ''} ${instant ? 'layout-instant' : ''}`}
      style={style}
    >
      {/* The title bar owns the window chrome: traffic lights on macOS, the
          window-controls overlay on Windows, and every pane's actions. A bar
          with nothing to show is only drag space; phones have no window to
          drag, so `mobile.css` collapses it. */}
      <div
        className={`app-titlebar${titlebarEmpty || (!titlebar && !(panelInTitlebar && rightOpen)) ? ' is-empty' : ''}`}
      >
        {/* The bar is divided where the panes below are: one rule on the
            conversation sidebar's right edge, one on the workbench's left
            edge (the slot's own border). Both track a resize, and both slide
            with their pane when it opens or closes. */}
        {showTitlebarEdge && <span className="titlebar-edge" aria-hidden />}
        {titlebar}
        {panelInTitlebar && <div className={`app-titlebar-panel${rightOpen ? ' open' : ''}`} ref={setPanelSlot} />}
      </div>
      <div className="app-shell-row">
        {rail}
        <div className="app-card">
          {sidebarPinned && <div className="sidebar-scrim" aria-hidden onClick={onSidebarCollapse} />}
          {sidebar}
          {sidebarOpen && (
            <ResizeHandle
              orientation="vertical"
              label={t`调整主侧栏宽度`}
              value={sidebarWidth}
              min={220}
              max={SIDEBAR_MAX}
              dragging={sidebarResize.dragging}
              onPointerDown={sidebarResize.onPointerDown}
              onKeyDown={sidebarResize.onKeyDown}
              onDoubleClick={sidebarResize.onDoubleClick}
              className="sidebar-resizer"
            />
          )}

          <TitlebarPanelSlot.Provider value={rightOpen ? panelSlot : null}>
            <div className="workspace">
              <div className="workspace-body" ref={bodyRef}>
                <div className="chat-pane">{chat}</div>
                <div
                  className={`right-shell ${rightOpen ? 'open' : ''}`}
                  aria-hidden={!rightOpen}
                  inert={!rightOpen ? true : undefined}
                >
                  {rightOpen && !rightMaximized && (
                    <ResizeHandle
                      orientation="vertical"
                      label={t`调整辅助侧栏宽度`}
                      value={shownRightWidth}
                      min={RIGHT_MIN}
                      max={Math.round(rightMax)}
                      dragging={rightResize.dragging}
                      onPointerDown={rightResize.onPointerDown}
                      onKeyDown={rightResize.onKeyDown}
                      onDoubleClick={rightResize.onDoubleClick}
                      className="right-resizer"
                    />
                  )}
                  {right}
                </div>
              </div>
              <div
                className={`terminal-shell ${terminalOpen ? 'open' : ''}`}
                aria-hidden={!terminalOpen}
                inert={!terminalOpen ? true : undefined}
              >
                {terminalOpen && (
                  <ResizeHandle
                    orientation="horizontal"
                    label={t`调整终端高度`}
                    value={terminalHeight}
                    min={TERMINAL_MIN}
                    max={TERMINAL_MAX}
                    dragging={terminalResize.dragging}
                    onPointerDown={terminalResize.onPointerDown}
                    onKeyDown={terminalResize.onKeyDown}
                    onDoubleClick={terminalResize.onDoubleClick}
                    className="terminal-resizer"
                  />
                )}
                {terminal}
              </div>
            </div>
          </TitlebarPanelSlot.Provider>
        </div>
      </div>
    </div>
  );
}
