/**
 * Where each preference belongs.
 *
 * This is the single source of truth for the account / device / window split.
 * It does not generate UI copy: settings sections keep their hand-written
 * explanations, and a unit test checks that each `(key, part)` is registered
 * exactly once.
 *
 * `part` exists because one storage key can carry two different lifetimes: the
 * live value of a window (`sessionStorage`) and the default a new window starts
 * from (`localStorage`). Those must be described separately.
 */

type PreferenceScope = 'account' | 'device' | 'window';
type PreferencePart = 'live' | 'default';
type SettingsSection =
  | 'general'
  | 'appearance'
  | 'notifications'
  | 'shortcuts'
  | 'prompts'
  | 'archived'
  | 'claude'
  | 'about';

interface ScopeEntry {
  /** Dotted field name, e.g. `appearance` or `layout.live`. */
  key: string;
  part: PreferencePart;
  scope: PreferenceScope;
  /** Settings tab that owns the control, when it has one. */
  section: SettingsSection;
  /** Whether this refactor actually moved it into the device store. */
  migrated: boolean;
}

export const PREFERENCE_SCOPES: readonly ScopeEntry[] = [
  // Account: the same on every device.
  { key: 'defaultModel', part: 'default', scope: 'account', section: 'general', migrated: false },
  { key: 'lastModel', part: 'default', scope: 'account', section: 'general', migrated: false },
  { key: 'lastBackend', part: 'default', scope: 'account', section: 'general', migrated: false },
  { key: 'lastSelection', part: 'default', scope: 'account', section: 'general', migrated: false },
  { key: 'pinnedBackends', part: 'default', scope: 'account', section: 'general', migrated: false },
  {
    key: 'lastPermissionMode',
    part: 'default',
    scope: 'account',
    section: 'general',
    migrated: false,
  },
  { key: 'lastEffort', part: 'default', scope: 'account', section: 'general', migrated: false },
  {
    key: 'defaultSystemPromptIds',
    part: 'default',
    scope: 'account',
    section: 'prompts',
    migrated: false,
  },
  { key: 'projectOrder', part: 'default', scope: 'account', section: 'general', migrated: false },
  { key: 'pinnedOrder', part: 'default', scope: 'account', section: 'general', migrated: false },
  { key: 'sessionSortMode', part: 'default', scope: 'account', section: 'general', migrated: false },
  {
    key: 'projectSessionOrder',
    part: 'default',
    scope: 'account',
    section: 'general',
    migrated: false,
  },
  { key: 'sidebarSections', part: 'default', scope: 'account', section: 'general', migrated: false },
  { key: 'sidebarBlockOrder', part: 'default', scope: 'account', section: 'general', migrated: false },
  { key: 'sidebarNavOrder', part: 'default', scope: 'account', section: 'general', migrated: false },
  { key: 'sidebarNavHidden', part: 'default', scope: 'account', section: 'general', migrated: false },
  {
    key: 'preferencesRevision',
    part: 'default',
    scope: 'account',
    section: 'general',
    migrated: false,
  },
  { key: 'preferencesEpoch', part: 'default', scope: 'account', section: 'general', migrated: false },
  {
    key: 'projectVisibility',
    part: 'default',
    scope: 'account',
    section: 'general',
    migrated: false,
  },
  {
    key: 'hiddenProjects',
    part: 'default',
    scope: 'account',
    section: 'general',
    migrated: false,
  },
  {
    key: 'projectMerges',
    part: 'default',
    scope: 'account',
    section: 'general',
    migrated: false,
  },
  { key: 'shortcuts', part: 'default', scope: 'account', section: 'shortcuts', migrated: false },
  { key: 'projects', part: 'default', scope: 'account', section: 'general', migrated: false },
  { key: 'archived', part: 'default', scope: 'account', section: 'archived', migrated: false },
  { key: 'unread', part: 'default', scope: 'account', section: 'general', migrated: false },
  { key: 'claudeSettings', part: 'default', scope: 'account', section: 'claude', migrated: false },

  // Device: this screen, this input, this OS capability.
  { key: 'locale', part: 'default', scope: 'device', section: 'general', migrated: true },
  { key: 'appearance', part: 'default', scope: 'device', section: 'appearance', migrated: true },
  { key: 'display', part: 'default', scope: 'device', section: 'general', migrated: true },
  {
    key: 'notifications',
    part: 'default',
    scope: 'device',
    section: 'notifications',
    migrated: true,
  },
  {
    key: 'primaryNumberShortcutTarget',
    part: 'default',
    scope: 'device',
    section: 'shortcuts',
    migrated: true,
  },
  { key: 'usage.timeZone', part: 'default', scope: 'device', section: 'general', migrated: false },
  { key: 'layout', part: 'default', scope: 'device', section: 'general', migrated: false },
  { key: 'sidebar.expanded', part: 'default', scope: 'device', section: 'general', migrated: false },
  { key: 'sidebar.groups', part: 'default', scope: 'device', section: 'general', migrated: false },
  { key: 'sidebar.collapsedSections', part: 'default', scope: 'device', section: 'general', migrated: false },
  { key: 'sidebar.activityGroups', part: 'default', scope: 'device', section: 'general', migrated: false },
  { key: 'sidebar.phoneOpen', part: 'default', scope: 'device', section: 'general', migrated: false },
  { key: 'rightPanel', part: 'default', scope: 'device', section: 'general', migrated: false },
  { key: 'session.current', part: 'default', scope: 'device', section: 'general', migrated: false },
  { key: 'drafts', part: 'default', scope: 'device', section: 'general', migrated: false },

  // Window: only the current view. None of these are migrated by this refactor.
  { key: 'session.current', part: 'live', scope: 'window', section: 'general', migrated: false },
  { key: 'session.scroll', part: 'live', scope: 'window', section: 'general', migrated: false },
  { key: 'search', part: 'live', scope: 'window', section: 'general', migrated: false },
  { key: 'layout', part: 'live', scope: 'window', section: 'general', migrated: false },
  { key: 'rightPanel', part: 'live', scope: 'window', section: 'general', migrated: false },
  { key: 'sidebar.expanded', part: 'live', scope: 'window', section: 'general', migrated: false },
  { key: 'sidebar.groups', part: 'live', scope: 'window', section: 'general', migrated: false },
  { key: 'sidebar.collapsedSections', part: 'live', scope: 'window', section: 'general', migrated: false },
  { key: 'sidebar.activityGroups', part: 'live', scope: 'window', section: 'general', migrated: false },
  { key: 'sidebar.phoneOpen', part: 'live', scope: 'window', section: 'general', migrated: false },
  { key: 'terminal.tabs', part: 'live', scope: 'window', section: 'general', migrated: false },
  { key: 'terminal.owner', part: 'live', scope: 'window', section: 'general', migrated: false },
  { key: 'questionDrafts', part: 'live', scope: 'window', section: 'general', migrated: false },
  { key: 'drafts.live', part: 'live', scope: 'window', section: 'general', migrated: false },
];
