import type { AgentBackend, ExtensionToggleRequest, SkillInfo, SkillOverride } from '@hermit/protocol';
import { Button } from '../ui/Button';
import { SegmentedTabs } from '../ui/SegmentedTabs';
import type { ToastNotify } from '../ui/Toast';
import { copyTextToClipboard } from '../../utils/clipboard';
import { t } from '@lingui/core/macro';
import {
  ExtDetailHead,
  Tag,
  originLabel,
  requestKey,
  skillMode,
  skillModeOption,
  skillModes,
  skillStatusLabel,
} from './shared';
import { SkillContentPreview, useSkillContent } from './SkillContent';

interface Props {
  backend: AgentBackend;
  skill: SkillInfo;
  cwd: string | null;
  projectName: string | null;
  projectScope: boolean;
  writeScope: 'user' | 'local';
  pending: ReadonlySet<string>;
  onToggle: (request: ExtensionToggleRequest) => void;
  onToast: ToastNotify;
  onClose: () => void;
}

/**
 * The selected skill, used both inline (desktop master-detail) and inside the
 * full-screen dialog on a phone. There is only one copy of the preview and
 * mode logic; the container decides how it is framed.
 */
export function SkillDetail({
  backend,
  skill,
  cwd,
  projectName,
  projectScope,
  writeScope,
  pending,
  onToggle,
  onToast,
  onClose,
}: Props) {
  const { content, error, loading } = useSkillContent(backend, skill.path, cwd);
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
    onToast(ok ? message : t`复制失败`, ok ? undefined : { tone: 'error' });
  };

  return (
    <div className="ext-skill-detail">
      <ExtDetailHead
        level={3}
        title={
          <>
            {skill.name}
            {skill.kind === 'command' && <Tag>{t`命令`}</Tag>}
          </>
        }
        tags={
          <>
            <Tag soft>{originLabel(skill.scope, projectName)}</Tag>
            {showStatus && <Tag soft>{status}</Tag>}
          </>
        }
        description={skill.description}
        actions={
          projectScope &&
          skill.overrideScope === 'local' && (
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
          )
        }
        onClose={onClose}
      />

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

      <SkillContentPreview content={content} error={error} loading={loading} />

      <div className="ext-skill-foot">
        <span className="ext-skill-foot-note">
          {content?.truncated && !loading ? t`文件较长，只显示前 512 KB。` : ''}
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
