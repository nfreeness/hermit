import { useEffect, useState } from 'react';
import type { ExtensionToggleRequest, SkillContent, SkillInfo, SkillOverride } from '@hermit/protocol';
import { api } from '../../api';
import { Button } from '../ui/Button';
import { ScrollArea } from '../ui/ScrollArea';
import { SegmentedTabs } from '../ui/SegmentedTabs';
import { Tip } from '../ui/Tooltip';
import { ChevronLeftIcon } from '../Icons';
import { Markdown } from '../Markdown';
import { copyTextToClipboard } from '../../utils/clipboard';
import { t } from '@lingui/core/macro';
import {
  Tag,
  originLabel,
  requestKey,
  skillMode,
  skillModeOption,
  skillModes,
  skillStatusLabel,
  stripFrontmatter,
} from './shared';

interface Props {
  skill: SkillInfo;
  cwd: string | null;
  projectName: string | null;
  projectScope: boolean;
  writeScope: 'user' | 'local';
  pending: ReadonlySet<string>;
  onToggle: (request: ExtensionToggleRequest) => void;
  onToast: (message: string) => void;
  onBack: () => void;
}

/**
 * The selected skill, used both inline (desktop master-detail) and inside the
 * full-screen dialog on a phone. There is only one copy of the preview and
 * mode logic; the container decides how it is framed.
 */
export function SkillDetail({
  skill,
  cwd,
  projectName,
  projectScope,
  writeScope,
  pending,
  onToggle,
  onToast,
  onBack,
}: Props) {
  const [content, setContent] = useState<SkillContent | null>(null);
  const [contentError, setContentError] = useState<string | null>(null);
  const [contentLoading, setContentLoading] = useState(false);
  const mode = skillMode(skill);
  const modeOption = skillModeOption(mode);
  const writeKey = requestKey('skill', skill.key, writeScope, cwd);
  const resetKey = requestKey('skill', skill.key, 'local', cwd);
  const busy = pending.has(writeKey) || pending.has(resetKey);
  const readOnlyReason = skill.pluginDisabled
    ? t`所属插件已停用，技能不能单独启用。`
    : skill.scope === 'managed'
      ? t`这个技能由组织管理，不能在这里修改。`
      : skill.scope === 'plugin'
        ? t`插件技能由插件整体启停。`
        : null;
  const editable = readOnlyReason === null;
  const status = skillStatusLabel(skill, projectScope);
  const showStatus =
    skill.pluginDisabled ||
    skill.override !== null ||
    (skill.overrideScope !== null && skill.overrideScope !== 'user' && projectScope);

  useEffect(() => {
    let cancelled = false;
    setContentLoading(true);
    setContent(null);
    setContentError(null);
    api
      .skillContent(skill.path, cwd)
      .then((next) => {
        if (!cancelled) setContent(next);
      })
      .catch((cause) => {
        if (!cancelled) setContentError(cause instanceof Error ? cause.message : t`加载失败`);
      })
      .finally(() => {
        if (!cancelled) setContentLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [skill.path, cwd]);

  const setMode = (next: SkillOverride | 'on') => {
    if (next === mode) return;
    onToggle({
      kind: 'skill',
      id: skill.key,
      enabled: next !== 'off',
      skillOverride: next,
      scope: writeScope,
    });
  };

  const copy = async (text: string, message: string) => {
    const ok = await copyTextToClipboard(text);
    onToast(ok ? message : t`复制失败`);
  };

  return (
    <div className="ext-skill-detail">
      <div className="ext-skill-head">
        <Tip text={t`返回`}>
          <Button variant="icon" className="ext-skill-back" aria-label={t`返回技能列表`} onClick={onBack}>
            <ChevronLeftIcon size={18} />
          </Button>
        </Tip>
        <div className="ext-skill-heading">
          <h3 className="ext-skill-title">
            {skill.name}
            {skill.kind === 'command' && <Tag>{t`命令`}</Tag>}
          </h3>
          <div className="ext-skill-tags">
            <Tag soft>{originLabel(skill.scope, projectName)}</Tag>
            {showStatus && <Tag soft>{status}</Tag>}
          </div>
          {skill.description && <p className="ext-skill-desc">{skill.description}</p>}
        </div>
        <div className="ext-skill-actions">
          {projectScope && skill.overrideScope === 'local' && (
            <Button
              size="sm"
              disabled={busy}
              onClick={() =>
                onToggle({
                  kind: 'skill',
                  id: skill.key,
                  enabled: skill.enabled,
                  resetOverride: true,
                  scope: 'local',
                })
              }
            >
              {t`恢复全局`}
            </Button>
          )}
        </div>
      </div>

      <div className="ext-skill-meta">
        <span className="ext-path">{skill.path}</span>
        <Button size="sm" onClick={() => void copy(skill.path, t`已复制路径`)}>
          {t`复制路径`}
        </Button>
      </div>

      {editable ? (
        <div className="ext-skill-modes">
          <div className="ext-skill-modes-head">
            <span>{t`调用方式`}</span>
          </div>
          <SegmentedTabs
            items={skillModes().map((item) => ({
              id: item.value,
              label: item.label,
              // A write only lands when the scan comes back; until then the
              // pills still show the old mode, so accepting another click
              // would let the last click lose to the write already in flight.
              tip: busy ? t`保存中…` : item.description,
              disabled: busy,
            }))}
            value={mode}
            onChange={setMode}
            label={t`调用方式`}
          />
          {modeOption && <p className="ext-mode-hint">{modeOption.description}</p>}
        </div>
      ) : (
        <div className="ext-note">{readOnlyReason}</div>
      )}

      <ScrollArea axis="both" className="ext-skill-preview">
        {contentLoading ? (
          <div className="costs-loading">
            <span className="costs-spinner" />
            {t`正在加载 SKILL.md…`}
          </div>
        ) : contentError ? (
          <div className="costs-error" role="alert">
            <span>{contentError}</span>
          </div>
        ) : content ? (
          <Markdown text={stripFrontmatter(content.content)} />
        ) : null}
      </ScrollArea>

      <div className="ext-skill-foot">
        <span className="ext-skill-foot-note">
          {content?.truncated && !contentLoading ? t`文件较长，只显示前 512 KB。` : ''}
        </span>
        <div className="ext-skill-copy">
          <Button
            size="sm"
            disabled={!content}
            onClick={() => content && void copy(content.content, t`已复制 Markdown`)}
          >
            {t`复制 Markdown`}
          </Button>
        </div>
      </div>
    </div>
  );
}
