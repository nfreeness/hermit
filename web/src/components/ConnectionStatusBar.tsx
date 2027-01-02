import { useEffect, useRef } from 'react';
import { t } from '@lingui/core/macro';
import type { ConnectionStatus } from '../connectionController';
import { logClientEvent } from '../diagnostics/clientLog';
import { useConnectionNoticeVisible } from '../state/useConnectionNoticeVisible';
import { Notice } from './ui/Notice';

export { useConnectionNoticeVisible } from '../state/useConnectionNoticeVisible';

interface Props {
  status: ConnectionStatus;
  onRetry: () => void;
}

/**
 * One restrained inline notice above the composer: only shown when the reader
 * needs to know why sending is paused. A reconnect that has begun offers retry.
 */
export function ConnectionStatusBar({ status, onRetry }: Props) {
  const visible = useConnectionNoticeVisible(status);
  const shownAtRef = useRef<number | null>(null);
  useEffect(() => {
    if (visible) {
      if (shownAtRef.current === null) {
        shownAtRef.current = Date.now();
        logClientEvent('info', 'conn_notice', { kind: 'connection', action: 'shown', status, elapsedMs: 0 });
      }
      return;
    }
    if (shownAtRef.current !== null) {
      logClientEvent('info', 'conn_notice', {
        kind: 'connection',
        action: 'cleared',
        status,
        elapsedMs: Date.now() - shownAtRef.current,
      });
      shownAtRef.current = null;
    }
  }, [visible, status]);
  if (!visible) return null;

  if (status === 'reconnecting') {
    return (
      <Notice tone="warning" className="connection-status" actions={[{ label: t`重试`, onClick: onRetry }]}>
        {t`连接已断开，正在重连…`}
      </Notice>
    );
  }
  return (
    <Notice tone="neutral" loading className="connection-status">
      {t`正在连接…`}
    </Notice>
  );
}
