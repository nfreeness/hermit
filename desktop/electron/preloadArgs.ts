/**
 * Command-line arguments the main process hands to the preload script.
 *
 * Pure so both the main process and the preload script share one definition
 * (and unit tests can cover the Vite/local decision without Electron).
 */

export const SERVER_ORIGIN_ARG = '--hermit-server-origin=';

export interface PreloadArgumentOptions {
  primary: boolean;
  /** Only local UI windows are served from APP_ORIGIN; Vite dev talks to its own origin. */
  serving: { mode: 'vite' | 'local' };
  appOrigin: string;
}

/** Return a normalized http(s) origin without path/query/hash/userinfo, or null. */
export function normalizePreloadOrigin(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed) || trimmed.includes('\\')) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.pathname !== '/' || parsed.search || parsed.hash) return null;
  return parsed.origin;
}

/**
 * Arguments for `webPreferences.additionalArguments`.
 *
 * `serverOrigin` is injected only when this window is actually served by the
 * bundled local UI; in Vite dev the page's own origin is the dev server and
 * Vite proxies `/api` and `/ws`, so no override may be present.
 */
export function preloadArgumentsFor(options: PreloadArgumentOptions): string[] {
  const args: string[] = [];
  if (options.primary) args.push('--hermit-primary');
  if (options.serving.mode === 'local') {
    const origin = normalizePreloadOrigin(options.appOrigin);
    if (origin) args.push(`${SERVER_ORIGIN_ARG}${origin}`);
  }
  return args;
}

export interface ParsedPreloadArgs {
  primary: boolean;
  /** Present only for local-UI windows with a valid injected origin. */
  serverOrigin?: string;
}

/** Parse `process.argv` in the preload; absent or invalid means no bridge field. */
export function parsePreloadArgs(args: readonly string[]): ParsedPreloadArgs {
  let primary = false;
  let serverOrigin: string | undefined;
  for (const arg of args) {
    if (arg === '--hermit-primary') {
      primary = true;
      continue;
    }
    if (!arg.startsWith(SERVER_ORIGIN_ARG)) continue;
    const origin = normalizePreloadOrigin(arg.slice(SERVER_ORIGIN_ARG.length));
    if (origin) serverOrigin = origin;
  }
  return {
    primary,
    ...(serverOrigin ? { serverOrigin } : {}),
  };
}
