import type { Readable, Writable } from 'node:stream';

/**
 * A line-delimited JSON-RPC peer over the child process's stdio.
 *
 * One app-server process serves one session across its turns, so there is no
 * reconnect path here: when the process goes away every pending request is
 * rejected and the connection owner settles the session's turn. Messages are
 * newline-delimited JSON; the CLI does not frame them any other way.
 */

/** An error the peer returned, or a protocol error we raise on its behalf. */
export class CodexRpcError extends Error {
  readonly code: number;
  readonly data: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'CodexRpcError';
    this.code = code;
    this.data = data;
  }
}

/**
 * A request got no answer within its deadline. It is deliberately not a
 * `CodexRpcError`: no runtime rejection exists, so a timed-out `turn/start`
 * stays unconfirmed and keeps its existing crash classification.
 */
export class CodexRequestTimeoutError extends Error {
  readonly method: string;
  readonly timeoutMs: number;

  constructor(method: string, timeoutMs: number, message = `codex ${method} timed out after ${timeoutMs}ms`) {
    super(message);
    this.name = 'CodexRequestTimeoutError';
    this.method = method;
    this.timeoutMs = timeoutMs;
  }
}

export const METHOD_NOT_FOUND = -32601;
/**
 * The app-server reports a request variant it does not know as an invalid
 * request with `unknown variant ...`, not as JSON-RPC `METHOD_NOT_FOUND`.
 */
export const INVALID_REQUEST = -32600;
const INTERNAL_ERROR = -32603;

type CodexRequestHandler = (method: string, params: unknown) => Promise<unknown> | unknown;
type CodexNotificationHandler = (method: string, params: unknown) => void;

interface CodexClientOptions {
  /** The child's stdout. */
  input: Readable;
  /** The child's stdin. */
  output: Writable;
  /** Notifications (messages without an id). */
  onNotification?: CodexNotificationHandler;
  /**
   * Server-initated requests. The returned value becomes the JSON-RPC result;
   * a thrown `CodexRpcError` carries its code back to the CLI. Throwing
   * anything else is reported as an internal error.
   */
  onRequest?: CodexRequestHandler;
  /**
   * Called once when the transport can no longer be used. Pending requests are
   * already rejected when this runs.
   */
  onExit?: (reason: Error) => void;
  /** Applied to requests that do not pass their own timeout. */
  defaultTimeoutMs?: number;
}

interface PendingRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout | null;
}

const DEFAULT_TIMEOUT_MS = 30_000;
/** A partial line larger than this is treated as a broken stream, not a message. */
const MAX_BUFFER_BYTES = 16 * 1024 * 1024;

function requestIdKey(id: unknown): number | null {
  if (typeof id === 'number' && Number.isFinite(id)) return id;
  if (typeof id === 'string' && id.trim() !== '') {
    const parsed = Number(id);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export class CodexClient {
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly onNotification?: CodexNotificationHandler;
  private readonly requestHandler?: CodexRequestHandler;
  private readonly onExit?: (reason: Error) => void;
  private readonly defaultTimeoutMs: number;

  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private buffer = '';
  private disposed = false;

  constructor(options: CodexClientOptions) {
    this.input = options.input;
    this.output = options.output;
    this.onNotification = options.onNotification;
    this.requestHandler = options.onRequest;
    this.onExit = options.onExit;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;

    this.input.setEncoding('utf8');
    this.input.on('data', (chunk: string) => this.consume(chunk));
    // `end` is the normal EOF; `close` also fires after an error. Both mean no
    // further response can arrive.
    this.input.on('end', () => this.dispose(new Error('codex app-server closed its output')));
    this.input.on('close', () => this.dispose(new Error('codex app-server closed its output')));
    this.input.on('error', (error: Error) => this.dispose(error));
    // A write after the child died raises EPIPE; pending requests are already
    // rejected by dispose, so the stream error itself needs a listener only to
    // keep Node from treating it as unhandled.
    this.output.on('error', () => {});
  }

  get closed(): boolean {
    return this.disposed;
  }

  /** Send a request and wait for its response. */
  request<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
    if (this.disposed) return Promise.reject(new Error('codex client is closed'));
    const id = this.nextId++;
    const timeout = timeoutMs ?? this.defaultTimeoutMs;
    return new Promise<T>((resolve, reject) => {
      const timer =
        timeout > 0
          ? setTimeout(() => {
              if (!this.pending.delete(id)) return;
              reject(new CodexRequestTimeoutError(method, timeout));
            }, timeout)
          : null;
      timer?.unref?.();
      this.pending.set(id, {
        method,
        resolve: (value) => resolve(value as T),
        reject,
        timer,
      });
      if (!this.write({ id, method, ...(params === undefined ? {} : { params }) })) {
        this.pending.delete(id);
        if (timer) clearTimeout(timer);
        reject(new Error(`codex ${method} could not be sent`));
      }
    });
  }

  /** Send a notification (no id, no response). */
  notify(method: string, params?: unknown): void {
    this.write({ method, ...(params === undefined ? {} : { params }) });
  }

  /**
   * Answer a server-initiated request. The client keeps request ids raw so the
   * runner can hold an approval open until the user decides.
   */
  respond(id: unknown, result: unknown): void {
    this.write({ id, result: result ?? null });
  }

  respondError(id: unknown, code: number, message: string, data?: unknown): void {
    this.write({ id, error: { code, message, ...(data === undefined ? {} : { data }) } });
  }

  /** Reject every pending request and stop accepting new ones. */
  dispose(reason?: Error): void {
    if (this.disposed) return;
    this.disposed = true;
    const error = reason ?? new Error('codex client closed');
    for (const [id] of this.pending) this.settle(id, error);
    try {
      this.onExit?.(error);
    } catch {
      /* an exit observer must not change how the stream ends */
    }
  }

  private settle(id: number, error?: Error): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    if (error) entry.reject(error);
    else entry.resolve(undefined);
  }

  private write(message: Record<string, unknown>): boolean {
    if (this.disposed) return false;
    try {
      return this.output.write(`${JSON.stringify(message)}\n`);
    } catch {
      return false;
    }
  }

  private consume(chunk: string): void {
    this.buffer += chunk;
    if (this.buffer.length > MAX_BUFFER_BYTES) {
      this.buffer = '';
      this.dispose(new Error('codex app-server produced an oversized message'));
      return;
    }
    let newline = this.buffer.indexOf('\n');
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line) this.handleLine(line);
      newline = this.buffer.indexOf('\n');
    }
  }

  private handleLine(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      // The protocol has no room for diagnostics on stdout; a line that is not
      // JSON is not a message we can answer, so it is ignored.
      return;
    }
    if (!message || typeof message !== 'object') return;
    const frame = message as Record<string, unknown>;
    const method = typeof frame.method === 'string' ? frame.method : null;
    const hasId = frame.id !== undefined && frame.id !== null;

    if (method && hasId) {
      void this.handleRequest(frame.id, method, frame.params);
      return;
    }
    if (method) {
      try {
        this.onNotification?.(method, frame.params);
      } catch {
        /* a notification observer must not break the stream */
      }
      return;
    }
    if (hasId) this.handleResponse(frame);
  }

  private handleResponse(frame: Record<string, unknown>): void {
    const id = requestIdKey(frame.id);
    if (id === null) return;
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    const error = frame.error;
    if (error && typeof error === 'object') {
      const detail = error as Record<string, unknown>;
      const code = typeof detail.code === 'number' ? detail.code : INTERNAL_ERROR;
      const message = typeof detail.message === 'string' ? detail.message : `codex ${entry.method} failed`;
      entry.reject(new CodexRpcError(code, message, detail.data));
      return;
    }
    entry.resolve(frame.result);
  }

  private async handleRequest(id: unknown, method: string, params: unknown): Promise<void> {
    if (this.disposed) return;
    const handler = this.requestHandler;
    if (!handler) {
      this.respondError(id, METHOD_NOT_FOUND, `Method not found: ${method}`);
      return;
    }
    try {
      const result = await handler(method, params);
      this.respond(id, result);
    } catch (error) {
      if (error instanceof CodexRpcError) {
        this.respondError(id, error.code, error.message, error.data);
      } else {
        this.respondError(id, INTERNAL_ERROR, error instanceof Error ? error.message : String(error));
      }
    }
  }
}
