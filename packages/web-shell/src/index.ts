import { createHash } from 'node:crypto';
import path from 'node:path';

/**
 * Pure rules shared by the server's static web UI and the desktop shell's
 * bundled UI (`Resources/ui`). Both serve the same `web/dist` build, so CSP
 * hashes, static path classification, MIME types, cache headers and security
 * headers live here once instead of drifting into two copies.
 */

const INLINE_SCRIPT = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;

export const DEV_BOOTSTRAP_SCRIPT = 'window.__HERMIT_DEV__=true';

/**
 * Content-Security-Policy for the app shell.
 *
 * The shell is a single-page app built from local assets; the only inline
 * script is the pre-paint theme bootstrap in `index.html`. A hash keeps that
 * script working without opening `script-src` to `'unsafe-inline'`, which is
 * the difference between "markdown can inject an `<img onerror>`" and "it
 * cannot".
 *
 * Styles stay inline-permitted: React sets `style` attributes for theme
 * variables and layout values, and script execution is what this policy is
 * here to stop.
 */
export function inlineScriptHashes(html: string): string[] {
  const hashes = new Set<string>();
  for (const match of html.matchAll(INLINE_SCRIPT)) {
    const body = match[1] ?? '';
    if (!body) continue;
    const digest = createHash('sha256').update(body).digest('base64');
    hashes.add(`'sha256-${digest}'`);
  }
  return [...hashes];
}

export function scriptHash(source: string): string {
  return `'sha256-${createHash('sha256').update(source).digest('base64')}'`;
}

export function contentSecurityPolicy(inlineHashes: readonly string[] = []): string {
  const scriptSrc = ["'self'", ...inlineHashes].join(' ');
  return [
    "default-src 'self'",
    `script-src ${scriptSrc}`,
    // Theme variables and per-component sizing are inline style attributes.
    "style-src 'self' 'unsafe-inline'",
    // Markdown images may point anywhere the author wrote; data/blob are the
    // local attachment and paste paths.
    "img-src 'self' data: blob: http: https:",
    "font-src 'self' data:",
    "media-src 'self' blob:",
    "connect-src 'self' ws: wss:",
    "worker-src 'self' blob:",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}

export interface ShellDelivery {
  /** CSP matching the body (plain shell, or the dev-injected shell). */
  csp: string;
  /** The HTML document to send. */
  html: string;
}

/**
 * The one place that decides how `index.html` is delivered: the shell hashes
 * the inline bootstrap from the actual document, and the dev server variants
 * append `window.__HERMIT_DEV__` before `</head>` and hash that script too.
 */
export function shellDelivery(indexHtml: string, options: { dev: boolean }): ShellDelivery {
  const hashes = inlineScriptHashes(indexHtml);
  if (!options.dev) return { csp: contentSecurityPolicy(hashes), html: indexHtml };
  return {
    csp: contentSecurityPolicy([...hashes, scriptHash(DEV_BOOTSTRAP_SCRIPT)]),
    html: indexHtml.replace('</head>', `<script>${DEV_BOOTSTRAP_SCRIPT}</script></head>`),
  };
}

export const STATIC_SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
} as const;

/** The response headers shared by every web-shell response. */
export function securityHeaders(csp: string): Record<string, string> {
  return { ...STATIC_SECURITY_HEADERS, 'Content-Security-Policy': csp };
}

export type UiPathPlan =
  | { action: 'proxy' }
  | { action: 'reject'; status: 400 | 404; reason: string }
  | { action: 'index' }
  | { action: 'file'; relativePath: string; category: 'asset' | 'root'; extension: string };

const reject = (status: 400 | 404, reason: string): UiPathPlan => ({ action: 'reject', status, reason });

/**
 * Decode a URL path exactly once and reject traversal shapes. A second round
 * of decoding would turn `%252e%252e` into `..`, so the decoded result is used
 * verbatim as a relative file path instead.
 */
function decodeRequestPath(rawPathname: string): { ok: true; decoded: string } | { ok: false; reason: string } {
  if (!rawPathname.startsWith('/')) return { ok: false, reason: 'path_shape' };
  if (rawPathname.includes('\\') || rawPathname.includes('\0')) {
    return { ok: false, reason: 'backslash_or_nul' };
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch {
    return { ok: false, reason: 'bad_encoding' };
  }
  if (decoded.includes('\\') || decoded.includes('\0')) return { ok: false, reason: 'backslash_or_nul' };
  if (!decoded.startsWith('/')) return { ok: false, reason: 'path_shape' };
  const segments = decoded.slice(1).split('/');
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    return { ok: false, reason: 'dot_segment' };
  }
  return { ok: true, decoded };
}

/**
 * Classify one same-origin app request. Non-GET/HEAD, `/api`, `/api/*`, `/ws`
 * and `/ws/term` go to the real server; everything else is served from the
 * bundled UI, with extension-less routes falling back to `index.html`.
 */
export function planAppRequest(method: string, rawPathname: string): UiPathPlan {
  if (method !== 'GET' && method !== 'HEAD') return { action: 'proxy' };
  const parsed = decodeRequestPath(rawPathname);
  if (!parsed.ok) return reject(400, parsed.reason);
  const decoded = parsed.decoded;
  if (decoded === '/api' || decoded.startsWith('/api/') || decoded === '/ws' || decoded === '/ws/term') {
    return { action: 'proxy' };
  }
  if (decoded === '/assets' || decoded.startsWith('/assets/')) {
    const relative = decoded === '/assets' ? '' : decoded.slice('/assets/'.length);
    if (!relative || relative.endsWith('/')) return reject(404, 'directory');
    const segments = relative.split('/');
    if (segments.some((segment) => segment === '')) return reject(404, 'path_shape');
    return {
      action: 'file',
      relativePath: `assets/${relative}`,
      category: 'asset',
      extension: path.posix.extname(relative).toLowerCase(),
    };
  }
  if (decoded === '/') return { action: 'index' };
  if (path.posix.extname(decoded)) {
    const relative = decoded.slice(1);
    if (!relative || relative.split('/').some((segment) => segment === '')) {
      return reject(404, 'path_shape');
    }
    return {
      action: 'file',
      relativePath: relative,
      category: 'root',
      extension: path.posix.extname(relative).toLowerCase(),
    };
  }
  return { action: 'index' };
}

const MIME_BY_EXTENSION: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.eot': 'application/vnd.ms-fontobject',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
};

export function contentTypeFor(filePath: string): string {
  return MIME_BY_EXTENSION[path.posix.extname(filePath).toLowerCase()] ?? 'application/octet-stream';
}

export function hasExplicitContentType(filePath: string): boolean {
  return path.posix.extname(filePath).toLowerCase() in MIME_BY_EXTENSION;
}

export function cacheControlFor(category: 'index' | 'asset' | 'root', extension = ''): string {
  if (category === 'index') return 'no-cache';
  if (category === 'asset') return 'public, max-age=31536000, immutable';
  if (extension === '.html' || extension === '.htm') return 'no-cache';
  return 'public, max-age=3600';
}

/** True when `target` resolves to `root` itself or a path underneath it. */
export function isPathInside(root: string, target: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}
