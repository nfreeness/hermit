import { useState } from 'react';
import type { SkillInfo } from '@hermit/protocol';
import { Dialog } from '../ui/Dialog';
import { ChevronRight, SparkIcon } from '../Icons';
import { t } from '@lingui/core/macro';
import {
  ExtEmpty,
  ExtPageScaffold,
  ExtSectionHead,
  Tag,
  originLabel,
  skillKeyOf,
  skillStatusLabel,
  writableScope,
  type ExtPageContext,
} from './shared';
import { SkillDetail } from './SkillDetail';

interface SkillGroup {
  id: string;
  label: string;
  items: SkillInfo[];
  projectPath: string | null;
  projectName: string | null;
}

function groupsOf(context: ExtPageContext): SkillGroup[] {
  const { overview } = context;
  const globalGroups: SkillGroup[] = [
    {
      id: 'user',
      label: t`全局`,
      items: overview.skills.filter((skill) => skill.scope === 'user'),
      projectPath: null,
      projectName: null,
    },
    {
      id: 'plugin',
      label: t`来自插件`,
      items: overview.skills.filter((skill) => skill.scope === 'plugin'),
      projectPath: null,
      projectName: null,
    },
    {
      id: 'managed',
      label: t`组织`,
      items: overview.skills.filter((skill) => skill.scope === 'managed'),
      projectPath: null,
      projectName: null,
    },
  ];
  return [
    ...globalGroups,
    ...overview.projects.map((project) => ({
      id: `project:${project.path}`,
      label: project.name,
      items: project.skills,
      projectPath: project.path,
      projectName: project.name,
    })),
  ];
}

function SkillCard({
  skill,
  projectScope,
  projectName,
  onOpen,
}: {
  skill: SkillInfo;
  projectScope: boolean;
  projectName: string | null;
  onOpen: () => void;
}) {
  return (
    <article className={`ext-skill-card${skill.enabled ? '' : ' is-off'}`}>
      <button type="button" className="ext-skill-card-open" aria-label={t`查看 ${skill.name} 详情`} onClick={onOpen} />
      <span className="ext-skill-glyph" aria-hidden="true">
        <SparkIcon size={18} />
      </span>
      <div className="ext-skill-card-main">
        <div className="ext-skill-card-title">
          <h4>{skill.name}</h4>
          {skill.kind === 'command' && <Tag>{t`命令`}</Tag>}
          {projectScope && <Tag soft>{originLabel(skill.scope, projectName)}</Tag>}
        </div>
        {skill.description && <p>{skill.description}</p>}
      </div>
      <div className="ext-skill-card-side">
        <span className="ext-skill-card-state">{skillStatusLabel(skill, projectScope)}</span>
        <ChevronRight size={16} className="ext-skill-chevron" aria-hidden="true" />
      </div>
    </article>
  );
}

function SkillGrid({
  items,
  group,
  onOpen,
}: {
  items: SkillInfo[];
  group: SkillGroup;
  onOpen: (skill: SkillInfo) => void;
}) {
  return (
    <div className="ext-skill-card-grid">
      {items.map((skill) => (
        <SkillCard
          key={skillKeyOf(skill)}
          skill={skill}
          projectScope={group.projectPath !== null}
          projectName={group.projectName}
          onOpen={() => onOpen(skill)}
        />
      ))}
    </div>
  );
}

export function SkillsPage(context: ExtPageContext) {
  const { query, pending, onToggle, onToast } = context;
  const [selected, setSelected] = useState<{ groupId: string; key: string } | null>(null);

  const needle = query.trim().toLowerCase();
  const match = (skill: SkillInfo) =>
    !needle ||
    skill.name.toLowerCase().includes(needle) ||
    skill.key.toLowerCase().includes(needle) ||
    (skill.description ?? '').toLowerCase().includes(needle) ||
    (skill.plugin ?? '').toLowerCase().includes(needle);

  const allGroups = groupsOf(context);
  // Project groups already contain only what the project defines or overrides;
  // inherited global skills are not repeated there.
  const groups = allGroups
    .map((group) => ({
      ...group,
      items: group.items.filter(match),
    }))
    .filter((group) => group.items.length > 0);

  // More than one group has `projectPath: null` (global, plugin, managed), so
  // the selection has to identify the group itself, not just the project.
  const selectedKey = selected?.key ?? null;
  const selectedGroup = selected ? (allGroups.find((group) => group.id === selected.groupId) ?? null) : null;
  const selectedSkill = selectedGroup
    ? (selectedGroup.items.find((skill) => skillKeyOf(skill) === selectedKey) ?? null)
    : null;
  const selectedProjectPath = selectedGroup?.projectPath ?? null;
  const selectedProjectName = selectedGroup?.projectName ?? null;
  const projectScope = selectedProjectPath !== null;

  return (
    <ExtPageScaffold context={context}>
      {allGroups.every((group) => group.items.length === 0) ? (
        <ExtEmpty title={t`暂无技能`} detail={t`技能放在 ~/.claude/skills 或项目的 .claude/skills 中。`} />
      ) : groups.length === 0 ? (
        <ExtEmpty title={t`暂无匹配的技能`} />
      ) : (
        groups.map((group) => {
          const open = (skill: SkillInfo) => setSelected({ groupId: group.id, key: skillKeyOf(skill) });
          return (
            <section className={`ext-section${group.items.length === 1 ? ' is-single' : ''}`} key={group.id}>
              <ExtSectionHead title={group.label} count={t`${group.items.length} 个技能`} />
              <SkillGrid items={group.items} group={group} onOpen={open} />
            </section>
          );
        })
      )}

      {selectedSkill && (
        <Dialog className="ext-skill-dialog" label={t`${selectedSkill.name} 技能`} onClose={() => setSelected(null)}>
          <SkillDetail
            skill={selectedSkill}
            cwd={selectedProjectPath}
            projectName={selectedProjectName}
            projectScope={projectScope}
            writeScope={writableScope(selectedProjectPath)}
            pending={pending}
            onToggle={(request) => onToggle(request, selectedProjectPath)}
            onToast={onToast}
            onBack={() => setSelected(null)}
          />
        </Dialog>
      )}
    </ExtPageScaffold>
  );
}
