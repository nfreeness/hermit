/**
 * Per-tab navigation history.
 *
 * The browser keeps one linear timeline for the whole window, but a rail tab
 * is its own surface: 会话 and 费用 have nothing to do with each other's
 * back/forward. Each tab therefore owns a stack here, and the title bar's
 * buttons, the keyboard and the mouse side buttons all move through it.
 *
 * The address bar still mirrors the conversation (deep links, reload, phones);
 * it is not the source of truth for this store. A tab's state is a value the
 * tab's adapter knows how to apply, so a new tab only registers its own
 * `keyOf` + `activate`.
 */

/** Rail tabs that keep their own history. Only 会话 has one today. */
const NAVIGATION_TABS = ['chat'] as const;
export type NavigationTabId = (typeof NAVIGATION_TABS)[number];

type NavigationDirection = 'back' | 'forward';

interface NavigationAdapter<T> {
  /** Identity of a state within this tab; equal keys are the same place. */
  keyOf(state: T): string;
  /** Show the state; called after the cursor has already moved. */
  activate(state: T): void;
}

export interface NavigationStatus {
  canBack: boolean;
  canForward: boolean;
}

interface Entry {
  key: string;
  state: unknown;
}

interface Stack {
  entries: Entry[];
  cursor: number;
}

/**
 * A tab's stack is this sitting's trail, not an archive. The browser caps
 * same-document entries at ~50; staying below that keeps a long session from
 * growing without bound while still covering any real back/forward trail.
 */
const MAX_ENTRIES = 40;

const stacks = new Map<NavigationTabId, Stack>();
const adapters = new Map<NavigationTabId, NavigationAdapter<unknown>>();
const listeners = new Set<() => void>();
const statuses = new Map<NavigationTabId, NavigationStatus>();

function emit(): void {
  statuses.clear();
  for (const listener of listeners) listener();
}

export function subscribeNavigation(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Register how a tab restores a state. A re-registration (hot reload, a
 * desktop/mobile layout switch) keeps the stack: the history outlives the
 * component that draws it.
 */
export function registerNavigationTab<T>(tab: NavigationTabId, adapter: NavigationAdapter<T>): void {
  adapters.set(tab, adapter as NavigationAdapter<unknown>);
}

/** Start a tab's history at `state`; existing history is left alone. */
export function initNavigation<T>(tab: NavigationTabId, state: T): void {
  if (stacks.has(tab)) return;
  const adapter = adapters.get(tab);
  if (!adapter) return;
  stacks.set(tab, { entries: [{ key: adapter.keyOf(state), state }], cursor: 0 });
  emit();
}

/**
 * Record a user navigation. Re-recording the current place (a second click on
 * the open conversation) is not a new step; anything else truncates the
 * forward trail, exactly like a fresh browser navigation.
 */
export function commitNavigation<T>(tab: NavigationTabId, state: T): void {
  const adapter = adapters.get(tab);
  if (!adapter) return;
  const key = adapter.keyOf(state);
  let stack = stacks.get(tab);
  if (!stack) {
    stack = { entries: [{ key, state }], cursor: 0 };
    stacks.set(tab, stack);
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
export function replaceNavigation<T>(tab: NavigationTabId, state: T): void {
  const adapter = adapters.get(tab);
  if (!adapter) return;
  const key = adapter.keyOf(state);
  const stack = stacks.get(tab);
  if (!stack) {
    stacks.set(tab, { entries: [{ key, state }], cursor: 0 });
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

/** Move the cursor one step; the tab's adapter restores the target. */
export function moveNavigation(tab: NavigationTabId, direction: NavigationDirection): boolean {
  const stack = stacks.get(tab);
  const adapter = adapters.get(tab);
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
export function reconcileNavigation<T>(tab: NavigationTabId, state: T): void {
  const adapter = adapters.get(tab);
  const stack = stacks.get(tab);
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
  commitNavigation(tab, state);
}

/** Cached so `useSyncExternalStore` sees one object until the stack moves. */
export function readNavigationStatus(tab: NavigationTabId): NavigationStatus {
  let status = statuses.get(tab);
  if (!status) {
    const stack = stacks.get(tab);
    status = {
      canBack: Boolean(stack && stack.cursor > 0),
      canForward: Boolean(stack && stack.cursor < stack.entries.length - 1),
    };
    statuses.set(tab, status);
  }
  return status;
}

/** Test hook: the module's stacks outlive one test case, so each starts empty. */
export function resetNavigationForTests(tab: NavigationTabId): void {
  if (!stacks.delete(tab)) return;
  emit();
}
