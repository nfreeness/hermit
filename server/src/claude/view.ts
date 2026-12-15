/**
 * Conversation view resolution.
 *
 * Claude Code's transcript is an append-only DAG: every conversation row has a
 * `uuid` and `parentUuid`, `last-prompt` records the leaf checkpoint, and a
 * compaction rewrites the graph with `preservedSegment` / `preservedMessages`.
 * This module mirrors the CLI's leaf decision (docs/CONVERSATION-INTEGRITY.md
 * §2.1–2.2) without depending on the parser: the caller supplies a
 * lightweight graph, so the same code serves a full read and an incremental
 * append.
 *
 * Deliberate deviation (D1): when the last checkpoint points at a metadata
 * dead end (`away_summary` / `turn_duration` / an attachment), the CLI hides
 * the final user message and reply. Hermit treats that checkpoint as stale and
 * falls back to the newest real message instead.
 */

import type { Branch } from '@hermit/protocol';
import type { ViewRowMap } from './view-rows.js';

type ViewReason = 'checkpoint' | 'last_row' | 'inferred' | 'checkpoint_pruned' | 'last_row_pruned' | 'none';

export interface ViewRow {
  uuid: string;
  parent: string | null;
  type: string;
  subtype?: string;
  timestamp: string | null;
  entrypoint: string | null;
  isSidechain: boolean;
  /** Original file line; deleted rows are filtered by this. */
  line: number;
  /** A real user prompt or a queued command; used by the branch guard. */
  isPrompt: boolean;
  isAssistant: boolean;
  /**
   * The API message this row belongs to. One response can be split into
   * several assistant rows (thinking / text / each parallel tool_use); the
   * id is what ties those siblings back together when only one of them is on
   * the chain.
   */
  messageId?: string;
  /** Short text for the branch menu. */
  preview: string;
  /** Whether `preview` is non-empty without forcing a lazy store to decode it. */
  hasPreview?: boolean;
  /** `lastRowForLeaf` skips file snapshots and fork briefings. */
  excludeFromLastRow: boolean;
}

export interface ViewCheckpoint {
  leafUuid: string | null;
  explicit: boolean;
  line: number;
}

interface ViewPreserved {
  headUuid: string;
  anchorUuid: string;
  tailUuid: string;
  /** Old → new. Empty when the transcript only has `preservedSegment`. */
  uuids: string[];
  allUuids?: string[];
}

export interface ViewBoundary {
  line: number;
  /** The boundary row's uuid; `null` only for a malformed row. */
  uuid: string | null;
  preserved?: ViewPreserved;
  /**
   * How much the compaction says it discarded. A file can start at a seam
   * whose earlier rows were never copied (a session forked from a compacted
   * one); with the parent pointer cut to `null`, this accounting is the only
   * evidence left that the file is a fragment.
   */
  droppedTokens?: number;
  messagesSummarized?: number;
}

export interface ViewGraph {
  rows: ViewRowMap;
  checkpoints: ViewCheckpoint[];
  boundaries: ViewBoundary[];
}

export interface ResolvedView {
  leaf: string | null;
  chain: Set<string>;
  branches: Branch[];
  reason: ViewReason;
  /** An explicit rewind to empty: no conversation row is current. */
  cleared: boolean;
  /** Parent map after compaction relinking. */
  parents: Map<string, string | null>;
  rows: ViewRowMap;
  /** Rows kept from before the last compaction. */
  preserved: Set<string>;
  /** Rows before this line are dropped unless preserved. */
  deletedBefore: number | null;
  /** Preserved assistant rows whose usage must not count as current context. */
  zeroUsage: Set<string>;
  /**
   * The whole conversation: `chain` plus every earlier era, stitched at the
   * compaction seams. The chain answers "what does the model see"; this
   * answers "what happened" and is what the transcript renders.
   */
  history: Set<string>;
  /** A seam had no preserved segment, so the history stops there. */
  historyTruncated: boolean;
  /** Line of the newest compaction; earlier usage is not the live context. */
  lastBoundaryLine: number | null;
  /** First-wins parent map over every row, pruned only by line never by `n_o`. */
  allParents: Map<string, string | null>;
}

const MAX_WALK = 200_000;

function isUserOrAssistant(row: ViewRow | undefined): boolean {
  return row?.type === 'user' || row?.type === 'assistant';
}

/**
 * A subagent transcript is one agent's own stream: it has no main-chain row,
 * so the leaf model below can never resolve a leaf, and a compaction must not
 * crop the eras before it — the agent panel is the only place those rows are
 * ever rendered. `agent` is the caller's declaration that this graph is such a
 * transcript (the parser knows it from its sidechain-inclusive read), not a
 * guess from the row flags a particular CLI version happens to write.
 */
interface ViewOptions {
  agent?: boolean;
}

function timestampOf(row: ViewRow | undefined): string {
  return row?.timestamp ?? '';
}

/**
 * The preserved segment as the CLI stores it. `preservedMessages.uuids` is
 * already old → new; `preservedSegment` is the fallback when it is absent.
 */
export function readPreserved(row: Record<string, unknown>): ViewPreserved | undefined {
  const metadata = row.compactMetadata as Record<string, unknown> | undefined;
  const segment = metadata?.preservedSegment as Record<string, unknown> | undefined;
  if (
    !segment ||
    typeof segment.headUuid !== 'string' ||
    typeof segment.anchorUuid !== 'string' ||
    typeof segment.tailUuid !== 'string'
  ) {
    return undefined;
  }
  const messages = metadata?.preservedMessages as Record<string, unknown> | undefined;
  const uuids = Array.isArray(messages?.uuids)
    ? messages.uuids.filter((value): value is string => typeof value === 'string')
    : [];
  const allUuids = Array.isArray(messages?.allUuids)
    ? messages.allUuids.filter((value): value is string => typeof value === 'string')
    : undefined;
  return {
    headUuid: segment.headUuid,
    anchorUuid: segment.anchorUuid,
    tailUuid: segment.tailUuid,
    uuids,
    ...(allUuids ? { allUuids } : {}),
  };
}

/** Walk `tailUuid` back to `headUuid` and reverse it into old → new order. */
function segmentOrder(preserved: ViewPreserved, parents: Map<string, string | null>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  let cursor: string | null = preserved.tailUuid;
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    out.push(cursor);
    if (cursor === preserved.headUuid) break;
    cursor = parents.get(cursor) ?? null;
  }
  if (out[out.length - 1] !== preserved.headUuid) return [];
  return out.reverse();
}

interface RelinkResult {
  parents: Map<string, string | null>;
  preservedTail: string | null;
  preserved: Set<string>;
  deletedBefore: number | null;
  zeroUsage: Set<string>;
}

/**
 * The CLI's `n_o`: splice the preserved segment after the compaction anchor,
 * reparent the anchor's other children onto the segment tail, and drop the
 * unkept rows of the old era. A missing uuid abandons the whole relink
 * (`tengu_relink_walk_broken`), so the original graph is kept.
 */
function relinkPreserved(graph: ViewGraph, baseParents: Map<string, string | null>): RelinkResult {
  const empty: RelinkResult = {
    parents: baseParents,
    preservedTail: null,
    preserved: new Set(),
    deletedBefore: null,
    zeroUsage: new Set(),
  };
  if (graph.boundaries.length === 0) return empty;

  const last = graph.boundaries[graph.boundaries.length - 1]!;
  const lastWithPreserved = [...graph.boundaries].reverse().find((boundary) => boundary.preserved);
  if (!lastWithPreserved) {
    // A later boundary without preserved data only crops the old eras.
    return { ...empty, deletedBefore: last.line };
  }
  if (lastWithPreserved !== last) {
    // The newest boundary has no preserved data: crop, do not relink.
    return { ...empty, deletedBefore: last.line };
  }

  const preserved = last.preserved!;
  const order = preserved.uuids.length > 0 ? preserved.uuids : segmentOrder(preserved, baseParents);
  if (order.length === 0) return empty;
  if (
    !graph.rows.has(preserved.anchorUuid) ||
    order.includes(preserved.anchorUuid) ||
    order.some((uuid) => !graph.rows.has(uuid))
  ) {
    // A broken walk (or an anchor inside the segment) is the CLI's
    // `tengu_relink_walk_broken`: keep the original graph, do not crop it.
    return empty;
  }

  const parents = new Map(baseParents);
  parents.set(order[0]!, preserved.anchorUuid);
  for (let i = 1; i < order.length; i += 1) parents.set(order[i]!, order[i - 1]!);

  const tail = order[order.length - 1]!;
  for (const [uuid, parent] of [...parents]) {
    if (parent === preserved.anchorUuid && uuid !== order[0]) parents.set(uuid, tail);
  }

  const kept = new Set(preserved.allUuids?.length ? preserved.allUuids : order);
  const zeroUsage = new Set(order.filter((uuid) => graph.rows.get(uuid)?.isAssistant === true));
  return {
    parents,
    preservedTail: tail,
    preserved: kept,
    deletedBefore: last.line,
    zeroUsage,
  };
}

type Children = Map<string, string | string[]>;

/** Sidechain rows are filtered here so no traversal ever sees them. */
function buildChildren(parents: Map<string, string | null>, graph: ViewGraph): Children {
  const children: Children = new Map();
  for (const [uuid, parent] of parents) {
    if (!parent) continue;
    if (graph.rows.get(uuid)?.isSidechain) continue;
    const existing = children.get(parent);
    if (existing === undefined) children.set(parent, uuid);
    else if (typeof existing === 'string') children.set(parent, [existing, uuid]);
    else existing.push(uuid);
  }
  return children;
}

function walkParents(leaf: string, parents: Map<string, string | null>): Set<string> {
  const chain = new Set<string>();
  let cursor: string | null = leaf;
  for (let hops = 0; cursor && hops < MAX_WALK; hops += 1) {
    if (chain.has(cursor)) break;
    chain.add(cursor);
    cursor = parents.get(cursor) ?? null;
  }
  return chain;
}

function chainList(tip: string, parents: Map<string, string | null>): string[] {
  const path: string[] = [];
  const seen = new Set<string>();
  let cursor: string | null = tip;
  for (let hops = 0; cursor && hops < MAX_WALK; hops += 1) {
    if (seen.has(cursor)) break;
    seen.add(cursor);
    path.push(cursor);
    cursor = parents.get(cursor) ?? null;
  }
  return path.reverse();
}

function descendsFrom(node: string, ancestor: string, parents: Map<string, string | null>): boolean {
  let cursor: string | null = node;
  const seen = new Set<string>();
  for (let hops = 0; cursor && hops < MAX_WALK; hops += 1) {
    if (cursor === ancestor) return true;
    if (seen.has(cursor)) return false;
    seen.add(cursor);
    cursor = parents.get(cursor) ?? null;
  }
  return false;
}

/** Checkpoints reset at every compaction boundary. */
function lastCheckpoint(graph: ViewGraph): {
  leafUuid: string | null | undefined;
  sticky: boolean;
  cleared: boolean;
} {
  const lastBoundaryLine = graph.boundaries.length > 0 ? graph.boundaries[graph.boundaries.length - 1]!.line : -1;
  let leafUuid: string | null | undefined;
  let sticky = false;
  let cleared = false;
  for (const checkpoint of graph.checkpoints) {
    if (checkpoint.line <= lastBoundaryLine) continue;
    if (checkpoint.explicit && checkpoint.leafUuid === null) {
      // A rewind to empty only holds until the next checkpoint; `Co` is the
      // last checkpoint in file order, not the first explicit null one.
      leafUuid = null;
      sticky = false;
      cleared = true;
      continue;
    }
    if (checkpoint.explicit) sticky = true;
    else sticky = sticky && checkpoint.leafUuid === leafUuid;
    leafUuid = checkpoint.leafUuid;
    cleared = false;
  }
  return { leafUuid, sticky, cleared };
}

function alive(uuid: string, graph: ViewGraph, preserved: Set<string>, deletedBefore: number | null): boolean {
  const row = graph.rows.get(uuid);
  if (!row) return false;
  if (deletedBefore !== null && row.line < deletedBefore && !preserved.has(uuid)) {
    return false;
  }
  return true;
}

function lastRowForLeaf(graph: ViewGraph, preserved: Set<string>, deletedBefore: number | null): string | null {
  let best: string | null = null;
  let bestLine = -1;
  for (const [uuid, row] of graph.rows) {
    if (row.line < bestLine) continue;
    if (row.isSidechain || row.excludeFromLastRow) continue;
    if (!alive(uuid, graph, preserved, deletedBefore)) continue;
    // A rename or mode row can be a root with no ancestry (`custom-title` is
    // appended with `parentUuid: null`). It cannot anchor the conversation:
    // picking it left the session without a leaf, and "no leaf yet" renders the
    // whole file — abandoned branches included — with nothing to fork from.
    if (row.parent === null && row.type !== 'user' && row.type !== 'assistant') continue;
    best = uuid;
    bestLine = row.line;
  }
  return best;
}

function trailingSnapshot(graph: ViewGraph, preserved: Set<string>, deletedBefore: number | null): boolean {
  let last: ViewRow | undefined;
  for (const [uuid, row] of graph.rows) {
    if (!alive(uuid, graph, preserved, deletedBefore)) continue;
    if (!last || row.line > last.line) last = row;
  }
  return last?.type === 'system' && last.subtype === 'file_snapshot';
}

function childrenOf(uuid: string, children: Children): string[] {
  const value = children.get(uuid);
  if (value === undefined) return [];
  return typeof value === 'string' ? [value] : value;
}

/**
 * Memoized "first user/assistant row on the way up". Without the memo a long
 * chain of metadata rows is re-walked once per row (O(n²) on big transcripts).
 */
function createFirstUserOrAssistant(
  graph: ViewGraph,
  parents: Map<string, string | null>,
): (uuid: string) => string | null {
  const memo = new Map<string, string | null>();
  return function first(uuid: string): string | null {
    const path: string[] = [];
    const seen = new Set<string>();
    let cursor: string | null = uuid;
    while (cursor && !memo.has(cursor) && !seen.has(cursor) && seen.size < MAX_WALK) {
      seen.add(cursor);
      const row = graph.rows.get(cursor);
      if (!row) break;
      // A sidechain row is never the selected conversation's ancestor.
      if (row.isSidechain) break;
      if (isUserOrAssistant(row)) {
        memo.set(cursor, cursor);
        break;
      }
      path.push(cursor);
      cursor = parents.get(cursor) ?? null;
    }
    // A cycle (or a hop limit) has no answer; treat it as a dead end instead
    // of growing `path` forever.
    const result = cursor ? (memo.get(cursor) ?? null) : null;
    for (const node of path) memo.set(node, result);
    return result;
  };
}

function terminalLeaves(
  graph: ViewGraph,
  parents: Map<string, string | null>,
  children: Children,
  firstUserOrAssistant: (uuid: string) => string | null,
): string[] {
  // `parents` already excludes rows dropped by `n_o`; `children` already
  // excludes sidechains so a subagent row can never block a main-chain row.
  const out = new Set<string>();
  for (const uuid of parents.keys()) {
    const row = graph.rows.get(uuid);
    if (!row || row.isSidechain) continue;
    if (children.has(uuid)) continue;
    const ancestor = firstUserOrAssistant(uuid);
    if (!ancestor) continue;
    const kids = childrenOf(ancestor, children);
    if (kids.some((child) => isUserOrAssistant(graph.rows.get(child)))) continue;
    out.add(ancestor);
  }
  return [...out];
}

function maxTimestamp(rows: ViewRow[]): string | null {
  let best: string | null = null;
  for (const row of rows) {
    if (row.timestamp && (!best || row.timestamp > best)) best = row.timestamp;
  }
  return best;
}

function lastPreview(rows: ViewRow[]): string {
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (rows[i]!.hasPreview === false) continue;
    if (rows[i]!.preview) return rows[i]!.preview;
  }
  return '';
}

function entrypointOf(rows: ViewRow[]): string | null {
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (rows[i]!.entrypoint) return rows[i]!.entrypoint;
  }
  return null;
}

function toBranch(
  tip: string,
  chain: Set<string>,
  graph: ViewGraph,
  parents: Map<string, string | null>,
): Branch | null {
  const path = chainList(tip, parents);
  let split = -1;
  for (let i = 0; i < path.length; i += 1) {
    if (chain.has(path[i]!)) split = i;
  }
  if (split < 0) return null;
  const off = path.slice(split + 1);
  if (off.length === 0) return null;
  const rows = off.map((uuid) => graph.rows.get(uuid)).filter((row): row is ViewRow => Boolean(row));
  if (rows.some((row) => row.isSidechain)) return null;
  if (!rows.some((row) => row.isAssistant)) return null;
  if (!rows.some((row) => row.isPrompt)) return null;
  return {
    tipUuid: tip,
    divergenceUuid: path[split]!,
    lastAt: maxTimestamp(rows),
    preview: lastPreview(rows),
    entrypoint: entrypointOf(rows),
    messageCount: rows.filter(isUserOrAssistant).length,
  };
}

function newestUserOrAssistant(graph: ViewGraph, preserved: Set<string>, deletedBefore: number | null): string | null {
  let best: ViewRow | undefined;
  for (const [uuid, row] of graph.rows) {
    if (!isUserOrAssistant(row) || row.isSidechain) continue;
    if (!alive(uuid, graph, preserved, deletedBefore)) continue;
    if (
      !best ||
      timestampOf(row) > timestampOf(best) ||
      (timestampOf(row) === timestampOf(best) && row.line > best.line)
    ) {
      best = row;
    }
  }
  return best?.uuid ?? null;
}

function deepestDescendant(start: string, graph: ViewGraph, children: Children): string {
  let best = start;
  let bestAt = timestampOf(graph.rows.get(start));
  const stack = [...childrenOf(start, children)];
  const seen = new Set<string>();
  while (stack.length > 0) {
    const uuid = stack.pop()!;
    if (seen.has(uuid)) continue;
    seen.add(uuid);
    const row = graph.rows.get(uuid);
    if (!row) continue;
    if (row.timestamp && row.timestamp > bestAt) {
      best = uuid;
      bestAt = row.timestamp;
    }
    for (const child of childrenOf(uuid, children)) stack.push(child);
  }
  return best;
}

/**
 * D1's "deepest real descendant": the newest user/assistant row below a
 * metadata dead end. Picking the deepest row of any type would stop on a
 * trailing attachment and hide the reply the checkpoint was hiding.
 */
function deepestUserOrAssistantDescendant(start: string, graph: ViewGraph, children: Children): string | null {
  let best: string | null = null;
  let bestAt = '';
  const stack = [...childrenOf(start, children)];
  const seen = new Set<string>();
  while (stack.length > 0) {
    const uuid = stack.pop()!;
    if (seen.has(uuid)) continue;
    seen.add(uuid);
    const row = graph.rows.get(uuid);
    if (!row) continue;
    if (isUserOrAssistant(row)) {
      const at = timestampOf(row);
      if (!best || at > bestAt || (at === bestAt && row.line > (graph.rows.get(best)?.line ?? -1))) {
        best = uuid;
        bestAt = at;
      }
    }
    for (const child of childrenOf(uuid, children)) stack.push(child);
  }
  return best;
}

function pruneLeaves(
  leaves: string[],
  Co: string | null | undefined,
  ko: string | null,
  graph: ViewGraph,
  parents: Map<string, string | null>,
): { leaf: string; reason: ViewReason } {
  const latest = (candidates: string[]): string => {
    let best = candidates[0]!;
    let bestAt = timestampOf(graph.rows.get(best));
    for (const uuid of candidates.slice(1)) {
      const at = timestampOf(graph.rows.get(uuid));
      if (at > bestAt) {
        best = uuid;
        bestAt = at;
      }
    }
    return best;
  };
  const live = (uuid: string | null | undefined): uuid is string =>
    Boolean(uuid && parents.has(uuid) && !graph.rows.get(uuid)?.isSidechain);
  if (live(Co)) {
    const match = leaves.filter((leaf) => leaf === Co || descendsFrom(leaf, Co, parents));
    if (match.length > 0) return { leaf: latest(match), reason: 'checkpoint_pruned' };
  }
  if (live(ko)) {
    const match = leaves.filter((leaf) => leaf === ko || descendsFrom(leaf, ko, parents));
    if (match.length > 0) return { leaf: latest(match), reason: 'last_row_pruned' };
  }
  return { leaf: latest(leaves), reason: 'last_row_pruned' };
}

function emptyView(
  parents: Map<string, string | null>,
  rows: ViewRowMap,
  preserved: Set<string>,
  deletedBefore: number | null,
  zeroUsage: Set<string>,
  cleared = false,
  lastBoundaryLine: number | null = null,
): ResolvedView {
  return {
    leaf: null,
    chain: new Set(),
    branches: [],
    reason: 'none',
    cleared,
    parents,
    rows,
    preserved,
    deletedBefore,
    zeroUsage,
    history: new Set(),
    historyTruncated: false,
    lastBoundaryLine,
    allParents: parents,
  };
}

/** Preserved rows of a boundary, oldest → newest. */
function boundaryOrder(boundary: ViewBoundary, parents: Map<string, string | null>): string[] {
  const preserved = boundary.preserved;
  if (!preserved) return [];
  if (preserved.allUuids && preserved.allUuids.length > 0) return preserved.allUuids;
  if (preserved.uuids.length > 0) return preserved.uuids;
  return segmentOrder(preserved, parents);
}

/**
 * Whether the file itself begins after a compaction that discarded content.
 *
 * A session continued from an already-compacted one is written as a new file
 * whose oldest boundary has `parentUuid: null` and whose earlier eras were
 * never copied. The seam walk hits that `null` and would call it a natural
 * start, so the display silently shows a fragment. When nothing conversational
 * precedes the oldest boundary, the boundary's own accounting is what proves
 * rows are missing.
 */
function beginsInDroppedEra(graph: ViewGraph): boolean {
  let oldest: ViewBoundary | undefined;
  for (const boundary of graph.boundaries) {
    if (!oldest || boundary.line < oldest.line) oldest = boundary;
  }
  if (!oldest) return false;
  if (!((oldest.droppedTokens ?? 0) > 0 || (oldest.messagesSummarized ?? 0) > 0)) return false;
  for (const row of graph.rows.values()) {
    if (row.line < oldest.line && isUserOrAssistant(row)) return false;
  }
  return true;
}

/**
 * The chain is one era: `n_o` deletes everything the compaction did not keep.
 * That is the model's context, not the conversation. The transcript keeps the
 * whole conversation, so walk back through each seam: take the boundary's
 * preserved segment, then follow its first row's original parent chain until
 * the previous boundary, and repeat.
 *
 * Only ancestors are followed, so a rewound sibling never enters. The walk is
 * bounded twice — a boundary is expanded once, and hops are capped — because a
 * transcript can contain a replayed block whose later copy rewrites a
 * `parentUuid` to point back at the boundary being expanded.
 */
function stitchHistory(
  chain: Set<string>,
  graph: ViewGraph,
  parents: Map<string, string | null>,
  boundaries: Map<string, ViewBoundary>,
): { history: Set<string>; truncated: boolean } {
  const history = new Set(chain);
  let truncated = false;

  let boundary: ViewBoundary | undefined;
  for (const uuid of chain) {
    const candidate = boundaries.get(uuid);
    if (candidate && (!boundary || candidate.line > boundary.line)) boundary = candidate;
  }
  if (!boundary && chain.size > 0) {
    // The CLI does not always parent the new era's first row to the boundary,
    // so the seam may not be on the chain. The era still starts at the newest
    // boundary written before the chain's *own* rows — the preserved rows are
    // copied in from before that boundary, so counting them would move the
    // line back past the seam and expand an older era instead.
    const copied = new Set<string>();
    for (const candidate of boundaries.values()) {
      for (const uuid of boundaryOrder(candidate, parents)) copied.add(uuid);
    }
    let first = Infinity;
    for (const uuid of chain) {
      if (copied.has(uuid)) continue;
      const row = graph.rows.get(uuid);
      if (row && row.line < first) first = row.line;
    }
    for (const candidate of boundaries.values()) {
      if (candidate.line <= first && (!boundary || candidate.line > boundary.line)) {
        boundary = candidate;
      }
    }
  }

  const expanded = new Set<string>();
  let hops = 0;
  while (boundary && hops < MAX_WALK) {
    if (boundary.uuid) {
      if (expanded.has(boundary.uuid)) {
        truncated = true;
        break;
      }
      expanded.add(boundary.uuid);
      history.add(boundary.uuid);
    }
    // A preserved list can name rows the CLI later deleted (the segment is
    // recorded before `n_o` prunes it). Keep the rows that still exist and
    // walk up from the earliest of them; the ones that are gone contribute
    // nothing to the display.
    const order = boundaryOrder(boundary, parents).filter((uuid) => graph.rows.has(uuid));
    if (order.length === 0) {
      // Nothing preserved: the rows before this seam cannot be placed on the
      // current branch. Keep what we have rather than guessing.
      truncated = true;
      break;
    }
    // When some preserved rows are on the chain, the chain is the segment the
    // model's context walks through: the rest of the list is what the reader
    // rewound past after the compaction, and it renders as a branch instead of
    // inline. When none are (a broken relink), the list is the only path into
    // the old era and every row in it has to be kept.
    const onChain = order.some((uuid) => chain.has(uuid));
    for (const uuid of order) {
      if (onChain && !chain.has(uuid)) continue;
      history.add(uuid);
    }

    let cursor = parents.get(order[0]!) ?? null;
    let next: ViewBoundary | undefined;
    while (cursor && hops < MAX_WALK) {
      hops += 1;
      if (history.has(cursor)) break;
      const inner = boundaries.get(cursor);
      if (inner) {
        next = inner;
        break;
      }
      const row = graph.rows.get(cursor);
      if (!row) {
        // `n_o` physically removed this row: the eras above it are gone from
        // the file, so the transcript cannot be complete and must say so.
        truncated = true;
        break;
      }
      if (!row.isSidechain) history.add(cursor);
      cursor = parents.get(cursor) ?? null;
    }
    boundary = next;
  }
  if (boundary) truncated = true;

  return { history, truncated };
}

/**
 * Keep the assistant rows that share an API message with a row already on the
 * transcript branch.
 *
 * One response can be split into several assistant rows — thinking, text, and
 * one row per parallel tool call. The CLI chains the branch through only one
 * of them, so the other `tool_use` rows end up beside the chain as siblings
 * instead of ancestors. They are still part of a message the reader sees, and
 * their tool results are exactly what records a background task or an async
 * subagent in the transcript. A rewound branch writes its own message ids and
 * stays out.
 */
function includeParallelRows(
  history: Set<string>,
  graph: ViewGraph,
  preserved: Set<string>,
  deletedBefore: number | null,
): Set<string> {
  const messageIds = new Set<string>();
  for (const uuid of history) {
    const id = graph.rows.get(uuid)?.messageId;
    if (id) messageIds.add(id);
  }
  if (messageIds.size === 0) return history;
  let expanded: Set<string> | null = null;
  for (const [uuid, row] of graph.rows) {
    if (!row.messageId || !messageIds.has(row.messageId)) continue;
    if (history.has(uuid) || row.isSidechain || row.type !== 'assistant') continue;
    if (!alive(uuid, graph, preserved, deletedBefore)) continue;
    if (!expanded) expanded = new Set(history);
    expanded.add(uuid);
  }
  return expanded ?? history;
}

export function resolveView(graph: ViewGraph, options: ViewOptions = {}): ResolvedView {
  const baseParents = new Map<string, string | null>();
  for (const [uuid, row] of graph.rows) baseParents.set(uuid, row.parent);
  // An agent transcript is a stream of its own, not a branch of the main
  // session: no row can anchor the leaf and no seam can be stitched, so the
  // compaction crop below would only hide rows this view is the sole reader
  // of. Show the file as written.
  if (options.agent === true) {
    return {
      leaf: null,
      chain: new Set(),
      branches: [],
      reason: 'none',
      cleared: false,
      parents: baseParents,
      rows: graph.rows,
      preserved: new Set(),
      deletedBefore: null,
      zeroUsage: new Set(),
      history: new Set(graph.rows.keys()),
      historyTruncated: false,
      lastBoundaryLine: null,
      allParents: baseParents,
    };
  }
  const relink = relinkPreserved(graph, baseParents);
  const { preserved, deletedBefore, zeroUsage } = relink;
  // `n_o` deletes the unkept rows of the old era. Every traversal below runs
  // on the surviving graph: a dead row must not become a leaf, a branch, a
  // child that blocks a terminal row, or an ancestor the chain walks into.
  const parents = new Map<string, string | null>();
  for (const [uuid, parent] of relink.parents) {
    if (!alive(uuid, graph, preserved, deletedBefore)) continue;
    parents.set(uuid, parent !== null && alive(parent, graph, preserved, deletedBefore) ? parent : null);
  }
  const firstUserOrAssistant = createFirstUserOrAssistant(graph, parents);
  const children = buildChildren(parents, graph);

  const checkpoint = lastCheckpoint(graph);
  const lastBoundaryLine = graph.boundaries.length > 0 ? graph.boundaries[graph.boundaries.length - 1]!.line : null;
  if (checkpoint.cleared) {
    return emptyView(parents, graph.rows, preserved, deletedBefore, zeroUsage, true, lastBoundaryLine);
  }
  const { leafUuid: Co, sticky } = checkpoint;
  const ko = lastRowForLeaf(graph, preserved, deletedBefore);

  let leaf: string | null = null;
  let reason: ViewReason = 'none';
  if (!relink.preservedTail || (sticky && Co && parents.has(Co) && !graph.rows.get(Co)?.isSidechain)) {
    let Gr: string | undefined = Co && parents.has(Co) && !graph.rows.get(Co)?.isSidechain ? Co : undefined;

    // D1: a checkpoint that points at a metadata dead end hides the last
    // reply in the CLI. Extend to its deepest real descendant, or fall back
    // to the newest real message when it has none.
    if (Gr && !sticky && !isUserOrAssistant(graph.rows.get(Gr))) {
      Gr =
        deepestUserOrAssistantDescendant(Gr, graph, children) ??
        newestUserOrAssistant(graph, preserved, deletedBefore) ??
        undefined;
    }
    if (Gr && !sticky && ko && ko !== Gr && descendsFrom(ko, Gr, parents)) Gr = ko;
    if (!Gr && ko) {
      // No usable checkpoint: the last row is the anchor. Only an inferred
      // anchor walks to its deepest descendant; an explicit checkpoint must
      // stay where the reader rewound to, or an abandoned branch comes back.
      Gr = ko;
      if (!relink.preservedTail && !trailingSnapshot(graph, preserved, deletedBefore)) {
        Gr = deepestDescendant(Gr, graph, children);
      }
    }
    leaf = Gr ? firstUserOrAssistant(Gr) : null;
    if (leaf) {
      if (leaf === Co) reason = 'checkpoint';
      else if (leaf === ko) reason = 'last_row';
      else reason = 'inferred';
    }
  } else {
    const leaves = terminalLeaves(graph, parents, children, firstUserOrAssistant);
    if (leaves.length === 1) {
      leaf = leaves[0]!;
      reason = 'inferred';
    } else if (leaves.length > 1) {
      const pruned = pruneLeaves(leaves, Co, ko, graph, parents);
      leaf = pruned.leaf;
      reason = pruned.reason;
    }
  }

  if (!leaf) {
    return emptyView(parents, graph.rows, preserved, deletedBefore, zeroUsage, false, lastBoundaryLine);
  }

  const chain = walkParents(leaf, parents);
  const boundaries = new Map<string, ViewBoundary>();
  for (const boundary of graph.boundaries) {
    if (boundary.uuid) boundaries.set(boundary.uuid, boundary);
  }
  const stitched = stitchHistory(chain, graph, baseParents, boundaries);
  const history = includeParallelRows(stitched.history, graph, preserved, deletedBefore);
  const branches = terminalLeaves(graph, parents, children, firstUserOrAssistant)
    .filter((tip) => tip !== leaf)
    .map((tip) => toBranch(tip, chain, graph, parents))
    .filter((branch): branch is Branch => branch !== null)
    .sort((a, b) => (b.lastAt ?? '').localeCompare(a.lastAt ?? ''));

  return {
    leaf,
    chain,
    branches,
    reason,
    cleared: false,
    parents,
    rows: graph.rows,
    preserved,
    deletedBefore,
    zeroUsage,
    history,
    historyTruncated: stitched.truncated || beginsInDroppedEra(graph),
    lastBoundaryLine,
    allParents: baseParents,
  };
}
