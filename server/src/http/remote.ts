import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { HOST, PORT, getToken } from '../config.js';
import { unmappedAddress } from '../remote/address.js';
import { setDynamicOrigins, sourceAllowed } from './auth.js';
import { probeServeInfo, probeServeHosts, probeTailscale, type TailscaleStatus } from '../remote/probe.js';
import { applyPublicState, envPublicOrigins, getPublicOrigins, probeOk, publicMode } from '../state/public-access.js';

/**
 * Where this machine is reachable from another device.
 *
 * The server owns the answer because it is the only part that can see the
 * tailnet: `tailscale status` names the MagicDNS host, and an HTTPS self-probe
 * proves the certificate, the `tailscale serve` proxy and the Host allow-list
 * all line up. The browser only renders the result and builds a QR code from it.
 */

interface RemoteStatus {
  owner: string;
  port: number;
  /** The listener only accepts connections from this machine. */
  loopbackOnly: boolean;
  /** The tailnet as this machine sees it; peer names stay server-side. */
  tailscale: Omit<TailscaleStatus, 'origins' | 'peers'>;
  https: {
    available: boolean;
    origin?: string;
    /**
     * A serve rule that proxies to this instance but names a host this node no
     * longer has (renamed in the admin console). The settings page asks for
     * the command again instead of blaming the loopback listener.
     */
    staleHost?: string;
  };
  /**
   * `reason` says why there is no direct HTTP address, so the settings page can
   * explain it instead of silently hiding the row.
   */
  http: { available: boolean; origin?: string; reason?: HttpUnavailable };
  /**
   * A public entry (Tailscale Funnel or `HERMIT_PUBLIC_ORIGINS`). This is not
   * proven by a self-probe: from this machine, a Funnel URL may loop back
   * through the tailnet and say nothing about the public internet. `enabled`
   * is fail-closed, so it can read true while `probeOk` is false.
   */
  funnel: { enabled: boolean; origin?: string; probeOk: boolean };
  /** Whether a 6-digit code alone is accepted right now. */
  pairing: { secretRequired: boolean };
}

/** Why no direct HTTP origin can be offered. */
type HttpUnavailable = 'loopback' | 'bound' | 'not-allowed';

/**
 * A loopback listener cannot be reached from another device, whatever its
 * address. `127.0.0.0/8` is all loopback, not just `127.0.0.1`: a server bound
 * to `127.0.0.2` is exactly as unreachable as one bound to `.1`, and the
 * settings page must not advertise either as a phone URL.
 */
export function loopbackOnlyListener(host: string = HOST): boolean {
  // One normalizer for every address comparison: the auth checks already read
  // `::ffff:7f00:1` as `127.0.0.1`, and this answer decides whether the
  // settings page offers a URL at all, so it must not disagree.
  const value = unmappedAddress(
    host
      .trim()
      .replace(/^\[|\]$/g, '')
      .toLowerCase(),
  );
  if (value === 'localhost' || value === '::1') return true;
  return isIP(value) === 4 && value.startsWith('127.');
}

/**
 * The one address the listener answers on, or `null` when it listens on every
 * interface. A server bound to a single address is not reachable through any
 * other one, however reachable that other address is.
 */
function boundAddress(host: string): string | null {
  if (!host || host === '::' || host === '0.0.0.0') return null;
  return host;
}

const HTTPS_PROBE_TIMEOUT_MS = 1500;
const HTTPS_CACHE_MS = 30_000;
/** A failure is usually a restart or a slow first fetch: re-check it soon. */
const HTTPS_FAILURE_CACHE_MS = 5_000;

let httpsCache: { origin: string; available: boolean; at: number } | null = null;
/** Only the newest started probe may write: a slower, older answer must not win. */
let httpsProbeSeq = 0;

async function httpsProbe(origin: string, force = false): Promise<boolean> {
  const ttl = httpsCache?.available ? HTTPS_CACHE_MS : HTTPS_FAILURE_CACHE_MS;
  if (!force && httpsCache && httpsCache.origin === origin && Date.now() - httpsCache.at < ttl) {
    return httpsCache.available;
  }
  const seq = ++httpsProbeSeq;
  let available = false;
  try {
    const response = await fetch(`${origin}/api/health`, {
      headers: { Authorization: `Bearer ${getToken()}` },
      signal: AbortSignal.timeout(HTTPS_PROBE_TIMEOUT_MS),
    });
    if (response.ok) {
      // A serve rule may point at a different Hermit on this machine; only a
      // response from *this* process proves this URL lands here.
      const body = (await response.json()) as { app?: unknown; pid?: unknown };
      available = body.app === 'hermit' && body.pid === process.pid;
    }
  } catch {
    // No serve config, no certificate, tailnet down: all mean "not available".
  }
  if (seq === httpsProbeSeq) httpsCache = { origin, available, at: Date.now() };
  return available;
}

/** The first address a phone on the same network could use, prefixed to a URL. */
function localIPv4(): string | undefined {
  const addresses: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const net of list ?? []) {
      if (net.internal || net.family !== 'IPv4') continue;
      if (net.address.startsWith('169.254.')) continue; // link-local
      addresses.push(net.address);
    }
  }
  // An address the source allow-list accepts beats a merely private one: a
  // Docker bridge (172.17/16) or a VPN utun address is private but refused, so
  // offering it reports "not-allowed" while a usable LAN address sits next to
  // it. The tailnet case is handled separately by the probe's origins.
  // The tailnet address is advertised by the probe's origins, and only while
  // the tailnet is up. Counting it here would resurrect it as a direct HTTP
  // origin the moment `remoteStatus` drops the tailnet origins for being
  // offline — exactly the dead URL that filter exists to avoid.
  const isTailnet = (address: string) => {
    const [first, second] = address.split('.').map(Number);
    return first === 100 && second !== undefined && second >= 64 && second <= 127;
  };
  const allowed = addresses.find((address) => !isTailnet(address) && sourceAllowed(address));
  if (allowed) return allowed;
  // Prefer real LAN ranges: a VPN/TUN adapter (Clash's 198.18/15, a utun
  // address) is often listed first but is not reachable from another phone.
  const isPrivate = (address: string) =>
    address.startsWith('10.') || address.startsWith('192.168.') || /^172\.(1[6-9]|2\d|3[01])\./.test(address);
  return addresses.find(isPrivate) ?? addresses.find((address) => !address.startsWith('198.18.')) ?? addresses[0];
}

function httpsOverride(): string | undefined {
  return process.env.HERMIT_HTTPS_ORIGIN?.trim().replace(/\/$/, '') || undefined;
}

function originHost(origin: string): string | null {
  try {
    // WHATWG URL keeps IPv6 hosts bracketed; `boundAddress` is unbracketed.
    return new URL(origin).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return null;
  }
}

/**
 * A direct HTTP origin only counts when a phone could actually use it: the
 * listener has to accept off-machine connections, the address has to be the one
 * the listener is bound to (if any), and it has to pass the source allow-list.
 * Otherwise the settings page would advertise — and encode into a QR code — a
 * URL that answers 403 or nothing at all.
 */
export function httpOriginFor(
  tailscale: Pick<TailscaleStatus, 'origins'>,
  port: number,
  host: string = HOST,
): { origin?: string; reason?: HttpUnavailable } {
  if (loopbackOnlyListener(host)) return { reason: 'loopback' };
  const bound = boundAddress(host);
  const tailnet = tailscale.origins.find(
    (origin) => origin.startsWith('http://') && (!bound || originHost(origin) === bound),
  );
  if (tailnet) return { origin: tailnet };

  const address = bound ?? localIPv4();
  // A listener bound to an IPv6 or a hostname: nothing to advertise as IPv4.
  if (!address || isIP(address) !== 4) return { reason: 'bound' };
  if (!sourceAllowed(address)) return { reason: 'not-allowed' };
  return { origin: `http://${address}:${port}` };
}

/**
 * The serve host that no longer matches this node, if any.
 *
 * `tailscale serve` keys its rules by the MagicDNS name at creation time. A
 * rename in the admin console moves the node but not the rule, leaving an
 * HTTPS URL that resolves to nothing. A working self-probe means there is
 * nothing to warn about, so callers only use this after that probe fails.
 */
export function staleServeHost(serveHosts: string[], dnsName: string | undefined): string | undefined {
  if (!dnsName) return undefined;
  const current = dnsName.toLowerCase().replace(/\.$/, '');
  return serveHosts.find((host) => host.toLowerCase().replace(/\.$/, '') !== current);
}

/**
 * The tailnet origins the last successful probe proved. A probe can fail for
 * reasons that say nothing about the tailnet (tailscaled restarting, the 2s
 * timeout), and replacing the allow-list with an empty set would 403 every
 * request from a phone that is already connected.
 */
let lastTailnetOrigins: string[] = [];

/** Only the newest full refresh may write the shared state. */
let refreshSeq = 0;

function unique(values: string[]): string[] {
  return [...new Set(values.filter((value) => Boolean(value)))];
}

/** `public-access` takes bare hostnames, not origins. */
function httpsHosts(origins: string[]): string[] {
  return origins
    .filter((origin) => origin.startsWith('https://'))
    .map((origin) => originHost(origin))
    .filter((host): host is string => host !== null);
}

/**
 * Refresh the Origin allow-list from the current tailnet and LAN state.
 *
 * The list used to be filled only at startup (and when the settings page was
 * opened), so a tailscaled that came up after Hermit, or a laptop that moved to
 * another Wi-Fi, left the phone with a permanent 403 that it could not even
 * diagnose (the auth check runs before `/api/remote`). This is cheap enough to
 * run on a timer: it skips the HTTPS self-probe, and `probeTailscale` caches.
 */
export async function refreshAllowedOrigins(port: number = PORT, force = false): Promise<TailscaleStatus> {
  const seq = ++refreshSeq;
  const [tailscale, serve] = await Promise.all([probeTailscale(port, force), probeServeInfo(port, force)]);
  // A newer refresh already wrote: this reading is still valid for the caller,
  // but its tailnet/serve snapshot is older than the shared state.
  if (seq !== refreshSeq) return tailscale;
  // Only a *connected* tailnet proves its origins. `installed && !online` is a
  // restarting tailscaled, not a logout: keep the last good set so a phone
  // that is already connected does not start getting 403s. This is independent
  // of the serve probe: a missing CLI must not remove the tailnet entry.
  if (tailscale.online) lastTailnetOrigins = tailscale.origins;
  applyPublicState({
    funnelOrigins: serve.funnelOrigins,
    envOrigins: envPublicOrigins(),
    probeOk: serve.ok,
    tailnetHttpsHosts: httpsHosts(lastTailnetOrigins),
  });
  const override = httpsOverride();
  const httpOrigin = httpOriginFor({ origins: lastTailnetOrigins }, port).origin;

  setDynamicOrigins(
    unique([
      ...lastTailnetOrigins,
      ...(override ? [override] : []),
      ...(httpOrigin ? [httpOrigin] : []),
      ...getPublicOrigins(),
    ]),
  );
  return tailscale;
}

/**
 * Force a fresh look before showing a pairing code: whether the six digits are
 * enough is decided at that moment, and a minute-old cache would show the
 * wrong flow after the user just turned Funnel on or off.
 */
export async function refreshPublicMode(port: number = PORT): Promise<TailscaleStatus> {
  return refreshAllowedOrigins(port, true);
}

/**
 * Probe order is fixed: the HTTPS self-probe only succeeds once the tailnet
 * hostname is in the dynamic allow-list, so `refreshAllowedOrigins` runs first.
 *
 * `force` is the owner's "重新检测" and the page's blocked-state poll: both are
 * answers to a state the user just changed, so a cached probe would lie.
 */
export async function remoteStatus(owner: string, port: number = PORT, force = false): Promise<RemoteStatus> {
  const tailscale = await refreshAllowedOrigins(port, force);
  const override = httpsOverride();
  // Two different kinds of proof. An HTTPS candidate is verified by the
  // self-probe below, so a retained origin that no longer works is simply not
  // offered — and a transient "offline" reading must not hide a serve rule
  // that still answers. The direct HTTP origin has no probe, so it is offered
  // only while the tailnet is actually up: otherwise the settings page and the
  // QR code would point at an address that refuses connections.
  const provenOrigins = lastTailnetOrigins;
  const publicOrigins = getPublicOrigins();
  const publicSet = new Set(publicOrigins);
  // A public origin is not self-probed: from this machine it may loop back
  // through the tailnet, and in public mode the owner token is not accepted on
  // a public Host. The `funnel` row reports it instead.
  const httpsCandidates = (
    override ? [override] : provenOrigins.filter((origin) => origin.startsWith('https://'))
  ).filter((origin) => !publicSet.has(origin));
  const http = httpOriginFor({ origins: tailscale.online ? provenOrigins : [] }, port);

  let httpsOrigin: string | undefined;
  for (const candidate of httpsCandidates) {
    // Sequential: the usual case has exactly one candidate, and a stale one
    // must not win over the one that works.
    if (await httpsProbe(candidate, force)) {
      httpsOrigin = candidate;
      break;
    }
  }

  // A working HTTPS probe already proves serve points here; only look for a
  // stale rule when nothing answered.
  const staleHost = httpsOrigin ? undefined : staleServeHost(await probeServeHosts(port, force), tailscale.dnsName);

  const { origins: _origins, peers: _peers, ...tailnet } = tailscale;
  return {
    owner,
    port,
    loopbackOnly: loopbackOnlyListener(),
    tailscale: tailnet,
    https: httpsOrigin
      ? { available: true, origin: httpsOrigin }
      : { available: false, ...(staleHost ? { staleHost } : {}) },
    http: http.origin
      ? { available: true, origin: http.origin }
      : { available: false, ...(http.reason ? { reason: http.reason } : {}) },
    funnel: {
      enabled: publicMode(),
      ...(publicOrigins[0] ? { origin: publicOrigins[0] } : {}),
      probeOk: probeOk(),
    },
    pairing: { secretRequired: publicMode() },
  };
}
