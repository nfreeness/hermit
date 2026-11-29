import type { ThemeFamily } from '@hermit/protocol';
import type { ResolvedTheme } from '../../theme/appearance';
import { tabsOfPanel, useSessionTabs, type TerminalPanel } from '../../state/terminalTabs';
import { SquareTerminalIcon } from '../Icons';
import { TerminalView } from './TerminalView';
import { useTerminalEngine } from './TerminalEngine';
import { t } from '@lingui/core/macro';

interface Props {
  panel: TerminalPanel;
  sessionKey: string;
  cwd: string | null;
  /** The panel is on screen; hidden panels must not fit or focus a PTY. */
  active: boolean;
  activeTabId: string | null;
  resolvedTheme: ResolvedTheme;
  themeFamily: ThemeFamily;
  codeFontSize: number;
}

/**
 * The terminal view for one panel. It owns no tab strip: the bottom bar and
 * the workbench's shared tab strip are the two headers. All shell lifecycle
 * lives in the window-level engine, so this component is only a surface.
 */
export function TerminalPane({
  panel,
  sessionKey,
  cwd,
  active,
  activeTabId,
  resolvedTheme,
  themeFamily,
  codeFontSize,
}: Props) {
  const session = useSessionTabs(sessionKey);
  const engine = useTerminalEngine();
  const tabs = tabsOfPanel(session, panel);
  const activeTab = activeTabId ? (tabs.find((tab) => tab.id === activeTabId) ?? null) : null;

  return (
    <div className={`terminal-body${panel === 'right' ? ' rsb-terminal-body' : ''}`}>
      {tabs.length === 0 && (
        <div className="terminal-empty">
          <SquareTerminalIcon size={22} />
          <span>{cwd ? t`暂无终端` : t`暂无终端，将在主目录打开`}</span>
          <button className="btn-primary small" onClick={() => engine.createTab(panel)}>
            {t`新建终端`}
          </button>
        </div>
      )}
      {tabs.map((tab) => (
        <TerminalView
          key={tab.id}
          terminalId={tab.id}
          active={active && tab.id === activeTabId}
          resolvedTheme={resolvedTheme}
          themeFamily={themeFamily}
          codeFontSize={codeFontSize}
          hydrationEpoch={engine.epoch}
          onInput={(data) => engine.input(tab.id, data)}
          onResize={(cols, rows) => engine.resize(tab.id, cols, rows)}
          onActivate={() => engine.activate(tab.id)}
        />
      ))}
      {activeTab && engine.present[activeTab.id] && !engine.running[activeTab.id] && (
        <div className="terminal-exited">
          <span>{t`进程已退出`}</span>
          <button className="btn-ghost small" onClick={() => engine.restart(activeTab.id)}>
            {t`重新启动`}
          </button>
        </div>
      )}
      {!engine.connected && tabs.length > 0 && (
        <div className="terminal-reconnect">
          {engine.status === 'unauthorized' ? (
            // The key was rotated or this device was revoked: retrying is
            // pointless, and the banner must not promise a reconnect.
            <span>{t`终端连接已失效，请刷新页面或重新配对。`}</span>
          ) : (
            <>
              <span className="spinner" />
              {t`终端连接中断，正在重连…（30 秒内可恢复）`}
            </>
          )}
        </div>
      )}
    </div>
  );
}
