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

export type ExtensionScope = 'user' | 'project' | 'local' | 'plugin' | 'managed';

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
  /** Availability in the context the row is rendered for. */
  installs: PluginInstall[];
}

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
