import { useEffect, useState, type ReactNode } from 'react';
import type {
  AgentBackend,
  CodexMcpRuntimeStatus,
  CodexMcpServerInfo,
  CodexSkillInfo,
  CodexSkillScope,
  ExtensionItem,
  ExtensionModule,
  ExtensionModuleGroup,
  ExtensionModuleView,
  ExtensionScope,
  ExtensionToggleRequest,
  HookExtensionItem,
  HookInfo,
  McpExtensionItem,
  McpServerConfig,
  McpServerInfo,
  PluginComponents,
  PluginExtensionItem,
  PluginInfo,
  PluginInstall,
  SkillExtensionItem,
  SkillInfo,
  SkillOverride,
} from '@hermit/protocol';
import { Button } from '../ui/Button';
import { Input } from '../ui/Input';
import { ScrollArea } from '../ui/ScrollArea';
import { Skeleton } from '../ui/Skeleton';
import { PuzzleIcon, SearchIcon, XIcon } from '../Icons';
import { t } from '@lingui/core/macro';
import { i18n } from '../../i18n/core';

export type { ExtensionModule };

interface ExtModuleMeta {
  id: ExtensionModule;
  label: string;
  searchPlaceholder: string;
}

export function writableScope(projectPath: string | null): 'user' | 'local' {
  return projectPath ? 'local' : 'user';
}

/** The copy Claude Code loads in this context; installs are sorted active-first. */
export function activeInstall(plugin: PluginInfo): PluginInstall | undefined {
  return plugin.installs[0];
}

/**
 * A plugin's own logo, with a generic puzzle glyph as the fallback. Both themes
 * are rendered and CSS picks one by `data-theme`, so no theme value has to be
 * threaded through the page.
 */
export function PluginIcon({
  iconUrl,
  iconUrlDark,
  className,
}: {
  iconUrl?: string | null;
  iconUrlDark?: string | null;
  className?: string;
}) {
  const [lightFailed, setLightFailed] = useState(false);
  const [darkFailed, setDarkFailed] = useState(false);

  // A refreshed snapshot can hand the card a new URL; the failure state
  // belongs to the old one, so both flags reset together.
  useEffect(() => {
    setLightFailed(false);
    setDarkFailed(false);
  }, [iconUrl, iconUrlDark]);

  const lightSrc = !lightFailed ? (iconUrl ?? iconUrlDark ?? null) : null;
  const darkSrc = !darkFailed ? (iconUrlDark ?? null) : null;
  const classes = [
    'ext-plugin-glyph',
    lightSrc || darkSrc ? 'has-icon' : '',
    darkSrc ? 'has-dark' : '',
    lightFailed && darkSrc ? 'light-failed' : '',
    darkFailed && lightSrc ? 'dark-failed' : '',
    className ?? '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <span className={classes} aria-hidden="true">
      {lightSrc || darkSrc ? (
        <>
          {lightSrc && (
            <img
              className="ext-plugin-icon-light"
              src={lightSrc}
              alt=""
              loading="lazy"
              onError={() => setLightFailed(true)}
            />
          )}
          {darkSrc && (
            <img
              className="ext-plugin-icon-dark"
              src={darkSrc}
              alt=""
              loading="lazy"
              onError={() => setDarkFailed(true)}
            />
          )}
        </>
      ) : (
        <PuzzleIcon size={16} />
      )}
    </span>
  );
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

export function mcpWriteKey(name: string): string {
  return `mcp:write:${name}`;
}

export function mcpRemoveKey(name: string): string {
  return `mcp:remove:${name}`;
}

/** What one module page receives; nothing here names a runtime. */
export interface ModulePageProps {
  view: ExtensionModuleView;
  /** The runtime whose rows these are; used as an API identity, not a branch. */
  backend: AgentBackend;
  /** Sibling views, for cross-module labels such as a hook's plugin name. */
  modules: ExtensionModuleView[];
  /** The whole surface is read-only on this runtime. */
  readOnly: boolean;
  query: string;
  pending: ReadonlySet<string>;
  onToggle: (request: ExtensionToggleRequest, cwd: string | null) => void;
  onUninstall: (id: string, installScope: PluginInstall['installScope'], cwd: string | null) => Promise<boolean>;
  /** Replace or remove one MCP server the user's own config defines. */
  onWriteMcp: (name: string, config: McpServerConfig) => Promise<boolean>;
  onRemoveMcp: (name: string) => Promise<boolean>;
  onToast: (message: string) => void;
}

/** The groups a module declares; one group when the provider omitted them. */
export function moduleGroups(view: ExtensionModuleView): ExtensionModuleGroup[] {
  return view.groups?.length ? view.groups : [{ id: 'default', label: '', path: null }];
}

export function moduleHasAction(view: ExtensionModuleView, id: string): boolean {
  return view.actions.some((entry) => entry.id === id);
}

export function isPluginItem(item: ExtensionItem): item is PluginExtensionItem {
  return item.kind === 'plugin';
}

export function isSkillItem(item: ExtensionItem): item is SkillExtensionItem {
  return item.kind === 'skill';
}

export function isHookItem(item: ExtensionItem): item is HookExtensionItem {
  return item.kind === 'hook';
}

export function isMcpItem(item: ExtensionItem): item is McpExtensionItem {
  return item.kind === 'mcp';
}

/** Claude's management skill row; Codex reports only display metadata. */
export function isClaudeSkill(skill: SkillInfo | CodexSkillInfo | undefined): skill is SkillInfo {
  return Boolean(skill && 'key' in skill);
}

/**
 * Codex's skill row: plugin ownership and scope, but no `skillOverrides` key.
 * The two providers' detail dialogs differ, so the page picks by this shape.
 */
export function isCodexSkill(skill: SkillInfo | CodexSkillInfo | undefined): skill is CodexSkillInfo {
  return Boolean(skill && 'pluginId' in skill && !('key' in skill));
}

/** Claude's management MCP row; Codex reports runtime status instead. */
export function isClaudeMcp(server: McpServerInfo | CodexMcpServerInfo | undefined): server is McpServerInfo {
  return Boolean(server && 'scope' in server);
}

export function isCodexMcp(server: McpServerInfo | CodexMcpServerInfo | undefined): server is CodexMcpServerInfo {
  return Boolean(server && 'runtimeStatus' in server);
}

/** A group's display label; known provider tokens are translated here. */
export function extensionGroupLabel(group: ExtensionModuleGroup): string {
  if (group.label === 'global') return t`全局`;
  if (group.label === 'plugin') return t`来自插件`;
  if (group.label === 'managed') return t`组织`;
  if (group.label === 'runtime') return t`运行时`;
  if (group.label === 'servers') return t`服务器`;
  if (group.label.startsWith('scope:')) {
    const scope = group.label.slice('scope:'.length);
    if (scope === 'user' || scope === 'repo' || scope === 'system' || scope === 'admin') {
      return codexSkillScopeLabel(scope);
    }
  }
  return group.label;
}

/** Plugin ids are global; a hook or MCP row shows the plugin's display name. */
export function pluginNameFromModules(modules: ExtensionModuleView[], id: string): string {
  const plugins = modules.find((view) => view.kind === 'plugins');
  const item = plugins?.items.find(
    (entry): entry is PluginExtensionItem => isPluginItem(entry) && (entry.pluginId ?? entry.detail?.id) === id,
  );
  return item?.detail?.name ?? item?.title ?? id;
}

export function stripFrontmatter(text: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(text);
  return match ? text.slice(match[0].length) : text;
}

export function skillMode(skill: SkillInfo): SkillOverride | 'on' {
  return skill.override ?? 'on';
}

export function errorMessage(cause: unknown, fallback: string): string {
  return cause instanceof Error ? cause.message : fallback;
}

function buildModuleTabs(): ExtModuleMeta[] {
  return [
    {
      id: 'plugins',
      label: t`插件`,
      searchPlaceholder: t`搜索插件`,
    },
    {
      id: 'skills',
      label: t`技能`,
      searchPlaceholder: t`搜索技能`,
    },
    {
      id: 'mcp',
      label: 'MCP',
      searchPlaceholder: t`搜索 MCP 服务器`,
    },
    {
      id: 'hooks',
      label: 'Hooks',
      searchPlaceholder: t`搜索 Hooks`,
    },
  ];
}

let MODULE_TABS = buildModuleTabs();

interface SkillModeOption {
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
    { value: 'off', label: t`停用`, description: t`停用后不再提供给模型` },
  ];
}

let SKILL_MODES = buildSkillModes();

i18n.on('change', () => {
  MODULE_TABS = buildModuleTabs();
  SKILL_MODES = buildSkillModes();
});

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
 * The only scroll container of a module page. The module switcher above it
 * stays put while this scrolls.
 */
export function ExtPageScaffold({
  children,
  className,
}: {
  children: ReactNode;
  /** Extra class on the content column, for a page that is a query container. */
  className?: string;
}) {
  return (
    <div className="ext-page">
      <ScrollArea align="center" className="ext-page-scroll" data-mobile-scroll="">
        <div className={className ? `ext-page-inner ${className}` : 'ext-page-inner'}>{children}</div>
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

/** A module's rows before they land, in the shape that module will draw. */
export function ExtensionsSkeleton({ kind, label }: { kind: string; label: string }) {
  return (
    <ExtPageScaffold>
      <div className="ext-skeleton" role="status" aria-busy="true" aria-label={label}>
        {kind === 'hooks' ? (
          <HookRowsSkeleton />
        ) : kind === 'mcp' ? (
          <McpRowsSkeleton />
        ) : (
          [0, 1].map((group) => (
            <section className="ext-section" key={group}>
              <div className="ext-section-head">
                <Skeleton width={group === 0 ? 72 : 56} height={15} />
                <Skeleton width={44} height={12} />
              </div>
              <div className="ext-row-grid">
                {Array.from({ length: group === 0 ? 6 : 4 }, (_, index) => (
                  <article className="ext-row-card" key={index}>
                    <Skeleton width={32} height={32} radius={8} />
                    <div className="ext-row-main">
                      <Skeleton width={`${44 + ((index * 7) % 22)}%`} height={13} />
                      <Skeleton width={`${58 + ((index * 9) % 26)}%`} height={10} />
                    </div>
                    <Skeleton width={30} height={18} radius={9} />
                  </article>
                ))}
              </div>
            </section>
          ))
        )}
      </div>
    </ExtPageScaffold>
  );
}

function McpRowsSkeleton() {
  return (
    <section className="ext-section">
      <div className="ext-section-head">
        <Skeleton width={64} height={15} />
        <Skeleton width={40} height={12} />
      </div>
      <div className="ext-mcp-table">
        {Array.from({ length: 5 }, (_, index) => (
          <div className="ext-mcp-row" key={index}>
            <div className="ext-mcp-main">
              <Skeleton width={`${28 + ((index * 7) % 20)}%`} height={13} />
              <Skeleton width={`${46 + ((index * 9) % 26)}%`} height={10} />
            </div>
            <Skeleton width={30} height={18} radius={9} />
          </div>
        ))}
      </div>
    </section>
  );
}

function HookRowsSkeleton() {
  return (
    <section className="ext-section">
      <div className="ext-section-head">
        <Skeleton width={64} height={15} />
        <Skeleton width={40} height={12} />
      </div>
      <div className="ext-hook-table">
        {Array.from({ length: 5 }, (_, index) => (
          <div className="ext-hook-row" key={index}>
            <div className="ext-hook-cell">
              <Skeleton width="58%" height={12} />
            </div>
            <div className="ext-hook-cell">
              <Skeleton width="46%" height={12} />
            </div>
            <div className="ext-hook-cell">
              <Skeleton width={`${54 + ((index * 9) % 30)}%`} height={12} />
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

/**
 * The head every detail surface shares: name, optional version, description
 * and tags on the left; switches and the close button on the right. The close
 * button belongs here so every detail closes from the same corner.
 */
export function ExtDetailHead({
  title,
  version,
  description,
  tags,
  actions,
  onClose,
  level = 2,
}: {
  title: ReactNode;
  version?: string | null;
  description?: ReactNode;
  tags?: ReactNode;
  actions?: ReactNode;
  /** Renders the detail's close button in the top-right corner. */
  onClose?: () => void;
  level?: 2 | 3;
}) {
  const Heading = level === 2 ? 'h2' : 'h3';
  return (
    <div className="ext-skill-head">
      <div className="ext-skill-heading">
        <Heading className="ext-skill-title">
          {title}
          {version && <span className="ext-version">v{version}</span>}
        </Heading>
        {description && <p className="ext-skill-desc">{description}</p>}
        {tags && <div className="ext-skill-tags">{tags}</div>}
      </div>
      {(actions || onClose) && (
        <div className="ext-skill-actions">
          {actions}
          {onClose && (
            <Button variant="icon" aria-label={t`关闭`} onClick={onClose}>
              <XIcon size={16} />
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

export function ExtSearch({
  value,
  onChange,
  placeholder,
  autoFocus = false,
  large = false,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  /** The phone keeps search behind a header toggle; expanding it focuses it. */
  autoFocus?: boolean;
  /** Page-toolbar step, matching the runtime select and the tab strip. */
  large?: boolean;
}) {
  return (
    <div className="ext-search">
      <SearchIcon size={large ? 16 : 15} className="ext-search-icon" aria-hidden="true" />
      <Input
        value={value}
        placeholder={placeholder}
        aria-label={placeholder}
        autoFocus={autoFocus}
        large={large}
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

function pluginLabel(plugins: PluginInfo[], id: string): string {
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
    return { label: t`待允许`, attention: true, note: t`允许后运行时才能连接` };
  }
  if (!server.enabled) return { label: t`已停用`, attention: false, note: null };
  return { label: t`已启用`, attention: false, note: null };
}

/* ------------------------------ Codex labels ------------------------------ */

export function codexSkillScopeLabel(scope: CodexSkillScope): string {
  if (scope === 'repo') return t`项目`;
  if (scope === 'system') return t`系统`;
  if (scope === 'admin') return t`管理员`;
  return t`全局`;
}

/** Connection state belongs to a thread runtime; a scan without one has none. */
export function codexMcpStatusLabel(status: CodexMcpRuntimeStatus | null): {
  label: string;
  attention: boolean;
} {
  if (status === 'connected') return { label: t`已连接`, attention: false };
  if (status === 'starting') return { label: t`启动中`, attention: false };
  if (status === 'authenticationRequired') return { label: t`需要登录`, attention: true };
  if (status === 'failed') return { label: t`连接失败`, attention: true };
  if (status === 'cancelled') return { label: t`已取消`, attention: false };
  if (status === 'disabled') return { label: t`已停用`, attention: false };
  if (status === 'notStarted') return { label: t`未启动`, attention: false };
  return { label: t`未连接`, attention: false };
}

/** The runtime's auth enum, in the UI's words; unknown values stay literal. */
export function codexMcpAuthLabel(status: string | null): string {
  if (status === 'oAuth') return 'OAuth';
  if (status === 'bearerToken') return t`Bearer 令牌`;
  if (status === 'notLoggedIn') return t`未登录`;
  if (status === 'unsupported') return t`无需认证`;
  return t`未知认证`;
}
