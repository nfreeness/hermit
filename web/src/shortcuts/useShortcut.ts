import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { NumberShortcutTarget } from '@hermit/protocol';
import { isDialogOpen } from '../components/ui/Dialog';
import { effectiveShortcuts, formatCombo, matchesKeyboardEvent, type ShortcutCombo, type ShortcutId } from './registry';
import { sessionNumberHints, type SessionNumberHints, type ShortcutModifierKey } from './hints';
import {
  getShortcutCombo,
  getShortcutOverrides,
  getShortcutPlatform,
  isShortcutRecording,
  shortcutVersion,
  subscribeShortcuts,
} from './store';

/** Re-render when any binding changes (settings page, another device). */
function useShortcutVersion(): number {
  return useSyncExternalStore(subscribeShortcuts, shortcutVersion, shortcutVersion);
}

/** Display text for one shortcut, e.g. `⌘B` or `Ctrl+B`. Empty when unbound. */
export function useShortcutLabel(id: ShortcutId): string {
  useShortcutVersion();
  const combo = getShortcutCombo(id);
  return combo ? formatCombo(combo, getShortcutPlatform()) : '';
}

export interface ShortcutState {
  overrides: ReturnType<typeof getShortcutOverrides>;
  platform: ReturnType<typeof getShortcutPlatform>;
  effective: Map<ShortcutId, ShortcutCombo | null>;
}

export function useShortcutState(): ShortcutState {
  const version = useShortcutVersion();
  return useMemo(
    () => ({
      overrides: getShortcutOverrides(),
      platform: getShortcutPlatform(),
      effective: effectiveShortcuts(getShortcutOverrides(), getShortcutPlatform()),
    }),
    // The version is the store's revision; the three values move together.
    [version],
  );
}

/**
 * Labels for the number row that currently targets conversations, plus the
 * modifier the user must hold to reveal them in the sidebar. Takes the
 * shortcut state App already subscribes to; a second subscription would rebuild
 * the effective map for every binding change.
 */
export function useSessionNumberHints(primaryTarget: NumberShortcutTarget, state: ShortcutState): SessionNumberHints {
  return useMemo(() => sessionNumberHints(primaryTarget, state.platform, state.effective), [primaryTarget, state]);
}

function modifierProp(modifier: ShortcutModifierKey): 'metaKey' | 'ctrlKey' | 'altKey' {
  return modifier === 'meta' ? 'metaKey' : modifier === 'ctrl' ? 'ctrlKey' : 'altKey';
}

/**
 * True while the given modifier is down in this window. The modifier binding
 * can change while a key is down, blur can swallow the keyup, and a native
 * menu can eat the release; reset on binding change, blur and hidden tabs, and
 * recover on the next pointer input without the modifier.
 */
export function useHeldModifier(modifier: ShortcutModifierKey | null): boolean {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    // A changed binding starts from "up"; the old key may still be down.
    setHeld(false);
    if (!modifier) return;
    const prop = modifierProp(modifier);
    const update = (event: KeyboardEvent) => setHeld(event[prop]);
    const clear = () => setHeld(false);
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') setHeld(false);
    };
    window.addEventListener('keydown', update, true);
    window.addEventListener('keyup', update, true);
    window.addEventListener('blur', clear);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('keydown', update, true);
      window.removeEventListener('keyup', update, true);
      window.removeEventListener('blur', clear);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [modifier]);
  // Only while held: a missed keyup is recovered on the next pointer input,
  // without paying setState on every pointer move the rest of the time.
  useEffect(() => {
    if (!held || !modifier) return;
    const prop = modifierProp(modifier);
    const onPointer = (event: PointerEvent) => {
      if (!event[prop]) setHeld(false);
    };
    window.addEventListener('pointermove', onPointer, true);
    window.addEventListener('pointerdown', onPointer, true);
    return () => {
      window.removeEventListener('pointermove', onPointer, true);
      window.removeEventListener('pointerdown', onPointer, true);
    };
  }, [held, modifier]);
  return held;
}

interface UseShortcutOptions {
  /** Temporarily ignore the binding (e.g. a mobile layout without the panel). */
  enabled?: boolean;
  /**
   * Let the shortcut fire while a modal is open. Off by default: a dialog is
   * waiting for an answer and must own the keyboard.
   */
  allowInDialog?: boolean;
}

function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

/**
 * A modifier-less combo would be typed into a text field, so it only fires
 * there when it is a navigation key (Shift+Tab, arrows, F-keys). Modifier
 * combos are safe everywhere.
 */
function allowedInEditable(value: ShortcutCombo): boolean {
  if (value.meta || value.ctrl || value.alt) return true;
  return (
    value.code === 'Tab' ||
    value.code.startsWith('Arrow') ||
    value.code === 'Home' ||
    value.code === 'End' ||
    value.code === 'PageUp' ||
    value.code === 'PageDown' ||
    /^F([1-9]|1[0-9]|2[0-4])$/.test(value.code)
  );
}

function ignored(event: KeyboardEvent, allowInDialog: boolean): boolean {
  return event.repeat || event.isComposing || isShortcutRecording() || (!allowInDialog && isDialogOpen());
}

function match(id: ShortcutId, event: KeyboardEvent): ShortcutCombo | null {
  const combo = getShortcutCombo(id);
  return combo && matchesKeyboardEvent(event, combo) ? combo : null;
}

/**
 * Register one application shortcut.
 *
 * Listens on `window` in the capture phase so it runs before the composer,
 * menus and xterm. The handler returns `false` to decline this press (focus is
 * somewhere the action does not apply); anything else consumes it. Repeat and
 * IME composition presses are always ignored, as is anything typed while the
 * settings page is recording a new key.
 */
export function useAppShortcut(
  id: ShortcutId,
  handler: (event: KeyboardEvent) => boolean | void,
  options: UseShortcutOptions = {},
): void {
  const { enabled = true, allowInDialog = false } = options;
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  useEffect(() => {
    if (!enabled) return;
    const listener = (event: KeyboardEvent) => {
      if (ignored(event, allowInDialog)) return;
      const matched = match(id, event);
      if (!matched) return;
      if (isEditable(event.target) && !allowedInEditable(matched)) return;
      if (handlerRef.current(event) === false) return;
      event.preventDefault();
      // A second window listener on the same key must not run as well.
      event.stopImmediatePropagation();
    };
    window.addEventListener('keydown', listener, true);
    return () => window.removeEventListener('keydown', listener, true);
  }, [id, enabled, allowInDialog]);
}

/**
 * Register a family of shortcuts under one listener. The session slots are a
 * list, not nine separate hooks: hooks must not be called in a loop, and one
 * listener also guarantees only the first matching slot runs.
 */
export function useAppShortcuts(
  ids: readonly ShortcutId[],
  handler: (id: ShortcutId, event: KeyboardEvent) => boolean | void,
  options: UseShortcutOptions = {},
): void {
  const { enabled = true, allowInDialog = false } = options;
  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  // The ids are module constants in practice; the key keeps a changed list
  // from leaving a stale listener behind.
  const key = ids.join(',');

  useEffect(() => {
    if (!enabled) return;
    const list = key.split(',') as ShortcutId[];
    const listener = (event: KeyboardEvent) => {
      if (ignored(event, allowInDialog)) return;
      for (const id of list) {
        const matched = match(id, event);
        if (!matched) continue;
        if (isEditable(event.target) && !allowedInEditable(matched)) continue;
        if (handlerRef.current(id, event) === false) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        return;
      }
    };
    window.addEventListener('keydown', listener, true);
    return () => window.removeEventListener('keydown', listener, true);
  }, [key, enabled, allowInDialog]);
}
