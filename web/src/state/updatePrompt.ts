/**
 * Whether the download-finished install prompt is showing.
 *
 * The rail, the About page and the automatic ready transition all open the
 * same dialog, so the flag lives in one window-local store instead of being
 * lifted through the component tree. It is deliberately not persisted: the
 * shell discards `ready` when the process exits.
 */

import { useSyncExternalStore } from 'react';

let open = false;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function openUpdateReadyPrompt(): void {
  if (open) return;
  open = true;
  notify();
}

export function closeUpdateReadyPrompt(): void {
  if (!open) return;
  open = false;
  notify();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): boolean {
  return open;
}

export function useUpdateReadyPrompt(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
