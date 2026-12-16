import { execFile } from 'node:child_process';
import { networkInterfaces } from 'node:os';
import { promisify } from 'node:util';
import { PORT } from '../config.js';
import { unmappedAddress } from './address.js';
import { childProcessEnv } from '../process/host-env.js';

const execFileAsync = promisify(execFile);

/**
 * The desktop app and launchd do not necessarily inherit the shell PATH, so a
 * bare `tailscale` may be missing while the daemon and Funnel are running.
 * Try the explicit app/Homebrew paths before concluding "not installed".
 */
const FALLBACK_BINS = [
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
  '/opt/homebrew/bin/tailscale',
  '/usr/local/bin/tailscale',
];

let resolvedBin: string | null = null;

async function runTailscale(
  args: string[],
  options: { timeout: number; maxBuffer: number },
): Promise<{ stdout: string }> {
  const candidates = resolvedBin
    ? [resolvedBin]
    : [process.env.HERMIT_TAILSCALE_BIN?.trim(), 'tailscale', ...FALLBACK_BINS].filter((value): value is string =>
        Boolean(value),
      );
  let lastMissing: NodeJS.ErrnoException | null = null;
  for (const bin of candidates) {
    try {
      const result = await execFileAsync(bin, args, { ...options, env: childProcessEnv() });
      resolvedBin = bin;
      return result;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        lastMissing = error as NodeJS.ErrnoException;
        continue;
      }
      // The binary exists but the command failed (daemon down, permissions,
      // older CLI). Remember it: retrying every candidate would hide the real
      // error behind the next ENOENT.
      resolvedBin = bin;
      throw error;
    }
  }
  throw lastMissing ?? Object.assign(new Error('tailscale CLI not found'), { code: 'ENOENT' });
}

/** True when this machine has a tailnet interface, even if the CLI is missing. */
function hasTailnetAddress(): boolean {
  for (const list of Object.values(networkInterfaces())) {
    for (const net of list ?? []) {
      if (net.internal) continue;
      const value = unmappedAddress(net.address);
      if (net.family === 'IPv4') {
        const [first, second] = value.split('.').map(Number);
        if (first === 100 && second !== undefined && second >= 64 && second <= 127) return true;
      } else if (value.toLowerCase().startsWith('fd7a:115c:a1e0:')) {
        return true;
      }
    }
  }
  return false;
}

export interface TailscaleStatus {
  installed: boolean;
  online: boolean;
  ip4?: string;
  ip6?: string;
  dnsName?: string;
  /** Origins this peer may legitimately use, HTTPS first. */
  origins: string[];
  /**
   * The other machines on the tailnet. A paired device's source address lands
   * on one of these, which gives the device list a real name and OS instead of
   * a user agent's claim. Server-side only: it never leaves in `/api/remote`.
   */
  peers: TailscalePeer[];
}

export interface TailscalePeer {
  hostName?: string;
  os?: string;
  online: boolean;
  addresses: string[];
}

const CACHE_MS = 60_000;
let cache: { at: number; value: TailscaleStatus } | null = null;
let inFlight: Promise<TailscaleStatus> | null = null;
let tailscaleLock: Promise<unknown> = Promise.resolve();

function cleanDnsName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  // `tailscale status` keeps the trailing dot; DNS comparisons are
  // case-insensitive, and a Host header may arrive in either case.
  const name = value.trim().replace(/\.$/, '').toLowerCase();
  return name || undefined;
}

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/** `::ffff:a.b.c.d` is the IPv4 address it looks like, not a bracketed IPv6 one. */
function cleanText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text || undefined;
}

/** "localhost" names nothing: a peer that calls itself that has no useful name. */
function usableHostName(value: string | undefined): string | undefined {
  if (!value) return undefined;
  return /^localhost(\.localdomain)?$/i.test(value) ? undefined : value;
}

function parsePeers(raw: unknown): TailscalePeer[] {
  if (!raw || typeof raw !== 'object') return [];
  const peers: TailscalePeer[] = [];
  for (const value of Object.values(raw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') continue;
    const peer = value as {
      HostName?: unknown;
      DNSName?: unknown;
      OS?: unknown;
      Online?: unknown;
      TailscaleIPs?: unknown;
    };
    const addresses = Array.isArray(peer.TailscaleIPs)
      ? peer.TailscaleIPs.filter((item): item is string => typeof item === 'string').map(unmappedAddress)
      : [];
    if (addresses.length === 0) continue;
    // HostName is what the user called the machine; DNSName is the fallback
    // for a node that has none.
    const hostName =
      usableHostName(cleanText(peer.HostName)) ?? usableHostName(cleanDnsName(peer.DNSName)?.split('.')[0]);
    peers.push({
      ...(hostName ? { hostName } : {}),
      ...(cleanText(peer.OS) ? { os: cleanText(peer.OS) } : {}),
      online: peer.Online !== false,
      addresses,
    });
  }
  return peers;
}

export function parseTailscaleStatus(raw: unknown, port: number = PORT): TailscaleStatus {
  const data = (raw ?? {}) as {
    BackendState?: unknown;
    Self?: { DNSName?: unknown; TailscaleIPs?: unknown; Online?: unknown };
    Peer?: unknown;
  };
  const self = data.Self ?? {};
  const addresses = Array.isArray(self.TailscaleIPs)
    ? self.TailscaleIPs.filter((value): value is string => typeof value === 'string').map(unmappedAddress)
    : [];
  const ip4 = addresses.find((value) => IPV4.test(value));
  const ip6 = addresses.find((value) => value.includes(':') && !value.startsWith('::ffff:'));
  const dnsName = cleanDnsName(self.DNSName);
  const online = data.BackendState === 'Running' && self.Online !== false;

  const origins: string[] = [];
  // A stopped backend keeps its last addresses in `Self`, but nothing is
  // reachable through them: advertising the URLs would hide "Tailscale 未连接"
  // behind a working-looking address (and put it in a QR code).
  if (online) {
    if (dnsName) origins.push(`https://${dnsName}`);
    if (ip4) origins.push(`http://${ip4}:${port}`);
    // A raw IPv6 header needs brackets, in URLs and in the Host header alike.
    if (ip6) origins.push(`http://[${ip6}]:${port}`);
  }

  return {
    installed: true,
    online,
    ...(ip4 ? { ip4 } : {}),
    ...(ip6 ? { ip6 } : {}),
    ...(dnsName ? { dnsName } : {}),
    origins,
    peers: parsePeers(data.Peer),
  };
}

/** Does one serve handler proxy to this port on loopback? */
function proxiesToPort(value: unknown, port: number): boolean {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    const targetPort = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
    return (host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]') && targetPort === port;
  } catch {
    return false;
  }
}

/**
 * Hosts whose `tailscale serve` rules proxy to this instance.
 *
 * A rule is keyed by `<host>:<port>`, and the host is the MagicDNS name at the
 * time the rule was created. Renaming the node in the admin console moves the
 * node but not the rule, so the rule keeps answering on a name the node no
 * longer has. Comparing these hosts with the current name tells "serve was
 * never configured" apart from "serve points at the old name".
 */
interface ServeInfo {
  /** Every Web host whose handler proxies to this instance. */
  hosts: string[];
  /** Funnel origins that are enabled and proxy to this instance. */
  funnelOrigins: string[];
  /** Whether this answer came from a successful CLI probe. */
  ok: boolean;
}

const FUNNEL_PORTS = new Set([443, 8443, 10000]);

function hostOfKey(hostPort: string): string | null {
  // Keys are `host:port`; an IPv6 host is bracketed.
  const host = hostPort
    .replace(/:\d+$/, '')
    .replace(/^\[|\]$/g, '')
    .toLowerCase()
    .replace(/\.$/, '');
  return host || null;
}

function portOfKey(hostPort: string): number | null {
  const match = /:(\d+)$/.exec(hostPort);
  return match ? Number(match[1]) : null;
}

export function parseServeInfo(raw: unknown, port: number = PORT): ServeInfo {
  const white = raw as { Web?: unknown; AllowFunnel?: unknown } | null;
  const web = white?.Web;
  const handlersByHost = new Map<string, unknown>();
  const hosts: string[] = [];
  if (web && typeof web === 'object') {
    for (const [hostPort, entry] of Object.entries(web as Record<string, unknown>)) {
      const handlers = (entry as { Handlers?: unknown } | null)?.Handlers;
      if (!handlers || typeof handlers !== 'object') continue;
      const targetsThisPort = Object.values(handlers as Record<string, unknown>).some((handler) =>
        proxiesToPort((handler as { Proxy?: unknown } | null)?.Proxy, port),
      );
      if (!targetsThisPort) continue;
      handlersByHost.set(hostPort, entry);
      const host = hostOfKey(hostPort);
      if (host && !hosts.includes(host)) hosts.push(host);
    }
  }

  const funnel: string[] = [];
  const allow = white?.AllowFunnel;
  if (allow && typeof allow === 'object') {
    for (const [hostPort, enabled] of Object.entries(allow as Record<string, unknown>)) {
      if (enabled !== true) continue;
      const webEntry = handlersByHost.get(hostPort);
      if (!webEntry) continue;
      const host = hostOfKey(hostPort);
      const portNumber = portOfKey(hostPort);
      if (!host || portNumber === null || !FUNNEL_PORTS.has(portNumber)) continue;
      // `hostOfKey` returns a bare hostname; an IPv6 origin needs its brackets.
      const originHost = host.includes(':') ? `[${host}]` : host;
      const origin = portNumber === 443 ? `https://${originHost}` : `https://${originHost}:${portNumber}`;
      if (!funnel.includes(origin)) funnel.push(origin);
    }
  }

  return { hosts, funnelOrigins: funnel, ok: true };
}

/** Kept for callers that only need the stale-host list. */
export function parseServeHosts(raw: unknown, port: number = PORT): string[] {
  return parseServeInfo(raw, port).hosts;
}

const SERVE_CACHE_MS = 60_000;
const SERVE_FAILURE_CACHE_MS = 5_000;
let serveCache: { port: number; at: number; value: ServeInfo } | null = null;
let serveInFlight: Promise<ServeInfo> | null = null;
let serveLock: Promise<unknown> = Promise.resolve();
let lastGoodServe: ServeInfo | null = null;

/**
 * Serialize probes so a forced sample cannot overlap an older one. Without
 * this, a probe that started before the user changed the tailnet could finish
 * after the forced one and leave the cache on the pre-change value.
 */
function locked<T>(
  tail: Promise<unknown>,
  fn: () => Promise<T>,
): {
  run: Promise<T>;
  tail: Promise<unknown>;
} {
  const run = tail.then(fn, fn);
  return {
    run,
    tail: run.then(
      () => undefined,
      () => undefined,
    ),
  };
}

function errorText(error: unknown): string {
  const value = error as { stderr?: unknown; message?: unknown };
  return [value.stderr, value.message].filter((item): item is string => typeof item === 'string').join('\n');
}

/**
 * A CLI that parses but reports "no serve config" is a successful answer, not
 * a failure: the gate may close. Match narrowly; anything else stays unknown.
 */
function isNoServeConfigError(error: unknown): boolean {
  return /no serve config|serve config not found|serve is not configured/i.test(errorText(error));
}

/** The CLI could not reach a daemon at the socket it was given. */
function isDaemonUnreachableError(error: unknown): boolean {
  return /failed to connect to local tailscale daemon|tailscaled is not running|tailscale is stopped/i.test(
    errorText(error),
  );
}

/**
 * Whether a failed probe is itself proof that no Funnel is running.
 *
 * "No serve config" is a real answer from a live daemon. A daemon we cannot
 * reach proves nothing while the tailnet interface is still up: the CLI may be
 * looking at the wrong socket (desktop app vs Homebrew), and that daemon can
 * still be serving Funnel. Once the interface is gone, however, there is no
 * local daemon left to serve it, so the gate can close instead of latching
 * public mode on forever after the user quits Tailscale.
 */
export function isNoFunnelFailure(error: unknown, tailnetAddress: boolean): boolean {
  if (isNoServeConfigError(error)) return true;
  return !tailnetAddress && isDaemonUnreachableError(error);
}

export async function probeServeInfo(port: number = PORT, force = false): Promise<ServeInfo> {
  const ttl = serveCache?.value.ok ? SERVE_CACHE_MS : SERVE_FAILURE_CACHE_MS;
  if (!force && serveCache && serveCache.port === port && Date.now() - serveCache.at < ttl) {
    return serveCache.value;
  }
  if (!force && serveInFlight) return serveInFlight;

  const { run, tail } = locked(serveLock, async () => {
    let value: ServeInfo;
    try {
      const { stdout } = await runTailscale(['serve', 'status', '--json'], {
        timeout: 2000,
        maxBuffer: 4 * 1024 * 1024,
      });
      value = parseServeInfo(JSON.parse(stdout), port);
      lastGoodServe = value;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // ENOENT alone does not prove Tailscale is absent: the desktop app and
      // launchd may not see the CLI while the daemon and Funnel keep running.
      const tailnetAddress = hasTailnetAddress();
      const tailnetOrPublic = tailnetAddress || Boolean(process.env.HERMIT_PUBLIC_ORIGINS?.trim());
      if (code === 'ENOENT' && !tailnetOrPublic) {
        value = { hosts: [], funnelOrigins: [], ok: true };
        lastGoodServe = value;
      } else if (isNoFunnelFailure(error, tailnetAddress)) {
        value = { hosts: [], funnelOrigins: [], ok: true };
        lastGoodServe = value;
      } else {
        // Keep the last good answer for stale-host detection, but do not claim
        // this probe succeeded.
        value = {
          hosts: lastGoodServe?.hosts ?? [],
          funnelOrigins: lastGoodServe?.funnelOrigins ?? [],
          ok: false,
        };
      }
    }
    serveCache = { port, at: Date.now(), value };
    return value;
  });
  serveLock = tail;

  serveInFlight = run;
  try {
    return await run;
  } finally {
    if (serveInFlight === run) serveInFlight = null;
  }
}

export async function probeServeHosts(port: number = PORT, force = false): Promise<string[]> {
  return (await probeServeInfo(port, force)).hosts;
}

/** Cached for a minute: the settings page asks more often than the tailnet changes. */
export async function probeTailscale(port: number = PORT, force = false): Promise<TailscaleStatus> {
  if (!force && cache && Date.now() - cache.at < CACHE_MS) return cache.value;
  if (!force && inFlight) return inFlight;

  const { run, tail } = locked(tailscaleLock, async () => {
    let value: TailscaleStatus = { installed: false, online: false, origins: [], peers: [] };
    try {
      const { stdout } = await runTailscale(['status', '--json'], {
        timeout: 2000,
        maxBuffer: 4 * 1024 * 1024,
      });
      value = parseTailscaleStatus(JSON.parse(stdout), port);
    } catch {
      // Not installed, not running, or not logged in — all the same to the
      // caller: there is no tailnet address to advertise.
    }
    cache = { at: Date.now(), value };
    return value;
  });
  tailscaleLock = tail;

  inFlight = run;
  try {
    return await run;
  } finally {
    if (inFlight === run) inFlight = null;
  }
}
