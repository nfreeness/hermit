import { useEffect, useState } from 'react';
import { t } from '@lingui/core/macro';
import type { ConnectionStatus } from '../connectionController';
import { Button } from './ui/Button';

interface Props {
  status: ConnectionStatus;
  onRetry: () => void;
  /** The window still shows a run it last saw active; its state may be stale. */
  hasKnownRun: boolean;
}

/** How long an initial `connecting` may take before it deserves a row. */
const CONNECTING_SHOW_DELAY_MS = 1500;

/**
 * One restrained inline row above the composer: only shown when the reader
 * needs to know why sending is paused or that what they see may be stale.
 */
export function ConnectionStatusBar({ status, onRetry, hasKnownRun }: Props) {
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

  const networkDown = !online;
  const message = networkDown
    ? t`网络不可用，恢复后会自动重连`
    : status === 'reconnecting'
      ? t`连接已断开，正在重连…`
      : t`正在连接…`;
  const staleHint = hasKnownRun && !networkDown && status === 'reconnecting';

  return (
    <div className="connection-status" role="status" aria-live="polite">
      <span className="connection-status-dot" aria-hidden="true" />
      <span className="connection-status-text">
        {message}
        {staleHint && <span className="connection-status-hint">{t`运行状态可能不是最新，重连后会自动更新`}</span>}
      </span>
      <Button variant="ghost" size="sm" className="connection-status-retry" onClick={onRetry}>
        {t`重试`}
      </Button>
    </div>
  );
}
