import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { open as openAsync } from 'node:fs/promises';
import { promisify } from 'node:util';
import { read as fsRead } from 'node:fs';
import { prefixDigest } from './checkpoint.js';
import {
  MAX_INDEX_LINE_BYTES,
  TranscriptChangedError,
  type FdSnapshot,
  parseValidTranscriptRow,
  snapshotFd,
  preservesSnapshotPrefix,
} from './read.js';

export interface LineCheckpoint {
  /** Zero-based valid-line number, the same `line` the parser stamps. */
  line: number;
  /** Byte offset of the first byte of that line. */
  offset: number;
}

interface LineIndexEntry {
  file: string;
  snapshot: FdSnapshot;
  /** Bytes of complete newline-terminated lines already indexed. */
  scannedBytes: number;
  endsWithNewline: boolean;
  /** Fingerprint of the indexed prefix, checked before any incremental extension. */
  prefixHash: string;
  validCount: number;
  checkpoints: LineCheckpoint[];
  approximateBytes: number;
}

const readAsync = promisify(fsRead);
const CHECKPOINT_STRIDE = 64;
const indexCache = new Map<string, LineIndexEntry>();
const MAX_INDEX_ENTRIES = 16;

export interface LineScanControl {
  isCanceled?: () => boolean;
  yieldNow?: () => Promise<void>;
  chunkBytes?: number;
}

export class LineScanCanceledError extends Error {
  constructor() {
    super('line scan canceled');
    this.name = 'LineScanCanceledError';
  }
}

function checkCancel(control?: LineScanControl): void {
  if (control?.isCanceled?.()) throw new LineScanCanceledError();
}

function sameIdentity(a: FdSnapshot, b: FdSnapshot): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function trimIndexCache(): void {
  while (indexCache.size > MAX_INDEX_ENTRIES) {
    const oldest = indexCache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    indexCache.delete(oldest);
  }
}

/** Test hook: drop all sparse checkpoints. */
export function clearLineIndexCache(): void {
  indexCache.clear();
}

/** Test/diagnostic view of the checkpoints retained for a file. */
export function lineIndexStats(file: string): { checkpoints: number; validCount: number; bytes: number } | null {
  const entry = indexCache.get(file);
  if (!entry) return null;
  return { checkpoints: entry.checkpoints.length, validCount: entry.validCount, bytes: entry.approximateBytes };
}

function parseValidRow(text: string): Record<string, unknown> | null {
  return parseValidTranscriptRow(text);
}

async function defaultYield(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

/**
 * Scan valid transcript lines sequentially from `startOffset`, recording sparse
 * byte-offset checkpoints. Uses the same predicate as the parser: non-empty,
 * line length <= MAX_INDEX_LINE_BYTES, JSON.parse succeeds and yields a truthy
 * object. Overlong lines are dropped whole without parsing and never counted.
 */
async function scanRange(
  file: string,
  startOffset: number,
  startLine: number,
  snapshot: FdSnapshot,
  existing: LineCheckpoint[],
  control?: LineScanControl,
): Promise<{ entry: LineIndexEntry; lastRow?: Record<string, unknown> }> {
  const size = Number(snapshot.size);
  const checkpoints = existing.slice();
  let validCount = startLine;
  let position = startOffset;
  let checkpointsBytes = checkpoints.length * 24;

  const fd = openSync(file, 'r');
  try {
    const check = (): void => checkCancel(control);
    const yieldNow = control?.yieldNow ?? defaultYield;
    const chunkSize = Math.max(4096, control?.chunkBytes ?? 64 * 1024);
    const chunk = Buffer.allocUnsafe(chunkSize);
    let lineBuffer = Buffer.alloc(0);
    let lineLength = 0;
    let lineStart = startOffset;
    let skipping = false;
    let endsWithNewline = false;

    while (position < size) {
      check();
      const toRead = Math.min(chunk.length, size - position);
      const read = readSync(fd, chunk, 0, toRead, position);
      if (read <= 0) throw new TranscriptChangedError('line scan ended early');
      let from = 0;
      while (from < read) {
        const newline = chunk.indexOf(0x0a, from);
        if (newline < 0 || newline >= read) break;
        const segmentLength = newline - from;
        let text: string | null = null;
        if (skipping) {
          skipping = false;
        } else if (lineLength === 0) {
          if (segmentLength <= MAX_INDEX_LINE_BYTES) text = chunk.toString('utf8', from, newline);
        } else {
          const total = lineLength + segmentLength;
          if (total <= MAX_INDEX_LINE_BYTES) {
            if (lineBuffer.length < total) {
              const next = Buffer.allocUnsafe(
                Math.min(MAX_INDEX_LINE_BYTES, Math.max(total, lineBuffer.length * 2, 64 * 1024)),
              );
              lineBuffer.copy(next, 0, 0, lineLength);
              lineBuffer = next;
            }
            chunk.copy(lineBuffer, lineLength, from, newline);
            lineLength = total;
            text = lineBuffer.toString('utf8', 0, lineLength);
            lineLength = 0;
          } else {
            lineLength = 0;
            skipping = false;
          }
        }
        if (text !== null) {
          const row = parseValidRow(text);
          if (row) {
            if (validCount % CHECKPOINT_STRIDE === 0) {
              checkpoints.push({ line: validCount, offset: lineStart });
              checkpointsBytes += 24;
            }
            validCount += 1;
          }
        }
        lineStart = position + newline + 1;
        endsWithNewline = true;
        from = newline + 1;
      }
      if (from < read) {
        const remaining = read - from;
        endsWithNewline = false;
        if (skipping) {
          /* discard */
        } else if (lineLength + remaining > MAX_INDEX_LINE_BYTES) {
          lineLength = 0;
          skipping = true;
        } else {
          if (lineBuffer.length < lineLength + remaining) {
            const next = Buffer.allocUnsafe(
              Math.min(MAX_INDEX_LINE_BYTES, Math.max(lineLength + remaining, lineBuffer.length * 2, 64 * 1024)),
            );
            lineBuffer.copy(next, 0, 0, lineLength);
            lineBuffer = next;
          }
          chunk.copy(lineBuffer, lineLength, from, read);
          lineLength += remaining;
        }
      }
      position += read;
      await yieldNow();
    }
    check();
    // A final unterminated line still counts during a read, but is not
    // checkpointed as scanned: a later append could extend the same line.
    let lastRow: Record<string, unknown> | undefined;
    if (endsWithNewline) {
      if (!skipping && lineLength > 0) {
        const row = parseValidRow(lineBuffer.toString('utf8', 0, lineLength));
        if (row) validCount += 1;
        lastRow = row ?? undefined;
      }
    } else if (!skipping && lineLength > 0) {
      const row = parseValidRow(lineBuffer.toString('utf8', 0, lineLength));
      if (row) lastRow = row;
    }
    if (!preservesSnapshotPrefix(snapshot, snapshotFd(fd))) {
      throw new TranscriptChangedError('transcript changed during line scan');
    }
    const scannedBytes = endsWithNewline ? size : lineStart;
    return {
      entry: {
        file,
        snapshot,
        scannedBytes,
        endsWithNewline,
        prefixHash: prefixDigest(file, scannedBytes),
        validCount,
        checkpoints,
        approximateBytes: checkpointsBytes,
      },
      lastRow,
    };
  } finally {
    closeSync(fd);
  }
}

async function freshScan(file: string, control?: LineScanControl): Promise<LineIndexEntry> {
  const stat = statSync(file, { bigint: true });
  const snapshot: FdSnapshot = {
    dev: stat.dev,
    ino: stat.ino,
    nlink: stat.nlink,
    size: stat.size,
    mtimeNs: stat.mtimeNs,
    ctimeNs: stat.ctimeNs,
  };
  const { entry } = await scanRange(file, 0, 0, snapshot, [], control);
  indexCache.delete(file);
  indexCache.set(file, entry);
  trimIndexCache();
  return entry;
}

async function ensureIndex(file: string, control?: LineScanControl): Promise<LineIndexEntry> {
  const currentStat = statSync(file, { bigint: true });
  const current: FdSnapshot = {
    dev: currentStat.dev,
    ino: currentStat.ino,
    nlink: currentStat.nlink,
    size: currentStat.size,
    mtimeNs: currentStat.mtimeNs,
    ctimeNs: currentStat.ctimeNs,
  };
  const cached = indexCache.get(file);
  if (!cached) return freshScan(file, control);
  if (sameIdentity(cached.snapshot, current)) {
    indexCache.delete(file);
    indexCache.set(file, cached);
    return cached;
  }
  // Incremental extension: same inode, file grew, the cached file ended on a
  // confirmed newline so no partially indexed line can be reinterpreted, and
  // the bytes already indexed still fingerprint identically. An in-place
  // rewrite (same inode, larger file) changes the prefix and rebuilds.
  const grew = Number(current.size) >= cached.scannedBytes && cached.endsWithNewline;
  if (
    cached.snapshot.dev === current.dev &&
    cached.snapshot.ino === current.ino &&
    grew &&
    Number(current.size) >= Number(cached.snapshot.size) &&
    prefixDigest(file, cached.scannedBytes) === cached.prefixHash
  ) {
    const { entry } = await scanRange(
      file,
      cached.scannedBytes,
      cached.validCount,
      current,
      cached.checkpoints,
      control,
    );
    indexCache.delete(file);
    indexCache.set(file, entry);
    return entry;
  }
  return freshScan(file, control);
}

async function readFromCheckpoint(
  file: string,
  target: number,
  checkpoint: LineCheckpoint,
  snapshot: FdSnapshot,
): Promise<Record<string, unknown> | null> {
  const handle = await openAsync(file, 'r');
  try {
    const check = fstatSync(handle.fd, { bigint: true });
    const openSnap: FdSnapshot = {
      dev: check.dev,
      ino: check.ino,
      nlink: check.nlink,
      size: check.size,
      mtimeNs: check.mtimeNs,
      ctimeNs: check.ctimeNs,
    };
    if (!sameIdentity(openSnap, snapshot)) throw new TranscriptChangedError('transcript changed before row read');
    const size = Number(snapshot.size);
    let position = checkpoint.offset;
    let valid = checkpoint.line;
    let lineBuffer = Buffer.alloc(0);
    let lineLength = 0;
    let skipping = false;
    const chunk = Buffer.allocUnsafe(64 * 1024);
    while (position < size) {
      const result = await readAsync(handle.fd, chunk, 0, Math.min(chunk.length, size - position), position);
      const read = result.bytesRead;
      if (read <= 0) break;
      let from = 0;
      while (from < read) {
        const newline = chunk.indexOf(0x0a, from);
        if (newline < 0 || newline >= read) break;
        const segmentLength = newline - from;
        let text: string | null = null;
        if (skipping) {
          skipping = false;
        } else if (lineLength === 0) {
          if (segmentLength <= MAX_INDEX_LINE_BYTES) text = chunk.toString('utf8', from, newline);
        } else {
          const total = lineLength + segmentLength;
          if (total <= MAX_INDEX_LINE_BYTES) {
            if (lineBuffer.length < total) {
              const next = Buffer.allocUnsafe(
                Math.min(MAX_INDEX_LINE_BYTES, Math.max(total, lineBuffer.length * 2, 64 * 1024)),
              );
              lineBuffer.copy(next, 0, 0, lineLength);
              lineBuffer = next;
            }
            chunk.copy(lineBuffer, lineLength, from, newline);
            lineLength = total;
            text = lineBuffer.toString('utf8', 0, lineLength);
            lineLength = 0;
          } else {
            lineLength = 0;
          }
        }
        if (text !== null) {
          const row = parseValidRow(text);
          if (row) {
            if (valid === target) return row;
            valid += 1;
          }
        }
        from = newline + 1;
      }
      if (from < read) {
        const remaining = read - from;
        if (skipping) {
          /* discard */
        } else if (lineLength + remaining > MAX_INDEX_LINE_BYTES) {
          lineLength = 0;
          skipping = true;
        } else {
          if (lineBuffer.length < lineLength + remaining) {
            const next = Buffer.allocUnsafe(
              Math.min(MAX_INDEX_LINE_BYTES, Math.max(lineLength + remaining, lineBuffer.length * 2, 64 * 1024)),
            );
            lineBuffer.copy(next, 0, 0, lineLength);
            lineBuffer = next;
          }
          chunk.copy(lineBuffer, lineLength, from, read);
          lineLength += remaining;
        }
      }
      position += read;
    }
    // EOF without newline: final line still counts for display reads.
    if (!skipping && lineLength > 0) {
      const row = parseValidRow(lineBuffer.toString('utf8', 0, lineLength));
      if (row && valid === target) return row;
    }
    return null;
  } finally {
    await handle.close();
  }
}

/**
 * Read one valid transcript line by its zero-based valid-line number. Index
 * checkpoints are reused when the file identity matches; a changed snapshot
 * rebuilds them from the beginning.
 */
export async function readValidLine(
  file: string,
  line: number,
  control?: LineScanControl,
): Promise<Record<string, unknown> | null> {
  if (!Number.isInteger(line) || line < 0) return null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let entry: LineIndexEntry;
    try {
      entry = await ensureIndex(file, control);
    } catch (error) {
      if (error instanceof TranscriptChangedError && attempt === 0) {
        indexCache.delete(file);
        continue;
      }
      throw error;
    }
    if (line >= entry.validCount && entry.endsWithNewline) return null;
    const checkpoint = [...entry.checkpoints].reverse().find((item) => item.line <= line);
    if (!checkpoint) continue;
    try {
      const row = await readFromCheckpoint(file, line, checkpoint, entry.snapshot);
      return row;
    } catch (error) {
      if (error instanceof TranscriptChangedError && attempt === 0) {
        indexCache.delete(file);
        continue;
      }
      throw error;
    }
  }
  return null;
}
