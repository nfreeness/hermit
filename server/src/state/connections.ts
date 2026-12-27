import { randomBytes } from 'node:crypto';
import type { WsClientApp, WsClientDescriptor } from '@hermit/protocol';
import { createSourceThrottle } from './audit.js';
import {
  LEGACY_DEVICE_ID,
  TOUCH_ON_CLOSE_MS,
  notifyDevicesChanged,
  rememberDeviceOrigin,
  touchDevice,
} from './devices.js';

/**
 * One line per source per minute. A flapping client (a phone that keeps
 * reconnecting, a hostile holder of a device key) would otherwise write two
 * lines per attempt and rotate the 2MB audit log within seconds, pushing out
 * the entries the log exists for.
 */
const noteConnectionOpened = createSourceThrottle('connection.opened', 60_000);
const noteConnectionClosed = createSourceThrottle('connection.closed', 60_000);

type ConnectionKind = 'chat' | 'terminal';

/**
 * One live WebSocket, as the owner sees it in settings. `deviceId` ties it to
 * a paired key, so revoking that key can close exactly its sockets; `legacy`
 * is the owner token, which has no device row of its own.
 */
export interface ConnectionRecord {
  id: string;
  kind: ConnectionKind;
  /** Which key authorized this socket; `legacy` is the owner token. */
  deviceId: string | null;
  /** Client-supplied diagnostics description from the ticket; never persisted. */
  clientId: string | null;
  app: WsClientApp | null;
  appVersion: string | null;
  address: string | null;
  /** The connection came from this machine. */
  local: boolean;
  userAgent: string | null;
  connectedAt: number;
  lastSeen: number;
  /**
   * Whether the page behind this socket is in the foreground. A locked phone
   * keeps its connection and its timers, so "connected" and "in use" are two
   * different facts and the list shows them differently.
   */
  visible: boolean;
  /**
   * The conversation this page is subscribed to and reading, or null. Together
   * with `visible` and `focused` it tells the server whether a finished turn
   * needs an unread mark: a visible but unfocused window still gets live
   * content, but does not count as reading.
   */
  viewingSessionId: string | null;
  /** Whether the visible page has the user's attention; absent means true. */
  focused: boolean;
  /** Closes the socket; the registry calls it when it has to evict. */
  close?: () => void;
}

const MAX_USER_AGENT = 160;
const MAX_RECORDS = 200;
/**
 * How long a silent visible socket may keep its record. The hub drops clients
 * after this long, so it must not count as a viewer during the same window.
 */
export const CONNECTION_TIMEOUT_MS = 70_000;
/**
 * Hidden pages get a bounded grace instead of the strict visible deadline: a
 * backgrounded window's timers are throttled, while an unreachable phone still
 * loses its record after this long.
 */
export const HIDDEN_CONNECTION_TIMEOUT_MS = 5 * 60_000;

const records = new Map<string, ConnectionRecord>();

/** The owner key has no row in the device list; null means "nothing to update". */
function trackedId(record: ConnectionRecord): string | null {
  return record.deviceId !== null && record.deviceId !== LEGACY_DEVICE_ID ? record.deviceId : null;
}

export function openConnection(input: {
  kind: ConnectionKind;
  /** Omitted by callers that predate device keys; treated as anonymous. */
  deviceId?: string | null;
  /** Optional diagnostics description carried by the WebSocket ticket. */
  client?: WsClientDescriptor | null;
  address: string | null;
  local: boolean;
  userAgent: string | null;
  close?: () => void;
}): ConnectionRecord {
  // A runaway client reconnecting in a loop must not grow this without bound.
  // Evicting a record without closing its socket would leave a connection the
  // owner can no longer see, which is worse than the memory it saves.
  if (records.size >= MAX_RECORDS) {
    const deviceId = input.deviceId ?? null;
    const all = [...records.values()];
    // Prefer one of the newcomer's own sockets: a reconnect loop from one
    // device must not close the owner's or another device's session. When it
    // has none (a device that just paired), take one from whoever holds the
    // most sockets — that is the device causing the pressure.
    let victim = all.find((record) => record.deviceId === deviceId);
    if (!victim) {
      const counts = new Map<string | null, number>();
      for (const record of all) {
        counts.set(record.deviceId, (counts.get(record.deviceId) ?? 0) + 1);
      }
      let busiest: string | null = null;
      let most = 0;
      for (const [id, count] of counts) {
        if (count > most) {
          most = count;
          busiest = id;
        }
      }
      victim = all.find((record) => record.deviceId === busiest);
    }
    if (victim) {
      records.delete(victim.id);
      try {
        victim.close?.();
      } catch {
        /* ignore */
      }
    }
  }
  const now = Date.now();
  const record: ConnectionRecord = {
    id: randomBytes(8).toString('hex'),
    kind: input.kind,
    deviceId: input.deviceId ?? null,
    clientId: input.client?.clientId ?? null,
    app: input.client?.app ?? null,
    appVersion: input.client?.appVersion ?? null,
    address: input.address,
    local: input.local,
    userAgent: input.userAgent ? input.userAgent.slice(0, MAX_USER_AGENT) : null,
    connectedAt: now,
    lastSeen: now,
    // Until the page says otherwise, a socket that just opened is in front.
    visible: true,
    viewingSessionId: null,
    focused: true,
    ...(input.close ? { close: input.close } : {}),
  };
  records.set(record.id, record);
  // "Last seen" is the device list's only history; the owner key has no row.
  const deviceId = trackedId(record);
  if (deviceId) {
    // Best-effort like the close path: a read-only or full state dir must not
    // turn a socket opening into an uncaught exception. Persistence is queued
    // asynchronously, so failures are handled on the promise rather than by a
    // surrounding try/catch.
    void (async () => {
      try {
        await touchDevice(deviceId);
        // A record paired before the source was kept, or a device that moved,
        // gets its description from the connection that just opened. Hand over
        // the full header, not the truncated copy on the record: identity is
        // parsed from it, and the app marker is at the end.
        await rememberDeviceOrigin(deviceId, {
          address: record.address,
          userAgent: input.userAgent,
          local: record.local,
        });
      } catch (error) {
        console.error('[connections] failed to persist device state', error);
      }
    })();
    // Online/offline is live in the settings list, so every paired socket counts.
    notifyDevicesChanged();
  }
  // Local tabs are not worth a line each; a remote device appearing is.
  if (!record.local) {
    noteConnectionOpened(record.address, {
      kind: record.kind,
      device: record.deviceId,
    });
  }
  return record;
}

export function touchConnection(record: ConnectionRecord): void {
  record.lastSeen = Date.now();
}

/** The page went to the foreground or the background; say so once, if it changed. */
export function setConnectionVisible(record: ConnectionRecord, visible: boolean): void {
  if (record.visible === visible) return;
  record.visible = visible;
  if (trackedId(record)) notifyDevicesChanged();
}

/** Which conversation this page has on screen; null when it reads none. */
export function setConnectionViewing(record: ConnectionRecord, sessionId: string | null): void {
  record.viewingSessionId = sessionId;
}

/** Whether the visible page has focus; only read intent depends on it. */
export function setConnectionFocused(record: ConnectionRecord, focused: boolean): void {
  record.focused = focused;
}

/**
 * Whether any foreground, focused page is reading this conversation. Used to
 * decide if a finished turn is news: a visible window that lost focus is still
 * subscribed to live updates, but the turn still deserves an unread mark.
 */
export function hasVisibleViewer(sessionId: string): boolean {
  const now = Date.now();
  for (const record of records.values()) {
    if (!record.visible || !record.focused || record.viewingSessionId !== sessionId) continue;
    // A half-dead socket (phone lost network) still has a record until the
    // hub's heartbeat drops it; its last report no longer proves anyone is
    // looking.
    if (now - record.lastSeen <= CONNECTION_TIMEOUT_MS) return true;
  }
  return false;
}

export function closeConnection(record: ConnectionRecord): void {
  records.delete(record.id);
  // The open-time stamp says when a long-lived socket started; without this
  // write, "last seen" would be hours off for a phone that stayed connected.
  const deviceId = trackedId(record);
  if (deviceId) {
    // Best-effort: a read-only or full state dir must not turn a routine
    // disconnect into an uncaught exception that takes the whole server down.
    void touchDevice(deviceId, TOUCH_ON_CLOSE_MS).catch((error: unknown) => {
      console.error('[connections] failed to persist last-seen', error);
    });
    notifyDevicesChanged();
  }
  if (!record.local) {
    noteConnectionClosed(record.address, {
      kind: record.kind,
      device: record.deviceId,
      seconds: Math.max(0, Math.round((Date.now() - record.connectedAt) / 1000)),
    });
  }
}

/** Whether this record still belongs to the registry (not evicted or closed). */
export function isLiveConnection(record: ConnectionRecord): boolean {
  return records.get(record.id) === record;
}

/** Device ids with at least one live socket, for the settings list. */
export function onlineDevices(): Set<string> {
  const ids = new Set<string>();
  for (const record of records.values()) {
    if (record.deviceId) ids.add(record.deviceId);
  }
  return ids;
}

/**
 * Device ids with a socket whose page is in the foreground. A phone that is
 * locked but still holding the connection is *online* and not *in use*; the
 * list shows those two states differently.
 */
export function visibleDevices(): Set<string> {
  const ids = new Set<string>();
  for (const record of records.values()) {
    if (record.deviceId && record.visible) ids.add(record.deviceId);
  }
  return ids;
}

/** Live records authorized by one key; the hub and gateway close the sockets. */
export function deviceConnections(deviceId: string): ConnectionRecord[] {
  return [...records.values()].filter((record) => record.deviceId === deviceId);
}
