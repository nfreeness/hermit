/**
 * Atomic JSON writer that never clobbers an existing file, plus the abort
 * marker helpers used by the ledger, desktop runner and soak orchestrator.
 *
 * `writeFileNoClobber` writes the full payload to a same-directory temp file
 * (fsynced) and hard-links it into place, so readers only ever observe a whole
 * file and a concurrent writer receives EEXIST instead of replacing the winner.
 */
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

export function writeFileNoClobber(file, content) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  let fd = null;
  try {
    fd = openSync(tmp, 'wx', 0o600);
    writeFileSync(fd, content);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    try {
      linkSync(tmp, file);
      return true;
    } catch (error) {
      if (error && error.code === 'EEXIST') return false;
      // Some filesystems do not support hard links; fall back to an exclusive
      // create of the final path (still no-clobber, just not atomic on crash).
      if (error && (error.code === 'EPERM' || error.code === 'ENOSYS' || error.code === 'EACCES')) {
        try {
          const target = openSync(file, 'wx', 0o600);
          try {
            writeFileSync(target, content);
            fsyncSync(target);
          } finally {
            closeSync(target);
          }
          return true;
        } catch (fallbackError) {
          if (fallbackError && fallbackError.code === 'EEXIST') return false;
          throw fallbackError;
        }
      }
      throw error;
    }
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
    try {
      unlinkSync(tmp);
    } catch {
      /* already removed or never created */
    }
  }
}

export function readAbortMarker(file) {
  if (!file) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function writeJsonNoClobber(file, value) {
  const written = writeFileNoClobber(file, `${JSON.stringify(value, null, 2)}\n`);
  if (written) return { written: true, marker: value };
  return { written: false, marker: readAbortMarker(file) };
}

function replaceJsonAtomic(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  let fd = null;
  try {
    fd = openSync(tmp, 'wx', 0o600);
    writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tmp, file);
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
    try {
      unlinkSync(tmp);
    } catch {
      /* renamed or never created */
    }
  }
}

/**
 * Record which side failed without touching the existing marker's source,
 * reason or other fields. If the existing marker already carries `failedSide`
 * or is unreadable, or the atomic replace fails, the original file is kept.
 */
export function mergeAbortFailedSide(file, side, writeAtomic = replaceJsonAtomic) {
  const existing = readAbortMarker(file);
  if (!existing) return { merged: false, marker: null };
  if (existing.failedSide !== undefined) return { merged: false, marker: existing };
  const merged = { ...existing, failedSide: side };
  try {
    writeAtomic(file, merged);
    return { merged: true, marker: merged };
  } catch {
    return { merged: false, marker: existing };
  }
}
