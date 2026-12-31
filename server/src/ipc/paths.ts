/**
 * Local IPC endpoint naming, permissions, fallback and stale cleanup (C5).
 *
 * Every internal socket derives from the same rules:
 * - `run/ipc-<sha256(bootId)[:12]>.sock`
 * - `run/api-<apiBootId>.sock`
 * - `run/runner-<generation>-<sha256(`${bootId}:runner:${generation}`)[:8]>.sock`
 *
 * Unix paths must fit the conservative 103-byte sun_path budget (checked with
 * `Buffer.byteLength`, independent of newer Node limits). A path that does not
 * fit falls back to `os.tmpdir()/hermit-ipc-<uid>/run/<name>` and then to
 * `/private/tmp/hermit-ipc-<uid>/run/<name>` on macOS or `/tmp/...` on Linux.
 * A bind error `EINVAL`/`ENAMETOOLONG` advances to the next candidate.
 *
 * Windows named pipes follow the same naming source but are not exercised by
 * the macOS/Linux test matrix.
 */
import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, unlink } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

/** Conservative byte ceiling for a POSIX `sun_path`. */
export const IPC_SOCKET_MAX_BYTES = 103;
export const IPC_DIR_PREFIX = 'hermit-ipc-';
export const IPC_KEY_DIR_RELATIVE = ['runtime', 'ipc'] as const;

export type IpcSocketSpec =
  | { kind: 'ipc'; bootId: string }
  | { kind: 'api'; apiBootId: string }
  | { kind: 'runner'; bootId: string; generation: number };

export interface IpcPathOptions {
  stateDir: string;
  platform?: NodeJS.Platform;
  uid?: number;
  tmpdir?: string;
}

export interface IpcSocketCandidate {
  level: 'state' | 'tmp' | 'system' | 'pipe';
  /** Name recorded in `supervisor.json` / handshake messages (relative when in state dir). */
  recorded: string;
  /** Actual address passed to listen/connect. */
  actual: string;
  /** Private directory that holds the socket (empty for Windows pipes). */
  directory: string;
  /** Ownership-checked base directory for fallback levels (null for state dir/pipes). */
  root: string | null;
  name: string;
}

export interface BoundIpcSocket {
  recorded: string;
  actual: string;
  level: IpcSocketCandidate['level'];
  directory: string;
}

function ipcError(code: string, message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

function shortHash(value: string, length: number): string {
  return createHash('sha256').update(value).digest('hex').slice(0, length);
}

function validateId(value: string, label: string): string {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(value)) {
    throw ipcError('ipc_invalid_id', `${label} 不是合法的标识`);
  }
  return value;
}

/** Basename of the socket file for a spec (without `run/`). */
export function socketBaseName(spec: IpcSocketSpec): string {
  switch (spec.kind) {
    case 'ipc':
      return `ipc-${shortHash(validateId(spec.bootId, 'bootId'), 12)}.sock`;
    case 'api':
      return `api-${validateId(spec.apiBootId, 'apiBootId')}.sock`;
    case 'runner': {
      if (!Number.isInteger(spec.generation) || spec.generation < 0) {
        throw ipcError('ipc_invalid_id', 'generation 不是合法整数');
      }
      const bootId = validateId(spec.bootId, 'bootId');
      return `runner-${spec.generation}-${shortHash(`${bootId}:runner:${spec.generation}`, 8)}.sock`;
    }
  }
}

function currentUid(options: IpcPathOptions): number {
  if (options.uid !== undefined) return options.uid;
  return typeof process.getuid === 'function' ? process.getuid() : 0;
}

function resolvedPlatform(options: IpcPathOptions): NodeJS.Platform {
  return options.platform ?? process.platform;
}

function relativeSocketPath(spec: IpcSocketSpec): string {
  return path.posix.join('run', socketBaseName(spec));
}

function normalizeStateDirForPipe(stateDir: string): string {
  const unified = stateDir.replace(/\\/g, '/').replace(/\/+$/, '');
  const resolved = /^(?:[A-Za-z]:\/|\/\/)/.test(unified)
    ? unified
    : path.win32.resolve(stateDir).replace(/\\/g, '/').replace(/\/+$/, '');
  return resolved.toLowerCase();
}

/** Windows named pipe address for a socket spec. */
export function windowsPipeName(stateDir: string, spec: IpcSocketSpec): string {
  const identifier = socketBaseName(spec).replace(/\.sock$/, '');
  const hash = shortHash(`${normalizeStateDirForPipe(stateDir)}:${identifier}`, 16);
  return `\\\\.\\pipe\\hermit-${hash}`;
}

function isWindowsPipe(value: string): boolean {
  return /^\\\\\.\\pipe\\/i.test(value);
}

function fitsUnixPath(value: string): boolean {
  return Buffer.byteLength(value) <= IPC_SOCKET_MAX_BYTES;
}

/**
 * Ordered socket address candidates for a spec. The first candidate is the
 * preferred address; later candidates are only used when the preferred one is
 * too long or bind returns EINVAL/ENAMETOOLONG.
 */
export function ipcSocketCandidates(spec: IpcSocketSpec, options: IpcPathOptions): IpcSocketCandidate[] {
  const platform = resolvedPlatform(options);
  const name = socketBaseName(spec);
  if (platform === 'win32') {
    const pipe = windowsPipeName(options.stateDir, spec);
    return [{ level: 'pipe', recorded: pipe, actual: pipe, directory: '', root: null, name }];
  }
  const stateDir = path.resolve(options.stateDir);

  const uid = currentUid(options);
  const tmpdir = options.tmpdir ?? os.tmpdir();
  const relative = relativeSocketPath(spec);
  const candidates: IpcSocketCandidate[] = [];

  const stateActual = path.join(stateDir, 'run', name);
  if (fitsUnixPath(stateActual)) {
    candidates.push({
      level: 'state',
      recorded: relative,
      actual: stateActual,
      directory: path.dirname(stateActual),
      root: null,
      name,
    });
  }

  const tmpRoot = path.join(tmpdir, `${IPC_DIR_PREFIX}${uid}`);
  const tmpActual = path.join(tmpRoot, relative);
  if (fitsUnixPath(tmpActual)) {
    candidates.push({
      level: 'tmp',
      recorded: tmpActual,
      actual: tmpActual,
      directory: path.dirname(tmpActual),
      root: tmpRoot,
      name,
    });
  }

  const systemBase =
    platform === 'darwin' ? '/private/tmp' : platform === 'linux' ? '/tmp' : path.join(path.sep, 'tmp');
  const systemRoot = path.join(systemBase, `${IPC_DIR_PREFIX}${uid}`);
  const systemActual = path.join(systemRoot, relative);
  if (candidates.length === 0 || fitsUnixPath(systemActual) || systemActual !== tmpActual) {
    // The system directory is the last resort; include it even if the tmp
    // directory already yielded a fitting path, because a bind there can
    // still fail with EINVAL/ENAMETOOLONG.
    if (!candidates.some((candidate) => candidate.actual === systemActual)) {
      candidates.push({
        level: 'system',
        recorded: systemActual,
        actual: systemActual,
        directory: path.dirname(systemActual),
        root: systemRoot,
        name,
      });
    }
  }
  return candidates;
}

/** Preferred candidate for a spec (used when only computing the path). */
export function selectIpcSocketCandidate(spec: IpcSocketSpec, options: IpcPathOptions): IpcSocketCandidate {
  const candidates = ipcSocketCandidates(spec, options);
  const first = candidates[0];
  if (!first) throw ipcError('ipc_no_socket_path', '无法为内部 socket 找到可用路径');
  return first;
}

/** Resolve a recorded socket address (relative to STATE_DIR or absolute/pipe). */
export function resolveRecordedIpcSocketPath(stateDir: string, recorded: string): string {
  if (!recorded) return recorded;
  if (isWindowsPipe(recorded)) return recorded;
  if (path.isAbsolute(recorded)) return recorded;
  return path.join(path.resolve(stateDir), ...recorded.split('/'));
}

/** Directory holding HMAC key files (`runtime/ipc`). */
export function ipcKeyDirectory(stateDir: string): string {
  return path.join(path.resolve(stateDir), ...IPC_KEY_DIR_RELATIVE);
}

/** Key file for the Supervisor boot that owns the internal socket. */
export function ipcKeyFilePath(stateDir: string, supervisorBootId: string): string {
  return path.join(ipcKeyDirectory(stateDir), `${validateId(supervisorBootId, 'supervisorBootId')}.key`);
}

async function ensurePrivateDir(dir: string, uid: number): Promise<void> {
  let info;
  try {
    info = await lstat(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    await mkdir(dir, { mode: 0o700 });
    info = await lstat(dir);
  }
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw ipcError('ipc_dir_unsafe', '内部 socket 目录不是安全目录');
  }
  if (typeof info.uid === 'number' && info.uid !== uid) {
    throw ipcError('ipc_dir_owner_mismatch', '内部 socket 目录不属于当前用户');
  }
  await chmod(dir, 0o700);
}

async function prepareCandidateDirectory(candidate: IpcSocketCandidate, uid: number): Promise<void> {
  if (candidate.level === 'pipe') return;
  if (candidate.root) await ensurePrivateDir(candidate.root, uid);
  await ensurePrivateDir(candidate.directory, uid);
}

/** Create/validate `runtime/` and `runtime/ipc/` as 0700 directories for this user. */
export async function prepareIpcKeyDirectory(stateDir: string, uid?: number): Promise<string> {
  const owner = uid ?? (typeof process.getuid === 'function' ? process.getuid() : 0);
  const runtimeDir = path.join(path.resolve(stateDir), 'runtime');
  await ensurePrivateDir(runtimeDir, owner);
  const keyDir = ipcKeyDirectory(stateDir);
  await ensurePrivateDir(keyDir, owner);
  return keyDir;
}

/**
 * Remove a stale socket only when it is a socket owned by this uid and a
 * connect attempt fails with ECONNREFUSED/ENOENT. Ordinary files, symlinks,
 * sockets owned by another user and live listeners are never unlinked.
 */
export async function cleanupStaleIpcSocket(file: string, uid?: number): Promise<boolean> {
  if (isWindowsPipe(file)) return false;
  const owner = uid ?? (typeof process.getuid === 'function' ? process.getuid() : 0);
  let info;
  try {
    info = await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    return false;
  }
  if (!info.isSocket() || info.isSymbolicLink()) return false;
  if (info.uid !== owner) return false;

  const outcome = await new Promise<'alive' | 'stale' | 'unknown'>((resolve) => {
    const socket = net.connect(file);
    let settled = false;
    const finish = (value: 'alive' | 'stale' | 'unknown'): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => finish('unknown'), 300);
    socket.once('connect', () => finish('alive'));
    socket.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ECONNREFUSED' || error.code === 'ENOENT') finish('stale');
      else finish('unknown');
    });
  });
  if (outcome !== 'stale') return false;
  try {
    const again = await lstat(file);
    if (!again.isSocket() || again.isSymbolicLink()) return false;
    if (again.uid !== owner) return false;
    await unlink(file);
    return true;
  } catch {
    return false;
  }
}

function listenOnce(server: net.Server, address: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onListening = (): void => {
      cleanup();
      resolve();
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const cleanup = (): void => {
      server.off('listening', onListening);
      server.off('error', onError);
    };
    server.once('listening', onListening);
    server.once('error', onError);
    server.listen(address);
  });
}

/**
 * Listen on the first usable socket candidate. Unix sockets are created under
 * a 0700 directory and chmod 0600 after bind; EINVAL/ENAMETOOLONG advances to
 * the next fallback directory.
 */
export async function listenWithIpcFallback(
  server: net.Server,
  spec: IpcSocketSpec,
  options: IpcPathOptions,
): Promise<BoundIpcSocket> {
  const candidates = ipcSocketCandidates(spec, options);
  const uid = currentUid(options);
  let lastError: unknown;
  for (const candidate of candidates) {
    if (candidate.level !== 'pipe') {
      try {
        await prepareCandidateDirectory(candidate, uid);
        await cleanupStaleIpcSocket(candidate.actual);
      } catch (error) {
        // A candidate directory that is a symlink, owned by someone else or
        // not a directory falls through to the next fallback level.
        lastError = error;
        continue;
      }
    }
    try {
      await listenOnce(server, candidate.actual);
      if (candidate.level !== 'pipe') await chmod(candidate.actual, 0o600);
      return {
        recorded: candidate.recorded,
        actual: candidate.actual,
        level: candidate.level,
        directory: candidate.directory,
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'EINVAL' || code === 'ENAMETOOLONG') {
        lastError = error;
        continue;
      }
      throw error;
    }
  }
  throw lastError ?? ipcError('ipc_listen_failed', '无法监听内部 socket');
}
