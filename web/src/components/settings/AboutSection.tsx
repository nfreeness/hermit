import { useEffect, useState } from 'react';
import { api } from '../../api';
import { isMobileApp } from '../../mobile';
import { runDesktopUpdateAction, useDesktopUpdate } from '../../state/desktopUpdate';
import { openUpdateReadyPrompt } from '../../state/updatePrompt';
import { updateActionLabel, updateDescription } from '../../i18n/desktop-update';
import { LogoMark } from '../LogoMark';
import { Button } from '../ui/Button';
import { t } from '@lingui/core/macro';

interface Meta {
  version?: number | string;
  agentSdkVersion?: string;
  home?: string;
  projectsDir?: string;
}

const THIRD_PARTY_NOTICES_URL = 'https://github.com/nfreeness/hermit/blob/main/THIRD_PARTY_NOTICES.md';

interface Props {
  /** The server is serving a newer web build; the toast may have been dismissed. */
  webUpdateAvailable?: boolean;
}

export function AboutSection({ webUpdateAvailable = false }: Props) {
  const [meta, setMeta] = useState<Meta | null>(null);
  const [justChecked, setJustChecked] = useState(false);
  const desktopUpdate = useDesktopUpdate();
  const updateState = desktopUpdate.state;
  const updatePhase = updateState?.phase;
  const updateBusy =
    updatePhase === 'checking' ||
    updatePhase === 'downloading' ||
    updatePhase === 'verifying' ||
    updatePhase === 'installing';
  const updateDescriptionText =
    justChecked && updatePhase === 'idle' ? t`已是最新版本。` : updateDescription(updateState, desktopUpdate.supported);

  useEffect(() => {
    let cancelled = false;
    void api
      .meta()
      .then((value) => {
        if (!cancelled) setMeta(value);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const onUpdate = async () => {
    if (updatePhase === 'available') {
      await runDesktopUpdateAction('download');
      return;
    }
    if (updatePhase === 'ready') {
      openUpdateReadyPrompt();
      return;
    }
    if (updatePhase === 'error' && updateState?.failedOperation === 'download') {
      await runDesktopUpdateAction('download');
      return;
    }
    if (updatePhase === 'error' && updateState?.failedOperation === 'install') {
      await runDesktopUpdateAction('install');
      return;
    }
    if (updatePhase === 'error' || updatePhase === 'idle' || updatePhase === undefined) setJustChecked(false);
    const next = await runDesktopUpdateAction('check');
    if (next?.phase === 'idle') setJustChecked(true);
  };

  return (
    <div className="settings-section about-section">
      <header className="settings-section-head">
        <h2>{t`版本与更新`}</h2>
      </header>

      <div className="about-lockup">
        <LogoMark className="about-mark" />
        <strong>Hermit</strong>
      </div>

      <dl className="about-facts">
        <dt>{t`Hermit 版本`}</dt>
        <dd>v{meta?.version ?? '2'}</dd>
        <dt>Claude Agent SDK</dt>
        <dd>{meta?.agentSdkVersion ?? '—'}</dd>
        <dt>{t`项目目录（只读）`}</dt>
        <dd className="mono">{meta?.projectsDir ?? '~/.claude/projects'}</dd>
        <dt>{t`应用状态`}</dt>
        <dd className="mono">~/.hermit-ai</dd>
      </dl>

      <h3 className="settings-subhead">{t`第三方组件`}</h3>
      <div className="about-action">
        <div className="about-action-text">
          <div>Claude Code</div>
          <p>{t`随 Hermit 分发，未修改；使用受 Anthropic 条款约束。`}</p>
        </div>
        <div className="settings-actions">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => window.open(THIRD_PARTY_NOTICES_URL, '_blank', 'noopener,noreferrer')}
          >
            {t`查看声明`}
          </Button>
        </div>
      </div>

      {desktopUpdate.supported && (
        <>
          <h3 className="settings-subhead">{t`应用更新`}</h3>
          <div className="about-action">
            <div className="about-action-text">
              <div>{t`桌面应用`}</div>
              <p>{updateDescriptionText}</p>
            </div>
            <div className="settings-actions">
              {updatePhase === 'ready' && <span className="settings-value">{t`待重启`}</span>}
              <Button
                variant={updatePhase === 'ready' ? 'primary' : 'ghost'}
                size="sm"
                disabled={updateBusy}
                onClick={() => void onUpdate()}
              >
                {updateActionLabel(updateState)}
              </Button>
            </div>
          </div>
        </>
      )}

      {isMobileApp() && (
        <>
          <h3 className="settings-subhead">{t`页面`}</h3>
          <div className="about-action">
            <div className="about-action-text">
              <div>{t`远端界面`}</div>
              <p>{webUpdateAvailable ? t`有新版本可用，刷新后生效。` : t`从服务器重新加载当前界面。`}</p>
            </div>
            <div className="settings-actions">
              {webUpdateAvailable && <span className="settings-value">{t`有新版本`}</span>}
              <Button variant="ghost" size="sm" onClick={() => location.reload()}>
                {t`刷新页面`}
              </Button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
