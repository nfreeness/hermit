import { useEffect, useSyncExternalStore } from 'react';
import { desktopBridge, type DesktopUpdateState } from '../desktop';

/**
 * The desktop shell's update state, shared by the rail and the About page.
 *
 * Main owns the state and broadcasts it; this module only keeps the latest
 * snapshot and exposes the three actions. In a browser or an older shell the
 * bridge is absent, so `supported` stays false and no update UI renders.
 */
export interface DesktopUpdateSnapshot {
  supported: boolean;
  state: DesktopUpdateState | null;
}

const EMPTY: DesktopUpdateSnapshot = { supported: false, state: null };
let snapshot: DesktopUpdateSnapshot = EMPTY;
let started = false;
const listeners = new Set<() => void>();

function apply(next: DesktopUpdateState | null): void {
  if (!next) return;
  // Broadcasts and action replies travel on different channels; a reply can
  // arrive after a newer broadcast. Revisions are monotonic per main-process
  // session, so discard anything older than what is already shown.
  if (snapshot.state && next.revision < snapshot.state.revision) return;
  if (snapshot.supported === next.supported && snapshot.state === next) return;
  snapshot = { supported: next.supported, state: next };
  for (const listener of listeners) listener();
}

function start(): void {
  if (started) return;
  started = true;
  const bridge = desktopBridge?.update;
  if (!bridge) return;
  bridge.onState(apply);
  void bridge
    .getState()
    .then(apply)
    .catch(() => undefined);
}

function subscribe(listener: () => void): () => void {
  start();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): DesktopUpdateSnapshot {
  return snapshot;
}

export function useDesktopUpdate(): DesktopUpdateSnapshot {
  useEffect(start, []);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

type UpdateAction = 'check' | 'download' | 'install';

/**
 * Actions resolve with the resulting main-process state. A null result means
 * the bridge vanished (or the window is closing); callers simply keep the
 * snapshot they already show.
 */
export async function runDesktopUpdateAction(action: UpdateAction): Promise<DesktopUpdateState | null> {
  const bridge = desktopBridge?.update;
  if (!bridge) return null;
  try {
    const next = await bridge[action]();
    apply(next);
    return next;
  } catch {
    return null;
  }
}

/** Visible phases: the rail hides for idle/checking so a quiet app stays quiet. */
export function isUpdateVisible(phase: DesktopUpdateState['phase'] | undefined): boolean {
  return (
    phase === 'available' ||
    phase === 'downloading' ||
    phase === 'verifying' ||
    phase === 'installing' ||
    phase === 'ready' ||
    phase === 'error'
  );
}
