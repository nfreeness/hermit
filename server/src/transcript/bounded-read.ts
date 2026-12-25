/**
 * Bounded suffix read for a session's newest tail window.
 *
 * A historical transcript can be hundreds of megabytes; the newest page only
 * needs its final bytes plus the runtime header rows that make them
 * interpretable. This helper caps one read at `TAIL_READ_MAX_BYTES` (4 MiB),
 * starts and ends on line boundaries, and proves the file did not change
 * underneath the read by comparing its full identity before and after.
 */
import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import type { TailParseSection } from './tail-ring.js';

export const TAIL_READ_MAX_BYTES = 4 * 1024 * 1024;

/** Plain stat identity matching the detail ETag file version. */
export function boundedFileIdentity(file: string): string {
  try {
    const stat = statSync(file, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch {
    return 'missing';
  }
}

export type BoundedTailResult =
  | {
      ok: true;
      tail: TailParseSection;
      /** Older metadata rows (turns/branches/tasks) may lie before the read window. */
      metadataIncomplete: boolean;
      fileIdentity: string;
      /** File metadata snapshot captured in the same worker read. */
      subagentsDigest?: string;
      turnDurationsDigest?: string;
      bytesRead: number;
      startOffset: number;
      truncated: boolean;
    }
  | {
      ok: false;
      reason: 'missing' | 'changed' | 'uncertified' | 'unreadable';
      detail?: string;
      fileIdentity?: string;
      bytesRead?: number;
    };

export interface BoundedTailText {
  text: string;
  /** Absolute byte offset where `text` begins. */
  startOffset: number;
  /** True when the read began after the file start. */
  truncated: boolean;
  /** Full file identity captured by the same descriptor read. */
  fileIdentity: string;
  bytesRead: number;
}

type BoundedReadOutcome =
  | { ok: true; read: BoundedTailText }
  | { ok: false; reason: 'missing' | 'changed' | 'unreadable' | 'line-boundary' | 'oversize'; fileIdentity?: string };

function fdIdentity(fd: number): { size: number; identity: string } | null {
  try {
    const stat = fstatSync(fd, { bigint: true });
    const size = Number(stat.size);
    if (!Number.isSafeInteger(size) || size < 0) return null;
    return {
      size,
      identity: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
    };
  } catch {
    return null;
  }
}

function readRange(fd: number, length: number, position: number): Buffer | null {
  const buffer = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const read = readSync(fd, buffer, total, length - total, position + total);
    if (read <= 0) return null;
    total += read;
  }
  return buffer;
}

/**
 * Read the newest ≤ `maxBytes` of a plain transcript, dropping any leading
 * partial line. Returns null-like failure reasons instead of guessing: a
 * truncated suffix without a usable line start is never parsed as content.
 */
export function readBoundedTailText(file: string, maxBytes = TAIL_READ_MAX_BYTES): BoundedReadOutcome {
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch {
    return { ok: false, reason: 'missing' };
  }
  try {
    const before = fdIdentity(fd);
    if (!before) return { ok: false, reason: 'unreadable' };
    const limit = Math.max(1, Math.trunc(maxBytes));
    const truncated = before.size > limit;
    const length = Math.min(before.size, limit);
    if (length <= 0) {
      const afterEmpty = fdIdentity(fd);
      if (!afterEmpty || afterEmpty.identity !== before.identity) {
        return { ok: false, reason: 'changed' };
      }
      return {
        ok: true,
        read: {
          text: '',
          startOffset: 0,
          truncated: false,
          fileIdentity: before.identity,
          bytesRead: 0,
        },
      };
    }
    const startPosition = before.size - length;
    const buffer = readRange(fd, length, startPosition);
    if (!buffer) return { ok: false, reason: 'unreadable' };
    const after = fdIdentity(fd);
    if (!after || after.identity !== before.identity) {
      return { ok: false, reason: 'changed', fileIdentity: before.identity };
    }
    let startOffset = 0;
    let slice = buffer;
    if (truncated) {
      const newline = buffer.indexOf(0x0a);
      if (newline < 0 || newline + 1 >= buffer.length) {
        return { ok: false, reason: 'line-boundary', fileIdentity: before.identity };
      }
      startOffset = startPosition + newline + 1;
      slice = buffer.subarray(newline + 1);
    }
    return {
      ok: true,
      read: {
        text: slice.toString('utf8'),
        startOffset,
        truncated,
        fileIdentity: before.identity,
        bytesRead: slice.length,
      },
    };
  } catch {
    return { ok: false, reason: 'unreadable' };
  } finally {
    closeSync(fd);
  }
}
