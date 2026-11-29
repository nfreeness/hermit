import type { ExtensionScope, HookInfo } from '@hermit/protocol';
import { Button } from '../ui/Button';
import { Switch } from '../ui/Switch';
import { Tip } from '../ui/Tooltip';
import { ZapIcon } from '../Icons';
import { t } from '@lingui/core/macro';
import {
  ExtEmpty,
  ExtPageScaffold,
  ExtSectionHead,
  Tag,
  hookMatches,
  pluginLabel,
  requestKey,
  writableScope,
  type ExtPageContext,
} from './shared';

function switchScopeLabel(scope: ExtensionScope | null, projectScope: boolean): string {
  if (scope === null) return t`当前使用默认值（启用）`;
  if (scope === 'user') return t`当前由全局设置控制`;
  if (scope === 'local') return projectScope ? t`当前由项目本地设置控制` : t`当前由本地设置控制`;
  if (scope === 'project') return t`当前由项目设置控制`;
  return t`当前由上层设置控制`;
}

function HookRow({ hook, plugins }: { hook: HookInfo; plugins: ExtPageContext['overview']['plugins'] }) {
  const pluginOff =
    hook.scope === 'plugin' && plugins.find((plugin) => plugin.id === hook.source)?.installs[0]?.enabled === false;
  return (
    <div className={`ext-hook-row${hook.enabled ? '' : ' is-off'}`}>
      <div className="ext-hook-cell ext-hook-event">
        <span className="ext-hook-label">{t`事件`}</span>
        <span className="ext-hook-event-name">{hook.event}</span>
        <span className="ext-hook-tags">
          {hook.scope === 'local' && <Tag soft>{t`本机`}</Tag>}
          {hook.scope === 'plugin' && <Tag soft>{pluginLabel(plugins, hook.source)}</Tag>}
          {pluginOff && <Tag>{t`随插件停用`}</Tag>}
        </span>
      </div>
      <div className="ext-hook-cell">
        <span className="ext-hook-label">{t`匹配器`}</span>
        {hook.matcher ? (
          <code className="ext-hook-code">{hook.matcher}</code>
        ) : (
          <span className="ext-hook-muted">{t`全部`}</span>
        )}
      </div>
      <div className="ext-hook-cell ext-hook-command-cell">
        <span className="ext-hook-label">{t`命令`}</span>
        <Tip text={hook.command ?? undefined} side="top" wide>
          <code className="ext-hook-code ext-hook-command">{hook.command ?? t`暂无命令`}</code>
        </Tip>
      </div>
    </div>
  );
}

function HookTable({
  hooks,
  paused,
  plugins,
}: {
  hooks: HookInfo[];
  paused: boolean;
  plugins: ExtPageContext['overview']['plugins'];
}) {
  return (
    <div className={`ext-hook-table${paused ? ' is-paused' : ''}`}>
      <div className="ext-hook-row ext-hook-head" aria-hidden="true">
        <div className="ext-hook-cell">{t`事件`}</div>
        <div className="ext-hook-cell">{t`匹配器`}</div>
        <div className="ext-hook-cell">{t`命令`}</div>
      </div>
      {hooks.map((hook) => (
        <HookRow hook={hook} plugins={plugins} key={hook.id} />
      ))}
    </div>
  );
}

function MasterSwitch({
  disabled,
  scope,
  canReset,
  busy,
  projectScope,
  onToggle,
  onReset,
}: {
  disabled: boolean;
  scope: ExtensionScope | null;
  canReset?: boolean;
  busy: boolean;
  projectScope: boolean;
  onToggle: (enabled: boolean) => void;
  onReset?: () => void;
}) {
  const scopeText = switchScopeLabel(scope, projectScope);
  return (
    <section className={`ext-master-card${disabled ? ' is-off' : ''}`}>
      <span className="ext-master-icon" aria-hidden="true">
        <ZapIcon size={18} />
      </span>
      <div className="ext-master-main">
        <div className="ext-master-title">
          <h3>{t`全部 Hooks`}</h3>
          <Tag soft>{disabled ? t`已停用` : t`已启用`}</Tag>
        </div>
        <p>{t`停用时，Claude Code 不会运行任何 Hooks，包括来自插件的 Hooks。`}</p>
        <span className="ext-master-scope">{scopeText}</span>
      </div>
      <div className="ext-master-actions">
        {canReset && onReset && (
          <Button size="sm" disabled={busy} onClick={onReset}>
            {t`恢复全局`}
          </Button>
        )}
        <Switch
          checked={!disabled}
          disabled={busy}
          label={disabled ? t`启用全部 Hooks` : t`停用全部 Hooks`}
          onChange={onToggle}
        />
      </div>
    </section>
  );
}

export function HooksPage(context: ExtPageContext) {
  const { overview, query, pending, onToggle } = context;
  const needle = query.trim().toLowerCase();

  const userHooks = overview.hooks.filter(
    (hook) => hook.scope !== 'plugin' && hookMatches(hook, needle, overview.plugins),
  );
  const pluginHooks = overview.hooks.filter(
    (hook) => hook.scope === 'plugin' && hookMatches(hook, needle, overview.plugins),
  );
  const projectGroups = overview.projects
    .map((project) => ({
      ...project,
      // The server only sends hooks this project defines or installs; hooks
      // inherited from user settings or global plugins stay in the global
      // tables, and the project master switch still controls all of them.
      hooks: project.hooks.filter((hook) => hookMatches(hook, needle, project.plugins)),
    }))
    .filter(
      (project) =>
        project.hooks.length > 0 ||
        (!needle && (project.disableAllHooksScope === 'local' || project.disableAllHooksScope === 'project')),
    );

  const total = overview.hooks.length + overview.projects.reduce((sum, project) => sum + project.hooks.length, 0);

  const globalKey = requestKey('hooks', 'hooks', 'user', null);
  const globalBusy = pending.has(globalKey);

  return (
    <ExtPageScaffold context={context} className="ext-hooks-page">
      <MasterSwitch
        disabled={overview.disableAllHooks}
        scope={overview.disableAllHooksScope}
        busy={globalBusy}
        projectScope={false}
        onToggle={(enabled) => onToggle({ kind: 'hooks', id: 'hooks', enabled, scope: 'user' }, null)}
      />

      {total === 0 && projectGroups.length === 0 ? (
        <ExtEmpty
          title={needle ? t`暂无匹配的 Hooks` : t`暂无 Hooks`}
          detail={needle ? undefined : t`Hooks 配置在 Claude Code 的 settings.json 中。`}
        />
      ) : userHooks.length === 0 && pluginHooks.length === 0 && projectGroups.length === 0 ? (
        <ExtEmpty title={t`暂无匹配的 Hooks`} />
      ) : (
        <>
          {userHooks.length > 0 && (
            <section className="ext-section">
              <ExtSectionHead title={t`全局`} count={t`${userHooks.length} 条`} />
              <HookTable hooks={userHooks} paused={overview.disableAllHooks} plugins={overview.plugins} />
            </section>
          )}

          {pluginHooks.length > 0 && (
            <section className="ext-section">
              <ExtSectionHead title={t`来自插件`} count={t`${pluginHooks.length} 条`} />
              <HookTable hooks={pluginHooks} paused={overview.disableAllHooks} plugins={overview.plugins} />
            </section>
          )}

          {projectGroups.map((project) => {
            const switchKey = requestKey('hooks', 'hooks', writableScope(project.path), project.path);
            const busy = pending.has(switchKey);
            return (
              <section className="ext-section" key={project.path}>
                <ExtSectionHead
                  title={project.name}
                  count={project.hooks.length > 0 ? t`${project.hooks.length} 条` : undefined}
                />
                <MasterSwitch
                  disabled={project.disableAllHooks}
                  scope={project.disableAllHooksScope}
                  canReset={project.disableAllHooksScope === 'local'}
                  busy={busy}
                  projectScope
                  onToggle={(enabled) =>
                    onToggle({ kind: 'hooks', id: 'hooks', enabled, scope: writableScope(project.path) }, project.path)
                  }
                  onReset={() =>
                    onToggle(
                      {
                        kind: 'hooks',
                        id: 'hooks',
                        enabled: !project.disableAllHooks,
                        resetOverride: true,
                        scope: 'local',
                      },
                      project.path,
                    )
                  }
                />
                {project.hooks.length > 0 && (
                  <HookTable hooks={project.hooks} paused={project.disableAllHooks} plugins={project.plugins} />
                )}
              </section>
            );
          })}
        </>
      )}
    </ExtPageScaffold>
  );
}
