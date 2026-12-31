import { isIP } from 'node:net';
import { unmappedAddress } from '../remote/address.js';

/**
 * Whether this instance may be reachable from the public internet, and which
 * hostnames count as public entry points.
 *
 * This state is deliberately fail-closed: it starts as "public", and only a
 * successful `tailscale serve status` probe that proves there is no Funnel can
 * turn it off. A probe failure must never open the pairing gate.
 */

interface PublicStateInput {
  /** Funnel entries from the latest successful serve probe. */
  funnelOrigins: string[];
  /** `HERMIT_PUBLIC_ORIGINS`, parsed once at module load. */
  envOrigins: string[];
  /** Whether the serve probe itself succeeded. */
  probeOk: boolean;
  /** HTTPS hostnames from the tailnet, used when the serve probe failed. */
  tailnetHttpsHosts: string[];
}

let lastFunnelOrigins: string[] = [];
let publicOrigins: string[] = [];
let publicHosts = new Set<string>();
let secretRequired = true;
let probeOkState = false;

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

/** `Host: example.com:443` / `[::1]:8787` / `localhost.` → lowercase hostname. */
export function hostnameOf(host: string | undefined): string | null {
  if (!host) return null;
  const value = host.trim();
  // A bare IPv6 literal is not a valid URL host without brackets. A real Host
  // header is bracketed, but callers also pass addresses from the tailnet.
  const bare = value.replace(/^\[|\]$/g, '');
  if (isIP(bare)) return bare.toLowerCase();
  try {
    const parsed = new URL(`http://${value}`);
    const name = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return name.replace(/\.$/, '') || null;
  } catch {
    return null;
  }
}

function originHostname(origin: string): string | null {
  try {
    // `URL` keeps a trailing dot; `hostnameOf` removes it, so both sides must
    // agree or `isPublicHost` never matches a real Host header.
    return (
      new URL(origin).hostname
        .replace(/^\[|\]$/g, '')
        .toLowerCase()
        .replace(/\.$/, '') || null
    );
  } catch {
    return null;
  }
}

/**
 * Parse `HERMIT_PUBLIC_ORIGINS`. Only HTTPS origins are accepted: a public
 * entry over plain HTTP would expose the pairing secret and device tokens.
 * An empty path (`https://host/`) is normalized away; any real path, query,
 * fragment or userinfo is rejected.
 */
export function parsePublicOrigins(raw: string | undefined): string[] {
  if (!raw) return [];
  const origins: string[] = [];
  for (const item of raw.split(',')) {
    const value = item.trim();
    if (!value) continue;
    try {
      const url = new URL(value);
      if (url.protocol !== 'https:') throw new Error('只接受 https origin');
      if (url.username || url.password) throw new Error('不接受 userinfo');
      if (url.search || url.hash) throw new Error('不接受 query/hash');
      if (url.pathname && url.pathname !== '/') throw new Error('不接受 path');
      const port = url.port ? `:${url.port}` : '';
      // A trailing dot (easy to copy from `Self.DNSName`) is the same name;
      // normalize it here so the origin also matches the Host allow-list.
      origins.push(`https://${url.hostname.toLowerCase().replace(/\.$/, '')}${port}`);
    } catch (error) {
      // Never echo userinfo: a mistyped `https://user:pw@host` would put the
      // password in the server log. Keep enough of the entry to locate it.
      const shown = value.replace(/\/\/[^/@]*@/, '//***@').slice(0, 200);
      console.warn(`[public-access] 忽略无效的 HERMIT_PUBLIC_ORIGINS 条目：${shown}`, error);
    }
  }
  return unique(origins);
}

const ENV_ORIGINS = parsePublicOrigins(process.env.HERMIT_PUBLIC_ORIGINS);

function apply(input: PublicStateInput): void {
  if (input.probeOk) lastFunnelOrigins = unique(input.funnelOrigins);
  publicOrigins = unique([...input.envOrigins, ...lastFunnelOrigins]);
  // A failed probe cannot prove the absence of Funnel, so it keeps the gate on.
  secretRequired = input.probeOk ? publicOrigins.length > 0 : true;
  probeOkState = input.probeOk;
  const hosts = publicOrigins.map(originHostname).filter((host): host is string => host !== null);
  // Only a failed probe leaves the MagicDNS/Funnel 443 host unknown: it is
  // still the one host that can be the public entry. A successful probe has
  // already named every public origin, so a tailnet-only name stays local.
  if (!input.probeOk) {
    for (const host of input.tailnetHttpsHosts) {
      const name = hostnameOf(host);
      if (name) hosts.push(name);
    }
  }
  publicHosts = new Set(hosts);
}

export function applyPublicState(input: PublicStateInput): void {
  apply(input);
}

/** Serializable public-entry state shared from the Supervisor to the API. */
export interface PublicAccessSnapshot {
  funnelOrigins: string[];
  publicOrigins: string[];
  publicHosts: string[];
  secretRequired: boolean;
  probeOk: boolean;
}

export function snapshotPublicAccess(): PublicAccessSnapshot {
  return {
    funnelOrigins: [...lastFunnelOrigins],
    publicOrigins: [...publicOrigins],
    publicHosts: [...publicHosts],
    secretRequired,
    probeOk: probeOkState,
  };
}

/** Apply a Supervisor-computed snapshot; replaces the local probe state. */
export function applyPublicAccessSnapshot(snapshot: PublicAccessSnapshot): void {
  lastFunnelOrigins = unique(snapshot.funnelOrigins);
  publicOrigins = unique(snapshot.publicOrigins);
  publicHosts = new Set(snapshot.publicHosts);
  secretRequired = snapshot.secretRequired;
  probeOkState = snapshot.probeOk;
}

/** A probe that could not run or timed out. Keeps known origins, closes the gate. */
export function markProbeFailed(): void {
  probeOkState = false;
  secretRequired = true;
}

export function publicMode(): boolean {
  return secretRequired;
}

export function probeOk(): boolean {
  return probeOkState;
}

export function getPublicOrigins(): string[] {
  return [...publicOrigins];
}

export function envPublicOrigins(): string[] {
  return [...ENV_ORIGINS];
}

export function isPublicHost(host: string | undefined): boolean {
  const name = hostnameOf(host);
  return name !== null && publicHosts.has(name);
}

/** Loopback HTTP hostnames only, not every local interface. */
export function isLoopbackHost(host: string | undefined): boolean {
  const name = hostnameOf(host);
  if (!name) return false;
  if (name === 'localhost') return true;
  const value = unmappedAddress(name);
  const family = isIP(value);
  if (family === 4) return value === '127.0.0.1' || value.startsWith('127.');
  return value === '::1';
}

// Initial state is fail-closed until the first successful probe.
apply({ funnelOrigins: [], envOrigins: ENV_ORIGINS, probeOk: false, tailnetHttpsHosts: [] });

/** Test-only reset: back to the fail-closed initial state. */
export function resetPublicStateForTests(): void {
  lastFunnelOrigins = [];
  apply({ funnelOrigins: [], envOrigins: ENV_ORIGINS, probeOk: false, tailnetHttpsHosts: [] });
}
