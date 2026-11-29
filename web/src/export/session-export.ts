import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Block, Item, SessionDetail } from '@hermit/protocol';
import { sessionReferencePlainText } from '@hermit/protocol/session-reference';
import { parseQuestionAnswer, visibleAskOptions } from '../utils/questions';
import { toolRowLabel } from '../utils/tools';
import { ensureHighlightPlugins } from '../components/Markdown';
import { ensureCodeHighlight } from '../utils/highlight';
import { SessionExportDocument, type ExportImageMap } from './SessionExportDocument';
import { absoluteAssetUrl, closeUnclosedFence, formatCompactStamp, formatExportTime, safeExportName } from './format';
import { prettyJson } from '../utils/json';
import { listJoin } from '../utils/list-join';
import { t } from '@lingui/core/macro';
import { getLocale } from '../i18n/core';

export type ExportFormat = 'markdown' | 'html';

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * A fence longer than any run of backticks inside the content.
 */
function fence(text: string, language = ''): string {
  const content = text.replace(/\n+$/, '');
  const runs = content.match(/`{3,}/g) ?? [];
  const longest = runs.reduce((max, run) => Math.max(max, run.length), 2);
  const marker = '`'.repeat(Math.max(3, longest + 1));
  return `${marker}${language}\n${content}\n${marker}`;
}

function details(summary: string, body: string): string {
  return `<details>\n<summary>${escapeHtml(summary)}</summary>\n\n${body}\n\n</details>`;
}

function imageMarkdown(images: { url: string; name?: string }[] | undefined): string {
  if (!images || images.length === 0) return '';
  return images.map((image) => t`![${image.name || t`图片`}](${absoluteAssetUrl(image.url)})`).join('\n');
}

function toolMarkdown(block: Extract<Block, { kind: 'tool' }>): string {
  const label = toolRowLabel(block.name, block.input);
  const title = label && label !== block.name ? `${block.name} — ${label}` : block.name;
  const parts: string[] = [];
  parts.push(t`**输入**\n\n${fence(prettyJson(block.input), 'json')}`);
  if (block.result !== undefined) {
    parts.push(t`**输出**\n\n${fence(block.result || t`（空）`, block.isError ? 'text' : '')}`);
  }
  const images = imageMarkdown(block.images);
  if (images) parts.push(images);
  return details(`🔧 ${title}`, parts.join('\n\n'));
}

function markdownItem(item: Item): string {
  const time = formatExportTime(item.timestamp);
  switch (item.kind) {
    case 'user': {
      const head = t`**用户**${time ? ` · ${time}` : ''}`;
      const parts = [head];
      if (item.text) parts.push(closeUnclosedFence(sessionReferencePlainText(item.text)));
      const images = imageMarkdown(item.images);
      if (images) parts.push(images);
      return parts.join('\n\n');
    }
    case 'assistant': {
      const head = `**Claude**${time ? ` · ${time}` : ''}`;
      const blocks = item.blocks
        .map((block) => {
          if (block.kind === 'text') return closeUnclosedFence(sessionReferencePlainText(block.text));
          if (block.kind === 'thinking') {
            return details(t`💭 思考`, closeUnclosedFence(block.text.trim() || t`（无内容）`));
          }
          if (block.name === 'AskUserQuestion') return '';
          return toolMarkdown(block);
        })
        .filter(Boolean);
      return [head, ...blocks].join('\n\n');
    }
    case 'question': {
      const entries = item.questions.map((question) => {
        const values = parseQuestionAnswer(item.answers?.[question.question] ?? '', question.multiSelect);
        const labels = new Set(visibleAskOptions(question.options).map((option) => option.label));
        return {
          question: question.question,
          answers: values.filter((value) => labels.has(value)),
          custom: values.filter((value) => !labels.has(value)).join(', '),
          notes: item.annotations?.[question.question]?.notes?.trim() ?? '',
        };
      });
      // A notes-only answer is still a response; only a wholly ignored prompt
      // is left out of the export.
      const responded = entries.filter((entry) => entry.answers.length > 0 || entry.custom || entry.notes).length;
      if (!item.skipped && !item.rejected && responded === 0) return '';
      return entries
        .map((entry) => {
          const lines = [`**Q:** ${entry.question}`];
          const values = [...entry.answers, ...(entry.custom ? [entry.custom] : [])];
          if (values.length > 0) {
            lines.push(`**A:** ${listJoin(values)}`);
          } else {
            lines.push(
              t`**A:** ${
                item.rejected ? t`已取消提问` : item.skipped ? t`已跳过` : entry.notes ? t`未选择选项` : t`未回答`
              }`,
            );
          }
          if (entry.notes) lines.push(t`**备注:** ${entry.notes}`);
          return lines.join('\n\n');
        })
        .join('\n\n');
    }
    case 'compact': {
      const parts = [item.trigger === 'auto' ? t`自动压缩` : t`手动压缩`];
      if (item.preTokens !== undefined && item.postTokens !== undefined) {
        parts.push(`${item.preTokens} → ${item.postTokens} Token`);
      }
      const meta = parts.join(' · ');
      const quote = [t`> **上下文已压缩**（${meta}）`];
      if (item.summary) {
        const summary = closeUnclosedFence(item.summary);
        quote.push('>', ...summary.split('\n').map((line) => (line ? `> ${line}` : '>')));
      }
      return quote.join('\n');
    }
    case 'recap':
      return t`**对话回顾**\n\n${closeUnclosedFence(item.text)}`;
    case 'plan': {
      const head = t`**计划**${item.plan.scope ? ` · ${item.plan.scope}` : ''}`;
      const rows = item.plan.items.map((entry) => {
        const mark = entry.status === 'completed' ? '[x]' : '[ ]';
        const suffix = entry.status === 'in_progress' ? t`（运行中）` : '';
        return `- ${mark} ${entry.content}${suffix}`;
      });
      return [head, ...rows].join('\n');
    }
    case 'wrap_up': {
      const parts = [t`**小结**`, closeUnclosedFence(item.recap)];
      if (item.ask) parts.push(`> ${item.ask}`);
      const actions = (item.actions ?? []).map((action) =>
        action.action !== undefined ? t`- \`${action.action}\`（Hermit 不支持）` : `- ${action.label}`,
      );
      if (actions.length > 0) parts.push(actions.join('\n'));
      return parts.join('\n\n');
    }
    case 'notice':
      // HTML keeps notices; the Markdown file stays a readable conversation.
      return '';
    default:
      return '';
  }
}

/** The whole conversation as Markdown, in transcript order. */
function buildSessionMarkdown(detail: SessionDetail): string {
  const { summary } = detail;
  const lines: string[] = [
    t`# ${summary.title || t`未命名会话`}`,
    '',
    t`> 项目：${summary.projectPath}`,
    t`> 模型：${summary.model || t`未知`}`,
    t`> 会话：${summary.id}`,
    t`> 时间：${formatExportTime(summary.createdAt) || t`未知`} — ${formatExportTime(summary.updatedAt) || t`未知`}`,
    t`> 导出：Hermit · ${formatExportTime(new Date().toISOString())}`,
    '',
    t`工具输出可能已截断。图片链接不含访问令牌，需在 Hermit 中查看原图。`,
    '',
    '---',
  ];
  for (const item of detail.items) {
    const body = markdownItem(item);
    if (!body) continue;
    lines.push('', body, '', '---');
  }
  return `${lines.join('\n')}\n`;
}

function collectImageUrls(detail: SessionDetail): string[] {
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

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error(t`读取图片失败`));
    reader.readAsDataURL(blob);
  });
}

/** Fetch attachments once so the exported HTML works offline and carries no token. */
async function inlineImages(detail: SessionDetail): Promise<ExportImageMap> {
  const images = new Map<string, string>();
  await Promise.all(
    collectImageUrls(detail).map(async (url) => {
      if (!url) return;
      try {
        const response = await fetch(url);
        if (!response.ok) return;
        images.set(url, await blobToDataUrl(await response.blob()));
      } catch {
        // A missing attachment should not abort the whole export.
      }
    }),
  );
  return images;
}

function serializeDocumentStyles(): string {
  const chunks: string[] = [];
  for (const sheet of Array.from(document.styleSheets)) {
    let rules: CSSRuleList;
    try {
      rules = sheet.cssRules;
    } catch {
      // Cross-origin sheets cannot be read; the app's sheets are same-origin.
      continue;
    }
    for (const rule of Array.from(rules)) chunks.push(rule.cssText);
  }
  return chunks.join('\n');
}

function rootVariableStyle(): string {
  const computed = getComputedStyle(document.documentElement);
  const names = ['--app-ui-font-size', '--app-code-font-size', '--ui-scale', '--code-scale'];
  return names
    .map((name) => {
      const value = computed.getPropertyValue(name).trim();
      return value ? `${name}: ${value}` : '';
    })
    .filter(Boolean)
    .join('; ');
}

const EXPORT_LAYOUT_CSS = `
html, body { margin: 0; padding: 0; }
body {
  background: var(--bg);
  color: var(--text);
  font-family: var(--font);
  font-size: var(--text-md);
  -webkit-font-smoothing: antialiased;
  cursor: default;
}
.export-root { padding: 32px var(--chat-gutter, 20px) 64px; }
.export-root .export-header,
.export-root .export-footer { max-width: var(--chat-column-width, 800px); margin-left: auto; margin-right: auto; }
.export-root .message-list { margin: 0 auto; }
.export-header { margin-bottom: 28px; padding-bottom: 20px; border-bottom: var(--line-width) solid var(--border); }
.export-title { margin: 0 0 12px; font-size: var(--text-title); line-height: 1.3; color: var(--text-primary); }
.export-meta { display: flex; flex-direction: column; gap: 4px; color: var(--text-tertiary); font-size: var(--text-sm); overflow-wrap: anywhere; }
.export-footer { margin-top: 40px; padding-top: 16px; border-top: var(--line-width) solid var(--border); color: var(--text-tertiary); font-size: var(--text-sm); }
.export-root .message-time { opacity: 1; }
.export-root a { cursor: default; }
/* The app CSS inlined below gives these images a zoom-in cursor, but the
   export has no lightbox; keep the cursor honest instead of promising a click. */
.export-root .user-image,
.export-root .tool-image { cursor: default; }
.export-root .tool-caret,
.export-root .thinking-toggle { transition: transform var(--motion-fast) ease; }
/* The export has no hover, so the disclosure chevrons stay visible. */
.export-root .tool-caret,
.export-root .thinking-toggle { opacity: 1; }
.export-root .tool-card.open .tool-caret,
.export-root .thinking-block.open .thinking-toggle { transform: rotate(90deg); }
/* Like the app: an open block shows its body, not the collapsed preview. */
.export-root .thinking-block.open .thinking-dot,
.export-root .thinking-block.open .thinking-summary { display: none; }
.export-root [hidden] { display: none !important; }
`;

const EXPORT_NOSCRIPT_CSS = `
[hidden] { display: block !important; }
.user-bubble-content { max-height: none !important; overflow: visible !important; }
`;

/**
 * The exported file is static HTML, so the interactions the app gives these
 * rows (fold tool calls, expand thinking, expand a tall prompt) are rebuilt
 * here with a few lines of plain DOM code instead of the React runtime.
 */
function buildExportScript(): string {
  const showMore = t`显示更多`;
  const collapse = t`收起`;
  return `
(function () {
  document.querySelectorAll('[data-export-tool]').forEach(function (card) {
    var head = card.querySelector('.tool-head');
    var body = card.querySelector('.tool-body');
    if (!head || !body) return;
    head.addEventListener('click', function () {
      var open = card.classList.toggle('open');
      head.setAttribute('aria-expanded', String(open));
      body.hidden = !open;
    });
  });

  document.querySelectorAll('[data-export-thinking]').forEach(function (block) {
    var head = block.querySelector('.thinking-head');
    var body = block.querySelector('.thinking-body');
    if (!head || !body) return;
    head.addEventListener('click', function () {
      var open = block.classList.toggle('open');
      head.classList.toggle('open', open);
      head.setAttribute('aria-expanded', String(open));
      body.hidden = !open;
    });
  });

  document.querySelectorAll('[data-export-compact]').forEach(function (item) {
    var head = item.querySelector('.compact-head');
    var body = item.querySelector('.compact-summary');
    if (!head || !body) return;
    head.addEventListener('click', function () {
      var open = item.classList.toggle('open');
      head.setAttribute('aria-expanded', String(open));
      body.hidden = !open;
    });
  });

  function addMoreButton(content) {
    if (content.parentNode.querySelector('.bubble-more')) return;
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'bubble-more';
    button.setAttribute('aria-expanded', 'false');
    var label = document.createElement('span');
    label.textContent = ${JSON.stringify(showMore)};
    button.appendChild(label);
    button.addEventListener('click', function () {
      var expanded = content.classList.toggle('expanded');
      content.classList.toggle('collapsed', !expanded);
      content.classList.toggle('is-clipped', !expanded);
      button.setAttribute('aria-expanded', String(expanded));
      label.textContent = expanded ? ${JSON.stringify(collapse)} : ${JSON.stringify(showMore)};
    });
    content.parentNode.insertBefore(button, content.nextSibling);
  }

  function measureBubbles() {
    document.querySelectorAll('.user-bubble-content').forEach(function (content) {
      var expanded = content.classList.contains('expanded');
      if (expanded) return;
      if (content.scrollHeight > 401) {
        content.classList.add('collapsed', 'is-clipped');
        addMoreButton(content);
        return;
      }
      content.classList.remove('collapsed', 'is-clipped');
      var button = content.parentNode.querySelector('.bubble-more');
      if (button) button.remove();
    });
  }

  function startMeasure() {
    window.requestAnimationFrame(measureBubbles);
  }

  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(startMeasure);
  } else if (document.readyState === 'complete') {
    startMeasure();
  } else {
    window.addEventListener('load', startMeasure);
  }
  window.addEventListener('resize', measureBubbles);
})();
`;
}

/** The whole conversation as a standalone HTML file that reuses the app CSS. */
async function buildSessionHtml(detail: SessionDetail): Promise<string> {
  const images = await inlineImages(detail);
  // Static rendering runs no effects, so the highlighting plugin and the code
  // grammars must be in place before the markup is built.
  await Promise.all([ensureHighlightPlugins(), ensureCodeHighlight()]);
  const markup = renderToStaticMarkup(createElement(SessionExportDocument, { detail, images }));
  const css = serializeDocumentStyles().replace(/<\/style/gi, '<\\/style');
  const theme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  const family = document.documentElement.dataset.themeFamily || 'graphite';
  const rootStyle = rootVariableStyle();
  return `<!doctype html>
<html lang="${getLocale()}" data-theme-family="${family}" data-theme="${theme}"${
    rootStyle ? ` style="${rootStyle}"` : ''
  }>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(detail.summary.title || t`未命名会话`)}</title>
<style>
${css}
</style>
<style>
${EXPORT_LAYOUT_CSS}
</style>
<noscript><style>${EXPORT_NOSCRIPT_CSS}</style></noscript>
</head>
<body>
${markup}
<script>
${buildExportScript()}
</script>
</body>
</html>
`;
}

function downloadSessionExport(filename: string, content: string, mime: string): void {
  const blob = new Blob([content], { type: `${mime};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function sessionExportFilename(detail: SessionDetail, format: ExportFormat): string {
  const stamp = detail.summary.createdAt ?? detail.summary.updatedAt;
  const date = stamp && Number.isFinite(Date.parse(stamp)) ? new Date(stamp) : new Date();
  const title = safeExportName(detail.summary.title || t`会话`);
  return `${title}-${formatCompactStamp(date)}.${format === 'markdown' ? 'md' : 'html'}`;
}

/** Build and download one conversation in the requested format. */
export async function exportSession(detail: SessionDetail, format: ExportFormat): Promise<void> {
  const filename = sessionExportFilename(detail, format);
  if (format === 'markdown') {
    downloadSessionExport(filename, buildSessionMarkdown(detail), 'text/markdown');
    return;
  }
  const html = await buildSessionHtml(detail);
  downloadSessionExport(filename, html, 'text/html');
}
