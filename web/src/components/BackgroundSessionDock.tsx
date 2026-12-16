import { useState } from 'react';
import { t } from '@lingui/core/macro';
import { Button } from './ui/Button';

interface Props {
  /** Fork the conversation through the runtime's native fork. */
  onFork: () => Promise<void> | void;
}

/**
 * A Claude Code background job owns the transcript, so Hermit cannot resume
 * it here. The dock replaces the composer and offers the native way out: fork
 * a copy and continue there.
 */
export function BackgroundSessionDock({ onFork }: Props) {
  const [busy, setBusy] = useState(false);

  const fork = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await onFork();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="composer background-session-dock">
      <div className="background-session-card">
        <div className="background-session-copy">
          <div className="background-session-title">{t`这是后台会话，不能在这里续聊`}</div>
          <div className="background-session-sub">{t`结束后台任务后可继续，或分叉一份。`}</div>
        </div>
        <Button variant="primary" className="background-session-action" disabled={busy} onClick={() => void fork()}>
          {t`分叉继续`}
        </Button>
      </div>
    </div>
  );
}
