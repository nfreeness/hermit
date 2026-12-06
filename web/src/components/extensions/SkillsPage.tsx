import { useState } from 'react';
import type { ExtensionModuleGroup, SkillExtensionItem, SkillInfo } from '@hermit/protocol';
import { Dialog } from '../ui/Dialog';
import { Tip } from '../ui/Tooltip';
import { SparkIcon } from '../Icons';
import { t } from '@lingui/core/macro';
import { ExtensionRowCard, ExtensionRowToggle } from './ExtensionRowCard';
import {
  ExtEmpty,
  ExtPageScaffold,
  ExtSectionHead,
  Tag,
  extensionGroupLabel,
  isClaudeSkill,
  isCodexSkill,
  isSkillItem,
  moduleGroups,
  moduleHasAction,
  originLabel,
  pluginNameFromModules,
  requestKey,
  skillStatusLabel,
  writableScope,
  type ModulePageProps,
} from './shared';
import { SkillDetail } from './SkillDetail';
import { CodexSkillDetail } from './CodexSkillDetail';

interface GroupRow {
  group: ExtensionModuleGroup;
  items: SkillExtensionItem[];
}

function groupRows(view: ModulePageProps['view'], groups: ExtensionModuleGroup[]): GroupRow[] {
  return groups.map((group) => ({
    group,
    items: view.items.filter(
      (item): item is SkillExtensionItem => isSkillItem(item) && (item.groupId ?? 'default') === group.id,
    ),
  }));
}

function matches(title: string, subtitle: string | undefined, path: string | undefined, needle: string): boolean {
  if (!needle) return true;
  return [title, subtitle ?? '', path ?? ''].some((value) => value.toLowerCase().includes(needle));
}

function SkillCard({
  title,
  subtitle,
  enabled,
  command,
  state,
  projectScope,
  projectName,
  scope,
  openable,
  writable,
  busy,
  onToggle,
  onOpen,
}: {
  title: string;
  subtitle?: string;
  enabled: boolean;
  command: boolean;
  state: string;
  projectScope: boolean;
  projectName: string | null;
  scope: string;
  openable: boolean;
  /**
   * Codex skills are on/off switches; Claude skills carry an override tier,
   * which is edited in the detail dialog instead of a card switch.
   */
  writable: boolean;
  busy: boolean;
  onToggle: (next: boolean) => void;
  onOpen: () => void;
}) {
  return (
    <ExtensionRowCard
      title={title}
      description={subtitle}
      glyph={<SparkIcon size={16} />}
      titleExtra={
        <>
          {command && <Tag>{t`命令`}</Tag>}
          {projectScope && <Tag soft>{originLabel(scope as SkillInfo['scope'], projectName)}</Tag>}
        </>
      }
      openable={openable}
      onOpen={onOpen}
      control={
        writable ? (
          <ExtensionRowToggle title={title} enabled={enabled} busy={busy} onToggle={onToggle} />
        ) : openable ? (
          <Tip text={t`修改`}>
            <button
              type="button"
              className="ext-row-state ext-row-state-button"
              aria-label={t`查看 ${title} 详情`}
              onClick={onOpen}
            >
              {state}
            </button>
          </Tip>
        ) : (
          <span className="ext-row-state">{state}</span>
        )
      }
    />
  );
}

export function SkillsPage({ view, backend, modules, readOnly, query, pending, onToggle, onToast }: ModulePageProps) {
  const [selected, setSelected] = useState<{ groupId: string; itemId: string } | null>(null);
  const groups = groupRows(view, moduleGroups(view));
  const needle = query.trim().toLowerCase();
  const canRead = moduleHasAction(view, 'read-skill') && !readOnly;
  const canToggle = moduleHasAction(view, 'toggle') && !readOnly;

  const visible = groups
    .map((entry) => ({
      ...entry,
      items: entry.items.filter((item) => matches(item.title, item.subtitle, item.skill.path, needle)),
    }))
    .filter((entry) => entry.items.length > 0);

  const allItems = groups.flatMap((entry) => entry.items);
  const selectedItem = selected
    ? (groups.find((entry) => entry.group.id === selected.groupId)?.items.find((item) => item.id === selected.itemId) ??
      null)
    : null;
  const selectedDetail = selectedItem?.detail;
  const selectedSkill = isClaudeSkill(selectedDetail) ? selectedDetail : null;
  const selectedCodexSkill = isCodexSkill(selectedDetail) ? selectedDetail : null;
  const selectedGroup = selected ? groups.find((entry) => entry.group.id === selected.groupId) : null;

  return (
    <ExtPageScaffold>
      {view.error && (
        <div className="settings-hint cs-error">
          <span>{view.error.message}</span>
        </div>
      )}
      {view.issues && view.issues.length > 0 && (
        <div className="settings-hint">
          <span>{t`有 ${view.issues.length} 个技能文件未能加载：`}</span>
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
      {allItems.length === 0 ? (
        <ExtEmpty title={t`暂无技能`} detail={t`技能放在运行时的技能目录或项目的技能目录中。`} />
      ) : visible.length === 0 ? (
        <ExtEmpty title={t`暂无匹配的技能`} />
      ) : (
        visible.map(({ group, items }) => (
          <section className={`ext-section${items.length === 1 ? ' is-single' : ''}`} key={group.id}>
            <ExtSectionHead title={extensionGroupLabel(group)} count={t`${items.length} 个技能`} />
            <div className="ext-row-grid">
              {items.map((item) => {
                const claudeSkill = isClaudeSkill(item.detail) ? item.detail : null;
                const codexSkill = isCodexSkill(item.detail) ? item.detail : null;
                const detail = claudeSkill ?? codexSkill;
                const projectScope = Boolean(group.path);
                const openable = canRead && detail !== null;
                const toggleKey = requestKey(
                  'skill',
                  item.skill.path ?? item.skill.name,
                  writableScope(group.path ?? null),
                  group.path ?? null,
                );
                return (
                  <SkillCard
                    key={item.id}
                    title={item.title}
                    subtitle={item.subtitle}
                    enabled={item.enabled === true}
                    command={claudeSkill?.kind === 'command'}
                    state={
                      claudeSkill
                        ? skillStatusLabel(claudeSkill, projectScope)
                        : item.enabled === true
                          ? t`启用`
                          : t`停用`
                    }
                    projectScope={projectScope}
                    projectName={group.path ? group.label : null}
                    scope={detail?.scope ?? item.skill.scope ?? 'user'}
                    openable={openable}
                    writable={canToggle && codexSkill !== null}
                    busy={pending.has(toggleKey)}
                    onToggle={(next) =>
                      onToggle(
                        { kind: 'skill', id: item.skill.path ?? item.skill.name, enabled: next },
                        group.path ?? null,
                      )
                    }
                    onOpen={() => setSelected({ groupId: group.id, itemId: item.id })}
                  />
                );
              })}
            </div>
          </section>
        ))
      )}

      {selectedSkill && selectedItem && selectedGroup && (
        <Dialog className="ext-skill-dialog" label={t`${selectedSkill.name} 技能`} onClose={() => setSelected(null)}>
          <SkillDetail
            backend={backend}
            skill={selectedSkill}
            cwd={selectedGroup.group.path ?? null}
            projectName={selectedGroup.group.path ? selectedGroup.group.label : null}
            projectScope={Boolean(selectedGroup.group.path)}
            writeScope={writableScope(selectedGroup.group.path ?? null)}
            pending={pending}
            onToggle={(request) => onToggle(request, selectedGroup.group.path ?? null)}
            onToast={onToast}
            onClose={() => setSelected(null)}
          />
        </Dialog>
      )}

      {selectedCodexSkill && selectedItem && selectedGroup && (
        <Dialog
          className="ext-skill-dialog"
          label={t`${selectedCodexSkill.displayName ?? selectedCodexSkill.name} 技能`}
          onClose={() => setSelected(null)}
        >
          <CodexSkillDetail
            backend={backend}
            skill={selectedCodexSkill}
            cwd={selectedGroup.group.path ?? null}
            pluginName={
              selectedCodexSkill.pluginId ? pluginNameFromModules(modules, selectedCodexSkill.pluginId) : null
            }
            pending={pending}
            onToggle={(next) =>
              onToggle({ kind: 'skill', id: selectedCodexSkill.path, enabled: next }, selectedGroup.group.path ?? null)
            }
            onToast={onToast}
            onClose={() => setSelected(null)}
          />
        </Dialog>
      )}
    </ExtPageScaffold>
  );
}
