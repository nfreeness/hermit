import type { Item } from '@hermit/protocol';
import { mergeAssistantItem } from './runs';

/**
 * Structural row descriptors.
 *
 * The transcript and each run publish a lightweight descriptor per row: the
 * fields grouping, merging and scrolling need (identity, turn, kind, user text,
 * question signature, tool ids). A streamed text delta changes only the item
 * entity, never its descriptor, so structure snapshots stay still on the token
 * path while row components subscribe to the item they render.
 */
export interface RowDesc {
  id: string;
  kind: Item['kind'];
  turnId: string | null;
  /** Assistant message id (or question message id), for assistant merging. */
  messageId: string | null;
  timestamp: string | null;
  /** Client-only notice folded from a run. */
  local: boolean;
  /** User prompt text, used for content dedupe and title fallback. */
  text: string | null;
  /** Question tool_use id. */
  toolUseId: string | null;
  /** Question signature (`q:` + joined question text). */
  questionSig: string | null;
  /** Assistant tool block ids. */
  toolIds: readonly string[];
  /** Assistant non-tool block count (text/thinking). */
  otherBlocks: number;
  /** User row carries images (preview fallback label). */
  hasImages: boolean;
}

const EMPTY_TOOLS: readonly string[] = Object.freeze([]);

export function questionSignature(item: Extract<Item, { kind: 'question' }>): string {
  return `q:${item.questions.map((question) => question.question).join('|')}`;
}

export function descFromItem(item: Item): RowDesc {
  const base = {
    id: item.id,
    kind: item.kind,
    turnId: item.turnId ?? null,
    timestamp: item.timestamp ?? null,
    local: item.kind === 'notice' && item.local === true,
    text: item.kind === 'user' ? item.text : null,
    toolUseId: item.kind === 'question' ? (item.toolUseId ?? null) : null,
    questionSig: item.kind === 'question' ? questionSignature(item) : null,
    toolIds: EMPTY_TOOLS,
    otherBlocks: 0,
    messageId: null as string | null,
    hasImages: item.kind === 'user' && (item.images?.length ?? 0) > 0,
  };
  if (item.kind === 'assistant') {
    const tools: string[] = [];
    let other = 0;
    for (const block of item.blocks) {
      if (block.kind === 'tool') tools.push(block.id);
      else other += 1;
    }
    return {
      ...base,
      messageId: item.messageId ?? null,
      toolIds: tools.length === 0 ? EMPTY_TOOLS : Object.freeze(tools),
      otherBlocks: other,
    };
  }
  if (item.kind === 'question') return { ...base, messageId: item.messageId ?? null };
  return base;
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function sameRowDesc(a: RowDesc, b: RowDesc): boolean {
  return (
    a === b ||
    (a.id === b.id &&
      a.kind === b.kind &&
      a.turnId === b.turnId &&
      a.messageId === b.messageId &&
      a.timestamp === b.timestamp &&
      a.local === b.local &&
      a.text === b.text &&
      a.toolUseId === b.toolUseId &&
      a.questionSig === b.questionSig &&
      a.otherBlocks === b.otherBlocks &&
      a.hasImages === b.hasImages &&
      sameStringArray(a.toolIds, b.toolIds))
  );
}

export interface LiveRowRef {
  runId: string;
  desc: RowDesc;
}

/**
 * A merged row descriptor: which transcript and/or run item supplies its
 * content. The row resolves to an Item through `resolveViewRowItem`.
 */
export interface ViewRow {
  /** Stable React/virtualizer key: the transcript id when one exists. */
  key: string;
  desc: RowDesc;
  detailId: string | null;
  liveRunId: string | null;
  liveItemId: string | null;
  merged: 'assistant' | 'question' | null;
}

function detailRow(desc: RowDesc): ViewRow {
  return {
    key: desc.id,
    desc,
    detailId: desc.id,
    liveRunId: null,
    liveItemId: null,
    merged: null,
  };
}

function liveRow(ref: LiveRowRef): ViewRow {
  return {
    key: ref.desc.id,
    desc: ref.desc,
    detailId: null,
    liveRunId: ref.runId,
    liveItemId: ref.desc.id,
    merged: null,
  };
}

function assistantKeyOf(desc: RowDesc): string {
  return desc.kind === 'assistant' ? (desc.messageId ?? desc.id) : desc.id;
}

function sameUserDesc(a: RowDesc, b: RowDesc): boolean {
  if (a.kind !== 'user' || b.kind !== 'user') return false;
  if (a.text !== b.text) return false;
  if (!a.timestamp || !b.timestamp) return true;
  const at = new Date(a.timestamp).getTime();
  const bt = new Date(b.timestamp).getTime();
  if (!Number.isFinite(at) || !Number.isFinite(bt)) return true;
  return Math.abs(at - bt) < 120_000;
}

export function questionToolsOf(rows: readonly RowDesc[]): Set<string> {
  const tools = new Set<string>();
  for (const row of rows) {
    if (row.kind === 'question' && row.toolUseId) tools.add(row.toolUseId);
  }
  return tools;
}

export function viewRowQuestionTools(rows: readonly ViewRow[]): Set<string> {
  const tools = new Set<string>();
  for (const row of rows) {
    if (row.desc.kind === 'question' && row.desc.toolUseId) tools.add(row.desc.toolUseId);
  }
  return tools;
}

/**
 * Merge live run rows into the transcript window, mirroring `mergeItems` at
 * descriptor granularity. Content merging (assistant blocks, question answers)
 * happens later in `resolveViewRowItem` for the single affected row.
 */
export function mergeViewRows(
  detailRows: readonly RowDesc[],
  liveRows: readonly LiveRowRef[],
  options: { userDedupe?: 'content' | 'id'; leadUserIds?: ReadonlySet<string> } = {},
): ViewRow[] {
  if (liveRows.length === 0) return detailRows.map(detailRow);
  const userDedupe = options.userDedupe ?? 'content';
  const ids = new Set(detailRows.map((row) => row.id));
  const detailUserIds = new Set(detailRows.filter((row) => row.kind === 'user').map((row) => row.id));
  const assistantPositions = new Map<string, number>();
  const questionTools = questionToolsOf(detailRows);
  detailRows.forEach((row, index) => {
    if (row.kind === 'assistant') assistantPositions.set(assistantKeyOf(row), index);
    if (row.kind === 'question' && row.toolUseId) questionTools.add(row.toolUseId);
  });

  const liveDescs = liveRows.map((ref) => ref.desc);
  let suffixStart = Math.max(0, detailRows.length - liveDescs.length - 4);
  const firstLiveUser = liveDescs.find((row) => row.kind === 'user');
  if (firstLiveUser) {
    for (let i = detailRows.length - 1; i >= 0; i -= 1) {
      const existing = detailRows[i];
      if (existing && existing.kind === 'user' && sameUserDesc(existing, firstLiveUser)) {
        suffixStart = i;
        break;
      }
    }
  }

  const questionPositions = new Map<string, number>();
  const questionSignatures = new Map<string, number[]>();
  detailRows.forEach((row, index) => {
    if (row.kind !== 'question') return;
    if (row.toolUseId) questionPositions.set(row.toolUseId, index);
    if (index < suffixStart) return;
    if (!row.questionSig) return;
    const positions = questionSignatures.get(row.questionSig) ?? [];
    positions.push(index);
    questionSignatures.set(row.questionSig, positions);
  });
  const mergedQuestions = new Set<number>();
  for (const row of liveDescs) {
    if (row.kind === 'question' && row.toolUseId) questionTools.add(row.toolUseId);
  }

  let leadPosition: number | undefined;
  if (options.leadUserIds && options.leadUserIds.size > 0) {
    for (const row of liveDescs) {
      if (row.kind !== 'assistant') continue;
      const position = assistantPositions.get(assistantKeyOf(row));
      if (position === undefined) continue;
      const turnId = detailRows[position]?.turnId;
      let start = position;
      while (turnId != null && start > 0 && detailRows[start - 1]?.turnId === turnId) start -= 1;
      if (leadPosition === undefined || start < leadPosition) leadPosition = start;
    }
  }

  const merged: ViewRow[] = detailRows.map(detailRow);
  const leads: ViewRow[] = [];
  for (const ref of liveRows) {
    const desc = ref.desc;
    if (desc.kind === 'user') {
      const duplicate =
        userDedupe === 'id' ? detailUserIds.has(desc.id) : detailRows.some((existing) => sameUserDesc(existing, desc));
      if (duplicate) continue;
      if (leadPosition !== undefined && options.leadUserIds?.has(desc.id)) {
        leads.push(liveRow(ref));
        continue;
      }
    }
    if (desc.kind === 'assistant') {
      const position = assistantPositions.get(assistantKeyOf(desc));
      if (position !== undefined) {
        const existing = merged[position];
        if (existing && existing.desc.kind === 'assistant') {
          merged[position] = {
            ...existing,
            liveRunId: ref.runId,
            liveItemId: desc.id,
            merged: 'assistant',
          };
        }
        continue;
      }
      const onlyQuestionTools =
        desc.otherBlocks === 0 && desc.toolIds.length > 0 && desc.toolIds.every((id) => questionTools.has(id));
      if (onlyQuestionTools) continue;
      if (ids.has(desc.id)) continue;
      ids.add(desc.id);
      merged.push(liveRow(ref));
      continue;
    }
    if (desc.kind === 'question') {
      const position =
        (desc.toolUseId ? questionPositions.get(desc.toolUseId) : undefined) ??
        (desc.questionSig
          ? questionSignatures.get(desc.questionSig)?.find((index) => !mergedQuestions.has(index))
          : undefined);
      if (position !== undefined) {
        mergedQuestions.add(position);
        const existing = merged[position];
        if (existing && existing.desc.kind === 'question') {
          merged[position] = {
            ...existing,
            liveRunId: ref.runId,
            liveItemId: desc.id,
            merged: 'question',
          };
        }
        continue;
      }
      if (ids.has(desc.id)) continue;
      ids.add(desc.id);
      merged.push(liveRow(ref));
      continue;
    }
    if (ids.has(desc.id)) continue;
    ids.add(desc.id);
    merged.push(liveRow(ref));
  }
  if (leadPosition !== undefined && leads.length > 0) merged.splice(leadPosition, 0, ...leads);
  return merged;
}

/** Trim descriptors at an edit anchor, mirroring `trimFromEdit`. */
export function trimDescFromEdit(rows: readonly RowDesc[], editFrom: string, editFromAt?: string): RowDesc[] {
  const index = rows.findIndex((row) => row.id === editFrom);
  if (index !== -1) return rows.slice(0, index);
  if (!editFromAt) return rows.slice();
  const editedAt = Date.parse(editFromAt);
  if (!Number.isFinite(editedAt)) return rows.slice();
  const later = rows.findIndex((row) => {
    if (!row.timestamp) return false;
    const at = Date.parse(row.timestamp);
    return Number.isFinite(at) && at >= editedAt;
  });
  return later === -1 ? rows.slice() : rows.slice(0, later);
}

export function lastServerDesc(rows: readonly RowDesc[]): RowDesc | undefined {
  for (let at = rows.length - 1; at >= 0; at -= 1) {
    const row = rows[at];
    if (row && !row.local) return row;
  }
  return undefined;
}

/**
 * Resolve one merged row to its current Item. Detail-only rows return the
 * transcript item, live-only rows the run item (with question tool blocks
 * filtered), and merged rows the same field merge `mergeItems` performs.
 */
export function resolveViewRowItem(
  row: ViewRow,
  detailItem: Item | undefined,
  liveItem: Item | undefined,
  questionTools: ReadonlySet<string>,
): Item | undefined {
  if (row.merged === 'assistant' && detailItem?.kind === 'assistant' && liveItem?.kind === 'assistant') {
    return mergeAssistantItem(detailItem, liveItem, questionTools as Set<string>);
  }
  if (row.merged === 'question' && detailItem?.kind === 'question' && liveItem?.kind === 'question') {
    return {
      ...detailItem,
      ...(liveItem.answers ? { answers: liveItem.answers } : {}),
      ...(liveItem.annotations ? { annotations: liveItem.annotations } : {}),
      ...(liveItem.skipped ? { skipped: true } : {}),
      ...(liveItem.rejected ? { rejected: true } : {}),
    };
  }
  if (detailItem) return detailItem;
  if (!liveItem) return undefined;
  if (liveItem.kind === 'assistant') {
    const blocks = liveItem.blocks.filter((block) => !(block.kind === 'tool' && questionTools.has(block.id)));
    if (blocks.length === 0) return undefined;
    return blocks.length === liveItem.blocks.length ? liveItem : { ...liveItem, blocks };
  }
  return liveItem;
}

export type RowPart = { kind: 'items'; rows: ViewRow[] } | { kind: 'divider'; row: ViewRow };

export interface RowTurnEntry {
  kind: 'turn';
  id: string;
  parts: RowPart[];
  turnId: string | null;
  startedAt: string | null;
}

export interface RowSingleEntry {
  kind: 'single';
  row: ViewRow;
}

export type RowRenderEntry = RowTurnEntry | RowSingleEntry;

interface TurnLookup {
  get(id: string): { startedAt: string | null } | undefined;
}

/** `groupTurns` over descriptors: same grouping rules, no item content read. */
export function groupRowTurns(rows: readonly ViewRow[], turnsById?: TurnLookup): RowRenderEntry[] {
  const out: RowRenderEntry[] = [];
  let parts: RowPart[] = [];
  let turnId: string | null = null;

  const flush = () => {
    if (parts.length === 0) return;
    const firstItem = parts.find((part) => part.kind === 'items');
    const id = firstItem?.kind === 'items' ? (firstItem.rows[0]?.key ?? String(parts.length)) : String(parts.length);
    out.push({
      kind: 'turn',
      id: `turn:${id}`,
      parts,
      turnId,
      startedAt: turnId ? (turnsById?.get(turnId)?.startedAt ?? null) : null,
    });
    parts = [];
  };

  for (const row of rows) {
    const desc = row.desc;
    if (desc.kind === 'assistant') {
      if ((desc.turnId ?? null) !== turnId) {
        flush();
        turnId = desc.turnId ?? null;
      }
      const last = parts[parts.length - 1];
      if (last?.kind === 'items') last.rows.push(row);
      else parts.push({ kind: 'items', rows: [row] });
      continue;
    }
    const insideTurn = parts.length > 0 && parts.some((part) => part.kind === 'items');
    const isTurnDivider =
      desc.kind === 'compact' ||
      desc.kind === 'recap' ||
      desc.kind === 'notice' ||
      desc.kind === 'question' ||
      desc.kind === 'plan' ||
      desc.kind === 'wrap_up' ||
      desc.kind === 'user';
    const unownedNotice = desc.kind === 'notice' && desc.turnId == null && turnId === null;
    if (
      insideTurn &&
      (desc.kind === 'internal' || (isTurnDivider && ((turnId !== null && desc.turnId === turnId) || unownedNotice)))
    ) {
      parts.push({ kind: 'divider', row });
      continue;
    }
    flush();
    if (desc.kind === 'user') turnId = desc.turnId ?? turnId;
    out.push({ kind: 'single', row });
  }
  flush();
  return out;
}

export function rowRenderKey(entry: RowRenderEntry, turnCounts: ReadonlyMap<string, number>): string {
  if (entry.kind === 'single') return entry.row.key;
  if (entry.turnId && turnCounts.get(entry.turnId) === 1) return `turn:${entry.turnId}`;
  return entry.id;
}

export function lastOpenQuestionDesc(rows: readonly ViewRow[]): ViewRow | null {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (row?.desc.kind === 'question') return row;
  }
  return null;
}
