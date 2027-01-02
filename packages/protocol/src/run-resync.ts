/**
 * Shared run item transition and the chunked `run_resync` protocol.
 *
 * Everything here is pure and runs in both Node and the browser: the server
 * live accumulator and the web run reducer share the same item transition, and
 * both ends validate/assemble resync chunks with the same state machine. That
 * keeps wire semantics from drifting between the two processes.
 */
import type { Block, Item, RunSnapshot, ServerMsg } from './index.js';

/* ----------------------------- item transition --------------------------- */

export type AssistantItem = Extract<Item, { kind: 'assistant' }>;
export type QuestionItem = Extract<Item, { kind: 'question' }>;

export interface PendingQuestionState {
  questions: QuestionItem['questions'];
  toolUseId: string | null;
}

/** Read-only view a transition computation needs; mutable and immutable callers both adapt to it. */
export interface RunItemLookup {
  hasItem(id: string): boolean;
  /** Index of an item id, or -1 when absent. */
  indexOfItem(id: string): number;
  itemAt(index: number): Item | undefined;
  pendingQuestion(requestId: string): PendingQuestionState | undefined;
  nowIso(): string;
}

export interface SettledRunItem {
  index: number;
  item: Item;
  weightDelta: number;
}

export type RunItemEffect =
  | { kind: 'none' }
  | { kind: 'append'; item: Item; weightDelta: number; settled?: readonly SettledRunItem[] }
  | { kind: 'replace'; index: number; item: Item; weightDelta: number; addedBlockId?: string }
  | { kind: 'question-set'; requestId: string; pending: PendingQuestionState }
  | { kind: 'question-resolve'; requestId: string; item: Item | null; weightDelta: number };

/** Settle one assistant item's unfinished blocks; an unchanged item keeps its reference. */
export function settleItemBlocks(item: Item): Item {
  if (item.kind !== 'assistant') return item;
  let changed = false;
  const blocks = item.blocks.map((block) => {
    if (block.kind === 'tool' && block.running) {
      changed = true;
      return { ...block, running: false };
    }
    if (block.kind === 'thinking' && !block.done) {
      changed = true;
      return { ...block, done: true };
    }
    return block;
  });
  return changed ? { ...item, blocks } : item;
}

export function blockWeight(block: Block): number {
  if (block.kind === 'text' || block.kind === 'thinking') return block.text.length * 2;
  return JSON.stringify(block).length * 2;
}

export function itemWeight(item: Item): number {
  if (item.kind === 'assistant') {
    let total = 128 + item.blocks.length * 64;
    for (const block of item.blocks) total += blockWeight(block);
    return total;
  }
  if (item.kind === 'user') return 128 + item.text.length * 2;
  if (item.kind === 'agent_message') {
    return 192 + item.text.length * 2 + item.fromName.length * 2;
  }
  return 160;
}

export function parseBlockId(blockId: string): { itemId: string; index: number } | null {
  const split = blockId.lastIndexOf(':');
  if (split < 0) return null;
  const index = Number(blockId.slice(split + 1));
  if (!Number.isInteger(index) || index < 0) return null;
  return { itemId: blockId.slice(0, split), index };
}

const NONE: RunItemEffect = { kind: 'none' };

/**
 * Compute the effect of one run event on the item list. The caller applies it
 * either mutably (server accumulator, O(delta) in place) or immutably (web
 * reducer, copying only the touched item and the top-level array).
 */
export function computeRunItemEffect(lookup: RunItemLookup, message: ServerMsg): RunItemEffect {
  switch (message.type) {
    case 'user_item': {
      if (lookup.hasItem(message.item.id)) return NONE;
      return { kind: 'append', item: message.item, weightDelta: itemWeight(message.item) };
    }
    case 'assistant_started': {
      if (lookup.hasItem(message.itemId)) return NONE;
      const item: AssistantItem = {
        kind: 'assistant',
        id: message.itemId,
        timestamp: message.timestamp,
        blocks: [],
        messageId: message.itemId,
        ...(message.turnId ? { turnId: message.turnId } : {}),
        ...(message.phase ? { phase: message.phase } : {}),
      };
      // A new assistant message means the previous message stopped emitting:
      // any tool or thinking block it left open is residue (for example a
      // stream cut or retry), not what the run is doing now. Only settle rows
      // of the same (or unknown) turn; a late old-turn message must not close
      // the current turn's live blocks.
      const settled: SettledRunItem[] = [];
      for (let index = 0; ; index += 1) {
        const existing = lookup.itemAt(index);
        if (!existing) break;
        if (existing.kind !== 'assistant') continue;
        if (existing.turnId !== undefined && message.turnId !== undefined && existing.turnId !== message.turnId) {
          continue;
        }
        const nextItem = settleItemBlocks(existing);
        if (nextItem !== existing) {
          settled.push({
            index,
            item: nextItem,
            weightDelta: itemWeight(nextItem) - itemWeight(existing),
          });
        }
      }
      return {
        kind: 'append',
        item,
        weightDelta: itemWeight(item),
        ...(settled.length > 0 ? { settled } : {}),
      };
    }
    case 'block_started': {
      const parsed = parseBlockId(message.blockId);
      if (!parsed) return NONE;
      const index = lookup.indexOfItem(parsed.itemId);
      if (index < 0) return NONE;
      const item = lookup.itemAt(index);
      if (!item || item.kind !== 'assistant') return NONE;
      if (item.blocks[parsed.index]) return NONE;
      const blocks = item.blocks.slice();
      while (blocks.length < parsed.index) blocks.push({ kind: 'text', text: '' });
      blocks[parsed.index] = message.block;
      const next: AssistantItem = { ...item, blocks };
      const addedBlockId = 'id' in message.block && typeof message.block.id === 'string' ? message.block.id : undefined;
      return {
        kind: 'replace',
        index,
        item: next,
        weightDelta: (blocks.length - item.blocks.length) * 64 + blockWeight(message.block),
        ...(addedBlockId ? { addedBlockId } : {}),
      };
    }
    case 'block_delta': {
      const parsed = parseBlockId(message.blockId);
      if (!parsed) return NONE;
      const index = lookup.indexOfItem(parsed.itemId);
      if (index < 0) return NONE;
      const item = lookup.itemAt(index);
      if (!item || item.kind !== 'assistant') return NONE;
      const existing = item.blocks[parsed.index];
      if (!existing) return NONE;
      let block: Block = existing;
      if (existing.kind === 'text' && message.channel === 'text') {
        block = { ...existing, text: existing.text + message.text };
      } else if (existing.kind === 'thinking' && message.channel === 'thinking') {
        block = { ...existing, text: existing.text + message.text };
      } else return NONE;
      const blocks = item.blocks.slice();
      blocks[parsed.index] = block;
      return {
        kind: 'replace',
        index,
        item: { ...item, blocks },
        weightDelta: blockWeight(block) - blockWeight(existing),
      };
    }
    case 'tool_input': {
      const parsed = parseBlockId(message.blockId);
      if (!parsed) return NONE;
      const index = lookup.indexOfItem(parsed.itemId);
      if (index < 0) return NONE;
      const item = lookup.itemAt(index);
      if (!item || item.kind !== 'assistant') return NONE;
      const existing = item.blocks[parsed.index];
      if (!existing || existing.kind !== 'tool') return NONE;
      const blocks = item.blocks.slice();
      const nextBlock = { ...existing, input: message.input as typeof existing.input };
      blocks[parsed.index] = nextBlock;
      return {
        kind: 'replace',
        index,
        item: { ...item, blocks },
        weightDelta: blockWeight(nextBlock) - blockWeight(existing),
      };
    }
    case 'tool_result': {
      const parsed = parseBlockId(message.blockId);
      if (!parsed) return NONE;
      const index = lookup.indexOfItem(parsed.itemId);
      if (index < 0) return NONE;
      const item = lookup.itemAt(index);
      if (!item || item.kind !== 'assistant') return NONE;
      const existing = item.blocks[parsed.index];
      if (!existing || existing.kind !== 'tool') return NONE;
      const blocks = item.blocks.slice();
      const nextBlock = {
        ...existing,
        result: message.result,
        isError: message.isError,
        running: false,
        ...(message.images ? { images: message.images } : {}),
      };
      blocks[parsed.index] = nextBlock;
      return {
        kind: 'replace',
        index,
        item: { ...item, blocks },
        weightDelta: blockWeight(nextBlock) - blockWeight(existing),
      };
    }
    case 'notice': {
      if (lookup.hasItem(message.item.id)) return NONE;
      return { kind: 'append', item: message.item, weightDelta: itemWeight(message.item) };
    }
    case 'question_request': {
      return {
        kind: 'question-set',
        requestId: message.requestId,
        pending: { questions: message.questions, toolUseId: message.toolUseId },
      };
    }
    case 'question_resolved': {
      const pending = lookup.pendingQuestion(message.requestId);
      const id = `question-live-${message.requestId}`;
      // A resolved event for a question this run never saw pending (for
      // example a trimmed request before reconnect) has no card to complete;
      // the transcript carries the row. Keep the old reducer's no-op here.
      if (!pending) {
        if (lookup.hasItem(id)) {
          return { kind: 'question-resolve', requestId: message.requestId, item: null, weightDelta: 0 };
        }
        return NONE;
      }
      const answers = message.answers && Object.keys(message.answers).length > 0 ? message.answers : undefined;
      const annotations =
        message.annotations && Object.keys(message.annotations).length > 0 ? message.annotations : undefined;
      const item: QuestionItem = {
        kind: 'question',
        id,
        timestamp: lookup.nowIso(),
        questions: pending.questions,
        ...(answers ? { answers } : {}),
        ...(annotations ? { annotations } : {}),
        ...(pending.toolUseId ? { toolUseId: pending.toolUseId } : {}),
        ...(message.rejected ? { rejected: true } : !answers && !annotations ? { skipped: true } : {}),
      };
      if (lookup.hasItem(item.id)) {
        return { kind: 'question-resolve', requestId: message.requestId, item: null, weightDelta: 0 };
      }
      return {
        kind: 'question-resolve',
        requestId: message.requestId,
        item,
        weightDelta: itemWeight(item),
      };
    }
    default:
      return NONE;
  }
}

/** Whether this message can change item materialization (worth writing to a spool). */
export function isRunItemEvent(message: ServerMsg): boolean {
  switch (message.type) {
    case 'user_item':
    case 'assistant_started':
    case 'block_started':
    case 'block_delta':
    case 'tool_input':
    case 'tool_result':
    case 'notice':
    case 'question_request':
    case 'question_resolved':
      return true;
    default:
      return false;
  }
}

/* -------------------------------- resync --------------------------------- */

export const RUN_RESYNC_VERSION = 1;
/** Raw payload bytes per chunk; base64 frames stay well under the WS queue limits. */
export const RUN_RESYNC_CHUNK_BYTES = 192 * 1024;
export const RUN_RESYNC_MAX_PAYLOAD_BYTES = 64 * 1024 * 1024;
export const RUN_RESYNC_MAX_CHUNKS = 1024;
export const RUN_RESYNC_TIMEOUT_MS = 30_000;
export const RUN_RESYNC_MAX_CONCURRENT_PER_CONNECTION = 2;

/** Application close code: retryable, the server dropped a slow outbound queue. */
export const CLOSE_OUTBOUND_OVERFLOW = 4003;

export type RunResyncErrorCode =
  | 'run_not_active'
  | 'resync_unavailable'
  | 'resync_canceled'
  | 'resync_timeout'
  | 'resync_out_of_order'
  | 'resync_duplicate'
  | 'resync_overflow'
  | 'resync_incomplete'
  | 'resync_checksum'
  | 'resync_invalid_payload'
  | 'resync_oversize'
  | 'resync_busy';

/**
 * Resume position for incremental resync. `runnerGeneration` is the Runner
 * generation that produced the cursor (monotonic, never reused; one process
 * generation until Supervisor/Runner split lands); `seq` is the last event
 * sequence the client already has for that run.
 */
export interface RunResyncCursor {
  runnerGeneration: number;
  seq: number;
}

export interface RunResyncRequestMsg {
  type: 'run_resync';
  runId: string;
  /** Client-minted id; the server echoes it on every frame. */
  resyncId?: string;
  /**
   * P0 type/parse only: the server accepts and validates the field, but
   * incremental replay semantics belong to P3. Absent keeps the existing full
   * snapshot + events behavior.
   */
  cursor?: RunResyncCursor;
  /**
   * Ask explicitly for a full snapshot. P0 treats it as the existing full
   * snapshot path and echoes `reset: true` on the start frame when protocol v2
   * is enabled.
   */
  reset?: boolean;
}

export interface RunResyncCancelMsg {
  type: 'run_resync_cancel';
  resyncId: string;
}

export interface RunResyncStartMsg {
  type: 'run_resync_start';
  resyncId: string;
  runId: string;
  sessionId: string | null;
  /** Run event sequence the payload reflects; matches `payload.run.seq`. */
  seq: number;
  /** Runner generation that owns the run; absent from 0.2.4 servers and before P3 emits it. */
  runnerGeneration?: number;
  /** Present when the snapshot replaced client state after a requested reset. */
  reset?: true;
  totalBytes: number;
  totalChunks: number;
  sha256: string;
  chunkBytes: number;
}

export interface RunResyncChunkMsg {
  type: 'run_resync_chunk';
  resyncId: string;
  runId: string;
  index: number;
  /** Base64 of the raw payload slice. */
  data: string;
}

export interface RunResyncCommitMsg {
  type: 'run_resync_commit';
  resyncId: string;
  runId: string;
  seq: number;
  totalBytes: number;
  totalChunks: number;
  sha256: string;
}

export interface RunResyncErrorMsg {
  type: 'run_resync_error';
  resyncId: string;
  runId: string;
  code: RunResyncErrorCode;
  message?: string;
}

export type RunResyncServerFrame = RunResyncStartMsg | RunResyncChunkMsg | RunResyncCommitMsg | RunResyncErrorMsg;

export function isRunResyncServerFrame(message: { type: string }): message is RunResyncServerFrame {
  return (
    message.type === 'run_resync_start' ||
    message.type === 'run_resync_chunk' ||
    message.type === 'run_resync_commit' ||
    message.type === 'run_resync_error'
  );
}

/**
 * Complete materialized run state for atomic replacement. `run.events` is
 * always empty: the client rebuilds the run from the state fields and `items`
 * directly instead of replaying a bounded event log.
 */
export interface RunResyncPayload {
  version: number;
  run: RunSnapshot;
  items: Item[];
}

export interface RunResyncAssembly {
  status: 'idle' | 'receiving' | 'committed' | 'error';
  resyncId: string | null;
  runId: string | null;
  sessionId: string | null;
  seq: number;
  runnerGeneration: number | null;
  reset: boolean;
  totalBytes: number;
  totalChunks: number;
  sha256: string;
  chunkBytes: number;
  nextIndex: number;
  receivedBytes: number;
  chunks: Uint8Array[];
  startedAt: number;
  error: RunResyncErrorCode | null;
}

export function emptyRunResyncAssembly(): RunResyncAssembly {
  return {
    status: 'idle',
    resyncId: null,
    runId: null,
    sessionId: null,
    seq: 0,
    runnerGeneration: null,
    reset: false,
    totalBytes: 0,
    totalChunks: 0,
    sha256: '',
    chunkBytes: RUN_RESYNC_CHUNK_BYTES,
    nextIndex: 0,
    receivedBytes: 0,
    chunks: [],
    startedAt: 0,
    error: null,
  };
}

function failed(state: RunResyncAssembly, code: RunResyncErrorCode): RunResyncApplyResult {
  return {
    ok: false,
    code,
    state: { ...state, status: 'error', error: code, chunks: [] },
  };
}

export type RunResyncApplyResult =
  | { ok: true; state: RunResyncAssembly; payload?: RunResyncPayload }
  | { ok: false; state: RunResyncAssembly; code: RunResyncErrorCode };

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

function validRunSnapshot(value: unknown, runId: string, expectedSeq?: number): value is RunSnapshot {
  if (!value || typeof value !== 'object') return false;
  const run = value as Partial<RunSnapshot>;
  if (run.runId !== runId) return false;
  if (run.status !== 'running' && run.status !== 'requires_action' && run.status !== 'idle') return false;
  if (typeof run.cwd !== 'string' || typeof run.startedAt !== 'string') return false;
  if (run.sessionId !== null && typeof run.sessionId !== 'string') return false;
  if (!Array.isArray(run.events)) return false;
  if (!isNonNegativeInt(run.seq)) return false;
  if (expectedSeq !== undefined && run.seq !== expectedSeq) return false;
  return true;
}

function validPayload(value: unknown, runId: string, expectedSeq?: number): value is RunResyncPayload {
  if (!value || typeof value !== 'object') return false;
  const payload = value as Partial<RunResyncPayload>;
  if (payload.version !== RUN_RESYNC_VERSION) return false;
  if (!validRunSnapshot(payload.run, runId, expectedSeq)) return false;
  if (!Array.isArray(payload.items)) return false;
  for (const item of payload.items) {
    if (!item || typeof item !== 'object') return false;
    const candidate = item as { kind?: unknown; id?: unknown };
    if (typeof candidate.id !== 'string' || typeof candidate.kind !== 'string') return false;
  }
  return true;
}

/**
 * Apply one server resync frame. Pure: returns a new state (or the same state
 * when nothing changed) and the parsed payload on commit.
 */
export function applyRunResyncFrame(
  state: RunResyncAssembly,
  frame: RunResyncServerFrame,
  now: number = Date.now(),
): RunResyncApplyResult {
  if (frame.type === 'run_resync_error') {
    if (state.resyncId !== null && state.resyncId !== frame.resyncId) {
      return { ok: false, state, code: frame.code };
    }
    return failed(
      {
        ...state,
        resyncId: frame.resyncId,
        runId: frame.runId,
      },
      frame.code,
    );
  }
  if (frame.type === 'run_resync_start') {
    if (state.status === 'receiving') {
      const code: RunResyncErrorCode = state.resyncId === frame.resyncId ? 'resync_duplicate' : 'resync_out_of_order';
      return failed(state, code);
    }
    if (
      typeof frame.resyncId !== 'string' ||
      !frame.resyncId ||
      typeof frame.runId !== 'string' ||
      !frame.runId ||
      !isNonNegativeInt(frame.seq) ||
      !isNonNegativeInt(frame.totalBytes) ||
      !isNonNegativeInt(frame.totalChunks) ||
      !isNonNegativeInt(frame.chunkBytes) ||
      frame.chunkBytes <= 0 ||
      typeof frame.sha256 !== 'string' ||
      frame.sha256.length !== 64 ||
      (frame.runnerGeneration !== undefined && !isPositiveInt(frame.runnerGeneration)) ||
      (frame.reset !== undefined && frame.reset !== true)
    ) {
      return failed(state, 'resync_invalid_payload');
    }
    if (frame.totalBytes > RUN_RESYNC_MAX_PAYLOAD_BYTES || frame.totalChunks > RUN_RESYNC_MAX_CHUNKS) {
      return failed(state, 'resync_oversize');
    }
    const expectedChunks = frame.totalBytes === 0 ? 0 : Math.ceil(frame.totalBytes / frame.chunkBytes);
    if (frame.totalChunks !== expectedChunks) return failed(state, 'resync_invalid_payload');
    const next: RunResyncAssembly = {
      status: 'receiving',
      resyncId: frame.resyncId,
      runId: frame.runId,
      sessionId: frame.sessionId,
      seq: frame.seq,
      runnerGeneration: frame.runnerGeneration ?? null,
      reset: frame.reset === true,
      totalBytes: frame.totalBytes,
      totalChunks: frame.totalChunks,
      sha256: frame.sha256,
      chunkBytes: frame.chunkBytes,
      nextIndex: 0,
      receivedBytes: 0,
      chunks: [],
      startedAt: now,
      error: null,
    };
    return { ok: true, state: next };
  }
  if (frame.type === 'run_resync_chunk') {
    if (state.status !== 'receiving' || state.resyncId !== frame.resyncId || state.runId !== frame.runId) {
      return failed(state, 'resync_out_of_order');
    }
    if (!isNonNegativeInt(frame.index) || typeof frame.data !== 'string') {
      return failed(state, 'resync_invalid_payload');
    }
    if (frame.index < state.nextIndex) return failed(state, 'resync_duplicate');
    if (frame.index > state.nextIndex) return failed(state, 'resync_out_of_order');
    if (state.nextIndex >= state.totalChunks) return failed(state, 'resync_overflow');
    let bytes: Uint8Array;
    try {
      bytes = base64ToBytes(frame.data);
    } catch {
      return failed(state, 'resync_invalid_payload');
    }
    if (state.receivedBytes + bytes.length > state.totalBytes) return failed(state, 'resync_overflow');
    const chunks = state.chunks.slice();
    chunks.push(bytes);
    return {
      ok: true,
      state: {
        ...state,
        nextIndex: state.nextIndex + 1,
        receivedBytes: state.receivedBytes + bytes.length,
        chunks,
      },
    };
  }
  // run_resync_commit
  if (state.status !== 'receiving' || state.resyncId !== frame.resyncId || state.runId !== frame.runId) {
    return failed(state, 'resync_out_of_order');
  }
  if (frame.seq !== state.seq) return failed(state, 'resync_invalid_payload');
  if (state.nextIndex !== state.totalChunks || state.receivedBytes !== state.totalBytes) {
    return failed(state, 'resync_incomplete');
  }
  if (
    frame.sha256 !== state.sha256 ||
    frame.totalBytes !== state.totalBytes ||
    frame.totalChunks !== state.totalChunks
  ) {
    return failed(state, 'resync_checksum');
  }
  const bytes = new Uint8Array(state.receivedBytes);
  let offset = 0;
  for (const chunk of state.chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  if (sha256Hex(bytes) !== state.sha256) return failed(state, 'resync_checksum');
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return failed(state, 'resync_invalid_payload');
  }
  if (!validPayload(payload, state.runId, state.seq)) return failed(state, 'resync_invalid_payload');
  return {
    ok: true,
    state: { ...state, status: 'committed', chunks: [], error: null },
    payload,
  };
}

/** Whether an in-flight assembly has gone stale and must be discarded. */
export function runResyncTimedOut(
  state: RunResyncAssembly,
  now: number = Date.now(),
  timeoutMs: number = RUN_RESYNC_TIMEOUT_MS,
): boolean {
  if (state.status !== 'receiving') return false;
  return now - state.startedAt > timeoutMs;
}

/* --------------------------- portable primitives -------------------------- */

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function bytesToBase64(bytes: Uint8Array): string {
  let out = '';
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i]!;
    const b1 = i + 1 < len ? bytes[i + 1]! : 0;
    const b2 = i + 2 < len ? bytes[i + 2]! : 0;
    out += BASE64_ALPHABET[b0 >> 2];
    out += BASE64_ALPHABET[((b0 & 3) << 4) | (b1 >> 4)];
    out += i + 1 < len ? BASE64_ALPHABET[((b1 & 15) << 2) | (b2 >> 6)] : '=';
    out += i + 2 < len ? BASE64_ALPHABET[b2 & 63] : '=';
  }
  return out;
}

const BASE64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < BASE64_ALPHABET.length; i += 1) table[BASE64_ALPHABET.charCodeAt(i)] = i;
  return table;
})();

export function base64ToBytes(input: string): Uint8Array {
  if (input.length === 0) return new Uint8Array(0);
  if (input.length % 4 !== 0) throw new Error('invalid base64 length');
  let padding = 0;
  if (input.endsWith('==')) padding = 2;
  else if (input.endsWith('=')) padding = 1;
  const out = new Uint8Array((input.length / 4) * 3 - padding);
  let o = 0;
  for (let i = 0; i < input.length; i += 4) {
    const c0 = input.charCodeAt(i);
    const c1 = input.charCodeAt(i + 1);
    const c2 = input.charCodeAt(i + 2);
    const c3 = input.charCodeAt(i + 3);
    const v0 = c0 < 128 ? BASE64_LOOKUP[c0]! : -1;
    const v1 = c1 < 128 ? BASE64_LOOKUP[c1]! : -1;
    if (v0 < 0 || v1 < 0) throw new Error('invalid base64 character');
    const pad2 = c2 === 61;
    const pad3 = c3 === 61;
    const v2 = pad2 ? 0 : c2 < 128 ? BASE64_LOOKUP[c2]! : -1;
    const v3 = pad3 ? 0 : c3 < 128 ? BASE64_LOOKUP[c3]! : -1;
    if (v2 < 0 || v3 < 0) throw new Error('invalid base64 character');
    const triple = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    if (o < out.length) out[o++] = (triple >> 16) & 255;
    if (!pad2 && o < out.length) out[o++] = (triple >> 8) & 255;
    if (!pad3 && o < out.length) out[o++] = triple & 255;
  }
  return out;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
  0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
  0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
  0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
]);

/** SHA-256 hex digest; sync and portable so both ends verify identically. */
export function sha256Hex(bytes: Uint8Array): string {
  const bitLength = bytes.length * 8;
  const paddedLength = (((bytes.length + 9 + 63) >> 6) << 6) >>> 0;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000), false);
  view.setUint32(paddedLength - 4, bitLength >>> 0, false);
  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const s0 =
        ((w[i - 15]! >>> 7) | (w[i - 15]! << 25)) ^ ((w[i - 15]! >>> 18) | (w[i - 15]! << 14)) ^ (w[i - 15]! >>> 3);
      const s1 =
        ((w[i - 2]! >>> 17) | (w[i - 2]! << 15)) ^ ((w[i - 2]! >>> 19) | (w[i - 2]! << 13)) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h as unknown as number[];
    for (let i = 0; i < 64; i += 1) {
      const S1 = ((e! >>> 6) | (e! << 26)) ^ ((e! >>> 11) | (e! << 21)) ^ ((e! >>> 25) | (e! << 7));
      const ch = (e! & f!) ^ (~e! & g!);
      const temp1 = (hh! + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a! >>> 2) | (a! << 30)) ^ ((a! >>> 13) | (a! << 19)) ^ ((a! >>> 22) | (a! << 10));
      const maj = (a! & b!) ^ (a! & c!) ^ (b! & c!);
      const temp2 = (S0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d! + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h[0] = (h[0]! + a!) >>> 0;
    h[1] = (h[1]! + b!) >>> 0;
    h[2] = (h[2]! + c!) >>> 0;
    h[3] = (h[3]! + d!) >>> 0;
    h[4] = (h[4]! + e!) >>> 0;
    h[5] = (h[5]! + f!) >>> 0;
    h[6] = (h[6]! + g!) >>> 0;
    h[7] = (h[7]! + hh!) >>> 0;
  }
  let out = '';
  for (let i = 0; i < 8; i += 1) out += h[i]!.toString(16).padStart(8, '0');
  return out;
}
