import { useEffect, useId, useRef, useState } from 'react';
import type { ConfigRecoveryInfo } from '@hermit/protocol';
import { t } from '@lingui/core/macro';
import { formatDateTime } from '../utils/time';
import { XIcon } from './Icons';
import { ConfirmDialog } from './ConfirmDialog';
import { Button } from './ui/Button';
import { Dialog } from './ui/Dialog';
import { Tip } from './ui/Tooltip';

interface Props {
  open: boolean;
  recovery: ConfigRecoveryInfo | null;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onRecover: (action: 'restore' | 'adopt' | 'reset') => void;
  onRecheck: () => void;
}

/**
 * The single prompt for an externally changed or unreadable config.json.
 * Closing is always allowed ("稍后处理"): a write attempt will reopen it.
 */
export function ConfigRecoveryDialog({ open, recovery, busy, error, onClose, onRecover, onRecheck }: Props) {
  const titleId = useId();
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);

  useEffect(() => {
    setConfirmReset(false);
  }, [open, recovery?.reason, recovery?.externalHash]);

  if (!open || !recovery) return null;

  const externalChange = recovery.reason === 'external_change';
  const externalMissing = recovery.externalHash === 'missing';
  const detected = externalChange && !externalMissing ? formatDateTime(recovery.detectedAt) : '';
  const candidate = recovery.candidate;
  const saved = candidate ? formatDateTime(candidate.savedAt) : '';
  const canRestore = Boolean(candidate);
  const showRecheck = !externalChange || !recovery.adoptable;

  const message = externalChange
    ? candidate
      ? externalMissing
        ? t`config.json 已缺失。可恢复到 ${saved} 的版本（${candidate.projectCount} 个项目、${candidate.sectionCount} 个分区）。`
        : detected
          ? t`config.json 在 ${detected} 被外部修改。可恢复到 ${saved} 的版本（${candidate.projectCount} 个项目、${candidate.sectionCount} 个分区）。`
          : t`config.json 被外部修改。可恢复到 ${saved} 的版本（${candidate.projectCount} 个项目、${candidate.sectionCount} 个分区）。`
      : externalMissing
        ? t`config.json 已缺失。`
        : t`config.json 被外部修改。`
    : candidate
      ? t`config.json 无法读取。可恢复到 ${saved} 的版本（${candidate.projectCount} 个项目、${candidate.sectionCount} 个分区）。`
      : t`config.json 无法读取或已丢失，原文件未修改。可修复文件后重新检查，或以空配置继续。`;

  const detail =
    externalChange && recovery.backupPath
      ? t`外部修改已备份到：${recovery.backupPath}`
      : !externalChange && recovery.backupPath
        ? t`原文件备份位置：${recovery.backupPath}`
        : null;

  return (
    <>
      <Dialog
        aria-labelledby={titleId}
        scrimClassName="confirm-scrim"
        className="confirm-dialog"
        initialFocus={cancelRef}
        onClose={() => {
          if (!busy) onClose();
        }}
      >
        <div className="confirm-head">
          <h2 id={titleId}>{externalChange ? t`配置文件被外部修改` : t`配置文件无法读取`}</h2>
          <Tip text={t`关闭`} side="bottom">
            <Button variant="icon" onClick={onClose} disabled={busy} aria-label={t`关闭`}>
              <XIcon size={17} />
            </Button>
          </Tip>
        </div>
        <p className="confirm-message">{message}</p>
        {detail && <div className="confirm-detail">{detail}</div>}
        {error && (
          <div className="confirm-detail" role="alert">
            {error}
          </div>
        )}
        <div className="confirm-actions">
          <Button variant="ghost" ref={cancelRef} onClick={onClose} disabled={busy}>
            {t`稍后处理`}
          </Button>
          {showRecheck && (
            <Button variant="ghost" onClick={onRecheck} disabled={busy}>
              {t`重新检查`}
            </Button>
          )}
          {externalChange && recovery.adoptable && (
            <Button variant="ghost" onClick={() => onRecover('adopt')} disabled={busy}>
              {t`保留外部修改`}
            </Button>
          )}
          {canRestore ? (
            <Button variant="primary" onClick={() => onRecover('restore')} disabled={busy}>
              {busy ? t`处理中…` : t`恢复上一份配置`}
            </Button>
          ) : (
            <Button variant="primary" onClick={() => setConfirmReset(true)} disabled={busy}>
              {t`以空配置继续`}
            </Button>
          )}
        </div>
      </Dialog>
      <ConfirmDialog
        open={confirmReset}
        title={t`以空配置继续？`}
        message={t`当前 config.json 会被替换为空配置，项目、分区和偏好将不再显示。`}
        detail={
          externalMissing
            ? t`config.json 已缺失，没有原文件需要备份。`
            : recovery.backupPath
              ? t`原文件已备份到：${recovery.backupPath}`
              : t`原文件会先移入恢复备份目录；若无法保存原文件，不会继续。`
        }
        confirmLabel={t`以空配置继续`}
        danger
        busy={busy}
        onConfirm={() => {
          setConfirmReset(false);
          onRecover('reset');
        }}
        onClose={() => {
          if (!busy) setConfirmReset(false);
        }}
      />
    </>
  );
}
