import { Fragment, memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  AgentBackend,
  AgentBackendInfo,
  AssistantPhase,
  Block,
  FoldedReplies,
  ImageRef,
  Item,
  RunStage,
  TimelineDetail,
  TurnChanges,
  TurnFileDiff,
} from '@hermit/protocol';
import { imageUrl } from '../api';
import { supportsFeature } from '../utils/backend';
import { copyTextToClipboard } from '../utils/clipboard';
import { sessionReferencePlainText } from '@hermit/protocol/session-reference';
import {
  CheckIcon,
  ChevronDown,
  ChevronRight,
  CopyIcon,
  DownloadIcon,
  PencilIcon,
  QuestionIcon,
  SplitIcon,
  XIcon,
} from './Icons';
import { Markdown } from './Markdown';
import { Tip } from './ui/Tooltip';
import { TipGroup, TipItem } from './ui/TooltipGroup';
import { Notice } from './ui/Notice';
import { awaitsModelResponse, toolRowLabel } from '../utils/tools';
import { processKindOfActivity, type TurnActivity } from '../utils/activity';
import { formatMessageTime } from '../utils/time';
import { useServerClock } from '../state/serverClock';
import { waitingState } from '../state/runs';
import {
  closingAnswerKey,
  defaultGroupBodyOpen,
  defaultTurnOpen,
  foldableGroup,
  groupBodyOpen,
  turnPresentation,
} from '../state/turnFold';
import {
  TurnViewContext,
  createTurnViewStore,
  questionItemKey,
  questionRowKey,
  thinkingRowKey,
  toolRowKey,
  turnViewKeys,
  useTurnViewStore,
  type BodyPosition,
} from '../state/turnView';
import { formatWorked, sameTurnParts, turnHeaderStatus, type FrozenTurn, type TurnHeaderStatus } from '../utils/turns';
import { liveFeedFor, stepLiveEnter, type LiveEnterGroup, type LiveEnterState } from '../utils/liveEnter';
import {
  liveProcessGroupIndex,
  processGroupLive,
  summarizeProcess,
  type ExternalLiveState,
  type ProcessEntry,
  type ProcessSummary,
} from '../utils/processActivity';
import { ActivityRow } from './process/ActivityRow';
import { ProcessIcon } from './process/ProcessIcon';
import { QuestionRow } from './process/QuestionRow';
import { SwappingText } from './process/SwappingText';
import { questionReply } from '../utils/questionReply';
import { t } from '@lingui/core/macro';
import { useLingui } from '@lingui/react';
import type { ServerErrorCode } from '@hermit/protocol';
import type { SessionOpenHandler } from './ui/SessionReference';
import { useLocale } from '../i18n/LocaleProvider';
import { errorText } from '../i18n/server-errors';
import { distanceFromBottom, selectionTouches, viewportMetrics } from '../utils/scrollFollow';

import type { AssistantItem, MessagePreviewHandlers, ThinkingBlockData, ToolBlockData } from './message/types';
import {
  AgentMessageBubble,
  AssistantBlock,
  CompactItem,
  InternalItem,
  PlanCard,
  RecapItem,
  ThinkingBlock,
  UserBubble,
  WrapUpCard,
  assistantText,
} from './message/blocks';
import { TurnChangesCard } from './message/changes';

/** Nearest ancestor that scrolls the transcript, for in-place layout changes. */
function scrollParent(node: HTMLElement | null): HTMLElement | null {
  let element = node?.parentElement ?? null;
  while (element) {
    const overflow = getComputedStyle(element).overflowY;
    if (overflow === 'auto' || overflow === 'scroll') return element;
    element = element.parentElement;
  }
  return null;
}

/** One live-row entrance; short enough to read as the row arriving, not a transition. */
const LIVE_ENTER_MS = 140;
/** The header's running content fades out while the digest fades in, in place. */
const HEADER_HANDOFF_MS = 150;

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

type RunningHeaderKind = Exclude<TurnHeaderStatus['kind'], 'digest'>;

/** What the running header layer showed when the turn ended, kept for its exit. */
interface RunningHeaderSnapshot {
  externalWaiting: boolean;
  kind: RunningHeaderKind;
  label: string;
  text: string;
  workedText: string;
  activeSource?: string;
}

function runningHeaderSnapshot(
  header: TurnHeaderStatus,
  externalWaiting: boolean,
  activeSource?: string,
): RunningHeaderSnapshot | null {
  if (header.kind === 'digest') return null;
  if (header.kind === 'frozen-waiting') {
    return {
      externalWaiting,
      kind: header.kind,
      label: header.label,
      text: '',
      workedText: header.workedText,
      activeSource,
    };
  }
  if (header.kind === 'frozen-cancelled') {
    return {
      externalWaiting,
      kind: header.kind,
      label: '',
      text: header.text,
      workedText: '',
      activeSource,
    };
  }
  return {
    externalWaiting,
    kind: header.kind,
    label: header.label,
    text: '',
    workedText: '',
    activeSource,
  };
}

function runningLayerClass(extra = ''): string {
  return `turn-head-layer turn-running-layer${extra ? ` ${extra}` : ''}`;
}

/**
 * Rows are pure: the transcript item and the preview/edit callbacks are stable
 * across unrelated renders, so a row that did not change does not re-render
 * while the user types or a toast appears.
 */
export const MessageItem = memo(function MessageItem({
  item,
  onPreviewImage,
  onPreviewFile,
  onEditResend,
  onUsePrompt,
  backends = null,
  backend = null,
  hideMeta = false,
  revealed = false,
  followUpText,
  pendingQuestionId = null,
  sessionId = null,
  onOpenSession,
}: {
  item: Item;
  onEditResend?: (item: Extract<Item, { kind: 'user' }>, text: string, images: ImageRef[]) => void;
  /** Fill the composer without sending; used by wrap-up `{label}` actions. */
  onUsePrompt?: (text: string) => void;
  /** The runtimes this server declared; edit-resend follows its capability. */
  backends?: readonly AgentBackendInfo[] | null;
  /** The runtime that owns the session this row is in. */
  backend?: AgentBackend | null;
  /** Open a conversation named by a session mention in this message. */
  onOpenSession?: SessionOpenHandler;
  /** The next user message; a wrap-up uses it to lock its options. */
  followUpText?: string | null;
  /** Process rows inside a work group: no timestamp or action footer. */
  hideMeta?: boolean;
  /** Touch screens open the footer with a tap; see `.revealed` in workspace.css. */
  revealed?: boolean;
  /** The question an external CLI is blocked on, if it is this row. */
  pendingQuestionId?: string | null;
  /** The session whose transcript holds a bookkeeping row's raw JSON. */
  sessionId?: string | null;
} & MessagePreviewHandlers) {
  useLocale();
  // Subscribe to the server clock: when a reconnect delivers a new zone, every
  // visible timestamp re-renders against it.
  useServerClock();
  const [copied, setCopied] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  // The edited prompt keeps its images unless the user removes them; the
  // textarea alone would silently drop them from the resend.
  const [draftImages, setDraftImages] = useState<ImageRef[]>([]);
  const editRef = useRef<HTMLTextAreaElement>(null);
  const time = formatMessageTime(item.timestamp);
  // Editing a message re-runs it as a new branch. A runtime that does not
  // declare `editResend` rejects the request, so the entry must not appear;
  // an unknown list keeps the Claude Code baseline.
  const canEditResend = Boolean(onEditResend) && supportsFeature(backends, backend, 'editResend');

  // Autofocus with the caret at the end, and grow the textarea to fit its
  // content; the CSS max-height caps it and hands overflow to scrolling.
  useLayoutEffect(() => {
    const node = editRef.current;
    if (!editing || !node) return;
    node.focus();
    node.setSelectionRange(node.value.length, node.value.length);
  }, [editing]);

  useLayoutEffect(() => {
    const node = editRef.current;
    if (!editing || !node) return;
    node.style.height = 'auto';
    node.style.height = `${node.scrollHeight}px`;
  }, [draft, editing]);

  if (item.kind === 'question') {
    return <QuestionRow item={item} pending={item.id === pendingQuestionId} />;
  }

  if (item.kind === 'user') {
    if (editing) {
      const canSend = Boolean(item.parentId ?? item.editTurnId) && draft.trim().length > 0;
      const send = () => {
        if (!canSend) return;
        onEditResend?.(item, draft.trim(), draftImages);
        setEditing(false);
      };
      return (
        <div className="message message-user">
          <div className="user-edit">
            {draftImages.length > 0 && (
              <div className="attachment-strip">
                {draftImages.map((image, index) => {
                  const sources = draftImages.map((entry) => imageUrl(entry));
                  return (
                    <div className="image-chip" key={`${image.id}:${index}`}>
                      <button
                        className="image-preview-btn"
                        onClick={() => onPreviewImage?.(sources, index, image.name)}
                        aria-label={image.name || t`预览图片`}
                      >
                        <img src={imageUrl(image)} alt={image.name || t`图片 ${index + 1}`} />
                      </button>
                      <button
                        className="image-remove"
                        onClick={() => setDraftImages(draftImages.filter((_, keep) => keep !== index))}
                        aria-label={t`移除图片`}
                      >
                        <XIcon size={11} />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
            <textarea
              ref={editRef}
              value={draft}
              spellCheck={false}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault();
                  setEditing(false);
                  return;
                }
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  send();
                }
              }}
              aria-label={t`编辑消息`}
            />
            <div className="user-edit-actions">
              <button type="button" className="user-edit-btn secondary" onClick={() => setEditing(false)}>
                {t`取消`}
              </button>
              <button type="button" className="user-edit-btn cta" disabled={!canSend} onClick={send}>
                {t`发送`}
              </button>
            </div>
          </div>
        </div>
      );
    }
    return (
      <div
        className={`message message-user${revealed ? ' revealed' : ''}`}
        data-message-id={hideMeta ? undefined : item.id}
      >
        <div className="user-stack">
          {item.images && item.images.length > 0 && (
            <div className="user-images">
              {item.images.map((image, index) => {
                const sources = (item.images ?? []).map((entry) => imageUrl(entry));
                return (
                  <Tip key={`${image.id}:${index}`} text={image.name || t`查看图片`} wide>
                    <button
                      className="user-image"
                      onClick={() => onPreviewImage?.(sources, index, image.name || t`附加图片`)}
                    >
                      <img src={imageUrl(image)} alt={image.name || t`附加图片`} loading="lazy" />
                    </button>
                  </Tip>
                );
              })}
            </div>
          )}
          {item.text && <UserBubble text={item.text} onOpenSession={onOpenSession} />}
          {!hideMeta && (time || item.text || canEditResend) && (
            <div className="message-footer">
              {time && (
                <time className="message-time" dateTime={item.timestamp ?? undefined}>
                  {time}
                </time>
              )}
              {/* One bubble for the footer's actions: moving from 复制 to 编辑
                  slides the same tip instead of popping a second one. */}
              <TipGroup>
                {item.text && (
                  <TipItem text={copied ? t`已复制` : t`复制`} side="top">
                    <button
                      className="message-action"
                      aria-label={t`复制`}
                      onClick={() => {
                        void copyTextToClipboard(sessionReferencePlainText(item.text)).then((ok) => {
                          if (!ok) return;
                          setCopied(true);
                          window.setTimeout(() => setCopied(false), 1500);
                        });
                      }}
                    >
                      {copied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
                    </button>
                  </TipItem>
                )}
                {canEditResend && (
                  <TipItem text={t`编辑`} side="top">
                    <button
                      className="message-action"
                      aria-label={t`编辑`}
                      disabled={!item.parentId && !item.editTurnId}
                      onClick={() => {
                        setDraft(item.text);
                        setDraftImages(item.images ?? []);
                        setEditing(true);
                      }}
                    >
                      <PencilIcon size={14} />
                    </button>
                  </TipItem>
                )}
              </TipGroup>
            </div>
          )}
        </div>
      </div>
    );
  }

  if (item.kind === 'agent_message') {
    const senderName = item.fromName.trim() || t`未知来源`;
    const senderDetail = [
      item.fromAddress ? t`来源 ${item.fromAddress}` : null,
      item.fromMode ? t`发送者权限 ${item.fromMode}` : null,
    ]
      .filter((value): value is string => Boolean(value))
      .join(' · ');
    return (
      <div
        className={`message message-agent-message${revealed ? ' revealed' : ''}`}
        data-message-id={hideMeta ? undefined : item.id}
      >
        <div className="agent-message-stack">
          <Tip text={senderDetail} side="top" wide disabled={!senderDetail}>
            <div className="agent-message-head">
              <DownloadIcon size={14} aria-hidden />
              <span className="agent-message-source">
                {item.source === 'subagent' ? t`来自子代理` : t`来自其他会话`}
              </span>
              <span className="agent-message-dot" aria-hidden>
                ·
              </span>
              <span className="agent-message-name">{senderName}</span>
            </div>
          </Tip>
          {item.text && <AgentMessageBubble text={item.text} />}
          {!hideMeta && (time || item.text || canEditResend) && (
            <div className="message-footer">
              {time && (
                <time className="message-time" dateTime={item.timestamp ?? undefined}>
                  {time}
                </time>
              )}
              <TipGroup>
                {item.text && (
                  <TipItem text={copied ? t`已复制` : t`复制`} side="top">
                    <button
                      className="message-action"
                      aria-label={t`复制`}
                      onClick={() => {
                        void copyTextToClipboard(item.text).then((ok) => {
                          if (!ok) return;
                          setCopied(true);
                          window.setTimeout(() => setCopied(false), 1500);
                        });
                      }}
                    >
                      {copied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
                    </button>
                  </TipItem>
                )}
                {canEditResend && (
                  <TipItem text={t`编辑`} side="top">
                    <button className="message-action" aria-label={t`编辑`} disabled>
                      <PencilIcon size={14} />
                    </button>
                  </TipItem>
                )}
              </TipGroup>
            </div>
          )}
        </div>
      </div>
    );
  }

  if (item.kind === 'notice') {
    return (
      <Notice
        live={false}
        tone={
          item.level === 'error'
            ? 'danger'
            : item.level === 'warning'
              ? 'warning'
              : item.level === 'success'
                ? 'success'
                : 'neutral'
        }
      >
        {item.code ? errorText(item.code, item.text, item.detail) : item.text}
      </Notice>
    );
  }

  if (item.kind === 'compact') return <CompactItem item={item} />;
  if (item.kind === 'recap') return <RecapItem item={item} />;
  if (item.kind === 'plan') return <PlanCard item={item} />;
  if (item.kind === 'wrap_up') {
    return <WrapUpCard item={item} onUsePrompt={onUsePrompt} followUpText={followUpText} />;
  }
  if (item.kind === 'internal') {
    // Bookkeeping ids are not session-scoped (`internal-row-0`), and switching
    // conversations can reuse the same subtree. Key by the row's identity so a
    // fetched raw copy never crosses into another session.
    return (
      <InternalItem key={`${sessionId ?? ''}:${item.id}:${item.line ?? 'raw'}`} item={item} sessionId={sessionId} />
    );
  }

  const copyText = assistantText(item);
  return (
    <div
      className={`message message-assistant${revealed ? ' revealed' : ''}`}
      data-message-id={hideMeta ? undefined : item.id}
    >
      <div className="assistant-body">
        {item.blocks.map((block, index) => (
          <AssistantBlock
            key={block.kind === 'tool' ? block.id + index : index}
            block={block}
            onPreviewFile={onPreviewFile}
            onPreviewImage={onPreviewImage}
          />
        ))}
        {!hideMeta && (copyText || time) && (
          <div className="message-footer">
            {copyText && (
              <Tip text={copied ? t`已复制` : t`复制`} side="top">
                <button
                  className="message-action"
                  aria-label={t`复制`}
                  onClick={() => {
                    void copyTextToClipboard(copyText).then((ok) => {
                      if (!ok) return;
                      setCopied(true);
                      window.setTimeout(() => setCopied(false), 1500);
                    });
                  }}
                >
                  {copied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
                </button>
              </Tip>
            )}
            {time && (
              <time className="message-time" dateTime={item.timestamp ?? undefined}>
                {time}
              </time>
            )}
          </div>
        )}
      </div>
    </div>
  );
});

type FocusPart = { kind: 'items'; items: AssistantItem[] } | { kind: 'divider'; item: Item };

type TextNode = { key: string; text: string; phase?: AssistantPhase };

/**
 * A turn in transcript order: prose, every tool call, and thinking as their
 * own rows. Claude Code names each call (`查看通知解析逻辑`) instead of folding
 * a whole stretch of work into `运行 43 条命令`, so the process keeps its
 * rhythm: a paragraph, a few calls, the next paragraph.
 */
type TimelineNode =
  | { kind: 'text'; key: string; text: TextNode; phase?: AssistantPhase; at: number | null }
  | {
      kind: 'thinking';
      key: string;
      blocks: ThinkingBlockData[];
      at: number | null;
    }
  | { kind: 'tool'; key: string; block: ToolBlockData; at: number | null }
  | {
      kind: 'activity';
      key: string;
      block: ToolBlockData;
      activity: TurnActivity;
      at: number | null;
    }
  | {
      kind: 'question';
      key: string;
      item: Extract<Item, { kind: 'question' }>;
      at: number | null;
    }
  | { kind: 'divider'; key: string; item: Item; at: number | null };

function buildTimeline(
  parts: FocusPart[],
  activities?: Map<string, TurnActivity>,
  pendingQuestionId: string | null = null,
): TimelineNode[] {
  const out: TimelineNode[] = [];
  for (const part of parts) {
    if (part.kind === 'divider') {
      // The wrap-up is the turn's closing card, not a step in its timeline; it
      // renders at the bottom of the message.
      if (part.item.kind === 'wrap_up') continue;
      // An answered question is one step of the work, so it joins the run
      // instead of splitting it. An interrupted call with no result and no
      // writer waiting is not history and renders nothing.
      if (part.item.kind === 'question') {
        const reply = questionReply(part.item, part.item.id === pendingQuestionId);
        if (reply.state === 'unanswered') continue;
        out.push({
          kind: 'question',
          key: `q:${part.item.id}`,
          item: part.item,
          at: part.item.timestamp ? Date.parse(part.item.timestamp) : null,
        });
        continue;
      }
      out.push({
        kind: 'divider',
        key: `d:${part.item.id}`,
        item: part.item,
        at: part.item.timestamp ? Date.parse(part.item.timestamp) : null,
      });
      continue;
    }
    // Adjacent text is one paragraph; adjacent thinking is one excerpt. A tool
    // call always breaks both, so every call keeps its own row.
    let text: TextNode | null = null;
    let textAt: number | null = null;
    let thinking: {
      block: Extract<Block, { kind: 'thinking' }>;
      key: string;
      at: number | null;
    }[] = [];
    const flushText = () => {
      if (!text) return;
      out.push({ kind: 'text', key: text.key, text, ...(text.phase ? { phase: text.phase } : {}), at: textAt });
      text = null;
      textAt = null;
    };
    const flushThinking = () => {
      if (thinking.length === 0) return;
      out.push({
        kind: 'thinking',
        key: `h:${thinking[0]!.key}`,
        blocks: thinking.map((entry) => entry.block),
        at: thinking.find((entry) => entry.at !== null)?.at ?? null,
      });
      thinking = [];
    };
    for (const item of part.items) {
      const at = item.timestamp ? Date.parse(item.timestamp) : null;
      item.blocks.forEach((block, index) => {
        const key = `${item.id}:${index}`;
        if (block.kind === 'text') {
          if (!block.text.trim()) return;
          flushThinking();
          // Adjacent text from different phases is not one paragraph: a
          // commentary note followed by the final answer must stay two rows so
          // the fold can keep the answer.
          if (text && text.phase !== item.phase) flushText();
          text = text
            ? { ...text, text: `${text.text}\n\n${block.text}` }
            : { key: `x:${key}`, text: block.text, ...(item.phase ? { phase: item.phase } : {}) };
          if (textAt === null && at !== null) textAt = at;
          return;
        }
        // Rendered by its own question item, not as a tool step.
        if (block.kind === 'tool' && block.name === 'AskUserQuestion') return;
        flushText();
        if (block.kind === 'thinking') {
          // A blank block renders no row; letting it into the run would leave
          // an empty process group with only a header.
          if (!block.text.trim()) return;
          thinking.push({ block, key, at });
          return;
        }
        flushThinking();
        // A call that owns a subagent or a background task is one status row,
        // not a tool card: its body matters far less than where it is running
        // and what it becomes. It still occupies its place in the timeline.
        const activity = activities?.get(block.id);
        out.push(
          activity
            ? { kind: 'activity', key: `a:${key}`, block, activity, at }
            : { kind: 'tool', key: `t:${key}`, block, at },
        );
      });
    }
    flushText();
    flushThinking();
  }
  return out;
}

type ProcessNode = Extract<
  TimelineNode,
  { kind: 'thinking' } | { kind: 'tool' } | { kind: 'activity' } | { kind: 'question' }
>;

/**
 * A settled subagent or background task is process like any other step: it
 * joins the surrounding run, so a finished turn folds it with the work it was
 * part of. Only a running activity stays outside the run, because the reader
 * has to see that it is still alive even when the turn is folded.
 */
function staysOutsideRun(node: TimelineNode): boolean {
  return node.kind === 'activity' && node.activity.status === 'running';
}

/**
 * Stable identity of a process node for the reader's placement choices.
 * Tools keep their call id across the live/transcript merge and across the
 * activity promotion (`t:` <-> `a:`), so a group toggle survives the tool
 * leaving for a standalone activity row and joining the run again.
 */
function processNodeStoreKey(node: ProcessNode): string {
  if (node.kind === 'tool' || node.kind === 'activity') return `tool:${node.block.id}`;
  if (node.kind === 'question') return `question:${questionItemKey(node.item)}`;
  return `thinking:${node.key}`;
}

function processGroupStoreKeys(nodes: readonly ProcessNode[]): string[] {
  return nodes.map((node) => `g:${processNodeStoreKey(node)}`);
}

/**
 * A run of consecutive process rows between two pieces of prose. Prose and
 * dividers break a run: the timeline keeps its rhythm (paragraph, work,
 * paragraph) instead of merging a whole turn into one block.
 */
type TimelineGroup =
  | { kind: 'node'; key: string; node: TimelineNode }
  | { kind: 'process'; key: string; nodes: ProcessNode[] }
  | InternalRun;

type InternalRun = {
  kind: 'internal';
  key: string;
  items: Extract<Item, { kind: 'internal' }>[];
};

/**
 * Consecutive bookkeeping rows read as one dense log. Appending through this
 * helper keeps every container (open timeline, folded turn, top-level list)
 * from putting the conversation's row gap between two events.
 */
function appendInternalRun(rows: { kind: string }[], item: Extract<Item, { kind: 'internal' }>): void {
  const last = rows[rows.length - 1] as InternalRun | undefined;
  if (last?.kind === 'internal') {
    last.items.push(item);
    return;
  }
  (rows as InternalRun[]).push({ kind: 'internal', key: `i:${item.id}`, items: [item] });
}

function groupTimeline(nodes: TimelineNode[]): TimelineGroup[] {
  const out: TimelineGroup[] = [];
  let run: ProcessNode[] = [];
  // Bookkeeping rows are transparent to process grouping: a row the CLI wrote
  // between two calls must not split them into two groups with two headers.
  // They keep their own dense log, emitted after the run they interrupted.
  let internal: Extract<Item, { kind: 'internal' }>[] = [];
  const flushInternal = () => {
    if (internal.length === 0) return;
    for (const item of internal) appendInternalRun(out, item);
    internal = [];
  };
  const flush = () => {
    if (run.length > 0) {
      out.push({ kind: 'process', key: `p:${run[0]!.key}`, nodes: run });
      run = [];
    }
    flushInternal();
  };
  for (const node of nodes) {
    if (
      node.kind === 'thinking' ||
      node.kind === 'tool' ||
      node.kind === 'question' ||
      (node.kind === 'activity' && !staysOutsideRun(node))
    ) {
      run.push(node);
      continue;
    }
    // Bookkeeping rows read as one dense log; grouping them keeps the
    // timeline's 10px rhythm between conversation, not between events. With
    // no run open they stay where they are in the transcript.
    if (node.kind === 'divider' && node.item.kind === 'internal') {
      if (run.length === 0) appendInternalRun(out, node.item);
      else internal.push(node.item);
      continue;
    }
    flush();
    out.push({ kind: 'node', key: node.key, node });
  }
  flush();
  return out;
}

/**
 * Flatten one run for its header. A thinking timeline node may hold several
 * protocol blocks, so the summary sees the blocks, not the row wrappers.
 */
function processEntries(nodes: ProcessNode[], pendingQuestionId: string | null = null): ProcessEntry[] {
  return nodes.flatMap((node): ProcessEntry[] => {
    if (node.kind === 'activity') return [{ kind: 'activity', activityKind: processKindOfActivity(node.activity) }];
    if (node.kind === 'tool') {
      return [{ kind: 'tool', name: node.block.name, input: node.block.input, running: node.block.running }];
    }
    if (node.kind === 'question') {
      const reply = questionReply(node.item, node.item.id === pendingQuestionId);
      return reply.state === 'unanswered' ? [] : [{ kind: 'question', state: reply.state }];
    }
    return node.blocks.map((block) => ({
      kind: 'thinking',
      text: block.text,
    }));
  });
}

/** A live summary — category and title — must survive this long before it
 * replaces the shown one. A step that is gone before the window ends never
 * reaches the header at all, so the glyph and the text always change together. */
const LIVE_TITLE_HOLD_MS = 300;

function sameSummary(a: ProcessSummary, b: ProcessSummary): boolean {
  return a.icon === b.icon && a.title === b.title;
}

function useStableLiveSummary(desired: ProcessSummary, active: boolean): ProcessSummary {
  const [shown, setShown] = useState(desired);
  const shownRef = useRef(shown);
  const desiredRef = useRef(desired);
  useEffect(() => {
    desiredRef.current = desired;
    if (!active || sameSummary(shownRef.current, desired)) return;
    // Trailing debounce: every change restarts the clock, so only a step that
    // stays current for the whole window is shown.
    const timer = window.setTimeout(() => {
      if (sameSummary(shownRef.current, desiredRef.current)) return;
      shownRef.current = desiredRef.current;
      setShown(desiredRef.current);
    }, LIVE_TITLE_HOLD_MS);
    return () => window.clearTimeout(timer);
  }, [active, desired.icon, desired.title]);
  return active ? shown : desired;
}

/** One timeline row: prose, a thinking excerpt, a tool card, or a divider. */
function TimelineNodeView({
  node,
  enter = false,
  waiting = false,
  liveThinking = null,
  streaming = false,
  onPreviewFile,
  onPreviewImage,
  onUsePrompt,
  onOpenActivity,
  sessionId = null,
  pendingQuestionId = null,
  onOpenSession,
  revealed = false,
}: {
  node: TimelineNode;
  /** This row first appeared during the live feed. */
  enter?: boolean;
  /** This tool call is what the external writer is blocked on. */
  waiting?: boolean;
  /** The thinking block still receiving Hermit-run tokens, if this turn has one. */
  liveThinking?: ThinkingBlockData | null;
  /** This row's text is still arriving, so Markdown should render at stream pace. */
  streaming?: boolean;
  onUsePrompt?: (text: string) => void;
  onOpenActivity?: (activity: TurnActivity) => void;
  /** The task output a background activity reads when its row expands. */
  sessionId?: string | null;
  /** The external CLI's pending question, when this divider is it. */
  pendingQuestionId?: string | null;
  onOpenSession?: SessionOpenHandler;
  /** Touch screens reveal this divider's own footer after a tap. */
  revealed?: boolean;
} & MessagePreviewHandlers) {
  const enterClass = enter ? ' turn-enter' : '';
  if (node.kind === 'divider') {
    return (
      // Dividers can be user messages (a steer folded into the running turn),
      // so they need the same anchor as a standalone row: the nav rail queries
      // `data-item-id` to measure and jump. `data-timeline-key` is the same row
      // for the scroll anchor, which needs a row that moves with the body.
      <div className={`turn-divider${enterClass}`} data-item-id={node.item.id} data-timeline-key={node.key}>
        <MessageItem
          item={node.item}
          onPreviewFile={onPreviewFile}
          onPreviewImage={onPreviewImage}
          onUsePrompt={onUsePrompt}
          onOpenSession={onOpenSession}
          // A queued peer message keeps its footer, like the bubble it is;
          // the other dividers are process markers whose metadata stays hidden.
          hideMeta={node.item.kind !== 'agent_message'}
          revealed={revealed}
          pendingQuestionId={pendingQuestionId}
        />
      </div>
    );
  }
  if (node.kind === 'activity') {
    return (
      <ActivityRow
        activity={node.activity}
        sessionId={sessionId}
        onOpen={onOpenActivity}
        timelineKey={node.key}
        className={enterClass.trim()}
      />
    );
  }
  if (node.kind === 'thinking') {
    return (
      <div className={`turn-thinking${enterClass}`} data-timeline-key={node.key}>
        {node.blocks.map((block, index) => (
          <ThinkingBlock
            key={index}
            block={block}
            rowKey={thinkingRowKey(node.key, index)}
            running={block === liveThinking}
          />
        ))}
      </div>
    );
  }
  if (node.kind === 'text') {
    return (
      <div className={`turn-text${enterClass}`} data-timeline-key={node.key}>
        <Markdown copyBlocks streaming={streaming} text={node.text.text} />
      </div>
    );
  }
  if (node.kind === 'question') {
    return (
      <div className={`turn-question${enterClass}`} data-timeline-key={node.key}>
        <QuestionRow item={node.item} pending={pendingQuestionId === node.item.id} />
      </div>
    );
  }
  return (
    <div className={`turn-tool${enterClass}`} data-timeline-key={node.key}>
      <AssistantBlock
        block={node.block}
        waiting={waiting}
        onPreviewFile={onPreviewFile}
        onPreviewImage={onPreviewImage}
      />
    </div>
  );
}

/**
 * One run of process rows at its place in the turn.
 *
 * The run has a 24px disclosure header: a category icon and a title that names
 * the work (live: the call in flight; closed: the kinds of work it did).
 * Opening it reveals the calls in transcript order. Standard opens only the
 * live run by default behind a reading cap with edge fades, so a long run stays
 * navigable; detailed opens every run uncapped; concise leaves them closed.
 *
 * A manual toggle wins for the life of the group; a level change or the turn
 * ending does not reset it.
 */
function TurnSegment({
  nodes,
  holdRows,
  live,
  animate,
  externalState,
  defaultOpen = false,
  capped = true,
  thinkingPreview,
  liveDetail,
  awaitingModel,
  statusOverride = null,
  liveThinking = null,
  waitingToolIds,
  onPreviewFile,
  onPreviewImage,
  onOpenActivity,
  sessionId = null,
  pendingQuestionId = null,
  onManualToggle,
  entering,
}: {
  nodes: ProcessNode[];
  /** Fresh group/row keys from the live feed; each plays the entrance once. */
  entering: ReadonlySet<string>;
  /** The standard level's live-only rule applies: a row the reader opened keeps this group open. */
  holdRows: boolean;
  /** This run is the turn's current activity: its header names the live step. */
  live: boolean;
  /** A Hermit run owns the turn, so its live header row may sweep. */
  animate: boolean;
  /** The external writer is blocked on the reader, or generating without a call. */
  externalState?: ExternalLiveState;
  /** The group body starts open; concise keeps its bodies closed. */
  defaultOpen?: boolean;
  /** The open body stops at the reading cap; detailed lets it run on. */
  capped?: boolean;
  /** Settled thinking rows preview their first line. */
  thinkingPreview: boolean;
  /** Live titles append the exact target of the current call. */
  liveDetail: boolean;
  /** No visible model output since the last step, so the live title names a wait. */
  awaitingModel: boolean;
  /** Staged startup/waiting label that replaces the live title while it applies. */
  statusOverride?: string | null;
  /** The thinking block still receiving Hermit-run tokens, if this run holds it. */
  liveThinking?: ThinkingBlockData | null;
  /** Calls the external writer is blocked on, so they do not read as done. */
  waitingToolIds?: ReadonlySet<string>;
  onPreviewFile?: (path: string) => void;
  onPreviewImage?: (sources: string[], index: number, name?: string) => void;
  /** A settled activity row keeps its panel entry when it folds into the run. */
  onOpenActivity?: (activity: TurnActivity) => void;
  /** The task output a background activity reads when its row expands. */
  sessionId?: string | null;
  /** The question an external writer is blocked on, when this run holds it. */
  pendingQuestionId?: string | null;
  /** Expanding reveals rows above what follows; tell App to stop pinning. */
  onManualToggle?: (next: boolean) => void;
}) {
  const store = useTurnViewStore();
  const storeKeys = useMemo(() => processGroupStoreKeys(nodes), [nodes]);
  const storeRef = useRef(store);
  storeRef.current = store;
  const storeKeysRef = useRef(storeKeys);
  storeKeysRef.current = storeKeys;
  const leaveTailRef = useRef(onManualToggle);
  leaveTailRef.current = onManualToggle;
  const [manualOpen, setManualOpen] = useState<boolean | null>(() => {
    const choice = store?.groupChoiceFor(storeKeys) ?? null;
    return choice === null ? null : choice === 'open';
  });
  // The reader reading any row of this group is the same placement as opening
  // the header: the standard level folds the groups the turn has moved past,
  // not the one whose body they have a row open in. Read at render time — a
  // row toggle does not notify this component, and the next group's start
  // re-renders every segment anyway, which is exactly when it matters. No
  // memo: the store is mutable and a cache would go stale between renders.
  const heldRow =
    holdRows &&
    store !== null &&
    nodes.some((node) => {
      if (node.kind === 'tool') return store.rowOpen(toolRowKey(node.block.id)) === true;
      if (node.kind === 'question') return store.rowOpen(questionRowKey(questionItemKey(node.item))) === true;
      if (node.kind === 'thinking') {
        return node.blocks.some((_, index) => store.rowOpen(thinkingRowKey(node.key, index)) === true);
      }
      return false;
    });
  // The level decides the default; a manual toggle wins for this mount, so a
  // settings change still reaches every group the reader has not placed.
  const open = groupBodyOpen({
    defaultOpen,
    choice: manualOpen === null ? null : manualOpen ? 'open' : 'folded',
    holdRows,
    heldRow,
  });
  const bodyId = useId();
  const { i18n } = useLingui();
  const entries = useMemo(() => processEntries(nodes, pendingQuestionId), [nodes, pendingQuestionId]);
  // Titles are translated at build time of the summary. The locale switch
  // activates the catalog in an effect, so the provider's first re-render still
  // reads the old catalog; subscribing here re-renders again after activation,
  // and the memo follows the active locale.
  const summary = useMemo(
    () => summarizeProcess(entries, live, liveDetail, awaitingModel, externalState, statusOverride),
    [entries, live, liveDetail, awaitingModel, externalState, statusOverride, i18n.locale],
  );
  const shown = useStableLiveSummary(summary, live);
  const headRef = useRef<HTMLButtonElement | null>(null);
  // Same rule as the turn digest: opening grows the list downward from the
  // header instead of the bottom pin dragging the revealed rows out of view.
  const anchorRef = useRef<{ scroller: HTMLElement | null; top: number } | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  // A running body follows its newest row until the reader scrolls up; then
  // it stays where they put it until they return to the bottom. The reader's
  // placement is kept in the window store so a group remount does not throw it
  // away and restart following.
  const savedBodyRef = useRef<BodyPosition | undefined>(store?.bodyPositionFor(storeKeys));
  const stick = useRef(savedBodyRef.current?.following ?? true);
  const autoScrollTopRef = useRef<number | null>(null);
  const [edges, setEdges] = useState({ up: false, down: false });
  const updateEdges = useCallback((readerScrolled = false) => {
    const body = bodyRef.current;
    if (!body) return;
    const up = body.scrollTop > 1;
    const down = body.scrollTop + body.clientHeight < body.scrollHeight - 1;
    setEdges((previous) => (previous.up === up && previous.down === down ? previous : { up, down }));
    const following = !down;
    stick.current = following;
    storeRef.current?.setBodyPositionFor(storeKeysRef.current, { top: body.scrollTop, following });
    // Reading inside a grouped body is leaving the transcript's tail too:
    // new rows below must not pin the main viewport under the reader.
    if (readerScrolled && down) leaveTailRef.current?.(true);
  }, []);
  // A programmatic scroll to the newest row fires a scroll event of its own;
  // it must not read as the reader moving inside the body.
  const onBodyScroll = useCallback(() => {
    const body = bodyRef.current;
    const autoTop = autoScrollTopRef.current;
    autoScrollTopRef.current = null;
    if (body && autoTop !== null && Math.abs(body.scrollTop - autoTop) <= 1) {
      updateEdges(false);
      return;
    }
    updateEdges(true);
  }, [updateEdges]);
  useLayoutEffect(() => {
    const body = bodyRef.current;
    const content = contentRef.current;
    // Only a grouped body scrolls on its own and draws edge fades.
    if (!open || !body || !content) return;
    // A remounted body starts at 0; put the reader back where they were when
    // they had already left the newest row.
    const saved = savedBodyRef.current;
    if (saved && !saved.following) {
      const max = Math.max(0, body.scrollHeight - body.clientHeight);
      body.scrollTop = Math.min(Math.max(0, saved.top), max);
      autoScrollTopRef.current = body.scrollTop;
      savedBodyRef.current = undefined;
    }
    let frame = 0;
    // Scroll and fade updates change layout; running them inside the observer
    // callback re-enters the same loop. One frame later is still invisible.
    const sync = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        // A selection inside the body owns its offset; streaming text must not
        // pull the selected line away.
        if (live && stick.current && !selectionTouches(body)) {
          body.scrollTop = body.scrollHeight;
          autoScrollTopRef.current = body.scrollTop;
        }
        updateEdges(false);
      });
    };
    sync();
    if (typeof ResizeObserver === 'undefined') return () => cancelAnimationFrame(frame);
    // Streaming thinking grows without adding a row; the observer keeps the
    // bottom in view and the fades honest.
    const observer = new ResizeObserver(sync);
    observer.observe(content);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [open, live, capped, updateEdges]);
  const toggle = () => {
    const node = headRef.current;
    if (node) {
      anchorRef.current = {
        scroller: scrollParent(node),
        top: node.getBoundingClientRect().top,
      };
    }
    // A live run opens at its newest row; a finished run opens at its start.
    if (!open) {
      stick.current = live;
      savedBodyRef.current = undefined;
      store?.setBodyPositionFor(storeKeys, { top: 0, following: live });
    }
    onManualToggle?.(!open);
    setManualOpen(!open);
    store?.setGroupChoiceFor(storeKeys, open ? 'folded' : 'open');
  };
  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    anchorRef.current = null;
    const node = headRef.current;
    if (!open || !anchor?.scroller || !node) return;
    const delta = node.getBoundingClientRect().top - anchor.top;
    if (Math.abs(delta) > 1) anchor.scroller.scrollTop += delta;
  }, [open]);
  const enterClass = (key: string) => (entering.has(key) ? ' turn-enter' : '');
  const rows = nodes.map((node) => {
    const enter = enterClass(node.key);
    if (node.kind === 'thinking') {
      return (
        <div className={`turn-thinking${enter}`} key={node.key} data-timeline-key={node.key}>
          {node.blocks.map((block, index) => (
            <ThinkingBlock
              key={index}
              block={block}
              rowKey={thinkingRowKey(node.key, index)}
              running={block === liveThinking}
              showSettledPreview={thinkingPreview}
            />
          ))}
        </div>
      );
    }
    if (node.kind === 'activity') {
      return (
        <ActivityRow
          key={node.key}
          activity={node.activity}
          sessionId={sessionId}
          onOpen={onOpenActivity}
          timelineKey={node.key}
          className={enter.trim()}
        />
      );
    }
    if (node.kind === 'question') {
      return (
        <div className={`turn-question${enter}`} key={node.key} data-timeline-key={node.key}>
          <QuestionRow item={node.item} pending={node.item.id === pendingQuestionId} />
        </div>
      );
    }
    return (
      <div className={`turn-tool${enter}`} key={node.key} data-timeline-key={node.key}>
        <AssistantBlock
          block={node.block}
          waiting={waitingToolIds?.has(node.block.id) === true}
          live={animate}
          onPreviewFile={onPreviewFile}
          onPreviewImage={onPreviewImage}
        />
      </div>
    );
  });
  // Keyed by the run's first node. A prepend that joins this run changes that
  // node but leaves the head where it is, so the lookup miss is the correct
  // answer; a prepend before the run keeps the key and moves it.
  const timelineKey = `p:${nodes[0]!.key}`;
  return (
    <div className={`turn-segment ${open ? 'open' : ''}${enterClass(timelineKey)}`} data-timeline-key={timelineKey}>
      <button
        ref={headRef}
        type="button"
        className="turn-segment-head"
        aria-expanded={open}
        aria-controls={bodyId}
        onClick={toggle}
      >
        <SwappingText
          className="turn-segment-label"
          text={shown.title}
          swapKey={`${shown.icon}\u0000${shown.title}`}
          leading={<ProcessIcon kind={shown.icon} size={14} />}
          shimmer={live && animate}
        />
        <span className="turn-segment-caret" aria-hidden>
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </span>
      </button>
      {open && (
        <div
          ref={bodyRef}
          id={bodyId}
          className={`turn-segment-body${capped ? ' capped hm-scroll hm-scroll-chain hm-scroll-reserve' : ''}${
            capped && edges.up ? ' fade-top' : ''
          }${capped && edges.down ? ' fade-bottom' : ''}`}
          onScroll={onBodyScroll}
        >
          <div ref={contentRef} className="turn-segment-content">
            {rows}
          </div>
        </div>
      )}
    </div>
  );
}

/** The ticking clock lives here so a per-second tick re-renders only this. */
function Elapsed({
  active,
  startMs,
  activeMs,
  activeAt,
  fallbackMs,
  onLabel,
}: {
  active: boolean;
  startMs: number | null;
  /** Working time banked before the open segment, as the server reported it. */
  activeMs?: number;
  /** When the open segment resumed, in local time. Absent while paused. */
  activeAt?: number;
  fallbackMs: number;
  /** Reports the shown text so a handoff snapshot freezes the last value. */
  onLabel?: (label: string) => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  // Waiting on background work is not working time: a paused run shows the
  // activity it banked, the same measure the finished line reports.
  const ms = !active
    ? fallbackMs
    : activeMs !== undefined
      ? activeMs + (activeAt !== undefined ? Math.max(0, now - activeAt) : 0)
      : Math.max(0, now - (startMs ?? now));
  // A clock with a known origin reads `1s` from its first frame; only a turn
  // whose start the server never named stays blank rather than inventing one.
  const known = activeMs !== undefined || startMs !== null;
  const label = formatWorked(active && known ? Math.max(1, ms) : ms);
  useLayoutEffect(() => {
    onLabel?.(label);
  }, [label, onLabel]);
  if (!label) return null;
  return <span className="message-worked">{label}</span>;
}

/**
 * One turn, rendered as a timeline: prose, then the tool run it triggered, in
 * transcript order. Prose is never folded away inside an open turn, and each
 * run of process rows sits behind a one-line summary.
 *
 * The `timeline` level decides how much room the process takes by default, not
 * what is possible: concise keeps a running turn folded and an opened turn to
 * group titles, standard opens the group bodies with a reading cap and folds
 * the finished turn to its digest, detailed keeps the group bodies open and
 * uncapped and leaves a finished turn open. Every level can be folded and
 * opened by hand, and every row's body still opens on click.
 *
 * `parts` rather than a flat item list: a compaction or recap can land inside
 * a turn (Claude Code keeps one `promptId` on both sides of the boundary), and
 * those render as a separator in place instead of splitting the turn in two.
 *
 * Memoized: a turn re-renders only when its own parts or callbacks change, not
 * because the composer holds a keystroke or a toast appears.
 */
function TurnViewImpl({
  parts,
  durationMs,
  aborted = false,
  shutdown = false,
  startedAt,
  turnActiveMs,
  turnActiveAt,
  frozen,
  active = false,
  streaming = false,
  timeline = 'standard',
  foldedReplies = 'final',
  activeSource,
  externalWaiting = false,
  externalBusy = false,
  stage,
  delivery,
  requiresAction = false,
  pendingQuestionId = null,
  messageId,
  turnId,
  rowKey,
  changes,
  onOpenTurnReview,
  onPreviewTurnDiff,
  revealed = false,
  revealedId = null,
  activities,
  onOpenActivity,
  sessionId = null,
  forkCut = 'chainUuid',
  onFork,
  onPreviewFile,
  onPreviewImage,
  onUsePrompt,
  onOpenSession,
  onManualToggle,
  onViewportWrite,
  followUpText,
}: {
  parts: FocusPart[];
  durationMs?: number;
  /** The user stopped this turn; it reads as cancelled, not completed. */
  aborted?: boolean;
  /** The writer shut down mid-turn: interrupted, but not the reader's cancel. */
  shutdown?: boolean;
  startedAt?: string | null;
  /** Working time banked before the open segment; drives the live clock. */
  turnActiveMs?: number;
  /** When the open segment resumed; absent while the run waits on tasks. */
  turnActiveAt?: number;
  /**
   * A paused live run: its waiting label (or cancelled/interrupted state) and
   * the frozen activity banked at the pause. Takes over the header before the
   * working state; ignored once the turn ends.
   */
  frozen?: FrozenTurn;
  /** The run is streaming right now (this is the last turn). */
  active?: boolean;
  /**
   * A Hermit run owns this turn and its blocks are still arriving. External
   * writers only expose completed transcript rows, so their thinking rows stay
   * settled even while the turn is live.
   */
  streaming?: boolean;
  /** How much process this turn shows by default; see `TimelineDetail`. */
  timeline?: TimelineDetail;
  /** Which folded replies stay visible while this turn is folded; see `FoldedReplies`. */
  foldedReplies?: FoldedReplies;
  /** Who owns the turn when it is not Hermit, shown after the clock. */
  activeSource?: string;
  /**
   * The turn is held open by a terminal/desktop CLI that is blocked on the
   * reader, not generating. It stays live, but "运行中" would be a lie and the
   * pending question belongs to that writer, so its card is read-only.
   */
  externalWaiting?: boolean;
  /**
   * A terminal/desktop CLI is generating this turn. Its transcript only holds
   * finished rows, but the busy flag plus "no call in flight" is as good as the
   * live stream at telling that the model has not answered yet.
   */
  externalBusy?: boolean;
  /** Server-reported startup stage of the live Hermit run; absent means unknown. */
  stage?: RunStage;
  /** Web-only in-flight send marker; while set the turn shows only 发送中. */
  delivery?: 'sending';
  /** The live run is blocked on a permission, question or approval. */
  requiresAction?: boolean;
  /** The question the external writer is blocked on, when this turn holds it. */
  pendingQuestionId?: string | null;
  /** Transcript id the tap handler reports back, like a plain row's item id. */
  messageId?: string;
  /** Stable identity of the turn, unlike `messageId` which follows its first row. */
  turnId?: string | null;
  /** Virtualizer row key written to the root for measurement and anchoring. */
  rowKey?: string;
  /** Files this turn edited, folded from its tool results. */
  changes?: TurnChanges;
  /** Open the review panel at this turn, file and (optional) subagent. */
  onOpenTurnReview?: (turnId: string, filePath?: string, agentId?: string) => void;
  /** Read one file's diff for the in-card preview. */
  onPreviewTurnDiff?: (turnId: string, filePath: string) => Promise<TurnFileDiff | null>;
  /** Touch screens open the footer with a tap; see `.revealed` in workspace.css. */
  revealed?: boolean;
  /** The row whose footer a touch tap revealed, including dividers inside the turn. */
  revealedId?: string | null;
  /** Tool calls backed by a subagent or background task, keyed by tool use id. */
  activities?: Map<string, TurnActivity>;
  /** Open the right panel's view of a subagent or task. */
  onOpenActivity?: (activity: TurnActivity) => void;
  /** The session whose task output an expanded activity row reads. */
  sessionId?: string | null;
  /**
   * Which id the fork reports: a chain entry or the runtime's turn id. The
   * server declaration decides; absent means the chain-uuid baseline.
   */
  forkCut?: 'chainUuid' | 'turnId';
  /** Fork the conversation right after this turn, at its last chain entry. */
  onFork?: (chainUuid: string) => Promise<unknown> | void;
  /** Fill the composer without sending; used by wrap-up `{label}` actions. */
  onUsePrompt?: (text: string) => void;
  /** Open a conversation named by a session mention in a user row. */
  onOpenSession?: SessionOpenHandler;
  /**
   * The reader opened or folded this turn by hand; `next` is the state it is
   * going to. App stops pinning the transcript to the bottom when a turn
   * opens, so the process can grow downward from the header instead of the
   * viewport following the newest row.
   */
  onManualToggle?: (next: boolean) => void;
  /**
   * A scroll this turn wrote to itself (the auto-fold bringing its digest into
   * view) must be acknowledged by the transcript, or the follow reads it as
   * reader movement and detaches.
   */
  onViewportWrite?: (scroller: HTMLElement) => void;
  /** The next user message after this turn; locks an answered wrap-up. */
  followUpText?: string | null;
} & MessagePreviewHandlers) {
  // The locale provider activates the catalog in an effect after its context
  // update, so the first render with the new locale still reads the old
  // catalog. Subscribing to Lingui's context repaints this turn once activation
  // lands, and the status header (computed fresh each render) follows the new
  // language without waiting for an unrelated props or server update.
  const { i18n } = useLingui();
  useServerClock();
  const items = useMemo(() => parts.flatMap((part) => (part.kind === 'items' ? part.items : [])), [parts]);
  const nodes = useMemo(
    () => buildTimeline(parts, activities, pendingQuestionId),
    [parts, activities, pendingQuestionId],
  );
  const groups = useMemo(() => groupTimeline(nodes), [nodes]);
  // Only rows that first appear while the live feed is already running enter.
  // A live turn can also re-mount old rows (open a group, change the detail
  // level, reconnect, prepend history); the key set remembers those.
  const liveFeed = liveFeedFor({
    active,
    frozen: Boolean(frozen),
    streaming,
    externalBusy,
  });
  const liveGroups = useMemo<LiveEnterGroup[]>(
    () =>
      groups.map((group) => {
        if (group.kind === 'process') {
          return { key: group.key, rows: group.nodes.map((node) => node.key) };
        }
        if (group.kind === 'internal') {
          return {
            key: group.key,
            rows: group.items.map((item) => `${item.id}:${item.line ?? 'raw'}`),
          };
        }
        return { key: group.key, rows: [group.node.key] };
      }),
    [groups],
  );
  const [entering, setEntering] = useState<ReadonlySet<string>>(() => new Set());
  const liveEnterStateRef = useRef<LiveEnterState | null>(null);
  const enterTimersRef = useRef<Map<string, number>>(new Map());
  useLayoutEffect(() => {
    const result = stepLiveEnter(liveEnterStateRef.current, {
      sessionId,
      live: liveFeed,
      groups: liveGroups,
    });
    liveEnterStateRef.current = result.state;
    if (result.reset || prefersReducedMotion()) {
      for (const timer of enterTimersRef.current.values()) window.clearTimeout(timer);
      enterTimersRef.current.clear();
      setEntering((current) => (current.size === 0 ? current : new Set()));
      return;
    }
    if (result.enter.length === 0) return;
    for (const key of result.enter) {
      const previous = enterTimersRef.current.get(key);
      if (previous !== undefined) window.clearTimeout(previous);
      const timer = window.setTimeout(() => {
        enterTimersRef.current.delete(key);
        setEntering((current) => {
          if (!current.has(key)) return current;
          const next = new Set(current);
          next.delete(key);
          return next;
        });
      }, LIVE_ENTER_MS);
      enterTimersRef.current.set(key, timer);
    }
    setEntering((current) => {
      const next = new Set(current);
      for (const key of result.enter) next.add(key);
      return next;
    });
  }, [sessionId, liveFeed, liveGroups]);
  useEffect(
    () => () => {
      for (const timer of enterTimersRef.current.values()) window.clearTimeout(timer);
      enterTimersRef.current.clear();
    },
    [],
  );
  // The last group the reader can see, ignoring bookkeeping rows and a running
  // activity that stands outside its run. A process group at that position is
  // the turn's current activity even between calls; the activity row has not
  // moved the turn past it.
  const lastVisibleGroupIndex = groups.reduce((last, group, index) => {
    if (group.kind === 'internal') return last;
    if (group.kind === 'node' && group.node.kind === 'activity' && staysOutsideRun(group.node)) return last;
    return index;
  }, -1);
  const liveGroupIndex = liveProcessGroupIndex(groups, lastVisibleGroupIndex);
  // Only the live tail of a Hermit run is still receiving tokens. A blank tail
  // renders no row, so it must not lend its running state to an earlier block.
  const liveThinking = useMemo(() => {
    // Only the live turn can be receiving tokens; a finished turn keeps a
    // snapshot's unfinished block frozen as it was.
    if (!active || !streaming) return null;
    const last = nodes[nodes.length - 1];
    if (last?.kind !== 'thinking') return null;
    const block = last.blocks[last.blocks.length - 1];
    return block && block.done !== true ? block : null;
  }, [nodes, active, streaming]);
  const wrapUps = useMemo(
    () => parts.flatMap((part) => (part.kind === 'divider' && part.item.kind === 'wrap_up' ? [part.item] : [])),
    [parts],
  );
  // The level decides how the process reads; the manual choice, if any, wins
  // for the life of the turn — the component is keyed by the turn, so a new one
  // mounts with a fresh default.
  const policy = turnPresentation(timeline);
  // What the reader placed by hand in this turn. The transcript window owns
  // the store so choices survive a turn remount (row keys changing, the row
  // virtualizer, disk/live merging); standalone mounts fall back to a local
  // store of their own.
  const inheritedStore = useTurnViewStore();
  const [localStore] = useState(createTurnViewStore);
  const viewStore = inheritedStore ?? localStore;
  // A folded turn keeps only its closing answer when `foldedReplies` is
  // `final`: the last non-commentary prose, skipping trailing process rows.
  const foldedAnswerKey = useMemo(() => closingAnswerKey(nodes), [nodes]);
  const turnKeys = useMemo(() => turnViewKeys(turnId, messageId), [turnId, messageId]);
  const [manualOpen, setManualOpen] = useState<boolean | null>(() => {
    const choice = viewStore.turnChoiceFor(turnKeys);
    return choice === null ? null : choice === 'open';
  });
  const [copied, setCopied] = useState(false);
  const [forking, setForking] = useState(false);

  const copyText = useMemo(
    () => nodes.flatMap((node) => (node.kind === 'text' ? [node.text.text] : [])).join('\n\n'),
    [nodes],
  );
  const hasTimeline = nodes.length > 0;
  // Folding must actually hide something: a process row, or prose the current
  // reply preference folds away. A turn that is just its final answer stays a
  // plain reply with no digest.
  const hasFoldable = useMemo(
    () => groups.some((group) => foldableGroup(group, foldedReplies, foldedAnswerKey, active)),
    [groups, foldedReplies, foldedAnswerKey, active],
  );
  const hasActivity = nodes.some((node) => node.kind === 'activity');
  // The waiting state is session-level: it reaches every turn, but only the
  // live one can be what the CLI is blocked on. An interrupted call in an
  // older turn also has no result, and must not borrow the current wait.
  const waitingHere = active && externalWaiting;
  // A call with no result in the live turn is what the external writer is
  // blocked on. It is neither running nor done, and the transcript can hold
  // several at once (parallel calls), so the annotation stays generic unless
  // exactly one call names itself.
  const pendingTools = useMemo(
    () =>
      waitingHere
        ? nodes.filter(
            (node): node is Extract<TimelineNode, { kind: 'tool' }> =>
              node.kind === 'tool' && node.block.result === undefined,
          )
        : [],
    [waitingHere, nodes],
  );
  const pendingToolIds = useMemo(() => new Set(pendingTools.map((node) => node.block.id)), [pendingTools]);
  // A waiting question now lives inside the run, which the reader can fold, so
  // the status row carries the wait even though the row itself also says it.
  // Only a question inside this turn counts: an earlier unanswered question
  // (interrupted, no result) is not what the CLI waits on now.
  // A question is a timeline node, not an assistant item: the turn's `items`
  // only collect assistant rows, so match the built timeline instead.
  const questionHere =
    pendingQuestionId !== null && nodes.some((node) => node.kind === 'question' && node.item.id === pendingQuestionId);
  // `input needed` may be an MCP dialog with no transcript row at all, hence
  // the generic fallback. ExitPlanMode's body is not rendered here (the plan
  // card comes from the model's own task list), so this annotates the wait
  // rather than showing the plan.
  const waitingNote = !waitingHere
    ? null
    : questionHere
      ? t`等待你在外部会话中回答问题`
      : pendingTools.length === 1
        ? pendingTools[0].block.name === 'ExitPlanMode'
          ? t`等待你在外部会话中确认计划`
          : t`等待外部会话确认：${toolRowLabel(pendingTools[0].block.name, pendingTools[0].block.input)}`
        : t`等待你在外部会话中确认`;
  // The digest summarizes the whole turn and folds every run at once. A
  // finished turn follows its level: standard and concise fold it, detailed
  // keeps it open with the digest as the manual fold control. A running turn
  // starts at the level's default — concise folded to its status line,
  // standard and detailed open — and its top status row is the control, in the
  // digest's place. The manual choice wins for this mount. A stop stays open; a
  // turn with nothing to fold stays a plain reply.
  const canToggle = hasFoldable && !aborted;
  const defaultOpen = defaultTurnOpen(active, policy.liveOpen, policy.finishedOpen);
  // A finished turn always follows its level's default (folded in standard and
  // concise); unread entry and jump-to-latest only position the viewport, they
  // do not expand its process. Only the reader's own choice opens it.
  const open = canToggle ? (manualOpen ?? defaultOpen) : true;
  // The running status and the finished digest are the same control in the
  // same place. Keeping one button across the transition preserves focus and
  // avoids remounting the row; only its class and contents change.
  const controlRef = useRef<HTMLButtonElement | null>(null);
  const wasOpen = useRef(open);
  // Opening inserts the process below the summary that stays put — the digest
  // for a finished turn, the status row for a running one. Both sit at the top.
  // The browser's scroll anchoring and App's bottom pin would keep the *content*
  // still instead, so remember where the control sat and put it back there;
  // the timeline then grows downward.
  const anchorRef = useRef<{ node: HTMLElement; scroller: HTMLElement | null; top: number } | null>(null);
  // A fold the reader asked for may need to keep its control in view; a fold
  // the level applies on its own (concise once the first process row lands)
  // must not yank a reader who is scrolled up in the prose.
  const manualFold = useRef(false);
  const toggle = () => {
    if (!canToggle) return;
    const node = controlRef.current;
    if (node) {
      anchorRef.current = {
        node,
        scroller: scrollParent(node),
        top: node.getBoundingClientRect().top,
      };
    }
    manualFold.current = open;
    onManualToggle?.(!open);
    setManualOpen(!open);
    // Persist by stable turn keys so a remount (disk merge, virtualization,
    // an activity row joining its run) restores the reader's placement.
    viewStore.setTurnChoiceFor(turnKeys, open ? 'folded' : 'open');
  };
  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    anchorRef.current = null;
    if (!open || !anchor?.scroller) return;
    const delta = anchor.node.getBoundingClientRect().top - anchor.top;
    if (Math.abs(delta) > 1) anchor.scroller.scrollTop += delta;
  }, [open]);
  useLayoutEffect(() => {
    // A finished turn also folds on its own; that one keeps the digest in view,
    // as the timeline it replaces was where the reader was looking. Only for a
    // reader at the newest row: someone further up owns the offset, and a fold
    // the turn did to itself must not pull them back down to this turn.
    if (wasOpen.current && !open && (manualFold.current || !active)) {
      const control = controlRef.current;
      const scroller = control ? scrollParent(control) : null;
      if (
        control &&
        (!scroller || (distanceFromBottom(viewportMetrics(scroller)) <= 4 && !selectionTouches(scroller)))
      ) {
        control.scrollIntoView({ block: 'nearest' });
        // This offset is the fold's own, not the reader's. Acknowledge it so
        // the follow stays attached instead of detaching on the next event.
        if (scroller) onViewportWrite?.(scroller);
      }
    }
    manualFold.current = false;
    wasOpen.current = open;
  }, [open, active, onViewportWrite]);
  const last = items[items.length - 1];
  const time = formatMessageTime(last?.timestamp);
  // The last assistant item of the turn is the newest cut point we can fork
  // from. A chain transcript names that entry; a turn-based one only has the
  // turn id, which the server resolves to the runtime's own turn.
  const forkPoint = forkCut === 'turnId' ? last?.turnId : last?.chainUuid;
  const canFork = Boolean(forkPoint) && !active && Boolean(onFork);

  // The clock starts when the turn starts, never at the first assistant row:
  // a turn that is still thinking has no rows yet, which is what used to read
  // as `0s` for the whole of a long thinking phase.
  const startedMs = startedAt
    ? Date.parse(startedAt)
    : Math.min(
        ...items
          .map((item) => (item.timestamp ? Date.parse(item.timestamp) : Number.NaN))
          .filter((value) => Number.isFinite(value)),
      );
  const startNumber = Number.isFinite(startedMs) ? startedMs : null;
  // A paused run's turn stays open (header, fold control) but the model is
  // not working: process groups read as settled while `frozen` is set.
  const modelWorking = active && !frozen;
  // One waiting derivation for the live group head and the list. Only a known
  // stage (or the Web-only delivery marker) takes the staged path; external
  // writers, older servers and unknown stages keep the legacy wording.
  const waiting = useMemo(
    () =>
      waitingState(
        {
          paused: Boolean(frozen),
          ended: !active,
          status: requiresAction ? 'requires_action' : 'running',
          stage,
          delivery,
          permissions: [],
          questions: [],
          approvals: [],
          backgroundTasks: frozen?.backgroundTasks,
        },
        items,
      ),
    [active, frozen, requiresAction, stage, delivery, items, i18n.locale],
  );
  const staged =
    waiting.kind === 'sending' ||
    waiting.kind === 'starting' ||
    waiting.kind === 'preparing' ||
    waiting.kind === 'submitted' ||
    waiting.kind === 'awaiting' ||
    waiting.kind === 'working';
  // The turn header is the turn's clock: 工作中 with the ticking time, or
  // 发送中 while the local send is still unconfirmed. Phases (startup, waiting
  // for the model, a running tool) belong to the live group head and the
  // session list, so a step change never rewrites the header label.
  const headerWaitingLabel = waiting.kind === 'sending' ? waiting.label : undefined;
  const header = turnHeaderStatus({
    active,
    frozen,
    aborted,
    shutdown,
    durationMs,
    items,
    startedAt,
    waitingLabel: headerWaitingLabel,
  });
  // A live stream reports the gap directly. A terminal's transcript only holds
  // finished rows, so its summary's `busy` flag is what makes the same gap
  // readable there: the turn is being worked on and no call is in flight.
  const awaitingModel = useMemo(
    () => active && (streaming || externalBusy) && (staged ? waiting.kind === 'awaiting' : awaitsModelResponse(items)),
    [active, streaming, externalBusy, staged, waiting.kind, items],
  );
  // Staged startup/waiting phases replace the live group title; working keeps
  // the concrete step (running tool with detail, or thinking).
  const groupStatusOverride =
    staged &&
    (waiting.kind === 'sending' ||
      waiting.kind === 'starting' ||
      waiting.kind === 'preparing' ||
      waiting.kind === 'submitted' ||
      waiting.kind === 'awaiting')
      ? waiting.label
      : null;
  // An external writer's live phase. Its transcript only holds finished rows,
  // so `busy` plus "no call in flight" is what makes the gap readable.
  const externalReplying = active && externalBusy && !externalWaiting && awaitingModel;
  const externalState: ExternalLiveState | undefined =
    active && externalWaiting ? 'waiting' : externalReplying ? 'replying' : undefined;
  // The top row is the turn's clock and fold control, not a phase readout: it
  // switches once, when the turn ends. The phase stays in the group header and
  // in the session list, so a step change never rewrites this line. A paused
  // live turn shows its waiting/cancelled state and frozen time instead.
  const digestText = header.kind === 'digest' ? header.text : '';
  // A shutdown turn with no process rows still needs its completion line; the
  // finish is the only visible fact it has. Every other turn earns its digest
  // by having something to fold or a live activity to show; a plain reply,
  // even one whose runtime reports a duration, stays a plain reply.
  const showControl = active || canToggle || hasActivity || aborted || shutdown;

  // The running header layer and the digest layer are both mounted for the
  // life of the turn, so the handoff is a transition on existing nodes rather
  // than a new node fading in with no opacity to start from. The snapshot of
  // the running content is taken on every active commit; the flip to digest
  // reads it in the same render that starts the exit.
  const elapsedLabelRef = useRef('');
  const handleElapsedLabel = useCallback((label: string) => {
    elapsedLabelRef.current = label;
  }, []);
  const runningSnapshotRef = useRef<RunningHeaderSnapshot | null>(null);
  const handoffTimerRef = useRef<number | null>(null);
  const [handoffLeaving, setHandoffLeaving] = useState(false);
  const [wasActive, setWasActive] = useState(active);
  if (active !== wasActive) {
    setWasActive(active);
    const hasSnapshot = runningSnapshotRef.current !== null;
    setHandoffLeaving(!active && wasActive && hasSnapshot && !prefersReducedMotion());
  }
  useLayoutEffect(() => {
    if (active) {
      runningSnapshotRef.current = prefersReducedMotion()
        ? null
        : runningHeaderSnapshot(header, externalWaiting, activeSource);
      return;
    }
    if (!handoffLeaving) runningSnapshotRef.current = null;
  }, [active, handoffLeaving, header, externalWaiting, activeSource]);
  useLayoutEffect(() => {
    if (!handoffLeaving) return;
    const timer = window.setTimeout(() => {
      handoffTimerRef.current = null;
      runningSnapshotRef.current = null;
      setHandoffLeaving(false);
    }, HEADER_HANDOFF_MS);
    handoffTimerRef.current = timer;
    return () => {
      window.clearTimeout(timer);
      if (handoffTimerRef.current === timer) handoffTimerRef.current = null;
    };
  }, [handoffLeaving]);

  const fork = async () => {
    if (!forkPoint || !onFork || forking) return;
    setForking(true);
    try {
      await onFork(forkPoint);
    } finally {
      setForking(false);
    }
  };

  // The footer is a single list: a running turn renders none of it, and the
  // container appears only when at least one action or the timestamp exists.
  // A new action only needs to be appended here.
  const footerActions = [
    (copyText || canFork) && (
      <TipGroup key="actions">
        {copyText && (
          <TipItem text={copied ? t`已复制` : t`复制`} side="top">
            <button
              className="message-action"
              aria-label={t`复制`}
              onClick={() => {
                void copyTextToClipboard(copyText).then((ok) => {
                  if (!ok) return;
                  setCopied(true);
                  window.setTimeout(() => setCopied(false), 1500);
                });
              }}
            >
              {copied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
            </button>
          </TipItem>
        )}
        {canFork && (
          <TipItem text={t`从这里分叉`} side="top">
            <button
              className="message-action"
              aria-label={t`从这里分叉`}
              onClick={() => void fork()}
              disabled={forking}
            >
              {forking ? <span className="spinner" /> : <SplitIcon size={14} />}
            </button>
          </TipItem>
        )}
      </TipGroup>
    ),
    time && (
      <time key="time" className="message-time" dateTime={last?.timestamp ?? undefined}>
        {time}
      </time>
    ),
  ].filter(Boolean);

  // A folded turn keeps its closing answer and its running activity rows; every
  // other group collapses as one contiguous run, so the rows that stay slide up
  // together. A settled activity sits inside that run and folds with it. An
  // open turn renders the same wrappers in their open state.
  //
  // The runs and their elements are memoized apart from `open`: folding only
  // stops rendering the foldable runs, so React reuses the whole timeline
  // subtree instead of recreating every tool and thinking row.
  const timelineRuns = useMemo(() => {
    const runs: {
      key: string;
      foldable: boolean;
      groups: { group: TimelineGroup; index: number }[];
    }[] = [];
    groups.forEach((group, index) => {
      const foldable = foldableGroup(group, foldedReplies, foldedAnswerKey, active);
      const last = runs[runs.length - 1];
      if (last?.foldable === foldable) last.groups.push({ group, index });
      else runs.push({ key: group.key, foldable, groups: [{ group, index }] });
    });
    return runs;
  }, [groups, foldedReplies, foldedAnswerKey, active]);

  const renderTimelineGroup = useCallback(
    (group: TimelineGroup, index: number) => {
      if (group.kind === 'process') {
        // A finished turn's block can still carry `running` from a snapshot taken
        // while the call was pending — the transcript's result folds into the
        // same row, so no later item replaces it. Only the turn the session is
        // working on shows live state.
        const hasRunning = modelWorking && group.nodes.some((node) => node.kind === 'tool' && node.block.running);
        // Only the turn's single current process group is live: the tail group
        // when it is a process group, otherwise the latest group with a running
        // tool. Stale running flags in earlier groups never light a second one.
        const live = processGroupLive({
          active,
          frozen: Boolean(frozen),
          hasRunning: index === liveGroupIndex && hasRunning,
          isTail: index === liveGroupIndex,
        });
        // Standard opens only the live group while the turn runs: a group the
        // turn has moved past folds as the next one starts, so a long turn
        // stays one open body high. Detailed opens them all; concise none.
        // A manual toggle still wins per group for the life of the turn.
        const bodyOpen = defaultGroupBodyOpen(policy, active, live);
        return (
          <TurnSegment
            key={group.key}
            holdRows={modelWorking && policy.liveGroupBodiesOnly}
            nodes={group.nodes}
            live={live}
            animate={active && (streaming || externalReplying)}
            externalState={externalState}
            // Standard opens the live body while running and every body once
            // the turn is open for reading; concise keeps them closed so an
            // opened turn is still only its outline. Detailed opens all and
            // lifts the reading cap so the whole trace stays on the page.
            defaultOpen={bodyOpen}
            capped={policy.groupBodiesCapped}
            thinkingPreview={policy.thinkingPreview}
            liveDetail={policy.liveDetail}
            awaitingModel={awaitingModel}
            statusOverride={groupStatusOverride}
            liveThinking={liveThinking}
            entering={entering}
            onPreviewFile={onPreviewFile}
            onPreviewImage={onPreviewImage}
            waitingToolIds={pendingToolIds}
            onOpenActivity={onOpenActivity}
            sessionId={sessionId}
            pendingQuestionId={pendingQuestionId}
            onManualToggle={onManualToggle}
          />
        );
      }
      // The plan is progress, not a transcript row: Desktop shows the task list
      // while the turn works and drops it when the turn ends. Here it follows the
      // fold like every other piece of process — the card is inside what the
      // digest hides.
      if (group.kind === 'node' && group.node.kind === 'divider' && group.node.item.kind === 'plan') {
        return (
          <PlanCard key={group.key} item={group.node.item} className={entering.has(group.key) ? 'turn-enter' : ''} />
        );
      }
      // Bookkeeping follows the turn's fold; the display preference still
      // reveals it once the turn is open.
      if (group.kind === 'internal') {
        return (
          <div className={`internal-group${entering.has(group.key) ? ' turn-enter' : ''}`} key={group.key}>
            {group.items.map((item) => (
              <InternalItem
                key={`${sessionId ?? ''}:${item.id}:${item.line ?? 'raw'}`}
                item={item}
                sessionId={sessionId}
              />
            ))}
          </div>
        );
      }
      return (
        <TimelineNodeView
          key={group.key}
          node={group.node}
          enter={entering.has(group.key)}
          liveThinking={liveThinking}
          streaming={streaming}
          waiting={group.node.kind === 'tool' && pendingToolIds.has(group.node.block.id)}
          onPreviewFile={onPreviewFile}
          onPreviewImage={onPreviewImage}
          onUsePrompt={onUsePrompt}
          onOpenSession={onOpenSession}
          onOpenActivity={onOpenActivity}
          sessionId={sessionId}
          pendingQuestionId={pendingQuestionId}
          revealed={revealedId !== null && group.node.kind === 'divider' && group.node.item.id === revealedId}
        />
      );
    },
    [
      active,
      frozen,
      modelWorking,
      lastVisibleGroupIndex,
      liveGroupIndex,
      streaming,
      externalReplying,
      externalState,
      policy.groupBodiesOpen,
      policy.liveGroupBodiesOnly,
      policy.groupBodiesCapped,
      policy.thinkingPreview,
      policy.liveDetail,
      awaitingModel,
      groupStatusOverride,
      liveThinking,
      entering,
      pendingToolIds,
      onPreviewFile,
      onPreviewImage,
      onManualToggle,
      onOpenActivity,
      sessionId,
      onUsePrompt,
      onOpenSession,
      pendingQuestionId,
      revealedId,
    ],
  );

  const timelineContent = useMemo(
    () =>
      timelineRuns.map((run) => {
        const rows = run.groups.map(({ group, index }) => renderTimelineGroup(group, index));
        return {
          key: run.key,
          foldable: run.foldable,
          // The fold wrapper is part of the cached element, so a turn that
          // opens or closes only mounts or drops it.
          content: run.foldable ? <div className="turn-fold-run">{rows}</div> : rows,
        };
      }),
    [timelineRuns, renderTimelineGroup],
  );
  const headerLeaving = handoffLeaving && !active && runningSnapshotRef.current !== null;
  const headerSnapshot = runningSnapshotRef.current;
  const snapshotElapsed = elapsedLabelRef.current;

  return (
    <div
      className={`focus-group${revealed ? ' revealed' : ''}${active ? ' live' : ''}`}
      data-message-id={messageId}
      data-turn-id={turnId ?? undefined}
      data-transcript-row={rowKey}
    >
      <div className="message message-assistant">
        {showControl && (
          <div className="turn-running-block">
            <button
              ref={controlRef}
              type="button"
              className={
                active ? `turn-running${canToggle ? '' : ' static'}` : `turn-digest${canToggle ? '' : ' static'}`
              }
              aria-expanded={canToggle ? open : undefined}
              tabIndex={canToggle ? 0 : -1}
              onClick={canToggle ? toggle : undefined}
            >
              <span className="turn-head-layers">
                <span
                  className={runningLayerClass(headerLeaving ? 'is-leaving' : '')}
                  aria-hidden={active ? undefined : true}
                >
                  {active ? (
                    <>
                      {externalWaiting && (
                        <span className="turn-running-status" aria-hidden>
                          <QuestionIcon size={14} className="focus-waiting" />
                        </span>
                      )}
                      {header.kind === 'frozen-waiting' ? (
                        <>
                          <span className="turn-running-label" role="status" aria-live="polite">
                            {header.label}
                          </span>
                          {header.workedText && <span className="message-worked">{header.workedText}</span>}
                        </>
                      ) : header.kind === 'frozen-cancelled' ? (
                        <span className="turn-running-label" role="status" aria-live="polite">
                          {header.text}
                        </span>
                      ) : (
                        <>
                          {header.kind === 'working' && header.label && (
                            <span className="turn-running-label" role="status" aria-live="polite">
                              {header.label}
                            </span>
                          )}
                          <Elapsed
                            active
                            startMs={startNumber}
                            activeMs={turnActiveMs}
                            activeAt={turnActiveAt}
                            fallbackMs={0}
                            onLabel={handleElapsedLabel}
                          />
                        </>
                      )}
                      {activeSource && <span className="turn-running-source">{t`由 ${activeSource} 发起`}</span>}
                    </>
                  ) : headerLeaving && headerSnapshot ? (
                    <>
                      {headerSnapshot.externalWaiting && (
                        <span className="turn-running-status" aria-hidden>
                          <QuestionIcon size={14} className="focus-waiting" />
                        </span>
                      )}
                      {headerSnapshot.kind === 'frozen-waiting' ? (
                        <>
                          <span className="turn-running-label">{headerSnapshot.label}</span>
                          {headerSnapshot.workedText && (
                            <span className="message-worked">{headerSnapshot.workedText}</span>
                          )}
                        </>
                      ) : headerSnapshot.kind === 'frozen-cancelled' ? (
                        <span className="turn-running-label">{headerSnapshot.text}</span>
                      ) : (
                        <>
                          {headerSnapshot.label && <span className="turn-running-label">{headerSnapshot.label}</span>}
                          {snapshotElapsed && <span className="message-worked">{snapshotElapsed}</span>}
                        </>
                      )}
                      {headerSnapshot.activeSource && (
                        <span className="turn-running-source">{t`由 ${headerSnapshot.activeSource} 发起`}</span>
                      )}
                    </>
                  ) : null}
                </span>
                <span
                  className={`turn-head-layer turn-digest-layer${active ? '' : ' is-active'}`}
                  aria-hidden={active ? true : undefined}
                >
                  <span className="turn-digest-status">
                    <span className="turn-digest-label">{digestText}</span>
                  </span>
                </span>
              </span>
              {canToggle && (
                <span className="turn-head-caret" aria-hidden>
                  <ChevronDown size={14} />
                </span>
              )}
            </button>
            {active && waitingNote && <div className="turn-waiting-note">{waitingNote}</div>}
          </div>
        )}
        {hasTimeline && (
          <TurnViewContext.Provider value={viewStore}>
            <div className="turn-timeline">
              {timelineContent.map((run) =>
                run.foldable && !open ? null : <Fragment key={run.key}>{run.content}</Fragment>,
              )}
            </div>
          </TurnViewContext.Provider>
        )}
        {changes && turnId && (
          <TurnChangesCard
            changes={changes}
            turnId={turnId}
            onOpen={onOpenTurnReview}
            onPreviewDiff={onPreviewTurnDiff}
          />
        )}
        {!active && footerActions.length > 0 && <div className="message-footer">{footerActions}</div>}
        {wrapUps.length > 0 && (
          <div className="turn-wrapups">
            {wrapUps.map((item) => (
              <WrapUpCard key={item.id} item={item} onUsePrompt={onUsePrompt} followUpText={followUpText} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

type TurnViewProps = Parameters<typeof TurnViewImpl>[0];

/** The activity fields a row draws; everything else is only for opening it. */
function sameActivity(prev: TurnActivity, next: TurnActivity): boolean {
  return (
    prev.kind === next.kind &&
    prev.label === next.label &&
    prev.status === next.status &&
    prev.startedAt === next.startedAt &&
    prev.durationMs === next.durationMs &&
    prev.toolUses === next.toolUses &&
    prev.summary === next.summary &&
    prev.prompt === next.prompt &&
    prev.agentId === next.agentId &&
    (prev.agent === null) === (next.agent === null) &&
    (prev.task === null) === (next.task === null) &&
    prev.task?.taskId === next.task?.taskId &&
    prev.task?.taskType === next.task?.taskType &&
    prev.task?.progress === next.task?.progress &&
    prev.agent?.status === next.agent?.status
  );
}

/**
 * A task's progress updates arrive every few hundred milliseconds and rebuild
 * the session-wide `activities` map. That must not re-render every turn: only
 * the turns whose own tool calls changed need it.
 */
function turnViewEqual(prev: TurnViewProps, next: TurnViewProps): boolean {
  for (const key of new Set([...Object.keys(prev), ...Object.keys(next)])) {
    const prop = key as keyof TurnViewProps;
    if (prop === 'activities') continue;
    if (prop === 'parts') {
      // groupTurns allocates new arrays each call; compare the content so a
      // token that only moved the live turn does not re-render every turn.
      if (!sameTurnParts(prev.parts, next.parts)) return false;
      continue;
    }
    if (!Object.is(prev[prop], next[prop])) return false;
  }
  if (prev.activities === next.activities) return true;
  for (const part of prev.parts) {
    if (part.kind !== 'items') continue;
    for (const item of part.items) {
      if (item.kind !== 'assistant') continue;
      for (const block of item.blocks) {
        if (block.kind !== 'tool') continue;
        const before = prev.activities?.get(block.id);
        const after = next.activities?.get(block.id);
        if (before === after) continue;
        if (!before || !after || !sameActivity(before, after)) return false;
      }
    }
  }
  return true;
}

export const TurnView = memo(TurnViewImpl, turnViewEqual);

export function TurnMeta({
  aborted,
  error,
  code,
  detail,
  rowKey,
}: {
  aborted?: boolean;
  error?: string | null;
  code?: ServerErrorCode;
  detail?: string;
  rowKey?: string;
}) {
  // Subscribe: the failure line translates at render time, so it must repaint
  // when the language changes.
  useLocale();
  // A cancelled turn is reported on the turn itself ("已取消" + "已取消").
  // The runner suppresses the CLI's interrupt diagnostic, so an error here is
  // a real failure and keeps its inline detail.
  if (aborted || !error) return null;
  const text = errorText(code, error, detail);
  return (
    <div className="turn-meta error" data-transcript-row={rowKey}>
      {t`本轮失败`}
      <Tip text={text} side="top" wide>
        <span className="turn-error">{text}</span>
      </Tip>
    </div>
  );
}
