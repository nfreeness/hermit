import type { ReactNode } from 'react';
import type {
  ClaudeExtensionsOverview,
  ExtensionScope,
  ExtensionToggleRequest,
  HookInfo,
  McpServerInfo,
  PluginComponents,
  PluginInfo,
  PluginInstall,
  SkillInfo,
  SkillOverride,
} from '@hermit/protocol';
import { Input } from '../ui/Input';
import { ScrollArea } from '../ui/ScrollArea';
import { SearchIcon, XIcon } from '../Icons';
import { t } from '@lingui/core/macro';
import { i18n } from '../../i18n/core';

export type ExtensionModule = 'plugins' | 'skills' | 'hooks' | 'mcp';

export interface ExtModuleMeta {
  id: ExtensionModule;
  label: string;
  title: string;
  subtitle: string;
  searchPlaceholder: string;
}

/**
 * Everything the four module pages share. The shell owns the overview scan and
 * writes; a page renders global, built-in and per-project groups from it.
 */
export interface ExtPageContext {
  overview: ClaudeExtensionsOverview;
  title: string;
  subtitle: string;
  query: string;
  pending: ReadonlySet<string>;
  onToggle: (request: ExtensionToggleRequest, cwd: string | null) => void;
  onUninstall: (id: string, installScope: PluginInstall['installScope'], cwd: string | null) => Promise<boolean>;
  onToast: (message: string) => void;
}

export function writableScope(projectPath: string | null): 'user' | 'local' {
  return projectPath ? 'local' : 'user';
}

/** The copy Claude Code loads in this context; installs are sorted active-first. */
export function activeInstall(plugin: PluginInfo): PluginInstall | undefined {
  return plugin.installs[0];
}

export function requestKey(
  kind: ExtensionToggleRequest['kind'],
  id: string,
  scope?: ExtensionScope | null,
  cwd?: string | null,
): string {
  return `${kind}:${scope ?? ''}:${cwd ?? ''}:${id}`;
}

export function uninstallKey(id: string, installScope: PluginInstall['installScope'], cwd?: string | null): string {
  return `plugin:uninstall:${installScope}:${cwd ?? ''}:${id}`;
}

export function stripFrontmatter(text: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(text);
  return match ? text.slice(match[0].length) : text;
}

export function skillMode(skill: SkillInfo): SkillOverride | 'on' {
  return skill.override ?? 'on';
}

export function skillKeyOf(skill: SkillInfo): string {
  return `${skill.scope}:${skill.plugin ?? ''}:${skill.key}`;
}

export function mcpKey(server: McpServerInfo): string {
  return `${server.scope}:${server.name}:${server.source}`;
}

export function errorMessage(cause: unknown, fallback: string): string {
  return cause instanceof Error ? cause.message : fallback;
}

function buildModuleTabs(): ExtModuleMeta[] {
  return [
    {
      id: 'plugins',
      label: t`插件`,
      title: t`插件`,
      subtitle: t`管理全局与各项目安装的插件。`,
      searchPlaceholder: t`搜索插件`,
    },
    {
      id: 'skills',
      label: t`技能`,
      title: t`技能`,
      subtitle: t`查看全局、插件与各项目的技能。`,
      searchPlaceholder: t`搜索技能`,
    },
    {
      id: 'hooks',
      label: 'Hooks',
      title: 'Hooks',
      subtitle: t`查看全局、插件与各项目的 Hooks。`,
      searchPlaceholder: t`搜索 Hooks`,
    },
    {
      id: 'mcp',
      label: 'MCP',
      title: 'MCP',
      subtitle: t`查看为 Claude Code 提供外部工具的服务器。`,
      searchPlaceholder: t`搜索 MCP 服务器`,
    },
  ];
}

let MODULE_TABS = buildModuleTabs();

export interface SkillModeOption {
  value: SkillOverride | 'on';
  label: string;
  description: string;
}

function buildSkillModes(): SkillModeOption[] {
  return [
    { value: 'on', label: t`启用`, description: t`模型可以自动调用，也可以输入 /名称使用` },
    {
      value: 'user-invocable-only',
      label: t`仅手动`,
      description: t`模型不会自动调用，只在你输入 /名称时使用`,
    },
    { value: 'name-only', label: t`仅名称`, description: t`只向模型提供名称和描述，不加载完整说明` },
    { value: 'off', label: t`停用`, description: t`不出现在 Claude Code 中` },
  ];
}

let SKILL_MODES = buildSkillModes();

i18n.on('change', () => {
  MODULE_TABS = buildModuleTabs();
  SKILL_MODES = buildSkillModes();
});

export function moduleTabs(): ExtModuleMeta[] {
  return MODULE_TABS;
}

export function moduleMeta(id: ExtensionModule): ExtModuleMeta {
  return MODULE_TABS.find((item) => item.id === id) ?? MODULE_TABS[0];
}

export function skillModes(): SkillModeOption[] {
  return SKILL_MODES;
}

export function skillModeOption(mode: SkillOverride | 'on'): SkillModeOption | undefined {
  return SKILL_MODES.find((item) => item.value === mode);
}

export function Tag({ children, soft = false }: { children: ReactNode; soft?: boolean }) {
  return <span className={`costs-tag${soft ? ' soft' : ''}`}>{children}</span>;
}

export function ExtEmpty({ title, detail }: { title: string; detail?: string }) {
  return (
    <div className="ext-empty">
      <strong>{title}</strong>
      {detail && <p>{detail}</p>}
    </div>
  );
}

/**
 * The only scroll container of a module page. The page heading scrolls with
 * the content; the module switcher above it stays put. The phone shell hides
 * the heading because the navigation bar already names the page.
 */
export function ExtPageScaffold({
  context,
  children,
  className,
}: {
  context: ExtPageContext;
  children: ReactNode;
  /** Extra class on the content column, for a page that is a query container. */
  className?: string;
}) {
  return (
    <div className="ext-page">
      <ScrollArea align="center" className="ext-page-scroll" data-mobile-scroll="">
        <div className={className ? `ext-page-inner ${className}` : 'ext-page-inner'}>
          <header className="ext-page-head">
            <div className="ext-page-head-text">
              <h1>{context.title}</h1>
              <p>{context.subtitle}</p>
            </div>
          </header>
          {children}
        </div>
      </ScrollArea>
    </div>
  );
}

export function ExtSectionHead({ title, count }: { title: string; count?: string }) {
  return (
    <div className="ext-section-head">
      <h3>{title}</h3>
      {count && <span>{count}</span>}
    </div>
  );
}

export function ExtSearch({
  value,
  onChange,
  placeholder,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
}) {
  return (
    <div className="ext-search">
      <SearchIcon size={15} className="ext-search-icon" aria-hidden="true" />
      <Input
        value={value}
        placeholder={placeholder}
        aria-label={placeholder}
        onChange={(event) => onChange(event.target.value)}
      />
      {value && (
        <button type="button" className="ext-search-clear" aria-label={t`清空筛选`} onClick={() => onChange('')}>
          <XIcon size={14} />
        </button>
      )}
    </div>
  );
}

export function pluginSourceLabel(plugin: PluginInfo): string {
  if (plugin.source === 'builtin') return t`内置`;
  if (plugin.source === 'skills-dir') return t`技能目录`;
  return plugin.marketplace ?? t`本地插件`;
}

/** Built-in ids carry the CLI's namespace; show the human part. */
export function pluginTitle(plugin: PluginInfo): string {
  if (plugin.source !== 'builtin') return plugin.name;
  const short = plugin.name
    .replace(/^cc-plugin-/, '')
    .replace(/-/g, ' ')
    .trim();
  return short ? short.charAt(0).toUpperCase() + short.slice(1) : plugin.name;
}

export function pluginInstallLabel(install: PluginInstall): string {
  if (install.installScope === 'project') return t`项目安装`;
  if (install.installScope === 'local') return t`本机安装`;
  return t`全局安装`;
}

/** Which settings layer currently decides a plugin's switch. */
export function enabledScopeLabel(scope: ExtensionScope | null): string | null {
  if (scope === 'project') return t`项目设置`;
  if (scope === 'local') return t`本机设置`;
  if (scope === 'managed') return t`组织管理`;
  return null;
}

/** Human-readable component counts for a plugin's card and detail. */
export function pluginComponents(plugin: PluginInfo, components: PluginComponents): string[] {
  if (plugin.source === 'builtin') return [];
  const out: string[] = [];
  if (components.skills > 0) out.push(t`${components.skills} 个技能`);
  if (components.commands > 0) out.push(`${t`命令`} ${components.commands}`);
  if (components.agents > 0) out.push(`${t`代理`} ${components.agents}`);
  if (components.hooks > 0) out.push(`Hooks ${components.hooks}`);
  if (components.mcpServers > 0) out.push(`MCP ${components.mcpServers}`);
  if (components.lspServers > 0) out.push(`LSP ${components.lspServers}`);
  if (out.length === 0) out.push(t`暂无组件`);
  return out;
}

/** Where a skill or hook comes from, for a detail view where the list's group
    heading is no longer visible. */
export function originLabel(scope: ExtensionScope, projectName: string | null): string {
  if (scope === 'project' || scope === 'local') return projectName ?? t`项目`;
  if (scope === 'plugin') return t`来自插件`;
  if (scope === 'managed') return t`组织`;
  return t`全局`;
}

export function skillStatusLabel(skill: SkillInfo, projectScope: boolean): string {
  if (skill.pluginDisabled) return t`随插件停用`;
  if (skill.override === null && skill.overrideScope !== null && skill.overrideScope !== 'user' && projectScope) {
    return t`项目启用`;
  }
  if (skill.override === 'user-invocable-only') return t`仅手动`;
  if (skill.override === 'name-only') return t`仅名称`;
  if (skill.override === 'off') {
    return projectScope && skill.overrideScope !== 'user' ? t`项目停用` : t`已停用`;
  }
  return t`启用`;
}

export function pluginLabel(plugins: PluginInfo[], id: string): string {
  return plugins.find((plugin) => plugin.id === id)?.name ?? id;
}

export function hookMatches(hook: HookInfo, needle: string, plugins: PluginInfo[]): boolean {
  if (!needle) return true;
  return [
    hook.event,
    hook.matcher ?? '',
    hook.command ?? '',
    hook.scope === 'plugin' ? pluginLabel(plugins, hook.source) : '',
    hook.projectName ?? '',
  ].some((value) => value.toLowerCase().includes(needle));
}

export function mcpSourceLabel(server: McpServerInfo, plugins: PluginInfo[]): string {
  if (server.scope === 'user') return t`全局`;
  if (server.scope === 'local') return t`仅这台电脑`;
  if (server.scope === 'project') return '.mcp.json';
  if (server.scope === 'managed') return t`组织`;
  return pluginLabel(plugins, server.source);
}

export function mcpEndpoint(server: McpServerInfo): string {
  if (server.command) return [server.command, ...server.args].join(' ');
  return server.url ?? t`暂无命令或地址`;
}

export function mcpState(server: McpServerInfo): { label: string; attention: boolean; note: string | null } {
  if (server.scope === 'managed') return { label: t`由组织管理`, attention: false, note: null };
  if (server.disabledBy === 'project-disabled') {
    return { label: t`随插件停用`, attention: false, note: t`先启用所属插件后才能使用` };
  }
  if (server.disabledBy === 'approval-pending') {
    return { label: t`待允许`, attention: true, note: t`允许后 Claude Code 才能连接` };
  }
  if (!server.enabled) return { label: t`已停用`, attention: false, note: null };
  return { label: t`已启用`, attention: false, note: null };
}
