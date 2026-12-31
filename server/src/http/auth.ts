import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { BlockList, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import type { Request } from 'express';
import type { WsClientDescriptor } from '@hermit/protocol';
import { PORT, getToken, refreshTokenFromFile, refreshTokenFromFileAsync, writeTokenFile } from '../config.js';
import { unmappedAddress } from '../remote/address.js';
import { createSourceThrottle } from '../state/audit.js';
import { CodedError } from '../coded-error.js';
import { LEGACY_DEVICE_ID, deviceById, devicesUnavailable, resolveDeviceToken } from '../state/devices.js';
import { consumeWsTicket } from '../state/ws-tickets.js';
import { verifyAttachmentSignature } from './attachment-signature.js';
import { extensionIconRefAsync } from '../extensions/icons.js';
import { fileImageRefAsync } from './file-image-url.js';
import { isLoopbackHost, isPublicHost, publicMode } from '../state/public-access.js';

/**
 * The active token. Mutable so a local client can rotate it without a
 * restart; every request and every new WebSocket handshake reads this value.
 * Only `authenticate()` may consult it: a second "is this the token" helper is
 * a second gate, and the gate has to stay one function.
 */
let activeToken = getToken();

/**
 * Internal headers the Supervisor writes after stripping any client-supplied
 * value. Only trusted when the API is reached over the internal Unix socket
 * (no socket peer address), so legacy TCP requests can never spoof them. A
 * Unix-socket request without `x-hermit-supervisor-internal: 1` fails closed.
 */
export const SUPERVISOR_HEADER_PREFIX = 'x-hermit-supervisor-';
export const SUPERVISOR_INTERNAL_HEADER = 'x-hermit-supervisor-internal';
export const SUPERVISOR_PEER_HEADER = 'x-hermit-supervisor-peer';
export const SUPERVISOR_HOST_HEADER = 'x-hermit-supervisor-host';
export const SUPERVISOR_ORIGIN_HEADER = 'x-hermit-supervisor-origin';
export const SUPERVISOR_XFF_HEADER = 'x-hermit-supervisor-xff';
export const SUPERVISOR_CONNECTION_ID_HEADER = 'x-hermit-supervisor-connection-id';
export const SUPERVISOR_PUBLIC_ENTRY_HEADER = 'x-hermit-supervisor-public-entry';

export function isSupervisorHeader(name: string): boolean {
  return name.toLowerCase().startsWith(SUPERVISOR_HEADER_PREFIX);
}

export interface RequestSource {
  /** Request arrived over the internal Unix socket from the Supervisor. */
  internal: boolean;
  peer?: string;
  host?: string;
  origin?: string;
  xff?: string;
  connectionId?: string;
  publicEntry?: boolean;
}

export interface SupervisorMetaInput {
  peer?: string;
  host?: string;
  origin?: string;
  xff?: string;
  connectionId?: string;
  publicEntry?: boolean;
}

function singleHeader(req: IncomingMessage | Request, name: string): string | undefined {
  const raw = req.headers[name];
  if (Array.isArray(raw)) return raw[0];
  return typeof raw === 'string' ? raw : undefined;
}

function trimmedHeader(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Headers injected by the Supervisor for one forwarded request. Values are
 * linearized so a client-supplied header can never smuggle a second line.
 */
export function supervisorMetaHeaders(input: SupervisorMetaInput): Record<string, string> {
  const clean = (value: string | undefined): string | undefined => {
    if (typeof value !== 'string') return undefined;
    const normalized = value.replace(/[\r\n]+/g, ' ').trim();
    return normalized.length > 0 ? normalized : undefined;
  };
  const headers: Record<string, string> = { [SUPERVISOR_INTERNAL_HEADER]: '1' };
  const peer = clean(input.peer);
  if (peer) headers[SUPERVISOR_PEER_HEADER] = peer;
  const host = clean(input.host);
  if (host) headers[SUPERVISOR_HOST_HEADER] = host;
  const origin = clean(input.origin);
  if (origin) headers[SUPERVISOR_ORIGIN_HEADER] = origin;
  const xff = clean(input.xff);
  if (xff) headers[SUPERVISOR_XFF_HEADER] = xff;
  const connectionId = clean(input.connectionId);
  if (connectionId) headers[SUPERVISOR_CONNECTION_ID_HEADER] = connectionId;
  if (input.publicEntry) headers[SUPERVISOR_PUBLIC_ENTRY_HEADER] = '1';
  return headers;
}

/** Real request origin metadata: socket peer on TCP, stamped headers on the internal socket. */
export function requestSource(req: IncomingMessage | Request): RequestSource {
  const remote = req.socket?.remoteAddress;
  if (remote) {
    return {
      internal: false,
      peer: remote,
      host: singleHeader(req, 'host'),
      origin: singleHeader(req, 'origin'),
      xff: singleHeader(req, 'x-forwarded-for'),
    };
  }
  if (singleHeader(req, SUPERVISOR_INTERNAL_HEADER) !== '1') {
    // Direct connection to the internal socket without Supervisor metadata:
    // expose nothing, so every auth check fails closed.
    return { internal: true };
  }
  return {
    internal: true,
    peer: trimmedHeader(singleHeader(req, SUPERVISOR_PEER_HEADER)),
    host: trimmedHeader(singleHeader(req, SUPERVISOR_HOST_HEADER)),
    origin: trimmedHeader(singleHeader(req, SUPERVISOR_ORIGIN_HEADER)),
    xff: trimmedHeader(singleHeader(req, SUPERVISOR_XFF_HEADER)),
    connectionId: trimmedHeader(singleHeader(req, SUPERVISOR_CONNECTION_ID_HEADER)),
    ...(singleHeader(req, SUPERVISOR_PUBLIC_ENTRY_HEADER) === '1' ? { publicEntry: true } : {}),
  };
}

/**
 * Pick up a token rotation performed by the API process. Used by the
 * Supervisor before answering health/stop directly; the API already updates
 * its own active token when it rotates. The refresh is asynchronous so the
 * request path performs no synchronous file read.
 */
export async function syncActiveTokenFromFile(): Promise<void> {
  const disk = await refreshTokenFromFileAsync();
  if (disk && !tokensEqual(disk, activeToken)) {
    activeToken = disk;
    lastRetired = null;
  }
}

/**
 * Replace the token and return the new value. Callers must also close live
 * WebSocket/terminal sessions: those were authenticated at handshake time and
 * would otherwise keep their access.
 */
/** After write-lease grant, reload the token owner/key from disk. */
export function reloadAuthTokenForWriter(): void {
  const disk = refreshTokenFromFile();
  if (disk) activeToken = disk;
}

export function rotateToken(): string {
  if (process.env.HERMIT_TOKEN) {
    throw new CodedError('token_env_managed', '令牌由 HERMIT_TOKEN 环境变量管理，请修改环境变量后重启');
  }
  const next = randomBytes(24).toString('base64url');
  writeTokenFile(next);
  activeToken = next;
  return next;
}

/**
 * How long the duplicate-click case may present the token it just retired.
 * Long enough for two tabs clicking at once, short enough that a leaked token
 * does not survive the rotation that was meant to revoke it.
 */
const RETIRED_GRACE_MS = 10_000;
let lastRetired: { token: string; at: number } | null = null;

/**
 * Rotate unless this request is a duplicate of a rotation that already happened.
 *
 * Two local tabs pressing "重置" at once are one intent. The second request was
 * authorized by the token the first just retired, so it gets the current token
 * instead of retiring that one too. Only the immediately previous token, and
 * only for a short window, is accepted; an older token is no longer a
 * credential, so a leaked one cannot retrieve its successor.
 */
export function rotateTokenUnlessDuplicate(presented: string | null): {
  token: string;
  rotated: boolean;
} {
  if (presented && !tokensEqual(presented, activeToken)) {
    // Either the duplicate-click window or a token the HTTP gate should have
    // rejected. Never let an old token trigger another rotation.
    return { token: activeToken, rotated: false };
  }
  const previous = activeToken;
  const token = rotateToken();
  lastRetired = { token: previous, at: Date.now() };
  return { token, rotated: true };
}

/**
 * The token the last rotation retired, while the duplicate window is open.
 * Only `POST /token/rotate` accepts it; every other route rejects it.
 */
function isRetiredToken(candidate: string | null): boolean {
  return (
    candidate !== null &&
    lastRetired !== null &&
    tokensEqual(candidate, lastRetired.token) &&
    Date.now() - lastRetired.at < RETIRED_GRACE_MS
  );
}

/**
 * A local request carrying the token the first of two concurrent rotations
 * just retired. `POST /token/rotate` accepts it so the second tab receives the
 * already-current token instead of a 401; every other route rejects it.
 */
export function isRetiredOwnerRequest(req: IncomingMessage | Request): boolean {
  return isLocalRequest(req) && isRetiredToken(tokenFromRequest(req));
}

/**
 * Hash both sides before comparing: `timingSafeEqual` needs equal lengths, and
 * a length check on the raw strings would leak the token's size.
 */
function tokensEqual(left: string, right: string): boolean {
  const a = createHash('sha256').update(left).digest();
  const b = createHash('sha256').update(right).digest();
  return timingSafeEqual(a, b);
}

/**
 * Every address this machine answers on. Only an Origin/Host allow-list:
 * reaching the server from one of these addresses does **not** skip the token.
 * A Tailscale or LAN peer is remote, whichever address it used.
 *
 * Re-read periodically rather than snapshotted at import: a laptop moves
 * between networks (DHCP, Wi-Fi, a VPN coming up), and a boot-time snapshot
 * would keep rejecting the new address until the process restarted.
 */
let knownCache: { at: number; value: Set<string> } | null = null;
const KNOWN_ADDRESSES_TTL_MS = 5_000;

function readKnownAddresses(): Set<string> {
  const addresses = new Set<string>(['127.0.0.1', '::1']);
  for (const list of Object.values(networkInterfaces())) {
    for (const net of list ?? []) {
      if (!net.internal) addresses.add(net.address);
    }
  }
  knownCache = { at: Date.now(), value: addresses };
  return addresses;
}

function knownAddresses(): Set<string> {
  // This runs several times per request (client address, Origin allow-list,
  // local-request check); a few seconds of cache keeps that off the hot path
  // while still noticing a laptop that changed networks.
  if (knownCache && Date.now() - knownCache.at < KNOWN_ADDRESSES_TTL_MS) {
    return knownCache.value;
  }
  return readKnownAddresses();
}

/**
 * Origins discovered at runtime (Tailscale MagicDNS, serve host, …). Filled by
 * `setDynamicOrigins` once the server knows how it is reachable.
 */
let dynamicOrigins: string[] = [];

export function setDynamicOrigins(origins: string[]): void {
  dynamicOrigins = origins.map((origin) => origin.trim()).filter(Boolean);
}

/**
 * Security state shared by the Supervisor. `AuthSecuritySnapshot` carries the
 * Origin/Host allow-list, its port set and this machine's interface addresses
 * computed by the Supervisor; `AuthSecurityOverlay` is applied by the API so
 * both processes reach the same auth decision without the API probing again.
 */
export interface AuthSecuritySnapshot {
  dynamicOrigins: string[];
  configuredOrigins: string[];
  allowedHostnames: string[];
  allowedPorts: string[];
  ownAddresses: string[];
}

interface AuthSecurityOverlay {
  dynamicOrigins: string[];
  configuredOrigins: Set<string>;
  allowedHostnames: Set<string>;
  allowedPorts: Set<string>;
  ownAddresses: Set<string>;
}

let securityOverlay: AuthSecurityOverlay | null = null;

export function applyAuthSecurityOverlay(snapshot: AuthSecuritySnapshot): void {
  securityOverlay = {
    dynamicOrigins: [...snapshot.dynamicOrigins],
    configuredOrigins: new Set(snapshot.configuredOrigins),
    allowedHostnames: new Set(snapshot.allowedHostnames),
    allowedPorts: new Set(snapshot.allowedPorts),
    ownAddresses: new Set(snapshot.ownAddresses.map((address) => address.toLowerCase())),
  };
}

export function clearAuthSecurityOverlay(): void {
  securityOverlay = null;
}

/**
 * Fail-closed overlay for an API that has connected but not yet received its
 * first `security.state` snapshot: only loopback names/addresses are allowed,
 * public mode stays on, and no dynamic origin is trusted.
 */
export function applyFailClosedAuthOverlay(): void {
  securityOverlay = {
    dynamicOrigins: [],
    configuredOrigins: new Set(),
    allowedHostnames: new Set(['localhost', '127.0.0.1', '::1']),
    allowedPorts: new Set(ALLOWED_PORTS),
    ownAddresses: new Set(['127.0.0.1', '::1']),
  };
}

/** Snapshot the live auth context for the Supervisor to publish. */
export function snapshotAuthSecurity(): AuthSecuritySnapshot {
  const addresses = readKnownAddresses();
  return {
    dynamicOrigins: [...dynamicOrigins],
    configuredOrigins: [...configuredOrigins()],
    allowedHostnames: [...allowedHostnames()],
    allowedPorts: [...ALLOWED_PORTS],
    ownAddresses: [...addresses],
  };
}

/**
 * Called when a browser Origin fails the allow-list. The remote layer uses it
 * to re-probe Tailscale immediately: a phone that is already open should not
 * wait for the periodic refresh after the tailnet comes up or the LAN address
 * changes, and it cannot ask `/api/remote` because the auth check runs first.
 * Handlers must be cheap and rate-limit themselves.
 */
let originRejectedHandler: ((origin: string) => void) | null = null;

export function setOriginRejectedHandler(handler: ((origin: string) => void) | null): void {
  originRejectedHandler = handler;
}

function notifyOriginRejected(origin: string): void {
  try {
    originRejectedHandler?.(origin);
  } catch {
    // A refresh hook must never turn a clean 403 into a 500.
  }
}

export function isLoopback(address: string | undefined): boolean {
  if (!address) return false;
  const value = unmappedAddress(address);
  return value === '127.0.0.1' || value.startsWith('127.') || value === '::1';
}

export function tokenFromRequest(req: IncomingMessage | Request): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) return auth.slice(7).trim();
  if ('query' in req && req.query && typeof req.query.token === 'string') {
    return req.query.token;
  }
  const url = req.url ?? '';
  const queryIndex = url.indexOf('?');
  if (queryIndex >= 0) {
    const params = new URLSearchParams(url.slice(queryIndex + 1));
    const token = params.get('token');
    if (token) return token;
  }
  return null;
}

/**
 * Which key was presented: the owner token from `token`, or one paired
 * device's own key. Both carry the same authority; the difference is that a
 * device key can be revoked alone and can be named in the UI and the audit.
 */
interface AuthIdentity {
  deviceId: string;
  legacy: boolean;
  /** Optional diagnostics description carried by a WebSocket ticket. */
  client?: WsClientDescriptor;
}

/** The key-to-identity decision, shared by HTTP and the WebSocket handshake. */
async function authenticateCandidate(candidate: string | null): Promise<AuthIdentity | null> {
  if (!candidate) return null;
  if (tokensEqual(candidate, activeToken)) return { deviceId: LEGACY_DEVICE_ID, legacy: true };
  const device = await resolveDeviceToken(candidate);
  return device ? { deviceId: device.id, legacy: false } : null;
}

export async function authenticate(req: IncomingMessage | Request): Promise<AuthIdentity | null> {
  return authenticateCandidate(tokenFromRequest(req));
}

/**
 * The identity decided at the upgrade handshake, carried to the connection
 * handler. Re-authenticating there would be a second, later answer — a key
 * revoked in between must not come back as an anonymous connection.
 */
const IDENTITY_KEY = Symbol('hermit.identity');

export function attachIdentity(req: IncomingMessage | Request, identity: AuthIdentity | undefined): void {
  if (identity) {
    (req as unknown as Record<symbol, unknown>)[IDENTITY_KEY] = identity;
  }
}

export function identityOf(req: IncomingMessage | Request): AuthIdentity | null {
  const value = (req as unknown as Record<symbol, unknown>)[IDENTITY_KEY];
  return value && typeof value === 'object' ? (value as AuthIdentity) : null;
}

/* ------------------------------ source allow-list ------------------------- */

/**
 * Default sources: this machine and the tailnet. A LAN peer is *not* trusted
 * just because it can reach the port; a user who wants it adds a CIDR through
 * `HERMIT_ALLOWED_SOURCES` (e.g. `192.168.3.0/24`).
 *
 * Tailscale uses 100.64.0.0/10 for IPv4 and fd7a:115c:a1e0::/48 for IPv6.
 */
const DEFAULT_SOURCES = ['127.0.0.0/8', '::1/128', '100.64.0.0/10', 'fd7a:115c:a1e0::/48'];

interface ParsedSource {
  net: string;
  prefix: number;
  type: 'ipv4' | 'ipv6';
}

function parseSource(raw: string): ParsedSource | null {
  const value = raw.trim();
  if (!value) return null;
  const slash = value.lastIndexOf('/');
  const net = slash >= 0 ? value.slice(0, slash) : value;
  const family = isIP(net);
  if (family === 0) return null;
  const max = family === 4 ? 32 : 128;
  // A trailing slash is a typo, not "/0": `Number('')` is 0, which would
  // silently widen the allow-list to every address.
  const prefixText = slash >= 0 ? value.slice(slash + 1) : '';
  if (slash >= 0 && !/^\d+$/.test(prefixText)) return null;
  const prefix = slash >= 0 ? Number(prefixText) : max;
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > max) return null;
  return { net, prefix, type: family === 4 ? 'ipv4' : 'ipv6' };
}

/**
 * Exported so tests can exercise the parser without touching the environment.
 * An unparseable entry is skipped rather than fatal, but `onInvalid` reports
 * it: a typo in HERMIT_ALLOWED_SOURCES should not look like it took effect.
 */
export function buildSourceList(raw?: string, onInvalid?: (value: string) => void): BlockList {
  const list = new BlockList();
  const values = [...DEFAULT_SOURCES, ...(raw ? raw.split(',') : [])];
  for (const raw of values) {
    const value = raw.trim();
    if (!value) continue;
    const parsed = parseSource(value);
    if (!parsed) {
      onInvalid?.(value);
      continue;
    }
    try {
      list.addSubnet(parsed.net, parsed.prefix, parsed.type);
    } catch {
      onInvalid?.(value);
    }
  }
  return list;
}

const SOURCE_LIST = buildSourceList(process.env.HERMIT_ALLOWED_SOURCES, (value) => {
  console.warn(`[auth] 忽略无效的来源白名单条目：${value}`);
});

export function sourceAllowedByList(address: string | undefined, list: BlockList): boolean {
  if (!address) return false;
  const value = unmappedAddress(address);
  const family = isIP(value);
  if (family === 0) return false;
  try {
    return list.check(value, family === 4 ? 'ipv4' : 'ipv6');
  } catch {
    return false;
  }
}

export function sourceAllowed(address: string | undefined): boolean {
  return sourceAllowedByList(address, SOURCE_LIST);
}

/**
 * The address that actually originated the request. The Vite proxy and a
 * same-host reverse proxy connect over loopback, so only then is
 * `X-Forwarded-For` trusted; otherwise a LAN client could spoof it.
 *
 * Walk from the **right**: proxies append (`$proxy_add_x_forwarded_for`,
 * Vite's `xfwd`, Go's ReverseProxy), so everything a client sends stays to the
 * left of what the innermost proxy saw. Taking the leftmost entry lets a remote
 * client claim `127.0.0.1` and pass for local. The first entry from the right
 * that is not this machine is the furthest hop still trustworthy — with two
 * same-host proxies (`tailscale serve` → nginx) the rightmost entry is the
 * other proxy, not the client.
 */
export function clientAddress(req: IncomingMessage | Request): string | undefined {
  const source = requestSource(req);
  const remote = source.peer;
  const forwarded = source.xff;
  if (isLoopback(remote) && typeof forwarded === 'string' && forwarded.trim()) {
    const entries = forwarded
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index];
      if (!entry) continue;
      const value = unmappedAddress(entry);
      if (!isOwnAddress(value)) return value;
    }
  }
  return remote ? unmappedAddress(remote) : undefined;
}

/** An address that belongs to this machine: loopback or one of its interfaces. */
function isOwnAddress(address: string | undefined): boolean {
  if (!address) return false;
  if (isLoopback(address)) return true;
  const value = unmappedAddress(address).toLowerCase();
  if (securityOverlay) {
    // The API trusts only the Supervisor's address snapshot; do not read the
    // local interface table here, or the two processes could disagree.
    return securityOverlay.ownAddresses.has(value);
  }
  if (knownAddresses().has(value)) return true;
  // A miss can just be a stale cache: the laptop joined another network and
  // the browser opened the new address before the TTL ran out. Read the
  // interfaces again rather than answer "remote" — that false negative rejects
  // the owner key from this very machine, and the web client reads the 401 as
  // a dead key and deletes it. The address exists right now, so a fresh read
  // settles it; a genuinely remote peer just pays one extra read per request.
  return readKnownAddresses().has(value);
}

/**
 * True only for a request that really originates on this machine. Loopback is
 * the usual case; a browser on this machine may also have opened the LAN or
 * tailnet address, which is still this machine.
 *
 * In public mode the address is not enough: `tailscale serve`/a reverse proxy
 * reaches us over loopback on behalf of the whole internet, and the public
 * Funnel entry answers on the tailnet name. Only a loopback *Host* means the
 * request came from a browser on this machine. X-Forwarded-For does not help
 * here: a public client can claim `127.0.0.1` in it.
 */
export function isLocalRequest(req: IncomingMessage | Request): boolean {
  // The address check comes first in both modes: a remote peer can put any
  // Host on the wire, so `Host: 127.0.0.1` alone must never mean "local".
  if (!isOwnAddress(clientAddress(req))) return false;
  if (publicMode()) return isLoopbackHost(requestSource(req).host);
  return true;
}

/**
 * Whether the source may reach the server at all.
 *
 * A loopback peer is normally a local process, and `clientAddress` would go on
 * to trust its X-Forwarded-For. That is right for the Vite proxy, but wrong for
 * a public tunnel: Funnel forwards a public client from loopback and the XFF
 * address is not on the allow-list, so the owner's own phone would be rejected.
 * A public Host on a loopback peer is the tunnel itself; that request passed
 * the application-layer gate (secret + token) instead of the network gate.
 */
export function sourceAllowedForRequest(req: IncomingMessage | Request): boolean {
  const source = requestSource(req);
  const peer = source.peer;
  if (!isLoopback(peer)) return sourceAllowed(peer);
  if (isPublicHost(source.host)) return true;
  // Everything else on loopback keeps the old meaning: Vite's `xfwd` makes a
  // remote browser still remote, so an unapproved LAN client stays rejected.
  return sourceAllowed(clientAddress(req));
}

/**
 * The owner: the key in `token`, used from this machine.
 *
 * Source alone is not a credential — a proxy or tunnel that reaches the server
 * over loopback looks local. Pairing and device management are the one place
 * where authority *is* split, so they check the key as well as the address.
 * A paired device therefore cannot mint a successor, even if it appears local.
 */
export function isOwnerRequest(req: IncomingMessage | Request): boolean {
  if (!isLocalRequest(req)) return false;
  const candidate = tokenFromRequest(req);
  return candidate !== null && tokensEqual(candidate, activeToken);
}

/**
 * The local owner key presented strictly as an `Authorization: Bearer` header.
 *
 * Stopping the service is the one action that must never arrive as a `?token=`
 * URL (proxy logs and history keep query strings) or with a paired device key.
 * This is a separate predicate on purpose: it does not call `tokenFromRequest`
 * and therefore cannot inherit the query-token fallback.
 */
export function isLocalOwnerHeaderRequest(req: IncomingMessage | Request): boolean {
  if (!isLocalRequest(req)) return false;
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return false;
  const candidate = header.slice(7).trim();
  return candidate.length > 0 && tokensEqual(candidate, activeToken);
}

/**
 * A paired key may revoke itself. It is the only device its token can name, so
 * dropping it cannot lock out another phone or the computer; managing someone
 * else's device still requires the owner.
 */
export async function isSelfDeviceRequest(req: IncomingMessage | Request, id: string): Promise<boolean> {
  const identity = await authenticate(req);
  return identity !== null && !identity.legacy && identity.deviceId === id;
}

/**
 * Who may remove a device row: the owner for any device, a paired key only for
 * its own. Kept here next to the two predicates so the route cannot drift back
 * to owner-only without a failing test.
 */
export async function mayRevokeDevice(req: IncomingMessage | Request, id: string): Promise<boolean> {
  return isOwnerRequest(req) || (await isSelfDeviceRequest(req, id));
}

/**
 * A blocked source is a network-level event, not a failed login: log it once a
 * minute per address so a scanner cannot flood the audit log.
 */
const REJECT_LOG_MS = 60_000;
const noteSourceRejected = createSourceThrottle('source.rejected', REJECT_LOG_MS);

/**
 * The served API port, Vite's dev/build preview defaults, and the web port a
 * dev supervisor was told to use (`HERMIT_WEB_PORT`). A custom Vite port is
 * still the page's Origin, so leaving it out rejects every API call from a
 * dev instance started on anything but 5173.
 */
const ALLOWED_PORTS = new Set(
  [String(PORT), process.env.HERMIT_WEB_PORT, '5173', '4173'].filter((port): port is string => Boolean(port)),
);

function configuredOrigins(): Set<string> {
  if (securityOverlay) return securityOverlay.configuredOrigins;
  const raw = process.env.HERMIT_ALLOWED_ORIGINS;
  if (!raw) return new Set();
  return new Set(
    raw
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),
  );
}

function currentDynamicOrigins(): string[] {
  return securityOverlay ? securityOverlay.dynamicOrigins : dynamicOrigins;
}

function parseOrigin(value: string): URL | null {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed;
  } catch {
    return null;
  }
}

function hostnameOf(host: string | undefined): string | null {
  if (!host) return null;
  try {
    return new URL(`http://${host}`).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return null;
  }
}

function bareHostname(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
}

/** Hostnames allowed in an Origin or Host header; never used to skip the token. */
function allowedHostnames(): Set<string> {
  if (securityOverlay) return securityOverlay.allowedHostnames;
  const names = new Set<string>(['localhost', '127.0.0.1', '::1']);
  for (const address of knownAddresses()) names.add(address.toLowerCase());
  for (const raw of [...dynamicOrigins, ...configuredOrigins()]) {
    const parsed = parseOrigin(raw);
    if (parsed) names.add(bareHostname(parsed));
  }
  return names;
}

function portOf(url: URL): string {
  return url.port || (url.protocol === 'https:' ? '443' : '80');
}

/** The port must be one this server serves, or the port of an allowed origin. */
function originPortAllowed(parsed: URL): boolean {
  const port = portOf(parsed);
  const allowedPorts = securityOverlay ? securityOverlay.allowedPorts : ALLOWED_PORTS;
  if (allowedPorts.has(port)) return true;
  const hostname = bareHostname(parsed);
  for (const raw of [...currentDynamicOrigins(), ...configuredOrigins()]) {
    const entry = parseOrigin(raw);
    if (entry && bareHostname(entry) === hostname && portOf(entry) === port) return true;
  }
  return false;
}

export function originAllowed(origin: string | undefined, hostHeader: string | undefined): boolean {
  if (!origin) return true; // non-browser clients / same-origin navigations
  const parsed = parseOrigin(origin);
  if (!parsed) return false;

  const names = allowedHostnames();
  // DNS-rebinding guard: an Origin from a public domain is never accepted,
  // even if the request reached us through loopback.
  if (!names.has(bareHostname(parsed))) return false;
  if (!originPortAllowed(parsed)) return false;

  if (hostHeader) {
    const hostName = hostnameOf(hostHeader);
    if (!hostName || !names.has(hostName)) return false;
  }
  return true;
}

export interface AccessDecision {
  ok: boolean;
  status: number;
  error?: string;
  identity?: AuthIdentity;
}

/**
 * The owner key is the key of *this machine*, full stop. Every other device
 * gets its own key by pairing, which is what makes it revocable. A paired key
 * works from wherever it is used; the owner key only works here.
 */
function identityAllowedFrom(identity: AuthIdentity, req: IncomingMessage | Request): boolean {
  if (!identity.legacy) return true;
  return isLocalRequest(req);
}

const noteLegacyRemoteDenied = createSourceThrottle('token.remote_denied', REJECT_LOG_MS);

/**
 * The device table could not be read just now (fd pressure, a permission
 * change), so an unrecognized key may still be perfectly valid. That is a 503,
 * not a 401: the web client reads 401 as "this key is dead" and deletes it,
 * which would sign every paired device out over a momentary failure. The owner
 * key never depends on this file, so the owner can still get in and repair it.
 */
function deviceStoreUnreadable(req: IncomingMessage | Request): boolean {
  return devicesUnavailable() && tokenFromRequest(req) !== null;
}

/**
 * Source, Host and Origin for the one route that must work before a key
 * exists. Host is required even without an Origin: this route mints
 * credentials, and a DNS-rebinding page reaches it with the attacker's own
 * Host header.
 */
export function checkPairAccess(req: IncomingMessage | Request): AccessDecision {
  const source = clientAddress(req);
  if (!sourceAllowedForRequest(req)) {
    noteSourceRejected(source);
    return { ok: false, status: 403, error: 'source not allowed' };
  }
  const request = requestSource(req);
  const host = request.host;
  const origin = request.origin;
  const hostName = hostnameOf(host);
  if (!hostName || !allowedHostnames().has(hostName)) {
    // A phone that opens the MagicDNS URL right after a restart hits this check
    // first: the tailnet name is not in the allow-list until the first probe
    // lands. Arm the same on-demand re-probe as the Origin branch, or the phone
    // keeps 403ing until the periodic refresh.
    notifyOriginRejected(origin ?? host ?? '');
    return { ok: false, status: 403, error: 'host not allowed' };
  }
  if (origin && !originAllowed(origin, host)) {
    notifyOriginRejected(origin);
    return { ok: false, status: 403, error: 'origin not allowed' };
  }
  return { ok: true, status: 200 };
}

export async function checkApiRequestAccess(
  req: IncomingMessage,
  method: string,
  requestPath: string,
  query: Record<string, unknown>,
): Promise<AccessDecision> {
  const source = clientAddress(req);
  if (!sourceAllowedForRequest(req)) {
    noteSourceRejected(source);
    return { ok: false, status: 403, error: 'source not allowed' };
  }

  const request = requestSource(req);
  const origin = request.origin;
  const host = request.host;

  if (origin && !originAllowed(origin, host)) {
    notifyOriginRejected(origin);
    return { ok: false, status: 403, error: 'origin not allowed' };
  }

  // No loopback exemption: every /api call needs a key, on every interface.
  // The one exception is a duplicate local rotation: it presents the token the
  // first click retired, and the route answers with the current one.
  if (method === 'POST' && requestPath === '/token/rotate' && isRetiredOwnerRequest(req)) {
    return { ok: true, status: 200 };
  }
  // An `<img>` cannot send a header. Its URL carries a signature bound to that
  // one immutable attachment, so reading it does not require the long-lived
  // key to sit in the page. Source, Origin and Host checks already ran above.
  if (method === 'GET' && requestPath.startsWith('/attachments/')) {
    const id = requestPath.slice('/attachments/'.length);
    if (!id.includes('/') && verifyAttachmentSignature(id, query.sig)) {
      return { ok: true, status: 200 };
    }
  }
  // A plugin logo is the same shape: an `<img>` URL. The signature covers the
  // path, size and mtime, so this reads one unmodified icon and nothing else.
  if (method === 'GET' && requestPath === '/extensions/icon') {
    if (await extensionIconRefAsync(query)) {
      return { ok: true, status: 200 };
    }
  }
  // A file-preview image is the same shape. The preview response mints the URL
  // only after the normal path policy passed, and the signature keeps it bound
  // to that one image and unmodified bytes.
  if (method === 'GET' && requestPath === '/files/image') {
    if (await fileImageRefAsync(query)) {
      return { ok: true, status: 200 };
    }
  }
  const identity = await authenticate(req);
  if (identity && identityAllowedFrom(identity, req)) {
    return { ok: true, status: 200, identity };
  }
  if (identity) {
    noteLegacyRemoteDenied(source);
    return { ok: false, status: 401, error: 'unauthorized' };
  }
  if (deviceStoreUnreadable(req)) {
    return { ok: false, status: 503, error: 'device store unavailable' };
  }
  return { ok: false, status: 401, error: 'unauthorized' };
}

export async function checkHttpAccess(req: Request): Promise<AccessDecision> {
  return checkApiRequestAccess(req, req.method, req.path, (req.query ?? {}) as Record<string, unknown>);
}

interface UpgradeDecision {
  ok: boolean;
  status: number;
  reason?: string;
  identity?: AuthIdentity;
}

export async function checkUpgrade(req: IncomingMessage): Promise<UpgradeDecision> {
  const source = clientAddress(req);
  if (!sourceAllowedForRequest(req)) {
    noteSourceRejected(source);
    return { ok: false, status: 403, reason: 'Forbidden' };
  }

  const request = requestSource(req);
  const origin = request.origin;
  const host = request.host;

  if (origin && !originAllowed(origin, host)) {
    notifyOriginRejected(origin);
    return { ok: false, status: 403, reason: 'Forbidden' };
  }

  // A browser cannot set an Authorization header on `new WebSocket()`. It
  // mints a short-lived ticket over authenticated HTTP instead, and the
  // long-lived key never appears in the socket URL.
  const url = new URL(req.url ?? '/', 'http://localhost');
  const ticket = url.searchParams.get('ticket');
  if (ticket !== null) {
    const identity = consumeWsTicket(ticket);
    if (!identity) return { ok: false, status: 401, reason: 'Unauthorized' };
    // The ticket records who the key belonged to; the device may have been
    // revoked while it sat unused. Check the grant, not just the paper.
    if (!identity.legacy && !(await deviceById(identity.deviceId))) {
      return { ok: false, status: 401, reason: 'Unauthorized' };
    }
    if (identityAllowedFrom(identity, req)) return { ok: true, status: 200, identity };
    noteLegacyRemoteDenied(source);
    return { ok: false, status: 401, reason: 'Unauthorized' };
  }

  // Non-browser clients may present the key as a header. A `?token=` upgrade is
  // refused: histories, proxy logs and screenshots keep URLs far longer than
  // headers.
  const header = req.headers.authorization;
  const candidate = typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7).trim() : null;
  const identity = await authenticateCandidate(candidate);
  if (identity && identityAllowedFrom(identity, req)) {
    return { ok: true, status: 200, identity };
  }
  if (identity) {
    noteLegacyRemoteDenied(source);
    return { ok: false, status: 401, reason: 'Unauthorized' };
  }
  if (deviceStoreUnreadable(req)) {
    return { ok: false, status: 503, reason: 'Service Unavailable' };
  }
  return { ok: false, status: 401, reason: 'Unauthorized' };
}
