import { randomBytes } from 'node:crypto';
import {
  closeSync as nodeCloseSync,
  mkdirSync as nodeMkdirSync,
  openSync as nodeOpenSync,
  renameSync as nodeRenameSync,
  rmSync as nodeRmSync,
  writeSync as nodeWriteSync,
} from 'node:fs';
import { dirname } from 'node:path';
import type { HostPlatform } from './identity.js';

/**
 * Filesystem primitives shared by the server, desktop main and (later) the
 * service installer: exclusive writes, atomic replace with Windows rename
 * retries, deletion retries for handles held briefly by AV/indexers, and
 * `\\?\` / `\\?\UNC\` path normalization.
 */

export const LONG_PATH_THRESHOLD = 240;
export const ATOMIC_RENAME_RETRY_DELAYS_MS = [25, 75, 150] as const;
export const REMOVE_TREE_DEFAULT_RETRIES = 5;
export const REMOVE_TREE_DEFAULT_RETRY_DELAY_MS = 200;
const BUSY_CODES = new Set(['EPERM', 'EBUSY', 'ENOTEMPTY', 'EACCES']);
const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

function hostPlatform(): HostPlatform {
  return process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux';
}

/** Convert a Windows absolute path to its extended-length form when long. */
export function toLongWindowsPath(file: string): string {
  if (file.startsWith('\\\\?\\') || file.startsWith('//?/')) return file.replace(/\//g, '\\');
  if (file.length < LONG_PATH_THRESHOLD) return file;
  const win = file.replace(/\//g, '\\');
  if (/^[A-Za-z]:\\/.test(win)) return `\\\\?\\${win}`;
  if (/^\\\\[^?]/.test(win)) return `\\\\?\\UNC\\${win.slice(2)}`;
  return file;
}

/** Remove a `\\?\` / `\\?\UNC\` prefix, yielding the logical path for logs/records. */
export function stripWindowsLongPath(file: string): string {
  const normalized = file.startsWith('//?/') ? file.replace(/\//g, '\\') : file;
  if (/^\\\\\?\\UNC\\/i.test(normalized)) return `\\\\${normalized.slice(8)}`;
  if (/^\\\\\?\\[A-Za-z]:\\/.test(normalized)) return normalized.slice(4);
  return file;
}

/**
 * Filesystem-facing path for the host: Windows gets the extended-length form
 * on long absolute paths. Logs and persisted records keep the logical path.
 */
export function fsPath(file: string, platform: HostPlatform = hostPlatform()): string {
  if (platform !== 'win32') return file;
  return toLongWindowsPath(file);
}

export function stripFsPath(file: string): string {
  return stripWindowsLongPath(file);
}

export interface AtomicWriteOptions {
  /** File mode for newly created files; defaults to 0o600. */
  mode?: number;
}

export interface OpenExclusiveOptions {
  mode?: number;
}

export interface RemoveTreeOptions {
  maxRetries?: number;
  retryDelayMs?: number;
}

export interface RemoveTreeResult {
  ok: boolean;
  attempts: number;
  reason?: 'busy' | 'error';
  code?: string;
}

export interface HostFsHooks {
  renameSync?: (oldPath: string, newPath: string) => void;
  openSync?: (path: string, flags: string, mode?: number) => number;
  writeSync?: (fd: number, data: string | Uint8Array) => number;
  closeSync?: (fd: number) => void;
  mkdirSync?: (path: string, options?: { recursive?: boolean; mode?: number }) => unknown;
  rmSync?: (path: string, options?: { recursive?: boolean; force?: boolean; maxRetries?: number }) => void;
  sleepSync?: (ms: number) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  randomSuffix?: () => string;
}

export interface HostFsOptions extends HostFsHooks {
  platform?: HostPlatform;
}

export interface HostFs {
  readonly platform: HostPlatform;
  fsPath(file: string): string;
  atomicWriteFile(file: string, data: string | Uint8Array, options?: AtomicWriteOptions): void;
  openExclusive(file: string, data?: string | Uint8Array, options?: OpenExclusiveOptions): boolean;
  removeTree(target: string, options?: RemoveTreeOptions): Promise<RemoveTreeResult>;
  writeJsonAtomic(file: string, value: unknown, options?: AtomicWriteOptions): void;
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function sleepSyncDefault(ms: number): void {
  const buffer = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buffer, 0, 0, ms);
}

function unlinkQuiet(file: string): void {
  try {
    nodeRmSync(file, { force: true, maxRetries: 0 });
  } catch {
    /* best effort temp cleanup */
  }
}

export function createHostFs(options: HostFsOptions = {}): HostFs {
  const platform = options.platform ?? hostPlatform();
  const rename = options.renameSync ?? ((oldPath: string, newPath: string) => nodeRenameSync(oldPath, newPath));
  const open = options.openSync ?? ((path: string, flags: string, mode?: number) => nodeOpenSync(path, flags, mode));
  const write =
    options.writeSync ??
    ((fd: number, data: string | Uint8Array) =>
      typeof data === 'string' ? nodeWriteSync(fd, data) : nodeWriteSync(fd, data));
  const close = options.closeSync ?? ((fd: number) => nodeCloseSync(fd));
  const mkdir =
    options.mkdirSync ?? ((path: string, opts?: { recursive?: boolean; mode?: number }) => nodeMkdirSync(path, opts));
  const rm =
    options.rmSync ??
    ((path: string, opts?: { recursive?: boolean; force?: boolean; maxRetries?: number }) => nodeRmSync(path, opts));
  const sleepSync = options.sleepSync ?? sleepSyncDefault;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const suffix = options.randomSuffix ?? (() => randomBytes(4).toString('hex'));

  const mapPath = (file: string): string => fsPath(file, platform);

  const renameWithRetry = (from: string, to: string): void => {
    if (platform !== 'win32') {
      rename(from, to);
      return;
    }
    let attempt = 0;
    for (;;) {
      try {
        rename(from, to);
        return;
      } catch (error) {
        const code = errorCode(error);
        if (!code || !RENAME_RETRY_CODES.has(code) || attempt >= ATOMIC_RENAME_RETRY_DELAYS_MS.length) {
          throw error;
        }
        sleepSync(ATOMIC_RENAME_RETRY_DELAYS_MS[attempt]!);
        attempt += 1;
      }
    }
  };

  const atomicWriteFile = (file: string, data: string | Uint8Array, writeOptions: AtomicWriteOptions = {}): void => {
    const target = mapPath(file);
    mkdir(dirname(target), { recursive: true, mode: 0o700 });
    const temp = `${target}.${process.pid}.${now()}.${suffix()}.tmp`;
    const mode = writeOptions.mode ?? 0o600;
    const fd = open(temp, 'wx', mode);
    try {
      write(fd, data);
    } catch (error) {
      try {
        close(fd);
      } catch {
        /* ignore */
      }
      unlinkQuiet(temp);
      throw error;
    }
    close(fd);
    try {
      renameWithRetry(temp, target);
    } catch (error) {
      unlinkQuiet(temp);
      throw error;
    }
  };

  const openExclusive = (
    file: string,
    data?: string | Uint8Array,
    exclusiveOptions: OpenExclusiveOptions = {},
  ): boolean => {
    const target = mapPath(file);
    mkdir(dirname(target), { recursive: true, mode: 0o700 });
    let fd: number;
    try {
      fd = open(target, 'wx', exclusiveOptions.mode ?? 0o600);
    } catch (error) {
      if (errorCode(error) === 'EEXIST') return false;
      throw error;
    }
    try {
      if (data !== undefined) write(fd, data);
      close(fd);
      return true;
    } catch (error) {
      try {
        close(fd);
      } catch {
        /* ignore */
      }
      unlinkQuiet(target);
      throw error;
    }
  };

  const removeTree = async (target: string, removeOptions: RemoveTreeOptions = {}): Promise<RemoveTreeResult> => {
    const path = mapPath(target);
    const maxRetries = removeOptions.maxRetries ?? REMOVE_TREE_DEFAULT_RETRIES;
    const retryDelayMs = removeOptions.retryDelayMs ?? REMOVE_TREE_DEFAULT_RETRY_DELAY_MS;
    let attempts = 0;
    let lastCode: string | undefined;
    while (attempts <= maxRetries) {
      attempts += 1;
      try {
        rm(path, { recursive: true, force: true, maxRetries: 0 });
        return { ok: true, attempts };
      } catch (error) {
        const code = errorCode(error);
        if (code === 'ENOENT') return { ok: true, attempts };
        if (!code || !BUSY_CODES.has(code)) {
          return { ok: false, attempts, reason: 'error', ...(code ? { code } : {}) };
        }
        lastCode = code;
        if (attempts > maxRetries) break;
        await sleep(retryDelayMs);
      }
    }
    return {
      ok: false,
      attempts,
      reason: 'busy',
      ...(lastCode ? { code: lastCode } : {}),
    };
  };

  const writeJsonAtomic = (file: string, value: unknown, writeOptions?: AtomicWriteOptions): void => {
    atomicWriteFile(file, `${JSON.stringify(value)}\n`, writeOptions);
  };

  return {
    platform,
    fsPath: mapPath,
    atomicWriteFile,
    openExclusive,
    removeTree,
    writeJsonAtomic,
  };
}

const DEFAULT_FS = createHostFs();

export function platformFsPath(file: string): string {
  return DEFAULT_FS.fsPath(file);
}

export function atomicWriteFile(file: string, data: string | Uint8Array, options?: AtomicWriteOptions): void {
  DEFAULT_FS.atomicWriteFile(file, data, options);
}

export function openExclusive(file: string, data?: string | Uint8Array, options?: OpenExclusiveOptions): boolean {
  return DEFAULT_FS.openExclusive(file, data, options);
}

export function removeTree(target: string, options?: RemoveTreeOptions): Promise<RemoveTreeResult> {
  return DEFAULT_FS.removeTree(target, options);
}

export function writeJsonAtomic(file: string, value: unknown, options?: AtomicWriteOptions): void {
  DEFAULT_FS.writeJsonAtomic(file, value, options);
}
