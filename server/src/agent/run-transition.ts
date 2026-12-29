import type { Item, RunSnapshot, ServerMsg } from '@hermit/protocol';
import {
  computeRunItemEffect,
  isRunItemEvent,
  itemWeight,
  parseBlockId,
  type PendingQuestionState,
  type RunItemEffect,
  type RunItemLookup,
} from '@hermit/protocol';

/**
 * Live run materialization for active Hermit runs.
 *
 * The item transition itself is shared with the web reducer
 * (`computeRunItemEffect` in `@hermit/protocol`); this module only adds the
 * mutable O(delta) storage, the per-item flush watermark and — once a run
 * outgrows `RUN_MEMORY_LIMIT_BYTES` — the lightweight identity set kept in
 * main memory after the item bodies were spilled to the spool worker.
 */
export interface LiveRunItemState {
  items: Item[];
  byId: Map<string, number>;
  blockOwner: Map<string, number>;
  questions: Map<string, PendingQuestionState>;
  /** Weight of `items[index]`, maintained on insert/replace for O(delta) accounting. */
  weights: number[];
  totalWeightBytes: number;
}

export function emptyLiveRunItems(): LiveRunItemState {
  return {
    items: [],
    byId: new Map(),
    blockOwner: new Map(),
    questions: new Map(),
    weights: [],
    totalWeightBytes: 0,
  };
}

function indexItem(state: LiveRunItemState, item: Item): void {
  const weight = itemWeight(item);
  state.byId.set(item.id, state.items.length);
  state.items.push(item);
  state.weights.push(weight);
  state.totalWeightBytes += weight;
  if (item.kind === 'assistant') {
    for (const block of item.blocks) {
      if ('id' in block && typeof block.id === 'string') state.blockOwner.set(block.id, state.byId.get(item.id)!);
    }
  }
}

/**
 * Replace one item in place. Callers pass `weightDelta` when they know the
 * byte change, so the update stays O(delta) even for a large assistant item.
 */
function replaceItemAt(state: LiveRunItemState, index: number, item: Item, weightDelta?: number): void {
  const nextWeight = weightDelta === undefined ? itemWeight(item) : (state.weights[index] ?? 0) + weightDelta;
  state.totalWeightBytes += nextWeight - (state.weights[index] ?? 0);
  state.weights[index] = nextWeight;
  state.items[index] = item;
}

function mutableLookup(state: LiveRunItemState, now: () => string): RunItemLookup {
  return {
    hasItem: (id) => state.byId.has(id),
    indexOfItem: (id) => state.byId.get(id) ?? -1,
    itemAt: (index) => state.items[index],
    pendingQuestion: (requestId) => state.questions.get(requestId),
    nowIso: now,
  };
}

function applyEffect(state: LiveRunItemState, effect: RunItemEffect): boolean {
  switch (effect.kind) {
    case 'append':
      if (effect.settled) {
        for (const settled of effect.settled) {
          replaceItemAt(state, settled.index, settled.item, settled.weightDelta);
        }
      }
      indexItem(state, effect.item);
      return true;
    case 'replace':
      replaceItemAt(state, effect.index, effect.item, effect.weightDelta);
      if (effect.addedBlockId) state.blockOwner.set(effect.addedBlockId, effect.index);
      return true;
    case 'question-set':
      state.questions.set(effect.requestId, effect.pending);
      return false;
    case 'question-resolve':
      state.questions.delete(effect.requestId);
      if (!effect.item) return false;
      indexItem(state, effect.item);
      return true;
    default:
      return false;
  }
}

/** Apply one ServerMsg to a mutable item state in O(delta). */
export function applyRunTransition(
  state: LiveRunItemState,
  message: ServerMsg,
  now: () => string = () => new Date().toISOString(),
): boolean {
  return applyEffect(state, computeRunItemEffect(mutableLookup(state, now), message));
}

export type { PendingQuestionState };
export type TranscriptVersion = string | null;

export interface PersistedTranscriptSnapshot {
  /** Identity of the transcript snapshot the live items are compared with. */
  transcriptVersion: TranscriptVersion;
  /** Item ids currently present in that persisted transcript snapshot. */
  itemIds: ReadonlySet<string>;
  /** Assistant `messageId` values (including messages whose only item is an AskUserQuestion) present in that snapshot. */
  messageIds?: ReadonlySet<string>;
  /** `toolUseId` values of persisted question items (live question ids differ). */
  toolUseIds?: ReadonlySet<string>;
  /** Optional persisted item lookup for large transcripts. */
  hasItem?: (id: string) => boolean;
}

export interface LiveGapReport {
  liveGap: boolean;
  liveItems: number;
  missingItemIds: string[];
  persistedLiveItems: number;
  transcriptVersion: TranscriptVersion;
  flushWatermark: number;
  seq: number;
}

/** Lightweight item identity kept after a run's bodies moved to the spool. */
interface LiveIdentity {
  id: string;
  kind: Item['kind'];
  messageId?: string;
  toolUseId?: string;
  local?: boolean;
  seq: number;
}

function identityOf(item: Item, seq: number): LiveIdentity {
  return {
    id: item.id,
    kind: item.kind,
    seq,
    ...(item.kind === 'assistant' && item.messageId ? { messageId: item.messageId } : {}),
    ...(item.kind === 'question' && item.toolUseId ? { toolUseId: item.toolUseId } : {}),
    ...('local' in item && item.local === true ? { local: true } : {}),
  };
}

function persistedContains(
  identity: Pick<LiveIdentity, 'id' | 'kind' | 'messageId' | 'toolUseId'>,
  persisted: PersistedTranscriptSnapshot,
  hasId: (id: string) => boolean,
): boolean {
  if (hasId(identity.id)) return true;
  if (identity.kind === 'assistant' && identity.messageId) {
    if (persisted.messageIds?.has(identity.messageId) || hasId(identity.messageId)) return true;
  }
  if (identity.kind === 'question' && identity.toolUseId) {
    if (persisted.toolUseIds?.has(identity.toolUseId)) return true;
  }
  return false;
}

/**
 * Mutable O(delta) accumulator for one active run's live items. Only items
 * emitted by Hermit runs live here; external writers have no accumulator and
 * therefore always report `liveGap=false`.
 *
 * After `spill()` the accumulator keeps only item identities (id/kind/seq),
 * pending question metadata and watermarks, so the main thread no longer holds
 * the run's item bodies; the spool worker owns the full state for resync.
 */
export class RunLiveAccumulator {
  readonly runId: string;
  sessionId: string;
  readonly backend: string;
  readonly startedAt: string;
  private readonly state = emptyLiveRunItems();
  /** Last seq that mutated each live item id (block deltas count as mutations). */
  private readonly itemSeq = new Map<string, number>();
  /** Identities kept while `spilled` is true. */
  private identities = new Map<string, LiveIdentity>();
  private spilled = false;
  private seq = 0;
  private flushWatermark = 0;
  private transcriptVersion: TranscriptVersion = null;
  private bytes = 0;

  constructor(input: {
    runId: string;
    sessionId: string;
    backend: string;
    startedAt: string;
    transcriptVersion?: TranscriptVersion;
  }) {
    this.runId = input.runId;
    this.sessionId = input.sessionId;
    this.backend = input.backend;
    this.startedAt = input.startedAt;
    this.transcriptVersion = input.transcriptVersion ?? null;
  }

  /** A draft run starts without a session id; adopt the id once the runtime assigns one. */
  adoptSession(sessionId: string): void {
    this.sessionId = sessionId;
  }

  /** Apply one ServerMsg in O(delta). Returns whether the item set changed. */
  apply(message: ServerMsg): boolean {
    this.seq += 1;
    if (this.spilled) return this.applySpilled(message);
    const changed = applyRunTransition(this.state, message);
    if (changed) {
      this.bytes = this.state.totalWeightBytes;
      const touched = this.effectTouchedId(message);
      if (touched) this.itemSeq.set(touched, this.seq);
    }
    return changed;
  }

  private effectTouchedId(message: ServerMsg): string | null {
    switch (message.type) {
      case 'user_item':
        return message.item.id;
      case 'notice':
        return message.item.id;
      case 'assistant_started':
        return message.itemId;
      case 'block_started':
      case 'block_delta':
      case 'tool_input':
      case 'tool_result':
        return parseBlockId(message.blockId)?.itemId ?? null;
      case 'question_resolved':
        return `question-live-${message.requestId}`;
      default:
        return null;
    }
  }

  /** After spilling, keep only identities and the pending question metadata. */
  private applySpilled(message: ServerMsg): boolean {
    switch (message.type) {
      case 'user_item': {
        if (this.identities.has(message.item.id)) return false;
        this.identities.set(message.item.id, identityOf(message.item, this.seq));
        this.itemSeq.set(message.item.id, this.seq);
        return true;
      }
      case 'assistant_started': {
        if (this.identities.has(message.itemId)) return false;
        const identity: LiveIdentity = {
          id: message.itemId,
          kind: 'assistant',
          messageId: message.itemId,
          seq: this.seq,
        };
        this.identities.set(message.itemId, identity);
        this.itemSeq.set(message.itemId, this.seq);
        return true;
      }
      case 'block_started':
      case 'block_delta':
      case 'tool_input':
      case 'tool_result': {
        const itemId = parseBlockId(message.blockId)?.itemId;
        if (!itemId) return false;
        const identity = this.identities.get(itemId);
        if (!identity || identity.kind !== 'assistant') return false;
        identity.seq = this.seq;
        this.itemSeq.set(itemId, this.seq);
        return true;
      }
      case 'notice': {
        if (this.identities.has(message.item.id)) return false;
        this.identities.set(message.item.id, identityOf(message.item, this.seq));
        this.itemSeq.set(message.item.id, this.seq);
        return true;
      }
      case 'question_request': {
        this.state.questions.set(message.requestId, {
          questions: message.questions,
          toolUseId: message.toolUseId,
        });
        return false;
      }
      case 'question_resolved': {
        const pending = this.state.questions.get(message.requestId);
        this.state.questions.delete(message.requestId);
        const id = `question-live-${message.requestId}`;
        if (!pending || this.identities.has(id)) return false;
        const identity: LiveIdentity = {
          id,
          kind: 'question',
          seq: this.seq,
          ...(pending?.toolUseId ? { toolUseId: pending.toolUseId } : {}),
        };
        this.identities.set(id, identity);
        this.itemSeq.set(id, this.seq);
        return true;
      }
      default:
        return false;
    }
  }

  get itemCount(): number {
    return this.state.items.length;
  }

  get weightBytes(): number {
    return this.bytes;
  }

  get lastSeq(): number {
    return this.seq;
  }

  get isSpilled(): boolean {
    return this.spilled;
  }

  snapshotItems(): Item[] {
    return this.state.items.slice();
  }

  /** Pending question metadata, written into spool snapshots for reconstruction. */
  pendingQuestions(): Array<[string, PendingQuestionState]> {
    return [...this.state.questions.entries()];
  }

  /**
   * Hand the full item state to the spool worker and keep only identities.
   * Returns the snapshot for the worker's initial spool record.
   */
  spill(): { items: Item[]; questions: Array<[string, PendingQuestionState]>; seq: number } {
    const items = this.state.items.slice();
    const questions = [...this.state.questions.entries()].map(
      ([key, value]) => [key, value] as [string, PendingQuestionState],
    );
    if (!this.spilled) {
      for (const item of items) {
        this.identities.set(item.id, identityOf(item, this.itemSeq.get(item.id) ?? 0));
      }
      this.spilled = true;
    }
    this.state.items.length = 0;
    this.state.byId.clear();
    this.state.blockOwner.clear();
    this.state.weights.length = 0;
    this.state.totalWeightBytes = 0;
    this.bytes = 0;
    return { items, questions, seq: this.seq };
  }

  /** Restore a spilled snapshot (used by the spool worker when rebuilding). */
  hydrate(items: Item[], questions: Array<[string, PendingQuestionState]>, seq: number): void {
    this.spilled = false;
    this.identities.clear();
    this.state.items.length = 0;
    this.state.byId.clear();
    this.state.blockOwner.clear();
    this.state.weights.length = 0;
    this.state.totalWeightBytes = 0;
    this.state.questions.clear();
    for (const item of items) indexItem(this.state, item);
    for (const [requestId, pending] of questions) this.state.questions.set(requestId, pending);
    this.bytes = this.state.totalWeightBytes;
    this.seq = seq;
    for (const item of items) this.itemSeq.set(item.id, seq);
  }

  snapshot(): Pick<RunSnapshot, 'runId' | 'sessionId'> & {
    items: Item[];
    weightBytes: number;
    seq: number;
    flushWatermark: number;
    transcriptVersion: TranscriptVersion;
    spilled: boolean;
  } {
    return {
      runId: this.runId,
      sessionId: this.sessionId,
      items: this.snapshotItems(),
      weightBytes: this.bytes,
      seq: this.seq,
      flushWatermark: this.flushWatermark,
      transcriptVersion: this.transcriptVersion,
      spilled: this.spilled,
    };
  }

  /** Mark that a persisted transcript snapshot covers events through `seq`. */
  markFlushed(seq: number, transcriptVersion: TranscriptVersion): void {
    if (!Number.isFinite(seq) || seq < 0) return;
    const next = Math.trunc(seq);
    if (transcriptVersion !== null && transcriptVersion !== this.transcriptVersion) {
      // A new snapshot identity cannot inherit the previous snapshot's coverage.
      this.flushWatermark = next;
      this.transcriptVersion = transcriptVersion;
      return;
    }
    this.flushWatermark = Math.max(this.flushWatermark, next);
    if (transcriptVersion !== null) this.transcriptVersion = transcriptVersion;
  }

  /**
   * Compare the live items with a persisted transcript snapshot. `liveGap` is
   * true only while live items exist that the persisted snapshot does not yet
   * contain; `liveItems` is that diff count.
   *
   * Coverage comes from two aligned sources: the per-run flush watermark
   * (events through `flushWatermark` for the same transcript version are known
   * persisted), and identity matching for live items whose id scheme differs
   * from the parser (assistant message ids, question tool-use ids). Live-only
   * items (`local: true`: notices the persisted reader never writes and the
   * prompt a native goal consumed as a condition) have no persisted
   * counterpart by design, so they are excluded from the gap while staying in
   * the accumulator for live display.
   */
  liveGap(persisted: PersistedTranscriptSnapshot): LiveGapReport {
    const has = persisted.hasItem ?? ((id: string) => persisted.itemIds.has(id));
    const versionMatches =
      persisted.transcriptVersion !== null && persisted.transcriptVersion === this.transcriptVersion;
    const missing: string[] = [];
    let present = 0;
    const identities: LiveIdentity[] = this.spilled
      ? [...this.identities.values()]
      : this.state.items.map((item) => identityOf(item, this.itemSeq.get(item.id) ?? 0));
    for (const identity of identities) {
      // Live-only items (runtime errors / hook prompts the persisted reader
      // never writes, and a native goal condition the runtime consumes
      // without a transcript row) have no persisted counterpart by design, so
      // they never constitute a gap. They stay in the accumulator for live
      // display.
      if (identity.local) continue;
      const itemSeq = this.spilled ? identity.seq : (this.itemSeq.get(identity.id) ?? 0);
      const coveredByWatermark = versionMatches && itemSeq > 0 && itemSeq <= this.flushWatermark;
      if (coveredByWatermark || persistedContains(identity, persisted, has)) present += 1;
      else missing.push(identity.id);
    }
    return {
      liveGap: missing.length > 0,
      liveItems: missing.length,
      missingItemIds: missing,
      persistedLiveItems: present,
      transcriptVersion: persisted.transcriptVersion ?? this.transcriptVersion,
      flushWatermark: this.flushWatermark,
      seq: this.seq,
    };
  }

  clear(): void {
    this.state.items.length = 0;
    this.state.byId.clear();
    this.state.blockOwner.clear();
    this.state.questions.clear();
    this.state.weights.length = 0;
    this.state.totalWeightBytes = 0;
    this.identities.clear();
    this.spilled = false;
    this.itemSeq.clear();
    this.bytes = 0;
    this.seq = 0;
    this.flushWatermark = 0;
    this.transcriptVersion = null;
  }
}

/** Whether a message belongs in a run spool record. */
export { isRunItemEvent };
