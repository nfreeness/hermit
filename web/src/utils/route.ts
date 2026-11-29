/** Minimal path-based routing for the single-page workspace. */

const SESSION_PREFIX = '/session/';

function normalizePath(pathname: string): string {
  return pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
}

export function sessionIdFromPath(pathname = window.location.pathname): string | null {
  const path = normalizePath(pathname);
  if (!path.startsWith(SESSION_PREFIX)) return null;
  const raw = path.slice(SESSION_PREFIX.length);
  if (!raw || raw.includes('/')) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** Update the address bar without reloading; keeps the auth query string. */
export function pushSessionPath(id: string | null, replace = false): void {
  if (typeof window === 'undefined') return;
  const target = id ? `/session/${encodeURIComponent(id)}` : '/';
  if (window.location.pathname === target) return;
  const url = `${target}${window.location.search}${window.location.hash}`;
  if (replace) window.history.replaceState(null, '', url);
  else window.history.pushState(null, '', url);
}

export type ShellView = 'settings' | 'costs' | 'extensions' | 'remote';

/** `/settings`, `/costs`, `/extensions` and `/remote` are top-level views
    beside the conversation. */
export function viewFromPath(pathname = window.location.pathname): ShellView | null {
  const path = normalizePath(pathname);
  if (path === '/settings') return 'settings';
  if (path === '/costs') return 'costs';
  if (path === '/extensions') return 'extensions';
  if (path === '/remote') return 'remote';
  return null;
}

export function pushViewPath(view: ShellView | null, replace = false): void {
  if (typeof window === 'undefined') return;
  const target = view ? `/${view}` : '/';
  if (window.location.pathname === target) return;
  const url = `${target}${window.location.search}${window.location.hash}`;
  if (replace) window.history.replaceState(null, '', url);
  else window.history.pushState(null, '', url);
}
