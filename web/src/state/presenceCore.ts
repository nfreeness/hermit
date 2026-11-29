import { readJson, type StorageLike } from './viewStorage.ts';

/**
 * Which windows are looking at what, right now.
 *
 * Unread and notifications are decided per *application*, not per window: a
 * hidden window must not mark a conversation unread while another window is
 * reading it, and a browser tab must not toast while another tab is in front.
 * Each window publishes one entry into a shared `localStorage` map; readers
 * ignore entries older than the heartbeat, so a crashed window disappears
 * without a cleanup protocol.
 *
 * This is not a server concept: presence describes one browser profile (one
 * device). Another device is meant to decide its own attention state.
 */
export const PRESENCE_KEY = 'hermit.presence.v1';
export const STALE_MS = 45_000;

export interface PresenceEntry {
  sessionId: string | null;
  view: string;
  visible: boolean;
  focused: boolean;
  at: number;
}

export type PresenceMap = Record<string, PresenceEntry>;

export function parsePresence(raw: unknown): PresenceMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const map: PresenceMap = {};
  for (const [viewId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') continue;
    const entry = value as Record<string, unknown>;
    if (typeof entry.at !== 'number' || !Number.isFinite(entry.at)) continue;
    map[viewId] = {
      sessionId: typeof entry.sessionId === 'string' ? entry.sessionId : null,
      view: typeof entry.view === 'string' ? entry.view : 'chat',
      visible: entry.visible === true,
      focused: entry.focused === true,
      at: entry.at,
    };
  }
  return map;
}

export function readPresence(storage: StorageLike | null): PresenceMap {
  return parsePresence(readJson<unknown>(storage, PRESENCE_KEY));
}

/** Drop windows that stopped heartbeating; a closed tab must not vote. */
export function prunePresence(map: PresenceMap, now = Date.now()): PresenceMap {
  const live: PresenceMap = {};
  for (const [viewId, entry] of Object.entries(map)) {
    if (now - entry.at <= STALE_MS) live[viewId] = entry;
  }
  return live;
}

export function isSessionWatched(map: PresenceMap, sessionId: string, now = Date.now()): boolean {
  return Object.values(prunePresence(map, now)).some(
    (entry) => entry.sessionId === sessionId && entry.view === 'chat' && entry.visible && entry.focused,
  );
}

export function isAnyWindowFocused(map: PresenceMap, now = Date.now()): boolean {
  return Object.values(prunePresence(map, now)).some((entry) => entry.visible && entry.focused);
}
