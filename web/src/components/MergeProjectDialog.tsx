import { useEffect, useMemo, useRef, useState } from 'react';
import type { ProjectInfo } from '@hermit/protocol';
import { Button } from './ui/Button';
import { Dialog } from './ui/Dialog';
import { Select } from './ui/Select';
import { mergeTargets } from '../utils/projectPaths';
import { t } from '@lingui/core/macro';

interface Props {
  source: { path: string; name: string } | null;
  projects: ProjectInfo[];
  onClose: () => void;
  /** Runs the preference write in the app and reports failure text for the dialog. */
  onSubmit: (sourcePath: string, targetPath: string) => Promise<{ ok: boolean; error?: string }>;
  /** Called after the server accepted the merge and the list was refreshed. */
  onMerged: (sourcePath: string, targetName: string) => void;
}

/**
 * One dialog for both entry points (cost row and project menu). It only sends
 * the merge; execution remains in the source cwd, and the server rejects chains.
 */
export function MergeProjectDialog({ source, projects, onClose, onSubmit, onMerged }: Props) {
  const targets = useMemo(() => {
    if (!source) return [];
    return mergeTargets(projects, source.path);
  }, [projects, source]);
  const [targetPath, setTargetPath] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Invalidates an in-flight request when the dialog moves to another source. */
  const requestRef = useRef(0);

  useEffect(() => {
    requestRef.current += 1;
    setTargetPath('');
    setError(null);
    setBusy(false);
  }, [source?.path]);

  if (!source) return null;

  const target = targets.find((project) => project.path === targetPath) ?? null;
  /**
   * Escape, the scrim and the phone back gesture all land here. Returning
   * `false` tells the phone back guard the dialog is still open, so it keeps
   * a history entry armed instead of letting the next back navigate away.
   */
  const closeIfIdle = (): void | false => {
    if (busy) return false;
    onClose();
  };
  const accept = () => {
    if (!target || busy) return;
    const token = ++requestRef.current;
    setBusy(true);
    setError(null);
    void onSubmit(source.path, target.path)
      .then((result) => {
        if (token !== requestRef.current) return;
        setBusy(false);
        if (!result.ok) {
          if (result.error) setError(result.error);
          return;
        }
        onMerged(source.path, target.name);
        onClose();
      })
      .catch((cause: unknown) => {
        if (token !== requestRef.current) return;
        setBusy(false);
        setError(cause instanceof Error ? cause.message : t`合并失败`);
      });
  };

  return (
    <Dialog label={t`合并项目`} className="confirm-dialog" onClose={closeIfIdle}>
      <div className="confirm-head">
        <h2>{t`合并项目`}</h2>
      </div>
      <p className="confirm-message">{t`将“${source.name}”合并到：`}</p>
      {targets.length > 0 ? (
        <div className="confirm-detail">
          <Select
            label={t`目标项目`}
            value={targetPath}
            placeholder={t`选择目标项目`}
            options={targets.map((project) => ({
              value: project.path,
              label: `${project.name} · ${project.path}`,
            }))}
            onChange={setTargetPath}
            disabled={busy}
          />
        </div>
      ) : (
        <p className="confirm-message">{t`没有可合并的目标项目`}</p>
      )}
      <p className="confirm-message">
        {t`合并只改变项目归类与费用统计，不改变会话的运行目录。合并后可在“设置 → 通用”取消。`}
      </p>
      {error && <p className="confirm-message">{error}</p>}
      <div className="confirm-actions">
        <Button variant="ghost" onClick={onClose} disabled={busy}>
          {t`取消`}
        </Button>
        <Button variant="primary" onClick={accept} disabled={busy || !target}>
          {busy ? t`合并中…` : t`合并`}
        </Button>
      </div>
    </Dialog>
  );
}
