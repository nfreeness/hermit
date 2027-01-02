import type { ThemeFamily } from '@hermit/protocol';
import { EXPORT_BASE_TOKEN_CSS, EXPORT_COMPONENT_CSS, EXPORT_FAMILY_TOKEN_CSS } from './generated/styles.js';
import type { ExportTranslator } from './i18n.js';
import type { ExportRenderOptions } from './types.js';

/** Full application stylesheet for a standalone exported document. */
export function exportAppStylesheet(themeFamily: ThemeFamily = 'graphite'): string {
  const family = EXPORT_FAMILY_TOKEN_CSS[themeFamily] ?? '';
  return `${EXPORT_BASE_TOKEN_CSS}\n${family}\n${EXPORT_COMPONENT_CSS}`;
}

export function rootVariableStyle(options: Pick<ExportRenderOptions, 'uiFontSize' | 'codeFontSize'>): string {
  const ui = options.uiFontSize;
  const code = options.codeFontSize;
  return [
    `--app-ui-font-size: ${ui}px`,
    `--app-code-font-size: ${code}px`,
    `--ui-scale: ${ui / 14}`,
    `--code-scale: ${code / 14}`,
  ].join('; ');
}

export const EXPORT_LAYOUT_CSS = `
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
.export-root .user-image,
.export-root .tool-image { cursor: default; }
.export-root .tool-caret,
.export-root .thinking-toggle { transition: transform var(--motion-fast) ease; opacity: 1; }
.export-root .tool-card.open .tool-caret,
.export-root .thinking-block.open .thinking-toggle { transform: rotate(90deg); }
.export-root .thinking-block.open .thinking-dot,
.export-root .thinking-block.open .thinking-summary { display: none; }
.export-root [hidden] { display: none !important; }
`;

export const EXPORT_NOSCRIPT_CSS = `
[hidden] { display: block !important; }
.user-bubble-content, .agent-message-content { max-height: none !important; overflow: visible !important; }
`;

export function buildExportScript(tr: ExportTranslator): string {
  const showMore = tr.t('showMore');
  const collapse = tr.t('collapse');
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
    document.querySelectorAll('.user-bubble-content, .agent-message-content').forEach(function (content) {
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
