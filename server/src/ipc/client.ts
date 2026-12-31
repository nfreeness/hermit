/**
 * Client side of the internal IPC channel: bounded connect retries followed by
 * the challenge-response hello. The Supervisor socket is normally already
 * listening when a role process starts; the retry window covers narrow races
 * and Supervisor restarts.
 */
import net from 'node:net';
import { computeHelloProof, IPC_HANDSHAKE_TIMEOUT_MS, readIpcKey, type IpcHello, type IpcRole } from './auth.js';
import { resolveRecordedIpcSocketPath } from './paths.js';
import { IpcConnection, type IpcMessageHandler } from './protocol.js';

export interface IpcClientOptions {
  stateDir: string;
  supervisorBootId: string;
  role: IpcRole;
  bootId: string;
  pid: number;
  /** Recorded path from `supervisor.json` (`run/ipc-...` or absolute/pipe). */
  socketPath: string;
  processStart?: string;
  buildKey?: string;
  generation?: number;
  protocolEpoch?: number;
  capabilities?: string[];
  apiSocketPath?: string;
  connectTimeoutMs?: number;
  connectRetryMs?: number;
  handshakeTimeoutMs?: number;
}

function clientError(code: string, message: string, reason?: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code, ...(reason ? { reason } : {}) });
}

function connectOnce(address: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(address);
    const onConnect = (): void => {
      socket.off('error', onError);
      resolve(socket);
    };
    const onError = (error: Error): void => {
      socket.off('connect', onConnect);
      socket.destroy();
      reject(error);
    };
    socket.once('connect', onConnect);
    socket.once('error', onError);
  });
}

function isRetryableConnectError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ECONNREFUSED' || code === 'EAGAIN';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function connectWithRetry(address: string, timeoutMs: number, retryMs: number): Promise<net.Socket> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await connectOnce(address);
    } catch (error) {
      if (!isRetryableConnectError(error) || Date.now() >= deadline) throw error;
      const remaining = Math.max(0, deadline - Date.now());
      await sleep(Math.min(retryMs, remaining));
    }
  }
}

async function performHandshake(connection: IpcConnection, options: IpcClientOptions, key: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timeoutMs = options.handshakeTimeoutMs ?? IPC_HANDSHAKE_TIMEOUT_MS;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribeMessage();
      unsubscribeClose();
      if (error) {
        connection.destroy();
        reject(error);
      } else {
        resolve();
      }
    };
    const timer = setTimeout(() => {
      finish(clientError('ipc_handshake_timeout', '内部 IPC 握手超时', 'timeout'));
    }, timeoutMs);
    timer.unref?.();
    const unsubscribeClose = connection.onClose(() => {
      finish(clientError('ipc_handshake_closed', '内部 IPC 在握手期间关闭'));
    });
    const unsubscribeMessage = connection.onMessage((raw) => {
      if (settled) return;
      if (typeof raw !== 'object' || raw === null) return;
      const message = raw as Record<string, unknown>;
      if (message.type === 'challenge') {
        const nonce = typeof message.nonce === 'string' ? message.nonce : '';
        const bootId = typeof message.bootId === 'string' ? message.bootId : '';
        if (!nonce || bootId !== options.supervisorBootId) {
          finish(clientError('ipc_handshake_rejected', '内部 IPC 挑战无效', 'bad_boot'));
          return;
        }
        const hello: IpcHello = {
          type: 'hello',
          role: options.role,
          bootId: options.bootId,
          supervisorBootId: options.supervisorBootId,
          pid: options.pid,
          proof: computeHelloProof(key, {
            role: options.role,
            supervisorBootId: options.supervisorBootId,
            clientBootId: options.bootId,
            nonce,
          }),
          ...(options.processStart ? { processStart: options.processStart } : {}),
          ...(options.buildKey ? { buildKey: options.buildKey } : {}),
          ...(options.generation !== undefined ? { generation: options.generation } : {}),
          ...(options.protocolEpoch !== undefined ? { protocolEpoch: options.protocolEpoch } : {}),
          ...(options.capabilities ? { capabilities: options.capabilities } : {}),
          ...(options.apiSocketPath ? { apiSocketPath: options.apiSocketPath } : {}),
        };
        connection.send(hello);
        return;
      }
      if (message.type === 'hello_ok') {
        if (message.supervisorBootId !== options.supervisorBootId) {
          finish(clientError('ipc_handshake_rejected', '内部 IPC 握手响应的 boot 不匹配', 'bad_boot'));
          return;
        }
        finish();
        return;
      }
      if (message.type === 'hello_rejected') {
        const reason = typeof message.reason === 'string' ? message.reason : 'rejected';
        finish(clientError('ipc_handshake_rejected', `内部 IPC 握手被拒绝：${reason}`, reason));
      }
    });
  });
}

/** Established internal IPC client connection. */
export class IpcClient {
  private constructor(readonly connection: IpcConnection) {}

  send(message: unknown): boolean {
    return this.connection.send(message);
  }

  onMessage(handler: IpcMessageHandler): () => void {
    return this.connection.onMessage(handler);
  }

  onClose(handler: () => void): () => void {
    return this.connection.onClose(handler);
  }

  close(): void {
    this.connection.close();
  }

  destroy(): void {
    this.connection.destroy();
  }

  static async connect(options: IpcClientOptions): Promise<IpcClient> {
    const key = await readIpcKey(options.stateDir, options.supervisorBootId);
    const address = resolveRecordedIpcSocketPath(options.stateDir, options.socketPath);
    const socket = await connectWithRetry(address, options.connectTimeoutMs ?? 5_000, options.connectRetryMs ?? 100);
    const connection = new IpcConnection(socket);
    try {
      await performHandshake(connection, options, key);
    } catch (error) {
      connection.destroy();
      throw error;
    }
    return new IpcClient(connection);
  }
}
