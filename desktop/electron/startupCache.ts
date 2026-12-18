/**
 * Desktop startup cache and skeleton policy.
 *
 * The packaged shell creates its first window while the local server is still
 * starting. A small, strictly allow-listed cache lets that window paint the
 * right light/dark background immediately; it never stores tokens, session
 * content, URLs or anything else from the page. A window that starts hidden
 * (login item) loads nothing until it is first shown.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const STARTUP_CACHE_VERSION = 1;
export const STARTUP_CACHE_MAX_BYTES = 4096;

export type StartupThemeMode = 'light' | 'dark' | 'system';
export type StartupResolvedTheme = 'light' | 'dark';

export interface StartupAppearance {
  mode: StartupThemeMode;
  family: string;
  resolved: StartupResolvedTheme;
}

export interface StartupCache {
  version: typeof STARTUP_CACHE_VERSION;
  appearance?: StartupAppearance;
}

const THEME_MODES = new Set<string>(['light', 'dark', 'system']);
const RESOLVED_THEMES = new Set<string>(['light', 'dark']);
const FAMILY_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** Accept only the three display fields; anything else in the payload is dropped. */
export function sanitizeAppearance(raw: unknown): StartupAppearance | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.mode !== 'string' || !THEME_MODES.has(value.mode)) return null;
  if (typeof value.resolved !== 'string' || !RESOLVED_THEMES.has(value.resolved)) return null;
  if (typeof value.family !== 'string' || !FAMILY_RE.test(value.family)) return null;
  return {
    mode: value.mode as StartupThemeMode,
    family: value.family,
    resolved: value.resolved as StartupResolvedTheme,
  };
}

/** A corrupt, oversized or unknown-version cache is treated as a first run. */
export function parseStartupCache(raw: unknown): StartupCache | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (value.version !== STARTUP_CACHE_VERSION) return null;
  const appearance = sanitizeAppearance(value.appearance);
  if (!appearance) return null;
  return { version: STARTUP_CACHE_VERSION, appearance };
}

export function serializeStartupCache(cache: StartupCache): string {
  const safe: StartupCache = { version: STARTUP_CACHE_VERSION };
  const appearance = sanitizeAppearance(cache.appearance);
  if (appearance) safe.appearance = appearance;
  return JSON.stringify(safe);
}

export function readStartupCache(file: string): StartupCache | null {
  try {
    const raw = readFileSync(file, 'utf8');
    if (raw.length > STARTUP_CACHE_MAX_BYTES) return null;
    return parseStartupCache(JSON.parse(raw));
  } catch {
    return null;
  }
}

/** Best-effort atomic-ish write; unchanged content leaves the file alone. */
export function writeStartupCache(file: string, cache: StartupCache): void {
  try {
    const next = serializeStartupCache(cache);
    if (existsSync(file)) {
      try {
        if (readFileSync(file, 'utf8') === next) return;
      } catch {
        /* rewrite */
      }
    }
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, next);
  } catch {
    /* startup cache is a convenience */
  }
}

export function skeletonBackground(resolved: StartupResolvedTheme): string {
  return resolved === 'dark' ? '#141414' : '#f5f5f4';
}

/** Inline, script-free skeleton: no network, no token, no user content. */
export function skeletonHtml(cache: StartupCache | null): string {
  const resolved = cache?.appearance?.resolved ?? 'light';
  const background = skeletonBackground(resolved);
  const foreground = resolved === 'dark' ? '#e5e5e5' : '#525252';
  const line = resolved === 'dark' ? '#2a2a2a' : '#e5e5e5';
  const card = resolved === 'dark' ? '#1c1c1c' : '#ffffff';
  return `<!doctype html>
<html lang="zh-CN" data-theme="${resolved}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<meta name="color-scheme" content="${resolved}">
<title>Hermit</title>
<style>
html,body{height:100%;margin:0;background:${background};color:${foreground}}
body{display:grid;place-items:center;font:14px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
main{width:min(420px,72vw);display:grid;gap:14px;justify-items:center}
.mark{width:40px;height:40px;border-radius:10px;background:${line};color:${background};display:grid;place-items:center;font-weight:600}
.card{width:100%;height:72px;border-radius:12px;background:${card};box-shadow:0 0 0 1px ${line}}
.line{width:62%;height:10px;border-radius:6px;background:${line}}
@media (prefers-reduced-motion: no-preference){.line{animation:hermit-pulse 1.4s ease-in-out infinite}@keyframes hermit-pulse{50%{opacity:.45}}}
</style>
</head>
<body><main aria-label="Hermit"><div class="mark">H</div><div class="card"></div><div class="line"></div></main></body>
</html>`;
}

export function skeletonDataUrl(cache: StartupCache | null): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(skeletonHtml(cache))}`;
}

/**
 * What the first window does when it is created: before the server is ready a
 * visible window paints the skeleton, while a hidden one stays unloaded.
 */
export function windowLoadOnCreate(options: {
  serverReady: boolean;
  showOnStart: boolean;
}): 'load' | 'skeleton' | 'defer' {
  if (options.serverReady) return 'load';
  return options.showOnStart ? 'skeleton' : 'defer';
}
