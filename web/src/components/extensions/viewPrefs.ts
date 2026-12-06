import type { AgentBackend } from '@hermit/protocol';
import { browserLocalStorage, readJson, writeJson, type StorageLike } from '../../state/viewStorage';

/**
 * The extension page's last runtime and each runtime's last module. It is a
 * device preference, not server state: reloading the window or restarting the
 * app reopens the page where it was left, like the cost page's period.
 */
export const EXTENSIONS_VIEW_PREF_KEY = 'xmzkvt.dnqri.g6';

interface ExtensionsViewPrefs {
  /** The runtime the user picked by hand; null follows the session. */
  backend: AgentBackend | null;
  /** Module id per runtime, so switching back restores that runtime's tab. */
  tabs: Record<string, string>;
}

export function readExtensionsViewPrefs(storage: StorageLike | null = browserLocalStorage()): ExtensionsViewPrefs {
  const raw = readJson<unknown>(storage, EXTENSIONS_VIEW_PREF_KEY);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { backend: null, tabs: {} };
  const input = raw as { backend?: unknown; tabs?: unknown };
  const backend = typeof input.backend === 'string' && input.backend ? (input.backend as AgentBackend) : null;
  const tabs: Record<string, string> = {};
  if (input.tabs && typeof input.tabs === 'object' && !Array.isArray(input.tabs)) {
    for (const [id, value] of Object.entries(input.tabs as Record<string, unknown>)) {
      if (typeof value === 'string' && value) tabs[id] = value;
    }
  }
  return { backend, tabs };
}

export function writeExtensionsViewPrefs(
  prefs: ExtensionsViewPrefs,
  storage: StorageLike | null = browserLocalStorage(),
): void {
  writeJson(storage, EXTENSIONS_VIEW_PREF_KEY, prefs);
}

/**
 * The runtime the page opens on. A remembered runtime survives the window
 * while the available list is still loading; once the list is known, one that
 * is no longer offered falls back to the session's own runtime.
 */
export function restoredBackend(
  remembered: AgentBackend | null,
  session: AgentBackend,
  available: readonly AgentBackend[] | null,
): AgentBackend {
  if (remembered && (available === null || available.includes(remembered))) return remembered;
  return session;
}

/**
 * The module shown for a runtime: the remembered one when this runtime
 * declares it, otherwise the first module that is already readable. Modules
 * arrive with the snapshot, so a runtime that lacks the remembered module
 * never paints an empty shell.
 *
 * `ready` lists the modules whose rows are present at first paint. A lazy
 * module is declared before its read and renders a loading stub, so it is a
 * poor landing tab: a cold read can take seconds. Remembered choices still
 * win, because the user asked for that tab.
 */
export function resolvedTab(
  remembered: string | null,
  modules: readonly string[],
  ready: readonly string[] = modules,
): string | null {
  if (remembered && modules.includes(remembered)) return remembered;
  const firstReady = ready.find((id) => modules.includes(id));
  return firstReady ?? modules[0] ?? null;
}
