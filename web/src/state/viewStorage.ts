/**
 * Storage helpers for window-scoped view state.
 *
 * View state (panels, tabs, selection) lives in `sessionStorage`: a new window
 * or tab starts empty and a reload keeps it. `localStorage` is only for data
 * that is genuinely shared across windows or restarts, such as drafts,
 * presence and the auth token — never a layout or tab template.
 *
 * The helpers take a `StorageLike` rather than reaching for globals, so the
 * merge rules can be tested with a plain object. They never throw: private
 * mode, a full quota and a blocked storage all degrade to "no persistence".
 */

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  readonly length?: number;
  key?(index: number): string | null;
}

function pick(get: () => Storage): StorageLike | null {
  try {
    return get();
  } catch {
    return null;
  }
}

export function browserLocalStorage(): StorageLike | null {
  if (typeof window === 'undefined') return null;
  return pick(() => window.localStorage);
}

export function browserSessionStorage(): StorageLike | null {
  if (typeof window === 'undefined') return null;
  return pick(() => window.sessionStorage);
}

export function readJson<T>(storage: StorageLike | null, key: string): T | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

export function writeJson(storage: StorageLike | null, key: string, value: unknown): void {
  if (!storage) return;
  try {
    storage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage full / private mode */
  }
}

export function removeKey(storage: StorageLike | null, key: string): void {
  if (!storage) return;
  try {
    storage.removeItem(key);
  } catch {
    /* ignore */
  }
}

/** Object entries only; arrays and primitives are not a keyed store. */
export function readRecord(storage: StorageLike | null, key: string): Record<string, unknown> {
  const value = readJson<unknown>(storage, key);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}
