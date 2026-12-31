/**
 * Async read/write for `runtime/supervisor.json` (Supervisor is the only
 * writer; API and dispatch only read). Uses the async atomic JSON writer so
 * the target is always 0600 and never observed half-written.
 */
import { chmod, mkdir, readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { writeJsonAtomicAsync } from '../config.js';
import { parseSupervisorState, supervisorStatePath, type SupervisorState } from './schema.js';

export async function readSupervisorState(stateDir: string): Promise<SupervisorState | null> {
  let text: string;
  try {
    text = await readFile(supervisorStatePath(stateDir), 'utf8');
  } catch {
    return null;
  }
  try {
    return parseSupervisorState(JSON.parse(text));
  } catch {
    return null;
  }
}

export async function writeSupervisorState(stateDir: string, state: SupervisorState): Promise<void> {
  const file = supervisorStatePath(stateDir);
  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  try {
    await chmod(dir, 0o700);
  } catch {
    /* best effort on platforms without POSIX modes */
  }
  await writeJsonAtomicAsync(file, state);
}

export async function removeSupervisorStateFile(stateDir: string): Promise<void> {
  try {
    await unlink(supervisorStatePath(stateDir));
  } catch {
    /* already gone */
  }
}
