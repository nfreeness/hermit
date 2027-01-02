/**
 * The single authority for the newest-turn tail window.
 *
 * A tail window is measured in turns, not individual visible user rows: the
 * newest turn is kept whole whatever the request's soft row/byte budget, older
 * complete turns are added newest-first while they fit, and hard projection /
 * frame limits only ever drop optional evidence or whole older turns. The
 * newest turn itself is never cut; when even it cannot fit, the result is
 * `oversized` so the caller falls back to the general HTTP detail route.
 */
import type { Item } from '@hermit/protocol';
import { transformDetailItem } from './detail-pipeline.js';
import type { TailParseSection } from './tail-ring.js';

export const TAIL_SINGLE_ROW_MAX_BYTES = 512 * 1024;
export const TAIL_PROJECTION_MAX_BYTES = 704 * 1024;
export const TAIL_FRAME_MAX_BYTES = 768 * 1024;
export const TAIL_METADATA_MAX_BYTES = 48 * 1024;

/** Desktop request window. */
export const TAIL_WINDOW_DESKTOP_LIMIT = 400;
export const TAIL_WINDOW_DESKTOP_MAX_BYTES = 384 * 1024;
/** Default window for clients that do not send a window (mobile / old clients). */
export const TAIL_WINDOW_DEFAULT_LIMIT = 80;
export const TAIL_WINDOW_DEFAULT_MAX_BYTES = 128 * 1024;
export const TAIL_WINDOW_MIN_MAX_BYTES = 32 * 1024;
export const TAIL_WINDOW_MAX_LIMIT = 400;
export const TAIL_WINDOW_MAX_MAX_BYTES = 384 * 1024;

export interface TailWindowRequest {
  limit: number;
  maxBytes: number;
}

export const TAIL_CANONICAL_WINDOW: TailWindowRequest = {
  limit: TAIL_WINDOW_MAX_LIMIT,
  maxBytes: TAIL_WINDOW_MAX_MAX_BYTES,
};

/** Normalise a client request: missing fields use defaults, numbers clamp. */
export function normalizeTailWindowRequest(
  request:
    | {
        limit?: unknown;
        maxBytes?: unknown;
      }
    | null
    | undefined = undefined,
): TailWindowRequest {
  const rawLimit = request?.limit;
  const limit =
    typeof rawLimit === 'number' && Number.isFinite(rawLimit)
      ? Math.min(TAIL_WINDOW_MAX_LIMIT, Math.max(1, Math.trunc(rawLimit)))
      : TAIL_WINDOW_DEFAULT_LIMIT;
  const rawMaxBytes = request?.maxBytes;
  const maxBytes =
    typeof rawMaxBytes === 'number' && Number.isFinite(rawMaxBytes)
      ? Math.min(TAIL_WINDOW_MAX_MAX_BYTES, Math.max(TAIL_WINDOW_MIN_MAX_BYTES, Math.trunc(rawMaxBytes)))
      : TAIL_WINDOW_DEFAULT_MAX_BYTES;
  return { limit, maxBytes };
}

export interface TurnUnit {
  start: number;
  end: number;
  turnId?: string;
}

export interface TailWindowAuthOk {
  ok: true;
  /** Undefined only for the no-prompt suffix case (no visible user, no turnId). */
  latest: TurnUnit | null;
  noPrompt: boolean;
}

export interface TailWindowAuthFail {
  ok: false;
  reason: 'incomplete';
  detail: 'unproven-truncation' | 'latest-prompt-missing' | 'latest-turn-cut';
}

export type TailWindowAuth = TailWindowAuthOk | TailWindowAuthFail;

function turnIdOf(item: Item): string | undefined {
  return typeof item.turnId === 'string' && item.turnId ? item.turnId : undefined;
}

function isVisibleItem(item: Item | undefined): boolean {
  return item !== undefined && item.kind !== 'internal';
}

function isVisibleTurnOpener(item: Item | undefined): boolean {
  return item !== undefined && (item.kind === 'user' || item.kind === 'agent_message');
}

/**
 * A turn unit can carry leading internal rows (queue enqueue/dequeue and
 * similar parser bookkeeping) before its opening prompt. The first visible
 * row decides whether the newest unit still opens at a user prompt or peer
 * message.
 */
function startsWithVisibleUser(items: Item[], unit: TurnUnit): boolean {
  for (let i = unit.start; i < unit.end; i += 1) {
    const item = items[i];
    if (!isVisibleItem(item)) continue;
    return isVisibleTurnOpener(item);
  }
  return false;
}

function fallbackUnits(items: Item[]): TurnUnit[] {
  const units: TurnUnit[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    if (isVisibleTurnOpener(item)) {
      units.push({ start: i, end: i + 1 });
    } else if (units.length > 0) {
      units[units.length - 1]!.end = i + 1;
    }
  }
  return units;
}

/**
 * Group items into consecutive turn units by their final `turnId`. Untagged
 * items join the preceding unit (or the first unit when they precede it). With
 * no turn id anywhere, every visible user starts a new unit.
 */
export function groupTurnUnits(items: Item[]): TurnUnit[] {
  if (items.length === 0) return [];
  if (!items.some((item) => turnIdOf(item) !== undefined)) return fallbackUnits(items);
  const units: TurnUnit[] = [];
  let prefix: { start: number; end: number } | null = null;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const turnId = turnIdOf(item);
    if (units.length === 0) {
      if (turnId === undefined) {
        if (prefix === null) prefix = { start: 0, end: i + 1 };
        else prefix.end = i + 1;
        continue;
      }
      if (prefix !== null) {
        units.push({ start: 0, end: i + 1, turnId });
        prefix = null;
      } else {
        units.push({ start: i, end: i + 1, turnId });
      }
      continue;
    }
    const last = units[units.length - 1]!;
    if (turnId === undefined || last.turnId === turnId) {
      last.end = i + 1;
    } else {
      units.push({ start: i, end: i + 1, turnId });
    }
  }
  return units;
}

export function latestTurnUnit(items: Item[]): TurnUnit | null {
  const units = groupTurnUnits(items);
  return units.length > 0 ? units[units.length - 1]! : null;
}

/** A wire-ready item as the static projection carries it. */
export function tailWireItem(item: Item): Item {
  return transformDetailItem(item, false, null);
}

export function tailWireItemBytes(item: Item): number {
  return Buffer.byteLength(JSON.stringify(tailWireItem(item)));
}

function jsonArraySizeFor(count: number, sumBytes: number): number {
  return 2 + sumBytes + Math.max(0, count - 1);
}

export type TailCertifyInput = Pick<
  TailParseSection,
  'items' | 'ringTruncated' | 'untrackedTruncation' | 'droppedTurnIds' | 'droppedUntaggedVisibleUser'
>;

/**
 * Fixed-order ring certification: read-layer truncation is always checked
 * first (even when the ring itself kept every row), then the untruncated ring
 * passes, then the truncated fallback / turn-id rules decide.
 */
export function certifyTailRing(section: TailCertifyInput): TailWindowAuth {
  if (section.untrackedTruncation === true) {
    return { ok: false, reason: 'incomplete', detail: 'unproven-truncation' };
  }
  const items = section.items;
  const latest = latestTurnUnit(items);
  if (latest === null) {
    if (!section.ringTruncated) return { ok: true, latest: null, noPrompt: true };
    return { ok: false, reason: 'incomplete', detail: 'latest-prompt-missing' };
  }
  if (!startsWithVisibleUser(items, latest)) {
    return {
      ok: false,
      reason: 'incomplete',
      detail: latest.turnId === undefined ? 'latest-prompt-missing' : 'latest-turn-cut',
    };
  }
  if (!section.ringTruncated) {
    return { ok: true, latest, noPrompt: false };
  }
  if (latest.turnId === undefined) {
    // Fallback mode: the newest unit itself starts at a retained visible user.
    return { ok: true, latest, noPrompt: false };
  }
  if (section.droppedTurnIds instanceof Set && section.droppedTurnIds.has(latest.turnId)) {
    return { ok: false, reason: 'incomplete', detail: 'latest-turn-cut' };
  }
  if (section.droppedUntaggedVisibleUser === true && latest.start === 0) {
    return { ok: false, reason: 'incomplete', detail: 'latest-turn-cut' };
  }
  return { ok: true, latest, noPrompt: false };
}

export interface TailWindowSelection {
  /** Index in the source item array where the selected window begins. */
  start: number;
  end: number;
  latestStart: number;
  /** Selected unit starts, ascending; the last entry is `latestStart`. */
  unitStarts: number[];
  /** Wire items of `[start, end)`. */
  items: Item[];
  ringTruncated: boolean;
  sourceHasMoreBefore: boolean;
  visibleRows: number;
  /** Number of source items before the selected window. */
  droppedRows: number;
  /** Why older units were not added (diagnostics only). */
  trimReason?: 'unit-budget' | 'barrier';
}

export interface TailWindowSelectionOk {
  ok: true;
  selection: TailWindowSelection;
}

export interface TailWindowFail {
  ok: false;
  reason: 'incomplete' | 'oversized';
  detail: string;
}

export type TailWindowSelectionResult = TailWindowSelectionOk | TailWindowFail;

function singleRowCheck(items: Item[], start: number, end: number): string | null {
  let lastVisible = -1;
  for (let i = end - 1; i >= start; i -= 1) {
    if (isVisibleItem(items[i])) {
      lastVisible = i;
      break;
    }
  }
  for (let i = start; i < end; i += 1) {
    if (i === lastVisible) continue;
    if (tailWireItemBytes(items[i]!) > TAIL_SINGLE_ROW_MAX_BYTES) return 'latest-row-oversized';
  }
  return null;
}

/**
 * Certify and select the soft-budgeted window: newest turn whole, older turns
 * newest-first while they fit `limit` visible rows and `maxBytes`.
 */
export function selectTailWindow(
  section: TailCertifyInput,
  request: TailWindowRequest = normalizeTailWindowRequest(),
  options: { sourceHasMoreBefore?: boolean } = {},
): TailWindowSelectionResult {
  const normalized = normalizeTailWindowRequest(request);
  const auth = certifyTailRing(section);
  if (!auth.ok) return auth;
  const items = section.items;
  const end = items.length;
  const ringTruncated = section.ringTruncated === true;
  const sourceHasMoreBefore =
    options.sourceHasMoreBefore ??
    ((section as { historyTruncated?: boolean }).historyTruncated === true ||
      (section as { sourceHasMoreBefore?: boolean }).sourceHasMoreBefore === true);

  if (auth.noPrompt) {
    const fail = singleRowCheck(items, 0, end);
    if (fail) return { ok: false, reason: 'oversized', detail: fail };
    let visibleRows = 0;
    for (const item of items) if (isVisibleItem(item)) visibleRows += 1;
    return {
      ok: true,
      selection: {
        start: 0,
        end,
        latestStart: 0,
        unitStarts: [0],
        items: items.slice().map(tailWireItem),
        ringTruncated,
        sourceHasMoreBefore,
        visibleRows,
        droppedRows: 0,
      },
    };
  }

  const latest = auth.latest!;
  const latestStart = latest.start;
  const rowFail = singleRowCheck(items, latestStart, end);
  if (rowFail) return { ok: false, reason: 'oversized', detail: rowFail };

  let barrierIndex = -1;
  for (let i = 0; i < latestStart; i += 1) {
    if (tailWireItemBytes(items[i]!) > TAIL_SINGLE_ROW_MAX_BYTES) barrierIndex = i;
  }

  const units = groupTurnUnits(items);
  const oldUnits = units.slice(0, Math.max(0, units.length - 1));
  let count = end - latestStart;
  let sumBytes = 0;
  let visibleRows = 0;
  for (let i = latestStart; i < end; i += 1) {
    const item = items[i]!;
    sumBytes += Buffer.byteLength(JSON.stringify(tailWireItem(item)));
    if (isVisibleItem(item)) visibleRows += 1;
  }
  const unitStarts: number[] = [latestStart];
  let start = latestStart;
  let trimReason: 'unit-budget' | 'barrier' | undefined;

  for (let u = oldUnits.length - 1; u >= 0; u -= 1) {
    const unit = oldUnits[u]!;
    if (barrierIndex >= 0 && unit.start <= barrierIndex) {
      trimReason = 'barrier';
      break;
    }
    let unitBytes = 0;
    let unitVisible = 0;
    for (let i = unit.start; i < unit.end; i += 1) {
      const item = items[i]!;
      unitBytes += Buffer.byteLength(JSON.stringify(tailWireItem(item)));
      if (isVisibleItem(item)) unitVisible += 1;
    }
    const nextCount = count + (unit.end - unit.start);
    const nextBytes = sumBytes + unitBytes;
    if (visibleRows + unitVisible > normalized.limit || jsonArraySizeFor(nextCount, nextBytes) > normalized.maxBytes) {
      trimReason = 'unit-budget';
      break;
    }
    count = nextCount;
    sumBytes = nextBytes;
    visibleRows += unitVisible;
    start = unit.start;
    unitStarts.unshift(unit.start);
  }

  return {
    ok: true,
    selection: {
      start,
      end,
      latestStart,
      unitStarts,
      items: items.slice(start, end).map(tailWireItem),
      ringTruncated,
      sourceHasMoreBefore,
      visibleRows,
      droppedRows: start,
      ...(trimReason ? { trimReason } : {}),
    },
  };
}

export interface TailHardWindowState {
  start: number;
  end: number;
  dropUpdated: boolean;
  dropDigests: boolean;
}

export interface TailHardMeasurement {
  staticBytes: number;
  frameBytes?: number;
}

export interface TailHardFitOk extends TailHardWindowState {
  ok: true;
  staticBytes: number;
  frameBytes?: number;
  droppedOldUnits: number;
  fitReason?: 'updated-dropped' | 'hard-bytes';
}

export interface TailHardFitFail {
  ok: false;
  reason: 'oversized';
  detail: 'latest-unit-over-limit' | 'oversized-frame';
}

export type TailHardFitResult = TailHardFitOk | TailHardFitFail;

function measurementOver(measure: TailHardMeasurement): boolean {
  return (
    measure.staticBytes > TAIL_PROJECTION_MAX_BYTES ||
    (measure.frameBytes !== undefined && measure.frameBytes > TAIL_FRAME_MAX_BYTES)
  );
}

/**
 * Hard projection/frame fit in fixed order: drop optional evidence first, then
 * whole older turns from the oldest end, never any row of the newest turn.
 */
export function fitTailHard(
  selection: Pick<TailWindowSelection, 'start' | 'end' | 'latestStart' | 'unitStarts'>,
  measure: (state: TailHardWindowState) => TailHardMeasurement,
): TailHardFitResult {
  const initial = measure({
    start: selection.start,
    end: selection.end,
    dropUpdated: false,
    dropDigests: false,
  });
  if (!measurementOver(initial)) {
    return {
      ok: true,
      start: selection.start,
      end: selection.end,
      dropUpdated: false,
      dropDigests: false,
      staticBytes: initial.staticBytes,
      ...(initial.frameBytes !== undefined ? { frameBytes: initial.frameBytes } : {}),
      droppedOldUnits: 0,
    };
  }

  const dropped = measure({
    start: selection.start,
    end: selection.end,
    dropUpdated: true,
    dropDigests: true,
  });
  if (!measurementOver(dropped)) {
    return {
      ok: true,
      start: selection.start,
      end: selection.end,
      dropUpdated: true,
      dropDigests: true,
      staticBytes: dropped.staticBytes,
      ...(dropped.frameBytes !== undefined ? { frameBytes: dropped.frameBytes } : {}),
      droppedOldUnits: 0,
      fitReason: 'updated-dropped',
    };
  }

  let start = selection.start;
  let current = dropped;
  let droppedOldUnits = 0;
  const starts = selection.unitStarts.length > 0 ? selection.unitStarts : [selection.latestStart];
  while (measurementOver(current) && start < selection.latestStart) {
    const index = starts.indexOf(start);
    let next: number;
    if (index >= 0) {
      let cursor = index + 1;
      while (cursor < starts.length && starts[cursor]! <= start) cursor += 1;
      next = cursor < starts.length ? starts[cursor]! : selection.latestStart;
    } else {
      const greater = starts.find((value) => value > start);
      next = greater ?? selection.latestStart;
    }
    if (next <= start) next = selection.latestStart;
    start = next;
    droppedOldUnits += 1;
    current = measure({ start, end: selection.end, dropUpdated: true, dropDigests: true });
  }
  if (measurementOver(current)) {
    return {
      ok: false,
      reason: 'oversized',
      detail: current.staticBytes > TAIL_PROJECTION_MAX_BYTES ? 'latest-unit-over-limit' : 'oversized-frame',
    };
  }
  return {
    ok: true,
    start,
    end: selection.end,
    dropUpdated: true,
    dropDigests: true,
    staticBytes: current.staticBytes,
    ...(current.frameBytes !== undefined ? { frameBytes: current.frameBytes } : {}),
    droppedOldUnits,
    fitReason: 'hard-bytes',
  };
}

export interface TailUpdatedProviderResult {
  items?: Item[];
  complete: boolean;
}

export type TailUpdatedProvider = (start: number) => TailUpdatedProviderResult;

/** Find the newest plan and assistant wire items before `start`. */
export function defaultTailUpdatedProvider(sourceItems: Item[], ringTruncated: boolean): TailUpdatedProvider {
  return (start) => {
    let plan: Item | undefined;
    let assistant: Item | undefined;
    for (let i = start - 1; i >= 0; i -= 1) {
      const item = sourceItems[i];
      if (!item) continue;
      if (item.kind === 'plan' && plan === undefined) plan = tailWireItem(item);
      else if (item.kind === 'assistant' && assistant === undefined) assistant = tailWireItem(item);
      if (plan !== undefined && assistant !== undefined) break;
    }
    if (ringTruncated && (plan === undefined || assistant === undefined)) {
      return { items: [], complete: false };
    }
    const items: Item[] = [];
    if (plan !== undefined) items.push(plan);
    if (assistant !== undefined) items.push(assistant);
    return { items, complete: true };
  };
}

export interface TailFinalizeInput {
  sourceItems: Item[];
  start: number;
  end: number;
  /** Prebuilt wire items for `[start, end)`; derived from source when omitted. */
  items?: Item[];
  ringTruncated: boolean;
  sourceHasMoreBefore?: boolean;
  dropUpdated?: boolean;
  updatedProvider?: TailUpdatedProvider;
}

export interface FinalizedTailWindow {
  start: number;
  end: number;
  items: Item[];
  before?: string;
  hasMoreBefore: boolean;
  updatedItems?: Item[];
  updatedItemsComplete: boolean;
}

/**
 * Recompute derived window fields after any trim: cursor, continuation flag,
 * and the bounded updated-items baseline. Any oversized updated row drops the
 * whole baseline and reports it incomplete.
 */
export function finalizeTailWindow(input: TailFinalizeInput): FinalizedTailWindow {
  const { sourceItems, start, end, ringTruncated } = input;
  const items = input.items ?? sourceItems.slice(start, end).map(tailWireItem);
  const before = items.length > 0 ? items[0]!.id : undefined;
  const hasMoreBefore = start > 0 || ringTruncated || input.sourceHasMoreBefore === true;
  let updatedItems: Item[] | undefined;
  let updatedItemsComplete = false;
  if (input.dropUpdated !== true) {
    const provider = input.updatedProvider ?? defaultTailUpdatedProvider(sourceItems, ringTruncated);
    const result = provider(start);
    const candidates = (result.items ?? []).map(tailWireItem);
    if (result.complete && candidates.every((item) => tailWireItemBytes(item) <= TAIL_SINGLE_ROW_MAX_BYTES)) {
      updatedItemsComplete = true;
      if (candidates.length > 0) updatedItems = candidates;
    }
  }
  return {
    start,
    end,
    items,
    ...(before !== undefined ? { before } : {}),
    hasMoreBefore,
    ...(updatedItems ? { updatedItems } : {}),
    updatedItemsComplete,
  };
}

export interface TailSliceSource {
  items: Item[];
  updatedItems?: Item[];
  updatedItemsComplete: boolean;
  turnIdDigests?: string;
  turnIdsComplete: boolean;
  before: string | null;
  hasMoreBefore: boolean;
  ringTruncated: boolean;
  historyTruncated?: boolean;
  visibleCount: number;
  staticBytes: number;
  ringRows: number;
  droppedTurnIds?: Set<string>;
  droppedVisibleUser?: boolean;
  droppedUntaggedVisibleUser?: boolean;
  untrackedTruncation?: boolean;
}

export type TailSliceResult<T> = { ok: true; tail: T } | TailWindowFail;

function fixStaticBytesRecord(record: Record<string, unknown>): number {
  record.staticBytes = 0;
  let guess = Buffer.byteLength(JSON.stringify(record));
  for (let i = 0; i < 16; i += 1) {
    record.staticBytes = guess;
    const actual = Buffer.byteLength(JSON.stringify(record));
    if (actual === guess) return actual;
    guess = actual;
  }
  record.staticBytes = Buffer.byteLength(JSON.stringify(record));
  return record.staticBytes as number;
}

function canonicalUpdatedProvider(canonical: TailSliceSource): TailUpdatedProvider {
  const fallbackPlan = canonical.updatedItems?.find((item) => item.kind === 'plan');
  const fallbackAssistant = canonical.updatedItems?.find((item) => item.kind === 'assistant');
  return (start) => {
    if (!canonical.updatedItemsComplete) return { items: [], complete: false };
    let plan: Item | undefined;
    let assistant: Item | undefined;
    for (let i = start - 1; i >= 0; i -= 1) {
      const item = canonical.items[i];
      if (!item) continue;
      if (item.kind === 'plan' && plan === undefined) plan = tailWireItem(item);
      else if (item.kind === 'assistant' && assistant === undefined) assistant = tailWireItem(item);
      if (plan !== undefined && assistant !== undefined) break;
    }
    const chosenPlan = plan ?? (fallbackPlan ? tailWireItem(fallbackPlan) : undefined);
    const chosenAssistant = assistant ?? (fallbackAssistant ? tailWireItem(fallbackAssistant) : undefined);
    const items: Item[] = [];
    if (chosenPlan !== undefined) items.push(chosenPlan);
    if (chosenAssistant !== undefined) items.push(chosenAssistant);
    return { items, complete: true };
  };
}

/**
 * Re-slice the canonical desktop projection for one smaller request. The
 * result is field-for-field equivalent to computing that request directly
 * over the full source ring.
 */
export function sliceTailWindow<T extends TailSliceSource>(
  canonical: T,
  request: TailWindowRequest = normalizeTailWindowRequest(),
): TailSliceResult<T> {
  const synthetic = {
    items: canonical.items,
    ringTruncated: canonical.ringTruncated,
    untrackedTruncation: canonical.untrackedTruncation === true,
    droppedTurnIds: canonical.droppedTurnIds ?? new Set<string>(),
    droppedUntaggedVisibleUser: canonical.droppedUntaggedVisibleUser === true,
    historyTruncated: canonical.historyTruncated === true,
  };
  const selected = selectTailWindow(synthetic, request, { sourceHasMoreBefore: canonical.hasMoreBefore });
  if (!selected.ok) return selected;
  const selection = selected.selection;

  const build = (state: TailHardWindowState): { tail: T; staticBytes: number } => {
    const finalized = finalizeTailWindow({
      sourceItems: canonical.items,
      start: state.start,
      end: state.end,
      ringTruncated: canonical.ringTruncated,
      sourceHasMoreBefore: canonical.hasMoreBefore,
      dropUpdated: state.dropUpdated,
      updatedProvider: canonicalUpdatedProvider(canonical),
    });
    const record: Record<string, unknown> = { ...(canonical as unknown as Record<string, unknown>) };
    delete record.updatedItems;
    delete record.turnIdDigests;
    record.items = finalized.items;
    record.before = finalized.before ?? null;
    record.hasMoreBefore = finalized.hasMoreBefore;
    record.updatedItemsComplete = finalized.updatedItemsComplete;
    if (finalized.updatedItems) record.updatedItems = finalized.updatedItems;
    const keepDigest = !state.dropDigests && canonical.turnIdDigests !== undefined && canonical.turnIdsComplete;
    if (keepDigest) {
      record.turnIdDigests = canonical.turnIdDigests;
      record.turnIdsComplete = canonical.turnIdsComplete;
    } else {
      record.turnIdsComplete = false;
    }
    record.staticBytes = 0;
    const staticBytes = fixStaticBytesRecord(record);
    return { tail: record as unknown as T, staticBytes };
  };

  const fit = fitTailHard(selection, (state) => ({ staticBytes: build(state).staticBytes }));
  if (!fit.ok) return { ok: false, reason: 'oversized', detail: fit.detail };
  const final = build({
    start: fit.start,
    end: fit.end,
    dropUpdated: fit.dropUpdated,
    dropDigests: fit.dropDigests,
  });
  return { ok: true, tail: final.tail };
}
