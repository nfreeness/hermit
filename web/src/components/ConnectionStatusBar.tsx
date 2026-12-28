import { useEffect, useState } from 'react';
import { t } from '@lingui/core/macro';
import type { ConnectionStatus } from '../connectionController';
import { Notice } from './ui/Notice';

interface Props {
  status: ConnectionStatus;
  onRetry: () => void;
}

/** How long an initial `connecting` may take before it deserves a row. */
const CONNECTING_SHOW_DELAY_MS = 1500;

/**
 * One restrained inline notice above the composer: only shown when the reader
 * needs to know why sending is paused. The browser being offline explains
 * itself and recovers on its own; a reconnect that has begun offers retry.
 */
export function ConnectionStatusBar({ status, onRetry }: Props) {
  const [online, setOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine));
  const [showConnecting, setShowConnecting] = useState(false);

  useEffect(() => {
    const onOnline = () => setOnline(true);
    const onOffline = () => setOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  useEffect(() => {
    if (status !== 'connecting') {
      setShowConnecting(false);
      return;
    }
    const timer = window.setTimeout(() => setShowConnecting(true), CONNECTING_SHOW_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [status]);

  if (status === 'online' || status === 'unauthorized') return null;
  // A brief foreground recovery is silent while the browser still has a
  // network; a real outage or an offline browser is shown right away.
  if (status === 'recovering' && online) return null;
  if (status === 'connecting' && !showConnecting) return null;

  if (!online) {
    return (
      <Notice tone="neutral" className="connection-status">
        {t`网络已断开，恢复后自动重连`}
      </Notice>
    );
  }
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
