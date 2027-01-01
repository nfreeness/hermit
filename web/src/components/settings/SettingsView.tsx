import { useLayoutEffect } from 'react';
import type { ReactNode } from 'react';
import { ResizeHandle } from '../layout/ResizeHandle';
import { useResizablePanel } from '../layout/useResizablePanel';
import { SIDEBAR_MAX, SIDEBAR_MIN } from '../../state/layout';
import type {
  AgentBackend,
  AgentBackendInfo,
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
  ScrollTextIcon,
  SettingsIcon,
  SquareActivityIcon,
} from '../Icons';
import { hasAvailableBackend } from '../../utils/backend-tabs';
import type { ToastNotify } from '../ui/Toast';
import { MobileDetailHeader, MobileRootHeader } from '../mobile/MobileShell';
import { HarnessLogo } from '../HarnessLogo';
import { AboutSection } from './AboutSection';
import { AppearanceSection } from './AppearanceSection';
import { ArchivedSection } from './ArchivedSection';
import { ClaudeCodeSection } from './ClaudeCodeSection';
import { CodexSection } from './CodexSection';
import { DiagnosticsSection } from './DiagnosticsSection';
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
  | 'diagnostics'
  | 'claude'
  | 'codex'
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
  /** Prompt library and the new-conversation defaults. */
  systemPrompts: SystemPromptsResponse | null;
  /**
   * Runtimes this build knows. Their presence decides the per-backend default
   * rows and the scope notice on the Claude Code section.
   */
  backends?: AgentBackendInfo[] | null;
  /** Configured default prompt per runtime; absent keys use that runtime's builtin. */
  defaultSystemPromptIds: Partial<Record<AgentBackend, string>>;
  onDefaultSystemPromptChange: (backend: AgentBackend, id: string) => void;
  onRefreshSystemPrompts: () => void;
  onToast: ToastNotify;
  projects: ProjectInfo[];
  projectMerges: ProjectMerge[];
  onUnmergeProject: (from: string) => void;
  /** The read model is still building and there is no cached list yet. */
  sessionsLoading?: boolean;
  onOpenSession: (session: SessionSummary) => void;
  onRestoreSession: (session: SessionSummary) => void;
  onDeleteSession: (session: SessionSummary) => void;
  onBack: () => void;
  /** Desktop back control and title, rendered at the top of the nav column. */
  topbar?: ReactNode;
  /** Shared window-level sidebar width; dragging clamps at its minimum. */
  sidebarWidth: number;
  onSidebarWidth: (value: number) => void;
  onResetSidebar: () => void;
  /** Phone layout: an index page, then one pushed section page at a time. */
  mobile?: boolean;
  mobilePage?: SettingsTab | null;
  onMobilePageChange?: (page: SettingsTab | null) => void;
  onOpenRemote?: () => void;
}

interface SettingsTabItem {
  id: SettingsTab;
  label: string;
  /** Line icon for app settings; runtime tabs draw `mark` instead. */
  icon?: typeof PaletteIcon;
  /** Harness source whose official product mark replaces the line icon. */
  mark?: string;
}

interface SettingsTabGroup {
  id: string;
  /** Group heading; null for the standalone entry kept at the bottom. */
  label: string | null;
  items: SettingsTabItem[];
}

function buildTabGroups(): SettingsTabGroup[] {
  return [
    {
      id: 'app',
      label: t`应用`,
      items: [
        { id: 'general', label: t`通用`, icon: SettingsIcon },
        { id: 'appearance', label: t`外观`, icon: PaletteIcon },
        { id: 'notifications', label: t`通知`, icon: BellIcon },
        { id: 'shortcuts', label: t`快捷键`, icon: KeyboardIcon },
      ],
    },
    {
      id: 'agents',
      label: t`运行时`,
      items: [
        { id: 'prompts', label: t`系统提示词`, icon: ScrollTextIcon },
        { id: 'claude', label: 'Claude Code', mark: 'claude-code' },
        { id: 'codex', label: 'Codex', mark: 'codex' },
      ],
    },
    {
      id: 'data',
      label: t`数据`,
      items: [
        { id: 'archived', label: t`归档`, icon: ArchiveIcon },
        { id: 'diagnostics', label: t`诊断`, icon: SquareActivityIcon },
      ],
    },
    {
      id: 'about-group',
      label: t`关于`,
      items: [{ id: 'about', label: t`版本与更新`, icon: InfoIcon }],
    },
  ];
}

let TAB_GROUPS = buildTabGroups();
let ALL_TABS = TAB_GROUPS.flatMap((group) => group.items);
i18n.on('change', () => {
  TAB_GROUPS = buildTabGroups();
  ALL_TABS = TAB_GROUPS.flatMap((group) => group.items);
});

/** Settings that only make sense on the desktop shell. */
const MOBILE_HIDDEN: SettingsTab[] = ['shortcuts', 'claude', 'codex'];

function TabIcon({ item, size }: { item: SettingsTabItem; size: number }) {
  if (item.mark) return <HarnessLogo source={item.mark} size={size} />;
  if (!item.icon) return null;
  const Icon = item.icon;
  return <Icon size={size} />;
}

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
  backends = null,
  defaultSystemPromptIds,
  onDefaultSystemPromptChange,
  onRefreshSystemPrompts,
  onToast,
  projects,
  projectMerges,
  onUnmergeProject,
  sessionsLoading,
  onOpenSession,
  onRestoreSession,
  onDeleteSession,
  onBack,
  topbar = null,
  sidebarWidth,
  onSidebarWidth,
  onResetSidebar,
  mobile = false,
  mobilePage = null,
  onMobilePageChange,
  onOpenRemote,
}: Props) {
  // Layout effect: the page is visible to the user (and to automation) as soon
  // as it commits; a passive effect can leave a frame where Escape is lost.
  useLayoutEffect(() => {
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

  // Codex's settings tab exists only when this machine can start it: an old
  // server that never reports it, or a machine without the CLI, must not grow
  // a dead entry. A tab restored from another machine falls back to general
  // instead of rendering an empty page.
  const hasCodex = hasAvailableBackend(backends, 'codex');
  // Unknown (the list has not arrived) is not "unavailable": keep a restored
  // section alive so the shell and its content agree, and let the App settle it
  // once the answer is known. Only the nav waits for the answer.
  const codexUnavailable = backends !== null && !hasCodex;
  // Filtering happens per group: a group that loses every item disappears with
  // its heading instead of leaving an empty section in the nav.
  const visibleGroups = TAB_GROUPS.map((group) => ({
    ...group,
    items: group.items.filter((item) => item.id !== 'codex' || hasCodex),
  })).filter((group) => group.items.length > 0);

  const sidebarResize = useResizablePanel({
    value: sidebarWidth,
    min: SIDEBAR_MIN,
    max: SIDEBAR_MAX,
    axis: 'x',
    onChange: onSidebarWidth,
    onReset: onResetSidebar,
  });
  // The phone index is the app's settings, not the desktop developer console.
  const mobileGroups = visibleGroups
    .map((group) => ({
      ...group,
      items: group.items.filter((item) => !MOBILE_HIDDEN.includes(item.id)),
    }))
    .filter((group) => group.items.length > 0);
  const activeTab = tab === 'codex' && codexUnavailable ? 'general' : tab;
  // The phone pushes one section at a time; a section that is no longer
  // available reads as the index page instead of an empty detail shell.
  const page = mobilePage === 'codex' && codexUnavailable ? null : mobilePage;

  const section = (
    <>
      {activeTab === 'general' && (
        <GeneralSection
          mobile={mobile}
          display={display}
          onChange={onDisplay}
          projectVisibility={projectVisibility}
          onProjectVisibility={onProjectVisibility}
          projects={projects}
          projectMerges={projectMerges}
          onUnmergeProject={onUnmergeProject}
        />
      )}
      {activeTab === 'prompts' && (
        <SystemPromptsSection
          prompts={systemPrompts}
          backends={backends ?? []}
          defaultPromptIds={defaultSystemPromptIds}
          onDefaultChange={onDefaultSystemPromptChange}
          onRefresh={onRefreshSystemPrompts}
          onToast={onToast}
        />
      )}
      {activeTab === 'appearance' && (
        <AppearanceSection
          appearance={appearance}
          onThemeFamily={onThemeFamily}
          onThemeMode={onThemeMode}
          onUiFontSize={onUiFontSize}
          onCodeFontSize={onCodeFontSize}
        />
      )}
      {activeTab === 'notifications' && (
        <NotificationsSection notifications={notifications} onChange={onNotifications} />
      )}
      {activeTab === 'shortcuts' && (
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
      {activeTab === 'archived' && (
        <ArchivedSection
          projects={projects}
          loading={sessionsLoading}
          onOpen={onOpenSession}
          onRestore={onRestoreSession}
          onDelete={onDeleteSession}
        />
      )}
      {activeTab === 'diagnostics' && <DiagnosticsSection onToast={onToast} />}
      {activeTab === 'claude' && <ClaudeCodeSection cwd={cwd} projects={projects} revision={settingsRevision} />}
      {activeTab === 'codex' && <CodexSection cwd={cwd} revision={settingsRevision} />}
      {activeTab === 'about' && <AboutSection webUpdateAvailable={webUpdateAvailable} />}
    </>
  );

  if (mobile) {
    if (!page) {
      return (
        <div className="mobile-settings">
          <MobileRootHeader title={t`设置`} />
          <div className="mobile-settings-scroll" data-mobile-scroll="">
            <div className="mobile-settings-index">
              {mobileGroups.map((group) => (
                <div key={group.id} className="mobile-settings-group">
                  {group.label && <div className="mobile-settings-group-label">{group.label}</div>}
                  {group.items.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      className="mobile-settings-row"
                      onClick={() => onMobilePageChange?.(item.id)}
                    >
                      <TabIcon item={item} size={19} />
                      <span className="mobile-settings-label">{item.label}</span>
                      {item.id === 'about' && webUpdateAvailable ? (
                        <span className="mobile-settings-note">{t`有新版本`}</span>
                      ) : (
                        <ChevronRight size={16} className="mobile-settings-chevron" />
                      )}
                    </button>
                  ))}
                </div>
              ))}
              <div className="mobile-settings-group">
                {onOpenRemote && (
                  <button type="button" className="mobile-settings-row" onClick={onOpenRemote}>
                    <MonitorSmartphoneIcon size={19} />
                    <span className="mobile-settings-label">{t`远程连接`}</span>
                    <ChevronRight size={16} className="mobile-settings-chevron" />
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      );
    }

    const label = ALL_TABS.find((item) => item.id === page)?.label ?? t`设置`;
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
        {topbar}
        <nav className="sidebar-scroll hm-scroll-reserve" aria-label={t`设置分类`}>
          {visibleGroups.map((group) => (
            <div key={group.id} className="settings-nav-group">
              {group.label && <div className="settings-nav-label">{group.label}</div>}
              {group.items.map((item) => (
                <button
                  key={item.id}
                  className={`settings-nav-item ${activeTab === item.id ? 'active' : ''}`}
                  onClick={() => onTabChange(item.id)}
                  aria-current={activeTab === item.id ? 'page' : undefined}
                >
                  <TabIcon item={item} size={15} />
                  {item.label}
                </button>
              ))}
            </div>
          ))}
        </nav>
      </aside>
      <ResizeHandle
        orientation="vertical"
        label={t`调整主侧栏宽度`}
        value={sidebarWidth}
        min={SIDEBAR_MIN}
        max={SIDEBAR_MAX}
        dragging={sidebarResize.dragging}
        onPointerDown={sidebarResize.onPointerDown}
        onKeyDown={sidebarResize.onKeyDown}
        onDoubleClick={sidebarResize.onDoubleClick}
        className="sidebar-resizer settings-resizer"
      />
      <div className="settings-main">
        <div className="settings-content-header" />
        <div className="settings-content hm-scroll-reserve">
          <div className="settings-content-inner">{section}</div>
        </div>
      </div>
    </div>
  );
}
