import { createReadStream, fstatSync, read as fsRead, readFileSync, readSync, statSync } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream';
import { promisify } from 'node:util';
import { createGunzip, createZstdDecompress, gunzipSync, zstdDecompressSync } from 'node:zlib';
import { prefixDigest } from './checkpoint.js';
import { transcriptFormat, type TranscriptFormat } from './format.js';

export type { TranscriptFormat } from './format.js';

/** A single transcript line larger than this is skipped instead of buffered. */
export const MAX_INDEX_LINE_BYTES = 16 * 1024 * 1024;

/**
 * The valid-row predicate shared by the parser, sparse line index and fork
 * point scan: non-empty, JSON.parse succeeds and yields a truthy value. Arrays
 * and scalars are truthy JSON values and therefore count; callers that need
 * object fields check the shape when they read them.
 */
export function parseValidTranscriptRow(text: string): Record<string, unknown> | null {
  if (!text.trim()) return null;
  try {
    const value: unknown = JSON.parse(text);
    return value ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

let skippedLongLinesSeen = 0;

/** Record overlong lines dropped by a streaming transcript read. */
export function noteSkippedLongLines(count: number): void {
  if (count > 0 && Number.isFinite(count)) skippedLongLinesSeen += Math.trunc(count);
}

/** Total overlong lines dropped in this process. */
export function skippedLongLinesCount(): number {
  return skippedLongLinesSeen;
}

/** Test hook: clear the process-wide skipped-long-lines count. */
export function __resetSkippedLongLinesForTests(): void {
  skippedLongLinesSeen = 0;
}

/** A transcript at or below this size is parsed in one pass. */
export const STREAM_THRESHOLD_BYTES = 4 * 1024 * 1024;
/** An incremental detail append at or below this size is buffered. */
export const MAX_INCREMENTAL_APPEND_BYTES = 4 * 1024 * 1024;

/** The file changed while a snapshot parse was reading it. */
export class TranscriptChangedError extends Error {
  constructor(message = 'transcript changed during parse') {
    super(message);
    this.name = 'TranscriptChangedError';
  }
}

export interface FdSnapshot {
  dev: bigint;
  ino: bigint;
  nlink: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

/** Identity of the file behind an open descriptor, for snapshot checks. */
export function snapshotFd(fd: number): FdSnapshot {
  const stat = fstatSync(fd, { bigint: true });
  return {
    dev: stat.dev,
    ino: stat.ino,
    nlink: stat.nlink,
    size: stat.size,
    mtimeNs: stat.mtimeNs,
    ctimeNs: stat.ctimeNs,
  };
}

/** Async equivalent of {@link snapshotFd} for a main-thread file handle. */
export async function snapshotFileHandle(handle: FileHandle): Promise<FdSnapshot> {
  const stat = await handle.stat({ bigint: true });
  return {
    dev: stat.dev,
    ino: stat.ino,
    nlink: stat.nlink,
    size: stat.size,
    mtimeNs: stat.mtimeNs,
    ctimeNs: stat.ctimeNs,
  };
}

/**
 * Whether the opened inode's content is unchanged. A rename over the path
 * unlinks the opened inode and updates its ctime without touching its bytes;
 * reducing the link count is the one ctime change that is not a rewrite.
 */
function unchangedOpenedContent(a: FdSnapshot, b: FdSnapshot): boolean {
  if (a.dev !== b.dev || a.ino !== b.ino) return false;
  if (a.size !== b.size || a.mtimeNs !== b.mtimeNs) return false;
  if (a.ctimeNs === b.ctimeNs) return true;
  return b.nlink < a.nlink;
}

export function sameFdSnapshot(a: FdSnapshot, b: FdSnapshot): boolean {
  return unchangedOpenedContent(a, b);
}

/**
 * Whether `after` still has the same immutable prefix as `before`: the same
 * inode, not shortened, and an unchanged file when the size did not grow.
 * Appends are allowed (active transcripts grow while being read); inode swaps,
 * truncation and same-size rewrites are not. A same-size rewrite that restored
 * mtime is caught by ctime, except when the path was replaced and the opened
 * inode was merely unlinked.
 */
export function preservesSnapshotPrefix(before: FdSnapshot, after: FdSnapshot): boolean {
  if (before.dev !== after.dev || before.ino !== after.ino) return false;
  if (after.size < before.size) return false;
  if (after.size === before.size) {
    return unchangedOpenedContent(before, after);
  }
  return true;
}

export interface SyncLineStreamOptions {
  fd: number;
  /** Snapshot size in bytes; bytes at or after it are never read. */
  size: number;
  /** First byte offset (inclusive). */
  start?: number;
  /** Lines longer than this are discarded without accumulating their bytes. */
  maxLineBytes?: number;
  /** Keep this many trailing bytes of the range read. */
  tailBytes?: number;
}

export interface SyncLineStreamResult {
  /** Bytes actually read from the snapshot range. */
  bytesRead: number;
  skippedLongLines: number;
  /** Total byte length of overlong lines discarded. */
  skippedLongBytes: number;
  endsWithNewline: boolean;
  /** Last bytes of the range, bounded by `tailBytes`. */
  tail: Buffer;
}

/**
 * Stream a byte range of an open descriptor line by line, synchronously.
 *
 * The descriptor is read at explicit offsets so the same open file can be
 * parsed in two passes; a concurrent writer cannot swap the inode under it.
 * A line longer than `maxLineBytes` stops accumulating immediately and is
 * skipped until the next newline, so a pathological row never enters the heap.
 * Incomplete trailing content is delivered as a final line, matching
 * `raw.split('\n')` followed by JSON.parse (a partial line simply fails it).
 */
export function streamFdLinesSync(
  options: SyncLineStreamOptions,
  onLine: (text: string, lineBytes: number, lineStart: number) => void,
): SyncLineStreamResult {
  const start = Math.max(0, Math.trunc(options.start ?? 0));
  const size = Math.trunc(options.size);
  const maxLineBytes = Math.max(1, Math.trunc(options.maxLineBytes ?? MAX_INDEX_LINE_BYTES));
  const tailBytes = Math.max(0, Math.trunc(options.tailBytes ?? 0));
  if (!Number.isFinite(size) || size < start) throw new TranscriptChangedError('invalid snapshot size');
  const chunkSize = 256 * 1024;
  const chunk = Buffer.allocUnsafe(Math.min(chunkSize, Math.max(1, size - start)));
  let position = start;
  let lineStart = start;
  let lastByte = -1;
  let lineBuffer = Buffer.alloc(0);
  let lineLength = 0;
  let skipping = false;
  let skippedLongLines = 0;
  let skippedLongBytes = 0;
  let tail = Buffer.alloc(0);
  let bytesRead = 0;

  const appendTail = (buffer: Buffer, offset: number, length: number): void => {
    if (tailBytes <= 0 || length <= 0) return;
    if (length >= tailBytes) {
      tail = Buffer.from(buffer.subarray(offset + length - tailBytes, offset + length));
    } else {
      const combined = Buffer.allocUnsafe(tail.length + length);
      tail.copy(combined, 0);
      buffer.copy(combined, tail.length, offset, offset + length);
      tail = combined.length > tailBytes ? Buffer.from(combined.subarray(combined.length - tailBytes)) : combined;
    }
  };

  const ensureLineBuffer = (total: number): void => {
    if (lineBuffer.length >= total) return;
    const nextLength = Math.min(maxLineBytes, Math.max(total, Math.max(64 * 1024, lineBuffer.length * 2)));
    const next = Buffer.allocUnsafe(nextLength);
    if (lineLength > 0) lineBuffer.copy(next, 0, 0, lineLength);
    lineBuffer = next;
  };

  while (position < size) {
    const chunkStart = position;
    const toRead = Math.min(chunk.length, size - position);
    const read = readSync(options.fd, chunk, 0, toRead, position);
    if (read <= 0) throw new TranscriptChangedError('transcript ended before the snapshot size');
    bytesRead += read;
    lastByte = chunk[read - 1]!;
    appendTail(chunk, 0, read);
    let from = 0;
    for (;;) {
      const newline = chunk.indexOf(0x0a, from);
      if (newline < 0 || newline >= read) break;
      const segmentLength = newline - from;
      if (skipping) {
        skippedLongBytes += segmentLength;
        skipping = false;
      } else if (lineLength === 0) {
        if (segmentLength > maxLineBytes) {
          skippedLongLines += 1;
          skippedLongBytes += segmentLength;
        } else {
          onLine(chunk.toString('utf8', from, newline), segmentLength, lineStart);
        }
      } else {
        const total = lineLength + segmentLength;
        if (total > maxLineBytes) {
          skippedLongLines += 1;
          skippedLongBytes += total;
          lineLength = 0;
        } else {
          ensureLineBuffer(total);
          chunk.copy(lineBuffer, lineLength, from, newline);
          lineLength = total;
          const text = lineBuffer.toString('utf8', 0, lineLength);
          lineLength = 0;
          onLine(text, total, lineStart);
        }
      }
      from = newline + 1;
      lineStart = chunkStart + newline + 1;
    }
    if (from < read) {
      const remaining = read - from;
      if (skipping) {
        skippedLongBytes += remaining;
      } else if (lineLength + remaining > maxLineBytes) {
        skippedLongLines += 1;
        skippedLongBytes += lineLength + remaining;
        lineLength = 0;
        skipping = true;
      } else if (remaining > 0) {
        ensureLineBuffer(lineLength + remaining);
        chunk.copy(lineBuffer, lineLength, from, read);
        lineLength += remaining;
      }
    }
    position += read;
  }
  if (!skipping && lineLength > 0) {
    const text = lineBuffer.toString('utf8', 0, lineLength);
    const lineBytes = lineLength;
    lineLength = 0;
    onLine(text, lineBytes, lineStart);
  }
  return {
    bytesRead,
    skippedLongLines,
    skippedLongBytes,
    endsWithNewline: size > start && lastByte === 0x0a,
    tail,
  };
}

export interface AsyncLineStreamOptions extends SyncLineStreamOptions {
  /** Bytes read per turn before yielding to the worker event loop. */
  chunkBytes?: number;
  /** Called at every chunk boundary; throw to cancel the scan. */
  checkCancel?: () => void;
  /** Yield between chunks (default: setImmediate). */
  yieldNow?: () => Promise<void>;
  /** Called with bytes read so far after each yielded chunk. */
  onProgress?: (bytesRead: number) => void;
}

const readAsync = promisify(fsRead);

function defaultYieldNow(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Cooperative async equivalent of {@link streamFdLinesSync}: identical line
 * splitting, long-line skipping and tail capture, but each chunk is read
 * asynchronously and the coroutine yields between chunks so other jobs on the
 * same worker can run and cancellation takes effect at a chunk boundary.
 */
export async function streamFdLinesAsync(
  options: AsyncLineStreamOptions,
  onLine: (text: string, lineBytes: number, lineStart: number) => void,
): Promise<SyncLineStreamResult> {
  const start = Math.max(0, Math.trunc(options.start ?? 0));
  const size = Math.trunc(options.size);
  const maxLineBytes = Math.max(1, Math.trunc(options.maxLineBytes ?? MAX_INDEX_LINE_BYTES));
  const tailBytes = Math.max(0, Math.trunc(options.tailBytes ?? 0));
  if (!Number.isFinite(size) || size < start) throw new TranscriptChangedError('invalid snapshot size');
  const chunkSize = Math.max(4096, Math.trunc(options.chunkBytes ?? 64 * 1024));
  const chunk = Buffer.allocUnsafe(Math.min(chunkSize, Math.max(1, size - start)));
  const yieldNow = options.yieldNow ?? defaultYieldNow;
  let position = start;
  let lineStart = start;
  let lastByte = -1;
  let lineBuffer = Buffer.alloc(0);
  let lineLength = 0;
  let skipping = false;
  let skippedLongLines = 0;
  let skippedLongBytes = 0;
  let tail = Buffer.alloc(0);
  let bytesRead = 0;
  let linesSinceCheck = 0;
  const checkCancel = (): void => {
    if (!options.checkCancel) return;
    options.checkCancel();
  };

  const appendTail = (buffer: Buffer, offset: number, length: number): void => {
    if (tailBytes <= 0 || length <= 0) return;
    if (length >= tailBytes) {
      tail = Buffer.from(buffer.subarray(offset + length - tailBytes, offset + length));
    } else {
      const combined = Buffer.allocUnsafe(tail.length + length);
      tail.copy(combined, 0);
      buffer.copy(combined, tail.length, offset, offset + length);
      tail = combined.length > tailBytes ? Buffer.from(combined.subarray(combined.length - tailBytes)) : combined;
    }
  };

  const ensureLineBuffer = (total: number): void => {
    if (lineBuffer.length >= total) return;
    const nextLength = Math.min(maxLineBytes, Math.max(total, Math.max(64 * 1024, lineBuffer.length * 2)));
    const next = Buffer.allocUnsafe(nextLength);
    if (lineLength > 0) lineBuffer.copy(next, 0, 0, lineLength);
    lineBuffer = next;
  };

  while (position < size) {
    checkCancel();
    const chunkStart = position;
    const toRead = Math.min(chunk.length, size - position);
    const result = await readAsync(options.fd, chunk, 0, toRead, position);
    const read = result.bytesRead;
    if (read <= 0) throw new TranscriptChangedError('transcript ended before the snapshot size');
    bytesRead += read;
    lastByte = chunk[read - 1]!;
    appendTail(chunk, 0, read);
    let from = 0;
    for (;;) {
      const newline = chunk.indexOf(0x0a, from);
      if (newline < 0 || newline >= read) break;
      const segmentLength = newline - from;
      if (skipping) {
        skippedLongBytes += segmentLength;
        skipping = false;
      } else if (lineLength === 0) {
        if (segmentLength > maxLineBytes) {
          skippedLongLines += 1;
          skippedLongBytes += segmentLength;
        } else {
          onLine(chunk.toString('utf8', from, newline), segmentLength, lineStart);
        }
      } else {
        const total = lineLength + segmentLength;
        if (total > maxLineBytes) {
          skippedLongLines += 1;
          skippedLongBytes += total;
          lineLength = 0;
        } else {
          ensureLineBuffer(total);
          chunk.copy(lineBuffer, lineLength, from, newline);
          lineLength = total;
          const text = lineBuffer.toString('utf8', 0, lineLength);
          lineLength = 0;
          onLine(text, total, lineStart);
        }
      }
      linesSinceCheck += 1;
      if (linesSinceCheck >= 256) {
        linesSinceCheck = 0;
        checkCancel();
      }
      from = newline + 1;
      lineStart = chunkStart + newline + 1;
    }
    if (from < read) {
      const remaining = read - from;
      if (skipping) {
        skippedLongBytes += remaining;
      } else if (lineLength + remaining > maxLineBytes) {
        skippedLongLines += 1;
        skippedLongBytes += lineLength + remaining;
        lineLength = 0;
        skipping = true;
      } else if (remaining > 0) {
        ensureLineBuffer(lineLength + remaining);
        chunk.copy(lineBuffer, lineLength, from, read);
        lineLength += remaining;
      }
    }
    position += read;
    options.onProgress?.(bytesRead);
    await yieldNow();
  }
  checkCancel();
  if (!skipping && lineLength > 0) {
    const text = lineBuffer.toString('utf8', 0, lineLength);
    const lineBytes = lineLength;
    lineLength = 0;
    onLine(text, lineBytes, lineStart);
  }
  return {
    bytesRead,
    skippedLongLines,
    skippedLongBytes,
    endsWithNewline: size > start && lastByte === 0x0a,
    tail,
  };
}

/**
 * Reading a transcript as lines, whatever its packing.
 *
 * The checkpoint rule only holds for a file that is appended to: a packed
 * transcript cannot be byte-seeked after decompression, so it is read whole
 * whenever it changes. A plain transcript resumes from the stored offset only
 * when its prefix still fingerprints the same.
 */
export interface TranscriptLine {
  text: string;
  /** Byte offset of the line's first byte. Decompressed offsets for packed files. */
  start: number;
  /** Byte offset after the line's terminator (or after the line at EOF). */
  end: number;
}

export interface ReadTranscriptOptions {
  /** `line` may resume; `whole` always reads from the beginning. */
  mode?: 'line' | 'whole';
  /** First unread byte for a resumable plain file. */
  startOffset?: number;
  /**
   * Read from this byte without treating it as a resume (bounded prefix
   * seeding). The caller must align it to a line boundary. Plain files only.
   */
  fromOffset?: number;
  /** The digest stored with the checkpoint. */
  expectedPrefixHash?: string;
  /** Format discovered earlier; the file name and magic still take precedence. */
  format?: TranscriptFormat;
  /** Stop before the first line that starts at or after this offset (prefix seeding). */
  stopAt?: number;
  /**
   * Called once the resume decision is known, before the first line. A parser
   * that numbers rows from the checkpoint needs this before it emits anything.
   */
  onOpen?: (info: {
    resumed: boolean;
    format: TranscriptFormat;
    seekable: boolean;
    startOffset: number;
  }) => void | Promise<void>;
}

interface ReadTranscriptResult {
  /** The read started at the stored offset and the batch is a suffix. */
  resumed: boolean;
  /**
   * Checkpoint after the last complete line. Always 0 for a packed file: its
   * decompressed offsets cannot be used to seek into the next read.
   */
  consumedBytes: number;
  /** Fingerprint of the consumed prefix; empty when the file cannot resume. */
  prefixHash: string;
  format: TranscriptFormat;
  /** Whether a later read may start at `consumedBytes`. */
  seekable: boolean;
}

function isCompleteJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Decompress a whole packed transcript, for readers that cannot await.
 *
 * A detail read folds a file on demand and the read model's file selection is
 * synchronous; both still open a packed file by the same rule as the streaming
 * reader. `maxBytes` bounds the *inflated* size: a compressed file expands far
 * beyond its size on disk, and a transcript above the caller's cap is an error
 * the caller reports rather than a silently truncated history. A damaged
 * archive throws instead of being read as text.
 */
export function readPackedTranscript(file: string, format: TranscriptFormat, maxBytes: number): Buffer {
  const compressed = readFileSync(file);
  const decompress = format === 'zstd' ? zstdDecompressSync : gunzipSync;
  return decompress(compressed, { maxOutputLength: maxBytes });
}

export interface TranscriptWindowSegments {
  /** Complete head rows (the incomplete trailing fragment is dropped). */
  headText: string;
  /** Tail rows after the partial leading row is dropped. */
  tailText: string;
}

/**
 * Split head and tail byte cuts into the exact complete-row segments that a
 * joined window presents. Head and tail are parsed separately so a caller can
 * know how many final rows precede the dropped middle.
 */
export function splitTranscriptWindows(head: Buffer, tail: Buffer): TranscriptWindowSegments {
  const headText = head.toString('utf8');
  const headLines = headText.split('\n');
  // The cut can land inside a row; that fragment is not a row.
  if (!headText.endsWith('\n')) headLines.pop();
  const tailText = tail.toString('utf8');
  const firstNewline = tailText.indexOf('\n');
  const tailBody = firstNewline >= 0 ? tailText.slice(firstNewline + 1) : '';
  return { headText: headLines.join('\n'), tailText: tailBody };
}

function openStream(file: string, format: TranscriptFormat, start: number): Readable {
  const source = createReadStream(file, format === 'plain' ? { start } : undefined);
  if (format === 'plain') return source;
  const decompressor = format === 'zstd' ? createZstdDecompress() : createGunzip();
  // `pipe` does not forward source errors: a file removed mid-read would leave
  // the decompressor open forever. `pipeline` destroys it with the error, which
  // the line loop then observes.
  pipeline(source, decompressor, () => {});
  return decompressor;
}

interface PackedWindowOptions {
  /** Inflated bytes retained whole before the read switches to a window. */
  maxBytes: number;
  /** Bytes kept from the start of the text once windowed. */
  headBytes: number;
  /** Bytes kept from the end of the text once windowed. */
  tailBytes: number;
  /** Stop after this many inflated bytes (a prefix cut); absent reads the whole file. */
  stopAtBytes?: number;
}

interface PackedWindowRead {
  /** The whole text, or its head and tail with the middle dropped. */
  text: string;
  truncated: boolean;
  /** When windowed: the separate head/tail row segments behind `text`. */
  segments?: TranscriptWindowSegments;
}

/**
 * Stream a packed transcript once and keep a bounded window of it.
 *
 * Unlike {@link readPackedTranscript}, this has no inflated-size ceiling: a
 * reader that can await does not need the whole file in memory to present its
 * head and tail. Memory stays bounded by `maxBytes` plus the two windows, so a
 * very large archive still yields the same truncated rows a large plain file
 * would.
 */
export async function readPackedTranscriptWindow(
  file: string,
  format: TranscriptFormat,
  options: PackedWindowOptions,
): Promise<PackedWindowRead> {
  const maxBytes = Math.max(0, Math.trunc(options.maxBytes));
  const headBytes = Math.max(0, Math.trunc(options.headBytes));
  const tailBytes = Math.max(0, Math.trunc(options.tailBytes));
  const stopAtBytes =
    options.stopAtBytes === undefined || !Number.isFinite(options.stopAtBytes)
      ? undefined
      : Math.max(0, Math.trunc(options.stopAtBytes));
  if (stopAtBytes === 0) return { text: '', truncated: false };
  const stream = openStream(file, format, 0);
  const whole: Buffer[] = [];
  let wholeSize = 0;
  let totalBytes = 0;
  let head = Buffer.alloc(0);
  let tailChunks: Buffer[] = [];
  let tailSize = 0;
  let windowed = false;
  const append = (chunk: Buffer): void => {
    if (head.length < headBytes) head = Buffer.concat([head, chunk.subarray(0, headBytes - head.length)]);
    if (tailBytes <= 0) return;
    tailChunks.push(chunk);
    tailSize += chunk.length;
    // Drop chunks that can no longer contribute to the final window.
    while (tailChunks.length > 1) {
      const first = tailChunks[0];
      if (first === undefined || tailSize - first.length < tailBytes) break;
      tailChunks.shift();
      tailSize -= first.length;
    }
  };
  try {
    for await (const raw of stream) {
      let chunk = raw as Buffer;
      if (stopAtBytes !== undefined) {
        const remaining = stopAtBytes - totalBytes;
        if (remaining <= 0) break;
        if (chunk.length > remaining) chunk = chunk.subarray(0, remaining);
      }
      totalBytes += chunk.length;
      const reachedStop = stopAtBytes !== undefined && totalBytes >= stopAtBytes;
      if (!windowed) {
        whole.push(chunk);
        wholeSize += chunk.length;
        if (wholeSize <= maxBytes) {
          if (reachedStop) break;
          continue;
        }
        // The text outgrew the whole-file budget: keep its head and a rolling
        // tail from here on.
        windowed = true;
        const joined = Buffer.concat(whole);
        whole.length = 0;
        head = joined.subarray(0, headBytes);
        if (tailBytes > 0) {
          const tail = joined.subarray(Math.max(0, joined.length - tailBytes));
          tailChunks = [tail];
          tailSize = tail.length;
        }
        if (reachedStop) break;
        continue;
      }
      append(chunk);
      if (reachedStop) break;
    }
  } finally {
    stream.destroy();
  }
  if (!windowed) return { text: Buffer.concat(whole).toString('utf8'), truncated: false };
  const tail = tailChunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(tailChunks);
  const clipped = tail.subarray(Math.max(0, tail.length - tailBytes));
  const segments = splitTranscriptWindows(head, clipped);
  return {
    text: `${segments.headText}\n${segments.tailText}`,
    truncated: true,
    segments,
  };
}

export interface PackedPrefixWindowOptions {
  /** Prefix size to read: stop after this many inflated bytes. */
  maxPrefixBytes: number;
  /** Inflated bytes retained whole before switching to head + cut-tail. */
  maxBytes: number;
  headBytes: number;
  tailBytes: number;
}

/**
 * A bounded prefix of a packed transcript's text for a fork's byte cut.
 *
 * Decompression stops at the cut instead of inflating the rest of the archive.
 * A prefix above `maxBytes` keeps only its head and the tail just before the
 * cut and reports `truncated`; the middle is never joined into one buffer.
 */
export function readPackedTranscriptPrefixWindow(
  file: string,
  format: TranscriptFormat,
  options: PackedPrefixWindowOptions,
): Promise<PackedWindowRead> {
  return readPackedTranscriptWindow(file, format, {
    maxBytes: options.maxBytes,
    headBytes: options.headBytes,
    tailBytes: options.tailBytes,
    stopAtBytes: options.maxPrefixBytes,
  });
}

export async function readTranscript(
  file: string,
  options: ReadTranscriptOptions,
  onLine: (line: TranscriptLine) => void | Promise<void>,
): Promise<ReadTranscriptResult> {
  const mode = options.mode ?? 'line';
  const format = transcriptFormat(file, options.format);
  const seekable = mode === 'line' && format === 'plain';
  const size = seekable ? statSync(file).size : 0;
  const requested = Math.max(0, Math.trunc(options.startOffset ?? 0));
  const forcedStart = format === 'plain' ? Math.max(0, Math.trunc(options.fromOffset ?? 0)) : 0;
  let start = forcedStart;
  let resumed = false;
  if (
    options.fromOffset === undefined &&
    seekable &&
    requested <= size &&
    options.expectedPrefixHash &&
    prefixDigest(file, requested) === options.expectedPrefixHash
  ) {
    start = requested;
    resumed = true;
  }

  let consumedBytes = start;
  let stopped = false;
  const stopAt = options.stopAt;
  await options.onOpen?.({ resumed, format, seekable, startOffset: start });
  const stream = openStream(file, format, start);
  // A line can span many stream chunks. Collecting the slices and joining once
  // keeps a long row O(line) in memory; repeated Buffer.concat was quadratic
  // and could transiently allocate hundreds of MB for a multi-megabyte line.
  let pendingParts: Buffer[] = [];
  let pendingBytes = 0;
  try {
    for await (const chunk of stream) {
      const buffer = chunk as Buffer;
      let from = 0;
      for (;;) {
        const newline = buffer.indexOf(0x0a, from);
        if (newline < 0) break;
        let line: Buffer;
        if (pendingBytes > 0) {
          if (newline > from) pendingParts.push(buffer.subarray(from, newline));
          line = Buffer.concat(pendingParts, pendingBytes + newline - from);
          pendingParts = [];
          pendingBytes = 0;
        } else {
          line = buffer.subarray(from, newline);
        }
        const lineStart = consumedBytes;
        const lineEnd = lineStart + line.length + 1;
        if (resumed && lineStart === start && line.length === 0) {
          // The previous read consumed a complete trailing row that had no
          // newline; the newline appended since then is not a row of its own.
          consumedBytes = lineEnd;
          from = newline + 1;
          continue;
        }
        if (stopAt !== undefined && lineStart >= stopAt) {
          stopped = true;
          break;
        }
        await onLine({ text: line.toString('utf8'), start: lineStart, end: lineEnd });
        consumedBytes = lineEnd;
        from = newline + 1;
      }
      if (stopped) break;
      if (from < buffer.length) {
        pendingParts.push(buffer.subarray(from));
        pendingBytes += buffer.length - from;
      }
    }
  } finally {
    stream.destroy();
  }

  if (!stopped && pendingBytes > 0) {
    const pending = Buffer.concat(pendingParts, pendingBytes);
    const text = pending.toString('utf8');
    if (!text.trim()) {
      consumedBytes += pending.length;
    } else if (isCompleteJson(text)) {
      const lineStart = consumedBytes;
      const lineEnd = lineStart + pending.length;
      if (stopAt === undefined || lineStart < stopAt) {
        await onLine({ text, start: lineStart, end: lineEnd });
        consumedBytes = lineEnd;
      }
    }
  }

  return {
    resumed,
    consumedBytes: seekable ? consumedBytes : 0,
    prefixHash: seekable ? prefixDigest(file, consumedBytes) : '',
    format,
    seekable,
  };
}
