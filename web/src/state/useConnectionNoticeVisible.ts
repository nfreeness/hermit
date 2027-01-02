import { useEffect, useRef, useState } from 'react';
import type { ConnectionStatus } from '../connectionController';
import { NOTICE_CONNECTING_DELAY_MS, connectionNoticeVisible } from './connectionRecovery';

/**
 * Whether the connection notice belongs on screen: `recovering` is silent
 * inside the grace window, `reconnecting` shows immediately once the grace
 * expired, and `connecting` appears only after its short delay. Browser
 * online/offline signals never affect visibility or copy.
 */
export function useConnectionNoticeVisible(status: ConnectionStatus): boolean {
  const [visible, setVisible] = useState(() => status === 'reconnecting');
  const statusRef = useRef(status);
  const sinceRef = useRef(Date.now());

  useEffect(() => {
    if (status !== statusRef.current) {
      statusRef.current = status;
      sinceRef.current = Date.now();
    }
    const update = () => setVisible(connectionNoticeVisible(status, sinceRef.current, Date.now()));
    update();
    if (status !== 'connecting') return;
    const remaining = Math.max(0, NOTICE_CONNECTING_DELAY_MS - (Date.now() - sinceRef.current));
    const timer = window.setTimeout(update, remaining);
    return () => window.clearTimeout(timer);
  }, [status]);

  return visible;
}
