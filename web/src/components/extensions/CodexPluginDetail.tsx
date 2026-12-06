import { useEffect, useState } from 'react';
import type { AgentBackend, PluginDetailView } from '@hermit/protocol';
import { api } from '../../api';
import { Button } from '../ui/Button';
import { Dialog } from '../ui/Dialog';
import { ScrollArea } from '../ui/ScrollArea';
import { Switch } from '../ui/Switch';
import { t } from '@lingui/core/macro';
import { ExtDetailHead, Tag, requestKey } from './shared';

interface Props {
  backend: AgentBackend;
  /** Plugin id exactly as the row carries it. */
  id: string;
  /** Derived from the parent snapshot, so a write moves this switch too. */
  enabled: boolean;
  pending: ReadonlySet<string>;
  onToggle: (next: boolean) => void;
  onClose: () => void;
}

/**
 * A Codex plugin's detail, read when the card is opened. The content fields do
 * not change when the switch moves, so they are fetched once; the switch is
 * derived from the page's list and survives the dialog.
 */
export function CodexPluginDetailDialog({ backend, id, enabled, pending, onToggle, onClose }: Props) {
  const [detail, setDetail] = useState<PluginDetailView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  const busy = pending.has(requestKey('plugin', id, 'user', null));

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    api
      .pluginDetail(backend, id, null)
      .then((next) => {
        if (!cancelled) setDetail(next);
      })
      .catch((cause) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : t`加载失败`);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [backend, id, attempt]);

  const title = detail?.displayName ?? detail?.name ?? id;
  const hasSkills = (detail?.skills.length ?? 0) > 0;
  const hasHooks = (detail?.hooks.length ?? 0) > 0;
  const hasMcp = (detail?.mcpServers.length ?? 0) > 0;
  const hasApps = (detail?.apps.length ?? 0) > 0;

  return (
    <Dialog className="ext-plugin-dialog" label={t`${title} 插件`} onClose={onClose}>
      <ExtDetailHead
        title={title}
        version={detail?.version}
        description={detail?.description}
        tags={detail && <Tag soft>{detail.marketplace}</Tag>}
        actions={
          <Switch
            checked={enabled}
            disabled={busy}
            label={t`${enabled ? t`停用` : t`启用`} ${title}`}
            onChange={onToggle}
          />
        }
        onClose={onClose}
      />

      {loading ? (
        <div className="costs-loading">
          <span className="costs-spinner" />
          {t`正在加载插件详情…`}
        </div>
      ) : error ? (
        <div className="costs-error" role="alert">
          <span>{error}</span>
          <Button size="sm" onClick={() => setAttempt((value) => value + 1)}>
            {t`重试`}
          </Button>
        </div>
      ) : detail ? (
        <ScrollArea className="ext-plugin-detail-scroll" scroll="auto">
          <div className="ext-plugin-detail">
            {hasSkills && (
              <section className="ext-plugin-detail-group">
                <span className="ext-plugin-detail-title">{t`技能`}</span>
                <div className="ext-plugin-detail-list">
                  {detail.skills.map((skill) => (
                    <div className="ext-plugin-detail-row" key={skill.path ?? skill.name}>
                      <strong>{skill.name}</strong>
                      {skill.description && <span>{skill.description}</span>}
                    </div>
                  ))}
                </div>
              </section>
            )}

            {hasHooks && (
              <section className="ext-plugin-detail-group">
                <span className="ext-plugin-detail-title">Hooks</span>
                <div className="ext-plugin-detail-list">
                  {detail.hooks.map((hook) => (
                    <div className="ext-plugin-detail-row" key={`${hook.event}:${hook.key}`}>
                      <strong>{hook.event}</strong>
                      <code className="ext-path">{hook.key}</code>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {hasMcp && (
              <section className="ext-plugin-detail-group">
                <span className="ext-plugin-detail-title">MCP</span>
                <div className="ext-plugin-detail-list">
                  {detail.mcpServers.map((server) => (
                    <div className="ext-plugin-detail-row" key={server}>
                      <strong>{server}</strong>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {hasApps && (
              <section className="ext-plugin-detail-group">
                <span className="ext-plugin-detail-title">{t`应用`}</span>
                <div className="ext-plugin-detail-list">
                  {detail.apps.map((app) => (
                    <div className="ext-plugin-detail-row" key={app.id}>
                      <strong>{app.name}</strong>
                      {app.description && <span>{app.description}</span>}
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>
        </ScrollArea>
      ) : null}
    </Dialog>
  );
}
