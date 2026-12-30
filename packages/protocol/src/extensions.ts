/**
 * Claude Code extensions as the CLI actually sees them.
 *
 * Hermit does not install plugins or talk to a marketplace. It reads the same
 * files Claude Code reads, shows the effective value after the user < project <
 * local merge, and writes toggles back into those files with the CLI's own
 * semantics:
 *
 * - plugin: `enabledPlugins[key] = boolean`; marketplace plugins come from
 *           `installed_plugins.json`, skills-dir plugins from
 *           `~/.claude/skills/<name>/.claude-plugin/plugin.json`, and built-ins
 *           from `enabledPlugins` keys ending in `@builtin`
 * - skill:  `skillOverrides[name] = "off" | "user-invocable-only" | "name-only"`,
 *           with an explicit `"on"` when a project has to override a lower
 *           tier that restricts the skill
 * - hooks:  only `disableAllHooks`; individual hooks have no native switch
 * - MCP:    `disabledMcpServers` in `~/.claude.json`'s project entry;
 *           `.mcp.json` approvals use `enabledMcpjsonServers` /
 *           `disabledMcpjsonServers` in `.claude/settings.local.json`
 */

import type { AgentBackend, ExtensionModuleView } from './index.js';

export type ExtensionScope = 'user' | 'project' | 'local' | 'plugin' | 'managed';

/** The four surfaces a runtime can publish extensions on. */
export type ExtensionModule = 'plugins' | 'skills' | 'hooks' | 'mcp';

/**
 * The tab order every runtime follows. A provider publishes only the modules
 * it has, and the shared modules keep this relative order across runtimes.
 */
export const EXTENSION_MODULE_ORDER = [
  'plugins',
  'skills',
  'mcp',
  'hooks',
] as const satisfies readonly ExtensionModule[];

export type SkillOverride = 'off' | 'user-invocable-only' | 'name-only';

/**
 * Where the plugin comes from. Marketplaces and the skills directory are
 * installed on disk; built-ins are registered by the CLI and only appear in
 * `enabledPlugins` once the user changes their default.
 */
export type PluginSource = 'marketplace' | 'skills-dir' | 'builtin';

export interface PluginComponents {
  skills: number;
  commands: number;
  agents: number;
  hooks: number;
  mcpServers: number;
  lspServers: number;
}

/**
 * One place a plugin is available. A marketplace plugin can be installed at
 * user, project and local scope at the same time, each with its own copy,
 * version and effective switch. Built-ins have one synthetic user entry with
 * no path, because they are bundled with the CLI instead of installed on disk.
 */
export interface PluginInstall {
  installScope: 'user' | 'project' | 'local';
  /** Project that owns a project/local install; null for user and built-ins. */
  projectPath: string | null;
  projectName: string | null;
  installPath: string | null;
  version: string | null;
  /** Effective `enabledPlugins` value in this install's context. */
  enabled: boolean;
  /** Settings layer that supplied the effective value, if any. */
  enabledScope: ExtensionScope | null;
  components: PluginComponents;
}

export interface PluginInfo {
  /** `plugin@marketplace`, exactly the key `enabledPlugins` uses. */
  id: string;
  name: string;
  marketplace: string | null;
  source: PluginSource;
  description: string | null;
  /** Whether `claude plugin uninstall` can remove any install of this plugin. */
  canUninstall: boolean;
  /** Logo of the active install, resolved by the server; null when it has none. */
  iconUrl?: string | null;
  /** Availability in the context the row is rendered for. */
  installs: PluginInstall[];
}

/** One skill inside a plugin's detail view. */
export interface PluginDetailSkill {
  name: string;
  description: string;
  path: string | null;
  enabled: boolean;
}

/** One hook a plugin declares. */
export interface PluginDetailHook {
  event: string;
  key: string;
}

/**
 * One plugin's detail, read on demand from the runtime rather than prefetched
 * with the list. Fields a runtime does not report stay empty instead of being
 * filled from another source.
 */
export interface PluginDetailView {
  id: string;
  name: string;
  displayName: string | null;
  description: string | null;
  marketplace: string;
  version: string | null;
  /** The installed-list value; the detail read's own summary is not authoritative. */
  enabled: boolean;
  /** Local marketplace path; null when the marketplace is remote. */
  path: string | null;
  skills: PluginDetailSkill[];
  hooks: PluginDetailHook[];
  mcpServers: string[];
  apps: { id: string; name: string; description: string | null }[];
}

/**
 * Claude Code's management projection of a skill.
 *
 * @deprecated The protocol-core shape is `SkillRef`; this view adds the
 * override and plugin-ownership fields the Claude extension page needs. It
 * stays unchanged during the compatibility window and is not a second skill
 * model for the composer or command panel to read.
 */
export interface SkillInfo {
  /** Display name, namespaced for plugin skills (`plugin:skill`). */
  name: string;
  /** Key used by `skillOverrides`; usually the same as `name`. */
  key: string;
  description: string | null;
  kind: 'skill' | 'command';
  scope: ExtensionScope;
  path: string;
  /** Plugin id when a plugin supplies this skill; null otherwise. */
  plugin: string | null;
  /** The owning plugin is disabled, so the skill cannot be toggled on its own. */
  pluginDisabled: boolean;
  override: SkillOverride | null;
  /** Settings scope that supplied the effective override, if any. */
  overrideScope: ExtensionScope | null;
  /** Effective values after applying the override. */
  enabled: boolean;
  modelInvocable: boolean;
  userInvocable: boolean;
}

export interface HookInfo {
  /** Stable synthetic id: scope + project/source + event + index. */
  id: string;
  event: string;
  matcher: string | null;
  scope: ExtensionScope;
  source: string;
  /**
   * Project whose settings define this hook. `null` for user-level and plugin
   * hooks, which apply to every project.
   */
  projectPath: string | null;
  projectName: string | null;
  command: string | null;
  /** Hooks have no per-entry switch in Claude Code; only `disableAllHooks`. */
  enabled: boolean;
  canToggle: false;
}

export type McpTransport = 'stdio' | 'sse' | 'http' | 'ws' | 'unknown';

export interface McpServerInfo {
  name: string;
  scope: ExtensionScope;
  source: string;
  transport: McpTransport;
  command: string | null;
  args: string[];
  url: string | null;
  enabled: boolean;
  /** Which native list currently suppresses it (`approval-pending` = not yet approved). */
  disabledBy: 'disabledMcpServers' | 'disabledMcpjsonServers' | 'approval-pending' | 'project-disabled' | null;
}

export interface ExtensionSettingsFiles {
  scope: ExtensionScope;
  path: string;
  exists: boolean;
  error?: string;
}

export interface ClaudeExtensions {
  cwd: string | null;
  generatedAt: string;
  timeZone: string;
  plugins: PluginInfo[];
  skills: SkillInfo[];
  hooks: HookInfo[];
  mcp: McpServerInfo[];
  disableAllHooks: boolean;
  /** Layer that supplied the effective `disableAllHooks` value, if any. */
  disableAllHooksScope: ExtensionScope | null;
  files: ExtensionSettingsFiles[];
}

/**
 * The delta a project adds to the global view, rendered as one group on the
 * fixed entry page. Entries inherited from global settings stay in the global
 * group, so the same plugin, skill or hook is not repeated under every
 * project. MCP is the exception: its switch is per project, so the group
 * carries every server effective there.
 */
export interface ExtensionProjectOverview {
  path: string;
  name: string;
  /** Plugins this project installs, or whose switch it overrides. */
  plugins: PluginInfo[];
  /** Skills this project defines or overrides, including those of its own plugin installs. */
  skills: SkillInfo[];
  /** Hooks this project defines, or that come from its own plugin installs. */
  hooks: HookInfo[];
  /** Every MCP server effective in this project, because the switch is per project. */
  mcp: McpServerInfo[];
  disableAllHooks: boolean;
  disableAllHooksScope: ExtensionScope | null;
}

/**
 * The whole extension surface in one scan: global and built-in rows, followed
 * by one group per project. The page has no scope picker, so a project group
 * carries the writes that used to require selecting that project.
 */
export interface ClaudeExtensionsOverview {
  generatedAt: string;
  timeZone: string;
  /** Global user installs plus built-ins. */
  plugins: PluginInfo[];
  /** User skills, commands and the skills shipped by plugins. */
  skills: SkillInfo[];
  /** User hooks plus plugin hooks. */
  hooks: HookInfo[];
  /** User-level MCP definitions, read-only; project groups carry the switch. */
  mcp: McpServerInfo[];
  disableAllHooks: boolean;
  disableAllHooksScope: ExtensionScope | null;
  projects: ExtensionProjectOverview[];
  files: ExtensionSettingsFiles[];
}

export interface ExtensionToggleRequest {
  /** Runtime that owns the extension; absent means Claude Code. */
  backend?: AgentBackend;
  kind: 'plugin' | 'skill' | 'mcp' | 'hooks';
  /** Plugin key, skill name, MCP server name, or `hooks` for the global switch. */
  id: string;
  enabled: boolean;
  /** Scope the row was rendered from; disambiguates duplicate MCP names. */
  scope?: Exclude<ExtensionScope, 'managed'>;
  cwd?: string | null;
  /**
   * Skill-only: the exact `skillOverrides` value to write. `on` removes the
   * entry, or writes an explicit `"on"` when a lower tier restricts the skill.
   */
  skillOverride?: SkillOverride | 'on';
  /**
   * Remove this override at `scope` instead of writing a value, so the item
   * follows the lower tier again. Used by plugins (`enabledPlugins`), skills
   * (`skillOverrides`) and the Hooks master switch (`disableAllHooks`).
   */
  resetOverride?: boolean;
}

export interface ExtensionToggleResult {
  ok: true;
  extensions: ClaudeExtensions;
}

/** Uninstall a marketplace plugin through the CLI's own uninstall command. */
export interface ExtensionUninstallRequest {
  /** Runtime that owns the plugin; absent means Claude Code. */
  backend?: AgentBackend;
  /** Plugin id, exactly as shown by `claude plugin list`. */
  id: string;
  /** Install record to remove; without it the first visible install is used. */
  installScope?: 'user' | 'project' | 'local';
  cwd?: string | null;
}

export interface ExtensionUninstallResult {
  ok: true;
  extensions: ClaudeExtensions;
}

/** A skill's Markdown source, read on demand for the preview dialog. */
export interface SkillContent {
  path: string;
  content: string;
  /** True when the file was longer than the preview limit. */
  truncated: boolean;
}

/* --------------------------- provider surface ---------------------------- */

/**
 * Extensions are a harness-level surface: every runtime that has one publishes
 * the same envelope, with its own payload. Claude Code's payload is the
 * existing full view; a runtime that only exposes part of the surface (Codex)
 * fills `modules` with what it really has so the page does not render empty
 * shells.
 */
export type ExtensionProviderNote =
  /** The runtime only reads its extension state; nothing here writes it. */
  | 'read_only'
  /** Configuration is edited in the runtime's own files, not in Hermit. */
  | 'config_edited_in_runtime'
  /** A reload action is available for MCP servers. */
  | 'mcp_reload_available';

/** Which write actions the provider actually implements for this surface. */
export interface ExtensionActions {
  toggle: boolean;
  uninstall: boolean;
  readSkill: boolean;
  /** Read one installed plugin's detail on demand. */
  readPlugin?: boolean;
  /** Re-read MCP configuration through the runtime, without editing it. */
  reloadMcp: boolean;
}

export type CodexSkillScope = 'user' | 'repo' | 'system' | 'admin';

/**
 * One skill as the Codex runtime lists it.
 *
 * @deprecated The protocol-core shape is `SkillRef`; this stays as the Codex
 * provider's own view during the compatibility window. `skills/list` keeps one
 * read point regardless of which projection a page renders.
 */
export interface CodexSkillInfo {
  name: string;
  /** Interface metadata: display name and a short description, when present. */
  displayName: string | null;
  description: string;
  shortDescription: string | null;
  path: string;
  scope: CodexSkillScope;
  enabled: boolean;
  /** Owning plugin id, matching the runtime's plugin summary when known. */
  pluginId: string | null;
}

export type CodexMcpRuntimeStatus =
  | 'notStarted'
  | 'starting'
  | 'connected'
  | 'authenticationRequired'
  | 'failed'
  | 'cancelled'
  | 'disabled';

/**
 * The placeholder the server puts in front of a credential it will not send.
 * Writing it back unchanged keeps the stored value instead of replacing it
 * with this text.
 */
export const MCP_REDACTED_VALUE = '[redacted]';

/** One environment variable or HTTP header in an MCP server's configuration. */
export interface McpConfigEntry {
  key: string;
  /** The stored value, or `MCP_REDACTED_VALUE` when the server hid it. */
  value: string;
  /** True when `value` is the placeholder rather than the stored secret. */
  redacted: boolean;
}

/** One MCP server as the user's configuration defines it. */
export interface McpServerConfig {
  command: string | null;
  args: string[];
  env: McpConfigEntry[];
  /** Names passed through from the runtime's own environment. */
  envVars: string[];
  cwd: string | null;
  url: string | null;
  httpHeaders: McpConfigEntry[];
  enabled: boolean;
}

/** One MCP server as the Codex runtime reports its live state. */
export interface CodexMcpServerInfo {
  name: string;
  pluginId: string | null;
  transport: 'http' | 'stdio' | 'unknown';
  /** HTTP origin of the configured endpoint; carries no credentials. */
  endpoint: string | null;
  runtimeStatus: CodexMcpRuntimeStatus | null;
  authStatus: string | null;
  /** Tool names from the runtime's catalog; empty until discovery succeeds. */
  tools: string[];
  toolsError: string | null;
  enabled: boolean;
  /**
   * True when the user's own layer defines this server, so it can be edited
   * and removed. The definition itself is read on demand for the editor and
   * never travels with the list, cached inventory or broadcasts.
   */
  userConfig?: boolean;
}

/** One configuration layer the runtime merged, in its own source order. */
export interface CodexConfigLayer {
  type: string;
  file: string | null;
  profile: string | null;
  version: string;
  disabledReason: string | null;
}

/**
 * One effective configuration key. Values are pre-rendered by the server so
 * credentials never leave it: a redacted value is replaced, not shortened.
 */
export interface CodexConfigEntry {
  key: string;
  value: string;
  redacted: boolean;
}

/** The value kinds the settings surface can render without a TOML editor. */
export type CodexConfigFieldType = 'string' | 'number' | 'boolean';

/**
 * One scalar the settings page may write, keyed by its dotted path in the
 * config (`analytics.enabled`). Only keys Hermit already surfaces are listed;
 * objects, arrays and credential-shaped keys stay read-only in `entries`.
 */
export interface CodexConfigField {
  key: string;
  value: string | number | boolean;
  type: CodexConfigFieldType;
  /** Closed set the runtime accepts, when the key has one. */
  options?: string[];
}

export interface CodexConfigView {
  layers: CodexConfigLayer[];
  entries: CodexConfigEntry[];
  /** Effective editable scalars the page can edit, with their current value. */
  fields: CodexConfigField[];
  /** Version of the user layer these edits target; null when it cannot be read. */
  version: string | null;
}

export interface CodexExtensionsView {
  cwd: string | null;
  skills: CodexSkillInfo[];
  /** Files the runtime failed to load while scanning skills. */
  skillErrors: { path: string; message: string }[];
  mcpServers: CodexMcpServerInfo[];
  config: CodexConfigView | null;
  /** Sections that failed; the arrays above are then not authoritative. */
  errors: { section: 'skills' | 'mcp' | 'config'; message: string }[];
}

interface ExtensionsSnapshotBase {
  backend: AgentBackend;
  /** False when the runtime cannot answer on this machine right now. */
  available: boolean;
  /** Why it cannot answer, in the server's fallback wording. */
  unavailableReason: string | null;
  readOnly: boolean;
  notes: ExtensionProviderNote[];
  /** Surfaces this provider really has; the page renders only these. */
  modules: ExtensionModule[];
  /**
   * The provider-neutral container. Each module carries its own kind-graded
   * items, actions and freshness; a runtime with no shape for a kind degrades
   * to `GenericExtensionItem` instead of `unknown`.
   *
   * Additive during the compatibility window: `modules` and the provider
   * payloads below stay until their consumers migrate. New clients read this.
   */
  moduleViews: ExtensionModuleView[];
  actions: ExtensionActions;
  generatedAt: string;
  /** The last successful scan; a failed refresh was kept instead of blanked. */
  stale?: boolean;
  timeZone: string;
}

export interface ClaudeExtensionsSnapshot extends ExtensionsSnapshotBase {
  backend: 'claude-code';
  claude: ClaudeExtensionsOverview;
  codex: null;
}

export interface CodexExtensionsSnapshot extends ExtensionsSnapshotBase {
  backend: 'codex';
  claude: null;
  codex: CodexExtensionsView;
}

/** The provider-neutral envelope both the list and overview endpoints return. */
export type ExtensionsSnapshot = ClaudeExtensionsSnapshot | CodexExtensionsSnapshot;

/** Read-only configuration, for the settings surface of a runtime. */
export interface ExtensionConfigSnapshot {
  backend: AgentBackend;
  available: boolean;
  unavailableReason: string | null;
  /** False when the runtime accepts structured writes from the settings page. */
  readOnly: boolean;
  config: CodexConfigView | null;
  generatedAt: string;
  timeZone: string;
}

/** One value to write into the runtime's configuration file. */
export interface ExtensionConfigEdit {
  key: string;
  value: string | number | boolean;
}

/**
 * A structured settings write. All edits go to the same user configuration
 * file in one batch; `expectedVersion` is the version the page read, so an
 * external edit in between is a conflict instead of being overwritten.
 */
export interface ExtensionConfigWriteRequest {
  backend: AgentBackend;
  cwd?: string | null;
  expectedVersion: string | null;
  edits: ExtensionConfigEdit[];
}

export interface ExtensionConfigWriteResult {
  ok: true;
  /** `okOverridden` means the write landed but a higher layer hides it. */
  status: 'ok' | 'okOverridden';
  config: ExtensionConfigSnapshot;
}

/** Re-read the runtime's MCP configuration without editing any file. */
export interface ExtensionReloadRequest {
  backend: AgentBackend;
  cwd?: string | null;
}

/**
 * Replace one existing MCP server's definition. The name is the key it is
 * stored under and is never changed by this request; no server is created.
 */
export interface McpServerWriteRequest {
  backend: AgentBackend;
  cwd?: string | null;
  name: string;
  config: McpServerConfig;
}

/** Remove one MCP server from the runtime's writable user configuration. */
export interface McpServerRemoveRequest {
  backend: AgentBackend;
  cwd?: string | null;
  name: string;
}

/** A write or reload answered with the provider's fresh view. */
export interface ExtensionMutationResult {
  ok: true;
  snapshot: ExtensionsSnapshot;
}
