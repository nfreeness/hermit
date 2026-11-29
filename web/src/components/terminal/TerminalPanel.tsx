import { lazy, useEffect, useRef, useState } from 'react';
import type { ThemeFamily } from '@hermit/protocol';
import type { ResolvedTheme } from '../../theme/appearance';
import {
  DRAFT_SESSION_KEY,
  activeTabOfPanel,
  sessionTabs,
  tabsOfPanel,
  useSessionTabs,
} from '../../state/terminalTabs';
import { LazyBoundary } from '../ui/LazyBoundary';
import { TabLabel } from '../ui/TabLabel';
import { Tip } from '../ui/Tooltip';
import { TipGroup, TipItem } from '../ui/TooltipGroup';
import { ChevronDown, PlusIcon, XIcon } from '../Icons';
import { useTerminalEngine } from './TerminalEngine';
import { useRevealActiveTab } from '../../utils/tabStrip';
import { t } from '@lingui/core/macro';

/**
 * xterm is the largest thing this panel owns and the panel is mounted for the
 * whole app lifetime. Loading the surface only once the reader opens the
 * terminal keeps ~80 KB gzipped off the first paint.
 */
const TerminalPane = lazy(() => import('./TerminalPane').then((module) => ({ default: module.TerminalPane })));

interface Props {
  cwd: string | null;
  /** Which conversation owns the terminal tabs. */
  sessionId: string | null;
  open: boolean;
  resolvedTheme: ResolvedTheme;
  themeFamily: ThemeFamily;
  codeFontSize: number;
  onClose: () => void;
}

/**
 * The bottom terminal panel: a tab strip over the shared terminal engine.
 * Creating, attaching and terminating shells belongs to the engine; this bar
 * only chooses which tab the panel shows and how the panel is sized.
 */
export function TerminalPanel({ cwd, sessionId, open, resolvedTheme, themeFamily, codeFontSize, onClose }: Props) {
  const sessionKey = sessionId ?? DRAFT_SESSION_KEY;
  const session = useSessionTabs(sessionKey);
  const engine = useTerminalEngine();
  const stripRef = useRef<HTMLDivElement | null>(null);

  const tabs = tabsOfPanel(session, 'bottom');
  const activeTab = activeTabOfPanel(session, 'bottom');
  /**
   * Once the panel has been shown, keep the surface mounted: unmounting it
   * disposes the xterm and the next open would replay only the server buffer,
   * losing older scrollback.
   */
  const [surfaceMounted, setSurfaceMounted] = useState(open);
  useEffect(() => {
    if (open) setSurfaceMounted(true);
  }, [open]);

  useRevealActiveTab(stripRef, activeTab?.id ?? null, tabs.length);

  const closeTab = (id: string) => {
    // Read the shared store, not this render's snapshot: two fast closes must
    // see the tabs the other already removed, or the last one would not
    // collapse the panel.
    const remaining = tabsOfPanel(sessionTabs(sessionKey), 'bottom').filter((tab) => tab.id !== id).length;
    engine.closeTab(id);
    if (remaining === 0) onClose();
  };

  return (
    <div className="terminal-panel">
      <div className="terminal-bar">
        <div className="terminal-tabs hm-scroll-hidden" ref={stripRef}>
          {tabs.map((tab) => (
            <div
              key={tab.id}
              className={`hm-tab terminal-tab ${activeTab?.id === tab.id ? 'active' : ''}`}
              data-terminal-id={tab.id}
              onClick={() => engine.selectTab(tab.id)}
              role="tab"
              aria-selected={activeTab?.id === tab.id}
              tabIndex={0}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  engine.selectTab(tab.id);
                }
              }}
            >
              <span className={`term-dot ${engine.running[tab.id] ? 'on' : ''}`} />
              <TabLabel>{tab.title}</TabLabel>
              <Tip text={t`关闭标签页（终止终端）`} side="bottom">
                <button
                  className="hm-tab-close"
                  onClick={(event) => {
                    event.stopPropagation();
                    closeTab(tab.id);
                  }}
                  aria-label={t`关闭终端标签（终止终端）`}
                >
                  <XIcon size={11} />
                </button>
              </Tip>
            </div>
          ))}
        </div>
        {/* Outside the scroll container, like the workbench's "+": it stays put
            when the tab strip overflows. */}
        <Tip text={t`新建终端`} side="bottom">
          <button className="btn-icon terminal-add" onClick={() => engine.createTab('bottom')} aria-label={t`新建终端`}>
            <PlusIcon size={14} />
          </button>
        </Tip>
        <div className="terminal-actions">
          <TipGroup>
            <TipItem text={t`收起终端`} side="bottom">
              <button className="btn-icon" onClick={onClose} aria-label={t`收起终端`}>
                <ChevronDown size={15} />
              </button>
            </TipItem>
          </TipGroup>
        </div>
      </div>

      {surfaceMounted && (
        <LazyBoundary fallback={<div className="terminal-body" />}>
          <TerminalPane
            panel="bottom"
            sessionKey={sessionKey}
            cwd={cwd}
            active={open}
            activeTabId={activeTab?.id ?? null}
            resolvedTheme={resolvedTheme}
            themeFamily={themeFamily}
            codeFontSize={codeFontSize}
          />
        </LazyBoundary>
      )}
    </div>
  );
}
