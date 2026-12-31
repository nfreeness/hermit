import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile as readFileAsync, stat as statAsync } from 'node:fs/promises';
import path from 'node:path';
import { STATE_DIR, writeJsonAtomicAsync } from '../config.js';
import { canWritePersistentState } from '../supervisor/writer-gate.js';
import { audit } from './audit.js';

/**
 * Paired devices. One lock, many keys: every device gets its own bearer token
 * so a lost phone can be revoked without locking the owner out of everything.
 *
 * Deliberately not in `config.json`: credentials belong to the instance, not
 * the user data, so `STATE_DIR` separates them even when `HERMIT_DATA_DIR`
 * points elsewhere.
 *
 * Only a sha256 of each token is stored. The token is 192 random bits, so
 * there is nothing to brute-force offline and no need for a slow KDF; the
 * plaintext exists only in the response that issued it.
 */
export const DEVICES_FILE = path.join(STATE_DIR, 'devices.json');
export const LEGACY_DEVICE_ID = 'legacy';
const MAX_DEVICES = 50;
const MAX_LABEL = 40;
/**
 * Diagnostics only: identity is parsed from the full value before it gets
 * here. The native shells append `HermitApp/<version>` at the end, so a head
 * cut must never be what the list reads.
 */
const MAX_USER_AGENT = 160;

export interface DeviceRecord {
  id: string;
  label: string;
  /**
   * The label pairing assigned, frozen at creation. `label` is compared
   * against this to tell "never renamed" from "renamed", even after
   * `rememberDeviceOrigin` refreshes the user agent it was derived from.
   */
  autoLabel: string | null;
  /**
   * The owner has typed a name. Without this, a rename to exactly the default
   * text would be indistinguishable from never renaming, and a later agent
   * change would silently overwrite the owner's choice.
   */
  renamed: boolean;
  /** sha256 hex of the token; never the token itself. */
  hash: string;
  createdAt: string;
  /** Last time this key was seen — on connect and on disconnect. */
  lastSeenAt: string | null;
  /**
   * Where it paired from and what it claimed to be. Recorded once, at pairing:
   * a device that never reconnects still has something to show, and the source
   * address is the only identity that cannot be spoofed by a user agent.
   */
  address: string | null;
  /**
   * Parsed from the full user agent at pairing and on every connect. The list
   * reads these, never `userAgent`: the stored string is truncated for size,
   * and the app marker lives at its end.
   */
  platform: string | null;
  browser: string | null;
  /** Truncated copy kept for diagnostics; not a source for the label. */
  userAgent: string | null;
  local: boolean;
}

/** What the pairing request can tell us about the device asking for a key. */
interface DeviceOrigin {
  address?: string | null;
  userAgent?: string | null;
  local?: boolean;
}

interface DevicesFile {
  version: 1;
  devices: DeviceRecord[];
}

/** Parsed file, keyed by mtime so a rewrite is noticed without re-reading per request. */
let cache: { file: DevicesFile; mtimeMs: number; size: number } | null = null;
/**
 * The last read hit a transient failure (fd pressure, a permission change).
 * The empty list it returned is not the truth, so a writer must refuse to save
 * over the file instead of replacing every key with one record.
 */
let loadFailed = false;
/** Bumped on every successful save so a load that raced a write cannot poison the cache. */
let saveEpoch = 0;
/** One in-flight read shared by concurrent requests waiting on the same change. */
let inFlight: Promise<DevicesFile> | null = null;
/** Device mutations are serialized so read-modify-write cannot lose an update. */
let writeQueue: Promise<unknown> = Promise.resolve();

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function emptyFile(): DevicesFile {
  return { version: 1, devices: [] };
}

/**
 * Split the full user agent once, at write time. The stored copy is cut for
 * size and the app marker sits at its end, so display must not re-parse it.
 */
function parseClient(userAgent: string | null | undefined): {
  platform: string | null;
  browser: string | null;
} {
  if (!userAgent) return { platform: null, browser: null };
  return describeUserAgent(userAgent);
}

function normalizeDevice(raw: unknown): DeviceRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Partial<DeviceRecord>;
  if (typeof value.id !== 'string' || !/^dev_[0-9a-f]{6}$/.test(value.id)) return null;
  if (typeof value.hash !== 'string' || !/^[0-9a-f]{64}$/.test(value.hash)) return null;
  if (typeof value.label !== 'string') return null;
  const userAgent = typeof value.userAgent === 'string' ? value.userAgent.slice(0, MAX_USER_AGENT) : null;
  // Records written before these fields existed keep only the truncated UA.
  // Parse it as a best effort; the next connect replaces both fields from the
  // full header.
  const claimed =
    typeof value.platform === 'string' && typeof value.browser === 'string'
      ? { platform: value.platform, browser: value.browser }
      : userAgent
        ? describeUserAgent(userAgent)
        : null;
  return {
    id: value.id,
    label: sanitizeLabel(value.label),
    autoLabel: typeof value.autoLabel === 'string' ? sanitizeLabel(value.autoLabel) || null : null,
    renamed: value.renamed === true,
    hash: value.hash,
    createdAt: typeof value.createdAt === 'string' ? value.createdAt : new Date().toISOString(),
    lastSeenAt: typeof value.lastSeenAt === 'string' ? value.lastSeenAt : null,
    address: typeof value.address === 'string' ? value.address : null,
    platform: claimed?.platform ? sanitizeLabel(claimed.platform) || null : null,
    browser: claimed?.browser ? sanitizeLabel(claimed.browser) || null : null,
    userAgent,
    local: value.local === true,
  };
}

/** One line, no control characters; the list is a UI, not a place to inject. */
export function sanitizeLabel(value: string): string {
  return (
    value
      // C0 controls plus format characters: a bidi override or a zero-width
      // joiner would let one device impersonate another in the list.
      .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, MAX_LABEL)
  );
}

async function loadOnce(): Promise<DevicesFile> {
  const epochAtStart = saveEpoch;
  let stat;
  try {
    stat = await statAsync(DEVICES_FILE);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (epochAtStart !== saveEpoch) return cache?.file ?? emptyFile();
    if (code === 'ENOENT') {
      // A fresh install, or an upgrade from the single-token model.
      loadFailed = false;
      cache = null;
      return emptyFile();
    }
    // A stat that failed for any other reason says nothing about the file's
    // contents: report "unknown", never "no devices", or the next write would
    // replace the table with a single record.
    loadFailed = true;
    cache = null;
    return emptyFile();
  }
  // Auth reads this on every request; an async stat is enough to notice a write.
  if (cache && cache.mtimeMs === stat.mtimeMs && cache.size === stat.size) {
    return cache.file;
  }
  try {
    const parsed = JSON.parse(await readFileAsync(DEVICES_FILE, 'utf8')) as Partial<DevicesFile>;
    const devices = Array.isArray(parsed.devices)
      ? parsed.devices
          .map(normalizeDevice)
          .filter((device): device is DeviceRecord => device !== null)
          .slice(0, MAX_DEVICES)
      : [];
    const file: DevicesFile = { version: 1, devices };
    if (epochAtStart === saveEpoch) {
      loadFailed = false;
      cache = { file, mtimeMs: stat.mtimeMs, size: stat.size };
    } else {
      // A save landed while this read was in flight: its result is newer and
      // already cached; never let the stale read overwrite it.
      return cache?.file ?? file;
    }
    return file;
  } catch (error) {
    // A file that exists but cannot be read is damage, not a fresh install:
    // drop the keys rather than silently keeping a set we cannot verify. The
    // owner key still works on this machine, so the owner can repair the file
    // or pair again.
    console.warn(`[devices] 无法读取 ${DEVICES_FILE}，已配对设备失效`, error);
    const file: DevicesFile = { version: 1, devices: [] };
    // A transient read failure (fd pressure, a brief permission change) must
    // not be cached as "no devices": every later request would see an empty
    // list and reject valid keys until the file changed or the server
    // restarted. Only genuine damage is cached.
    const code = (error as NodeJS.ErrnoException).code;
    const transient =
      code === 'EMFILE' || code === 'ENFILE' || code === 'EACCES' || code === 'EPERM' || code === 'EAGAIN';
    if (epochAtStart !== saveEpoch) return cache?.file ?? file;
    loadFailed = transient;
    if (transient) {
      cache = null;
    } else {
      cache = { file, mtimeMs: stat.mtimeMs, size: stat.size };
    }
    return file;
  }
}

async function loadAsync(): Promise<DevicesFile> {
  if (inFlight) return inFlight;
  const pending = loadOnce().finally(() => {
    if (inFlight === pending) inFlight = null;
  });
  inFlight = pending;
  return pending;
}

async function saveAsync(file: DevicesFile): Promise<void> {
  await writeJsonAtomicAsync(DEVICES_FILE, file);
  saveEpoch += 1;
  try {
    const stat = await statAsync(DEVICES_FILE);
    cache = { file, mtimeMs: stat.mtimeMs, size: stat.size };
  } catch {
    cache = null;
  }
}

/** Writer activation reloads the device table (cache may predate the grant). */
export function resetDevicesCacheForWriter(): void {
  cache = null;
  loadFailed = false;
}

function serializedWrite<T>(run: () => Promise<T>): Promise<T> {
  const next = writeQueue.then(run, run);
  writeQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

/**
 * The file a writer may build on. A transient read failure is not "no
 * devices": saving the empty list it produced would erase every other key.
 */
async function writableFileAsync(): Promise<DevicesFile> {
  const file = await loadAsync();
  if (loadFailed) throw new Error('设备列表暂时无法加载');
  return file;
}

/**
 * True when the last read of the device table failed transiently, so "no such
 * device" is not an answer the gate can give: the key may be in a file that is
 * momentarily unreadable. Callers answer 503 instead of 401, because the web
 * client treats a 401 as a revoked key and deletes it.
 */
export function devicesUnavailable(): boolean {
  return loadFailed;
}

export async function listDevices(): Promise<DeviceRecord[]> {
  return (await loadAsync()).devices;
}

/** Checked before a code is consumed, so a full list does not burn one. */
export async function deviceLimitReached(): Promise<boolean> {
  return (await loadAsync()).devices.length >= MAX_DEVICES;
}

/**
 * Match a presented token against the paired devices. Returns null for an
 * unknown token; the caller handles the owner token, which is not stored here.
 */
export async function resolveDeviceToken(token: string): Promise<DeviceRecord | null> {
  const target = Buffer.from(hashToken(token), 'hex');
  let found: DeviceRecord | null = null;
  // Compare against every key rather than short-circuiting on the first hit:
  // the same shape as the owner-token check, and no timing signal about which
  // device matched.
  for (const device of (await loadAsync()).devices) {
    const candidate = Buffer.from(device.hash, 'hex');
    if (candidate.length === target.length && timingSafeEqual(candidate, target)) {
      found ??= device;
    }
  }
  return found;
}

export async function deviceById(id: string): Promise<DeviceRecord | null> {
  return (await loadAsync()).devices.find((device) => device.id === id) ?? null;
}

/**
 * Refuse when full rather than evicting: silently dropping the oldest device
 * would revoke it on paper while leaving its open sockets and shells alive.
 */
export function addDevice(
  label: string,
  origin: DeviceOrigin = {},
): Promise<{ device: DeviceRecord; token: string } | null> {
  return serializedWrite(async () => {
    const file = await writableFileAsync();
    if (file.devices.length >= MAX_DEVICES) return null;
    const token = randomBytes(24).toString('base64url');
    // Ids are short (24 bits) because they are shown in the UI; a collision would
    // make revoking one device delete both, so retry until it is unique.
    let id = `dev_${randomBytes(3).toString('hex')}`;
    while (file.devices.some((item) => item.id === id)) {
      id = `dev_${randomBytes(3).toString('hex')}`;
    }
    // Empty is a valid label: the interface supplies its own localized name
    // until the owner renames the device.
    const autoLabel = sanitizeLabel(label);
    // Parse the full header: the copy written below is truncated, and on Android
    // that cut lands inside the trailing `HermitApp/<version>` marker.
    const client = parseClient(origin.userAgent);
    const device: DeviceRecord = {
      id,
      label: autoLabel,
      autoLabel,
      renamed: false,
      hash: hashToken(token),
      createdAt: new Date().toISOString(),
      lastSeenAt: null,
      address: origin.address ?? null,
      platform: client.platform,
      browser: client.browser,
      userAgent: typeof origin.userAgent === 'string' ? origin.userAgent.slice(0, MAX_USER_AGENT) : null,
      local: origin.local === true,
    };
    // Build a new file rather than mutating the cached one: if the write fails,
    // the cache must keep matching what is actually on disk.
    await saveAsync({ version: 1, devices: [...file.devices, device] });
    audit('device.paired', { id: device.id, label: device.label });
    notifyDevicesChanged();
    return { device, token };
  });
}

export function renameDevice(id: string, label: string): Promise<DeviceRecord | null> {
  return serializedWrite(async () => {
    const file = await writableFileAsync();
    const device = file.devices.find((item) => item.id === id);
    if (!device) return null;
    const next = sanitizeLabel(label);
    if (!next) return null;
    const renamed: DeviceRecord = { ...device, label: next, renamed: true };
    await saveAsync({
      version: 1,
      devices: file.devices.map((item) => (item.id === id ? renamed : item)),
    });
    audit('device.renamed', { id, label: next });
    notifyDevicesChanged();
    return renamed;
  });
}

export function removeDevice(id: string): Promise<DeviceRecord | null> {
  return serializedWrite(async () => {
    const file = await writableFileAsync();
    const device = file.devices.find((item) => item.id === id) ?? null;
    if (!device) return null;
    await saveAsync({ version: 1, devices: file.devices.filter((item) => item.id !== id) });
    lastTouch.delete(id);
    audit('device.revoked', { id: device.id, label: device.label });
    notifyDevicesChanged();
    return device;
  });
}

/**
 * A device can move: a laptop joins the tailnet after pairing, a phone changes
 * network, a record written before these fields existed has none of them. The
 * freshest connection is the truest description, so each connect fills them in
 * — and only writes when something actually changed.
 */
export function rememberDeviceOrigin(id: string, origin: DeviceOrigin): Promise<void> {
  if (!canWritePersistentState()) return Promise.resolve();
  return serializedWrite(async () => {
    const file = await writableFileAsync();
    const device = file.devices.find((item) => item.id === id);
    if (!device) return;
    const address = origin.address ?? device.address;
    const userAgent = origin.userAgent ? origin.userAgent.slice(0, MAX_USER_AGENT) : device.userAgent;
    // Read the identity off the full header before it is cut: the marker is at
    // the end, and the stored copy may not contain it at all.
    const client = origin.userAgent ? parseClient(origin.userAgent) : null;
    const platform = client ? client.platform : device.platform;
    const browser = client ? client.browser : device.browser;
    const local = origin.local ?? device.local;
    if (
      address === device.address &&
      userAgent === device.userAgent &&
      platform === device.platform &&
      browser === device.browser &&
      local === device.local
    ) {
      return;
    }
    const updated: DeviceRecord = { ...device, address, userAgent, platform, browser, local };
    await saveAsync({
      version: 1,
      devices: file.devices.map((item) => (item.id === id ? updated : item)),
    });
  });
}

/**
 * Remember that this key was used. Written at most once a minute per device:
 * a reconnect storm must not turn into a disk write storm. Closing a socket
 * passes a shorter floor, because "last seen" is the time it *stopped*, not
 * the time a long-lived connection started.
 */
const lastTouch = new Map<string, number>();
const TOUCH_INTERVAL_MS = 60_000;
export const TOUCH_ON_CLOSE_MS = 5_000;

export function touchDevice(id: string, minIntervalMs: number = TOUCH_INTERVAL_MS): Promise<void> {
  if (!canWritePersistentState()) return Promise.resolve();
  return serializedWrite(async () => {
    const now = Date.now();
    if (now - (lastTouch.get(id) ?? 0) < minIntervalMs) return;
    const file = await writableFileAsync();
    const device = file.devices.find((item) => item.id === id);
    if (!device) return;
    const touched: DeviceRecord = { ...device, lastSeenAt: new Date().toISOString() };
    await saveAsync({
      version: 1,
      devices: file.devices.map((item) => (item.id === id ? touched : item)),
    });
    lastTouch.set(id, now);
  });
}

/**
 * The settings list is live. Every write that changes what it would show —
 * pairing, rename, revoke, a socket opening or closing — pings these listeners;
 * the server turns that into one `devices_changed` broadcast instead of the
 * page polling.
 */
type DevicesListener = () => void;
const listeners = new Set<DevicesListener>();

export function onDevicesChanged(listener: DevicesListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function notifyDevicesChanged(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      /* a listener must never break the write that triggered it */
    }
  }
}

/**
 * Split a browser user agent into the two words worth showing, without a
 * fingerprint: enough to tell "iPhone" from "Mac" in a list of three devices,
 * nothing more. It is a claim, not proof — a Chromium page can announce itself
 * as an iPhone — so the device list shows the source address beside it.
 */
export function describeUserAgent(userAgent: string | null | undefined): {
  platform: string | null;
  browser: string | null;
} {
  if (!userAgent) return { platform: null, browser: null };
  const browser = /HermitApp\//.test(userAgent)
    ? 'Hermit App'
    : /Edg\//.test(userAgent)
      ? 'Edge'
      : /OPR\//.test(userAgent)
        ? 'Opera'
        : /Firefox\//.test(userAgent)
          ? 'Firefox'
          : /Chrome\//.test(userAgent)
            ? 'Chrome'
            : /Safari\//.test(userAgent)
              ? 'Safari'
              : null;
  const platform = /iPhone/.test(userAgent)
    ? 'iPhone'
    : /iPad/.test(userAgent)
      ? 'iPad'
      : /Android/.test(userAgent)
        ? 'Android'
        : /Macintosh|Mac OS X/.test(userAgent)
          ? 'Mac'
          : /Windows/.test(userAgent)
            ? 'Windows'
            : /Linux/.test(userAgent)
              ? 'Linux'
              : null;
  return { platform, browser };
}

/** The label a fresh pairing gets; the owner can rename it afterwards. */
export function labelFromUserAgent(userAgent: string | null | undefined): string {
  const { platform, browser } = describeUserAgent(userAgent);
  return [platform, browser].filter(Boolean).join(' · ');
}

interface DeviceIdentity {
  /** What the list shows while the owner has not renamed the device. */
  autoLabel: string;
  /** Null when the device sent no user agent at all. */
  platform: string | null;
  browser: string | null;
}

/**
 * iPadOS Safari asks for desktop sites by default, so its user agent is a
 * Macintosh one and no amount of parsing can tell it from a Mac. The tailnet
 * can: it reports the peer's operating system. A "Mac" that Tailscale calls
 * iOS is an iPad.
 *
 * `client` is the pair parsed from the full user agent at pairing or connect,
 * never the truncated copy kept on the record. This is the only place the two
 * sources are combined, and the user agent is still the weaker one — a peer
 * that reports macOS keeps the Mac label.
 */
export function describeIdentity(
  client: { platform: string | null; browser: string | null } | null | undefined,
  peerOs: string | null | undefined,
): DeviceIdentity {
  if (!client?.platform || !client.browser) {
    return { autoLabel: '', platform: null, browser: null };
  }
  const os = peerOs?.trim().toLowerCase() ?? '';
  const platform = client.platform === 'Mac' && (os === 'ios' || os === 'ipados') ? 'iPad' : client.platform;
  return { autoLabel: `${platform} · ${client.browser}`, platform, browser: client.browser };
}
