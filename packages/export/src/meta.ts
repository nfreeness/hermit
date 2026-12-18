import type { SessionDetail } from '@hermit/protocol';
import { attachmentIdFromUrl, formatCompactStamp, safeExportName } from './format.js';
import { createTranslator } from './i18n.js';
import type { ExportFormat, ExportRenderOptions } from './types.js';

export { attachmentIdFromUrl } from './format.js';
export type { ExportImageMap } from './types.js';

/** Every attachment URL the HTML exporter can inline. */
export function collectImageUrls(detail: Pick<SessionDetail, 'items'>): string[] {
  const urls = new Set<string>();
  for (const item of detail.items) {
    if (item.kind === 'user') {
      for (const image of item.images ?? []) urls.add(image.url);
    } else if (item.kind === 'assistant') {
      for (const block of item.blocks) {
        if (block.kind !== 'tool') continue;
        for (const image of block.images ?? []) urls.add(image.url);
      }
    }
  }
  return [...urls];
}

/** Attachment ids referenced by the transcript, deduplicated, in first-use order. */
export function collectAttachmentIds(detail: Pick<SessionDetail, 'items'>): string[] {
  const ids = new Set<string>();
  for (const url of collectImageUrls(detail)) {
    const id = attachmentIdFromUrl(url);
    if (id) ids.add(id);
  }
  return [...ids];
}

export function sessionExportFilename(
  detail: Pick<SessionDetail, 'summary'>,
  format: ExportFormat,
  locale: ExportRenderOptions['locale'] = 'zh-CN',
): string {
  const stamp = detail.summary.createdAt ?? detail.summary.updatedAt;
  const date = stamp && Number.isFinite(Date.parse(stamp)) ? new Date(stamp) : new Date();
  const fallback = createTranslator(locale).t('session');
  const title = safeExportName(detail.summary.title || fallback, fallback);
  return `${title}-${formatCompactStamp(date)}.${format === 'markdown' ? 'md' : 'html'}`;
}
