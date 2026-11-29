/**
 * The server's clock, mirrored in the browser.
 *
 * Timestamps on the wire are UTC; the *day* they belong to depends on the
 * machine running Claude Code. The server sends `serverTime` + `timeZone` in
 * `hello`, and every formatter in `utils/time` uses this store. A phone in a
 * different zone therefore shows the same "today" as the desktop.
 */
import { useSyncExternalStore } from 'react';

interface ServerClockState {
  /** `serverNow - clientNow` at the last sync. */
  offsetMs: number;
  timeZone: string;
  /** False until the first hello; the local zone is a temporary display only. */
  synced: boolean;
  serverTime: string;
}

function localZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

let state: ServerClockState = {
  offsetMs: 0,
  timeZone: localZone(),
  synced: false,
  serverTime: '',
};

const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function usableZone(zone: string | undefined): string | null {
  if (!zone) return null;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return zone;
  } catch {
    return null;
  }
}

export function syncServerClock(serverTime?: string, timeZone?: string): void {
  if (!serverTime && !timeZone) return;
  const parsed = serverTime ? Date.parse(serverTime) : Number.NaN;
  const next: ServerClockState = {
    offsetMs: Number.isFinite(parsed) ? parsed - Date.now() : state.offsetMs,
    // A bad IANA name from an older server would throw inside every formatter.
    timeZone: usableZone(timeZone?.trim()) ?? state.timeZone,
    synced: true,
    serverTime: Number.isFinite(parsed) ? new Date(parsed).toISOString() : state.serverTime,
  };
  if (
    next.offsetMs === state.offsetMs &&
    next.timeZone === state.timeZone &&
    next.synced === state.synced &&
    next.serverTime === state.serverTime
  ) {
    return;
  }
  state = next;
  emit();
}

function getServerClock(): ServerClockState {
  return state;
}

export function serverNowMs(): number {
  return Date.now() + state.offsetMs;
}

export function serverNowIso(): string {
  return new Date(serverNowMs()).toISOString();
}

export function serverTimeZone(): string {
  return state.timeZone;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Components that render a date/time subscribe here so a reconnect re-renders them. */
export function useServerClock(): ServerClockState {
  return useSyncExternalStore(subscribe, getServerClock, getServerClock);
}
