import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** True only for an existing directory; a missing path or a file is false. */
export function directoryExists(target: string): boolean {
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
  try {
    return realpathSync(target);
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
