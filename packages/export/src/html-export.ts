import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { SessionDetail } from '@hermit/protocol';
import { ExportFooter, ExportHeader, ExportItem } from './SessionExportDocument.js';
import { createTranslator } from './i18n.js';
import { normalizeRenderOptions, type ExportRenderOptions } from './types.js';
import {
  EXPORT_LAYOUT_CSS,
  EXPORT_NOSCRIPT_CSS,
  buildExportScript,
  exportAppStylesheet,
  rootVariableStyle,
} from './styles.js';

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Chunked standalone HTML: document head, header, one chunk per item, footer and script. */
export function* renderExportHtmlChunks(detail: SessionDetail, rawOptions: ExportRenderOptions): Generator<string> {
  const options = normalizeRenderOptions(rawOptions);
  const tr = createTranslator(options.locale);
  const title = detail.summary.title || tr.t('untitledSession');
  const css = exportAppStylesheet(options.themeFamily).replace(/<\/style/gi, '<\\/style');
  const rootStyle = rootVariableStyle(options);
  const head = `<!doctype html>
<html lang="${options.locale}" data-theme-family="${options.themeFamily}" data-theme="${options.theme}"${
    rootStyle ? ` style="${rootStyle}"` : ''
  }>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
${css}
</style>
<style>
${EXPORT_LAYOUT_CSS}
</style>
<noscript><style>${EXPORT_NOSCRIPT_CSS}</style></noscript>
</head>
<body>
<div class="export-root">`;
  yield head;
  yield renderToStaticMarkup(createElement(ExportHeader, { detail, options, tr }));
  yield '<div class="message-list">';
  for (const [index, item] of detail.items.entries()) {
    const markup = renderToStaticMarkup(createElement(ExportItem, { item, options, tr }));
    if (markup) yield markup;
    void index;
  }
  yield '</div>';
  yield renderToStaticMarkup(createElement(ExportFooter, { tr }));
  yield `</div>
<script>
${buildExportScript(tr)}
</script>
</body>
</html>
`;
}

export function buildSessionHtml(detail: SessionDetail, rawOptions: ExportRenderOptions): string {
  let out = '';
  for (const chunk of renderExportHtmlChunks(detail, rawOptions)) out += chunk;
  return out;
}
