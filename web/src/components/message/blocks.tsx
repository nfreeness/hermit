/**
 * Transcript row bodies that render one item on their own: tool, todo,
 * thinking, compaction, recap, plan, wrap-up, internal and user bubbles.
 */

import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { Block, Item } from '@hermit/protocol';
import { api, imageUrl } from '../../api';
import {
  CheckIcon,
  ChevronDown,
  ChevronRight,
  ChevronUpIcon,
  LoaderCircleIcon,
  PackageIcon,
  QuestionIcon,
  SparkIcon,
  XIcon,
} from '../Icons';
import { Markdown } from '../Markdown';
import type { SessionOpenHandler } from '../ui/SessionReference';
import { PromptReferenceText } from '../ui/PromptReferences';
import { useCommandCatalog } from '../../state/commandCatalog';
import { Tip } from '../ui/Tooltip';
import { ProcessIcon } from '../process/ProcessIcon';
import { useElapsed } from '../process/ProcessRow';
import { StatusTag } from '../ui/StatusTag';
import { CodeBlock } from '../ui/CodeBlock';
import { compactNumber } from '../../utils/compact-number';
import { headTailSlice, splitToolOmission, TOOL_BODY_FOLD_LINES } from '../../utils/tool-text';
import { languageFromPath } from '../../utils/highlight';
import { diffTotals, fileDiffLines, parseReadResult, type CodeLine } from '../../utils/tool-code';
import { thinkingSummary } from '../../utils/thinking';
import {
  toolCategory,
  toolExitCode,
  toolFilePath,
  toolInputText,
  toolPlainBody,
  toolRowLabel,
  toolTarget,
  toolVerb,
} from '../../utils/tools';
import { t } from '@lingui/core/macro';
import { toolRowKey, useRowDisclosure, useTurnViewStore } from '../../state/turnView';
import type { MessagePreviewHandlers, ThinkingBlockData } from './types';

/**
 * Body text of a tool call. Long output folds to its head and tail — the end is
 * where a failure explains itself — and the toggle sits where the middle was,
 * so it is visible without scrolling past the kept tail. A server-side cut is
 * final, so it reads as a notice with no toggle.
 */
function ToolText({ text, className, error = false }: { text: string; className: string; error?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const parts = splitToolOmission(text);
  const folded = parts.map((part) => headTailSlice(part, TOOL_BODY_FOLD_LINES, false));
  const hiddenTotal = folded.reduce((total, slice) => total + slice.hidden, 0);
  return (
    <div className={`${className}${error ? ' error-text' : ''}`}>
      {parts.map((part, index) => {
        const slice = expanded ? { head: part, tail: '', hidden: 0 } : folded[index];
        const hidden = slice.hidden;
        return (
          <Fragment key={index}>
            {index > 0 && <span className="tool-text-omitted">{t`中间内容未保留`}</span>}
            <pre className="tool-text-block">{slice.head}</pre>
            {slice.tail && (
              <button
                type="button"
                className="tool-text-more"
                aria-expanded={expanded}
                onClick={() => setExpanded(true)}
              >
                {t`展开 ${hidden} 行`}
              </button>
            )}
            {slice.tail && <pre className="tool-text-block">{slice.tail}</pre>}
          </Fragment>
        );
      })}
      {expanded && hiddenTotal > 0 && (
        <button type="button" className="tool-text-more" aria-expanded onClick={() => setExpanded(false)}>
          {t`收起`}
        </button>
      )}
    </div>
  );
}

/** Lines a read or diff body shows before folding, matching the reference UI's chat rows. */
const READ_FOLD_LINES = 8;
const DIFF_FOLD_LINES = 9;

/**
 * A read result as numbered code. The result keeps the file's own line numbers,
 * so the surface can print them; a result that is not mostly numbered lines is
 * not a file view and falls back to plain text.
 */
function ReadBody({ text, path, error }: { text: string; path: string | null; error?: boolean }) {
  const parts = splitToolOmission(text);
  const parsed: CodeLine[][] = [];
  for (const part of parts) {
    const rows = parseReadResult(part);
    if (!rows) return <ToolText text={text} className="tool-plain" error={error} />;
    parsed.push(rows);
  }
  const lang = languageFromPath(path);
  return (
    <div className={`tool-code${error ? ' error-text' : ''}`}>
      {parsed.map((rows, index) => (
        <Fragment key={index}>
          {index > 0 && <span className="tool-text-omitted">{t`中间内容未保留`}</span>}
          <CodeBlock lines={rows} lang={lang} maxLines={READ_FOLD_LINES} />
        </Fragment>
      ))}
    </div>
  );
}

function ToolBlock({
  block,
  waiting = false,
  live = false,
  onPreviewFile,
  onPreviewImage,
}: {
  block: Extract<Block, { kind: 'tool' }>;
  /**
   * The turn is held by an external writer blocked on this call. It has no
   * result yet, but it is not running either: it waits for the reader in the
   * terminal, so a spinner would be wrong.
   */
  waiting?: boolean;
  /** A Hermit run owns this turn, so its running rows may animate. */
  live?: boolean;
  onPreviewFile?: (path: string) => void;
  onPreviewImage?: (sources: string[], index: number, name?: string) => void;
}) {
  // Every call starts folded, image results included: a screenshot tool
  // finishing mid-stream must not push the rest of the process out of view.
  // The store keeps the reader's choice across a remount and tells the group
  // that this row is being read, so its body is not folded away with the run.
  const store = useTurnViewStore();
  const [open, setOpen] = useRowDisclosure(store, toolRowKey(block.id));
  const bodyId = useId();
  // The row is a title plus one target. The full call stays in the body; the
  // file tools keep the target's link, which is the only arg interaction.
  const title = toolVerb(block.name);
  const target = toolTarget(block.name, block.input);
  const label = toolRowLabel(block.name, block.input);
  const filePath = toolFilePath(block.name, block.input);
  const status = waiting ? 'waiting' : block.running ? 'running' : block.isError ? 'error' : 'done';
  const exitCode = block.isError ? toolExitCode(block.name, block.result) : null;
  // One sweep across the whole row: the gradient lives on the row and is
  // clipped to every text descendant, not on each fragment separately.
  const shimmer = live && block.running;
  const imageSources = (block.images ?? []).map((image) => imageUrl(image));
  // A result that is already readable content renders without the card; a call
  // that has not produced one yet keeps the card, which is where its input lives.
  const plainBody = toolPlainBody(block.name, block.result);
  // A file change reads as a diff of its own input, before and after it settles.
  const diffLines = fileDiffLines(block.name, block.input);
  // Totals ride the collapsed row too, so a change's size reads without opening
  // it. A failed call's diff is what it tried to do, not what landed.
  const totals = diffLines && !block.isError ? diffTotals(diffLines) : null;
  const name = label || title;
  const rowLabel = totals === null ? name : t`${name}，新增 ${totals.added} 行，删除 ${totals.removed} 行`;
  return (
    <div className={`tool-card tool-${status} ${open ? 'open' : ''}`}>
      <div
        className={`tool-head${shimmer ? ' row-shimmer' : ''}`}
        role="button"
        tabIndex={0}
        aria-expanded={open}
        aria-controls={bodyId}
        aria-label={rowLabel}
        onClick={() => setOpen(!open)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            setOpen(!open);
          }
        }}
      >
        <span className="tool-icon-slot" aria-hidden>
          <ProcessIcon kind={toolCategory(block.name)} />
        </span>
        <span className="tool-title">{title}</span>
        {target && <span className="tool-dot" aria-hidden />}
        <span className="tool-label-slot">
          {filePath && onPreviewFile ? (
            <Tip text={filePath} side="top" wide path>
              <button
                className="tool-label tool-file-link"
                aria-label={filePath}
                onClick={(event) => {
                  event.stopPropagation();
                  onPreviewFile(filePath);
                }}
              >
                <span>{target}</span>
              </button>
            </Tip>
          ) : target ? (
            <span className="tool-label">{target}</span>
          ) : null}
        </span>
        {totals && (
          <span className="tool-diff-stat" aria-hidden>
            <span className="tool-diff-add">+{totals.added}</span>{' '}
            <span className="tool-diff-del">-{totals.removed}</span>
          </span>
        )}
        {waiting ? (
          <span className="tool-state waiting" aria-label={t`等待确认`}>
            <QuestionIcon size={14} className="focus-waiting" />
          </span>
        ) : block.running && !live ? (
          // An external writer's snapshot only says the call has no result
          // yet; a spinner is the honest mark for that, not a token animation.
          <span className="tool-state running" aria-label={t`运行中`}>
            <LoaderCircleIcon size={14} className="focus-spinner" />
          </span>
        ) : block.isError ? (
          <StatusTag tone="danger" label={exitCode === null ? t`失败` : t`失败，退出码 ${exitCode}`}>
            {exitCode === null ? t`失败` : t`退出码 ${exitCode}`}
          </StatusTag>
        ) : null}
        <span className="tool-caret">{open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}</span>
      </div>
      {open && (
        <div className="tool-body" id={bodyId}>
          {imageSources.length > 0 && (
            <div className="tool-images">
              {imageSources.map((source, index) => (
                <button
                  key={`${source.slice(-24)}-${index}`}
                  className="tool-image"
                  onClick={() => onPreviewImage?.(imageSources, index, block.images?.[index]?.name)}
                  aria-label={t`预览工具返回的图片`}
                >
                  <img src={source} alt={block.images?.[index]?.name || t`工具图片`} loading="lazy" />
                </button>
              ))}
            </div>
          )}
          {block.name === 'Read' && block.result !== undefined ? (
            <ReadBody text={block.result} path={filePath} error={block.isError} />
          ) : diffLines ? (
            <div className={`tool-code${block.isError ? ' error-text' : ''}`}>
              <CodeBlock lines={diffLines} lang={languageFromPath(filePath)} maxLines={DIFF_FOLD_LINES} />
            </div>
          ) : plainBody ? (
            <ToolText text={block.result || t`（空）`} className="tool-plain" error={block.isError} />
          ) : (
            <div className="tool-body-card">
              <section className="tool-io">
                <span className="tool-io-label">{t`输入`}</span>
                <ToolText text={toolInputText(block.name, block.input)} className="tool-io-text" />
              </section>
              {block.result !== undefined && (
                <section className="tool-io">
                  <span className="tool-io-label">{t`输出`}</span>
                  <ToolText text={block.result || t`（空）`} className="tool-io-text" error={block.isError} />
                </section>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

interface Todo {
  content?: string;
  status?: string;
  activeForm?: string;
}

function TodoBlock({
  block,
  onPreviewFile,
  onPreviewImage,
}: {
  block: Extract<Block, { kind: 'tool' }>;
  onPreviewFile?: (path: string) => void;
  onPreviewImage?: (sources: string[], index: number, name?: string) => void;
}) {
  const input = (block.input ?? {}) as { todos?: Todo[] };
  const todos = Array.isArray(input.todos) ? input.todos : [];
  if (todos.length === 0)
    return <ToolBlock block={block} onPreviewFile={onPreviewFile} onPreviewImage={onPreviewImage} />;
  return (
    <div className="todo-card">
      <div className="todo-head">
        <ProcessIcon kind="plan" size={14} />
        <span>{t`任务清单`}</span>
        <span className="todo-count">
          {todos.filter((todo) => todo.status === 'completed').length}/{todos.length}
        </span>
      </div>
      <div className="todo-list">
        {todos.map((todo, index) => {
          const status = todo.status ?? 'pending';
          return (
            <div className={`todo-row todo-${status}`} key={`${index}:${todo.content ?? ''}`}>
              <span className="todo-check">
                {status === 'completed' ? (
                  <CheckIcon size={11} />
                ) : status === 'in_progress' ? (
                  <span className="spinner dark" />
                ) : (
                  <span className="todo-dot" />
                )}
              </span>
              <span className="todo-text">
                {status === 'in_progress' && todo.activeForm ? todo.activeForm : (todo.content ?? '')}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/**
 * One thinking block as a process row: a disclosure whose collapsed line is a
 * clock while the block runs and a plain-text preview once it has settled; the
 * body is the block's Markdown.
 *
 * `running` is only for the live tail of a Hermit run. External writers arrive
 * as complete transcript rows, so their blocks are always settled snapshots;
 * animating them as if tokens were still arriving would claim more than the
 * file watcher knows.
 */
export function ThinkingBlock({
  block,
  rowKey = null,
  running = false,
  showSettledPreview = true,
}: {
  block: ThinkingBlockData;
  /** Stable identity inside its turn, so the reader's disclosure survives a remount. */
  rowKey?: string | null;
  /** This block is still receiving tokens from a Hermit run. */
  running?: boolean;
  /**
   * A settled row previews its first line. The concise level keeps only the
   * title; a running row always shows its clock, because that is the only
   * thing about a half-written thought that stays true.
   */
  showSettledPreview?: boolean;
}) {
  const store = useTurnViewStore();
  const [open, setOpen] = useRowDisclosure(store, rowKey);
  const elapsed = useElapsed(block.startedAt, running);
  if (!block.text.trim()) return null;
  // A running block names its elapsed time, never its text: the first line is
  // the sentence being written, and the paragraph it belongs to changes as the
  // block streams. Opening the row replaces the line with the block's Markdown.
  const preview = running ? elapsed : thinkingSummary(block.text);
  const showPreview = !open && preview !== '' && (running || showSettledPreview);
  return (
    <div className="thinking-block">
      <button
        type="button"
        className={`thinking-head${open ? ' open' : ''}${running ? ' row-shimmer' : ''}`}
        onClick={() => setOpen(!open)}
        aria-expanded={open}
      >
        <span className="thinking-icon-slot" aria-hidden>
          <ProcessIcon kind="thinking" className="thinking-icon" />
        </span>
        <span className="thinking-title">{running ? t`正在思考` : t`思考`}</span>
        {showPreview && (
          <>
            <span className="thinking-dot" aria-hidden />
            <span className="thinking-summary">{preview}</span>
          </>
        )}
        <span className="thinking-toggle" aria-hidden>
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </span>
      </button>
      {open && (
        <div className="thinking-body">
          <Markdown streaming={running} text={block.text} />
        </div>
      )}
    </div>
  );
}

export function assistantText(item: Extract<Item, { kind: 'assistant' }>): string {
  return item.blocks
    .filter((block): block is Extract<Block, { kind: 'text' }> => block.kind === 'text')
    .map((block) => block.text)
    .join('\n\n')
    .trim();
}

export function CompactItem({ item }: { item: Extract<Item, { kind: 'compact' }> }) {
  const [open, setOpen] = useState(false);
  // Token counts and the arrow are data, not copy: compactNumber deliberately
  // keeps English units in every language, so only the unit around a bare
  // number goes through `t`.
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
    <div className={`compact-item ${open ? 'open' : ''}`}>
      <button
        className="compact-head"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={item.summary ? open : undefined}
        disabled={!item.summary}
      >
        <span className="compact-icon" aria-hidden>
          <PackageIcon size={14} />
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
        {item.summary && (
          <span className="compact-caret" aria-hidden>
            {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </span>
        )}
      </button>
      {open && item.summary && (
        <div className="compact-summary hm-scroll-auto">
          <Markdown copyBlocks text={item.summary} />
        </div>
      )}
    </div>
  );
}

export function RecapItem({ item }: { item: Extract<Item, { kind: 'recap' }> }) {
  return (
    <div className="note-card recap-item">
      <div className="recap-head">
        <SparkIcon size={14} />
        <span>{t`对话回顾`}</span>
      </div>
      <div className="recap-body">
        <Markdown copyBlocks text={item.text} />
      </div>
    </div>
  );
}

/**
 * The session-level plan as of this turn's end. Desktop's `update_plan` is
 * incremental and survives turns; the server folds it into one card per turn,
 * so this only renders the snapshot.
 */
export function PlanCard({
  item,
  className,
}: {
  item: Extract<Item, { kind: 'plan' }>;
  /** Extra card state, e.g. the live entrance mark. */
  className?: string;
}) {
  const total = item.plan.items.length;
  const done = item.plan.items.filter((entry) => entry.status === 'completed').length;
  return (
    <div className={`plan-card${className ? ` ${className}` : ''}`}>
      <div className="plan-head">
        <ProcessIcon kind="plan" />
        <span className="plan-title">{t`计划`}</span>
        {item.plan.scope && <span className="plan-scope">{item.plan.scope}</span>}
        {total > 0 && (
          <span className="plan-count">
            {done}/{total}
          </span>
        )}
      </div>
      <ol className="plan-items">
        {item.plan.items.map((entry, index) => (
          <li key={index} className={`plan-item ${entry.status}`}>
            <span className="plan-marker" aria-hidden>
              {entry.status === 'completed' && <CheckIcon size={11} />}
            </span>
            <span className="plan-text">{entry.content}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}

const DISMISSED_WRAPUPS_KEY = 'hermit.dismissed-wrapups';

function readDismissedWrapUps(): Set<string> {
  try {
    const raw = localStorage.getItem(DISMISSED_WRAPUPS_KEY);
    const value: unknown = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []);
  } catch {
    return new Set();
  }
}

function rememberDismissedWrapUp(id: string): void {
  try {
    const ids = [...readDismissedWrapUps(), id].slice(-200);
    localStorage.setItem(DISMISSED_WRAPUPS_KEY, JSON.stringify(ids));
  } catch {
    /* best effort */
  }
}

/**
 * Desktop's end-of-turn summary. `{label}` actions fill the composer and never
 * send on their own; an app `action` (commit, deploy…) has no Hermit
 * equivalent, so it renders disabled instead of as an empty button. When both
 * fields are present the app's own label wins, and Hermit has none — show the
 * action id, not the model-authored label.
 *
 * Once the turn has been answered — the user clicked an option, or sent any
 * follow-up — the options stay visible but stop accepting input, and the
 * option that was chosen keeps a mark. The card itself can be dismissed.
 */
export function WrapUpCard({
  item,
  onUsePrompt,
  followUpText,
}: {
  item: Extract<Item, { kind: 'wrap_up' }>;
  onUsePrompt?: (text: string) => void;
  /** The next user message after this turn, if one exists. */
  followUpText?: string | null;
}) {
  const [dismissed, setDismissed] = useState(() => readDismissedWrapUps().has(item.id));
  const [chosen, setChosen] = useState<string | null>(null);
  if (dismissed) return null;
  const answer = followUpText?.trim() ?? '';
  const answered = answer.length > 0 || chosen !== null;
  const labelOf = (action: NonNullable<typeof item.actions>[number]) =>
    action.action === undefined ? action.label : (action.label ?? action.action);
  const selected =
    chosen ?? (answer ? ((item.actions ?? []).map(labelOf).find((label) => label === answer) ?? null) : null);
  return (
    <div className="note-card wrapup-card">
      <div className="wrapup-head">
        <SparkIcon size={14} />
        <span>{t`小结`}</span>
        <Tip text={t`关闭小结`} side="top">
          <button
            type="button"
            className="btn-icon is-compact wrapup-dismiss"
            aria-label={t`关闭小结`}
            onClick={() => {
              rememberDismissedWrapUp(item.id);
              setDismissed(true);
            }}
          >
            <XIcon size={12} />
          </button>
        </Tip>
      </div>
      <div className="wrapup-body">
        <Markdown copyBlocks text={item.recap} />
      </div>
      {item.ask && <div className="wrapup-ask">{item.ask}</div>}
      {item.actions && item.actions.length > 0 && (
        <div className="wrapup-actions">
          {item.actions.map((action, index) =>
            action.action === undefined ? (
              <Tip
                key={index}
                text={answered ? t`这个问题已经回答` : onUsePrompt ? undefined : t`当前视图无法填入输入框`}
              >
                <button
                  type="button"
                  className={`btn btn-ghost small${selected === action.label ? ' selected' : ''}`}
                  disabled={answered || !onUsePrompt}
                  onClick={() => {
                    setChosen(action.label);
                    onUsePrompt?.(action.label);
                  }}
                >
                  {selected === action.label && <CheckIcon size={12} />}
                  {action.label}
                </button>
              </Tip>
            ) : (
              <Tip key={index} text={t`这个操作需要在桌面端的 Claude 应用中完成`}>
                <button
                  type="button"
                  className={`btn btn-ghost small${selected === labelOf(action) ? ' selected' : ''}`}
                  disabled
                >
                  {selected === labelOf(action) && <CheckIcon size={12} />}
                  {action.action}
                </button>
              </Tip>
            ),
          )}
        </div>
      )}
    </div>
  );
}

/**
 * A transcript row Claude Code wrote for itself. It is not conversation, so it
 * renders as one grey line; the raw JSON is one click away for auditing.
 * Only visible when the reader turns internal events on. The raw row is read
 * from the transcript when the disclosure opens, not shipped with the detail.
 */
export function InternalItem({
  item,
  sessionId = null,
}: {
  item: Extract<Item, { kind: 'internal' }>;
  /** The session whose transcript holds the raw row. */
  sessionId?: string | null;
}) {
  const [open, setOpen] = useState(false);
  const [raw, setRaw] = useState<string | null>(item.raw ?? null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  // A subagent transcript arrives with its raw rows; a main session's rows
  // carry a line number instead and are read on demand.
  useEffect(() => {
    if (item.raw !== undefined) {
      setRaw(item.raw);
      setFailed(false);
    }
  }, [item.raw]);
  const line = item.line;
  const fetchable = raw === null && line !== undefined && sessionId !== null;
  const expandable = raw !== null || fetchable;
  const toggle = () => {
    if (!expandable) return;
    const next = !open;
    setOpen(next);
    if (!next || raw !== null || line === undefined || sessionId === null || loading) return;
    setLoading(true);
    setFailed(false);
    void api
      .internalRaw(sessionId, line)
      .then((value) => setRaw(value.raw))
      .catch(() => setFailed(true))
      .finally(() => setLoading(false));
  };
  return (
    <div className={`internal-event ${open ? 'open' : ''}`}>
      <button
        type="button"
        className="internal-head"
        onClick={toggle}
        aria-expanded={expandable ? open : undefined}
        disabled={!expandable}
      >
        <span className="internal-type">{item.type}</span>
        <span className="internal-text">{item.text}</span>
      </button>
      {open && loading && <div className="internal-raw-hint">{t`读取原始记录…`}</div>}
      {open && failed && <div className="internal-raw-hint">{t`无法读取原始记录`}</div>}
      {open && raw && <pre className="internal-raw">{raw}</pre>}
    </div>
  );
}

/** Sent user messages taller than this start collapsed; keep in sync with CSS. */
const USER_BUBBLE_MAX_HEIGHT = 400;

/** Long user text defaults to a 400px-high bubble with an inline toggle. */
export function UserBubble({ text, onOpenSession }: { text: string; onOpenSession?: SessionOpenHandler }) {
  const commands = useCommandCatalog();
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  const contentRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const element = contentRef.current;
    if (!element) return;
    const update = () => {
      setOverflowing(element.scrollHeight > USER_BUBBLE_MAX_HEIGHT + 1);
    };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [text]);

  return (
    <div className="bubble user-bubble">
      <div
        ref={contentRef}
        className={`user-bubble-content ${expanded ? 'expanded' : 'collapsed'}${
          overflowing && !expanded ? ' is-clipped' : ''
        }`}
      >
        <PromptReferenceText text={text} onOpen={onOpenSession} commands={commands} />
      </div>
      {overflowing && (
        <button
          type="button"
          className="bubble-more"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          <span>{expanded ? t`收起` : t`显示更多`}</span>
          {expanded ? <ChevronUpIcon size={14} /> : <ChevronDown size={14} />}
        </button>
      )}
    </div>
  );
}

/**
 * A peer message body: same bubble geometry and collapse behavior as a user
 * prompt, rendered as Markdown because its sender is another agent and does
 * not type plain text.
 */
export function AgentMessageBubble({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);
  const contentRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const element = contentRef.current;
    if (!element) return;
    const update = () => {
      setOverflowing(element.scrollHeight > USER_BUBBLE_MAX_HEIGHT + 1);
    };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [text]);

  return (
    <div className="bubble agent-message-bubble">
      <div
        ref={contentRef}
        className={`agent-message-content ${expanded ? 'expanded' : 'collapsed'}${
          overflowing && !expanded ? ' is-clipped' : ''
        }`}
      >
        <Markdown copyBlocks text={text} />
      </div>
      {overflowing && (
        <button
          type="button"
          className="bubble-more"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          <span>{expanded ? t`收起` : t`显示更多`}</span>
          {expanded ? <ChevronUpIcon size={14} /> : <ChevronDown size={14} />}
        </button>
      )}
    </div>
  );
}

/** One assistant content block, without any message chrome around it. */
export function AssistantBlock({
  block,
  waiting = false,
  live = false,
  onPreviewFile,
  onPreviewImage,
}: {
  block: Block;
  /** This call is the one an external writer is blocked on. */
  waiting?: boolean;
  /** A Hermit run owns this turn, so its running rows may animate. */
  live?: boolean;
} & MessagePreviewHandlers) {
  if (block.kind === 'text') {
    return block.text ? <Markdown copyBlocks text={block.text} /> : null;
  }
  if (block.kind === 'thinking') {
    return <ThinkingBlock block={block} />;
  }
  if (block.name === 'AskUserQuestion') return null;
  if (block.name === 'TodoWrite') {
    return <TodoBlock block={block} onPreviewFile={onPreviewFile} onPreviewImage={onPreviewImage} />;
  }
  return (
    <ToolBlock
      block={block}
      waiting={waiting}
      live={live}
      onPreviewFile={onPreviewFile}
      onPreviewImage={onPreviewImage}
    />
  );
}
