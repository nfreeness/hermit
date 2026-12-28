export function sleep(ms: number): Promise<void>;
export function processAlive(pid: number | null | undefined): boolean;
export function signalGroup(pid: number | null | undefined, signal: NodeJS.Signals | string): boolean;
export function terminatePid(
  pid: number | null | undefined,
  timeoutMs?: number,
  signal?: NodeJS.Signals | string,
): Promise<boolean>;
export function stopChild(
  child: { pid?: number | null } | null | undefined,
  home: string | null | undefined,
  timeoutMs?: number,
): Promise<void>;
export function readServerPid(home: string | null | undefined): number | null;
export function isIsolatedHome(home: string | null | undefined): boolean;
export function stopServerForHome(home: string | null | undefined, timeoutMs?: number): Promise<number | null>;
export function stopDesktopTree(options: {
  electronPid?: number | null;
  home?: string | null;
  timeoutMs?: number;
}): Promise<{ electronPid: number | null; electronAlive: boolean; serverPid: number | null; serverAlive: boolean }>;
export function stopLedgerTree(options: {
  state?: { browserPid?: number | null; serverChildPid?: number | null; sandboxDir?: string | null } | null;
  timeoutMs?: number;
  cleanupSandbox?: boolean;
  allowedRoots?: string[];
}): Promise<{ pids: number[]; remaining: number[]; sandboxPid: number | null }>;
export function openAppendFd(file: string): number;
export function closeFd(fd: number): void;
export function fileExists(file: string | null | undefined): boolean;
