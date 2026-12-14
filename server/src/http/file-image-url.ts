import { createHmac, timingSafeEqual } from 'node:crypto';
import { closeSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import type { ImageMediaType } from '@hermit/protocol';
import { getToken } from '../config.js';
import { sniffImageType } from '../state/attachments.js';

/**
 * File preview images as signed capability URLs.
 *
 * The preview overlay renders an `<img>`, which cannot send the long-lived key
 * in a header. The read response therefore carries a URL signed over the
 * file's real path, size and mtime: reading it needs no key, but it names one
 * unmodified raster image. The shape matches attachment and plugin-icon URLs,
 * and rotating the key retires every preview URL at once.
 *
 * The 1 MB text preview cap does not apply here. Image bytes stream from disk
 * with Range support instead of being base64-encoded into JSON; a file above
 * the limit is reported as not previewable rather than served truncated.
 */
export const MAX_IMAGE_PREVIEW_BYTES = 32 * 1024 * 1024;
const CONTEXT = 'hermit.file-image-url.v1';
const HEADER_BYTES = 12;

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

/** Sniff the first bytes instead of trusting an extension or the URL. */
function sniffImageFile(file: string): ImageMediaType | null {
  let fd: number | null = null;
  try {
    fd = openSync(file, 'r');
    const buffer = Buffer.alloc(HEADER_BYTES);
    const read = readSync(fd, buffer, 0, HEADER_BYTES, 0);
    return sniffImageType(buffer.subarray(0, read));
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/**
 * The capability URL for one previewable image, or null when the file is
 * missing, not a raster image, or too large to hand to a browser.
 */
export function fileImageUrl(file: string): string | null {
  let real: string;
  let stats;
  try {
    real = realpathSync(file);
    stats = statSync(real);
  } catch {
    return null;
  }
  if (!stats.isFile() || stats.size <= 0 || stats.size > MAX_IMAGE_PREVIEW_BYTES) return null;
  if (!sniffImageFile(real)) return null;

  const size = stats.size;
  const mtime = Math.trunc(stats.mtimeMs);
  const params = new URLSearchParams({
    p: Buffer.from(real).toString('base64url'),
    s: String(size),
    m: String(mtime),
    sig: signatureFor(real, size, mtime),
  });
  return `/api/files/image?${params.toString()}`;
}

interface FileImageRef {
  path: string;
  mediaType: ImageMediaType;
}

/**
 * Verify a preview URL. The signature is the only thing that makes a path
 * readable, so a URL cannot be edited to point elsewhere; the realpath and
 * stat checks keep a replaced file from being served under an old signature.
 * The media type is sniffed again, so it always matches the bytes on disk.
 */
export function fileImageRef(query: Record<string, unknown>): FileImageRef | null {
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
  if (size <= 0 || size > MAX_IMAGE_PREVIEW_BYTES) return null;
  if (!signatureEquals(signatureFor(file, size, mtime), given)) return null;

  let real: string;
  let stats;
  try {
    real = realpathSync(file);
    stats = statSync(real);
  } catch {
    return null;
  }
  if (real !== file) return null;
  if (!stats.isFile() || stats.size !== size || Math.trunc(stats.mtimeMs) !== mtime) return null;

  const mediaType = sniffImageFile(file);
  if (!mediaType) return null;
  return { path: file, mediaType };
}
