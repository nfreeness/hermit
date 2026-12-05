import { useState } from 'react';
import type {
  ExtensionModuleGroup,
  ExtensionModuleView,
  PluginExtensionItem,
  PluginInfo,
  PluginInstall,
} from '@hermit/protocol';
import { t } from '@lingui/core/macro';
import { ExtensionRowCard, ExtensionRowToggle } from './ExtensionRowCard';
import {
  ExtEmpty,
  ExtPageScaffold,
  ExtSectionHead,
  PluginIcon,
  activeInstall,
  extensionGroupLabel,
  isPluginItem,
  moduleGroups,
  moduleHasAction,
  pluginTitle,
  requestKey,
  writableScope,
  type ModulePageProps,
} from './shared';
import { PluginDialog } from './PluginDialog';
import { CodexPluginDetailDialog } from './CodexPluginDetail';

interface PreviewTarget {
  groupId: string;
  /** Write context: null for the global group, the project path otherwise. */
  targetPath: string | null;
  pluginId: string;
}

/** Every copy of one plugin across the module, deduped by scope + project. */
function copiesOf(view: ExtensionModuleView, id: string): PluginInstall[] {
  const rank: Record<PluginInstall['installScope'], number> = { user: 0, project: 1, local: 2 };
  const seen = new Set<string>();
  const out: PluginInstall[] = [];
  for (const item of view.items) {
    if (!isPluginItem(item) || item.pluginId !== id) continue;
    for (const install of item.detail?.installs ?? []) {
      const key = `${install.installScope}:${install.projectPath ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(install);
    }
  }
  return out.sort(
    (a, b) =>
      rank[a.installScope] - rank[b.installScope] ||
      (a.projectName ?? '').localeCompare(b.projectName ?? '') ||
      (a.projectPath ?? '').localeCompare(b.projectPath ?? ''),
  );
}

/**
 * One plugin card, with or without the runtime's management projection. The
 * caller supplies what it knows: a projected plugin passes its copy's state,
 * a base row passes only the module's own fields.
 */
function PluginCard({
  title,
  description,
  version,
  enabled,
  writable,
  busy,
  openable,
  iconUrl,
  iconUrlDark,
  onToggle,
  onOpen,
}: {
  title: string;
  description?: string | null;
  version?: string | null;
  enabled: boolean;
  writable: boolean;
  busy: boolean;
  /** The module declares a detail read for this row. */
  openable: boolean;
  iconUrl?: string | null;
  iconUrlDark?: string | null;
  onToggle: (next: boolean) => void;
  onOpen: () => void;
}) {
  return (
    <ExtensionRowCard
      title={title}
      description={description}
      titleExtra={version ? <span className="ext-version">v{version}</span> : undefined}
      glyph={<PluginIcon iconUrl={iconUrl} iconUrlDark={iconUrlDark} />}
      openable={openable}
      onOpen={onOpen}
      control={
        writable ? (
          <ExtensionRowToggle title={title} enabled={enabled} busy={busy} onToggle={onToggle} />
        ) : (
          <span className="ext-row-state">{enabled ? t`启用` : t`停用`}</span>
        )
      }
    />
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

export function PluginsPage({
  view,
  backend,
  readOnly,
  query,
  pending,
  onToggle,
  onUninstall,
  onToast,
}: ModulePageProps) {
  const [preview, setPreview] = useState<PreviewTarget | null>(null);
  const [codexPreview, setCodexPreview] = useState<{ pluginId: string; targetPath: string | null } | null>(null);
  const groups = moduleGroups(view);
  const canToggle = moduleHasAction(view, 'toggle') && !readOnly;
  const canUninstall = moduleHasAction(view, 'uninstall') && !readOnly;
  const canReadPlugin = moduleHasAction(view, 'read-plugin') && !readOnly;
  const needle = query.trim().toLowerCase();

  const itemsOf = (group: ExtensionModuleGroup): PluginExtensionItem[] =>
    view.items.filter(
      (item): item is PluginExtensionItem => isPluginItem(item) && (item.groupId ?? 'default') === group.id,
    );

  const visibleGroups = groups
    .map((group) => ({
      group,
      items: itemsOf(group).filter((item) =>
        item.detail ? matches(item.detail, needle) : !needle || item.title.toLowerCase().includes(needle),
      ),
    }))
    .filter((entry) => entry.items.length > 0);

  const total = view.items.filter(isPluginItem).length;
  const previewGroup = preview ? groups.find((group) => group.id === preview.groupId) : null;
  const previewPlugin =
    preview && previewGroup
      ? (itemsOf(previewGroup).find((item) => item.kind === 'plugin' && item.pluginId === preview.pluginId)?.detail ??
        null)
      : null;
  const previewInstall = previewPlugin ? activeInstall(previewPlugin) : undefined;
  // The detail's switch follows this list: a write replaces the snapshot and
  // the value is recomputed instead of being held by the dialog.
  const codexPreviewItem =
    codexPreview &&
    view.items.find(
      (item): item is PluginExtensionItem => isPluginItem(item) && (item.pluginId ?? item.id) === codexPreview.pluginId,
    );

  return (
    <ExtPageScaffold>
      {view.error && (
        <div className="settings-hint cs-error">
          <span>{view.error.message}</span>
        </div>
      )}
      {view.issues && view.issues.length > 0 && (
        <div className="settings-hint">
          <span>{t`有 ${view.issues.length} 个插件市场未能加载：`}</span>
          <ul className="ext-issues">
            {view.issues.map((issue, index) => (
              <li key={`${issue.path ?? ''}:${index}`}>
                {issue.path && <code className="ext-path">{issue.path}</code>} {issue.message}
              </li>
            ))}
          </ul>
        </div>
      )}
      {view.stale && !view.error && <div className="ext-note">{t`显示上次读取的结果，刷新失败。`}</div>}
      {total === 0 ? (
        <ExtEmpty title={t`暂无插件`} detail={t`在运行时的插件管理里安装后，会出现在这里。`} />
      ) : visibleGroups.length === 0 ? (
        <ExtEmpty title={t`暂无匹配的插件`} />
      ) : (
        visibleGroups.map(({ group, items }) => (
          <section className="ext-section" key={group.id}>
            <ExtSectionHead title={extensionGroupLabel(group)} count={t`${items.length} 个插件`} />
            <div className="ext-row-grid">
              {items.map((item) => {
                const key = item.id;
                const targetPath = group.path ?? null;
                const writable = canToggle && !group.readOnly;
                if (!item.detail) {
                  const toggleKey = requestKey(
                    'plugin',
                    item.pluginId ?? item.id,
                    writableScope(targetPath),
                    targetPath,
                  );
                  return (
                    <PluginCard
                      key={key}
                      title={item.title}
                      description={item.subtitle}
                      version={item.version}
                      enabled={item.enabled === true}
                      writable={writable}
                      busy={pending.has(toggleKey)}
                      openable={canReadPlugin}
                      iconUrl={item.iconUrl}
                      iconUrlDark={item.iconUrlDark}
                      onToggle={(next) =>
                        onToggle({ kind: 'plugin', id: item.pluginId ?? item.id, enabled: next }, targetPath)
                      }
                      onOpen={() => setCodexPreview({ pluginId: item.pluginId ?? item.id, targetPath })}
                    />
                  );
                }
                const plugin = item.detail;
                const install = activeInstall(plugin);
                if (!install) return null;
                return (
                  <PluginCard
                    key={key}
                    title={pluginTitle(plugin)}
                    description={plugin.description ?? (plugin.source === 'builtin' ? t`随运行时提供` : null)}
                    version={install.version}
                    enabled={install.enabled}
                    writable={writable}
                    busy={pending.has(requestKey('plugin', plugin.id, writableScope(targetPath), targetPath))}
                    openable
                    iconUrl={item.iconUrl}
                    iconUrlDark={item.iconUrlDark}
                    onToggle={(next) =>
                      onToggle(
                        { kind: 'plugin', id: plugin.id, enabled: next, scope: writableScope(targetPath) },
                        targetPath,
                      )
                    }
                    onOpen={() => setPreview({ groupId: group.id, targetPath, pluginId: plugin.id })}
                  />
                );
              })}
            </div>
          </section>
        ))
      )}

      {previewPlugin && previewInstall && preview && (
        <PluginDialog
          plugin={previewPlugin}
          install={previewInstall}
          copies={copiesOf(view, previewPlugin.id)}
          targetPath={preview.targetPath}
          canToggle={canToggle}
          canUninstall={canUninstall}
          pending={pending}
          onToggle={onToggle}
          onUninstall={onUninstall}
          onToast={onToast}
          onClose={() => setPreview(null)}
        />
      )}
      {codexPreview && codexPreviewItem && (
        <CodexPluginDetailDialog
          backend={backend}
          id={codexPreviewItem.pluginId ?? codexPreview.pluginId}
          enabled={codexPreviewItem.enabled === true}
          pending={pending}
          onToggle={(next) =>
            onToggle(
              { kind: 'plugin', id: codexPreviewItem.pluginId ?? codexPreview.pluginId, enabled: next },
              codexPreview.targetPath,
            )
          }
          onClose={() => setCodexPreview(null)}
        />
      )}
    </ExtPageScaffold>
  );
}
