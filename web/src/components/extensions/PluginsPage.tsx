import { useState } from 'react';
import type { ClaudeExtensionsOverview, ExtensionToggleRequest, PluginInfo, PluginInstall } from '@hermit/protocol';
import { Switch } from '../ui/Switch';
import { t } from '@lingui/core/macro';
import {
  ExtEmpty,
  ExtPageScaffold,
  ExtSectionHead,
  Tag,
  activeInstall,
  enabledScopeLabel,
  pluginComponents,
  pluginInstallLabel,
  pluginSourceLabel,
  pluginTitle,
  requestKey,
  writableScope,
  type ExtPageContext,
} from './shared';
import { PluginDialog } from './PluginDialog';

interface PreviewTarget {
  id: string;
  /** Write context: null for the global group, the project path otherwise. */
  targetPath: string | null;
}

/** Every copy of one plugin across the overview, deduped by scope + project. */
function copiesOf(overview: ClaudeExtensionsOverview, id: string): PluginInstall[] {
  const rank: Record<PluginInstall['installScope'], number> = { user: 0, project: 1, local: 2 };
  const seen = new Set<string>();
  const out: PluginInstall[] = [];
  const add = (plugin: PluginInfo) => {
    if (plugin.id !== id) return;
    for (const install of plugin.installs) {
      const key = `${install.installScope}:${install.projectPath ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(install);
    }
  };
  for (const plugin of overview.plugins) add(plugin);
  for (const project of overview.projects) {
    for (const plugin of project.plugins) add(plugin);
  }
  return out.sort(
    (a, b) =>
      rank[a.installScope] - rank[b.installScope] ||
      (a.projectName ?? '').localeCompare(b.projectName ?? '') ||
      (a.projectPath ?? '').localeCompare(b.projectPath ?? ''),
  );
}

function PluginCard({
  plugin,
  install,
  targetPath,
  copyCount,
  pending,
  onToggle,
  onOpen,
}: {
  plugin: PluginInfo;
  install: PluginInstall;
  /** Layer the switch writes: null is the user layer, a path is the local layer. */
  targetPath: string | null;
  copyCount: number;
  pending: ReadonlySet<string>;
  onToggle: (request: ExtensionToggleRequest, cwd: string | null) => void;
  onOpen: () => void;
}) {
  const writeScope = writableScope(targetPath);
  const toggleKey = requestKey('plugin', plugin.id, writeScope, targetPath);
  const title = pluginTitle(plugin);
  const control = enabledScopeLabel(install.enabledScope);
  const components = pluginComponents(plugin, install.components);
  const isBuiltin = plugin.source === 'builtin';
  const showInstall = !isBuiltin;
  const showCopyCount = !isBuiltin && copyCount > 1;
  const hasTags = showInstall || showCopyCount || control !== null;

  return (
    <article className={`ext-plugin-card${install.enabled ? '' : ' is-off'}`}>
      <button type="button" className="ext-plugin-open" aria-label={t`查看 ${title} 详情`} onClick={onOpen} />
      <div className="ext-plugin-card-head">
        <span className="ext-plugin-glyph" aria-hidden="true">
          {title.slice(0, 1).toUpperCase()}
        </span>
        <div className="ext-plugin-ident">
          <h4>
            <span className="ext-plugin-name">{title}</span>
          </h4>
          <span>
            {pluginSourceLabel(plugin)}
            {install.version && <span className="ext-version">v{install.version}</span>}
          </span>
        </div>
        <div
          className="ext-plugin-control"
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
        >
          <Switch
            checked={install.enabled}
            disabled={pending.has(toggleKey)}
            label={t`${install.enabled ? t`停用` : t`启用`} ${title}`}
            onChange={(next) =>
              onToggle({ kind: 'plugin', id: plugin.id, enabled: next, scope: writeScope }, targetPath)
            }
          />
        </div>
      </div>
      {(plugin.description || isBuiltin) && (
        <p className="ext-plugin-desc">{plugin.description ?? t`随 Claude Code 提供`}</p>
      )}
      {(components.length > 0 || hasTags) && (
        <div className="ext-plugin-foot">
          {components.length > 0 && (
            <div className="ext-components">
              {components.map((label) => (
                <span key={label}>{label}</span>
              ))}
            </div>
          )}
          {hasTags && (
            <div className="ext-plugin-tags">
              {showInstall && <Tag soft>{pluginInstallLabel(install)}</Tag>}
              {showCopyCount && <Tag soft>{t`${copyCount} 份安装`}</Tag>}
              {control && <Tag>{control}</Tag>}
            </div>
          )}
        </div>
      )}
    </article>
  );
}

function PluginItems({
  plugins,
  targetPath,
  copyCounts,
  pending,
  onToggle,
  onOpen,
}: {
  plugins: PluginInfo[];
  targetPath: string | null;
  copyCounts: ReadonlyMap<string, number>;
  pending: ReadonlySet<string>;
  onToggle: (request: ExtensionToggleRequest, cwd: string | null) => void;
  onOpen: (plugin: PluginInfo) => void;
}) {
  return (
    <div className="ext-plugin-grid">
      {plugins.map((plugin) => {
        const install = activeInstall(plugin);
        if (!install) return null;
        return (
          <PluginCard
            key={plugin.id}
            plugin={plugin}
            install={install}
            targetPath={targetPath}
            copyCount={copyCounts.get(plugin.id) ?? 1}
            pending={pending}
            onToggle={onToggle}
            onOpen={() => onOpen(plugin)}
          />
        );
      })}
    </div>
  );
}

function matches(plugin: PluginInfo, needle: string): boolean {
  return (
    !needle ||
    plugin.name.toLowerCase().includes(needle) ||
    plugin.id.toLowerCase().includes(needle) ||
    pluginTitle(plugin).toLowerCase().includes(needle) ||
    (plugin.description ?? '').toLowerCase().includes(needle)
  );
}

export function PluginsPage(context: ExtPageContext) {
  const { overview, query, pending, onToggle, onUninstall, onToast } = context;
  const [preview, setPreview] = useState<PreviewTarget | null>(null);

  const needle = query.trim().toLowerCase();
  const match = (plugin: PluginInfo) => matches(plugin, needle);

  const copyCounts = new Map<string, number>();
  const countCopies = (id: string): number => {
    const known = copyCounts.get(id);
    if (known !== undefined) return known;
    const count = copiesOf(overview, id).length;
    copyCounts.set(id, count);
    return count;
  };
  for (const plugin of overview.plugins) countCopies(plugin.id);
  for (const project of overview.projects) {
    for (const plugin of project.plugins) countCopies(plugin.id);
  }

  // Built-ins belong to the global group but come after installed plugins, so
  // the first cards stay the ones the user added.
  const globals = overview.plugins
    .filter(match)
    .sort((a, b) => Number(a.source === 'builtin') - Number(b.source === 'builtin'));
  const projectGroups = overview.projects
    .map((project) => ({
      ...project,
      // The server only sends plugins this project installs or switches; a
      // global row is already represented by the global group.
      plugins: project.plugins.filter(match),
    }))
    .filter((project) => project.plugins.length > 0);

  const hasAny = overview.plugins.length > 0 || overview.projects.some((project) => project.plugins.length > 0);

  const previewPlugins = preview
    ? preview.targetPath === null
      ? overview.plugins
      : (overview.projects.find((project) => project.path === preview.targetPath)?.plugins ?? [])
    : [];
  const previewPlugin = preview ? (previewPlugins.find((plugin) => plugin.id === preview.id) ?? null) : null;
  const previewInstall = previewPlugin ? activeInstall(previewPlugin) : undefined;

  return (
    <ExtPageScaffold context={context}>
      {!hasAny ? (
        <ExtEmpty title={t`暂无插件`} detail={t`用 Claude Code 的 /plugin 安装后，会出现在这里。`} />
      ) : globals.length === 0 && projectGroups.length === 0 ? (
        <ExtEmpty title={t`暂无匹配的插件`} />
      ) : (
        <>
          {globals.length > 0 && (
            <section className="ext-section">
              <ExtSectionHead title={t`全局`} count={t`${globals.length} 个插件`} />
              <PluginItems
                plugins={globals}
                targetPath={null}
                copyCounts={copyCounts}
                pending={pending}
                onToggle={onToggle}
                onOpen={(plugin) => setPreview({ id: plugin.id, targetPath: null })}
              />
            </section>
          )}

          {projectGroups.map((project) => {
            const open = (plugin: PluginInfo) => setPreview({ id: plugin.id, targetPath: project.path });
            return (
              <section className="ext-section" key={project.path}>
                <ExtSectionHead title={project.name} count={t`${project.plugins.length} 个插件`} />
                <PluginItems
                  plugins={project.plugins}
                  targetPath={project.path}
                  copyCounts={copyCounts}
                  pending={pending}
                  onToggle={onToggle}
                  onOpen={open}
                />
              </section>
            );
          })}
        </>
      )}

      {previewPlugin && previewInstall && preview && (
        <PluginDialog
          plugin={previewPlugin}
          install={previewInstall}
          copies={copiesOf(overview, previewPlugin.id)}
          targetPath={preview.targetPath}
          pending={pending}
          onToggle={onToggle}
          onUninstall={onUninstall}
          onToast={onToast}
          onClose={() => setPreview(null)}
        />
      )}
    </ExtPageScaffold>
  );
}
