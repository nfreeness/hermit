import { createHash } from 'node:crypto';
import { closeSync, openSync, readSync } from 'node:fs';

/**
 * Checkpoint helpers for append-only transcripts.
 *
 * A checkpoint is only trusted when the bytes it covers are still the file's
 * prefix. Hashing the whole prefix would make every append rewrite the digest,
 * so two fixed windows stand in for it: the head catches a replaced file, the
 * boundary catches an edit near the cut. Both are cheap regardless of size.
 */
export const DIGEST_WINDOW_BYTES = 4 * 1024;

function readWindow(fd: number, start: number, length: number): Buffer {
  const buffer = Buffer.allocUnsafe(length);
  let read = 0;
  while (read < length) {
    const count = readSync(fd, buffer, read, length - read, start + read);
    if (count <= 0) break;
    read += count;
  }
  return buffer.subarray(0, read);
}

/**
 * Fingerprint the stable prefix `[0, end)`.
 *
 * The version tag keeps a digest written by an older checkpoint rule from
 * matching by accident; a mismatch simply turns the next read into a full
 * scan, which is always correct.
 */
export function prefixDigest(file: string, end: number): string {
  if (end <= 0) return '';
  const fd = openSync(file, 'r');
  try {
    const headLength = Math.min(DIGEST_WINDOW_BYTES, end);
    const head = readWindow(fd, 0, headLength);
    const tailStart = Math.max(headLength, end - DIGEST_WINDOW_BYTES);
    const tail = readWindow(fd, tailStart, end - tailStart);
    const hash = createHash('sha256');
    hash.update(`hb1:${head.length}:`);
    hash.update(head);
    hash.update(`:${tail.length}:`);
    hash.update(tail);
    return hash.digest('hex');
  } finally {
    closeSync(fd);
  }
}

/**
 * Move an arbitrary offset back to the start of its line. Seeding reads a
 * bounded tail of a large transcript; starting mid-row would turn the first
 * fragment into a bogus line. A single row can be larger than the digest
 * window, so the scan keeps expanding until it finds a terminator.
 */
export function alignToLineStart(file: string, offset: number): number {
  if (offset <= 0) return 0;
  const fd = openSync(file, 'r');
  try {
    let end = offset;
    while (end > 0) {
      const length = Math.min(DIGEST_WINDOW_BYTES, end);
      const buffer = readWindow(fd, end - length, length);
      const newline = buffer.lastIndexOf(0x0a);
      if (newline >= 0) return end - length + newline + 1;
      end -= length;
    }
    return 0;
  } finally {
    closeSync(fd);
  }
}
