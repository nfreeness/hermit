import { useEffect, useId, useRef, useState } from 'react';
import { Button } from './ui/Button';
import { Dialog } from './ui/Dialog';
import { Input } from './ui/Input';
import { XIcon } from './Icons';
import { Tip } from './ui/Tooltip';
import { t } from '@lingui/core/macro';
import { SIDEBAR_LIMITS } from '@hermit/protocol';

interface Props {
  open: boolean;
  title: string;
  initialName?: string;
  /** Compare case-insensitively; the server enforces the same rule. */
  existingNames?: readonly string[];
  confirmLabel?: string;
  onSubmit: (name: string) => void;
  onClose: () => void;
}

/** Create or rename a section. Validation mirrors the server's stable errors. */
export function SectionNameDialog({
  open,
  title,
  initialName = '',
  existingNames = [],
  confirmLabel = t`保存`,
  onSubmit,
  onClose,
}: Props) {
  const titleId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [value, setValue] = useState(initialName);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setValue(initialName);
    setError(null);
    const timer = window.setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 20);
    return () => window.clearTimeout(timer);
  }, [initialName, open]);

  if (!open) return null;

  const submit = () => {
    const name = value.trim();
    if (!name) {
      setError(t`分区名称不能为空`);
      return;
    }
    if (name.length > SIDEBAR_LIMITS.sectionName) {
      setError(t`分区名称过长`);
      return;
    }
    if (existingNames.some((item) => item.toLocaleLowerCase() === name.toLocaleLowerCase())) {
      setError(t`已有同名分区`);
      return;
    }
    onSubmit(name);
    onClose();
  };

  return (
    <Dialog
      aria-labelledby={titleId}
      scrimClassName="confirm-scrim"
      className="confirm-dialog"
      initialFocus={inputRef}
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
      <p className="confirm-message">{t`整理会话`}</p>
      <Input
        ref={inputRef}
        className="section-name-field"
        value={value}
        maxLength={SIDEBAR_LIMITS.sectionName}
        aria-label={t`分区名称`}
        placeholder={t`分区名称`}
        onChange={(event) => {
          setValue(event.target.value);
          setError(null);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
            event.preventDefault();
            submit();
          }
        }}
      />
      {error && <p className="confirm-message section-name-error">{error}</p>}
      <div className="confirm-actions">
        <Button variant="ghost" onClick={onClose}>
          {t`取消`}
        </Button>
        <Button variant="primary" onClick={submit}>
          {confirmLabel}
        </Button>
      </div>
    </Dialog>
  );
}
