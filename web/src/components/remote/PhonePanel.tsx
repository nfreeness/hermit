import { useRef, useState } from 'react';
import { api, setToken, type DeviceInfo } from '../../api';
import { clearTokenFromNative, isMobileApp, openMobileConnect } from '../../mobile';
import { serverOrigin } from '../../serverBase';
import { ConfirmDialog } from '../ConfirmDialog';
import { CopyAction, selectContents } from './CopyAction';
import { Tip } from '../ui/Tooltip';
import { Notice } from '../ui/Notice';
import { dateOf, deviceName, identityLine } from './device-format';
import { t } from '@lingui/core/macro';

interface Props {
  self: DeviceInfo | null;
  origin: string | undefined;
}

/**
 * The paired phone's own page: what it is and the one action it owns — exiting
 * this device by revoking its own key. Every other row (renaming, revoking
 * another device, pairing) stays on the computer.
 */
export function PhonePanel({ self, origin }: Props) {
  const addressRef = useRef<HTMLElement | null>(null);
  const [confirmingExit, setConfirmingExit] = useState(false);
  const [exiting, setExiting] = useState(false);
  const [exitError, setExitError] = useState('');
  // The page is rendered by a paired device that just authorized this read:
  // the socket's online flag is about the WebSocket, not about this window, so
  // it would only contradict the「已连接」above when the socket is reconnecting.
  const identity = self ? identityLine(self) : '';

  /**
   * Revoke this device's own key. The server closes its sockets with 4002 at
   * the same time; either path ends on the app's native connect screen (or
   * /pair in a browser), which is the unconnected state with the scan action.
   */
  const exit = async () => {
    if (!self || exiting) return;
    setExiting(true);
    setExitError('');
    try {
      await api.revokeDevice(self.id);
      // The page's own origin, not the advertised one: the shell keys tokens by
      // the address this WebView was loaded from. Clearing natively and waiting
      // matters because cold start restores that copy, so leaving early could
      // bring the revoked token back. `setToken` mirrors the clear when storage
      // works; the explicit call also covers a stale native copy with no
      // localStorage token (site data cleared, or an earlier 4002 path).
      setToken('');
      await clearTokenFromNative(serverOrigin());
      // The app re-pairs natively; a browser uses the scan-instructions page.
      if (isMobileApp()) openMobileConnect();
      else location.replace('/pair');
    } catch (failure) {
      setExitError(failure instanceof Error ? failure.message : String(failure));
      setExiting(false);
      // The message lives in the card; keeping the scrim open would hide it.
      setConfirmingExit(false);
    }
  };

  return (
    <div className="remote-phone">
      <section className="settings-card remote-status" aria-live="polite">
        <div className="remote-status-main">
          <div className="remote-status-line">
            <span className="remote-dot" data-tone="success" />
            <span className="remote-status-title">{t`已连接`}</span>
            {origin?.startsWith('http://') && (
              <Tip text={t`不能安装到主屏幕或离线打开`}>
                <span className="remote-chip">HTTP</span>
              </Tip>
            )}
          </div>
          {origin && (
            <div className="remote-address">
              <code ref={addressRef}>{origin}</code>
              <CopyAction text={origin} onFallbackSelect={() => selectContents(addressRef.current)} />
            </div>
          )}
        </div>
      </section>

      <section className="settings-card remote-phone-card">
        <div className="remote-phone-name">{self ? deviceName(self) : t`这台设备`}</div>
        {self && <p className="remote-phone-meta">{identity || t`添加于 ${dateOf(self.createdAt)}`}</p>}
        <p className="remote-phone-note">{t`与电脑上的 Hermit 权限相同。配对或解除其他设备请在电脑上操作。`}</p>
        {isMobileApp() && (
          <div className="remote-phone-actions">
            <button type="button" className="btn-ghost" onClick={openMobileConnect}>
              {t`更换服务器`}
            </button>
            {self && (
              <button
                type="button"
                className="btn-ghost danger"
                onClick={() => {
                  setExitError('');
                  setConfirmingExit(true);
                }}
              >
                {t`退出这台设备`}
              </button>
            )}
          </div>
        )}
        {exitError && (
          <Notice tone="danger" className="remote-phone-error">
            {exitError}
          </Notice>
        )}
      </section>

      <ConfirmDialog
        open={confirmingExit}
        title={t`退出这台设备？`}
        message={t`会解除这台设备的配对，令牌立即失效。电脑和其他设备不受影响。`}
        detail={t`退出后需要重新扫描电脑上的二维码才能连接。`}
        confirmLabel={t`解除配对`}
        danger
        busy={exiting}
        onConfirm={() => void exit()}
        onClose={() => {
          if (!exiting) setConfirmingExit(false);
        }}
      />
    </div>
  );
}
