/**
 * Supervisor-side internal IPC listener: challenge, verify the client hello,
 * then hand the framed connection to the caller.
 */
import { randomBytes } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import net from 'node:net';
import type { Logger } from '../logging/logger.js';
import {
  ensureIpcKey,
  IPC_HANDSHAKE_TIMEOUT_MS,
  newHandshakeNonce,
  parseHello,
  verifyHello,
  type IpcHandshakeFailureReason,
  type IpcHello,
  type IpcRole,
} from './auth.js';
import { listenWithIpcFallback, type BoundIpcSocket, type IpcPathOptions, type IpcSocketSpec } from './paths.js';
import { IpcConnection } from './protocol.js';

export interface IpcClientSession {
  /** Per-connection short id for correlating logs/audit without exposing socket paths. */
  connectionId: string;
  hello: IpcHello;
  connection: IpcConnection;
}

export interface IpcServerOptions {
  stateDir: string;
  bootId: string;
  log: Pick<Logger, 'warn' | 'info'>;
  allowedRoles?: readonly IpcRole[];
  handshakeTimeoutMs?: number;
  validateHello?: (hello: IpcHello) => { ok: true } | { ok: false; reason: IpcHandshakeFailureReason };
  pathOptions?: Omit<IpcPathOptions, 'stateDir'>;
}

type ClientHandler = (session: IpcClientSession) => void;

/** Best-effort role label for rejection logs when the hello failed validation. */
function declaredRoleOf(message: unknown): string {
  if (typeof message === 'object' && message !== null && !Array.isArray(message)) {
    const role = (message as { role?: unknown }).role;
    if (role === 'api' || role === 'runner') return role;
  }
  return 'unknown';
}

export class IpcServer {
  private readonly clientHandlers = new Set<ClientHandler>();
  private readonly sessions = new Set<IpcClientSession>();
  private readonly server: net.Server;
  private readonly key: Buffer;
  private closed = false;

  private constructor(
    private readonly options: IpcServerOptions,
    private readonly boundSocket: BoundIpcSocket,
    server: net.Server,
    key: Buffer,
  ) {
    this.server = server;
    this.key = key;
  }

  get recordedPath(): string {
    return this.boundSocket.recorded;
  }

  get actualPath(): string {
    return this.boundSocket.actual;
  }

  get level(): BoundIpcSocket['level'] {
    return this.boundSocket.level;
  }

  static async start(options: IpcServerOptions): Promise<IpcServer> {
    const key = await ensureIpcKey(options.stateDir, options.bootId);
    const spec: IpcSocketSpec = { kind: 'ipc', bootId: options.bootId };
    const server = net.createServer();
    let handler: ((socket: net.Socket) => void) | null = null;
    const early: net.Socket[] = [];
    server.on('connection', (socket) => {
      if (handler) handler(socket);
      else early.push(socket);
    });
    const bound = await listenWithIpcFallback(server, spec, {
      ...options.pathOptions,
      stateDir: options.stateDir,
    });
    const instance = new IpcServer(options, bound, server, key);
    handler = (socket) => instance.handleConnection(socket);
    for (const socket of early) handler(socket);
    return instance;
  }

  onClient(callback: ClientHandler): () => void {
    this.clientHandlers.add(callback);
    for (const session of this.sessions) {
      try {
        callback(session);
      } catch {
        /* ignore */
      }
    }
    return () => this.clientHandlers.delete(callback);
  }

  waitForClient(
    timeoutMs = 10_000,
    predicate: (session: IpcClientSession) => boolean = () => true,
  ): Promise<IpcClientSession> {
    for (const session of this.sessions) {
      if (predicate(session)) return Promise.resolve(session);
    }
    return new Promise((resolve, reject) => {
      let unsubscribe: (() => void) | null = null;
      const timer = setTimeout(() => {
        unsubscribe?.();
        reject(Object.assign(new Error('等待内部客户端握手超时'), { code: 'ipc_client_timeout' }));
      }, timeoutMs);
      timer.unref?.();
      unsubscribe = this.onClient((session) => {
        if (!predicate(session)) return;
        clearTimeout(timer);
        unsubscribe?.();
        resolve(session);
      });
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const session of [...this.sessions]) session.connection.destroy();
    this.sessions.clear();
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
    if (this.boundSocket.level !== 'pipe') {
      try {
        await unlink(this.boundSocket.actual);
      } catch {
        /* server.close already removed it or it was never created */
      }
    }
  }

  private rejectHandshake(
    connection: IpcConnection,
    reason: IpcHandshakeFailureReason,
    connectionId: string,
    role: string,
  ): void {
    try {
      this.options.log.warn('ipc_handshake_rejected', { role, connectionId, reason, result: 'rejected' });
    } catch {
      /* logging must not affect the handshake */
    }
    connection.send({ type: 'hello_rejected', reason });
    connection.close();
  }

  private handleConnection(socket: net.Socket): void {
    if (this.closed) {
      socket.destroy();
      return;
    }
    const connection = new IpcConnection(socket);
    const connectionId = randomBytes(6).toString('hex');
    const nonce = newHandshakeNonce();
    let settled = false;
    let declaredRole = 'unknown';
    const timeoutMs = this.options.handshakeTimeoutMs ?? IPC_HANDSHAKE_TIMEOUT_MS;
    connection.send({ type: 'challenge', nonce, bootId: this.options.bootId });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      unsubscribe();
      this.rejectHandshake(connection, 'timeout', connectionId, declaredRole);
    }, timeoutMs);
    timer.unref?.();

    const unsubscribe = connection.onMessage((message) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe();
      const parsed = parseHello(message);
      declaredRole = parsed?.role ?? declaredRoleOf(message);
      const verified = verifyHello(message, {
        key: this.key,
        supervisorBootId: this.options.bootId,
        nonce,
        ...(this.options.allowedRoles ? { allowedRoles: this.options.allowedRoles } : {}),
        ...(this.options.validateHello ? { validate: this.options.validateHello } : {}),
      });
      if (!verified.ok) {
        this.rejectHandshake(connection, verified.reason, connectionId, declaredRole);
        return;
      }
      connection.send({
        type: 'hello_ok',
        supervisorBootId: this.options.bootId,
        role: verified.hello.role,
        bootId: verified.hello.bootId,
        connectionId,
        pid: process.pid,
      });
      const session: IpcClientSession = { connectionId, hello: verified.hello, connection };
      this.sessions.add(session);
      connection.onClose(() => {
        this.sessions.delete(session);
      });
      for (const callback of [...this.clientHandlers]) {
        try {
          callback(session);
        } catch {
          /* ignore */
        }
      }
    });
    connection.onClose(() => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        unsubscribe();
      }
    });
  }
}
