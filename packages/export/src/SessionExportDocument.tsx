import { Fragment } from 'react';
import type { Block, Item, SessionDetail } from '@hermit/protocol';
import { fileMentionLabel, fileMentionSegments } from '@hermit/protocol/file-mention';
import { sessionReferenceSegments } from '@hermit/protocol/session-reference';
import type { CSSProperties } from 'react';
import { ExportMarkdown } from './markdown.js';
import { FileRefIcon, MessageIcon, ProcessIcon, glyphForCategory } from './icons.js';
import { createTranslator, type ExportTranslator } from './i18n.js';
import {
  compactNumber,
  parseQuestionAnswer,
  splitToolOmission,
  thinkingSummary,
  toolCategory,
  toolExitCode,
  toolFilePath,
  toolInputText,
  toolPlainBody,
  toolTarget,
  toolVerb,
  visibleAskOptions,
} from './tools.js';
import { diffTotals, fileDiffLines, parseReadResult, type CodeLine } from './tool-code.js';
import { highlightCodeLinesSync, languageFromPath } from './highlight.js';
import { absoluteAssetUrl, formatExportTime } from './format.js';
import type { ExportRenderOptions } from './types.js';

function imageSource(url: string, options: ExportRenderOptions): string {
  return options.images?.get(url) ?? absoluteAssetUrl(url, options.origin);
}

function ExportToolText({ text, className, tr }: { text: string; className: string; tr: ExportTranslator }) {
  const parts = splitToolOmission(text);
  return (
    <div className={className}>
      {parts.map((part, index) => (
        <Fragment key={index}>
          {index > 0 && <span className="tool-text-omitted">{tr.t('omittedNotice')}</span>}
          <pre className="tool-text-block">{part}</pre>
        </Fragment>
      ))}
    </div>
  );
}

function CodeBlockStatic({ lines, lang }: { lines: CodeLine[]; lang: string | null }) {
  const text = lines.map((line) => line.text).join('\n');
  const highlight = highlightCodeLinesSync(text, lang);
  const diff = lines.some((line) => line.kind !== undefined);
  const digits = diff ? 1 : lines.reduce((width, line) => Math.max(width, String(line.number ?? '').length), 2);
  return (
    <div
      className={`code-block${diff ? ' code-block-diff' : ''}`}
      style={{ '--code-gutter': `${digits}ch` } as CSSProperties}
    >
      {lines.map((line, index) => {
        const tokens = highlight?.[index];
        const gutter =
          line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : line.kind === 'gap' ? '' : (line.number ?? '');
        return (
          <div className={`code-line${line.kind ? ` code-line-${line.kind}` : ''}`} key={index}>
            <span className="code-gutter" aria-hidden>
              {gutter}
            </span>
            <span className="code-text">
              {tokens === undefined
                ? line.text
                : tokens.map((token, tokenIndex) =>
                    token.className === null ? (
                      token.text
                    ) : (
                      <span className={token.className} key={tokenIndex}>
                        {token.text}
                      </span>
                    ),
                  )}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function ExportReadBody({
  text,
  path,
  error,
  tr,
}: {
  text: string;
  path: string | null;
  error?: boolean;
  tr: ExportTranslator;
}) {
  const parts = splitToolOmission(text);
  const parsed: CodeLine[][] = [];
  for (const part of parts) {
    const rows = parseReadResult(part);
    if (!rows) return <ExportToolText text={text} className={`tool-plain${error ? ' error-text' : ''}`} tr={tr} />;
    parsed.push(rows);
  }
  const lang = languageFromPath(path);
  return (
    <div className={`tool-code${error ? ' error-text' : ''}`}>
      {parsed.map((rows, index) => (
        <Fragment key={index}>
          {index > 0 && <span className="tool-text-omitted">{tr.t('omittedNotice')}</span>}
          <CodeBlockStatic lines={rows} lang={lang} />
        </Fragment>
      ))}
    </div>
  );
}

function ExportTool({
  block,
  options,
  tr,
}: {
  block: Extract<Block, { kind: 'tool' }>;
  options: ExportRenderOptions;
  tr: ExportTranslator;
}) {
  const status = block.running ? 'running' : block.isError ? 'error' : 'done';
  const title = toolVerb(block.name, tr);
  const target = toolTarget(block.name, block.input);
  const exitCode = block.isError ? toolExitCode(block.name, block.result) : null;
  const plainBody = toolPlainBody(block.name, block.result);
  const filePath = toolFilePath(block.name, block.input);
  const diffLines = fileDiffLines(block.name, block.input);
  const totals = diffLines && !block.isError ? diffTotals(diffLines) : null;
  return (
    <div className={`tool-card tool-${status}`} data-export-tool>
      <button
        type="button"
        className="tool-head"
        aria-label={target ? `${title} ${target}` : title}
        aria-expanded="false"
        title={block.name}
      >
        <span className="tool-icon-slot" aria-hidden>
          <ProcessIcon kind={glyphForCategory(toolCategory(block.name))} />
        </span>
        <span className="tool-title">{title}</span>
        {target && <span className="tool-dot" aria-hidden />}
        {target && (
          <span className="tool-label" title={target}>
            {target}
          </span>
        )}
        {totals && (
          <span className="tool-diff-stat">
            <span className="tool-diff-add">+{totals.added}</span>{' '}
            <span className="tool-diff-del">-{totals.removed}</span>
          </span>
        )}
        {block.isError && (
          <span
            className="hm-status-tag hm-status-tag-danger"
            aria-label={exitCode === null ? tr.t('failed') : tr.t('failedWithExitCode', { exitCode })}
          >
            <span className="hm-status-tag-dot" aria-hidden />
            {exitCode === null ? tr.t('failed') : tr.t('exitCodeShort', { exitCode })}
          </span>
        )}
        <span className="tool-caret" aria-hidden>
          ›
        </span>
      </button>
      <div className="tool-body" hidden>
        {block.images && block.images.length > 0 && (
          <div className="tool-images">
            {block.images.map((image, index) => (
              <div className="tool-image" key={`${image.url}:${index}`}>
                <img src={imageSource(image.url, options)} alt={image.name || tr.t('toolImage')} loading="lazy" />
              </div>
            ))}
          </div>
        )}
        {block.name === 'Read' && block.result !== undefined ? (
          <ExportReadBody text={block.result} path={filePath} error={block.isError} tr={tr} />
        ) : diffLines ? (
          <div className={`tool-code${block.isError ? ' error-text' : ''}`}>
            <CodeBlockStatic lines={diffLines} lang={languageFromPath(filePath)} />
          </div>
        ) : plainBody ? (
          <ExportToolText
            text={block.result || tr.t('empty')}
            className={`tool-plain${block.isError ? ' error-text' : ''}`}
            tr={tr}
          />
        ) : (
          <div className="tool-body-card">
            <section className="tool-io">
              <span className="tool-io-label">{tr.t('input')}</span>
              <ExportToolText text={toolInputText(block.name, block.input)} className="tool-io-text" tr={tr} />
            </section>
            {block.result !== undefined && (
              <section className="tool-io">
                <span className="tool-io-label">{tr.t('output')}</span>
                <ExportToolText
                  text={block.result || tr.t('empty')}
                  className={`tool-io-text${block.isError ? ' error-text' : ''}`}
                  tr={tr}
                />
              </section>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function ExportThinking({
  block,
  locale,
  tr,
}: {
  block: Extract<Block, { kind: 'thinking' }>;
  locale: ExportRenderOptions['locale'];
  tr: ExportTranslator;
}) {
  const summary = thinkingSummary(block.text);
  return (
    <div className="thinking-block" data-export-thinking>
      <button type="button" className="thinking-head" aria-expanded="false">
        <span className="thinking-icon-slot" aria-hidden>
          <ProcessIcon kind="thinking" className="thinking-icon" />
        </span>
        <span className="thinking-title">{tr.t('thinking')}</span>
        {summary && (
          <>
            <span className="thinking-dot" aria-hidden />
            <span className="thinking-summary">{summary}</span>
          </>
        )}
        <span className="thinking-toggle" aria-hidden>
          ›
        </span>
      </button>
      <div className="thinking-body" hidden>
        <ExportMarkdown text={block.text.trim() ? block.text : tr.t('noContent')} locale={locale} />
      </div>
    </div>
  );
}

function ExportCompact({
  item,
  locale,
  tr,
}: {
  item: Extract<Item, { kind: 'compact' }>;
  locale: ExportRenderOptions['locale'];
  tr: ExportTranslator;
}) {
  const parts = [item.trigger === 'auto' ? tr.t('autoCompact') : tr.t('manualCompact')];
  if (item.preTokens !== undefined && item.postTokens !== undefined) {
    parts.push(`${compactNumber(item.preTokens)}→${compactNumber(item.postTokens)}`);
  } else if (item.preTokens !== undefined) {
    parts.push(compactNumber(item.preTokens));
  }
  if (item.durationMs !== undefined && item.durationMs > 0) {
    parts.push(tr.t('durationSeconds', { seconds: (item.durationMs / 1000).toFixed(1) }));
  }
  return (
    <div className="compact-item" data-export-compact>
      <button type="button" className="compact-head" aria-expanded="false" disabled={!item.summary}>
        <span className="compact-chevron" aria-hidden>
          ›
        </span>
        <span className="compact-title">{tr.t('contextCompacted')}</span>
        <span className="compact-meta">
          {parts.map((part, index) => (
            <Fragment key={index}>
              {index > 0 && <span className="compact-dot" aria-hidden />}
              <span className="compact-part">{part}</span>
            </Fragment>
          ))}
        </span>
      </button>
      {item.summary && (
        <div className="compact-summary" hidden>
          <ExportMarkdown text={item.summary} locale={locale} />
        </div>
      )}
    </div>
  );
}

function ExportRecap({
  item,
  locale,
  tr,
}: {
  item: Extract<Item, { kind: 'recap' }>;
  locale: ExportRenderOptions['locale'];
  tr: ExportTranslator;
}) {
  return (
    <div className="note-card recap-item">
      <div className="recap-head">
        <span aria-hidden>✦</span>
        <span>{tr.t('conversationRecap')}</span>
      </div>
      <div className="recap-body">
        <ExportMarkdown text={item.text} locale={locale} />
      </div>
    </div>
  );
}

function ExportPlan({ item, tr }: { item: Extract<Item, { kind: 'plan' }>; tr: ExportTranslator }) {
  return (
    <div className="plan-card">
      <div className="plan-head">
        <ProcessIcon kind="planCard" />
        <span className="plan-title">{tr.t('plan')}</span>
        {item.plan.scope && <span className="plan-scope">{item.plan.scope}</span>}
      </div>
      <ol className="plan-items">
        {item.plan.items.map((entry, index) => (
          <li key={index} className={`plan-item ${entry.status}`}>
            <span className="plan-marker" aria-hidden>
              {entry.status === 'completed' ? '✓' : ''}
            </span>
            <span className="plan-text">{entry.content}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

function ExportWrapUp({
  item,
  locale,
  tr,
}: {
  item: Extract<Item, { kind: 'wrap_up' }>;
  locale: ExportRenderOptions['locale'];
  tr: ExportTranslator;
}) {
  return (
    <div className="note-card wrapup-card">
      <div className="wrapup-head">
        <span aria-hidden>✦</span>
        <span>{tr.t('wrapUp')}</span>
      </div>
      <div className="wrapup-body">
        <ExportMarkdown text={item.recap} locale={locale} />
      </div>
      {item.ask && <div className="wrapup-ask">{item.ask}</div>}
      {item.actions && item.actions.length > 0 && (
        <div className="wrapup-actions">
          {item.actions.map((action, index) => (
            <span key={index} className="btn btn-ghost small" aria-disabled>
              {action.action !== undefined ? action.action : action.label}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function ExportQuestion({ item, tr }: { item: Extract<Item, { kind: 'question' }>; tr: ExportTranslator }) {
  const pairs = item.questions.map((question) => {
    const values = parseQuestionAnswer(item.answers?.[question.question] ?? '', question.multiSelect);
    const labels = new Set(visibleAskOptions(question.options).map((option) => option.label));
    return {
      question: question.question,
      answers: [...values.filter((value) => labels.has(value)), ...values.filter((value) => !labels.has(value))],
      notes: item.annotations?.[question.question]?.notes?.trim() ?? '',
    };
  });
  const answered = pairs.filter((pair) => pair.answers.length > 0 || pair.notes).length;
  if (!item.rejected && !item.skipped && answered === 0) return null;
  return (
    <div className="message message-assistant">
      <div className="question-history">
        {pairs.map((pair, index) => (
          <div className={`question-history-pair ${index > 0 ? 'divided' : ''}`} key={`${pair.question}:${index}`}>
            {pair.question && (
              <div className="question-history-row">
                <span className="question-history-mark">Q</span>
                <span className="question-history-question">{pair.question}</span>
              </div>
            )}
            <div className="question-history-row">
              <span className="question-history-mark answer">✓</span>
              {pair.answers.length === 0 ? (
                <span className="question-history-skipped">
                  {item.rejected
                    ? tr.t('cancelledQuestion')
                    : item.skipped
                      ? tr.t('skipped')
                      : pair.notes
                        ? tr.t('noOptionSelected')
                        : tr.t('unanswered')}
                </span>
              ) : (
                <span className="question-history-answers">
                  {pair.answers.map((answer, answerIndex) => (
                    <span className="question-history-answer" key={`${answer}:${answerIndex}`}>
                      {answer}
                    </span>
                  ))}
                </span>
              )}
            </div>
            {pair.notes && (
              <div className="question-history-row">
                <span className="question-history-mark">✎</span>
                <span className="question-history-notes">{pair.notes}</span>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function PromptReferenceText({ text, locale }: { text: string; locale: ExportRenderOptions['locale'] }) {
  const tr = createTranslator(locale);
  void tr;
  const segments = sessionReferenceSegments(text);
  if (!segments.some((segment) => segment.kind === 'reference')) {
    return <FileReferenceText text={text} />;
  }
  return (
    <>
      {segments.map((segment, index) =>
        segment.kind === 'reference' ? (
          <span className="ref message-session-ref" data-session-id={segment.sessionId} key={index}>
            <MessageIcon className="ref-icon" />
            <span className="ref-label">{segment.label.replace(/^@\s*/u, '').trim() || segment.label}</span>
          </span>
        ) : (
          <FileReferenceText text={segment.text} key={index} />
        ),
      )}
    </>
  );
}

function FileReferenceText({ text }: { text: string }) {
  const segments = fileMentionSegments(text);
  if (segments.length === 1 && segments[0].kind === 'text') return <>{text}</>;
  return (
    <>
      {segments.map((segment, index) =>
        segment.kind === 'text' ? (
          <Fragment key={index}>{segment.text}</Fragment>
        ) : (
          <span className="ref message-file-ref" key={index}>
            <FileRefIcon dir={segment.fileKind === 'dir'} className="ref-icon" />
            <span className="ref-label">{fileMentionLabel(segment.path, segment.fileKind)}</span>
          </span>
        ),
      )}
    </>
  );
}

function ExportUser({
  item,
  options,
  tr,
}: {
  item: Extract<Item, { kind: 'user' }>;
  options: ExportRenderOptions;
  tr: ExportTranslator;
}) {
  const time = formatExportTime(item.timestamp);
  return (
    <div className="message message-user">
      <div className="user-stack">
        {item.images && item.images.length > 0 && (
          <div className="user-images">
            {item.images.map((image, index) => (
              <div className="user-image" key={`${image.url}:${index}`}>
                <img src={imageSource(image.url, options)} alt={image.name || tr.t('attachedImage')} loading="lazy" />
              </div>
            ))}
          </div>
        )}
        {item.text && (
          <div className="bubble user-bubble">
            <div className="user-bubble-content collapsed">
              <PromptReferenceText text={item.text} locale={options.locale} />
            </div>
          </div>
        )}
        {time && (
          <div className="message-footer">
            <time className="message-time" dateTime={item.timestamp ?? undefined}>
              {time}
            </time>
          </div>
        )}
      </div>
    </div>
  );
}

function ExportAgentMessage({
  item,
  options,
  tr,
}: {
  item: Extract<Item, { kind: 'agent_message' }>;
  options: ExportRenderOptions;
  tr: ExportTranslator;
}) {
  const time = formatExportTime(item.timestamp);
  const source = item.source === 'subagent' ? tr.t('agentMessageSubagent') : tr.t('agentMessageSession');
  return (
    <div className="message message-agent-message">
      <div className="agent-message-stack">
        <div className="agent-message-head">
          <span className="agent-message-source">{source}</span>
          <span className="agent-message-dot" aria-hidden>
            ·
          </span>
          <span className="agent-message-name">{item.fromName.trim() || tr.t('unknown')}</span>
        </div>
        {item.text && (
          <div className="bubble agent-message-bubble">
            <div className="agent-message-content collapsed">
              <ExportMarkdown text={item.text} locale={options.locale} />
            </div>
          </div>
        )}
        {time && (
          <div className="message-footer">
            <time className="message-time" dateTime={item.timestamp ?? undefined}>
              {time}
            </time>
          </div>
        )}
      </div>
    </div>
  );
}

function ExportAssistant({
  item,
  options,
  tr,
}: {
  item: Extract<Item, { kind: 'assistant' }>;
  options: ExportRenderOptions;
  tr: ExportTranslator;
}) {
  const time = formatExportTime(item.timestamp);
  return (
    <div className="message message-assistant">
      <div className="assistant-body">
        {item.blocks.map((block, index) => {
          if (block.kind === 'text') {
            return block.text ? <ExportMarkdown key={index} text={block.text} locale={options.locale} /> : null;
          }
          if (block.kind === 'thinking') {
            return <ExportThinking key={index} block={block} locale={options.locale} tr={tr} />;
          }
          if (block.name === 'AskUserQuestion') return null;
          return <ExportTool key={`${block.id}:${index}`} block={block} options={options} tr={tr} />;
        })}
        {time && (
          <div className="message-footer">
            <time className="message-time" dateTime={item.timestamp ?? undefined}>
              {time}
            </time>
          </div>
        )}
      </div>
    </div>
  );
}

export function ExportItem({ item, options, tr }: { item: Item; options: ExportRenderOptions; tr: ExportTranslator }) {
  switch (item.kind) {
    case 'user':
      return <ExportUser item={item} options={options} tr={tr} />;
    case 'agent_message':
      return <ExportAgentMessage item={item} options={options} tr={tr} />;
    case 'assistant':
      return <ExportAssistant item={item} options={options} tr={tr} />;
    case 'question':
      return <ExportQuestion item={item} tr={tr} />;
    case 'compact':
      return <ExportCompact item={item} locale={options.locale} tr={tr} />;
    case 'recap':
      return <ExportRecap item={item} locale={options.locale} tr={tr} />;
    case 'plan':
      return <ExportPlan item={item} tr={tr} />;
    case 'wrap_up':
      return <ExportWrapUp item={item} locale={options.locale} tr={tr} />;
    case 'notice':
      return (
        <div className={`notice notice-${item.level}`}>
          {item.level === 'error' && <span aria-hidden>✕</span>}
          {item.level === 'success' && <span aria-hidden>✓</span>}
          <span>{item.text}</span>
        </div>
      );
    default:
      return null;
  }
}

export function ExportHeader({
  detail,
  options,
  tr,
}: {
  detail: SessionDetail;
  options: ExportRenderOptions;
  tr: ExportTranslator;
}) {
  const { summary } = detail;
  const exportedAt = formatExportTime(options.exportedAt);
  return (
    <header className="export-header">
      <h1 className="export-title">{summary.title || tr.t('untitledSession')}</h1>
      <div className="export-meta">
        <span>
          {tr.t('projectLabel')}
          {summary.projectPath}
        </span>
        <span>
          {tr.t('modelLabel')}
          {summary.model || tr.t('unknown')}
        </span>
        <span>
          {tr.t('sessionLabel')}
          {summary.id}
        </span>
        <span>
          {tr.t('timeLabel')}
          {formatExportTime(summary.createdAt) || tr.t('unknown')} —{' '}
          {formatExportTime(summary.updatedAt) || tr.t('unknown')}
        </span>
        <span>
          {tr.t('exportedBy')} {exportedAt}
        </span>
      </div>
    </header>
  );
}

export function ExportFooter({ tr }: { tr: ExportTranslator }) {
  return <footer className="export-footer">{tr.t('footer')}</footer>;
}

export function SessionExportDocument({ detail, options }: { detail: SessionDetail; options: ExportRenderOptions }) {
  const tr = createTranslator(options.locale);
  return (
    <div className="export-root">
      <ExportHeader detail={detail} options={options} tr={tr} />
      <div className="message-list">
        {detail.items.map((item, index) => (
          <ExportItem key={`${item.kind}:${item.id}:${index}`} item={item} options={options} tr={tr} />
        ))}
      </div>
      <ExportFooter tr={tr} />
    </div>
  );
}
