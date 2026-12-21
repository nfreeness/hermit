import type { ExtensionModuleGroup, HookInfo, HookExtensionItem } from '@hermit/protocol';
import { useEffect, useRef, useState } from 'react';
import { Button } from '../ui/Button';
import { Dialog } from '../ui/Dialog';
import { ScrollArea } from '../ui/ScrollArea';
import { CheckIcon, CopyIcon, ZapIcon } from '../Icons';
import { ExtensionRowCard, ExtensionRowToggle } from './ExtensionRowCard';
import { t } from '@lingui/core/macro';
import { copyTextToClipboard } from '../../utils/clipboard';
import {
  ExtDetailHead,
  ExtEmpty,
  ExtPageScaffold,
  ExtSectionHead,
  Tag,
  extensionGroupLabel,
  isHookItem,
  moduleGroups,
  moduleHasAction,
  pluginNameFromModules,
  requestKey,
  writableScope,
  type ModulePageProps,
} from './shared';

function hookMatches(hook: HookInfo, needle: string, plugins: string): boolean {
  if (!needle) return true;
  return [hook.event, hook.matcher ?? '', hook.command ?? '', hook.scope === 'plugin' ? plugins : '']
    .map((value) => value.toLowerCase())
    .some((value) => value.includes(needle));
}

function CopyCommandButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );
  const copy = () => {
    void copyTextToClipboard(text).then((ok) => {
      if (!ok) return;
      setCopied(true);
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => {
        setCopied(false);
        timer.current = null;
      }, 1500);
    });
  };
  return (
    <Button size="sm" onClick={copy}>
      {copied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
      {copied ? t`已复制` : t`复制命令`}
    </Button>
  );
}

/** A hook command is a whole script, not a cell value: the table carries a
 *  clipped preview and the full text reads in a scrollable dialog. */
function HookCommandDialog({ hook, onClose }: { hook: HookInfo; onClose: () => void }) {
  const command = hook.command ?? '';
  return (
    <Dialog className="ext-hook-dialog" label={t`${hook.event} 的 Hook 命令`} onClose={onClose}>
      <ExtDetailHead
        title={hook.event}
        description={hook.matcher ? t`匹配器：${hook.matcher}` : t`匹配全部`}
        onClose={onClose}
      />
      <ScrollArea className="ext-hook-command-scroll" scroll="auto">
        <pre className="ext-hook-command-full">{command}</pre>
      </ScrollArea>
      <div className="ext-hook-dialog-actions">
        <CopyCommandButton text={command} />
      </div>
    </Dialog>
  );
}

function HookRow({ hook, pluginName }: { hook: HookInfo | null; pluginName: string }) {
  const event = hook?.event ?? '';
  const matcher = hook?.matcher ?? null;
  const command = hook?.command ?? null;
  const enabled = hook?.enabled ?? true;
  const pluginOff = hook?.scope === 'plugin' && !enabled;
  const [commandOpen, setCommandOpen] = useState(false);
  return (
    <div className={`ext-hook-row${enabled ? '' : ' is-off'}`}>
      <div className="ext-hook-cell ext-hook-event">
        <span className="ext-hook-label">{t`事件`}</span>
        <span className="ext-hook-event-name">{event}</span>
        <span className="ext-hook-tags">
          {hook?.scope === 'local' && <Tag soft>{t`本机`}</Tag>}
          {hook?.scope === 'plugin' && <Tag soft>{pluginName}</Tag>}
          {pluginOff && <Tag>{t`随插件停用`}</Tag>}
        </span>
      </div>
      <div className="ext-hook-cell">
        <span className="ext-hook-label">{t`匹配器`}</span>
        {matcher ? <code className="ext-hook-code">{matcher}</code> : <span className="ext-hook-muted">{t`全部`}</span>}
      </div>
      <div className="ext-hook-cell ext-hook-command-cell">
        <span className="ext-hook-label">{t`命令`}</span>
        {command ? (
          <button
            type="button"
            className="ext-hook-command-trigger"
            aria-label={t`查看完整命令`}
            onClick={() => setCommandOpen(true)}
          >
            <code className="ext-hook-code ext-hook-command">{command}</code>
          </button>
        ) : (
          <span className="ext-hook-muted">{t`暂无命令`}</span>
        )}
      </div>
      {commandOpen && hook && <HookCommandDialog hook={hook} onClose={() => setCommandOpen(false)} />}
    </div>
  );
}

function HookTable({
  hooks,
  paused,
  pluginNames,
}: {
  hooks: (HookInfo | null)[];
  paused: boolean;
  pluginNames: (hook: HookInfo | null) => string;
}) {
  return (
    <div className={`ext-hook-table${paused ? ' is-paused' : ''}`}>
      <div className="ext-hook-row ext-hook-head" aria-hidden="true">
        <div className="ext-hook-cell">{t`事件`}</div>
        <div className="ext-hook-cell">{t`匹配器`}</div>
        <div className="ext-hook-cell">{t`命令`}</div>
      </div>
      {hooks.map((hook, index) => (
        <HookRow hook={hook} pluginName={pluginNames(hook)} key={hook?.id ?? `hook:${index}`} />
      ))}
    </div>
  );
}

function HooksSwitchCard({
  title,
  description,
  enabled,
  canReset,
  busy,
  readOnly,
  onToggle,
  onReset,
}: {
  title: string;
  description: string;
  enabled: boolean;
  canReset?: boolean;
  busy: boolean;
  readOnly: boolean;
  onToggle: (enabled: boolean) => void;
  onReset?: () => void;
}) {
  return (
    <ExtensionRowCard
      title={title}
      description={description}
      glyph={<ZapIcon size={16} />}
      control={
        !readOnly && (
          <>
            {canReset && onReset && (
              <Button size="sm" disabled={busy} onClick={onReset}>
                {t`恢复全局`}
              </Button>
            )}
            <ExtensionRowToggle title={title} enabled={enabled} busy={busy} onToggle={onToggle} />
          </>
        )
      }
    />
  );
}

/** A generic hook row still renders its event and switch state. */
function hookOf(item: HookExtensionItem): HookInfo {
  return (
    item.detail ?? {
      id: item.id,
      event: item.event ?? item.title,
      matcher: item.matcher ?? null,
      scope: 'user',
      source: '',
      projectPath: null,
      projectName: null,
      command: null,
      enabled: item.enabled !== false,
      canToggle: false,
    }
  );
}

function groupRows(
  view: ModulePageProps['view'],
  group: ExtensionModuleGroup,
  needle: string,
  modules: ModulePageProps['modules'],
) {
  return view.items
    .filter((item): item is HookExtensionItem => isHookItem(item) && (item.groupId ?? 'default') === group.id)
    .map(hookOf)
    .filter((hook) => hookMatches(hook, needle, pluginNameFromModules(modules, hook.source)));
}

export function HooksPage({ view, modules, readOnly, query, pending, onToggle }: ModulePageProps) {
  const groups = moduleGroups(view);
  const needle = query.trim().toLowerCase();
  const writable = moduleHasAction(view, 'toggle') && !readOnly;
  const pluginNames = (hook: HookInfo | null) =>
    hook?.scope === 'plugin' ? pluginNameFromModules(modules, hook.source) : '';

  const globalGroups = groups.filter((group) => !group.path);
  const projectGroups = groups.filter((group) => Boolean(group.path));

  const globalSwitchGroup = globalGroups.find((group) => group.switch) ?? null;
  const total = view.items.filter(isHookItem).length;

  const switchKey = (group: ExtensionModuleGroup) =>
    requestKey('hooks', 'hooks', writableScope(group.path ?? null), group.path ?? null);

  return (
    <ExtPageScaffold className="ext-hooks-page">
      {globalSwitchGroup?.switch && (
        <section className="ext-section">
          <div className="ext-row-grid">
            <HooksSwitchCard
              title={t`全部 Hooks`}
              description={t`停用后，所有项目都不运行任何 Hooks，包括插件提供的 Hooks。`}
              enabled={globalSwitchGroup.switch.enabled}
              busy={pending.has(switchKey(globalSwitchGroup))}
              readOnly={!writable}
              onToggle={(enabled) => onToggle({ kind: 'hooks', id: 'hooks', enabled, scope: 'user' }, null)}
            />
          </div>
        </section>
      )}

      {total === 0 ? (
        <ExtEmpty title={t`暂无 Hooks`} detail={t`Hooks 配置在运行时的设置文件中。`} />
      ) : (
        <>
          {globalGroups.map((group) => {
            const hooks = groupRows(view, group, needle, modules);
            if (hooks.length === 0) return null;
            return (
              <section className="ext-section" key={group.id}>
                <ExtSectionHead title={extensionGroupLabel(group)} count={t`${hooks.length} 条`} />
                <HookTable
                  hooks={hooks}
                  paused={group.switch ? !group.switch.enabled : false}
                  pluginNames={pluginNames}
                />
              </section>
            );
          })}

          {projectGroups.map((group) => {
            const hooks = groupRows(view, group, needle, modules);
            const name = extensionGroupLabel(group);
            // Match the previous page: an empty project only earns a section
            // when its own local/project switch is in play, not for every
            // project the runtime knows.
            const scopedOverride =
              group.switch?.scope === 'local' || group.switch?.scope === 'project' || group.switch?.canReset === true;
            const showEmptyHint = !needle && scopedOverride;
            if (hooks.length === 0 && !showEmptyHint) return null;
            return (
              <section className="ext-section" key={group.id}>
                <ExtSectionHead title={name} count={hooks.length > 0 ? t`${hooks.length} 条` : undefined} />
                {group.switch && (
                  <div className="ext-row-grid">
                    <HooksSwitchCard
                      title={t`${name} 的 Hooks`}
                      description={t`停用后，此项目不运行任何 Hooks，包括全局和插件提供的 Hooks。`}
                      enabled={group.switch.enabled}
                      canReset={group.switch.canReset}
                      busy={pending.has(switchKey(group))}
                      readOnly={!writable}
                      onToggle={(enabled) =>
                        onToggle(
                          { kind: 'hooks', id: 'hooks', enabled, scope: writableScope(group.path ?? null) },
                          group.path ?? null,
                        )
                      }
                      onReset={() =>
                        onToggle(
                          {
                            kind: 'hooks',
                            id: 'hooks',
                            enabled: !group.switch?.enabled,
                            resetOverride: true,
                            scope: 'local',
                          },
                          group.path ?? null,
                        )
                      }
                    />
                  </div>
                )}
                {hooks.length > 0 && (
                  <HookTable
                    hooks={hooks}
                    paused={group.switch ? !group.switch.enabled : false}
                    pluginNames={pluginNames}
                  />
                )}
              </section>
            );
          })}
        </>
      )}
    </ExtPageScaffold>
  );
}
