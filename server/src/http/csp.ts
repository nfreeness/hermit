import { createHash } from 'node:crypto';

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
const INLINE_SCRIPT = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;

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
