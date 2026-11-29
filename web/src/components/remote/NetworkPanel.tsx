import type { RemoteStatus } from '../../api';
import { Button } from '../ui/Button';
import { Tip } from '../ui/Tooltip';
import { RefreshIcon } from '../Icons';
import { funnelCommand } from './connection-state';
import { t } from '@lingui/core/macro';

interface Props {
  status: RemoteStatus | null;
  busy: boolean;
  /** The last retry failed; the rows still show the last proven answer. */
  probeError: string | null;
  onRetry: () => void;
}

function httpReason(status: RemoteStatus): string {
  if (status.http.available) return status.http.origin ?? t`可用`;
  if (status.http.reason === 'loopback') return t`仅本机`;
  if (status.http.reason === 'bound') return t`仅允许本机`;
  if (status.http.reason === 'not-allowed') return t`不在白名单`;
  return t`不可用`;
}

function Row({ label, value, mono = true }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="remote-network-row">
      <span className="remote-network-label">{label}</span>
      <span className={`remote-network-value${mono ? '' : ' is-muted'}`}>{value}</span>
    </div>
  );
}

/**
 * The evidence behind the state line: tailnet, addresses, serve. The title sits
 * outside the card like the device section's, and the panel is always open on
 * both layouts: it is a short table, not something to hide.
 *
 * 重新检测 lives here, not on the state card: the probe is a network fact, and
 * the state above it is derived from the same answer.
 */
export function NetworkPanel({ status, busy, probeError, onRetry }: Props) {
  const tailscaleTone = !status
    ? 'muted'
    : status.tailscale.online
      ? 'success'
      : status.tailscale.installed
        ? 'warning'
        : 'muted';
  const tailscaleLabel = !status
    ? t`加载中…`
    : status.tailscale.online
      ? t`在线`
      : status.tailscale.installed
        ? t`未连接`
        : t`未安装`;
  const funnelLabel = !status
    ? t`加载中…`
    : !status.funnel.enabled
      ? t`未开启`
      : status.funnel.probeOk
        ? t`已开启`
        : t`无法检测`;

  return (
    <section className="remote-network-section" aria-label={t`网络详情`}>
      <div className="remote-section-head">
        <h2 className="remote-section-title">{t`网络详情`}</h2>
        <div className="remote-network-actions">
          <Tip text={busy ? t`检测中…` : t`重新检测`} side="bottom">
            <Button variant="icon" onClick={onRetry} disabled={busy} aria-label={t`重新检测`}>
              <RefreshIcon size={15} className={busy ? 'remote-spin' : undefined} />
            </Button>
          </Tip>
        </div>
      </div>

      <div className="settings-card remote-network">
        {status ? (
          <>
            <div className="remote-network-row">
              <span className="remote-network-label">Tailscale</span>
              <span className="remote-network-status">
                <span className="remote-dot" data-tone={tailscaleTone} aria-hidden="true" />
                {tailscaleLabel}
              </span>
            </div>
            <Row label="MagicDNS" value={status.tailscale.dnsName ?? '—'} />
            <Row label="IPv4" value={status.tailscale.ip4 ?? '—'} />
            {status.tailscale.ip6 && <Row label="IPv6" value={status.tailscale.ip6} />}
            <Row
              label="HTTPS"
              value={status.https.available ? (status.https.origin ?? t`可用`) : t`未开启`}
              mono={status.https.available}
            />
            <Row
              label={t`公网入口`}
              value={status.funnel.probeOk && status.funnel.origin ? status.funnel.origin : funnelLabel}
              mono={status.funnel.probeOk && Boolean(status.funnel.origin)}
            />
            <Row label="HTTP" value={httpReason(status)} mono={status.http.available} />
            {status.funnel.enabled && status.funnel.probeOk && (
              <p className="remote-network-note">
                {t`公网入口由 Tailscale Funnel 或反向代理提供；Hermit 不会修改它的配置。`}
                <code>{funnelCommand(status.port)}</code>
              </p>
            )}
            {status.funnel.origin && !status.funnel.probeOk && (
              <p className="remote-network-note">
                {t`这是上次检测到的地址，当前无法确认；扫码可能连接失败。`}
                <code>{status.funnel.origin}</code>
              </p>
            )}
            {status.http.available && !status.https.available && (
              <p className="remote-network-note">{t`HTTP 不能安装到主屏幕或离线打开`}</p>
            )}
          </>
        ) : (
          <span className="remote-network-value is-muted remote-network-empty">
            {probeError ? t`加载失败` : t`加载中…`}
          </span>
        )}
        {probeError && (
          <p className="remote-network-note">
            {t`重新检测失败：`}
            {probeError}
          </p>
        )}
      </div>
    </section>
  );
}
