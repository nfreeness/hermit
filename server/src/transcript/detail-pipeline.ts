import type { BackgroundTaskInfo, Item, SessionDetail, SessionDetailDelta, SessionSummary } from '@hermit/protocol';
import { itemWireBytes, resolvePageQuery, resolvePageWindow, type PageSource } from '../http/session-page.js';
import {
  mergeSummaryFromSnapshot,
  sessionTaskViewFromSnapshot,
  settleSnapshotTasks,
  type TranscriptDynamicSnapshot,
} from './detail-merge.js';

/** Raw transcript state a detail job starts from before dynamic overlay. */
export interface ParsedDetailBase {
  summary: SessionSummary;
  items: Item[];
  turns?: SessionDetail['turns'];
  branches?: SessionDetail['branches'];
  tasks?: BackgroundTaskInfo[];
  historyTruncated?: boolean;
}

export interface DetailQueryInput {
  after?: string | null;
  before?: string | null;
  around?: string | null;
  limit?: string | null;
  maxBytes?: string | null;
}

export type DetailPipelineResponse =
  | SessionDetail
  | SessionDetailDelta
  | ({
      summary: SessionSummary;
      after: null;
      items: [];
      branches: SessionDetail['branches'];
      reset: true;
    } & Partial<SessionDetailDelta>);

/**
 * Item access for the detail pipeline. Full parses wrap an array; compact
 * indexes expose metadata and materialize slices or individual rows lazily by
 * byte range, so pagination never needs the whole item list.
 */
export interface DetailItemSource {
  length: number;
  idAt(index: number): string;
  kindAt(index: number): Item['kind'];
  turnIdAt(index: number): string | null;
  rawAt(index: number): Item;
  rawSlice(start: number, end: number): Item[];
  rawBytesAt(index: number): number;
}

export function arrayDetailSource(items: Item[]): DetailItemSource {
  return {
    length: items.length,
    idAt: (index) => items[index]?.id ?? '',
    kindAt: (index) => items[index]?.kind ?? 'internal',
    turnIdAt: (index) => {
      const turnId = (items[index] as { turnId?: unknown } | undefined)?.turnId;
      return typeof turnId === 'string' && turnId ? turnId : null;
    },
    rawAt: (index) => items[index]!,
    rawSlice: (start, end) => items.slice(start, end),
    rawBytesAt: (index) => itemWireBytes(items[index]!),
  };
}

/**
 * The single detail transformation shared by the interactive worker and pure
 * tests. It folds the request-start dynamic snapshot into the transcript
 * summary, settles tasks, strips internal raw payloads, marks pending tools on
 * an external turn, then computes pagination / delta slices on the complete
 * transformed list. The main thread never merges or transforms items again.
 */
export function buildDetailResponse(
  base: ParsedDetailBase,
  snapshot: TranscriptDynamicSnapshot,
  query: DetailQueryInput,
  resumedAt?: ReadonlyMap<string, string>,
): DetailPipelineResponse {
  return buildDetailResponseFromSource(
    {
      summary: base.summary,
      ...(base.turns ? { turns: base.turns } : {}),
      ...(base.branches ? { branches: base.branches } : {}),
      ...(base.tasks ? { tasks: base.tasks } : {}),
      ...(base.historyTruncated ? { historyTruncated: true } : {}),
    },
    arrayDetailSource(base.items),
    snapshot,
    query,
    resumedAt,
  );
}

/** Apply the dynamic pending-tool overlay and static internal-raw stripping. */
export function transformDetailItem(raw: Item, external: boolean, lastTurnId: string | null): Item {
  let item = raw;
  if (external && lastTurnId && item.kind === 'assistant' && item.turnId === lastTurnId) {
    const pending = item.blocks.some((block) => block.kind === 'tool' && !('result' in block));
    if (pending) {
      item = {
        ...item,
        blocks: item.blocks.map((block) =>
          block.kind === 'tool' && !('result' in block) ? ({ ...block, running: true } as typeof block) : block,
        ),
      };
    }
  }
  if (item.kind === 'internal' && item.raw !== undefined) {
    const { raw: _raw, ...rest } = item;
    item = rest as Item;
  }
  return item;
}

/** Source-based detail pipeline used by both full arrays and compact indexes. */
export function buildDetailResponseFromSource(
  base: Omit<ParsedDetailBase, 'items'>,
  source: DetailItemSource,
  snapshot: TranscriptDynamicSnapshot,
  query: DetailQueryInput,
  resumedAt?: ReadonlyMap<string, string>,
): DetailPipelineResponse {
  const summary = mergeSummaryFromSnapshot(base.summary, snapshot, snapshot.backgroundOwned === true);
  const settledTasks = settleSnapshotTasks(base.tasks, snapshot, resumedAt);
  const taskView = sessionTaskViewFromSnapshot(settledTasks, snapshot);
  const tasksStale = taskView.tasksStale;
  const external = summary.running === true && summary.runningSource !== 'hermit';

  let lastTurnId: string | null = null;
  if (external) {
    for (let i = source.length - 1; i >= 0; i -= 1) {
      const turnId = source.turnIdAt(i);
      if (turnId) {
        lastTurnId = turnId;
        break;
      }
    }
  }
  const transform = (raw: Item): Item => transformDetailItem(raw, external, lastTurnId);
  const transformedSlice = (start: number, end: number): Item[] => source.rawSlice(start, end).map(transform);
  const mayTransform = (index: number): boolean => {
    const kind = source.kindAt(index);
    if (kind === 'internal') return true;
    return Boolean(external && lastTurnId && kind === 'assistant' && source.turnIdAt(index) === lastTurnId);
  };
  const pageSource: PageSource = {
    length: source.length,
    idAt: (index) => source.idAt(index),
    kindAt: (index) => source.kindAt(index),
    bytesAt: (index) => {
      // Rows the dynamic transform cannot touch keep the stored wire size and
      // avoid materializing the compact item just to measure it.
      if (!mayTransform(index)) return source.rawBytesAt(index);
      const raw = source.rawAt(index);
      const transformed = transform(raw);
      return transformed === raw ? source.rawBytesAt(index) : itemWireBytes(transformed);
    },
    slice: transformedSlice,
  };

  const after = typeof query.after === 'string' && query.after ? query.after : null;
  if (after) {
    let index = -1;
    for (let i = 0; i < source.length; i += 1) {
      if (source.idAt(i) === after) {
        index = i;
        break;
      }
    }
    if (index < 0) {
      return {
        summary,
        after: null,
        items: [],
        branches: base.branches ?? [],
        reset: true,
      };
    }
    const delta: SessionDetailDelta = {
      summary,
      after,
      items: transformedSlice(index, source.length),
      ...(base.turns ? { turns: base.turns } : {}),
      tasks: taskView.tasks ?? [],
      tasksStale,
      tasksComplete: true,
      branches: base.branches ?? [],
    };
    const updated: Item[] = [];
    for (let i = source.length - 1; i >= 0; i -= 1) {
      if (source.kindAt(i) !== 'plan') continue;
      if (i < index) updated.push(transform(source.rawAt(i)));
      break;
    }
    for (let i = source.length - 1; i >= 0; i -= 1) {
      if (source.kindAt(i) !== 'assistant') continue;
      if (i < index) updated.push(transform(source.rawAt(i)));
      break;
    }
    if (updated.length > 0) delta.updatedItems = updated;
    return delta;
  }
  const pageQuery = resolvePageQuery(query as Record<string, unknown>);
  if (pageQuery.before || pageQuery.limit !== null || pageQuery.maxBytes !== null || pageQuery.around) {
    const window = resolvePageWindow(pageSource, pageQuery);
    const payload: SessionDetail = {
      summary,
      items: window.reset ? [] : transformedSlice(window.start, window.end),
      ...(base.turns ? { turns: base.turns } : {}),
      ...(taskView.tasks ? { tasks: taskView.tasks } : {}),
      ...(tasksStale ? { tasksStale: true } : {}),
      tasksComplete: true,
      branches: base.branches ?? [],
      ...(base.historyTruncated ? { historyTruncated: true } : {}),
      ...(window.reset ? { reset: true } : { hasMoreBefore: window.hasMoreBefore, before: window.before }),
    };
    return payload;
  }
  return {
    summary,
    items: transformedSlice(0, source.length),
    ...(base.turns ? { turns: base.turns } : {}),
    ...(taskView.tasks ? { tasks: taskView.tasks } : {}),
    ...(tasksStale ? { tasksStale: true } : {}),
    tasksComplete: true,
    branches: base.branches ?? [],
    ...(base.historyTruncated ? { historyTruncated: true } : {}),
  };
}
