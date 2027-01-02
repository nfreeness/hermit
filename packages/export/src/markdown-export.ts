import type { Block, Item, SessionDetail } from '@hermit/protocol';
import { sessionReferencePlainText } from '@hermit/protocol/session-reference';
import { createTranslator, type ExportTranslator } from './i18n.js';
import { closeUnclosedFence, formatExportTime, absoluteAssetUrl } from './format.js';
import { listJoin, parseQuestionAnswer, prettyJson, toolRowLabel, visibleAskOptions } from './tools.js';
import { normalizeRenderOptions, type ExportRenderOptions } from './types.js';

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

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function imageMarkdown(
  images: { url: string; name?: string }[] | undefined,
  options: ExportRenderOptions,
  tr: ExportTranslator,
): string {
  if (!images || images.length === 0) return '';
  return images
    .map((image) => `![${image.name || tr.t('image')}](${absoluteAssetUrl(image.url, options.origin)})`)
    .join('\n');
}

function toolMarkdown(
  block: Extract<Block, { kind: 'tool' }>,
  options: ExportRenderOptions,
  tr: ExportTranslator,
): string {
  const label = toolRowLabel(block.name, block.input, tr);
  const title = label && label !== block.name ? `${block.name} — ${label}` : block.name;
  const parts: string[] = [];
  parts.push(`**${tr.t('input')}**\n\n${fence(prettyJson(block.input), 'json')}`);
  if (block.result !== undefined) {
    parts.push(`**${tr.t('output')}**\n\n${fence(block.result || tr.t('empty'), block.isError ? 'text' : '')}`);
  }
  const images = imageMarkdown(block.images, options, tr);
  if (images) parts.push(images);
  return details(`🔧 ${title}`, parts.join('\n\n'));
}

export function markdownItem(item: Item, rawOptions: ExportRenderOptions, translator?: ExportTranslator): string {
  const options = rawOptions;
  const tr = translator ?? createTranslator(options.locale);
  const time = formatExportTime(item.timestamp);
  switch (item.kind) {
    case 'user': {
      const head = `**${tr.t('user')}**${time ? ` · ${time}` : ''}`;
      const parts = [head];
      if (item.text) parts.push(closeUnclosedFence(sessionReferencePlainText(item.text)));
      const images = imageMarkdown(item.images, options, tr);
      if (images) parts.push(images);
      return parts.join('\n\n');
    }
    case 'assistant': {
      const head = `**Claude**${time ? ` · ${time}` : ''}`;
      const blocks = item.blocks
        .map((block) => {
          if (block.kind === 'text') return closeUnclosedFence(sessionReferencePlainText(block.text));
          if (block.kind === 'thinking') {
            return details(tr.t('thinking'), closeUnclosedFence(block.text.trim() || tr.t('noContent')));
          }
          if (block.name === 'AskUserQuestion') return '';
          return toolMarkdown(block, options, tr);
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
      const responded = entries.filter((entry) => entry.answers.length > 0 || entry.custom || entry.notes).length;
      if (!item.skipped && !item.rejected && responded === 0) return '';
      return entries
        .map((entry) => {
          const lines = [`**Q:** ${entry.question}`];
          const values = [...entry.answers, ...(entry.custom ? [entry.custom] : [])];
          if (values.length > 0) {
            lines.push(`**A:** ${listJoin(values, options.locale)}`);
          } else {
            lines.push(
              `**A:** ${
                item.rejected
                  ? tr.t('cancelledQuestion')
                  : item.skipped
                    ? tr.t('skipped')
                    : entry.notes
                      ? tr.t('noOptionSelected')
                      : tr.t('unanswered')
              }`,
            );
          }
          if (entry.notes) lines.push(`**${tr.t('notes')}:** ${entry.notes}`);
          return lines.join('\n\n');
        })
        .join('\n\n');
    }
    case 'compact': {
      const parts = [item.trigger === 'auto' ? tr.t('autoCompact') : tr.t('manualCompact')];
      if (item.preTokens !== undefined && item.postTokens !== undefined) {
        parts.push(`${item.preTokens} → ${item.postTokens} Token`);
      }
      const meta = parts.join(' · ');
      const quote = [`> **${tr.t('contextCompacted')}**（${meta}）`];
      if (item.summary) {
        const summary = closeUnclosedFence(item.summary);
        quote.push('>', ...summary.split('\n').map((line) => (line ? `> ${line}` : '>')));
      }
      return quote.join('\n');
    }
    case 'recap':
      return `**${tr.t('conversationRecap')}**\n\n${closeUnclosedFence(item.text)}`;
    case 'plan': {
      const head = `**${tr.t('plan')}**${item.plan.scope ? ` · ${item.plan.scope}` : ''}`;
      const rows = item.plan.items.map((entry) => {
        const mark = entry.status === 'completed' ? '[x]' : '[ ]';
        const suffix = entry.status === 'in_progress' ? tr.t('inProgress') : '';
        return `- ${mark} ${entry.content}${suffix}`;
      });
      return [head, ...rows].join('\n');
    }
    case 'wrap_up': {
      const parts = [`**${tr.t('wrapUp')}**`, closeUnclosedFence(item.recap)];
      if (item.ask) parts.push(`> ${item.ask}`);
      const actions = (item.actions ?? []).map((action) =>
        action.action !== undefined ? `- \`${action.action}\`（${tr.t('unsupportedByHermit')}）` : `- ${action.label}`,
      );
      if (actions.length > 0) parts.push(actions.join('\n'));
      return parts.join('\n\n');
    }
    case 'agent_message': {
      const source = item.source === 'subagent' ? tr.t('agentMessageSubagent') : tr.t('agentMessageSession');
      const sender = item.fromName.trim() || tr.t('unknown');
      const head = `**${source} · ${sender}**${time ? ` · ${time}` : ''}`;
      return [head, closeUnclosedFence(sessionReferencePlainText(item.text))].join('\n\n');
    }
    case 'notice':
      return '';
    default:
      return '';
  }
}

function markdownHeader(detail: SessionDetail, options: ExportRenderOptions, tr: ExportTranslator): string {
  const { summary } = detail;
  return [
    `# ${summary.title || tr.t('untitledSession')}`,
    '',
    `> ${tr.t('projectLabel')}${summary.projectPath}`,
    `> ${tr.t('modelLabel')}${summary.model || tr.t('unknown')}`,
    `> ${tr.t('sessionLabel')}${summary.id}`,
    `> ${tr.t('timeLabel')}${formatExportTime(summary.createdAt) || tr.t('unknown')} — ${formatExportTime(summary.updatedAt) || tr.t('unknown')}`,
    `> ${tr.t('exportedBy')} ${formatExportTime(options.exportedAt)}`,
    '',
    tr.t('markdownTokenNotice'),
    '',
    '---',
  ].join('\n');
}

/** Chunked Markdown output: header, one chunk per visible item, closing newline. */
export function* renderExportMarkdownChunks(detail: SessionDetail, rawOptions: ExportRenderOptions): Generator<string> {
  const options = normalizeRenderOptions(rawOptions);
  const tr = createTranslator(options.locale);
  yield markdownHeader(detail, options, tr);
  for (const item of detail.items) {
    const body = markdownItem(item, options, tr);
    if (!body) continue;
    yield `\n\n${body}\n\n---`;
  }
  yield '\n';
}

export function buildSessionMarkdown(detail: SessionDetail, rawOptions: ExportRenderOptions): string {
  let out = '';
  for (const chunk of renderExportMarkdownChunks(detail, rawOptions)) out += chunk;
  return out;
}
