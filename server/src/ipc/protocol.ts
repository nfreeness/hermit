/**
 * Framed messages for the internal IPC channel.
 *
 * JSON frames keep the original wire format: a 4-byte big-endian unsigned
 * length followed by UTF-8 JSON, capped at 1 MiB. Control traffic stays small;
 * request/response frames carry an `id` so callers can correlate them.
 *
 * Binary stream frames (P2c terminal relay, added without changing JSON
 * frames) set the high bit of the 4-byte length word:
 *   length word = 0x80000000 | bodyLength
 *   body        = 4-byte BE header length | UTF-8 JSON header | raw payload
 * The header is `{ streamId, seq, meta? }`. Old JSON-only peers fail closed on
 * the high bit (length > 1 MiB) instead of misparsing; binary frames are only
 * sent after capability negotiation by the caller.
 */
import type net from 'node:net';

export const IPC_MAX_FRAME_BYTES = 1024 * 1024;
export const IPC_BINARY_FRAME_FLAG = 0x80000000;
export const IPC_MAX_BINARY_HEADER_BYTES = 64 * 1024;
const IPC_LENGTH_MASK = 0x7fffffff;

export interface IpcJsonFrame {
  frameKind: 'json';
  message: unknown;
}

export interface IpcBinaryFrame {
  frameKind: 'binary';
  streamId: string;
  seq: number;
  meta: Record<string, unknown>;
  payload: Buffer;
}

export type IpcFrame = IpcJsonFrame | IpcBinaryFrame;

export interface IpcBinaryFrameInput {
  streamId: string;
  seq: number;
  meta?: Record<string, unknown>;
  payload: Buffer | Uint8Array;
}

export function isIpcBinaryFrame(value: unknown): value is IpcBinaryFrame {
  return isPlainRecord(value) && value.frameKind === 'binary' && Buffer.isBuffer(value.payload);
}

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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Narrow a decoded frame to a request (id + method present). */
export function isIpcRequest(raw: unknown): raw is IpcRequest {
  return (
    isPlainRecord(raw) &&
    raw.type === 'request' &&
    typeof raw.id === 'string' &&
    raw.id.length > 0 &&
    raw.id.length <= 128 &&
    typeof raw.method === 'string' &&
    raw.method.length > 0 &&
    raw.method.length <= 128
  );
}

/** Narrow a decoded frame to a correlated response. */
export function isIpcResponse(raw: unknown): raw is IpcResponse {
  if (!isPlainRecord(raw) || raw.type !== 'response' || typeof raw.id !== 'string' || raw.id.length === 0) {
    return false;
  }
  if (raw.ok === true) return true;
  if (raw.ok !== false) return false;
  const error = raw.error;
  return isPlainRecord(error) && typeof error.code === 'string' && error.code.length > 0;
}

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

/** Encode a binary stream frame (see module comment for the wire layout). */
export function encodeBinaryFrame(input: IpcBinaryFrameInput): Buffer {
  if (typeof input.streamId !== 'string' || input.streamId.length === 0 || input.streamId.length > 128) {
    throw frameError('ipc_frame_invalid', '二进制流帧缺少合法 streamId');
  }
  if (!Number.isSafeInteger(input.seq) || input.seq < 0) {
    throw frameError('ipc_frame_invalid', '二进制流帧 seq 不是非负整数');
  }
  if (!Buffer.isBuffer(input.payload) && !(input.payload instanceof Uint8Array)) {
    throw frameError('ipc_frame_invalid', '二进制流帧缺少 payload');
  }
  if (input.meta !== undefined && !isPlainRecord(input.meta)) {
    throw frameError('ipc_frame_invalid', '二进制流帧 meta 不是对象');
  }
  let headerText: string;
  try {
    headerText = JSON.stringify({
      streamId: input.streamId,
      seq: input.seq,
      ...(input.meta ? { meta: input.meta } : {}),
    });
  } catch {
    throw frameError('ipc_frame_invalid', '二进制流帧头无法序列化');
  }
  const header = Buffer.from(headerText, 'utf8');
  if (header.length > IPC_MAX_BINARY_HEADER_BYTES) {
    throw frameError('ipc_frame_too_large', '二进制流帧头超出大小上限');
  }
  const payload = Buffer.isBuffer(input.payload) ? input.payload : Buffer.from(input.payload);
  const bodyLength = 4 + header.length + payload.length;
  if (bodyLength > IPC_MAX_FRAME_BYTES) {
    throw frameError('ipc_frame_too_large', '二进制流帧超出大小上限');
  }
  const frame = Buffer.allocUnsafe(4 + bodyLength);
  frame.writeUInt32BE((IPC_BINARY_FRAME_FLAG | bodyLength) >>> 0, 0);
  frame.writeUInt32BE(header.length, 4);
  header.copy(frame, 8);
  payload.copy(frame, 8 + header.length);
  return frame;
}

export class FrameDecoder {
  private buffer: Buffer = Buffer.alloc(0);

  /**
   * Backward-compatible API: JSON frames are returned as their decoded raw
   * message; binary frames are returned as `IpcBinaryFrame` objects.
   */
  push(chunk: Buffer): unknown[] {
    return this.pull(chunk).map((frame) => (frame.frameKind === 'json' ? frame.message : frame));
  }

  /** Decode frames with an explicit `frameKind: 'json' | 'binary'` discriminator. */
  pull(chunk: Buffer): IpcFrame[] {
    if (chunk.length === 0) return [];
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const frames: IpcFrame[] = [];
    while (this.buffer.length >= 4) {
      const word = this.buffer.readUInt32BE(0);
      const binary = (word & IPC_BINARY_FRAME_FLAG) !== 0;
      const length = word & IPC_LENGTH_MASK;
      if (length === 0 || length > IPC_MAX_FRAME_BYTES) {
        this.buffer = Buffer.alloc(0);
        throw frameError('ipc_frame_too_large', '内部消息帧长度无效');
      }
      if (this.buffer.length < 4 + length) break;
      const body = this.buffer.subarray(4, 4 + length);
      this.buffer = this.buffer.subarray(4 + length);
      if (binary) {
        if (body.length < 4) {
          this.buffer = Buffer.alloc(0);
          throw frameError('ipc_frame_invalid', '二进制流帧头长度缺失');
        }
        const headerLength = body.readUInt32BE(0);
        if (headerLength === 0 || headerLength > IPC_MAX_BINARY_HEADER_BYTES || 4 + headerLength > body.length) {
          this.buffer = Buffer.alloc(0);
          throw frameError('ipc_frame_invalid', '二进制流帧头长度无效');
        }
        let header: unknown;
        try {
          header = JSON.parse(body.subarray(4, 4 + headerLength).toString('utf8'));
        } catch {
          this.buffer = Buffer.alloc(0);
          throw frameError('ipc_frame_invalid', '二进制流帧头不是有效 JSON');
        }
        if (
          !isPlainRecord(header) ||
          typeof header.streamId !== 'string' ||
          header.streamId.length === 0 ||
          header.streamId.length > 128 ||
          !Number.isSafeInteger(header.seq) ||
          (header.seq as number) < 0 ||
          (header.meta !== undefined && !isPlainRecord(header.meta))
        ) {
          this.buffer = Buffer.alloc(0);
          throw frameError('ipc_frame_invalid', '二进制流帧头字段无效');
        }
        frames.push({
          frameKind: 'binary',
          streamId: header.streamId,
          seq: header.seq as number,
          meta: (header.meta as Record<string, unknown> | undefined) ?? {},
          payload: Buffer.from(body.subarray(4 + headerLength)),
        });
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(body.toString('utf8'));
      } catch {
        this.buffer = Buffer.alloc(0);
        throw frameError('ipc_frame_invalid', '内部消息不是有效 JSON');
      }
      frames.push({ frameKind: 'json', message: parsed });
    }
    return frames;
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
  private writeBlocked = false;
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
    return this.enqueueFrame(frame);
  }

  /** Queue a binary stream frame on the same connection. */
  sendBinary(input: IpcBinaryFrameInput): boolean {
    if (this.closed || this.socket.destroyed) return false;
    let frame: Buffer;
    try {
      frame = encodeBinaryFrame(input);
    } catch {
      return false;
    }
    return this.enqueueFrame(frame);
  }

  private enqueueFrame(frame: Buffer): boolean {
    if (!this.writeBlocked && this.outbound.length === 0) {
      if (this.socket.write(frame)) return true;
      // The frame was handed to the socket and is buffered there; enqueueing it
      // too would send it twice when `drain` fires. Only later frames wait.
      this.writeBlocked = true;
      return false;
    }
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
    this.writeBlocked = false;
    while (this.outbound.length > 0) {
      const frame = this.outbound.shift();
      if (!frame) break;
      this.outgoingBytes -= frame.length;
      if (!this.socket.write(frame)) {
        this.writeBlocked = true;
        return;
      }
    }
  }

  private notifyClosed(): void {
    if (this.closeNotified) return;
    this.closeNotified = true;
    this.closed = true;
    this.outbound.length = 0;
    this.outgoingBytes = 0;
    this.writeBlocked = false;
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

/** Reply to a request `id`; returns false when the frame could not be queued. */
export function sendIpcResult(connection: IpcConnection, id: string, result?: unknown): boolean {
  const response: IpcResponseOk =
    result === undefined ? { type: 'response', id, ok: true } : { type: 'response', id, ok: true, result };
  return connection.send(response);
}

/** Reply to a request `id` with a stable error code. */
export function sendIpcError(connection: IpcConnection, id: string, code: string, message?: string): boolean {
  const response: IpcResponseError = {
    type: 'response',
    id,
    ok: false,
    error: message ? { code, message } : { code },
  };
  return connection.send(response);
}
