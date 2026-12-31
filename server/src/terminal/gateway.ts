import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import type { TermClientMsg, TermErrorCode, TermServerMsg } from '@hermit/protocol';
import { TERMINAL_OWNER_GRACE_MS } from '../config.js';
import { clientAddress, identityOf, isLocalRequest } from '../http/auth.js';
import { terminalCwd } from '../http/paths.js';
import { createLogger, type Logger } from '../logging/index.js';
import {
  ConnectionEventThrottle,
  connectionLog,
  recordConnectionEvent,
  type ConnectionCloseReason,
} from '../logging/connection-log.js';
import {
  closeConnection,
  isLiveConnection,
  openConnection,
  setConnectionVisible,
  touchConnection,
  type ConnectionRecord,
} from '../state/connections.js';
import { TerminalManager, type TerminalManagerStats, type TerminalOwner, type TrackedTerminal } from './manager.js';
import { DEFAULT_TERMINAL_OUTBOUND_LIMITS, OutboundQueue, type OutboundLimits } from './outbound-queue.js';
import { parseTermClientMessage, WS_MAX_PAYLOAD_BYTES } from '../ws/parse-client-message.js';
import { writerGateDeniedCode } from '../supervisor/writer-gate.js';

const HEARTBEAT_MS = 25_000;
const CLIENT_TIMEOUT_MS = 70_000;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_INPUT = 64 * 1024;

function positiveEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function defaultOutboundLimits(): OutboundLimits {
  const highWaterBytes = positiveEnv('HERMIT_TERM_QUEUE_HIGH_BYTES', DEFAULT_TERMINAL_OUTBOUND_LIMITS.highWaterBytes);
  const lowWaterBytes = Math.min(
    highWaterBytes,
    positiveEnv('HERMIT_TERM_QUEUE_LOW_BYTES', DEFAULT_TERMINAL_OUTBOUND_LIMITS.lowWaterBytes),
  );
  const hardLimitBytes = Math.max(
    highWaterBytes,
    positiveEnv('HERMIT_TERM_QUEUE_HARD_BYTES', DEFAULT_TERMINAL_OUTBOUND_LIMITS.hardLimitBytes),
  );
  return { highWaterBytes, lowWaterBytes, hardLimitBytes };
}

interface ClientState {
  lastSeen: number;
  record: ConnectionRecord;
  owner: TerminalOwner;
  outbound: OutboundQueue;
  pendingClose?: { reason: ConnectionCloseReason; code?: number; text?: string };
}

export interface TerminalGatewayStats {
  clients: number;
  attached: number;
  pausedTerminals: number;
  hardDisconnects: number;
  pauses: number;
  resumes: number;
  sendErrors: number;
  outbound: {
    queuedBytes: number;
    queuedFrames: number;
    maxQueuedBytes: number;
    maxQueuedFrames: number;
    highWaterBytes: number;
    lowWaterBytes: number;
    hardLimitBytes: number;
  };
  manager: TerminalManagerStats;
}

interface ViewTimer {
  timer: NodeJS.Timeout;
  owner: TerminalOwner;
}

/** A view id is a window identity, not a credential; this is its scope key. */
function ownerKey(owner: TerminalOwner): string {
  return JSON.stringify([owner.deviceId ?? null, owner.viewId]);
}

export class TerminalGateway {
  private wss: WebSocketServer;
  private clients = new Map<WebSocket, ClientState>();
  private attached = new Map<WebSocket, Set<string>>();
  private manager: TerminalManager;
  private heartbeat: NodeJS.Timeout;
  private closing = false;
  /** One timer per window, armed when its last socket goes away. */
  private viewTimers = new Map<string, ViewTimer>();
  private ownerGraceMs: number;
  private readonly outboundLimits: OutboundLimits;
  /** Terminal id -> connections whose queue is above the high-water mark. */
  private terminalPauses = new Map<string, Set<WebSocket>>();
  private counters = { hardDisconnects: 0, pauses: 0, resumes: 0, sendErrors: 0 };
  private log: Logger;
  private connectionThrottle: ConnectionEventThrottle;

  constructor(
    options: {
      ownerGraceMs?: number;
      outboundLimits?: Partial<OutboundLimits>;
      log?: Logger;
      connectionThrottle?: ConnectionEventThrottle;
    } = {},
  ) {
    this.log = options.log ? options.log.child({}, 'terminal') : createLogger({}, 'terminal');
    this.connectionThrottle = options.connectionThrottle ?? new ConnectionEventThrottle();
    this.ownerGraceMs = options.ownerGraceMs ?? TERMINAL_OWNER_GRACE_MS;
    this.outboundLimits = { ...defaultOutboundLimits(), ...options.outboundLimits };
    this.wss = new WebSocketServer({ noServer: true, maxPayload: WS_MAX_PAYLOAD_BYTES });
    this.manager = new TerminalManager({
      onData: (terminalId, data) => this.broadcastData(terminalId, data),
      onExit: (terminalId, exitCode, signal, owner) => {
        this.sendToView(owner, {
          type: 'terminal_exit',
          terminalId,
          exitCode,
          ...(signal !== null ? { signal } : {}),
        });
      },
      onRemove: (terminalId, owner) => {
        // The id may be reused by another view later; never leave a stale
        // attachment behind that would receive its output.
        for (const ids of this.attached.values()) ids.delete(terminalId);
        this.sendToView(owner, { type: 'terminal_removed', terminalId });
      },
    });
    this.wss.on('connection', (ws, req) => this.onConnection(ws, req));
    this.heartbeat = setInterval(() => this.tick(), HEARTBEAT_MS);
    this.heartbeat.unref?.();
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (this.closing) {
      socket.destroy();
      return;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.wss.emit('connection', ws, req);
    });
  }

  /**
   * Revoke one key: close its sockets, then kill the shells it opened. The
   * shells go last so the UI never shows a live tab with no client able to
   * stop it; a shell opened by another device is left alone.
   */
  disconnectDevice(deviceId: string, code = 4002, reason = 'device revoked'): { closed: number; terminals: number } {
    let closed = 0;
    for (const [ws, state] of [...this.clients]) {
      if (state.record.deviceId !== deviceId) continue;
      this.dropClient(ws, 'revoked', { code, text: reason });
      closed += 1;
      try {
        ws.close(code, reason);
      } catch {
        /* ignore */
      }
    }
    // dropClient may have armed a reconnect timer for the revoked device;
    // there is nothing left to reconnect to, so drop those too.
    this.clearViewTimersForDevice(deviceId);
    const terminals = this.manager.terminateByDevice(deviceId).length;
    return { closed, terminals };
  }

  /** In-memory terminals for the shutdown deadline; call before close(). */
  processes(): TrackedTerminal[] {
    return this.manager.processes();
  }

  stats(): TerminalGatewayStats {
    let queuedBytes = 0;
    let queuedFrames = 0;
    let maxQueuedBytes = 0;
    let maxQueuedFrames = 0;
    for (const state of this.clients.values()) {
      const stats = state.outbound.stats();
      queuedBytes += stats.queuedBytes;
      queuedFrames += stats.queuedFrames;
      maxQueuedBytes = Math.max(maxQueuedBytes, stats.queuedBytes);
      maxQueuedFrames = Math.max(maxQueuedFrames, stats.queuedFrames);
    }
    return {
      clients: this.clients.size,
      attached: [...this.attached.values()].reduce((sum, ids) => sum + ids.size, 0),
      pausedTerminals: this.terminalPauses.size,
      hardDisconnects: this.counters.hardDisconnects,
      pauses: this.counters.pauses,
      resumes: this.counters.resumes,
      sendErrors: this.counters.sendErrors,
      outbound: {
        queuedBytes,
        queuedFrames,
        maxQueuedBytes,
        maxQueuedFrames,
        ...this.outboundLimits,
      },
      manager: this.manager.stats(),
    };
  }

  private pauseTerminalForClient(ws: WebSocket, terminalId: string): void {
    let owners = this.terminalPauses.get(terminalId);
    if (!owners) {
      owners = new Set();
      this.terminalPauses.set(terminalId, owners);
    }
    if (owners.has(ws)) return;
    owners.add(ws);
    this.counters.pauses += 1;
    if (owners.size === 1) this.manager.pauseOutput(terminalId);
  }

  private resumeTerminalForClient(ws: WebSocket, terminalId: string): void {
    const owners = this.terminalPauses.get(terminalId);
    if (!owners || !owners.delete(ws)) return;
    this.counters.resumes += 1;
    if (owners.size === 0) {
      this.terminalPauses.delete(terminalId);
      this.manager.resumeOutput(terminalId);
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    clearInterval(this.heartbeat);
    for (const { timer } of this.viewTimers.values()) clearTimeout(timer);
    this.viewTimers.clear();
    const clients = [...this.clients.keys()];
    for (const client of clients) this.dropClient(client, 'shutdown', { code: 1001, text: 'server shutdown' });
    for (const client of clients) {
      try {
        client.close(1001, 'server shutdown');
      } catch {
        /* ignore */
      }
    }
    await this.manager.shutdown();
    this.wss.close();
  }

  private send(ws: WebSocket, message: TermServerMsg): void {
    const state = this.clients.get(ws);
    if (!state) return;
    state.outbound.enqueue(JSON.stringify(message));
  }

  /** Terminal events belong to one window; another window never sees them. */
  private sendToView(owner: TerminalOwner, message: TermServerMsg): void {
    const key = ownerKey(owner);
    const payload = JSON.stringify(message);
    const terminalId =
      'terminalId' in message && typeof message.terminalId === 'string' ? message.terminalId : undefined;
    for (const state of this.clients.values()) {
      if (ownerKey(state.owner) !== key) continue;
      state.outbound.enqueue(payload, terminalId);
    }
  }

  private hasViewSocket(owner: TerminalOwner, except?: WebSocket): boolean {
    const key = ownerKey(owner);
    for (const [client, state] of this.clients) {
      if (client === except) continue;
      if (client.readyState !== WebSocket.OPEN) continue;
      if (ownerKey(state.owner) === key) return true;
    }
    return false;
  }

  private scheduleViewTermination(owner: TerminalOwner): void {
    if (this.closing) return;
    const key = ownerKey(owner);
    const existing = this.viewTimers.get(key);
    if (existing) clearTimeout(existing.timer);
    const timer = setTimeout(() => {
      const current = this.viewTimers.get(key);
      // A reconnect cancels the entry; this guard also rejects a stale timer
      // that was replaced before it fired.
      if (!current || current.timer !== timer) return;
      this.viewTimers.delete(key);
      this.manager.terminateByView(current.owner);
    }, this.ownerGraceMs);
    timer.unref?.();
    this.viewTimers.set(key, { timer, owner });
  }

  private cancelViewTermination(owner: TerminalOwner): void {
    const key = ownerKey(owner);
    const existing = this.viewTimers.get(key);
    if (!existing) return;
    clearTimeout(existing.timer);
    this.viewTimers.delete(key);
  }

  private clearViewTimersForDevice(deviceId: string): void {
    for (const [key, entry] of this.viewTimers) {
      if (entry.owner.deviceId !== deviceId) continue;
      clearTimeout(entry.timer);
      this.viewTimers.delete(key);
    }
  }

  /**
   * The window id travels in the query string so it is known before `hello`.
   * A client that omits it (an older page) gets a connection-scoped owner: it
   * still works, but a reconnect cannot reclaim the previous shells.
   */
  private viewOf(req: IncomingMessage, record: ConnectionRecord): TerminalOwner {
    let view = '';
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      view = url.searchParams.get('view') ?? '';
    } catch {
      /* malformed URL: fall through to the connection-scoped owner */
    }
    return {
      deviceId: record.deviceId ?? null,
      viewId: ID_PATTERN.test(view) ? view : `conn_${record.id}`,
    };
  }

  private broadcastData(terminalId: string, data: string): void {
    const payload = JSON.stringify({ type: 'terminal_data', terminalId, data } satisfies TermServerMsg);
    for (const [client, ids] of this.attached) {
      if (!ids.has(terminalId)) continue;
      const state = this.clients.get(client);
      if (!state) continue;
      state.outbound.enqueue(payload, terminalId);
    }
  }

  private onConnection(ws: WebSocket, req: IncomingMessage): void {
    const identity = identityOf(req);
    const record = openConnection({
      kind: 'terminal',
      deviceId: identity?.deviceId ?? null,
      client: identity?.client ?? null,
      address: clientAddress(req) ?? null,
      local: isLocalRequest(req),
      userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
      close: () => {
        const state = this.clients.get(ws);
        if (state) state.pendingClose = { reason: 'evicted', code: 1013, text: 'too many connections' };
        try {
          ws.close(1013, 'too many connections');
        } catch {
          /* ignore */
        }
      },
    });
    const owner = this.viewOf(req, record);
    const outbound = new OutboundQueue(
      {
        isOpen: () => ws.readyState === WebSocket.OPEN,
        send: (payload, callback) => {
          try {
            ws.send(payload, (error) => callback(error ?? undefined));
          } catch (error) {
            callback(error instanceof Error ? error : new Error(String(error)));
          }
        },
        closeSlow: () => {
          const state = this.clients.get(ws);
          if (state) state.pendingClose = { reason: 'slow_frames', code: 1013, text: 'terminal slow consumer' };
          try {
            connectionLog(this.log, record).warn('ws_slow_close', { reason: 'frames' });
          } catch {
            /* logging must never fail a request */
          }
          this.dropClient(ws, 'slow_frames', { code: 1013, text: 'terminal slow consumer' });
          try {
            ws.close(1013, 'terminal slow consumer');
          } catch {
            /* ignore */
          }
        },
      },
      this.outboundLimits,
      {
        onPause: (terminalId) => this.pauseTerminalForClient(ws, terminalId),
        onResume: (terminalId) => this.resumeTerminalForClient(ws, terminalId),
        onHardLimit: () => {
          this.counters.hardDisconnects += 1;
        },
        onSendError: () => {
          this.counters.sendErrors += 1;
          this.dropClient(ws, 'error');
        },
      },
    );
    this.clients.set(ws, { lastSeen: Date.now(), record, owner, outbound });
    this.attached.set(ws, new Set());
    recordConnectionEvent(this.log, this.connectionThrottle, record, 'connected');
    // A refresh reconnects with the same view id; its shells must survive.
    this.cancelViewTermination(owner);
    this.send(ws, {
      type: 'hello',
      terminals: this.manager.listForView(owner),
      connectionId: record.id,
    });

    ws.on('message', (raw) => {
      const state = this.clients.get(ws);
      if (state) {
        state.lastSeen = Date.now();
        touchConnection(state.record);
      }
      const message = parseTermClientMessage(raw.toString());
      if (!message) return;
      this.onMessage(ws, message);
    });
    ws.on('pong', () => {
      const state = this.clients.get(ws);
      if (state) {
        state.lastSeen = Date.now();
        touchConnection(state.record);
      }
    });
    ws.on('close', (code, reason) => {
      const state = this.clients.get(ws);
      const pending = state?.pendingClose;
      this.dropClient(
        ws,
        pending?.reason ?? 'client',
        pending ?? { code: code === 1005 ? undefined : code, text: reason.toString() || undefined },
      );
    });
    ws.on('error', () => {
      const state = this.clients.get(ws);
      const pending = state?.pendingClose;
      this.dropClient(ws, pending?.reason ?? 'error', pending);
    });
  }

  private dropClient(
    ws: WebSocket,
    reason: ConnectionCloseReason = 'client',
    close: { code?: number; text?: string } = {},
  ): void {
    const state = this.clients.get(ws);
    // close and error can both fire; only the first one owns the teardown.
    if (!state) return;
    state.outbound.close();
    this.attached.delete(ws);
    this.clients.delete(ws);
    recordConnectionEvent(this.log, this.connectionThrottle, state.record, 'closed', {
      reason,
      durationMs: Math.max(0, Date.now() - state.record.connectedAt),
      ...(close.code !== undefined ? { closeCode: close.code } : {}),
      ...(close.text ? { closeReason: close.text } : {}),
    });
    closeConnection(state.record);
    // The last socket of a window gets a short reconnect budget. Another
    // socket of the same window (a duplicated tab) keeps the shells alive.
    if (!this.closing && !this.hasViewSocket(state.owner)) {
      this.scheduleViewTermination(state.owner);
    }
  }

  private tick(): void {
    const now = Date.now();
    for (const [client, state] of this.clients) {
      if (now - state.lastSeen > CLIENT_TIMEOUT_MS) {
        this.dropClient(client, 'timeout');
        try {
          client.terminate();
        } catch {
          /* ignore */
        }
        continue;
      }
      this.send(client, { type: 'ping', t: now });
    }
  }

  private fail(ws: WebSocket, message: string, requestId?: string, code?: TermErrorCode): void {
    this.send(ws, {
      type: 'error',
      message,
      ...(requestId ? { requestId } : {}),
      ...(code ? { code } : {}),
    });
  }

  private onMessage(ws: WebSocket, message: TermClientMsg): void {
    if (this.closing) return;
    const state = this.clients.get(ws);
    const ids = this.attached.get(ws);
    if (!state || !ids) return;
    // Same guard as the chat hub: a record evicted by the connection cap has
    // already had `ws.close()` called, but the close handshake takes time and
    // messages buffered in that window must not spawn a PTY or write input for
    // a device that no longer has a record.
    if (!isLiveConnection(state.record)) return;
    const owner = state.owner;
    const readOnly =
      message.type === 'ping' ||
      message.type === 'pong' ||
      message.type === 'client_state' ||
      message.type === 'terminal_list' ||
      message.type === 'terminal_attach' ||
      message.type === 'terminal_detach';
    if (!readOnly) {
      const denied = writerGateDeniedCode();
      if (denied) {
        const requestId =
          message.type === 'terminal_create' ||
          message.type === 'terminal_input' ||
          message.type === 'terminal_resize' ||
          message.type === 'terminal_terminate' ||
          message.type === 'terminal_restart'
            ? message.terminalId
            : undefined;
        this.fail(
          ws,
          denied === 'api_draining' ? 'API 正在排空' : 'API 暂无写权限',
          requestId,
          denied as unknown as TermErrorCode,
        );
        return;
      }
    }

    switch (message.type) {
      case 'ping':
        this.send(ws, { type: 'pong', t: message.t });
        return;
      case 'pong':
        return;
      case 'client_state':
        setConnectionVisible(state.record, message.visible === true);
        return;
      case 'terminal_list':
        this.send(ws, { type: 'terminal_list', terminals: this.manager.listForView(owner) });
        return;
      case 'terminal_create': {
        if (!ID_PATTERN.test(message.terminalId)) {
          this.fail(ws, '无效的终端 id', message.terminalId, 'terminal_id_invalid');
          return;
        }
        // create-or-attach: a retried create (a reconnect racing its first
        // message) must not surface "terminal already exists" to the same
        // window. Another window asking for the same id gets nothing.
        if (this.manager.get(message.terminalId)) {
          if (!this.manager.owns(message.terminalId, owner)) {
            this.fail(ws, '终端不存在或无权访问', message.terminalId, 'terminal_forbidden');
            return;
          }
          const attached = this.manager.attach(message.terminalId, owner);
          if (!attached) {
            this.fail(ws, '终端不存在或无权访问', message.terminalId, 'terminal_missing');
            return;
          }
          ids.add(message.terminalId);
          this.send(ws, {
            type: 'terminal_attached',
            terminal: attached.info,
            data: attached.data,
          });
          return;
        }
        const cwd = terminalCwd(message.cwd);
        const result = this.manager.create({
          terminalId: message.terminalId,
          cwd,
          cols: message.cols,
          rows: message.rows,
          ...(message.title ? { title: message.title } : {}),
          owner,
        });
        if (!result.ok) {
          this.fail(ws, result.error, message.terminalId, result.code);
          return;
        }
        ids.add(message.terminalId);
        this.sendToView(owner, { type: 'terminal_created', terminal: result.terminal });
        const attached = this.manager.attach(message.terminalId, owner);
        this.send(ws, {
          type: 'terminal_attached',
          terminal: result.terminal,
          data: attached?.data ?? '',
        });
        return;
      }
      case 'terminal_attach': {
        if (!ID_PATTERN.test(message.terminalId)) {
          this.fail(ws, '无效的终端 id', message.terminalId, 'terminal_id_invalid');
          return;
        }
        const attached = this.manager.attach(message.terminalId, owner);
        if (!attached) {
          this.fail(ws, '终端不存在或无权访问', message.terminalId, 'terminal_missing');
          return;
        }
        ids.add(message.terminalId);
        this.send(ws, {
          type: 'terminal_attached',
          terminal: attached.info,
          data: attached.data,
        });
        return;
      }
      case 'terminal_input': {
        if (!ids.has(message.terminalId) || !this.manager.owns(message.terminalId, owner)) {
          this.fail(ws, '请先连接终端', message.terminalId, 'terminal_not_attached');
          return;
        }
        if (typeof message.data !== 'string' || message.data.length > MAX_INPUT) {
          this.fail(ws, '终端输入过大', message.terminalId, 'input_too_large');
          return;
        }
        this.manager.write(message.terminalId, owner, message.data);
        return;
      }
      case 'terminal_resize': {
        // The view fits itself on mount, which can beat the attach response
        // after a reload or a conversation switch. A resize for a terminal
        // this socket has not attached yet is stale, not an error; the client
        // re-fits once attach lands. Check attachment before ownership: a
        // tab whose shell does not exist (or belongs to another window) must
        // stay silent instead of toasting on every switch — only a socket
        // that already holds the terminal can be told it lost it.
        if (!ids.has(message.terminalId)) return;
        if (!this.manager.owns(message.terminalId, owner)) {
          this.fail(ws, '终端不存在或无权访问', message.terminalId, 'terminal_forbidden');
          return;
        }
        this.manager.resize(message.terminalId, owner, message.cols, message.rows);
        return;
      }
      case 'terminal_detach': {
        // Idempotent: a tab that already disappeared is not an error.
        if (!this.manager.get(message.terminalId)) return;
        if (!this.manager.owns(message.terminalId, owner)) {
          this.fail(ws, '终端不存在或无权访问', message.terminalId, 'terminal_forbidden');
          return;
        }
        ids.delete(message.terminalId);
        let stillAttached = false;
        for (const other of this.attached.values()) {
          if (other.has(message.terminalId)) {
            stillAttached = true;
            break;
          }
        }
        if (!stillAttached) this.manager.detach(message.terminalId, owner);
        return;
      }
      case 'terminal_terminate': {
        // The shell is gone, so this socket is no longer attached to it: a
        // later detach must not try to detach a terminal that no longer exists.
        ids.delete(message.terminalId);
        // Closing a tab that already disappeared is success, not a toast.
        if (!this.manager.get(message.terminalId)) return;
        if (!this.manager.owns(message.terminalId, owner)) {
          this.fail(ws, '终端不存在或无权访问', message.terminalId, 'terminal_forbidden');
          return;
        }
        this.manager.terminate(message.terminalId, owner);
        return;
      }
      case 'terminal_restart': {
        const info = this.manager.get(message.terminalId);
        if (!info || !this.manager.owns(message.terminalId, owner)) {
          this.fail(ws, '终端不存在或无权访问', message.terminalId, 'terminal_missing');
          return;
        }
        const result = this.manager.restart(
          message.terminalId,
          owner,
          message.cols,
          message.rows,
          terminalCwd(info.cwd),
        );
        if (!result.ok) {
          this.fail(ws, result.error, message.terminalId, result.code);
          return;
        }
        ids.add(message.terminalId);
        this.sendToView(owner, { type: 'terminal_created', terminal: result.terminal });
        const attached = this.manager.attach(message.terminalId, owner);
        this.send(ws, {
          type: 'terminal_attached',
          terminal: result.terminal,
          data: attached?.data ?? '',
        });
        return;
      }
      default:
        return;
    }
  }
}
