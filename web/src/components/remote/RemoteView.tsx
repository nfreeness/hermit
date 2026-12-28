import { ScrollArea } from '../ui/ScrollArea';
import { ConfirmDialog } from '../ConfirmDialog';
import { DevicePanel } from './DevicePanel';
import { RemoteBodySkeleton } from './RemotePageSkeleton';
import { NetworkPanel } from './NetworkPanel';
import { PairingDialog } from './PairingDialog';
import { PhonePanel } from './PhonePanel';
import { ReachabilityStrip } from './ReachabilityStrip';
import { isReachable } from './connection-state';
import { deviceName } from './device-format';
import { useRemoteConnection } from './useRemoteConnection';
import type { ToastNotify } from '../ui/Toast';
import { t } from '@lingui/core/macro';

interface Props {
  /** Bumped when a paired device appears, leaves or is renamed. */
  devicesRevision: number;
  onToast: ToastNotify;
  /** The phone shell only reads this page: device management stays on the
      computer even when the browser is not itself a paired device. */
  phoneView?: boolean;
}

/**
 * 远程连接 is a page of its own beside the conversation. A desktop gets the
 * state line and the device list in one column with the network evidence
 * beside them; a narrow window folds that evidence under the list.
 *
 * Pairing is the only modal: it is a short task, and closing it on success
 * points straight at the row that just appeared.
 */
export function RemoteView({ devicesRevision, onToast, phoneView = false }: Props) {
  const conn = useRemoteConnection({ devicesRevision, onToast });
  const canAdd = isReachable(conn.reach);
  const lanHttp =
    conn.pairingOrigin?.startsWith('http://') === true &&
    /^http:\/\/(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(conn.pairingOrigin);

  return (
    <div className="remote-view">
      <ScrollArea align="center" className="remote-scroll" data-mobile-scroll="">
        <div className="remote-page">
          <header className="remote-head">
            <h1 className="remote-title">{t`远程连接`}</h1>
            {!(phoneView || (conn.identityKnown && conn.phone)) && (
              <p className="remote-subtitle">{t`用手机 App 扫描“配对设备”里的二维码连接。`}</p>
            )}
          </header>

          {phoneView ? (
            <PhonePanel self={conn.self} origin={conn.origin} />
          ) : !conn.identityKnown ? (
            <RemoteBodySkeleton />
          ) : conn.phone ? (
            <PhonePanel self={conn.self} origin={conn.origin} />
          ) : (
            <div className="remote-layout">
              <div className="remote-main">
                <ReachabilityStrip
                  reach={conn.reach}
                  port={conn.port}
                  canEnableHttps={conn.status?.tailscale.installed === true && conn.status.tailscale.online === true}
                />
                <DevicePanel
                  devices={conn.devices}
                  count={conn.devicesCount}
                  online={conn.devicesOnline}
                  error={conn.devicesError}
                  canAdd={canAdd}
                  flashDeviceId={conn.flashDeviceId}
                  editingId={conn.editingId}
                  editLabel={conn.editLabel}
                  savingLabel={conn.savingLabel}
                  onAdd={() => void conn.openPairing()}
                  onEditLabel={conn.setEditLabel}
                  onStartRename={conn.startRename}
                  onCancelRename={conn.cancelRename}
                  onSaveRename={() => void conn.saveRename()}
                  onRevoke={conn.setConfirmRevoke}
                  onRetry={() => void conn.retryDevices()}
                />
              </div>
              <aside className="remote-aside">
                <NetworkPanel
                  status={conn.status}
                  busy={conn.busy}
                  probeError={conn.statusError}
                  onRetry={() => void conn.retry()}
                />
              </aside>
            </div>
          )}
        </div>
      </ScrollArea>

      <PairingDialog
        open={conn.pairingOpen}
        phase={conn.pairingPhase}
        code={conn.pairing}
        origin={conn.pairingOrigin}
        remaining={conn.remaining}
        busy={conn.pairingBusy}
        error={conn.pairingError}
        lanHttp={lanHttp}
        pairedLabel={conn.pairedDevice ? deviceName(conn.pairedDevice) : null}
        onClose={conn.closePairing}
        onRegenerate={() => void conn.openPairing()}
      />

      <ConfirmDialog
        open={conn.confirmRevoke !== null}
        title={t`解除与“${conn.confirmRevoke ? deviceName(conn.confirmRevoke) : ''}”的配对？`}
        message={t`这台设备会立即断开，令牌立即失效，需要新的配对码才能重新连接。它启动的运行和终端会一并结束，其他设备不受影响。`}
        confirmLabel={t`解除配对`}
        danger
        busy={conn.revoking}
        onConfirm={() => void conn.revoke()}
        onClose={() => conn.setConfirmRevoke(null)}
      />
    </div>
  );
}
