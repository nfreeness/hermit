import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs';
import { open as openAsync, stat as statAsync } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  readPackedTranscript,
  readPackedTranscriptPrefixWindow,
  readPackedTranscriptWindow,
  splitTranscriptWindows,
  type TranscriptWindowSegments,
} from '../../transcript/read.js';
import { transcriptFormat, transcriptFormatAsync, type TranscriptFormat } from '../../transcript/format.js';
import {
  boundedFileIdentity,
  readBoundedTailText,
  TAIL_READ_MAX_BYTES,
  type BoundedTailText,
} from '../../transcript/bounded-read.js';

/**
 * Disk access shared by the Codex rollout reader.
 *
 * A rollout is a JSON-lines log, plain or packed (`.jsonl.zst`). Reads are
 * bounded: a very large thread is read from both ends (its header at the top,
 * the live tail at the bottom) instead of being loaded whole, and the caller is
 * told that the middle was dropped. A plain file is windowed by seeking; a
 * packed archive is decompressed, so a synchronous read caps the inflated size
 * at a higher ceiling and keeps head and tail, while the index pass streams the
 * archive and needs no ceiling at all.
 */

const MAX_ROLLOUT_BYTES = 8 * 1024 * 1024;
/**
 * The inflated-size ceiling for a synchronous packed read. A synchronous
 * reader cannot stream, so an archive beyond this is too large to detail-read;
 * the index pass streams it and is not limited by this.
 */
const MAX_PACKED_ROLLOUT_BYTES = 64 * 1024 * 1024;
/** Enough for the `session_meta` header, which is always the first row. */
const HEAD_BYTES = 256 * 1024;
/** sessions / year / month / day — deeper directories are not part of the layout. */
const MAX_ROLLOUT_DEPTH = 4;

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/**
 * `rollout-<ISO time>-<threadId>.jsonl` for an original, and
 * `rollout-<ISO time>-<threadId>_<fileId>.jsonl` for a replacement the runtime
 * wrote when an edit cut the branch (`fileId` is that file's own identity;
 * `session_meta.id` of both files is the thread id). A packed rollout keeps the
 * same name with `.zst` appended.
 */
const ROLLOUT_NAME = new RegExp(`^rollout-(.+)-(${UUID})(?:_(${UUID}))?\\.jsonl(\\.zst)?$`, 'i');

interface RolloutName {
  /** The conversation; both an original and its replacements share it. */
  threadId: string;
  /** The replacement's own identity, or null for the original rollout. */
  fileId: string | null;
  /** The runtime packed the file; it is read through the shared decompressor. */
  packed: boolean;
}

/** The ids encoded in a rollout file name, or null when it is not a rollout. */
export function parseRolloutFileName(name: string): RolloutName | null {
  const match = ROLLOUT_NAME.exec(path.basename(name));
  if (!match) return null;
  return { threadId: match[2], fileId: match[3] ?? null, packed: match[4] !== undefined };
}

export interface RolloutRow {
  timestamp?: string;
  type?: string;
  payload?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface RolloutRead {
  rows: RolloutRow[];
  /** The file was larger than the read cap; the middle is missing. */
  truncated: boolean;
  /**
   * Ascending final-row indices of the first row after every dropped middle
   * (0..rows.length). Empty exactly when the read was not truncated.
   */
  gaps: number[];
}

/** A fork references its source history instead of copying the rows. */
interface HistoryBase {
  threadId: string;
  endOrdinalExclusive?: number;
  endByteOffset?: number;
}

/** Codex's state root, honouring the environment override the CLI uses. */
export function codexHome(): string {
  const override = process.env.CODEX_HOME?.trim();
  return override ? path.resolve(override) : path.join(os.homedir(), '.codex');
}

export function sessionsDir(): string {
  return path.join(codexHome(), 'sessions');
}

/**
 * Threads the runtime archived. Archiving moves the rollout out of `sessions`
 * (or replaces it with a `.jsonl.zst` copy); both sides of the reader must
 * still see the conversation, otherwise an archived thread would look deleted.
 */
export function archivedSessionsDir(): string {
  return path.join(codexHome(), 'archived_sessions');
}

/**
 * Read a rollout as rows.
 *
 * Damaged or half-written lines are skipped rather than failing the read: a
 * live writer can be caught mid-flush, and an index pass that throws would
 * retry the same bytes forever.
 *
 * A fork's rollout holds only its own new rows. `session_meta.history_base`
 * names the source thread and the cut, so the source's rows are read first and
 * the fork opens with the conversation it branched from. The source's
 * `session_meta` is dropped: the fork has its own.
 */
export function readRolloutRows(file: string): RolloutRead {
  return readRolloutRowsRecursive(file, new Set());
}

/**
 * Read a rollout for the index pass.
 *
 * The index worker can await, so a packed archive is streamed once into bounded
 * head and tail windows instead of being inflated whole: a thread of any size
 * gets a summary, and its middle rows are marked truncated the same way a large
 * plain file's are. Detail reads stay synchronous and keep the smaller cap.
 */
export async function readRolloutRowsAsync(file: string): Promise<RolloutRead> {
  return readRolloutRowsAsyncRecursive(file, new Set());
}

/** Parse rollout JSONL text exactly as the reader does. */
export function parseRolloutRowsText(raw: string): RolloutRow[] {
  return parseRows(raw);
}

function windowRowsFromSegments(segments: TranscriptWindowSegments): { rows: RolloutRow[]; gap: number } {
  const head = parseRows(segments.headText);
  const tail = parseRows(segments.tailText);
  return { rows: [...head, ...tail], gap: head.length };
}

interface WindowTextRead {
  text: string;
  truncated: boolean;
  segments?: TranscriptWindowSegments;
}

function rowsFromWindowRead(read: WindowTextRead): { rows: RolloutRow[]; gaps: number[] } {
  if (!read.truncated) return { rows: parseRows(read.text), gaps: [] };
  if (!read.segments) {
    // Missing segment evidence is conservative: treat every retained row as
    // preceding the gap so the gap proof can never pass on it.
    const rows = parseRows(read.text);
    return { rows, gaps: [rows.length] };
  }
  const { rows, gap } = windowRowsFromSegments(read.segments);
  return { rows, gaps: [gap] };
}

function filterRowsWithGaps(
  rows: RolloutRow[],
  gaps: number[],
  keep: (row: RolloutRow, index: number) => boolean,
): { rows: RolloutRow[]; gaps: number[] } {
  const keptPrefix = new Array<number>(rows.length + 1);
  keptPrefix[0] = 0;
  const out: RolloutRow[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    if (keep(rows[i]!, i)) out.push(rows[i]!);
    keptPrefix[i + 1] = out.length;
  }
  const mapped = gaps.map((gap) => {
    if (!Number.isFinite(gap) || !Number.isInteger(gap) || gap < 0 || gap > rows.length) return gap;
    return keptPrefix[gap]!;
  });
  return { rows: out, gaps: mapped };
}

function mergeRolloutReads(inherited: RolloutRead, own: RolloutRead): RolloutRead {
  return {
    rows: [...inherited.rows, ...own.rows],
    truncated: inherited.truncated || own.truncated,
    gaps: [...inherited.gaps, ...own.gaps.map((gap) => gap + inherited.rows.length)],
  };
}

/**
 * Read the newest ≤ `maxBytes` of one rollout for a bounded tail parse.
 * Plain files seek to a line boundary; packed archives stream head+tail
 * within the same cap before the leading partial line is dropped.
 */
export async function readRolloutTailText(
  file: string,
  maxBytes = TAIL_READ_MAX_BYTES,
): Promise<
  { ok: true; read: BoundedTailText } | { ok: false; reason: 'missing' | 'changed' | 'unreadable' | 'line-boundary' }
> {
  const format = transcriptFormat(file);
  if (format === 'plain') {
    const outcome = readBoundedTailText(file, maxBytes);
    if (outcome.ok) return outcome;
    return {
      ok: false,
      reason:
        outcome.reason === 'line-boundary'
          ? 'line-boundary'
          : outcome.reason === 'missing'
            ? 'missing'
            : outcome.reason === 'changed'
              ? 'changed'
              : 'unreadable',
    };
  }
  const before = boundedFileIdentity(file);
  if (before === 'missing') return { ok: false, reason: 'missing' };
  let packed: { text: string; truncated: boolean };
  try {
    packed = await readPackedTranscriptWindow(file, format, {
      maxBytes,
      headBytes: 0,
      tailBytes: maxBytes,
    });
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
  const after = boundedFileIdentity(file);
  if (after !== before) return { ok: false, reason: 'changed' };
  let text = packed.text;
  let startOffset = 0;
  if (packed.truncated) {
    const newline = text.indexOf('\n');
    if (newline < 0 || newline + 1 >= text.length) return { ok: false, reason: 'line-boundary' };
    startOffset = newline + 1;
    text = text.slice(newline + 1);
  }
  return {
    ok: true,
    read: {
      text,
      startOffset,
      truncated: packed.truncated,
      fileIdentity: before,
      bytesRead: Buffer.byteLength(text, 'utf8'),
    },
  };
}

async function readRolloutRowsAsyncRecursive(file: string, visited: Set<string>): Promise<RolloutRead> {
  const read = await readFileRowsAsync(file);
  const base = historyBaseOf(read.rows);
  if (!base || visited.has(file)) return read;
  const baseFile = findHistoryBaseFile(base.threadId);
  if (!baseFile || baseFile === file || visited.has(baseFile)) return read;
  visited.add(file);
  const inherited = await readHistoryRowsAsync(baseFile, base, visited);
  return mergeRolloutReads(inherited, read);
}

async function readFileRowsAsync(file: string): Promise<RolloutRead> {
  const format = transcriptFormat(file);
  if (format === 'plain') return readFileRows(file);
  const packed = await readPackedTranscriptWindow(file, format, {
    maxBytes: MAX_ROLLOUT_BYTES,
    headBytes: HEAD_BYTES,
    tailBytes: MAX_ROLLOUT_BYTES - HEAD_BYTES,
  });
  const read = rowsFromWindowRead(packed);
  return { rows: read.rows, truncated: packed.truncated, gaps: read.gaps };
}

async function readHistoryRowsAsync(file: string, base: HistoryBase, visited: Set<string>): Promise<RolloutRead> {
  if (base.endOrdinalExclusive === undefined && base.endByteOffset !== undefined) {
    const format = transcriptFormat(file);
    const limit = Number.isFinite(base.endByteOffset) ? Math.max(0, Math.trunc(base.endByteOffset)) : 0;
    const prefix: WindowTextRead =
      format === 'plain'
        ? readUpToByte(file, limit)
        : await readPackedTranscriptPrefixWindow(file, format, {
            maxPrefixBytes: limit,
            maxBytes: MAX_ROLLOUT_BYTES,
            headBytes: HEAD_BYTES,
            tailBytes: MAX_ROLLOUT_BYTES - HEAD_BYTES,
          });
    const read = rowsFromWindowRead(prefix);
    const filtered = filterRowsWithGaps(read.rows, read.gaps, (row) => row.type !== 'session_meta');
    return { rows: filtered.rows, truncated: prefix.truncated, gaps: filtered.gaps };
  }
  const read = await readRolloutRowsAsyncRecursive(file, visited);
  const cutoff = base.endOrdinalExclusive;
  const filtered = filterRowsWithGaps(read.rows, read.gaps, (row) => {
    if (row.type === 'session_meta') return false;
    if (cutoff === undefined) return true;
    const ordinal = typeof row.ordinal === 'number' ? row.ordinal : undefined;
    return ordinal === undefined ? true : ordinal < cutoff;
  });
  return { rows: filtered.rows, truncated: read.truncated, gaps: filtered.gaps };
}

function readRolloutRowsRecursive(file: string, visited: Set<string>): RolloutRead {
  const read = readFileRows(file);
  const base = historyBaseOf(read.rows);
  if (!base || visited.has(file)) return read;
  const baseFile = findHistoryBaseFile(base.threadId);
  if (!baseFile || baseFile === file || visited.has(baseFile)) return read;
  visited.add(file);
  const inherited = readHistoryRows(baseFile, base, visited);
  return mergeRolloutReads(inherited, read);
}

function readFileRows(file: string): RolloutRead {
  const format = transcriptFormat(file);
  if (format !== 'plain') {
    // A packed rollout is frozen: it can no longer be appended to, so reading
    // it whole loses nothing. The shared layer bounds the inflated size and
    // throws on a damaged archive, so a bad file never becomes rows.
    const packed = readPackedRowsText(file, format);
    const read = rowsFromWindowRead(packed);
    return { rows: read.rows, truncated: packed.truncated, gaps: read.gaps };
  }
  const stat = statSync(file);
  if (stat.size <= MAX_ROLLOUT_BYTES) {
    const raw = readFileSync(file, 'utf8');
    return { rows: parseRows(raw), truncated: false, gaps: [] };
  }
  const segments = readHeadAndTail(file, stat.size);
  const { rows, gap } = windowRowsFromSegments(segments);
  return { rows, truncated: true, gaps: [gap] };
}

/**
 * A packed rollout's text for a synchronous reader.
 *
 * The archive has to be inflated before its tail can be read, so this uses the
 * larger synchronous ceiling and presents head and tail beyond the normal read
 * window, exactly like a large plain file. An archive above the ceiling throws:
 * a synchronous caller cannot stream it, and inventing rows is worse than
 * failing the read.
 */
function readPackedRowsText(file: string, format: TranscriptFormat): WindowTextRead {
  const buffer = readPackedTranscript(file, format, MAX_PACKED_ROLLOUT_BYTES);
  if (buffer.length <= MAX_ROLLOUT_BYTES) return { text: buffer.toString('utf8'), truncated: false };
  const head = buffer.subarray(0, HEAD_BYTES);
  const tailStart = buffer.length - (MAX_ROLLOUT_BYTES - HEAD_BYTES);
  const segments = splitTranscriptWindows(head, buffer.subarray(tailStart));
  return { text: `${segments.headText}\n${segments.tailText}`, truncated: true, segments };
}

/**
 * Read only a rollout's first row (`session_meta`) without loading the whole
 * file. Change routing asks every written thread for its parent, and that
 * answer lives in the header; reading megabytes to learn one id would make
 * the watcher the most expensive reader in the server.
 *
 * A header still being written has no newline yet: return null and let the
 * next write retry instead of caching half a row.
 */
export function readRolloutHeader(file: string, maxBytes = 1024 * 1024): RolloutRow | null {
  const format = transcriptFormat(file);
  if (format !== 'plain') return readPackedHeader(file, format, maxBytes);
  let size: number;
  try {
    size = statSync(file).size;
  } catch {
    return null;
  }
  const length = Math.min(size, maxBytes);
  if (length === 0) return null;
  const buffer = Buffer.allocUnsafe(length);
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch {
    return null;
  }
  try {
    readFully(fd, buffer, 0, length, 0);
  } catch {
    return null;
  } finally {
    try {
      closeSync(fd);
    } catch {
      /* already closed */
    }
  }
  const newline = buffer.indexOf(0x0a);
  if (newline < 0) {
    // The first row is longer than the cap (or still incomplete) and cannot
    // be parsed as one JSON object.
    return null;
  }
  return parseHeaderRow(buffer.subarray(0, newline).toString('utf8'));
}

/** Async variant of `readRolloutHeader` for watcher callbacks. */
export async function readRolloutHeaderAsync(file: string, maxBytes = 1024 * 1024): Promise<RolloutRow | null> {
  const format = await transcriptFormatAsync(file);
  if (format !== 'plain') return readPackedHeader(file, format, maxBytes);
  let size: number;
  try {
    size = (await statAsync(file)).size;
  } catch {
    return null;
  }
  const length = Math.min(size, maxBytes);
  if (length === 0) return null;
  const buffer = Buffer.allocUnsafe(length);
  let handle: Awaited<ReturnType<typeof openAsync>>;
  try {
    handle = await openAsync(file, 'r');
  } catch {
    return null;
  }
  try {
    let total = 0;
    while (total < length) {
      const { bytesRead } = await handle.read(buffer, total, length - total, total);
      if (bytesRead <= 0) break;
      total += bytesRead;
    }
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
  const newline = buffer.indexOf(0x0a);
  if (newline < 0) return null;
  return parseHeaderRow(buffer.subarray(0, newline).toString('utf8'));
}

/**
 * The header of a packed rollout, which can only be read by decompressing the
 * file whole. Selection uses this only to order a revert chain, so a damaged
 * archive or one above the synchronous ceiling yields no header and falls back
 * to mtime instead of failing the scan.
 */
function readPackedHeader(file: string, format: TranscriptFormat, maxBytes: number): RolloutRow | null {
  let buffer: Buffer;
  try {
    buffer = readPackedTranscript(file, format, MAX_PACKED_ROLLOUT_BYTES);
  } catch {
    return null;
  }
  const newline = buffer.indexOf(0x0a);
  if (newline < 0 || newline >= maxBytes) return null;
  return parseHeaderRow(buffer.subarray(0, newline).toString('utf8'));
}

function parseHeaderRow(text: string): RolloutRow | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    const value = JSON.parse(trimmed) as unknown;
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as RolloutRow;
  } catch {
    /* damaged header */
  }
  return null;
}

/** The source rows a fork inherited, cut where the runtime recorded it. */
function readHistoryRows(file: string, base: HistoryBase, visited: Set<string>): RolloutRead {
  if (base.endOrdinalExclusive === undefined && base.endByteOffset !== undefined) {
    // A byte cut is the fallback shape; the source's own header is dropped so
    // the fork's `session_meta` stays the only one the fold applies.
    const limit = Number.isFinite(base.endByteOffset) ? Math.max(0, Math.trunc(base.endByteOffset)) : 0;
    const prefix = readUpToByte(file, limit);
    const read = rowsFromWindowRead(prefix);
    const filtered = filterRowsWithGaps(read.rows, read.gaps, (row) => row.type !== 'session_meta');
    return { rows: filtered.rows, truncated: prefix.truncated, gaps: filtered.gaps };
  }
  const read = readRolloutRowsRecursive(file, visited);
  const cutoff = base.endOrdinalExclusive;
  const filtered = filterRowsWithGaps(read.rows, read.gaps, (row) => {
    if (row.type === 'session_meta') return false;
    if (cutoff === undefined) return true;
    const ordinal = typeof row.ordinal === 'number' ? row.ordinal : undefined;
    return ordinal === undefined ? true : ordinal < cutoff;
  });
  return { rows: filtered.rows, truncated: read.truncated, gaps: filtered.gaps };
}

function historyBaseOf(rows: RolloutRow[]): HistoryBase | null {
  const meta = rows.find((row) => row.type === 'session_meta');
  const payload = meta?.payload;
  const base = payload?.history_base;
  if (!base || typeof base !== 'object' || Array.isArray(base)) return null;
  const record = base as Record<string, unknown>;
  const threadId = typeof record.thread_id === 'string' ? record.thread_id : undefined;
  if (!threadId) return null;
  return {
    threadId,
    ...(typeof record.end_ordinal_exclusive === 'number' ? { endOrdinalExclusive: record.end_ordinal_exclusive } : {}),
    ...(typeof record.end_byte_offset === 'number' ? { endByteOffset: record.end_byte_offset } : {}),
  };
}

function readUpToByte(file: string, offset: number): WindowTextRead {
  const format = transcriptFormat(file);
  if (format !== 'plain') {
    // The recorded cut is a byte offset in the source's own text; a packed copy
    // holds the same bytes after decompression.
    const buffer = readPackedTranscript(file, format, MAX_PACKED_ROLLOUT_BYTES);
    const limit = Math.max(0, Math.min(offset, buffer.length));
    if (limit <= MAX_ROLLOUT_BYTES) {
      return { text: buffer.subarray(0, limit).toString('utf8'), truncated: false };
    }
    const headLength = HEAD_BYTES;
    const tailLength = MAX_ROLLOUT_BYTES - HEAD_BYTES;
    const segments = splitTranscriptWindows(buffer.subarray(0, headLength), buffer.subarray(limit - tailLength, limit));
    return { text: `${segments.headText}\n${segments.tailText}`, truncated: true, segments };
  }
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size;
    const limit = Math.max(0, Math.min(offset, size));
    if (limit <= MAX_ROLLOUT_BYTES) {
      const buffer = Buffer.allocUnsafe(limit);
      if (limit > 0) readFully(fd, buffer, 0, limit, 0);
      return { text: buffer.toString('utf8'), truncated: false };
    }
    const headLength = Math.min(HEAD_BYTES, limit);
    const tailLength = Math.min(MAX_ROLLOUT_BYTES - headLength, limit - headLength);
    const head = Buffer.allocUnsafe(headLength);
    const tail = Buffer.allocUnsafe(tailLength);
    readFully(fd, head, 0, headLength, 0);
    readFully(fd, tail, 0, tailLength, limit - tailLength);
    const segments = splitTranscriptWindows(head, tail);
    return { text: `${segments.headText}\n${segments.tailText}`, truncated: true, segments };
  } finally {
    closeSync(fd);
  }
}

/**
 * Find one thread's rollout file without opening any transcript.
 *
 * The date directories encode when the thread started, not its id, so the
 * search walks the tree and matches the id suffix in the file name. Archived
 * threads are part of the same corpus.
 *
 * Editing a prompt (`thread/revert`) rewrites the branch into a replacement
 * file named `rollout-<time>-<threadId>_<fileId>.jsonl`; the original file
 * keeps the turns that were cut. The thread's current file is therefore the
 * head of its revert chain, not necessarily the one named only after its id.
 */
export function findRolloutFile(id: string): string | null {
  if (!id || id.includes('/') || id.includes('\\')) return null;
  const candidates = walkRolloutFiles((name) => name.threadId === id || name.fileId === id);
  const threadFiles = candidates.filter((candidate) => candidate.threadId === id);
  if (threadFiles.length > 0) return currentRollout(threadFiles)?.file ?? null;
  // A file id names exactly one replacement.
  return newest(candidates);
}

interface RolloutCandidate {
  file: string;
  threadId: string;
  fileId: string | null;
  /** The runtime packed this copy; it is decompressed on read. */
  packed: boolean;
  mtimeMs: number;
}

/**
 * A plain rollout and its packed copy are the same physical file. When both
 * are present the plain one is the live source; the archive only stands in for
 * a thread whose plain file is gone.
 *
 * A revert chain keeps its packed members: an archived original is still the
 * prefix a replacement inherits, so dropping it would lose the history the
 * source file held. Outside a chain every packed copy is a duplicate of the
 * plain rollout, whatever directory the runtime archived it to.
 */
export function preferPlain<T extends RolloutCandidate>(candidates: T[]): T[] {
  const plain = new Set(candidates.filter((candidate) => !candidate.packed).map((candidate) => candidate.file));
  if (plain.size === 0) return candidates;
  const chained = new Set(candidates.filter((candidate) => candidate.fileId !== null).map((c) => c.threadId));
  return candidates.filter(
    (candidate) =>
      !candidate.packed || (!plain.has(candidate.file.slice(0, -'.zst'.length)) && chained.has(candidate.threadId)),
  );
}

/** The identity a `history_base.thread_id` would use for this file. */
function identityOf(candidate: RolloutCandidate): string {
  return candidate.fileId ?? candidate.threadId;
}

/**
 * The head of a thread's revert chain.
 *
 * Every replacement references the file it retained through
 * `session_meta.history_base`, so the current file is normally the one no other
 * file in the thread names. Editing the first prompt produces a replacement
 * with no `history_base`, though, so several files can be unreferenced at once;
 * there the newest header timestamp decides, with mtime only as a tie-break.
 *
 * A replacement existing at all means the branch already moved off the
 * original: the un-suffixed file keeps the cut rows and can never be current
 * again, even when a copied corpus lost the links.
 */
export function currentRollout<T extends RolloutCandidate>(candidates: T[]): T | null {
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];
  const hasReplacement = candidates.some((candidate) => candidate.fileId !== null);
  const eligible = hasReplacement ? candidates.filter((candidate) => candidate.fileId !== null) : candidates;
  const referenced = new Set<string>();
  const timestamps = new Map<T, number>();
  for (const candidate of candidates) {
    const header = readRolloutHeader(candidate.file, HEAD_BYTES);
    const base = header ? historyBaseOf([header]) : null;
    if (base) referenced.add(base.threadId);
    timestamps.set(candidate, header ? headerTimestamp(header) : Number.NEGATIVE_INFINITY);
  }
  const heads = eligible.filter((candidate) => !referenced.has(identityOf(candidate)));
  const pool = heads.length > 0 ? heads : eligible;
  let best = pool[0];
  for (const candidate of pool) {
    const timestamp = timestamps.get(candidate) ?? Number.NEGATIVE_INFINITY;
    const bestTimestamp = timestamps.get(best) ?? Number.NEGATIVE_INFINITY;
    if (timestamp > bestTimestamp || (timestamp === bestTimestamp && candidate.mtimeMs > best.mtimeMs)) {
      best = candidate;
    }
  }
  return best;
}

/** The header's own creation time, which survives copied or rewritten mtimes. */
function headerTimestamp(header: RolloutRow): number {
  const payload = header.payload;
  const value =
    typeof payload?.timestamp === 'string'
      ? payload.timestamp
      : typeof header.timestamp === 'string'
        ? header.timestamp
        : null;
  const parsed = value === null ? Number.NaN : Date.parse(value);
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
}

/**
 * The file a `history_base.thread_id` names.
 *
 * The runtime writes a *file* identity there, not a thread identity: for the
 * original rollout the two are the same UUID, while each replacement is named
 * by its own file id. Resolving a thread id to the newest replacement would
 * let a revert chain read itself, so this lookup prefers the explicit file id
 * and falls back to the un-suffixed original.
 */
function findHistoryBaseFile(id: string): string | null {
  const candidates = walkRolloutFiles((name) => name.fileId === id || name.threadId === id);
  const exact = candidates.find((entry) => entry.fileId === id);
  if (exact) return exact.file;
  const original = candidates.find((entry) => entry.fileId === null);
  if (original) return original.file;
  // The original is gone (deleted or moved); the oldest replacement keeps the
  // longest prefix of the conversation that still exists.
  return candidates.sort((a, b) => a.mtimeMs - b.mtimeMs)[0]?.file ?? null;
}

function walkRolloutFiles(match: (name: RolloutName) => boolean): RolloutCandidate[] {
  const found: RolloutCandidate[] = [];
  const walk = (dir: string, depth: number): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < MAX_ROLLOUT_DEPTH) walk(full, depth + 1);
        continue;
      }
      const name = parseRolloutFileName(entry.name);
      if (!name || !match(name)) continue;
      let mtimeMs = 0;
      try {
        mtimeMs = statSync(full).mtimeMs;
      } catch {
        continue;
      }
      found.push({ file: full, threadId: name.threadId, fileId: name.fileId, packed: name.packed, mtimeMs });
    }
  };
  for (const root of [sessionsDir(), archivedSessionsDir()]) {
    if (!existsSync(root)) continue;
    walk(root, 1);
  }
  return preferPlain(found);
}

function newest(candidates: RolloutCandidate[]): string | null {
  let best: RolloutCandidate | null = null;
  for (const entry of candidates) {
    if (!best || entry.mtimeMs > best.mtimeMs) best = entry;
  }
  return best?.file ?? null;
}

function readHeadAndTail(file: string, size: number): TranscriptWindowSegments {
  const fd = openSync(file, 'r');
  try {
    const headLength = Math.min(HEAD_BYTES, size);
    const head = Buffer.allocUnsafe(headLength);
    readFully(fd, head, 0, headLength, 0);
    const tailLength = Math.min(MAX_ROLLOUT_BYTES - headLength, size - headLength);
    const tail = Buffer.allocUnsafe(tailLength);
    readFully(fd, tail, 0, tailLength, size - tailLength);
    return splitTranscriptWindows(head, tail);
  } finally {
    closeSync(fd);
  }
}

function readFully(fd: number, buffer: Buffer, offset: number, length: number, position: number): void {
  let total = 0;
  while (total < length) {
    const read = readSync(fd, buffer, offset + total, length - total, position + total);
    if (read <= 0) break;
    total += read;
  }
}

function parseRows(raw: string): RolloutRow[] {
  const rows: RolloutRow[] = [];
  for (const line of raw.split('\n')) {
    const text = line.trim();
    if (!text) continue;
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      continue;
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) rows.push(value as RolloutRow);
  }
  return rows;
}
