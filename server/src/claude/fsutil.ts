import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { realpath as realpathAsync, stat as statAsync } from 'node:fs/promises';
import path from 'node:path';

/** Test/bench counters: hot paths assert that cached layout reads do no fs work. */
let canonicalCalls = 0;
let directoryExistsCalls = 0;

export function resetFsProbeStatsForTests(): void {
  canonicalCalls = 0;
  directoryExistsCalls = 0;
}

export function fsProbeStats(): { canonicalCalls: number; directoryExistsCalls: number } {
  return { canonicalCalls, directoryExistsCalls };
}

/** True only for an existing directory; a missing path or a file is false. */
export function directoryExists(target: string): boolean {
  directoryExistsCalls += 1;
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/**
 * A path with symlinks resolved, so two spellings of one directory compare
 * equal. A missing target falls back to the lexical path.
 */
export function canonicalPath(target: string): string {
  canonicalCalls += 1;
  try {
    return realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

/** Async main-thread counterparts of the two read-only probes. */
export async function directoryExistsAsync(target: string): Promise<boolean> {
  directoryExistsCalls += 1;
  try {
    return (await statAsync(target)).isDirectory();
  } catch {
    return false;
  }
}

export async function canonicalPathAsync(target: string): Promise<string> {
  canonicalCalls += 1;
  try {
    return await realpathAsync(target);
  } catch {
    return path.resolve(target);
  }
}

/** Writes through a temp file in the same directory, then renames it into place. */
export function writeFileAtomically(file: string, text: string, mode: number): void {
  const dir = path.dirname(file);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  // pid plus a millisecond is not unique: two concurrent writes to the same
  // settings file from one process can land on the same temp path, where the
  // second write truncates the first and the renames fight over one file.
  const temp = `${file}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(temp, text, { mode });
    renameSync(temp, file);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      /* the temp file may not exist */
    }
    throw error;
  }
}
