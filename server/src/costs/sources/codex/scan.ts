import { existsSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { codexSubagents } from '../../../codex/subagents.js';
import { archivedSessionsDir, sessionsDir } from '../../../codex/rollout/io.js';
import { parentThreadIdOf } from '../../../codex/rollout/meta.js';
import { alignToLineStart } from '../../../transcript/checkpoint.js';
import { readTranscript, type TranscriptFormat, type TranscriptLine } from '../../../transcript/read.js';
import type {
  ConversationFact,
  ParseOptions,
  SourceBatch,
  SourceDiscovery,
  SourceFileRef,
  UsageEvent,
} from '../../types.js';
import { emptyUsage } from '../shared.js';

/**
 * Codex rollout adapter for the usage ledger.
 *
 * A rollout is an append-only JSON-lines log, but two shapes carry the same
 * call: `token_usage_record` (a detailed, per-response row) and
 * `event_msg/token_count` (a stream of cumulative snapshots whose
 * `last_token_usage` is the increment). Older rollouts have only counts; newer
 * ones write both, and a long legacy history can end with a short record tail
 * that repeats its calls as counts. Counting either shape blindly would lose
 * the legacy calls or double-count the tail, so the two are reconciled.
 *
 * Everything Codex-specific stays here; the aggregator only sees the unified
 * usage facts.
 */

const SOURCE = 'codex';
const SESSION_ID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
/**
 * A record and its duplicate count are written milliseconds apart. A wider
 * window still pairs them across a slow flush, while a far-away identical
 * tuple (a repeated call) is not stolen from a later record.
 */
const PAIR_WINDOW_MS = 60_000;
/** Bounded seed reads: the header and the tail around the checkpoint. */
const HEAD_BYTES = 64 * 1024;
const TAIL_BYTES = 1024 * 1024;
/** A batch of records without counts cannot grow the pending set forever. */
const MAX_PENDING_RECORDS = 32;

/**
 * Large `response_item` rows in a rollout are tool output or assistant text;
 * the cost scan needs neither (only a user message's opening line supplies a
 * title). Parsing a multi-megabyte JSON line just to discard it spikes a
 * worker's heap, so a canonical Codex envelope that names a non-user message
 * is skipped without materializing its payload. Any other shape falls through
 * to the full parse.
 */
const LARGE_RESPONSE_ITEM_BYTES = 256 * 1024;
const LARGE_RESPONSE_ITEM_PREFIX =
  /^\{"timestamp":"[^"]*","ordinal":\d+,"type":"response_item","payload":\{"type":"([^"]+)"/;
const HEAD_TIMESTAMP_RE = /^\{"timestamp":"([^"]+)"/;
const MESSAGE_ROLE = /,"role":"([^"]+)"/;

function isLargeNonUserResponseItem(text: string): boolean {
  if (text.length < LARGE_RESPONSE_ITEM_BYTES) return false;
  const head = text.slice(0, 1024);
  const match = LARGE_RESPONSE_ITEM_PREFIX.exec(head);
  if (!match) return false;
  if (match[1] !== 'message') return true;
  const role = MESSAGE_ROLE.exec(head)?.[1];
  return role !== undefined && role !== 'user';
}

function sessionIdOf(file: string): string | null {
  const match = SESSION_ID.exec(path.basename(file));
  return match?.[1] ?? null;
}

function fileRef(full: string, conversationId: string, format: 'plain' | 'zstd'): SourceFileRef | null {
  try {
    const stat = statSync(full, { bigint: true });
    return {
      path: full,
      mtimeMs: Math.round(Number(stat.mtimeMs)),
      ctimeMs: Math.round(Number(stat.ctimeMs)),
      ino: stat.ino.toString(),
      size: Number(stat.size),
      conversationId,
      format,
    };
  } catch {
    return null;
  }
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

/**
 * Every rollout under the Codex roots, archived threads included.
 *
 * A compressed rollout is a real thread and is read like any other. The same
 * thread can leave a plain file and a `.jsonl.zst` copy behind (or two plain
 * copies after a move); one physical file is enough, so the plain, newest copy
 * wins.
 *
 * A file that exists but cannot be stat'ed is reported as unreadable and its
 * name is retained: its facts must survive while the rest of the corpus can
 * still notice real deletions.
 */
export function listCostFiles(): SourceDiscovery {
  const byId = new Map<string, { file: SourceFileRef; compressed: boolean }>();
  const unreadable: NonNullable<SourceDiscovery['unreadable']> = [];
  const retained = new Set<string>();
  let complete = true;
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (!missing(error)) complete = false;
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      const lower = entry.name.toLowerCase();
      const compressed = lower.endsWith('.jsonl.zst');
      if (!compressed && !lower.endsWith('.jsonl')) continue;
      const base = compressed ? entry.name.slice(0, -'.zst'.length) : entry.name;
      const id = sessionIdOf(base);
      if (!id) continue;
      const file = fileRef(full, id, compressed ? 'zstd' : 'plain');
      if (!file) {
        if (existsSync(full)) {
          unreadable.push({ path: full, reason: 'permission' });
          retained.add(entry.name);
        }
        continue;
      }
      const current = byId.get(id);
      const better =
        !current ||
        (current.compressed && !compressed) ||
        (current.compressed === compressed && file.mtimeMs > current.file.mtimeMs);
      if (better) byId.set(id, { file, compressed });
    }
  };

  for (const root of [sessionsDir(), archivedSessionsDir()]) {
    if (!existsSync(root)) continue;
    walk(root);
  }
  const files = [...byId.values()].map((entry) => entry.file);
  files.sort((a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path));
  return {
    files,
    complete,
    ...(unreadable.length > 0 ? { unreadable } : {}),
    ...(retained.size > 0 ? { retainedFileNames: [...retained] } : {}),
  };
}

interface CodexUsage {
  /** `input_tokens` as recorded; it includes the cached part. */
  input: number;
  cached: number;
  output: number;
  cacheWrite: number;
}

interface PendingRecord {
  usage: CodexUsage;
  at: string | null;
}

interface RolloutCostState {
  sessionId: string | null;
  /**
   * The thread whose ordinal sequence this file extends. A fork continues its
   * base's ordinals and may repeat its rows; keying event ids by the base makes
   * those copies dedupe, while an independent thread keeps its own namespace.
   */
  lineageId: string | null;
  /** The parent thread when this rollout belongs to a subagent child. */
  parentThreadId: string | null;
  /** The thread at the top of the spawn chain; resolved once per file. */
  rootThreadId: string | null;
  cwd: string | null;
  model: string | null;
  title: string;
  firstAt: string | null;
  lastAt: string | null;
  /** The last cumulative total, for counts that carry no `last_token_usage`. */
  previousTotal: CodexUsage | null;
  /**
   * Records above the resume checkpoint whose duplicate counts may land after
   * it. Their counts must not be counted a second time.
   */
  pendingRecords: PendingRecord[];
}

interface UsageItem {
  kind: 'record' | 'count';
  at: string | null;
  model: string | null;
  usage: CodexUsage;
  responseId: string | null;
  ordinal: number | null;
  lineStart: number;
}

interface MessageItem {
  kind: 'message';
  at: string | null;
  messageId: string | null;
  lineStart: number;
}

type RolloutItem = UsageItem | MessageItem;

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  let text = '';
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const item = block as { type?: unknown; text?: unknown };
    if ((item.type === 'input_text' || item.type === 'text') && typeof item.text === 'string') text += item.text;
  }
  return text;
}

function titleOf(text: string): string {
  const line =
    text
      .trim()
      .split('\n')
      .find((value) => value.trim()) ?? '';
  return line.length > 80 ? `${line.slice(0, 80)}…` : line;
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

function usageOf(value: unknown): CodexUsage {
  const usage = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  return {
    input: count(usage.input_tokens),
    cached: count(usage.cached_input_tokens),
    output: count(usage.output_tokens),
    cacheWrite: count(usage.cache_write_input_tokens),
  };
}

function emptyCodexUsage(): CodexUsage {
  return { input: 0, cached: 0, output: 0, cacheWrite: 0 };
}

function addUsage(left: CodexUsage, right: CodexUsage): CodexUsage {
  return {
    input: left.input + right.input,
    cached: left.cached + right.cached,
    output: left.output + right.output,
    cacheWrite: left.cacheWrite + right.cacheWrite,
  };
}

function nonzero(usage: CodexUsage): boolean {
  return usage.input > 0 || usage.output > 0 || usage.cacheWrite > 0;
}

function sameUsage(left: CodexUsage, right: CodexUsage): boolean {
  return (
    left.input === right.input &&
    left.cached === right.cached &&
    left.output === right.output &&
    left.cacheWrite === right.cacheWrite
  );
}

function withinWindow(left: string | null, right: string | null): boolean {
  if (!left || !right) return true;
  const a = Date.parse(left);
  const b = Date.parse(right);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return true;
  return Math.abs(a - b) <= PAIR_WINDOW_MS;
}

/**
 * The increment a `token_count` row reports.
 *
 * `last_token_usage` is the per-call figure and is used when present. Older
 * rows may carry only `total_token_usage`; the difference from the previous
 * total is then the increment. A decrease is a reset, not negative usage: the
 * new total becomes the baseline and nothing is counted for that observation.
 */
function countUsage(payload: Record<string, unknown>, state: RolloutCostState): CodexUsage | null {
  const info = payload.info && typeof payload.info === 'object' ? (payload.info as Record<string, unknown>) : null;
  if (!info) return null;
  const total = info.total_token_usage ? usageOf(info.total_token_usage) : null;
  const last = info.last_token_usage ? usageOf(info.last_token_usage) : null;
  if (last) {
    if (total) state.previousTotal = total;
    return nonzero(last) ? last : null;
  }
  if (!total) return null;
  const previous = state.previousTotal;
  state.previousTotal = total;
  if (!previous) return nonzero(total) ? total : null;
  const delta: CodexUsage = {
    input: total.input - previous.input,
    cached: total.cached - previous.cached,
    output: total.output - previous.output,
    cacheWrite: total.cacheWrite - previous.cacheWrite,
  };
  if (delta.input < 0 || delta.cached < 0 || delta.output < 0 || delta.cacheWrite < 0) return null;
  return nonzero(delta) ? delta : null;
}

/**
 * Where this rollout's usage belongs.
 *
 * A child thread has its own rollout, and the parent's `token_usage_record`
 * rows cover only the parent's own responses. Its usage therefore has to be
 * recorded under the parent conversation, or the parent's bill silently loses
 * the subagent's share.
 *
 * A child of a child resolves to the same top thread the read side shows
 * (`codexSubagents.ownerOf`), not to the intermediate thread: that middle
 * thread has no conversation of its own, so billing it would create a ghost
 * session and under-count the root.
 */
function conversationIdOf(state: RolloutCostState, ref: SourceFileRef): string {
  const threadId = state.sessionId ?? ref.conversationId ?? '';
  if (!state.parentThreadId) return threadId;
  if (!threadId) return state.parentThreadId;
  state.rootThreadId ??=
    codexSubagents.ownerOf?.(threadId, ref.path, { allowSyncLookup: true }) ?? state.parentThreadId;
  return state.rootThreadId;
}

function applyMeta(payload: Record<string, unknown>, state: RolloutCostState): void {
  if (typeof payload.id === 'string') state.sessionId = payload.id;
  else if (typeof payload.session_id === 'string') state.sessionId = payload.session_id;
  state.parentThreadId = parentThreadIdOf(payload) ?? state.parentThreadId;
  if (typeof payload.cwd === 'string') state.cwd = payload.cwd;
  const base = payload.history_base;
  if (base && typeof base === 'object' && !Array.isArray(base)) {
    const threadId = (base as Record<string, unknown>).thread_id;
    if (typeof threadId === 'string' && threadId) state.lineageId = threadId;
  }
  state.lineageId ??= state.sessionId;
}

function rememberRecord(state: RolloutCostState, usage: CodexUsage, at: string | null): void {
  state.pendingRecords.push({ usage, at });
  if (state.pendingRecords.length > MAX_PENDING_RECORDS) {
    state.pendingRecords.splice(0, state.pendingRecords.length - MAX_PENDING_RECORDS);
  }
}

/** A count that repeats one of the prefix's records pairs with it and is dropped. */
function consumePendingRecord(state: RolloutCostState, usage: CodexUsage, at: string | null): void {
  const index = state.pendingRecords.findIndex(
    (record) => sameUsage(record.usage, usage) && withinWindow(record.at, at),
  );
  if (index >= 0) state.pendingRecords.splice(index, 1);
}

/**
 * Recover the facts that live above the resume checkpoint without reading the
 * whole prefix.
 *
 * The header names the session and its fork base; the tail around the
 * checkpoint names the current model, the last cumulative total and any record
 * whose duplicate count has not been written yet. A session that never changes
 * model keeps the header's model, so the middle is only read when neither
 * window names one.
 */
async function seedFromPrefix(
  file: string,
  end: number,
  format: TranscriptFormat | undefined,
  state: RolloutCostState,
): Promise<void> {
  if (end <= 0) return;
  if (end <= HEAD_BYTES + TAIL_BYTES) {
    await scanPrefixRange(file, 0, end, format, state);
    return;
  }
  await scanPrefixRange(file, 0, HEAD_BYTES, format, state);
  // The head's pending records are long past; only the tail is near the cut.
  state.pendingRecords = [];
  const tailStart = end - TAIL_BYTES;
  const tailModel = await scanPrefixRange(file, tailStart, end, format, state);
  if (!tailModel) {
    // The last turn may have written more than the tail window since its
    // `turn_context`. Read the middle instead of keeping a stale model and an
    // old cumulative total; the tail is replayed so the final state is newest.
    state.previousTotal = null;
    state.pendingRecords = [];
    await scanPrefixRange(file, HEAD_BYTES, end, format, state);
  }
}

async function scanPrefixRange(
  file: string,
  from: number,
  to: number,
  format: TranscriptFormat | undefined,
  state: RolloutCostState,
): Promise<boolean> {
  const start = from > 0 ? alignToLineStart(file, from) : 0;
  if (start >= to) return false;
  let sawModel = false;
  await readTranscript(file, { mode: 'line', fromOffset: start, stopAt: to, format }, (line) => {
    if (!line.text.trim()) return;
    if (isLargeNonUserResponseItem(line.text)) return;
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line.text) as Record<string, unknown>;
    } catch {
      return;
    }
    const payload = row.payload && typeof row.payload === 'object' ? (row.payload as Record<string, unknown>) : {};
    const type = typeof row.type === 'string' ? row.type : '';
    if (type === 'session_meta') {
      applyMeta(payload, state);
      return;
    }
    if (type === 'turn_context') {
      if (typeof payload.model === 'string') {
        state.model = payload.model;
        sawModel = true;
      }
      if (typeof payload.cwd === 'string') state.cwd = payload.cwd;
      return;
    }
    const timestamp = typeof row.timestamp === 'string' ? row.timestamp : null;
    if (type === 'token_usage_record') {
      rememberRecord(state, usageOf(payload.usage), timestamp);
      return;
    }
    if (type === 'event_msg' && payload.type === 'token_count') {
      const usage = countUsage(payload, state);
      if (usage) consumePendingRecord(state, usage, timestamp);
    }
  });
  return sawModel;
}

/**
 * Pair each record with the count row that repeats it.
 *
 * A record is authoritative (it has a response id and a per-response model),
 * but its count is still a real row. A count can also cover several responses
 * of one turn; such a count matches the sum of the run of unpaired records
 * before it. The window guards against consuming an identical call from a much
 * later turn, and records carried over from the prefix are consumed here so a
 * checkpoint that lands between a record and its duplicate cannot bill twice.
 */
function reconcileUsage(items: RolloutItem[], pendingRecords: PendingRecord[]): Set<number> {
  const consumed = new Set<number>();
  const pairedRecords = new Set<number>();
  const counts = new Map<string, number[]>();
  const keyOf = (usage: CodexUsage): string => `${usage.input},${usage.cached},${usage.output},${usage.cacheWrite}`;
  items.forEach((item, index) => {
    if (item.kind !== 'count') return;
    const key = keyOf(item.usage);
    const list = counts.get(key);
    if (list) list.push(index);
    else counts.set(key, [index]);
  });

  // Counts that repeat a record from the prefix.
  for (let index = 0; index < items.length && pendingRecords.length > 0; index += 1) {
    const item = items[index];
    if (item.kind !== 'count') continue;
    const match = pendingRecords.findIndex(
      (record) => sameUsage(record.usage, item.usage) && withinWindow(record.at, item.at),
    );
    if (match >= 0) {
      consumed.add(index);
      pendingRecords.splice(match, 1);
      continue;
    }
    for (let take = Math.min(pendingRecords.length, MAX_PENDING_RECORDS); take >= 2; take -= 1) {
      const slice = pendingRecords.slice(-take);
      // The oldest record of a smaller window may be newer, so an old record
      // at the front of this window must not stop the search.
      if (!withinWindow(slice[0]?.at ?? null, item.at)) continue;
      let sum = emptyCodexUsage();
      for (const record of slice) sum = addUsage(sum, record.usage);
      if (sameUsage(sum, item.usage)) {
        consumed.add(index);
        pendingRecords.splice(pendingRecords.length - take, take);
        break;
      }
    }
  }

  // A record consumes the first following count with the same usage.
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (item.kind !== 'record') continue;
    const list = counts.get(keyOf(item.usage));
    if (!list) continue;
    let at = 0;
    while (at < list.length && list[at] <= index) at += 1;
    while (at < list.length && consumed.has(list[at])) at += 1;
    if (at >= list.length) continue;
    const candidate = items[list[at]];
    if (candidate.kind !== 'count' || !withinWindow(item.at, candidate.at)) continue;
    consumed.add(list[at]);
    pairedRecords.add(index);
  }

  // A count that aggregates several unpaired records of the same turn.
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (item.kind !== 'count' || consumed.has(index)) continue;
    let sum = emptyCodexUsage();
    let covered = 0;
    const used: number[] = [];
    for (let back = index - 1; back >= 0 && covered < MAX_PENDING_RECORDS; back -= 1) {
      const previous = items[back];
      if (previous.kind === 'count') break;
      if (previous.kind !== 'record' || pairedRecords.has(back)) continue;
      if (!withinWindow(previous.at, item.at)) break;
      sum = addUsage(sum, previous.usage);
      used.push(back);
      covered += 1;
      if (covered >= 2 && sameUsage(sum, item.usage)) {
        consumed.add(index);
        for (const record of used) pairedRecords.add(record);
        break;
      }
    }
  }
  return consumed;
}

function ledgerTokens(usage: CodexUsage): UsageEvent['tokens'] {
  return {
    // Codex reports cached tokens inside input; the ledger's `input` means
    // fresh input only, the same split Claude reports.
    input: Math.max(0, usage.input - usage.cached),
    output: usage.output,
    cacheRead: usage.cached,
    cacheWrite: usage.cacheWrite,
    cacheWrite1h: 0,
  };
}

export async function parseCodexCostFile(ref: SourceFileRef, options: ParseOptions = {}): Promise<SourceBatch | null> {
  const file = ref.path;
  const state: RolloutCostState = {
    sessionId: ref.conversationId ?? sessionIdOf(file),
    lineageId: null,
    parentThreadId: null,
    rootThreadId: null,
    cwd: null,
    model: null,
    title: '',
    firstAt: null,
    lastAt: null,
    previousTotal: null,
    pendingRecords: [],
  };
  const items: RolloutItem[] = [];
  let resumed = false;
  let consumedBytes = 0;
  let checkpointHash = '';

  const handle = (line: TranscriptLine): void => {
    if (!line.text.trim()) return;
    if (isLargeNonUserResponseItem(line.text)) {
      // The row payload is skipped, but its envelope timestamp still bounds
      // the conversation's active range.
      const match = HEAD_TIMESTAMP_RE.exec(line.text.slice(0, 64));
      if (match) {
        const timestamp = match[1]!;
        if (!state.firstAt) state.firstAt = timestamp;
        if (!state.lastAt || timestamp > state.lastAt) state.lastAt = timestamp;
      }
      return;
    }
    let row: Record<string, unknown>;
    try {
      row = JSON.parse(line.text) as Record<string, unknown>;
    } catch {
      return;
    }
    const payload = row.payload && typeof row.payload === 'object' ? (row.payload as Record<string, unknown>) : {};
    const type = typeof row.type === 'string' ? row.type : '';
    const timestamp = typeof row.timestamp === 'string' ? row.timestamp : null;
    if (timestamp) {
      if (!state.firstAt) state.firstAt = timestamp;
      if (!state.lastAt || timestamp > state.lastAt) state.lastAt = timestamp;
    }

    if (type === 'session_meta') {
      applyMeta(payload, state);
      return;
    }
    if (type === 'turn_context') {
      if (typeof payload.model === 'string') state.model = payload.model;
      if (typeof payload.cwd === 'string' && !state.cwd) state.cwd = payload.cwd;
      return;
    }
    if (type === 'response_item') {
      if (payload.type !== 'message' || payload.role !== 'user') return;
      const text = textOf(payload.content);
      if (text && !state.title) state.title = titleOf(text);
      items.push({
        kind: 'message',
        at: timestamp,
        messageId: typeof payload.id === 'string' ? payload.id : null,
        lineStart: line.start,
      });
      return;
    }
    if (type === 'token_usage_record') {
      items.push({
        kind: 'record',
        at: timestamp,
        model: state.model,
        usage: usageOf(payload.usage),
        responseId: typeof payload.response_id === 'string' ? payload.response_id : null,
        ordinal: null,
        lineStart: line.start,
      });
      return;
    }
    if (type !== 'event_msg' || payload.type !== 'token_count') return;
    const usage = countUsage(payload, state);
    if (!usage) return;
    items.push({
      kind: 'count',
      at: timestamp,
      model: state.model,
      usage,
      responseId: null,
      ordinal: typeof row.ordinal === 'number' ? row.ordinal : null,
      lineStart: line.start,
    });
  };

  try {
    const read = await readTranscript(
      file,
      {
        mode: 'line',
        startOffset: options.startOffset,
        expectedPrefixHash: options.expectedPrefixHash,
        format: ref.format,
        onOpen: async (info) => {
          resumed = info.resumed;
          // Seed before the suffix is read: the prefix's model and totals are
          // older than anything the new rows carry.
          if (info.resumed) await seedFromPrefix(file, info.startOffset, ref.format, state);
        },
      },
      handle,
    );
    consumedBytes = read.consumedBytes;
    checkpointHash = read.prefixHash;
  } catch {
    return null;
  }

  const conversationId = conversationIdOf(state, ref);
  if (!conversationId) return null;
  const subagent = state.parentThreadId !== null;
  const lineage = state.lineageId ?? state.sessionId ?? ref.conversationId ?? path.basename(file);
  const consumedCounts = reconcileUsage(items, state.pendingRecords);
  const events: UsageEvent[] = [];
  items.forEach((item, index) => {
    if (item.kind === 'message') {
      events.push({
        id: `msg:${item.messageId ?? `${lineage}:${item.lineStart}`}`,
        source: SOURCE,
        conversationId,
        occurredAt: item.at,
        user: true,
        assistant: false,
        model: null,
        tokens: emptyUsage(),
        tools: [],
        covered: false,
        subagent,
      });
      return;
    }
    if (item.kind === 'count' && consumedCounts.has(index)) return;
    events.push({
      id:
        item.kind === 'record'
          ? `resp:${item.responseId ?? `${lineage}:${item.lineStart}`}`
          : `tok:${lineage}:${item.ordinal ?? item.lineStart}`,
      source: SOURCE,
      conversationId,
      occurredAt: item.at,
      user: false,
      assistant: true,
      model: item.model,
      tokens: ledgerTokens(item.usage),
      tools: [],
      covered: false,
      subagent,
    });
  });

  const conversation: ConversationFact = {
    source: SOURCE,
    id: conversationId,
    title: state.title,
    projectPath: state.cwd,
    projectDir: state.cwd ? path.basename(state.cwd) || state.cwd : '',
    firstAt: state.firstAt,
    lastAt: state.lastAt,
    subagent,
    coveredUntil: null,
    hasCostState: false,
  };

  return {
    events,
    sessionCosts: [],
    conversations: [conversation],
    resumed,
    consumedBytes,
    prefixHash: checkpointHash,
  };
}
