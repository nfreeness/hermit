import { createHmac, timingSafeEqual } from 'node:crypto';
import { getToken } from '../config.js';

/**
 * Capability URLs for attachment bytes.
 *
 * An `<img src>` cannot send an `Authorization` header, and the long-lived key
 * must not be pasted into every image URL. The signature is derived from the
 * server key and the attachment id, so it reads exactly one immutable file:
 * leaking one URL does not leak the key, and rotating the key retires every
 * signature at once.
 *
 * The id is a content hash; the same file always has the same URL, which keeps
 * browser and IndexedDB caches useful.
 */
const ID_PATTERN = /^[a-f0-9]{64}$/;
const CONTEXT = 'hermit.attachment-url.v1';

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

export function signAttachmentId(id: string): string {
  return createHmac('sha256', signingKey()).update(id).digest('base64url');
}

export function attachmentUrl(id: string): string {
  return `/api/attachments/${id}?sig=${signAttachmentId(id)}`;
}

export function verifyAttachmentSignature(id: unknown, signature: unknown): boolean {
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) return false;
  if (typeof signature !== 'string' || !signature) return false;
  const expected = Buffer.from(signAttachmentId(id));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}
