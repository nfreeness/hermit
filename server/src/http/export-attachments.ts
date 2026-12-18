import type { Item, SessionDetail } from '@hermit/protocol';
import { attachmentIdFromUrl, collectImageUrls, type ExportImageMap } from '@hermit/export/meta';
import { readAttachmentBounded } from '../state/attachments.js';

export const MAX_TOTAL_INLINE_BYTES = 64 * 1024 * 1024;

/**
 * Read referenced attachments once through the bounded, path-checked reader
 * and inline them as data URLs. Used by both the main-thread fallback and the
 * interactive worker so the authorization rules stay in one place.
 */
export async function inlineExportImages(
  detail: Pick<SessionDetail, 'items'> | { items: Item[] },
): Promise<ExportImageMap> {
  const images = new Map<string, string>();
  let total = 0;
  for (const url of collectImageUrls(detail)) {
    const id = attachmentIdFromUrl(url);
    if (!id) continue;
    const read = await readAttachmentBounded(id);
    if (!read) continue;
    if (total + read.buffer.length > MAX_TOTAL_INLINE_BYTES) continue;
    total += read.buffer.length;
    images.set(url, `data:${read.mediaType};base64,${read.buffer.toString('base64')}`);
  }
  return images;
}
