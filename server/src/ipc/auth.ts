/**
 * Internal IPC key files and the challenge-response handshake.
 *
 * The HMAC key lives in `STATE_DIR/runtime/ipc/<supervisorBootId>.key` (0600,
 * 32 random bytes); it is never written to `supervisor.json`, logs or any
 * message. The server sends a random nonce after connect; the client answers
 * with a hello whose proof binds role, both boot ids and the nonce:
 *
 *   HMAC-SHA256(key, "hermit-ipc-v1\n<role>\n<supervisorBootId>\n<clientBootId>\n<nonce>")
 *
 * Proofs are compared with `timingSafeEqual`. Any failure is reported with a
 * stable reason so the server can log `ipc_handshake_rejected`.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, readFile, unlink, writeFile } from 'node:fs/promises';
import { IPC_KEY_DIR_RELATIVE, ipcKeyFilePath, prepareIpcKeyDirectory } from './paths.js';

export const IPC_KEY_BYTES = 32;
export const IPC_HANDSHAKE_TIMEOUT_MS = 5_000;
export const IPC_ROLES = ['api', 'runner'] as const;
export type IpcRole = (typeof IPC_ROLES)[number];

export type IpcHandshakeFailureReason =
  | 'bad_hello'
  | 'bad_role'
  | 'bad_boot'
  | 'bad_proof'
  | 'bad_pid'
  | 'timeout'
  | 'unsolicited';

export interface IpcHello {
  type: 'hello';
  role: IpcRole;
  bootId: string;
  supervisorBootId: string;
  pid: number;
  proof: string;
  processStart?: string;
  buildKey?: string;
  generation?: number;
  protocolEpoch?: number;
  capabilities?: string[];
  apiSocketPath?: string;
  apiMode?: 'active' | 'trial';
  /** Runner role only: actual bound runner socket path (must follow bind-before-hello). */
  socketPath?: string;
}

function keyError(code: string, message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

function parseKeyText(text: string): Buffer {
  const trimmed = text.trim();
  if (!/^[0-9a-f]{64}$/.test(trimmed)) {
    throw keyError('ipc_key_invalid', '内部 IPC 密钥文件格式无效');
  }
  const key = Buffer.from(trimmed, 'hex');
  if (key.length !== IPC_KEY_BYTES) {
    throw keyError('ipc_key_invalid', '内部 IPC 密钥长度无效');
  }
  return key;
}

/** Create the key for a Supervisor boot, or read the existing one. */
export async function ensureIpcKey(stateDir: string, supervisorBootId: string, uid?: number): Promise<Buffer> {
  await prepareIpcKeyDirectory(stateDir, uid);
  const file = ipcKeyFilePath(stateDir, supervisorBootId);
  try {
    const existing = await readFile(file, 'utf8');
    await chmod(file, 0o600);
    return parseKeyText(existing);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT') throw error;
  }
  const key = randomBytes(IPC_KEY_BYTES);
  try {
    await writeFile(file, `${key.toString('hex')}\n`, { mode: 0o600, flag: 'wx' });
    await chmod(file, 0o600);
    return key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== 'EEXIST') throw error;
    const existing = await readFile(file, 'utf8');
    return parseKeyText(existing);
  }
}

/** Read the key for a Supervisor boot; fails when it is missing or malformed. */
export async function readIpcKey(stateDir: string, supervisorBootId: string): Promise<Buffer> {
  const text = await readFile(ipcKeyFilePath(stateDir, supervisorBootId), 'utf8');
  return parseKeyText(text);
}

/** Remove this Supervisor boot's key file (best effort). */
export async function removeIpcKey(stateDir: string, supervisorBootId: string): Promise<void> {
  try {
    await unlink(ipcKeyFilePath(stateDir, supervisorBootId));
  } catch {
    /* already gone */
  }
}

/** Relative key path for diagnostics/tests; never log the content. */
export function ipcKeyRelativePath(supervisorBootId: string): string {
  return [...IPC_KEY_DIR_RELATIVE, `${supervisorBootId}.key`].join('/');
}

export function newHandshakeNonce(): string {
  return randomBytes(32).toString('hex');
}

export function helloProofInput(params: {
  role: IpcRole;
  supervisorBootId: string;
  clientBootId: string;
  nonce: string;
}): string {
  return `hermit-ipc-v1\n${params.role}\n${params.supervisorBootId}\n${params.clientBootId}\n${params.nonce}`;
}

export function computeHelloProof(
  key: Buffer,
  params: { role: IpcRole; supervisorBootId: string; clientBootId: string; nonce: string },
): string {
  return createHmac('sha256', key).update(helloProofInput(params), 'utf8').digest('hex');
}

export function verifyHelloProof(key: Buffer, hello: IpcHello, nonce: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(hello.proof)) return false;
  const expected = Buffer.from(
    computeHelloProof(key, {
      role: hello.role,
      supervisorBootId: hello.supervisorBootId,
      clientBootId: hello.bootId,
      nonce,
    }),
    'hex',
  );
  const actual = Buffer.from(hello.proof, 'hex');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function isNonEmptyString(value: unknown, max = 128): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validate the hello envelope without checking role/boot/proof. */
export function parseHello(raw: unknown): IpcHello | null {
  if (!isRecord(raw) || raw.type !== 'hello') return null;
  if (raw.role !== 'api' && raw.role !== 'runner') return null;
  if (!isNonEmptyString(raw.bootId) || !isNonEmptyString(raw.supervisorBootId)) return null;
  if (typeof raw.pid !== 'number' || !Number.isInteger(raw.pid) || raw.pid <= 0) return null;
  if (!isNonEmptyString(raw.proof, 128)) return null;
  if (raw.processStart !== undefined && !isNonEmptyString(raw.processStart, 256)) return null;
  if (raw.buildKey !== undefined && !isNonEmptyString(raw.buildKey, 128)) return null;
  if (raw.generation !== undefined && (typeof raw.generation !== 'number' || !Number.isInteger(raw.generation))) {
    return null;
  }
  if (
    raw.protocolEpoch !== undefined &&
    (typeof raw.protocolEpoch !== 'number' || !Number.isInteger(raw.protocolEpoch))
  ) {
    return null;
  }
  if (
    raw.capabilities !== undefined &&
    (!Array.isArray(raw.capabilities) ||
      raw.capabilities.length > 64 ||
      !raw.capabilities.every((item) => isNonEmptyString(item, 128)))
  ) {
    return null;
  }
  if (raw.apiSocketPath !== undefined && !isNonEmptyString(raw.apiSocketPath, 256)) return null;
  if (raw.apiMode !== undefined && raw.apiMode !== 'active' && raw.apiMode !== 'trial') return null;
  if (raw.socketPath !== undefined && !isNonEmptyString(raw.socketPath, 256)) return null;
  // Runner hello is sent only after the runner socket is bound, so generation,
  // capabilities and the actual bound socketPath must all be present. Missing
  // fields are a malformed hello (`bad_hello`), never a later ready frame.
  if (raw.role === 'runner') {
    if (
      typeof raw.generation !== 'number' ||
      !Number.isSafeInteger(raw.generation) ||
      raw.generation <= 0 ||
      raw.capabilities === undefined ||
      raw.socketPath === undefined
    ) {
      return null;
    }
  }
  return {
    type: 'hello',
    role: raw.role,
    bootId: raw.bootId,
    supervisorBootId: raw.supervisorBootId,
    pid: raw.pid,
    proof: raw.proof,
    ...(typeof raw.processStart === 'string' ? { processStart: raw.processStart } : {}),
    ...(typeof raw.buildKey === 'string' ? { buildKey: raw.buildKey } : {}),
    ...(typeof raw.generation === 'number' ? { generation: raw.generation } : {}),
    ...(typeof raw.protocolEpoch === 'number' ? { protocolEpoch: raw.protocolEpoch } : {}),
    ...(Array.isArray(raw.capabilities) ? { capabilities: raw.capabilities as string[] } : {}),
    ...(typeof raw.apiSocketPath === 'string' ? { apiSocketPath: raw.apiSocketPath } : {}),
    ...(raw.apiMode === 'active' || raw.apiMode === 'trial' ? { apiMode: raw.apiMode } : {}),
    ...(typeof raw.socketPath === 'string' ? { socketPath: raw.socketPath } : {}),
  };
}

export interface VerifyHelloOptions {
  key: Buffer;
  supervisorBootId: string;
  nonce: string;
  allowedRoles?: readonly IpcRole[];
  validate?: (hello: IpcHello) => { ok: true } | { ok: false; reason: IpcHandshakeFailureReason };
}

export type VerifyHelloResult = { ok: true; hello: IpcHello } | { ok: false; reason: IpcHandshakeFailureReason };

/** Validate shape, role allow-list, server boot id and HMAC proof. */
export function verifyHello(raw: unknown, options: VerifyHelloOptions): VerifyHelloResult {
  const hello = parseHello(raw);
  if (!hello) {
    const basic = isRecord(raw) ? raw : null;
    if (basic && basic.type === 'hello' && basic.role !== 'api' && basic.role !== 'runner') {
      return { ok: false, reason: 'bad_role' };
    }
    return { ok: false, reason: 'bad_hello' };
  }
  const allowed = options.allowedRoles ?? IPC_ROLES;
  if (!allowed.includes(hello.role)) return { ok: false, reason: 'bad_role' };
  if (hello.supervisorBootId !== options.supervisorBootId) return { ok: false, reason: 'bad_boot' };
  if (!verifyHelloProof(options.key, hello, options.nonce)) return { ok: false, reason: 'bad_proof' };
  if (options.validate) {
    const extra = options.validate(hello);
    if (!extra.ok) return extra;
  }
  return { ok: true, hello };
}
