import type { AssistantPhase, Block, FoldedReplies, Item, TimelineDetail, TurnChanges } from '@hermit/protocol';
import { fileMentionLabel, fileMentionSegments } from '@hermit/protocol/file-mention';
import { sessionReferenceSegments } from '@hermit/protocol/session-reference';
import { errorText } from '../i18n/server-errors';
import {
  closingAnswerKey,
  defaultGroupBodyOpen,
  defaultTurnOpen,
  foldableGroup,
  turnPresentation,
} from '../state/turnFold';
import { liveProcessGroupIndex } from '../utils/processActivity';
import { questionReply } from '../utils/questionReply';
import { markdownPlainBlocks } from '../utils/markdownText';
import { transcriptNoticeText, type TranscriptNoticeKey } from '../utils/transcriptNotice';
import { turnChangesNote } from '../utils/turnChanges';

/**
 * Data-indexed find for the transcript.
 *
 * Counting and navigation must see the text the page actually renders: the
 * rendered Markdown (not its source), only rows/process that are visible in
 * the current fold and disclosure state, and no controls or chrome. Mounted
 * rows read that text from the DOM (the same collector the highlighter uses);
 * unmounted rows of a virtualized transcript derive it from the item data with
 * the same rules and the default (un-toggled) fold state they would mount
 * with. Both paths share one identity: matches are numbered continuously per
 * rendered row key (`rowKey:ordinal`), so a turn row holding several items
 * maps index hits to the exact rendered occurrence.
 */

export const MAX_FIND_MATCHES = 500;

export interface FindBlock {
  itemId: string | null;
  text: string;
}

export interface FindIndexRow {
  rowKey: string;
  blocks: readonly FindBlock[];
}

export interface IndexFindMatch {
  /** Stable across recomputes while the indexed text is unchanged. */
  key: string;
  rowKey: string;
  itemId: string | null;
  blockIndex: number;
  at: number;
  length: number;
  /** Occurrence ordinal within the rendered row (DOM order, across its items). */
  ordinal: number;
}

const WRAPUP_DISMISSED_KEY = 'hermit.dismissed-wrapups';

function readDismissedWrapUps(): Set<string> {
  try {
    if (typeof localStorage === 'undefined') return new Set();
    const raw = localStorage.getItem(WRAPUP_DISMISSED_KEY);
    const value: unknown = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []);
  } catch {
    return new Set();
  }
}

function block(itemId: string | null, text: string): FindBlock {
  return { itemId, text };
}

/**
 * Plain text of a user prompt as the bubble renders it: file mentions show
 * their inline name instead of the wire spelling, and a session mention is an
 * interactive chip (a button) that the DOM collector skips as chrome.
 */
function promptPlainText(text: string): string {
  let out = '';
  for (const segment of sessionReferenceSegments(text)) {
    if (segment.kind === 'reference') continue;
    for (const piece of fileMentionSegments(segment.text)) {
      out += piece.kind === 'reference' ? fileMentionLabel(piece.path, piece.fileKind) : piece.text;
    }
  }
  return out;
}

function userBlocks(item: Extract<Item, { kind: 'user' }>): FindBlock[] {
  if (!item.text) return [];
  const text = promptPlainText(item.text);
  return text ? [block(item.id, text)] : [];
}

function noticeBlocks(item: Extract<Item, { kind: 'notice' }>): FindBlock[] {
  // The row renders the localized text for a coded notice; index that, not the
  // server's fallback wording.
  const text = item.code ? errorText(item.code, item.text, item.detail) : item.text;
  return text ? [block(item.id, text)] : [];
}

function todoBlocks(blockValue: Extract<Block, { kind: 'tool' }>): FindBlock[] {
  const input = (blockValue.input ?? {}) as { todos?: { content?: string; status?: string; activeForm?: string }[] };
  const todos = Array.isArray(input.todos) ? input.todos : [];
  const out: FindBlock[] = [];
  for (const todo of todos) {
    const text = todo.status === 'in_progress' && todo.activeForm ? todo.activeForm : (todo.content ?? '');
    if (text) out.push(block(null, text));
  }
  return out;
}

/** Visible text of one assistant block as rendered on its own (all disclosures closed). */
function assistantBlockBlocks(itemId: string, value: Block): FindBlock[] {
  if (value.kind === 'text') return markdownPlainBlocks(value.text).map((text) => block(itemId, text));
  if (value.kind === 'thinking') return [];
  if (value.name === 'AskUserQuestion') return [];
  if (value.name === 'TodoWrite') return todoBlocks(value);
  return [];
}

function planBlocks(itemId: string, plan: Extract<Item, { kind: 'plan' }>['plan']): FindBlock[] {
  const out: FindBlock[] = [];
  const scope = plan.scope?.trim();
  if (scope) out.push(block(itemId, scope));
  for (const entry of plan.items) {
    const content = entry.content.trim();
    if (content) out.push(block(itemId, content));
  }
  return out;
}

function wrapUpBlocks(item: Extract<Item, { kind: 'wrap_up' }>): FindBlock[] {
  const out: FindBlock[] = markdownPlainBlocks(item.recap).map((text) => block(item.id, text));
  const ask = item.ask?.trim();
  if (ask) out.push(block(item.id, ask));
  return out;
}

/**
 * Visible text blocks of one standalone row item, in rendered order, with the
 * default disclosure state (collapsed bodies and closed cards contribute
 * nothing).
 */
export function searchableBlocks(item: Item): string[] {
  return itemSearchBlocks(item).map((entry) => entry.text);
}

export function itemSearchBlocks(item: Item): FindBlock[] {
  switch (item.kind) {
    case 'user':
      return userBlocks(item);
    case 'assistant': {
      const out: FindBlock[] = [];
      for (const entry of item.blocks) out.push(...assistantBlockBlocks(item.id, entry));
      return out;
    }
    case 'notice':
      return noticeBlocks(item);
    case 'recap':
      return markdownPlainBlocks(item.text).map((text) => block(item.id, text));
    case 'agent_message':
      return markdownPlainBlocks(item.text).map((text) => block(item.id, text));
    case 'compact':
      // The compact summary is only mounted once the reader opens the card.
      return [];
    case 'plan':
      return planBlocks(item.id, item.plan);
    case 'wrap_up':
      return readDismissedWrapUps().has(item.id) ? [] : wrapUpBlocks(item);
    case 'question':
      // QuestionRow is a closed disclosure by default; its head is chrome.
      return [];
    case 'internal':
      return [];
    default:
      return [];
  }
}

export interface TurnSearchContext {
  /** The live turn: its prose never folds and its policy starts from the live default. */
  active: boolean;
  aborted?: boolean;
  /** The turn's file changes; their card footer note is visible text. */
  changes?: TurnChanges;
  timeline: TimelineDetail;
  foldedReplies: FoldedReplies;
}

/**
 * Visible text of a client-side notice row (`notice:history`,
 * `notice:interrupt`). The rows are not view rows, so the caller supplies the
 * keys in rendered order; mounted rows still read their DOM text.
 */
export function transcriptNoticeBlocks(key: TranscriptNoticeKey): FindBlock[] {
  const text = transcriptNoticeText(key);
  return text ? [block(null, text)] : [];
}

interface TurnItem {
  itemId: string;
  item: Item;
}

type TurnNode =
  | { kind: 'text'; key: string; text: string; phase?: AssistantPhase }
  | { kind: 'thinking'; key: string; text: string }
  | { kind: 'tool'; key: string; block: Extract<Block, { kind: 'tool' }> }
  | { kind: 'question'; key: string; item: Extract<Item, { kind: 'question' }> }
  | { kind: 'divider'; key: string; item: Item };

type TurnGroup =
  | { kind: 'node'; key: string; node: TurnNode }
  | { kind: 'process'; key: string; nodes: Exclude<TurnNode, { kind: 'text' | 'divider' }>[] };

/**
 * The rendered timeline of a turn, mirroring `buildTimeline`/`groupTimeline` in
 * the message view: prose merges per phase, tool/thinking/question rows form
 * process runs, and dividers break them.
 */
function buildTurnTimeline(items: readonly TurnItem[]): {
  nodes: TurnNode[];
  groups: TurnGroup[];
  wrapUps: Extract<Item, { kind: 'wrap_up' }>[];
} {
  const nodes: TurnNode[] = [];
  const wrapUps: Extract<Item, { kind: 'wrap_up' }>[] = [];
  let text: Extract<TurnNode, { kind: 'text' }> | null = null;
  let thinking: { key: string; text: string }[] = [];
  const flushText = () => {
    if (!text) return;
    nodes.push(text);
    text = null;
  };
  const flushThinking = () => {
    if (thinking.length === 0) return;
    const first = thinking[0]!;
    nodes.push({ kind: 'thinking', key: first.key, text: thinking.map((entry) => entry.text).join('\n') });
    thinking = [];
  };
  for (const { itemId, item } of items) {
    if (item.kind === 'assistant') {
      item.blocks.forEach((entry, index) => {
        const key = `${itemId}:${index}`;
        if (entry.kind === 'text') {
          if (!entry.text.trim()) return;
          flushThinking();
          if (text && text.phase !== item.phase) flushText();
          if (text) text = { ...text, text: `${text.text}\n\n${entry.text}` };
          else text = { kind: 'text', key: `x:${key}`, text: entry.text, ...(item.phase ? { phase: item.phase } : {}) };
          return;
        }
        if (entry.kind === 'tool' && entry.name === 'AskUserQuestion') return;
        flushText();
        if (entry.kind === 'thinking') {
          if (!entry.text.trim()) return;
          thinking.push({ key, text: entry.text });
          return;
        }
        flushThinking();
        nodes.push({ kind: 'tool', key: `t:${key}`, block: entry });
      });
      continue;
    }
    flushText();
    flushThinking();
    if (item.kind === 'wrap_up') {
      wrapUps.push(item);
      continue;
    }
    if (item.kind === 'internal') continue;
    if (item.kind === 'question') {
      if (questionReply(item, false).state === 'unanswered') continue;
      nodes.push({ kind: 'question', key: `q:${itemId}`, item });
      continue;
    }
    nodes.push({ kind: 'divider', key: `d:${itemId}`, item });
  }
  flushText();
  flushThinking();

  const groups: TurnGroup[] = [];
  let run: Exclude<TurnNode, { kind: 'text' | 'divider' }>[] = [];
  const flushRun = () => {
    if (run.length === 0) return;
    groups.push({ kind: 'process', key: `p:${run[0]!.key}`, nodes: run });
    run = [];
  };
  for (const node of nodes) {
    if (node.kind === 'thinking' || node.kind === 'tool' || node.kind === 'question') {
      run.push(node);
      continue;
    }
    flushRun();
    groups.push({ kind: 'node', key: node.key, node });
  }
  flushRun();
  return { nodes, groups, wrapUps };
}

function foldableFacts(group: TurnGroup) {
  if (group.kind === 'process') return { kind: 'process' as const, key: group.key };
  const node = group.node;
  if (node.kind === 'text') {
    return { kind: 'node' as const, key: node.key, node: { kind: 'text', key: node.key, phase: node.phase } };
  }
  if (node.kind === 'divider') {
    const item = node.item;
    return {
      kind: 'node' as const,
      key: node.key,
      node: {
        kind: 'divider',
        key: node.key,
        item: {
          kind: item.kind,
          ...(item.kind === 'compact' ? { trigger: item.trigger } : {}),
        },
      },
    };
  }
  return { kind: 'node' as const, key: node.key, node: { kind: 'node', key: node.key } };
}

function dividerBlocks(item: Item): FindBlock[] {
  switch (item.kind) {
    case 'user':
      return userBlocks(item);
    case 'notice':
      return noticeBlocks(item);
    case 'recap':
      return markdownPlainBlocks(item.text).map((text) => block(item.id, text));
    case 'agent_message':
      return markdownPlainBlocks(item.text).map((text) => block(item.id, text));
    case 'plan':
      return planBlocks(item.id, item.plan);
    case 'wrap_up':
      return wrapUpBlocks(item);
    case 'compact':
    case 'question':
    case 'internal':
    case 'assistant':
    default:
      return [];
  }
}

/**
 * Visible text blocks of one rendered turn row under its default fold state.
 * Folded turns keep only their conclusion (and the dividers the fold never
 * hides); open turns show prose, dividers and open process bodies, while each
 * row's own disclosure (thinking, tool, question) stays closed.
 */
export function turnSearchBlocks(items: readonly TurnItem[], ctx: TurnSearchContext): FindBlock[] {
  const { nodes, groups, wrapUps } = buildTurnTimeline(items);
  const foldedAnswerKey = closingAnswerKey(nodes);
  const foldable = groups.map((group) =>
    foldableGroup(foldableFacts(group), ctx.foldedReplies, foldedAnswerKey, ctx.active),
  );
  const canToggle = foldable.some(Boolean) && !ctx.aborted;
  const policy = turnPresentation(ctx.timeline);
  const defaultOpen = defaultTurnOpen(ctx.active, policy.liveOpen, policy.finishedOpen);
  const open = canToggle ? defaultOpen : true;

  const lastVisibleGroupIndex = groups.length - 1;
  const liveGroupIndex = ctx.active ? liveProcessGroupIndex(groups, lastVisibleGroupIndex) : -1;

  const out: FindBlock[] = [];
  groups.forEach((group, index) => {
    if (foldable[index] && !open) return;
    if (group.kind === 'process') {
      const live = index === liveGroupIndex;
      const bodyOpen = defaultGroupBodyOpen(policy, ctx.active, live);
      if (!bodyOpen) return;
      for (const node of group.nodes) {
        if (node.kind === 'tool') {
          if (node.block.name === 'TodoWrite') out.push(...todoBlocks(node.block));
        }
        // Thinking, tool and question rows are closed disclosures: their head
        // is chrome and their body is not mounted.
      }
      return;
    }
    const node = group.node;
    if (node.kind === 'text') {
      for (const text of markdownPlainBlocks(node.text)) out.push(block(null, text));
    } else if (node.kind === 'divider') {
      out.push(...dividerBlocks(node.item));
    }
  });
  // The changes card renders after the timeline and before wrap-ups; its
  // footer note is visible text (the card controls are chrome).
  const note = turnChangesNote(ctx.changes);
  if (note) out.push(block(null, note));
  const dismissed = readDismissedWrapUps();
  for (const item of wrapUps) {
    if (dismissed.has(item.id)) continue;
    out.push(...wrapUpBlocks(item));
  }
  return out;
}

export function collectFindIndexMatches(
  rows: readonly FindIndexRow[],
  rawQuery: string,
  limit = MAX_FIND_MATCHES,
): IndexFindMatch[] {
  const query = rawQuery.trim();
  if (!query) return [];
  const needle = query.toLowerCase();
  const matches: IndexFindMatch[] = [];
  // Ordinals belong to the rendered row key, not to one item: several items
  // can share a turn row, and the DOM numbers their matches as one sequence.
  const rowOrdinals = new Map<string, number>();
  for (const row of rows) {
    let blockIndex = 0;
    for (const entry of row.blocks) {
      const text = entry.text;
      if (!text) {
        blockIndex += 1;
        continue;
      }
      const haystack = text.toLowerCase();
      let at = haystack.indexOf(needle);
      while (at >= 0) {
        const ordinal = rowOrdinals.get(row.rowKey) ?? 0;
        rowOrdinals.set(row.rowKey, ordinal + 1);
        matches.push({
          key: `${row.rowKey}:${ordinal}`,
          rowKey: row.rowKey,
          itemId: entry.itemId,
          blockIndex,
          at,
          length: needle.length,
          ordinal,
        });
        if (matches.length >= limit) return matches;
        at = haystack.indexOf(needle, at + Math.max(1, needle.length));
      }
      blockIndex += 1;
    }
  }
  return matches;
}
