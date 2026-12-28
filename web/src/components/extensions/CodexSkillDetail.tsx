import type { AgentBackend, CodexSkillInfo } from '@hermit/protocol';
import { Button } from '../ui/Button';
import { Switch } from '../ui/Switch';
import type { ToastNotify } from '../ui/Toast';
import { copyTextToClipboard } from '../../utils/clipboard';
import { t } from '@lingui/core/macro';
import { ExtDetailHead, Tag, codexSkillScopeLabel, requestKey, writableScope } from './shared';
import { SkillContentPreview, useSkillContent } from './SkillContent';

interface Props {
  backend: AgentBackend;
  skill: CodexSkillInfo;
  /** Project the row was rendered for; null is the user-level overview. */
  cwd: string | null;
  /** Resolved plugin display name, when the sibling plugin module has it. */
  pluginName: string | null;
  pending: ReadonlySet<string>;
  onToggle: (next: boolean) => void;
  onToast: ToastNotify;
  onClose: () => void;
}

/**
 * Codex's skill detail: the fields the runtime actually reports. There is no
 * per-skill invocation mode here, only the runtime's own enable switch and the
 * Markdown the skill is defined by.
 */
export function CodexSkillDetail({ backend, skill, cwd, pluginName, pending, onToggle, onToast, onClose }: Props) {
  const { content, error, loading } = useSkillContent(backend, skill.path, cwd);
  const toggleKey = requestKey('skill', skill.path, writableScope(cwd), cwd);
  const busy = pending.has(toggleKey);
  const title = skill.displayName ?? skill.name;

  const copy = async (text: string, message: string) => {
    const ok = await copyTextToClipboard(text);
    onToast(ok ? message : t`复制失败`, ok ? undefined : { tone: 'error' });
  };

  return (
    <div className="ext-skill-detail">
      <ExtDetailHead
        level={3}
        title={title}
        tags={
          <>
            <Tag soft>{codexSkillScopeLabel(skill.scope)}</Tag>
            {skill.pluginId && <Tag soft>{pluginName ?? skill.pluginId}</Tag>}
          </>
        }
        description={skill.description}
        actions={
          <Switch
            checked={skill.enabled}
            disabled={busy}
            label={t`${skill.enabled ? t`停用` : t`启用`} ${title}`}
            onChange={onToggle}
          />
        }
        onClose={onClose}
      />

      <div className="ext-skill-meta">
        <span className="ext-path">{skill.path}</span>
        <Button size="sm" onClick={() => void copy(skill.path, t`已复制路径`)}>
          {t`复制路径`}
        </Button>
      </div>

      <SkillContentPreview content={content} error={error} loading={loading} />

      {content?.truncated && !loading && (
        <div className="ext-skill-foot">
          <span className="ext-skill-foot-note">{t`文件较长，只显示前 512 KB。`}</span>
        </div>
      )}
    </div>
  );
}
