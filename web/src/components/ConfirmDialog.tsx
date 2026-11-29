import { useId, useRef } from 'react';
import { XIcon } from './Icons';
import { Button } from './ui/Button';
import { Dialog } from './ui/Dialog';
import { Tip } from './ui/Tooltip';
import { t } from '@lingui/core/macro';

interface Props {
  open: boolean;
  title: string;
  message?: string;
  detail?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}

export function ConfirmDialog({
  open,
  title,
  message,
  detail,
  confirmLabel = t`确认`,
  cancelLabel = t`取消`,
  danger = false,
  busy = false,
  onConfirm,
  onClose,
}: Props) {
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  // Two confirms can be mounted at once (a startup warning plus a delete), so
  // the title id must not be a constant.
  const titleId = useId();

  if (!open) return null;

  return (
    <Dialog
      aria-labelledby={titleId}
      scrimClassName="confirm-scrim"
      className="confirm-dialog"
      initialFocus={cancelRef}
      onClose={onClose}
    >
      <div className="confirm-head">
        <h2 id={titleId}>{title}</h2>
        <Tip text={t`关闭`} side="bottom">
          <Button variant="icon" onClick={onClose} aria-label={t`关闭`}>
            <XIcon size={17} />
          </Button>
        </Tip>
      </div>
      {message && <p className="confirm-message">{message}</p>}
      {detail && <div className="confirm-detail">{detail}</div>}
      <div className="confirm-actions">
        <Button variant="ghost" ref={cancelRef} onClick={onClose} disabled={busy}>
          {cancelLabel}
        </Button>
        <Button variant="primary" className={danger ? 'danger-btn' : undefined} onClick={onConfirm} disabled={busy}>
          {busy ? t`处理中…` : confirmLabel}
        </Button>
      </div>
    </Dialog>
  );
}
