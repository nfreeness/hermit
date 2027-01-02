/**
 * Which log file layout the current process writes.
 *
 * Set once by an entry point before any module imports `logging/index.ts`:
 * the logger module reads the role at import time to pick its file and
 * bindings. Kept dependency-free so entry dispatchers can set the role before
 * loading heavier modules.
 */
export type ProcessLogRole = 'legacy' | 'supervisor' | 'api' | 'runner';

let role: ProcessLogRole = 'legacy';

export function setProcessLogRole(next: ProcessLogRole): void {
  role = next;
}

export function getProcessLogRole(): ProcessLogRole {
  return role;
}
