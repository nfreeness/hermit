import { Fragment } from 'react';
import type { Block, Item, SessionDetail } from '@hermit/protocol';
import { Markdown } from '../components/Markdown';
import { SessionReferenceText } from '../components/ui/SessionReference';
import { ProcessIcon } from '../components/process/ProcessIcon';
import { StatusTag } from '../components/ui/StatusTag';
import { CodeBlock } from '../components/ui/CodeBlock';
import { questionReply } from '../utils/questionReply';
import { compactNumber } from '../utils/compact-number';
import {
  toolCategory,
  toolExitCode,
  toolFilePath,
  toolInputText,
  toolPlainBody,
  toolTarget,
  toolVerb,
} from '../utils/tools';
import { splitToolOmission } from '../utils/tool-text';
import { languageFromPath } from '../utils/highlight';
import { diffTotals, fileDiffLines, parseReadResult, type CodeLine } from '../utils/tool-code';
import { thinkingSummary } from '../utils/thinking';
import { formatExportTime, absoluteAssetUrl } from './format';
import { t } from '@lingui/core/macro';

/** Original attachment URL → `data:` URL, filled in by the HTML exporter. */
export type ExportImageMap = ReadonlyMap<string, string>;

function imageSource(url: string, images: ExportImageMap): string {
  // An attachment that failed to inline still points at the server instead of
  // a `file:///api/...` path that cannot exist next to the exported document.
  return images.get(url) ?? absoluteAssetUrl(url);
}

/**
 * Transcript text in a static export. Nothing folds here — a document should
 * read in full — but the server's truncation mark still becomes a notice.
 */
function ExportToolText({ text, className }: { text: string; className: string }) {
  const parts = splitToolOmission(text);
  return (
    <div className={className}>
      {parts.map((part, index) => (
        <Fragment key={index}>
          {index > 0 && <span className="tool-text-omitted">{t`中间内容未保留`}</span>}
          <pre className="tool-text-block">{part}</pre>
        </Fragment>
      ))}
    </div>
  );
}

/**
 * A read result in a static export: numbered and highlighted like the live row,
 * but never folded — a document reads in full.
 */
function ExportReadBody({ text, path, error }: { text: string; path: string | null; error?: boolean }) {
  const parts = splitToolOmission(text);
  const parsed: CodeLine[][] = [];
  for (const part of parts) {
    const rows = parseReadResult(part);
    if (!rows) return <ExportToolText text={text} className={`tool-plain${error ? ' error-text' : ''}`} />;
    parsed.push(rows);
  }
  const lang = languageFromPath(path);
  return (
    <div className={`tool-code${error ? ' error-text' : ''}`}>
      {parsed.map((rows, index) => (
        <Fragment key={index}>
          {index > 0 && <span className="tool-text-omitted">{t`中间内容未保留`}</span>}
          <CodeBlock lines={rows} lang={lang} />
        </Fragment>
      ))}
    </div>
  );
}

function ExportTool({ block, images }: { block: Extract<Block, { kind: 'tool' }>; images: ExportImageMap }) {
  const status = block.running ? 'running' : block.isError ? 'error' : 'done';
  const title = toolVerb(block.name);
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
          <ProcessIcon kind={toolCategory(block.name)} />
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
          <StatusTag tone="danger" label={exitCode === null ? t`失败` : t`失败，退出码 ${exitCode}`}>
            {exitCode === null ? t`失败` : t`退出码 ${exitCode}`}
          </StatusTag>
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
                <img src={imageSource(image.url, images)} alt={image.name || t`工具图片`} loading="lazy" />
              </div>
            ))}
          </div>
        )}
        {block.name === 'Read' && block.result !== undefined ? (
          <ExportReadBody text={block.result} path={filePath} error={block.isError} />
        ) : diffLines ? (
          <div className={`tool-code${block.isError ? ' error-text' : ''}`}>
            <CodeBlock lines={diffLines} lang={languageFromPath(filePath)} />
          </div>
        ) : plainBody ? (
          <ExportToolText
            text={block.result || t`（空）`}
            className={`tool-plain${block.isError ? ' error-text' : ''}`}
          />
        ) : (
          <div className="tool-body-card">
            <section className="tool-io">
              <span className="tool-io-label">{t`输入`}</span>
              <ExportToolText text={toolInputText(block.name, block.input)} className="tool-io-text" />
            </section>
            {block.result !== undefined && (
              <section className="tool-io">
                <span className="tool-io-label">{t`输出`}</span>
                <ExportToolText
                  text={block.result || t`（空）`}
                  className={`tool-io-text${block.isError ? ' error-text' : ''}`}
                />
              </section>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function ExportThinking({ block }: { block: Extract<Block, { kind: 'thinking' }> }) {
  const summary = thinkingSummary(block.text);
  return (
    <div className="thinking-block" data-export-thinking>
      <button type="button" className="thinking-head" aria-expanded="false">
        <span className="thinking-icon-slot" aria-hidden>
          <ProcessIcon kind="thinking" className="thinking-icon" />
        </span>
        <span className="thinking-title">{t`思考`}</span>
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
        <Markdown text={block.text.trim() ? block.text : t`（无内容）`} />
      </div>
    </div>
  );
}

function ExportCompact({ item }: { item: Extract<Item, { kind: 'compact' }> }) {
  const parts = [item.trigger === 'auto' ? t`自动压缩` : t`手动压缩`];
  if (item.preTokens !== undefined && item.postTokens !== undefined) {
    parts.push(`${compactNumber(item.preTokens)}→${compactNumber(item.postTokens)}`);
  } else if (item.preTokens !== undefined) {
    parts.push(compactNumber(item.preTokens));
  }
  if (item.durationMs !== undefined && item.durationMs > 0) {
    parts.push(t`${(item.durationMs / 1000).toFixed(1)}秒`);
  }
  return (
    <div className="compact-item" data-export-compact>
      <button type="button" className="compact-head" aria-expanded="false" disabled={!item.summary}>
        <span className="compact-chevron" aria-hidden>
          ›
        </span>
        <span className="compact-title">{t`上下文已压缩`}</span>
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
          <Markdown text={item.summary} />
        </div>
      )}
    </div>
  );
}

function ExportRecap({ item }: { item: Extract<Item, { kind: 'recap' }> }) {
  return (
    <div className="note-card recap-item">
      <div className="recap-head">
        <span aria-hidden>✦</span>
        <span>{t`对话回顾`}</span>
      </div>
      <div className="recap-body">
        <Markdown text={item.text} />
      </div>
    </div>
  );
}

function ExportPlan({ item }: { item: Extract<Item, { kind: 'plan' }> }) {
  return (
    <div className="plan-card">
      <div className="plan-head">
        <ProcessIcon kind="plan" />
        <span className="plan-title">{t`计划`}</span>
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

function ExportWrapUp({ item }: { item: Extract<Item, { kind: 'wrap_up' }> }) {
  return (
    <div className="note-card wrapup-card">
      <div className="wrapup-head">
        <span aria-hidden>✦</span>
        <span>{t`小结`}</span>
      </div>
      <div className="wrapup-body">
        <Markdown text={item.recap} />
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

function ExportQuestion({ item }: { item: Extract<Item, { kind: 'question' }> }) {
  // A notes-only answer is still a response; only a wholly ignored prompt is
  // left out of the export.
  const reply = questionReply(item, false);
  if (reply.state === 'unanswered') return null;
  return (
    <div className="message message-assistant">
      <div className="question-history">
        {reply.pairs.map((pair, index) => (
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
                  {item.rejected ? t`已取消提问` : item.skipped ? t`已跳过` : pair.notes ? t`未选择选项` : t`未回答`}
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

function ExportUser({ item, images }: { item: Extract<Item, { kind: 'user' }>; images: ExportImageMap }) {
  const time = formatExportTime(item.timestamp);
  return (
    <div className="message message-user">
      <div className="user-stack">
        {item.images && item.images.length > 0 && (
          <div className="user-images">
            {item.images.map((image, index) => (
              <div className="user-image" key={`${image.url}:${index}`}>
                <img src={imageSource(image.url, images)} alt={image.name || t`附加图片`} loading="lazy" />
              </div>
            ))}
          </div>
        )}
        {item.text && (
          <div className="bubble user-bubble">
            <div className="user-bubble-content collapsed">
              <SessionReferenceText text={item.text} />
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

function ExportAssistant({ item, images }: { item: Extract<Item, { kind: 'assistant' }>; images: ExportImageMap }) {
  const time = formatExportTime(item.timestamp);
  return (
    <div className="message message-assistant">
      <div className="assistant-body">
        {item.blocks.map((block, index) => {
          if (block.kind === 'text') {
            return block.text ? <Markdown key={index} text={block.text} /> : null;
          }
          if (block.kind === 'thinking') {
            return <ExportThinking key={index} block={block} />;
          }
          if (block.name === 'AskUserQuestion') return null;
          return <ExportTool key={`${block.id}:${index}`} block={block} images={images} />;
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

function ExportItem({ item, images }: { item: Item; images: ExportImageMap }) {
  switch (item.kind) {
    case 'user':
      return <ExportUser item={item} images={images} />;
    case 'assistant':
      return <ExportAssistant item={item} images={images} />;
    case 'question':
      return <ExportQuestion item={item} />;
    case 'compact':
      return <ExportCompact item={item} />;
    case 'recap':
      return <ExportRecap item={item} />;
    case 'plan':
      return <ExportPlan item={item} />;
    case 'wrap_up':
      return <ExportWrapUp item={item} />;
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

/**
 * Static transcript used only by the HTML exporter. It mirrors the classes the
 * live transcript uses so the exported file inherits the app's own CSS.
 */
export function SessionExportDocument({ detail, images }: { detail: SessionDetail; images: ExportImageMap }) {
  const { summary } = detail;
  const exportedAt = formatExportTime(new Date().toISOString());
  return (
    <div className="export-root">
      <header className="export-header">
        <h1 className="export-title">{summary.title || t`未命名会话`}</h1>
        <div className="export-meta">
          <span>
            {t`项目：`}
            {summary.projectPath}
          </span>
          <span>
            {t`模型：`}
            {summary.model || t`未知`}
          </span>
          <span>
            {t`会话：`}
            {summary.id}
          </span>
          <span>
            {t`时间：`}
            {formatExportTime(summary.createdAt) || t`未知`} — {formatExportTime(summary.updatedAt) || t`未知`}
          </span>
          <span>
            {t`导出：Hermit ·`} {exportedAt}
          </span>
        </div>
      </header>
      <div className="message-list">
        {detail.items.map((item, index) => (
          <ExportItem key={`${item.kind}:${item.id}:${index}`} item={item} images={images} />
        ))}
      </div>
      <footer className="export-footer">
        {t`由 Hermit 导出。工具输出可能已截断。图片优先内联，未能读取的附件会保留服务器地址。`}
      </footer>
    </div>
  );
}
