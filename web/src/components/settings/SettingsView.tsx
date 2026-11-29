import { useEffect } from 'react';
import type {
  AppearancePreferences,
  DisplayPreferences,
  NotificationPreferences,
  NumberShortcutTarget,
  ProjectInfo,
  ProjectVisibility,
  ProjectMerge,
  SessionSummary,
  ShortcutOverrides,
  SystemPromptsResponse,
} from '@hermit/protocol';
import {
  ArchiveIcon,
  ChevronRight,
  InfoIcon,
  PaletteIcon,
  BellIcon,
  KeyboardIcon,
  MonitorSmartphoneIcon,
  RefreshIcon,
  SettingsIcon,
  SparkIcon,
  TerminalIcon,
} from '../Icons';
import { isMobileApp } from '../../mobile';
import { MobileDetailHeader, MobileRootHeader } from '../mobile/MobileShell';
import { AboutSection } from './AboutSection';
import { AppearanceSection } from './AppearanceSection';
import { ArchivedSection } from './ArchivedSection';
import { ClaudeCodeSection } from './ClaudeCodeSection';
import { GeneralSection } from './GeneralSection';
import { NotificationsSection } from './NotificationsSection';
import { ShortcutsSection } from './ShortcutsSection';
import { SystemPromptsSection } from './SystemPromptsSection';
import type { ShortcutCombo, ShortcutPlatform } from '../../shortcuts/registry';
import { t } from '@lingui/core/macro';
import { i18n } from '../../i18n/core';

export type SettingsTab =
  | 'general'
  | 'appearance'
  | 'notifications'
  | 'shortcuts'
  | 'prompts'
  | 'archived'
  | 'claude'
  | 'about';

interface Props {
  appearance: AppearancePreferences;
  onThemeFamily: (family: AppearancePreferences['themeFamily']) => void;
  onThemeMode: (mode: AppearancePreferences['themeMode']) => void;
  onUiFontSize: (size: number) => void;
  onCodeFontSize: (size: number) => void;
  display: DisplayPreferences;
  onDisplay: (patch: Partial<DisplayPreferences>) => void;
  projectVisibility: ProjectVisibility;
  onProjectVisibility: (value: ProjectVisibility) => void;
  notifications: NotificationPreferences;
  onNotifications: (patch: Partial<NotificationPreferences>) => void;
  shortcuts: ShortcutOverrides;
  /**
   * Explicit edits: one id, one removal, or every override. Sending the whole
   * table would let this device wipe bindings another platform just wrote.
   */
  onSetShortcut: (id: string, combo: ShortcutCombo | null) => void;
  onRemoveShortcut: (id: string) => void;
  onClearShortcuts: () => void;
  /** Drives modifier labels (⌘ vs Ctrl); the app already knows the platform. */
  shortcutPlatform: ShortcutPlatform;
  primaryNumberTarget: NumberShortcutTarget;
  onPrimaryNumberTarget: (target: NumberShortcutTarget) => void;
  /** Active project; Claude Code project/local settings resolve against it. */
  cwd?: string | null;
  /** Bumped when any client writes Claude Code settings. */
  settingsRevision?: number;
  /** A newer web build is being served; only the native app can act on it. */
  webUpdateAvailable?: boolean;
  tab: SettingsTab;
  onTabChange: (tab: SettingsTab) => void;
  /** Prompt library and the new-conversation default. */
  systemPrompts: SystemPromptsResponse | null;
  defaultSystemPromptId: string;
  onDefaultSystemPromptChange: (id: string) => void;
  onRefreshSystemPrompts: () => void;
  onToast: (message: string) => void;
  /** Archived conversations live here now that the sidebar no longer lists them. */
  sessions: SessionSummary[];
  projects: ProjectInfo[];
  projectMerges: ProjectMerge[];
  onUnmergeProject: (from: string) => void;
  /** The read model is still building and there is no cached list yet. */
  sessionsLoading?: boolean;
  onOpenSession: (session: SessionSummary) => void;
  onRestoreSession: (session: SessionSummary) => void;
  onDeleteSession: (session: SessionSummary) => void;
  onBack: () => void;
  /** Phone layout: an index page, then one pushed section page at a time. */
  mobile?: boolean;
  mobilePage?: SettingsTab | null;
  onMobilePageChange?: (page: SettingsTab | null) => void;
  onOpenRemote?: () => void;
}

function buildTabs(): { id: SettingsTab; label: string; icon: typeof PaletteIcon }[] {
  return [
    { id: 'general', label: t`通用`, icon: SettingsIcon },
    { id: 'appearance', label: t`外观`, icon: PaletteIcon },
    { id: 'notifications', label: t`通知`, icon: BellIcon },
    { id: 'shortcuts', label: t`快捷键`, icon: KeyboardIcon },
    { id: 'prompts', label: t`系统提示词`, icon: SparkIcon },
    { id: 'claude', label: 'Claude Code', icon: TerminalIcon },
    { id: 'archived', label: t`归档`, icon: ArchiveIcon },
    { id: 'about', label: t`关于`, icon: InfoIcon },
  ];
}

let TABS = buildTabs();
i18n.on('change', () => {
  TABS = buildTabs();
});

export function SettingsView({
  appearance,
  onThemeFamily,
  onThemeMode,
  onUiFontSize,
  onCodeFontSize,
  display,
  onDisplay,
  projectVisibility,
  onProjectVisibility,
  notifications,
  onNotifications,
  shortcuts,
  onSetShortcut,
  onRemoveShortcut,
  onClearShortcuts,
  shortcutPlatform,
  primaryNumberTarget,
  onPrimaryNumberTarget,
  cwd = null,
  settingsRevision = 0,
  webUpdateAvailable = false,
  tab,
  onTabChange,
  systemPrompts,
  defaultSystemPromptId,
  onDefaultSystemPromptChange,
  onRefreshSystemPrompts,
  onToast,
  sessions,
  projects,
  projectMerges,
  onUnmergeProject,
  sessionsLoading,
  onOpenSession,
  onRestoreSession,
  onDeleteSession,
  onBack,
  mobile = false,
  mobilePage = null,
  onMobilePageChange,
  onOpenRemote,
}: Props) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      // On a phone Escape is the same "back" gesture: leave the section before
      // leaving settings.
      if (mobile && mobilePage && onMobilePageChange) onMobilePageChange(null);
      else onBack();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onBack, mobile, mobilePage, onMobilePageChange]);

  const section = (
    <>
      {tab === 'general' && (
        <GeneralSection
          display={display}
          onChange={onDisplay}
          projectVisibility={projectVisibility}
          onProjectVisibility={onProjectVisibility}
          projects={projects}
          projectMerges={projectMerges}
          onUnmergeProject={onUnmergeProject}
        />
      )}
      {tab === 'prompts' && (
        <SystemPromptsSection
          prompts={systemPrompts}
          defaultPromptId={defaultSystemPromptId}
          onDefaultChange={onDefaultSystemPromptChange}
          onRefresh={onRefreshSystemPrompts}
          onToast={onToast}
        />
      )}
      {tab === 'appearance' && (
        <AppearanceSection
          appearance={appearance}
          onThemeFamily={onThemeFamily}
          onThemeMode={onThemeMode}
          onUiFontSize={onUiFontSize}
          onCodeFontSize={onCodeFontSize}
        />
      )}
      {tab === 'notifications' && <NotificationsSection notifications={notifications} onChange={onNotifications} />}
      {tab === 'shortcuts' && (
        <ShortcutsSection
          overrides={shortcuts}
          platform={shortcutPlatform}
          primaryNumberTarget={primaryNumberTarget}
          onPrimaryNumberTarget={onPrimaryNumberTarget}
          onSet={onSetShortcut}
          onRemove={onRemoveShortcut}
          onClearAll={onClearShortcuts}
        />
      )}
      {tab === 'archived' && (
        <ArchivedSection
          sessions={sessions}
          projects={projects}
          loading={sessionsLoading}
          onOpen={onOpenSession}
          onRestore={onRestoreSession}
          onDelete={onDeleteSession}
        />
      )}
      {tab === 'claude' && <ClaudeCodeSection cwd={cwd} revision={settingsRevision} />}
      {tab === 'about' && <AboutSection webUpdateAvailable={webUpdateAvailable} />}
    </>
  );

  if (mobile) {
    if (!mobilePage) {
      return (
        <div className="mobile-settings">
          <MobileRootHeader title={t`设置`} />
          <div className="mobile-settings-scroll" data-mobile-scroll="">
            <div className="mobile-settings-index">
              {/* The phone index is the app's settings, not the desktop
                  developer console: shortcuts, CLI config and About stay on
                  the desktop surface. */}
              {TABS.filter((item) => item.id !== 'shortcuts' && item.id !== 'claude' && item.id !== 'about').map(
                (item) => {
                  const Icon = item.icon;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className="mobile-settings-row"
                      onClick={() => onMobilePageChange?.(item.id)}
                    >
                      <Icon size={19} />
                      <span>{item.label}</span>
                      <ChevronRight size={16} className="mobile-settings-chevron" />
                    </button>
                  );
                },
              )}
              {onOpenRemote && (
                <button type="button" className="mobile-settings-row" onClick={onOpenRemote}>
                  <MonitorSmartphoneIcon size={19} />
                  <span>{t`远程连接`}</span>
                  <ChevronRight size={16} className="mobile-settings-chevron" />
                </button>
              )}
              {isMobileApp() && (
                <button type="button" className="mobile-settings-row" onClick={() => location.reload()}>
                  <RefreshIcon size={19} />
                  <span>
                    {t`刷新页面`}
                    {webUpdateAvailable ? ` · ${t`有新版本`}` : ''}
                  </span>
                </button>
              )}
            </div>
          </div>
        </div>
      );
    }

    const label = TABS.find((item) => item.id === mobilePage)?.label ?? t`设置`;
    return (
      <div className="mobile-settings detail">
        <MobileDetailHeader title={label} onBack={() => onMobilePageChange?.(null)} />
        <div className="mobile-settings-scroll" data-mobile-scroll="">
          <div className="mobile-settings-content">{section}</div>
        </div>
      </div>
    );
  }

  return (
    <div className="settings-view">
      <aside className="settings-nav">
        <div className="settings-nav-head">
          <h1>{t`设置`}</h1>
        </div>
        <nav aria-label={t`设置分类`}>
          {TABS.map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                className={`settings-nav-item ${tab === item.id ? 'active' : ''}`}
                onClick={() => onTabChange(item.id)}
                aria-current={tab === item.id ? 'page' : undefined}
              >
                <Icon size={16} />
                {item.label}
              </button>
            );
          })}
        </nav>
      </aside>
      <div className="settings-content hm-scroll-reserve">
        <div className="settings-content-inner">{section}</div>
      </div>
    </div>
  );
}
