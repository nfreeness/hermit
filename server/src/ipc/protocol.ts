/**
 * Framed JSON messages for the internal IPC channel.
 *
 * Every frame is a 4-byte big-endian unsigned length followed by UTF-8 JSON,
 * capped at 1 MiB. Control traffic stays small; request/response frames carry
 * an `id` so callers can correlate them.
 */
import type net from 'node:net';

export const IPC_MAX_FRAME_BYTES = 1024 * 1024;

export interface IpcRequest {
  type: 'request';
  id: string;
  method: string;
  params?: unknown;
}

export interface IpcResponseOk {
  type: 'response';
  id: string;
  ok: true;
  result?: unknown;
}

export interface IpcResponseError {
  type: 'response';
  id: string;
  ok: false;
  error: { code: string; message?: string };
}

export type IpcResponse = IpcResponseOk | IpcResponseError;

function frameError(code: string, message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

export function encodeFrame(message: unknown): Buffer {
  const JSON_TEXT = JSON.stringify(message);
  if (typeof JSON_TEXT !== 'string' || JSON_TEXT.length === 0) {
    throw frameError('ipc_frame_invalid', '内部消息无法序列化为 JSON');
  }
  const body = Buffer.from(JSON_TEXT, 'utf8');
  if (body.length > IPC_MAX_FRAME_BYTES) {
    throw frameError('ipc_frame_too_large', '内部消息帧超出大小上限');
  }
  const frame = Buffer.allocUnsafe(4 + body.length);
  frame.writeUInt32BE(body.length, 0);
  body.copy(frame, 4);
  return frame;
}

export class FrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): unknown[] {
    if (chunk.length === 0) return [];
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const messages: unknown[] = [];
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32BE(0);
      if (length === 0 || length > IPC_MAX_FRAME_BYTES) {
        this.buffer = Buffer.alloc(0);
        throw frameError('ipc_frame_too_large', '内部消息帧长度无效');
      }
      if (this.buffer.length < 4 + length) break;
      const body = this.buffer.subarray(4, 4 + length);
      this.buffer = this.buffer.subarray(4 + length);
      let parsed: unknown;
      try {
        parsed = JSON.parse(body.toString('utf8'));
      } catch {
        throw frameError('ipc_frame_invalid', '内部消息不是有效 JSON');
      }
      messages.push(parsed);
    }
    return messages;
  }

  reset(): void {
    this.buffer = Buffer.alloc(0);
  }
}

export type IpcMessageHandler = (message: unknown) => void;

/** One framed JSON connection over a socket, with bounded outbound queuing. */
export class IpcConnection {
  private readonly decoder = new FrameDecoder();
  private readonly messageHandlers = new Set<IpcMessageHandler>();
  private readonly closeHandlers = new Set<() => void>();
  private readonly outbound: Buffer[] = [];
  private outgoingBytes = 0;
  private closed = false;
  private closeNotified = false;
  private readonly maxOutboundBytes: number;

  constructor(
    readonly socket: net.Socket,
    options: { maxOutboundBytes?: number } = {},
  ) {
    this.maxOutboundBytes = options.maxOutboundBytes ?? 4 * 1024 * 1024;
    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    socket.on('drain', () => this.flushOutbound());
    socket.on('error', () => this.destroy());
    socket.on('close', () => this.notifyClosed());
    if (socket.destroyed) this.notifyClosed();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  onMessage(handler: IpcMessageHandler): () => void {
    this.messageHandlers.add(handler);
    return () => this.messageHandlers.delete(handler);
  }

  onClose(handler: () => void): () => void {
    if (this.closeNotified) {
      queueMicrotask(handler);
      return () => undefined;
    }
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  send(message: unknown): boolean {
    if (this.closed || this.socket.destroyed) return false;
    let frame: Buffer;
    try {
      frame = encodeFrame(message);
    } catch {
      return false;
    }
    if (this.outbound.length === 0 && this.socket.write(frame)) return true;
    if (this.outgoingBytes + frame.length > this.maxOutboundBytes) {
      this.destroy();
      return false;
    }
    this.outbound.push(frame);
    this.outgoingBytes += frame.length;
    return false;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.socket.end();
    } catch {
      /* ignore */
    }
    const timer = setTimeout(() => this.destroy(), 500);
    timer.unref?.();
  }

  destroy(): void {
    this.closed = true;
    this.outbound.length = 0;
    this.outgoingBytes = 0;
    try {
      this.socket.destroy();
    } catch {
      /* ignore */
    }
    this.notifyClosed();
  }

  private onData(chunk: Buffer): void {
    if (this.closed) return;
    let messages: unknown[];
    try {
      messages = this.decoder.push(chunk);
    } catch {
      this.destroy();
      return;
    }
    for (const message of messages) {
      for (const handler of [...this.messageHandlers]) {
        try {
          handler(message);
        } catch {
          /* a handler failure must not break framing */
        }
      }
    }
  }

  private flushOutbound(): void {
    if (this.closed) return;
    while (this.outbound.length > 0) {
      const frame = this.outbound.shift();
      if (!frame) break;
      this.outgoingBytes -= frame.length;
      if (!this.socket.write(frame)) return;
    }
  }

  private notifyClosed(): void {
    if (this.closeNotified) return;
    this.closeNotified = true;
    this.closed = true;
    this.outbound.length = 0;
    this.outgoingBytes = 0;
    for (const handler of [...this.closeHandlers]) {
      try {
        handler();
      } catch {
        /* ignore */
      }
    }
    this.closeHandlers.clear();
    this.messageHandlers.clear();
  }
}
