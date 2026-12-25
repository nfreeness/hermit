import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { readFile as readFileAsync, stat as statAsync } from 'node:fs/promises';
import path from 'node:path';
import { getToken } from '../config.js';

/**
 * Plugin logos as signed capability URLs.
 *
 * A plugin manifest names its logo with a path inside the plugin package. The
 * page renders it with `<img>`, which cannot send the long-lived key, so the
 * server resolves the file once (only when it sits under an allowed root) and
 * signs its path, size and mtime into the URL. Every read recomputes the
 * signature with the current key and rechecks the file: there is no process
 * state to lose on restart, no registry to evict, and rotating the key retires
 * every icon URL at once, exactly like attachment URLs.
 */

const MAX_ICON_BYTES = 2 * 1024 * 1024;
const CONTEXT = 'hermit.extension-icon-url.v2';

const MEDIA_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

let cachedToken: string | null = null;
let cachedKey: Buffer | null = null;

function signingKey(): Buffer {
  const token = getToken();
  if (token !== cachedToken || !cachedKey) {
    cachedToken = token;
    cachedKey = createHmac('sha256', token).update(CONTEXT).digest();
  }
  return cachedKey;
}

function signatureFor(file: string, size: number, mtime: number): string {
  return createHmac('sha256', signingKey()).update(`${file}\u0000${size}\u0000${mtime}`).digest('base64url');
}

function signatureEquals(expected: string, given: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

function insideRoot(file: string, root: string): boolean {
  const relative = path.relative(root, file);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/**
 * Resolve one icon path and return its capability URL, or null when the file
 * is missing, outside every allowed root, too large or not a raster image. SVG
 * is deliberately rejected: an `<img>` does not run its scripts, but the URL
 * can also be opened directly, and plugin icons have no need for it.
 */
export function extensionIconUrl(iconPath: string | null | undefined, root: string | readonly string[]): string | null {
  if (!iconPath) return null;
  const roots = (Array.isArray(root) ? root : [root]).flatMap((item) => {
    try {
      return [realpathSync(item)];
    } catch {
      return [];
    }
  });
  let file: string;
  let stats;
  try {
    file = realpathSync(iconPath);
    stats = statSync(file);
  } catch {
    return null;
  }
  if (roots.length === 0 || !roots.some((item) => insideRoot(file, item))) return null;
  if (!stats.isFile() || stats.size === 0 || stats.size > MAX_ICON_BYTES) return null;
  const mediaType = MEDIA_TYPES[path.extname(file).toLowerCase()];
  if (!mediaType) return null;

  const size = stats.size;
  const mtime = Math.trunc(stats.mtimeMs);
  const params = new URLSearchParams({
    p: Buffer.from(file).toString('base64url'),
    s: String(size),
    m: String(mtime),
    sig: signatureFor(file, size, mtime),
  });
  return `/api/extensions/icon?${params.toString()}`;
}

/** A verified icon request: the signed file, its bytes still matching the size and mtime. */
interface ExtensionIconRef {
  path: string;
  mediaType: string;
}

function parseIconQuery(
  query: Record<string, unknown>,
): { file: string; size: number; mtime: number; mediaType: string } | null {
  const encoded = typeof query.p === 'string' ? query.p : '';
  const rawSize = typeof query.s === 'string' ? query.s : '';
  const rawMtime = typeof query.m === 'string' ? query.m : '';
  const given = typeof query.sig === 'string' ? query.sig : '';
  if (!encoded || !rawSize || !rawMtime || !given) return null;

  const decoded = Buffer.from(encoded, 'base64url');
  if (decoded.toString('base64url') !== encoded) return null;
  const file = decoded.toString('utf8');
  if (!path.isAbsolute(file) || file.includes('\u0000')) return null;

  const size = Number(rawSize);
  const mtime = Number(rawMtime);
  if (!Number.isInteger(size) || !Number.isInteger(mtime)) return null;
  if (size <= 0 || size > MAX_ICON_BYTES) return null;
  if (!signatureEquals(signatureFor(file, size, mtime), given)) return null;

  const mediaType = MEDIA_TYPES[path.extname(file).toLowerCase()];
  if (!mediaType) return null;
  return { file, size, mtime, mediaType };
}

/**
 * Verify the query of an icon URL. The signature is the only thing that makes
 * a path readable, so a URL cannot be edited to point elsewhere; the stat check
 * keeps a replaced file from being served under an old signature.
 */
export function extensionIconRef(query: Record<string, unknown>): ExtensionIconRef | null {
  const parsed = parseIconQuery(query);
  if (!parsed) return null;
  try {
    const stats = statSync(parsed.file);
    if (!stats.isFile() || stats.size !== parsed.size || Math.trunc(stats.mtimeMs) !== parsed.mtime) return null;
  } catch {
    return null;
  }
  return { path: parsed.file, mediaType: parsed.mediaType };
}

/** Async main-thread counterpart of {@link extensionIconRef}. */
export async function extensionIconRefAsync(query: Record<string, unknown>): Promise<ExtensionIconRef | null> {
  const parsed = parseIconQuery(query);
  if (!parsed) return null;
  try {
    const stats = await statAsync(parsed.file);
    if (!stats.isFile() || stats.size !== parsed.size || Math.trunc(stats.mtimeMs) !== parsed.mtime) return null;
  } catch {
    return null;
  }
  return { path: parsed.file, mediaType: parsed.mediaType };
}

/** Read the bytes of a request that `extensionIconRef` already verified. */
export function readExtensionIcon(ref: ExtensionIconRef): Buffer | null {
  try {
    return readFileSync(ref.path);
  } catch {
    return null;
  }
}

/** Async main-thread counterpart of {@link readExtensionIcon}. */
export async function readExtensionIconAsync(ref: ExtensionIconRef): Promise<Buffer | null> {
  try {
    return await readFileAsync(ref.path);
  } catch {
    return null;
  }
}
