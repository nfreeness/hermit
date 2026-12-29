import { type ProcessEntry, type ProcessIdentity, type ProcessSnapshot, type ReapOptions } from '@hermit/platform';
import { host } from './host.js';

/**
 * Process-group and process-tree helpers, backed by `@hermit/platform`.
 *
 * POSIX keeps the existing `ps`/signal contract. Windows uses snapshot-based
 * trees plus fresh per-pid CIM verification before every `TerminateProcess`;
 * `null` snapshots stay conservative (no kill, breadcrumb kept).
 */

export { executableOf, parseLstart } from '@hermit/platform';
export { signalTarget } from '@hermit/platform';
export type { ProcessEntry, ProcessIdentity, ProcessSnapshot, ReapOptions };
export { host };

let psWarned = false;

export function processIdentityOf(pid: number): ProcessIdentity | null {
  return host.identityOf(pid);
}

/** pid -> process table entry. `null` when the platform table is unavailable. */
export async function snapshot(): Promise<ProcessSnapshot | null> {
  const table = await host.snapshot();
  if (!table && host.platform !== 'win32' && !psWarned) {
    psWarned = true;
    console.warn('[process] 读取进程表失败（ps），本轮回收跳过');
  }
  return table;
}

export function isAlive(pid: number): boolean {
  return host.isAlive(pid);
}

export function groupAlive(pgid: number): boolean {
  return host.groupAlive(pgid);
}

export function listDescendants(rootPid: number): Promise<number[]> {
  return host.listDescendants(rootPid);
}

export function groupStillOurs(table: ProcessSnapshot, pgid: number, startedAt?: number): boolean {
  return host.groupStillOurs(table, pgid, startedAt);
}

export function reapPids(pids: number[], options: ReapOptions = {}): Promise<boolean> {
  return host.reapPids(pids, options);
}

export function reapGroup(pgid: number, options: ReapOptions = {}): Promise<boolean> {
  return host.reapGroup(pgid, options);
}

export function reapProcess(pid: number, pgid?: number, options: ReapOptions = {}): Promise<boolean> {
  return host.reapProcess(pid, pgid, options);
}

export function collectGroups(
  table: ProcessSnapshot,
  roots: Array<{ pid: number; startedAt: number }>,
): Array<{ pgid: number; startedAt: number }> {
  return host.collectGroups(table, roots);
}

export function killGroupNow(pgid: number, startedAt: number, table: ProcessSnapshot): void {
  host.killGroupNow(pgid, startedAt, table);
}
