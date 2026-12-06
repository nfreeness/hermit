import { createReadStream, readFileSync, statSync } from 'node:fs';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream';
import { createGunzip, createZstdDecompress, gunzipSync, zstdDecompressSync } from 'node:zlib';
import { prefixDigest } from './checkpoint.js';
import { transcriptFormat, type TranscriptFormat } from './format.js';

export type { TranscriptFormat } from './format.js';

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

/**
 * Join the start and the end of a transcript's text, dropping the partial rows
 * a byte cut can leave. A windowed read presents exactly the rows a plain
 * file's head+tail read does.
 */
export function joinTranscriptWindows(head: Buffer, tail: Buffer): string {
  const headText = head.toString('utf8');
  const headLines = headText.split('\n');
  // The cut can land inside a row; that fragment is not a row.
  if (!headText.endsWith('\n')) headLines.pop();
  const tailText = tail.toString('utf8');
  const firstNewline = tailText.indexOf('\n');
  const tailBody = firstNewline >= 0 ? tailText.slice(firstNewline + 1) : '';
  return `${headLines.join('\n')}\n${tailBody}`;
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
}

interface PackedWindowRead {
  /** The whole text, or its head and tail with the middle dropped. */
  text: string;
  truncated: boolean;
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
  const stream = openStream(file, format, 0);
  const whole: Buffer[] = [];
  let wholeSize = 0;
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
      const chunk = raw as Buffer;
      if (!windowed) {
        whole.push(chunk);
        wholeSize += chunk.length;
        if (wholeSize <= maxBytes) continue;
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
        continue;
      }
      append(chunk);
    }
  } finally {
    stream.destroy();
  }
  if (!windowed) return { text: Buffer.concat(whole).toString('utf8'), truncated: false };
  const tail = tailChunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(tailChunks);
  const clipped = tail.subarray(Math.max(0, tail.length - tailBytes));
  return { text: joinTranscriptWindows(head, clipped), truncated: true };
}

/**
 * The first `maxBytes` of a packed transcript's text.
 *
 * A fork's byte cut is an offset in the source's own text. Reading stops once
 * the prefix is complete instead of inflating the rest of the archive.
 */
export async function readPackedTranscriptPrefix(
  file: string,
  format: TranscriptFormat,
  maxBytes: number,
): Promise<string> {
  const limit = Math.max(0, Math.trunc(maxBytes));
  const stream = openStream(file, format, 0);
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const raw of stream) {
      const chunk = raw as Buffer;
      chunks.push(chunk);
      size += chunk.length;
      if (size >= limit) break;
    }
  } finally {
    stream.destroy();
  }
  return Buffer.concat(chunks).subarray(0, limit).toString('utf8');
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
  let pending: Buffer = Buffer.alloc(0);
  try {
    for await (const chunk of stream) {
      const buffer = chunk as Buffer;
      let from = 0;
      for (;;) {
        const newline = buffer.indexOf(0x0a, from);
        if (newline < 0) break;
        const line =
          pending.length > 0
            ? Buffer.concat([pending, buffer.subarray(from, newline)])
            : buffer.subarray(from, newline);
        pending = Buffer.alloc(0);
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
      if (from < buffer.length) pending = Buffer.concat([pending, buffer.subarray(from)]);
    }
  } finally {
    stream.destroy();
  }

  if (!stopped && pending.length > 0) {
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
