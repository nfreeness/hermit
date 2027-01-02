/**
 * Desktop startup cache and skeleton policy.
 *
 * The packaged shell creates its first window while the local server is still
 * starting. A small, strictly allow-listed cache lets that window paint the
 * active family's actual surface and logo tone immediately; it never stores
 * tokens, session content, URLs or anything else from the page. A window that
 * starts hidden (login item) loads nothing until it is first shown.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { STARTUP_LOGO_DARK, STARTUP_LOGO_LIGHT } from './startupLogos.js';

export const STARTUP_CACHE_VERSION = 1;
export const STARTUP_CACHE_MAX_BYTES = 4096;

export type StartupThemeMode = 'light' | 'dark' | 'system';
export type StartupResolvedTheme = 'light' | 'dark';
export type StartupSurfaceTone = 'light' | 'dark';

export interface StartupAppearance {
  mode: StartupThemeMode;
  family: string;
  resolved: StartupResolvedTheme;
  /** Actual family surface; lets the skeleton match the palette, not the mode. */
  surface?: string;
  tone?: StartupSurfaceTone;
}

export interface StartupCache {
  version: typeof STARTUP_CACHE_VERSION;
  appearance?: StartupAppearance;
}

const THEME_MODES = new Set<string>(['light', 'dark', 'system']);
const RESOLVED_THEMES = new Set<string>(['light', 'dark']);
const TONES = new Set<string>(['light', 'dark']);
const SURFACE_RE = /^#[0-9a-f]{6}$/i;
const FAMILY_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** Accept only the display fields; anything else in the payload is dropped. */
export function sanitizeAppearance(raw: unknown): StartupAppearance | null {
  if (!raw || typeof raw !== 'object') return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.mode !== 'string' || !THEME_MODES.has(value.mode)) return null;
  if (typeof value.resolved !== 'string' || !RESOLVED_THEMES.has(value.resolved)) return null;
  if (typeof value.family !== 'string' || !FAMILY_RE.test(value.family)) return null;
  const surface =
    typeof value.surface === 'string' && SURFACE_RE.test(value.surface) ? value.surface.toLowerCase() : null;
  const tone = typeof value.tone === 'string' && TONES.has(value.tone) ? (value.tone as StartupSurfaceTone) : null;
  return {
    mode: value.mode as StartupThemeMode,
    family: value.family,
    resolved: value.resolved as StartupResolvedTheme,
    ...(surface && tone ? { surface, tone } : {}),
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

export function skeletonBackground(resolved: StartupResolvedTheme, surface?: string): string {
  if (surface) return surface;
  return resolved === 'dark' ? '#141414' : '#f5f5f4';
}

/** Inline, script-free skeleton: no network, no token, no user content. */
export function skeletonHtml(cache: StartupCache | null): string {
  const appearance = cache?.appearance;
  const resolved = appearance?.resolved ?? 'light';
  const tone = appearance?.tone ?? resolved;
  const background = skeletonBackground(resolved, appearance?.surface);
  const logo = tone === 'dark' ? STARTUP_LOGO_DARK : STARTUP_LOGO_LIGHT;
  return `<!doctype html>
<html lang="zh-CN" data-theme="${tone}">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<meta name="color-scheme" content="${tone}">
<title>Hermit</title>
<style>
html,body{height:100%;margin:0;background:${background}}
body{display:grid;place-items:center}
.logo{display:block;width:64px;height:64px;object-fit:contain;animation:hermit-breathe 2s ease-in-out infinite;transform-origin:center;will-change:transform,opacity}
@media (prefers-reduced-motion: reduce){.logo{animation:none}}
@keyframes hermit-breathe{0%,100%{transform:scale(.94);opacity:.55}50%{transform:scale(1.04);opacity:1}}
</style>
</head>
<body><img class="logo" src="${logo}" alt="Hermit"></body>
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
