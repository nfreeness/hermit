import type { DeviceInfo } from '../../api';
import { serverNowMs } from '../../state/serverClock';
import { formatDayLabel } from '../../utils/time';
import { t } from '@lingui/core/macro';

/**
 * The stored label, or a localized name when the user agent said nothing and
 * the server deliberately left the label empty.
 */
export function deviceName(device: { label: string }): string {
  return device.label || t`未知设备`;
}

/** How long ago a device was last seen, in the coarsest useful unit. */
export function since(iso: string | null): string {
  if (!iso) return t`从未连接`;
  // Server-written timestamps against the server's clock: a phone whose clock
  // is off would otherwise report "3 小时前" for a device that just connected.
  const diff = serverNowMs() - Date.parse(iso);
  if (!Number.isFinite(diff) || diff < 0) return t`刚刚`;
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return t`刚刚`;
  if (minutes < 60) return t`${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t`${hours} 小时前`;
  return t`${Math.floor(hours / 24)} 天前`;
}

export function dateOf(iso: string): string {
  // Same formatter as the rest of the app, in the server's zone: a phone in a
  // time zone behind the server would otherwise show the previous day.
  return formatDayLabel(iso);
}

/**
 * Where the device actually is, and what it claims to be.
 *
 * Three sources, weakest last: the tailnet peer the source address belongs to
 * (a name the owner chose), the address itself, and the user agent — which is
 * a claim a Chromium page can make about being an iPhone. The user agent is
 * only worth showing when nothing better describes the device.
 */
export function identityLine(device: DeviceInfo): string {
  const source = device.local
    ? t`本机浏览器`
    : device.host
      ? device.os
        ? `${device.host} · ${device.os}`
        : device.host
      : device.address;
  const described = device.local || Boolean(device.host || device.os);
  const detail = !described && device.platform && device.browser ? [device.platform, device.browser] : [];
  return [source, ...detail].filter((part): part is string => Boolean(part)).join(' · ');
}

export function stateOf(device: DeviceInfo): {
  tone: 'success' | 'background' | 'muted';
  label: string;
} {
  if (device.local) return { tone: device.online ? 'success' : 'muted', label: t`本机` };
  if (device.visible) return { tone: 'success', label: t`在线` };
  if (device.online) return { tone: 'background', label: t`后台` };
  if (device.lastSeenAt) return { tone: 'muted', label: since(device.lastSeenAt) };
  return { tone: 'muted', label: t`从未连接` };
}
