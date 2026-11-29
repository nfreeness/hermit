import type { DeviceInfo, RemoteStatus } from '../../api';
import { t } from '@lingui/core/macro';

/**
 * The one state the access strip can be in.
 *
 * A page with four independent cards made the owner read prose to work out
 * whether the phone could connect. This union is computed from the server's
 * probe, so the layout renders one headline and at most one fix.
 */
export type Reachability =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'secure'; origin: string }
  /** A Funnel/public entry. Not self-proven; the QR code and secret are the gate. */
  | { kind: 'public'; origin: string; probeOk: boolean }
  | {
      kind: 'insecure';
      origin: string;
      /** A serve rule still points at the pre-rename host, so HTTPS is missing. */
      staleHost?: string;
    }
  | {
      kind: 'blocked';
      reason: BlockedReason;
      title: string;
      detail: string;
      /** The single action that can unblock this state. */
      fix: 'install' | 'open' | 'serve';
      /** The stale `tailscale serve` host, when that is the reason. */
      staleHost?: string;
    };

export type BlockedReason =
  | 'no-tailscale'
  | 'offline'
  | 'stale-serve'
  | 'funnel-unprobed'
  | 'loopback'
  | 'bound'
  | 'not-allowed'
  | 'no-origin';

/** A reachable state carries the origin; blocked and loading states do not. */
export function originOf(reachability: Reachability): string | undefined {
  return reachability.kind === 'secure' || reachability.kind === 'insecure' || reachability.kind === 'public'
    ? reachability.origin
    : undefined;
}

export function isReachable(reachability: Reachability): boolean {
  return reachability.kind === 'secure' || reachability.kind === 'insecure' || reachability.kind === 'public';
}

/**
 * The server answers with what it can prove; this turns that into the single
 * sentence the strip shows. Order matters: a working HTTPS origin wins over any
 * tailnet reading, and a stale serve rule is more specific than the listener.
 *
 * A failed probe is not a state: the last proven answer stays on screen and the
 * strip adds the failure beside it. Otherwise one retry timeout would hide a
 * working address and disable「配对设备」.
 */
export function describeReachability(status: RemoteStatus | null, error: string | null): Reachability {
  if (!status) return error ? { kind: 'error', message: error } : { kind: 'loading' };
  if (status.https.available && status.https.origin) {
    return { kind: 'secure', origin: status.https.origin };
  }
  // A public entry is not self-probed: it is known from the serve config, and
  // the phone proves it by using it. The QR code carries the pairing secret.
  if (status.funnel.enabled && status.funnel.origin) {
    return {
      kind: 'public',
      origin: status.funnel.origin,
      probeOk: status.funnel.probeOk,
    };
  }
  if (status.http.available && status.http.origin) {
    return status.https.staleHost
      ? {
          kind: 'insecure',
          origin: status.http.origin,
          staleHost: status.https.staleHost,
        }
      : { kind: 'insecure', origin: status.http.origin };
  }
  if (!status.tailscale.installed) {
    return {
      kind: 'blocked',
      reason: 'no-tailscale',
      title: t`其他设备暂时无法访问`,
      detail: t`未安装 Tailscale`,
      fix: 'install',
    };
  }
  if (!status.tailscale.online) {
    return {
      kind: 'blocked',
      reason: 'offline',
      title: t`其他设备暂时无法访问`,
      detail: t`Tailscale 未连接`,
      fix: 'open',
    };
  }
  if (status.https.staleHost) {
    return {
      kind: 'blocked',
      reason: 'stale-serve',
      title: t`HTTPS 指向旧主机名`,
      detail: status.https.staleHost,
      fix: 'serve',
      staleHost: status.https.staleHost,
    };
  }
  if (status.funnel.enabled && !status.funnel.origin) {
    return {
      kind: 'blocked',
      reason: 'funnel-unprobed',
      title: t`公网入口无法确认`,
      detail: t`读不到 Tailscale 的 serve 配置`,
      fix: 'serve',
    };
  }
  if (status.loopbackOnly) {
    return {
      kind: 'blocked',
      reason: 'loopback',
      title: t`其他设备暂时无法访问`,
      detail: t`服务只监听本机`,
      fix: 'serve',
    };
  }
  if (status.http.reason === 'bound') {
    return {
      kind: 'blocked',
      reason: 'bound',
      title: t`其他设备暂时无法访问`,
      detail: t`当前只允许本机访问`,
      fix: 'serve',
    };
  }
  if (status.http.reason === 'not-allowed') {
    return {
      kind: 'blocked',
      reason: 'not-allowed',
      title: t`其他设备暂时无法访问`,
      detail: t`来源不在白名单`,
      fix: 'serve',
    };
  }
  return {
    kind: 'blocked',
    reason: 'no-origin',
    title: t`其他设备暂时无法访问`,
    detail: t`没有可用的访问地址`,
    fix: 'serve',
  };
}

/** The one command that fixes every "no address" state, whatever its cause. */
export function serveCommand(port: number): string {
  return `tailscale serve --bg --https=443 http://127.0.0.1:${port}`;
}

/** Publish that same listener to the internet. Hermit never runs this itself. */
export function funnelCommand(port: number): string {
  return `tailscale funnel --bg --https=443 http://127.0.0.1:${port}`;
}

/** Online first (foreground before background), then the most recent device. */
export function sortDevices(devices: DeviceInfo[]): DeviceInfo[] {
  const rank = (device: DeviceInfo) => (device.local ? 3 : device.online ? (device.visible ? 0 : 1) : 2);
  const seen = (device: DeviceInfo) => {
    const value = Date.parse(device.lastSeenAt ?? device.createdAt);
    return Number.isFinite(value) ? value : 0;
  };
  return [...devices].sort((a, b) => rank(a) - rank(b) || seen(b) - seen(a) || a.label.localeCompare(b.label));
}

export function onlineCount(devices: DeviceInfo[]): number {
  return devices.filter((device) => device.online).length;
}
