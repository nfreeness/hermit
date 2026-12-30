/**
 * The window's desktop navigation history.
 *
 * Every non-settings surface shares one linear trail: conversations, new-chat
 * drafts and the full-page destinations (extensions, costs, remote). Back and
 * forward therefore walk across destinations the way a browser does — e.g. a
 * conversation → 扩展 → 用量, then back twice. Settings is full-screen and keeps
 * its own back control, so it never records a step here.
 *
 * The address bar still mirrors the active surface (deep links, reload, and
 * the phone's own history); it is not the source of truth for this store. The
 * store keeps a state value the adapter knows how to apply.
 */
import type { NewChatFallback } from '../utils/projectPaths';

export type NavigationView = 'extensions' | 'costs' | 'remote';

export type ChatNavigationState = {
  kind: 'chat';
  sessionId: string | null;
  projectPath?: string;
  fallback?: NewChatFallback;
};

export type ViewNavigationState = {
  kind: 'view';
  view: NavigationView;
};

export type WorkspaceNavigationState = ChatNavigationState | ViewNavigationState;

type NavigationDirection = 'back' | 'forward';

export interface NavigationAdapter {
  /** Identity of a state within the trail; equal keys are the same place. */
  keyOf(state: WorkspaceNavigationState): string;
  /** Show the state; called after the cursor has already moved. */
  activate(state: WorkspaceNavigationState): void;
}

export interface NavigationStatus {
  canBack: boolean;
  canForward: boolean;
}

interface Entry {
  key: string;
  state: WorkspaceNavigationState;
}

/**
 * The trail is this sitting's history, not an archive. The browser caps
 * same-document entries at ~50; staying below that keeps a long session from
 * growing without bound while still covering any real back/forward trail.
 */
const MAX_ENTRIES = 40;

let stack: { entries: Entry[]; cursor: number } | null = null;
let adapter: NavigationAdapter | null = null;
const listeners = new Set<() => void>();
let cachedStatus: NavigationStatus | null = null;

function emit(): void {
  cachedStatus = null;
  for (const listener of listeners) listener();
}

export function subscribeNavigation(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * A conversation is identified by its id; a draft carries the project it was
 * started in, or restoring it would follow whichever project happens to be
 * active at that moment and send the first message somewhere else. View keys
 * are namespaced so they can never collide with a session id.
 */
export function navigationKey(state: WorkspaceNavigationState): string {
  if (state.kind === 'view') return `view:${state.view}`;
  return state.sessionId !== null ? `chat:${state.sessionId}` : `draft:${state.projectPath ?? ''}`;
}

/**
 * Register how the shell restores a state. A re-registration (hot reload, a
 * desktop/mobile layout switch) keeps the stack: the history outlives the
 * component that draws it.
 */
export function registerNavigationAdapter(next: NavigationAdapter): void {
  adapter = next;
}

/** Start the trail at `state`; existing history is left alone. */
export function initNavigation(state: WorkspaceNavigationState): void {
  if (stack) return;
  if (!adapter) return;
  stack = { entries: [{ key: adapter.keyOf(state), state }], cursor: 0 };
  emit();
}

/**
 * Record a user navigation. Re-recording the current place (a second click on
 * the open destination) is not a new step; anything else truncates the forward
 * trail, exactly like a fresh browser navigation.
 */
export function commitNavigation(state: WorkspaceNavigationState): void {
  if (!adapter) return;
  const key = adapter.keyOf(state);
  if (!stack) {
    stack = { entries: [{ key, state }], cursor: 0 };
    emit();
    return;
  }
  const current = stack.entries[stack.cursor];
  if (current && current.key === key) {
    current.state = state;
    return;
  }
  stack.entries = stack.entries.slice(0, stack.cursor + 1);
  stack.entries.push({ key, state });
  stack.cursor = stack.entries.length - 1;
  if (stack.entries.length > MAX_ENTRIES) {
    const dropped = stack.entries.length - MAX_ENTRIES;
    stack.entries.splice(0, dropped);
    stack.cursor -= dropped;
  }
  emit();
}

/**
 * Overwrite the current entry. Automatic transitions (a draft promoted to its
 * first session, a deleted conversation) are not new steps: the address bar
 * replaces, and so does the trail.
 */
export function replaceNavigation(state: WorkspaceNavigationState): void {
  if (!adapter) return;
  const key = adapter.keyOf(state);
  if (!stack) {
    stack = { entries: [{ key, state }], cursor: 0 };
    emit();
    return;
  }
  const current = stack.entries[stack.cursor];
  if (!current) return;
  if (current.key === key) {
    current.state = state;
    return;
  }
  current.key = key;
  current.state = state;
  emit();
}

/** The state the cursor currently sits on, or null before initialization. */
export function readCurrentNavigation(): WorkspaceNavigationState | null {
  return stack?.entries[stack.cursor]?.state ?? null;
}

/** Move the cursor one step; the adapter restores the target. */
export function moveNavigation(direction: NavigationDirection): boolean {
  if (!stack || !adapter) return false;
  const next = stack.cursor + (direction === 'back' ? -1 : 1);
  const entry = stack.entries[next];
  if (!entry) return false;
  stack.cursor = next;
  emit();
  adapter.activate(entry.state);
  return true;
}

/**
 * Align the cursor after a navigation this store did not perform: a browser's
 * own back/forward, or a URL restored by the shell. The page is already
 * applied, so the matching entry is found rather than activated. Repeated
 * states are ordinary history (A → B → A); the entry nearest the cursor is the
 * one that browser step most likely meant. A state the trail never recorded is
 * appended as the new current entry.
 */
export function reconcileNavigation(state: WorkspaceNavigationState): void {
  if (!adapter || !stack) return;
  const key = adapter.keyOf(state);
  const current = stack.entries[stack.cursor];
  if (current && current.key === key) {
    current.state = state;
    return;
  }
  let best = -1;
  for (let index = 0; index < stack.entries.length; index += 1) {
    if (stack.entries[index]?.key !== key) continue;
    if (best < 0 || Math.abs(index - stack.cursor) < Math.abs(best - stack.cursor)) best = index;
  }
  if (best >= 0) {
    stack.cursor = best;
    const entry = stack.entries[best];
    if (entry) entry.state = state;
    emit();
    return;
  }
  commitNavigation(state);
}

/** Cached so `useSyncExternalStore` sees one object until the stack moves. */
export function readNavigationStatus(): NavigationStatus {
  if (!cachedStatus) {
    cachedStatus = {
      canBack: Boolean(stack && stack.cursor > 0),
      canForward: Boolean(stack && stack.cursor < stack.entries.length - 1),
    };
  }
  return cachedStatus;
}

/** Test hook: the module's stack outlives one test case, so each starts empty. */
export function resetNavigationForTests(): void {
  if (!stack) return;
  stack = null;
  emit();
}
