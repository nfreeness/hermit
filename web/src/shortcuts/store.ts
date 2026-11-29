import type { ShortcutOverrides } from '@hermit/protocol';
import {
  detectPlatform,
  effectiveShortcuts,
  normalizeShortcutOverrides,
  type ShortcutCombo,
  type ShortcutId,
  type ShortcutPlatform,
} from './registry';

/**
 * Renderer-side shortcut state.
 *
 * App owns the network: when preferences arrive (initial load or a
 * `preferences_changed` broadcast from another device) it calls
 * `setShortcutOverrides`, and every listener — handlers, tooltips, the settings
 * page — re-renders from the same effective table. There is no per-component
 * localStorage copy to drift.
 */

const platform: ShortcutPlatform = detectPlatform();
let overrides: ShortcutOverrides = {};
let effective = effectiveShortcuts(overrides, platform);
let version = 0;
const listeners = new Set<() => void>();

function recompute(): void {
  effective = effectiveShortcuts(overrides, platform);
  version += 1;
  for (const listener of listeners) listener();
}

function sameOverrides(a: ShortcutOverrides, b: ShortcutOverrides): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    const left = a[key];
    const right = b[key];
    if (left === null || right === null) {
      if (left !== right) return false;
      continue;
    }
    if (!left || !right) return false;
    if (
      left.code !== right.code ||
      left.meta !== right.meta ||
      left.ctrl !== right.ctrl ||
      left.alt !== right.alt ||
      left.shift !== right.shift
    ) {
      return false;
    }
  }
  return true;
}

/** Feed the preferences snapshot in. Unknown/stale ids are dropped here. */
export function setShortcutOverrides(raw: ShortcutOverrides | undefined): void {
  const next = normalizeShortcutOverrides(raw ?? {}, platform);
  if (sameOverrides(next, overrides)) return;
  overrides = next;
  recompute();
}

export function getShortcutPlatform(): ShortcutPlatform {
  return platform;
}

export function getShortcutOverrides(): ShortcutOverrides {
  return overrides;
}

export function getShortcutCombo(id: ShortcutId): ShortcutCombo | null {
  return effective.get(id) ?? null;
}

export function subscribeShortcuts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Stable snapshot for `useSyncExternalStore`. */
export function shortcutVersion(): number {
  return version;
}

/**
 * While the settings page records a new key, every global handler stands
 * down. A capture listener registered later cannot be suppressed by
 * `stopImmediatePropagation`, so this is a deterministic shared flag rather
 * than an ordering trick.
 */
let recording = false;

export function setShortcutRecording(value: boolean): void {
  recording = value;
}

export function isShortcutRecording(): boolean {
  return recording;
}
