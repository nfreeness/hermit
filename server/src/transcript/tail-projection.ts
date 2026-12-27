/**
 * Versioned tail projection built from a `wantTail` parse.
 *
 * The same window resolver and detail transform as a full detail response are
 * used here so the newest page is byte-for-byte consistent with opening the
 * transcript. Nothing downstream may guess a window from a truncated ring: an
 * incomplete horizon is reported as a skip instead.
 *
 * Projections keep only the fitted partial metadata that fits the 48 KiB
 * metadata envelope; complete metadata lives in the bounded metadata cache.
 * Turn-id digests prove old turn presence independently of the fitted suffix.
 */
import { createHash } from 'node:crypto';
import type {
  BackgroundTaskInfo,
  Branch,
  Item,
  SessionSummary,
  SessionTailData,
  SessionTailSkipReason,
  TurnInfo,
} from '@hermit/protocol';
import { transformDetailItem } from './detail-pipeline.js';
import { TAIL_PROJECTION_SCHEMA_VERSION } from './detail-version.js';
import type { TailParseSection } from './tail-ring.js';
import {
  defaultTailUpdatedProvider,
  finalizeTailWindow,
  fitTailHard,
  selectTailWindow,
  TAIL_CANONICAL_WINDOW,
  TAIL_METADATA_MAX_BYTES,
  type TailWindowRequest,
} from './tail-window.js';

export {
  TAIL_FRAME_MAX_BYTES,
  TAIL_METADATA_MAX_BYTES,
  TAIL_PROJECTION_MAX_BYTES,
} from './tail-window.js';

export const TAIL_MEMORY_CACHE_MAX_BYTES = 16 * 1024 * 1024;
export const TAIL_META_MEMORY_CACHE_MAX_BYTES = 16 * 1024 * 1024;
export const TAIL_CONN_DATA_LIMIT_BYTES = 1024 * 1024;
export const TAIL_CONTROL_FRAME_MAX_BYTES = 4 * 1024;
export const TAIL_CONTROL_QUEUE_MAX_BYTES = 64 * 1024;
export const TAIL_PENDING_MAX = 60;
export const TAIL_PENDING_MAX_BYTES = 64 * 1024;
export const TAIL_READY_DEADLINE_MS = 5000;

export interface TailProjectionInput {
  summary: SessionSummary;
  /** Static turn pulse / transcript metadata from the same parse. */
  tail: TailParseSection;
  /** Bounded read: metadata may omit rows older than the read window. */
  metadataIncomplete?: boolean;
  /** Explicit soft request; canonical projections use the desktop maximum. */
  request?: TailWindowRequest;
}

export type MetadataOmitted = { turns?: number; branches?: number; tasks?: number };

export interface ProjectedTail {
  schemaVersion: number;
  summary: SessionSummary;
  items: Item[];
  /** Newest suffix (or the full list) of turns fitted into the metadata budget. */
  turns?: TurnInfo[];
  /** Fitted branches; always present for consumers and stable serialization. */
  branches: Branch[];
  tasks?: BackgroundTaskInfo[];
  metadataComplete: boolean;
  metadataPartial: boolean;
  metadataOmitted?: MetadataOmitted;
  /** A bounded read could not prove older turns/branches/tasks were seen. */
  metadataIncomplete?: boolean;
  hasMoreBefore: boolean;
  before: string | null;
  historyTruncated?: boolean;
  updatedItems?: Item[];
  updatedItemsComplete: boolean;
  /**
   * Sorted 8-byte SHA-256 prefixes of the full active-branch turn ids, base64.
   * Internal only: never serialized onto the wire; omitted when over budget.
   */
  turnIdDigests?: string;
  /** True only when the digest covers every active-branch turn without bounds. */
  turnIdsComplete: boolean;
  lastTurnId?: string;
  chainId?: string;
  /** The parse retained only a suffix of source items; absence is not provable. */
  ringTruncated: boolean;
  /** Visible rows retained by the ring (diagnostics / target presence). */
  visibleCount: number;
  /** Actual serialized projection size charged against the projection budget. */
  staticBytes: number;
  /** Raw source ring rows behind this projection (for diagnostics). */
  ringRows: number;
}

export interface TailWindowDiagnostics {
  reason?: 'unit-budget' | 'barrier' | 'hard-bytes' | 'updated-dropped' | 'metadata-partial';
  requested: TailWindowRequest;
  keptRows: number;
  droppedRows: number;
  updatedItemsComplete: boolean;
}

export type TailProjectionOutcome =
  | { ok: true; tail: ProjectedTail; diagnostics: TailWindowDiagnostics }
  | { ok: false; reason: Extract<SessionTailSkipReason, 'incomplete' | 'oversized'>; detail: string };

function turnDigestBytes(turnId: string): Buffer {
  return createHash('sha256').update(turnId).digest().subarray(0, 8);
}

/** Sorted per-turn 8-byte digests, base64 encoded as one compact string. */
function digestTurnIds(turns: TurnInfo[]): string {
  const digests = turns.map((turn) => turnDigestBytes(turn.id));
  digests.sort(Buffer.compare);
  return Buffer.concat(digests).toString('base64');
}

function digestContains(digests: string, turnId: string): boolean {
  let raw: Buffer;
  try {
    raw = Buffer.from(digests, 'base64');
  } catch {
    return false;
  }
  if (raw.length === 0 || raw.length % 8 !== 0) return false;
  const needle = turnDigestBytes(turnId);
  for (let offset = 0; offset < raw.length; offset += 8) {
    if (raw.subarray(offset, offset + 8).equals(needle)) return true;
  }
  return false;
}

export type TailTargetPresence = 'present' | 'absent' | 'unknown';

/**
 * Proven presence of a turn id in the active branch. Absence is only claimed
 * when the digest is complete, metadata was not bounded, and the ring proves
 * the whole branch horizon; otherwise unknown (never a false absent).
 */
export function tailTargetPresence(tail: unknown, turnId: string | null | undefined): TailTargetPresence {
  if (!turnId) return 'present';
  const record = (tail ?? {}) as Partial<
    Pick<ProjectedTail, 'turnIdDigests' | 'turnIdsComplete' | 'ringTruncated' | 'metadataIncomplete'>
  >;
  if (record.metadataIncomplete === true || record.turnIdsComplete !== true) return 'unknown';
  if (typeof record.turnIdDigests === 'string' && record.turnIdDigests.length > 0) {
    if (digestContains(record.turnIdDigests, turnId)) return 'present';
    if (record.ringTruncated === true) return 'unknown';
    return 'absent';
  }
  return 'unknown';
}

export interface MetadataFit {
  metadata: Pick<SessionTailData, 'turns' | 'branches' | 'tasks'>;
  metadataPartial: boolean;
  metadataComplete: boolean;
  metadataOmitted?: MetadataOmitted;
  bytes: number;
}

function hasAnyOmitted(omitted: MetadataOmitted): boolean {
  return Boolean(omitted.turns || omitted.branches || omitted.tasks);
}

function mergeOmitted(base: MetadataOmitted | undefined, extra: MetadataOmitted): MetadataOmitted | undefined {
  const merged: MetadataOmitted = {
    turns: (base?.turns ?? 0) + (extra.turns ?? 0),
    branches: (base?.branches ?? 0) + (extra.branches ?? 0),
    tasks: (base?.tasks ?? 0) + (extra.tasks ?? 0),
  };
  const out: MetadataOmitted = {};
  if ((merged.turns ?? 0) > 0) out.turns = merged.turns;
  if ((merged.branches ?? 0) > 0) out.branches = merged.branches;
  if ((merged.tasks ?? 0) > 0) out.tasks = merged.tasks;
  return hasAnyOmitted(out) ? out : undefined;
}

function fitMetadataFromSource(
  source: { turns?: TurnInfo[]; branches?: Branch[]; tasks?: BackgroundTaskInfo[] },
  acceptMetadataPartial: boolean,
  options: {
    incomplete?: boolean;
    partialBase?: MetadataOmitted;
    forcePartial?: boolean;
  } = {},
): MetadataFit | null {
  const full = {
    ...(source.turns && source.turns.length > 0 ? { turns: source.turns } : {}),
    ...(source.branches && source.branches.length > 0 ? { branches: source.branches } : {}),
    ...(source.tasks && source.tasks.length > 0 ? { tasks: source.tasks } : {}),
  };
  const fullBytes = jsonBytes(full);
  const base = mergeOmitted(undefined, options.partialBase ?? {});
  const forcePartial = options.incomplete === true || base !== undefined || options.forcePartial === true;
  if (!forcePartial && fullBytes <= TAIL_METADATA_MAX_BYTES) {
    return {
      metadata: full,
      metadataPartial: false,
      metadataComplete: true,
      bytes: fullBytes,
    };
  }
  if (!acceptMetadataPartial) return null;

  // Newest first: turns take the newest suffix; branches prefer the active /
  // most recent entries; tasks keep running/recent first (they are already
  // ordered that way by the parser).
  const allTurns = source.turns ?? [];
  const turns = [...allTurns].reverse();
  const branches = [...(source.branches ?? [])].sort((a, b) => (b.lastAt ?? '').localeCompare(a.lastAt ?? ''));
  const tasks = [...(source.tasks ?? [])];
  const pickedTurns: TurnInfo[] = [];
  const pickedBranches: Branch[] = [];
  const pickedTasks: BackgroundTaskInfo[] = [];
  const budget = TAIL_METADATA_MAX_BYTES;
  let used = 64;

  const currentBytes = (): number =>
    jsonBytes({
      ...(pickedTurns.length ? { turns: pickedTurns } : {}),
      ...(pickedBranches.length ? { branches: pickedBranches } : {}),
      ...(pickedTasks.length ? { tasks: pickedTasks } : {}),
    });
  const turnCap = Math.floor(budget * 0.5);
  for (const turn of turns) {
    const size = jsonBytes(turn) + 1;
    if (used + size > budget || (pickedTurns.length > 0 && currentBytes() + size > turnCap)) break;
    pickedTurns.push(turn);
    used = currentBytes();
  }
  const branchCap = Math.floor(budget * 0.75);
  for (const branch of branches) {
    const size = jsonBytes(branch) + 1;
    if (used + size > budget || (pickedBranches.length > 0 && currentBytes() + size > branchCap)) break;
    pickedBranches.push(branch);
    used = currentBytes();
  }
  for (const task of tasks) {
    const size = jsonBytes(task) + 1;
    if (used + size > budget) break;
    pickedTasks.push(task);
    used = currentBytes();
  }

  const build = (): { metadata: MetadataFit['metadata']; metadataOmitted?: MetadataOmitted; bytes: number } => {
    const orderedTurns = [...pickedTurns].reverse();
    const metadata = {
      ...(orderedTurns.length > 0 ? { turns: orderedTurns } : {}),
      ...(pickedBranches.length > 0 ? { branches: pickedBranches } : {}),
      ...(pickedTasks.length > 0 ? { tasks: pickedTasks } : {}),
    };
    const extra: MetadataOmitted = {
      ...(allTurns.length > pickedTurns.length ? { turns: allTurns.length - pickedTurns.length } : {}),
      ...(branches.length > pickedBranches.length ? { branches: branches.length - pickedBranches.length } : {}),
      ...(tasks.length > pickedTasks.length ? { tasks: tasks.length - pickedTasks.length } : {}),
    };
    const omitted = mergeOmitted(base, extra);
    const bytes = jsonBytes({ ...metadata, ...(omitted ? { metadataOmitted: omitted } : {}) });
    return { metadata, ...(omitted ? { metadataOmitted: omitted } : {}), bytes };
  };

  let built = build();
  while (built.bytes > budget) {
    if (pickedTurns.length > 0) pickedTurns.pop();
    else if (pickedTasks.length > 0) pickedTasks.pop();
    else if (pickedBranches.length > 0) pickedBranches.pop();
    else return null;
    built = build();
  }
  return {
    metadata: built.metadata,
    metadataPartial: true,
    metadataComplete: false,
    ...(built.metadataOmitted ? { metadataOmitted: built.metadataOmitted } : {}),
    bytes: built.bytes,
  };
}

/**
 * Fit turns/branches/tasks into the per-frame metadata budget, newest first.
 * Returns null when the caller (an old client without opt-in) requires the
 * full metadata and it does not fit; such a caller falls back to detail/HTTP.
 * `omittedBase` carries counts already omitted by a stored partial projection
 * so recomputing on a partial suffix never under-reports what is missing.
 */
export function fitTailMetadata(
  tail: Pick<
    ProjectedTail,
    'turns' | 'branches' | 'tasks' | 'metadataPartial' | 'metadataComplete' | 'metadataOmitted' | 'metadataIncomplete'
  >,
  acceptMetadataPartial: boolean,
  omittedBase?: MetadataOmitted,
): MetadataFit | null {
  const storedPartial = tail.metadataPartial === true;
  const base = omittedBase ?? (storedPartial ? tail.metadataOmitted : undefined);
  return fitMetadataFromSource(
    {
      ...(tail.turns ? { turns: tail.turns } : {}),
      ...(tail.branches ? { branches: tail.branches } : {}),
      ...(tail.tasks ? { tasks: tail.tasks } : {}),
    },
    acceptMetadataPartial,
    {
      incomplete: tail.metadataIncomplete === true,
      ...(base ? { partialBase: base } : {}),
      forcePartial: storedPartial || tail.metadataComplete === false,
    },
  );
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

function fixStaticBytes(tail: ProjectedTail): number {
  tail.staticBytes = 0;
  let guess = jsonBytes(tail);
  for (let i = 0; i < 16; i += 1) {
    tail.staticBytes = guess;
    const actual = jsonBytes(tail);
    if (actual === guess) return actual;
    guess = actual;
  }
  tail.staticBytes = jsonBytes(tail);
  return tail.staticBytes;
}

export function projectTail(input: TailProjectionInput): TailProjectionOutcome {
  const section = input.tail;
  const selected = selectTailWindow(section, input.request ?? TAIL_CANONICAL_WINDOW);
  if (!selected.ok) return { ok: false, reason: selected.reason, detail: selected.detail };
  const selection = selected.selection;

  const metadataFit = fitMetadataFromSource(
    {
      ...(section.turns && section.turns.length > 0 ? { turns: section.turns } : {}),
      ...(section.branches && section.branches.length > 0 ? { branches: section.branches } : {}),
      ...(section.tasks && section.tasks.length > 0 ? { tasks: section.tasks } : {}),
    },
    true,
    { incomplete: input.metadataIncomplete === true },
  );
  if (!metadataFit) return { ok: false, reason: 'oversized', detail: 'oversized-frame' };

  const canDigest = input.metadataIncomplete !== true && Array.isArray(section.turns) && section.turns.length > 0;
  const digests = canDigest ? digestTurnIds(section.turns) : undefined;
  const updatedProvider = defaultTailUpdatedProvider(section.items, section.ringTruncated);

  const build = (state: {
    start: number;
    end: number;
    dropUpdated: boolean;
    dropDigests: boolean;
  }): { tail: ProjectedTail; staticBytes: number } => {
    const finalized = finalizeTailWindow({
      sourceItems: section.items,
      start: state.start,
      end: state.end,
      ringTruncated: section.ringTruncated,
      sourceHasMoreBefore: section.historyTruncated === true || section.sourceHasMoreBefore === true,
      dropUpdated: state.dropUpdated,
      updatedProvider,
    });
    const includeDigests = !state.dropDigests && digests !== undefined;
    const tail: ProjectedTail = {
      schemaVersion: TAIL_PROJECTION_SCHEMA_VERSION,
      summary: input.summary,
      items: finalized.items,
      ...(metadataFit.metadata.turns ? { turns: metadataFit.metadata.turns } : {}),
      branches: metadataFit.metadata.branches ?? [],
      ...(metadataFit.metadata.tasks ? { tasks: metadataFit.metadata.tasks } : {}),
      metadataComplete: metadataFit.metadataComplete,
      metadataPartial: metadataFit.metadataPartial,
      ...(metadataFit.metadataOmitted ? { metadataOmitted: metadataFit.metadataOmitted } : {}),
      hasMoreBefore: finalized.hasMoreBefore,
      before: finalized.before ?? null,
      ...(section.historyTruncated ? { historyTruncated: true } : {}),
      ...(finalized.updatedItems ? { updatedItems: finalized.updatedItems } : {}),
      updatedItemsComplete: finalized.updatedItemsComplete,
      ...(includeDigests ? { turnIdDigests: digests } : {}),
      turnIdsComplete: includeDigests,
      ...(section.lastTurnId ? { lastTurnId: section.lastTurnId } : {}),
      ...(section.chainId ? { chainId: section.chainId } : {}),
      ringTruncated: section.ringTruncated,
      visibleCount: section.visibleCount,
      staticBytes: 0,
      ringRows: section.items.length,
      ...(input.metadataIncomplete ? { metadataIncomplete: true } : {}),
    };
    const staticBytes = fixStaticBytes(tail);
    return { tail, staticBytes };
  };

  const fit = fitTailHard(selection, (state) => ({ staticBytes: build(state).staticBytes }));
  if (!fit.ok) return { ok: false, reason: 'oversized', detail: fit.detail };
  const final = build({
    start: fit.start,
    end: fit.end,
    dropUpdated: fit.dropUpdated,
    dropDigests: fit.dropDigests,
  });
  const reason: TailWindowDiagnostics['reason'] = fit.fitReason
    ? fit.fitReason
    : !final.tail.updatedItemsComplete
      ? 'updated-dropped'
      : metadataFit.metadataPartial || input.metadataIncomplete === true
        ? 'metadata-partial'
        : selection.trimReason;
  return {
    ok: true,
    tail: final.tail,
    diagnostics: {
      ...(reason ? { reason } : {}),
      requested: input.request ?? TAIL_CANONICAL_WINDOW,
      keptRows: final.tail.items.length,
      droppedRows: section.items.length - final.tail.items.length,
      updatedItemsComplete: final.tail.updatedItemsComplete,
    },
  };
}

/** Assemble the final tail data applying the live pending-tool overlay. */
export function overlayTailData(
  tail: ProjectedTail,
  metadataFit: MetadataFit,
  external: boolean,
  options: { summary?: SessionSummary; tasksStale?: boolean } = {},
): SessionTailData {
  const lastTurnId = tail.lastTurnId ?? null;
  const items = external ? tail.items.map((item) => transformDetailItem(item, true, lastTurnId)) : tail.items;
  const updatedItems = tail.updatedItems
    ? external
      ? tail.updatedItems.map((item) => transformDetailItem(item, true, lastTurnId))
      : tail.updatedItems
    : undefined;
  return {
    summary: options.summary ?? tail.summary,
    items,
    ...metadataFit.metadata,
    ...(options.tasksStale ? { tasksStale: true } : {}),
    ...(tail.hasMoreBefore ? { hasMoreBefore: true } : {}),
    before: tail.before,
    ...(tail.historyTruncated ? { historyTruncated: true } : {}),
    ...(updatedItems && updatedItems.length > 0 ? { updatedItems } : {}),
  };
}
