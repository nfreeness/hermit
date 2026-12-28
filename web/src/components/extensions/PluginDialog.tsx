import { useState } from 'react';
import type { ExtensionToggleRequest, PluginInfo, PluginInstall } from '@hermit/protocol';
import { Button } from '../ui/Button';
import { ConfirmDialog } from '../ConfirmDialog';
import { Dialog } from '../ui/Dialog';
import { Switch } from '../ui/Switch';
import type { ToastNotify } from '../ui/Toast';
import { copyTextToClipboard } from '../../utils/clipboard';
import { t } from '@lingui/core/macro';
import {
  ExtDetailHead,
  Tag,
  enabledScopeLabel,
  pluginComponents,
  pluginInstallLabel,
  pluginSourceLabel,
  pluginTitle,
  requestKey,
  uninstallKey,
  writableScope,
} from './shared';

interface Props {
  plugin: PluginInfo;
  /** The copy effective in the context that opened the dialog. */
  install: PluginInstall;
  /** Every copy of this plugin in any project, so none is hidden by context. */
  copies: PluginInstall[];
  /** Layer the switch writes: null is the user layer, a path is the local layer. */
  targetPath: string | null;
  /** The module declares its write entries; an undeclared one is not shown. */
  canToggle: boolean;
  canUninstall: boolean;
  pending: ReadonlySet<string>;
  onToggle: (request: ExtensionToggleRequest, cwd: string | null) => void;
  onUninstall: (id: string, installScope: PluginInstall['installScope'], cwd: string | null) => Promise<boolean>;
  onToast: ToastNotify;
  onClose: () => void;
}

function copyKey(install: PluginInstall): string {
  return `${install.installScope}:${install.projectPath ?? ''}`;
}

function sameCopy(a: PluginInstall, b: PluginInstall): boolean {
  return copyKey(a) === copyKey(b);
}

function installCwd(install: PluginInstall): string | null {
  return install.installScope === 'user' ? null : install.projectPath;
}

export function PluginDialog({
  plugin,
  install,
  copies,
  targetPath,
  canToggle,
  canUninstall,
  pending,
  onToggle,
  onUninstall,
  onToast,
  onClose,
}: Props) {
  const [confirm, setConfirm] = useState<PluginInstall | null>(null);
  const title = pluginTitle(plugin);
  const writeScope = writableScope(targetPath);
  const switchKey = requestKey('plugin', plugin.id, writeScope, targetPath);
  const removingKey = (copy: PluginInstall) => uninstallKey(plugin.id, copy.installScope, installCwd(copy));
  const busyHere = pending.has(switchKey) || (confirm !== null && pending.has(removingKey(confirm)));
  const canRemove = (copy: PluginInstall) =>
    canUninstall && plugin.source === 'marketplace' && copy.installPath !== null;
  const components = pluginComponents(plugin, install.components);
  const installPlace = install.installScope === 'user' ? t`所有项目` : (install.projectName ?? install.projectPath);
  const control = enabledScopeLabel(install.enabledScope);
  const isBuiltin = plugin.source === 'builtin';

  const copy = async (text: string, message: string) => {
    const ok = await copyTextToClipboard(text);
    onToast(ok ? message : t`复制失败`, ok ? undefined : { tone: 'error' });
  };

  const confirmMessage = (copy: PluginInstall): string => {
    const others = copies.filter((item) => !sameCopy(item, copy)).length;
    const place = copy.installScope === 'user' ? t`所有项目` : (copy.projectName ?? copy.projectPath ?? t`这个项目`);
    if (copy.installScope === 'user') {
      return others > 0
        ? t`会从全局移除这个副本；其他 ${others} 个安装副本不受影响。`
        : t`会从全局移除，所有项目都不再使用这个插件；插件数据也会删除。`;
    }
    return others > 0
      ? t`只会从 ${place} 移除这个副本；其他 ${others} 个安装副本不受影响。`
      : t`只会从 ${place} 移除；插件数据也会删除。`;
  };

  return (
    <>
      <Dialog className="ext-plugin-dialog" label={t`${title} 插件`} onClose={onClose}>
        <ExtDetailHead
          title={title}
          version={install.version}
          description={plugin.description}
          tags={
            <>
              <Tag soft>{pluginSourceLabel(plugin)}</Tag>
              {!isBuiltin && <Tag>{pluginInstallLabel(install)}</Tag>}
              {control && <Tag>{control}</Tag>}
              {install.enabledScope === 'managed' && <Tag>{t`由组织管理`}</Tag>}
            </>
          }
          actions={
            <>
              {canRemove(install) && (
                <Button size="sm" danger disabled={busyHere} onClick={() => setConfirm(install)}>
                  {t`卸载`}
                </Button>
              )}
              <Switch
                checked={install.enabled}
                disabled={busyHere || !canToggle}
                label={t`${install.enabled ? t`停用` : t`启用`} ${title}`}
                onChange={(next) =>
                  onToggle({ kind: 'plugin', id: plugin.id, enabled: next, scope: writeScope }, targetPath)
                }
              />
            </>
          }
          onClose={onClose}
        />

        {targetPath && <p className="ext-note">{t`这里的开关写入项目本地设置，只影响这个项目。`}</p>}

        <div className="ext-plugin-detail">
          {/* The source tag above already says built-in; repeating it here as a
              component would read as a second, different fact. */}
          {!isBuiltin && (
            <div className="ext-components">
              {components.map((label) => (
                <span key={label}>{label}</span>
              ))}
            </div>
          )}

          <div className="ext-plugin-meta">
            <div className="ext-plugin-meta-row">
              <span className="ext-plugin-meta-label">{t`插件 ID`}</span>
              <code className="ext-path">{plugin.id}</code>
              <Button size="sm" onClick={() => void copy(plugin.id, t`已复制 ID`)}>
                {t`复制`}
              </Button>
            </div>
            {!isBuiltin && (
              <div className="ext-plugin-meta-row">
                <span className="ext-plugin-meta-label">{t`安装位置`}</span>
                <span className="ext-path">{installPlace}</span>
              </div>
            )}
            {install.installPath && (
              <div className="ext-plugin-meta-row">
                <span className="ext-plugin-meta-label">{t`目录`}</span>
                <span className="ext-path">{install.installPath}</span>
                <Button size="sm" onClick={() => void copy(install.installPath ?? '', t`已复制路径`)}>
                  {t`复制`}
                </Button>
              </div>
            )}
          </div>

          {copies.length > 1 && (
            <div className="ext-plugin-copies">
              <span className="ext-plugin-meta-label">{t`安装副本`}</span>
              {copies.map((item) => (
                <div className="ext-plugin-copy" key={copyKey(item)}>
                  <Tag soft>{pluginInstallLabel(item)}</Tag>
                  <span className="ext-plugin-copy-place">
                    {item.installScope === 'user' ? t`所有项目` : (item.projectName ?? item.projectPath)}
                  </span>
                  {item.version && <span className="ext-version">v{item.version}</span>}
                  {sameCopy(item, install) && <Tag>{t`当前使用`}</Tag>}
                  {canRemove(item) && (
                    <Button size="sm" danger disabled={pending.has(removingKey(item))} onClick={() => setConfirm(item)}>
                      {t`卸载`}
                    </Button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </Dialog>

      <ConfirmDialog
        open={confirm !== null}
        title={t`卸载 ${title}？`}
        message={confirm ? confirmMessage(confirm) : ''}
        confirmLabel={t`卸载`}
        danger
        busy={confirm !== null && pending.has(removingKey(confirm))}
        onConfirm={() => {
          if (!confirm) return;
          void onUninstall(plugin.id, confirm.installScope, installCwd(confirm)).then((ok) => {
            if (!ok) return;
            setConfirm(null);
            onClose();
          });
        }}
        onClose={() => setConfirm(null)}
      />
    </>
  );
}
