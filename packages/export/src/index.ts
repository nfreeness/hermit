import type { Item, SessionDetail } from '@hermit/protocol';
import { buildSessionHtml } from './html-export.js';
import { buildSessionMarkdown } from './markdown-export.js';
import { normalizeRenderOptions, type ExportFormat, type ExportRenderOptions } from './types.js';

export type { ExportFormat, ExportImageMap, ExportRenderOptions } from './types.js';
export { normalizeRenderOptions } from './types.js';
export { createTranslator, type ExportTranslator, type CopyKey } from './i18n.js';
export { SessionExportDocument, ExportHeader, ExportFooter, ExportItem } from './SessionExportDocument.js';
export { buildSessionMarkdown, markdownItem, renderExportMarkdownChunks } from './markdown-export.js';
export { buildSessionHtml, renderExportHtmlChunks } from './html-export.js';
export { exportAppStylesheet, rootVariableStyle } from './styles.js';
export {
  attachmentIdFromUrl,
  formatCompactStamp,
  safeExportName,
  absoluteAssetUrl,
  formatExportTime,
} from './format.js';
export {
  collectAttachmentIds,
  collectImageUrls,
  sessionExportFilename,
} from './meta.js';

/** Render one conversation in the requested format. */
export function renderSessionExport(
  detail: SessionDetail,
  format: ExportFormat,
  rawOptions: ExportRenderOptions,
): string {
  const options = normalizeRenderOptions(rawOptions);
  return format === 'markdown' ? buildSessionMarkdown(detail, options) : buildSessionHtml(detail, options);
}

export type { Item };
