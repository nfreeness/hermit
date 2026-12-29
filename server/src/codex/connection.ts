import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import type { BackgroundTaskInfo } from '@hermit/protocol';
import { markCapabilitiesStale } from '../agent/capabilities.js';
import type { TaskStopOutcome } from '../agent/task-source.js';
import { codexBinaryPath, codexCommand } from './binary.js';
import { CodexClient, CodexRpcError, METHOD_NOT_FOUND } from './driver/client.js';
import { CodexTaskBook, terminalsFromResponse } from './driver/tasks.js';
import { codexHome } from './rollout/io.js';
import { CodedError, errorMessage } from '../coded-error.js';
import { createLogger } from '../logging/index.js';
import { createClaudeSpawner } from '../process/claude-spawn.js';
import { signalTarget } from '../process/tree.js';
import { asObject, asString } from '../json-guards.js';

/**
 * The owner of one `codex app-server` stdio child.
 *
 * A connection is either an execution connection (one session, many turns) or
 * the single shared operations connection (model list, extensions, session
 * actions). It is the only place that spawns, initializes and closes the
 * process; the runner and every one-shot operation borrow it.
 *
 * The process is no longer the unit of a turn. `turn/completed` ends the run;
 * the connection stays warm for the next turn, serves background terminals and
 * is closed only after `idleMs` with no turn, request or live terminal. The
 * idle window matters beyond memory: the runtime keeps a thread loaded (and
 * its writer lock held) until the process exits, so closing the idle process is
 * what lets an external CLI resume the same thread. See
 * `docs/decisions/2026-12-02-codex-resident-connection.md`.
 */

/** How long a connection may sit with no work before its process is closed. */
const CODEX_IDLE_MS = 60_000;

const CLIENT_NAME = 'hermit';
const CLIENT_VERSION = '0.1.0';
const HANDSHAKE_TIMEOUT_MS = 30_000;
const TASK_LIST_TIMEOUT_MS = 3_000;
const TASK_POLL_MS = 2_000;
const TASK_LIST_PAGES = 10;
const CLOSE_GRACE_MS = 500;
const KILL_GRACE_MS = 1_500;
/**
 * `ensure()` may rebuild after a transport loss while the old child is still
 * shutting down. It waits for the real exit instead of starting a second
 * app-server; the kill chain above bounds the wait in practice.
 */
const PROCESS_EXIT_WAIT_MS = 10_000;
const STDERR_TAIL_LIMIT = 1_500;

type CodexConnectionCloseReason = 'closed' | 'crashed' | 'idle' | 'restart' | 'shutdown' | 'interrupted' | 'superseded';

/** Why a subscriber lost its connection. */
export interface CodexConnectionClosedEvent {
  /** `crashed` is an unexpected exit; anything else was asked for. */
  reason: 'closed' | 'crashed';
  /**
   * The close was initiated by Hermit. A run settles as aborted rather than
   * crashed when this is true and it did not abort itself.
   */
  intentional: boolean;
  /** Human-readable cause, already carrying the stderr tail when there is one. */
  detail: string;
  stderrTail: string;
  generation: number;
}

/** The thread-scoped half of a connection: one per active run. */
export interface CodexThreadSink {
  /** Notifications already routed by thread id. */
  onNotification?: (method: string, params: unknown) => void;
  /** Server-initiated requests routed by thread id; the answer goes back over the wire. */
  onRequest?: (method: string, params: unknown) => Promise<unknown> | unknown;
  /** The thread's background terminals changed (level snapshot). */
  onTasks?: (tasks: BackgroundTaskInfo[]) => void;
  /** The connection is gone; called once per subscription. */
  onClosed: (event: CodexConnectionClosedEvent) => void;
}

/** The process behind a connection, injectable so tests need no real CLI. */
interface CodexConnectionChild {
  stdin: Writable;
  stdout: Readable;
  pid?: number;
  /** Last bytes the process wrote to stderr, bounded by the spawner. */
  stderrTail(): string;
  kill(signal?: NodeJS.Signals): void;
}

interface CodexConnectionSpawnExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  stderrTail: string;
}

/**
 * Starts the app-server. `onExit` fires once when the process is gone; the
 * real spawner also registers the child so the process sweep can reap it.
 */
type CodexConnectionSpawner = (cwd: string, onExit: (info: CodexConnectionSpawnExit) => void) => CodexConnectionChild;

interface CodexConnectionOptions {
  /** Log identity: the session id for an execution connection, `ops` otherwise. */
  key: string;
  /** The process's working directory. Threads carry their own cwd; project config follows the thread. */
  cwd: string;
  /** Idle window before the process is closed. `0` keeps it open until close(). */
  idleMs?: number;
  /** Called once the process is gone, after subscribers were notified. */
  onDisposed?: () => void;
  /** Test seam; the default spawns the real CLI. */
  spawn?: CodexConnectionSpawner;
  /** Test seam for the old child's exit wait; defaults to `PROCESS_EXIT_WAIT_MS`. */
  processExitWaitMs?: number;
  /** Test seam for the initialize handshake; defaults to `HANDSHAKE_TIMEOUT_MS`. */
  handshakeTimeoutMs?: number;
}

type ConnectionState = 'idle' | 'starting' | 'ready' | 'closing' | 'closed';

interface ThreadState {
  book: CodexTaskBook;
  timer: NodeJS.Timeout | null;
  inFlight: boolean;
}

/** Remove the credentials a chatty child may have echoed into stderr. */
function redact(text: string): string {
  return text
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, 'sk-[redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{8,}/gi, 'Bearer [redacted]')
    .replace(
      /\b([A-Z0-9_]*(?:API_?KEY|AUTH_TOKEN|ACCESS_TOKEN|SECRET_?KEY|PASSWORD|PASSWD|SECRET)[A-Z0-9_]*=)\S+/gi,
      '$1[redacted]',
    );
}

function stderrDetail(tail: string): string {
  const trimmed = redact(tail).trim();
  if (!trimmed) return '';
  return trimmed.length > STDERR_TAIL_LIMIT ? `…${trimmed.slice(-STDERR_TAIL_LIMIT)}` : trimmed;
}

/** The thread a frame belongs to, by the shapes the runtime actually sends. */
function threadIdOfFrame(params: unknown): string | null {
  const frame = asObject(params);
  if (!frame) return null;
  const direct = asString(frame.threadId);
  if (direct) return direct;
  // `thread/started` carries the thread object; a resume response never
  // reaches this path because responses are matched by request id.
  const thread = asObject(frame.thread);
  const fromThread = asString(thread?.id) ?? asString(thread?.threadId);
  if (fromThread) return fromThread;
  const turn = asObject(frame.turn);
  return asString(turn?.threadId) ?? asString(turn?.turnId) ?? null;
}

function requestThreadId(params: unknown): string | null {
  return asString(asObject(params)?.threadId) ?? null;
}

function responseThreadId(result: unknown): string | null {
  const object = asObject(result);
  const thread = asObject(object?.thread);
  return (
    asString(thread?.id) ?? asString(thread?.threadId) ?? asString(object?.threadId) ?? asString(object?.id) ?? null
  );
}

/**
 * Answers a server request that no run claims. Hanging would stall the
 * runtime's turn, and inventing an approval would grant something nobody
 * asked for, so each method gets the safe "no" it understands.
 */
export function unclaimedServerRequestAnswer(method: string): unknown {
  if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
    return { decision: 'decline' };
  }
  if (method === 'item/tool/requestUserInput') return { answers: {} };
  if (method === 'item/permissions/requestApproval') return { decision: 'decline' };
  if (method === 'mcpServer/elicitation/request') return { action: 'decline' };
  if (method === 'item/tool/call') return { content: [], success: false };
  throw new CodexRpcError(METHOD_NOT_FOUND, `Method not found: ${method}`);
}

/** The default spawner: a real CLI in its own process group, never reaped by us. */
function realSpawner(cwd: string, onExit: (info: CodexConnectionSpawnExit) => void): CodexConnectionChild {
  let stderrTail = () => '';
  const spawner = createClaudeSpawner(
    { runId: `codex-conn-${randomUUID()}`, sessionId: '' },
    {
      onSpawn: ({ stderrTail: read }) => {
        stderrTail = read;
      },
      onExit: (info) => onExit({ code: info.code, signal: info.signal, stderrTail: info.stderrTail }),
    },
    // The app-server is a transport, not a supervisor: shells it started may
    // outlive it, so this connection never signals or reaps the group.
    { killGroup: false, reapOnExit: false },
  );
  const child = spawner({
    command: codexCommand(),
    args: ['app-server'],
    cwd,
    env: process.env,
    signal: new AbortController().signal,
  });
  const pid = (child as unknown as { pid?: number }).pid;
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    ...(pid ? { pid } : {}),
    stderrTail: () => stderrTail(),
    kill: (signal) => {
      try {
        if (pid) signalTarget(pid, signal ?? 'SIGTERM', null);
        else child.kill(signal ?? 'SIGTERM');
      } catch {
        /* the process may already be gone */
      }
    },
  };
}

function fileFingerprint(file: string): string {
  try {
    const stat = statSync(file);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return 'missing';
  }
}

/** The installed binary's identity. A version bump changes mtime or size. */
function binaryFingerprint(): string {
  return `${codexBinaryPath()}:${fileFingerprint(codexBinaryPath())}`;
}

/** The user-level config file the runtime rereads on its own. */
function configPath(): string {
  return path.join(codexHome(), 'config.toml');
}

export class CodexConnection {
  private readonly cwd: string;
  private readonly idleMs: number;
  private readonly processExitWaitMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly onDisposed?: () => void;
  private readonly spawn: CodexConnectionSpawner;
  private log: ReturnType<typeof createLogger>;
  private key: string;

  private state: ConnectionState = 'idle';
  private generation = 0;
  private child: CodexConnectionChild | null = null;
  private client: CodexClient | null = null;
  /** Single in-flight ensure: wait, rebuild and start are shared by callers. */
  private ensuring: Promise<void> | null = null;
  /** The start attempt currently on the wire, if any. */
  private starting: Promise<void> | null = null;
  /** The transport loss was reported; subscribers have settled. */
  private settled = false;
  /** `onDisposed` has run for the current process. */
  private disposed = false;
  /** The process itself is gone, not merely its stdio transport. */
  private processExited = false;
  /** Invalidates callbacks from a process that was replaced by a rebuild. */
  private spawnToken = 0;
  /** `close('restart')` is in flight; the registry entry must survive it. */
  private restartRequested = false;
  /** Server shutdown; no rebuild may start after this. */
  private shutdownRequested = false;
  private closingReason: CodexConnectionCloseReason | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  /** Escalation timers, one chain per process that may outlive its transport. */
  private readonly killTimers = new Set<NodeJS.Timeout>();
  /** Rebuild callers waiting for the previous child's real exit. */
  private exitWaiters: (() => void)[] = [];
  /** The child an escalation chain already targets; duplicate calls are ignored. */
  private killChild: CodexConnectionChild | null = null;
  private fingerprint = '';
  private configFingerprint = '';

  private readonly subscribers = new Map<string, CodexThreadSink>();
  /** Threads this process has actually loaded (thread/start|resume|fork). */
  private readonly loadedThreadIds = new Set<string>();
  /** Listeners for notifications that belong to no thread (inventory changes). */
  private readonly globalNotificationSinks = new Set<(method: string, params: unknown) => void>();
  private readonly activeTurns = new Set<string>();
  private readonly threads = new Map<string, ThreadState>();
  private inFlight = 0;

  constructor(options: CodexConnectionOptions) {
    this.cwd = options.cwd;
    this.idleMs = options.idleMs ?? CODEX_IDLE_MS;
    this.processExitWaitMs = options.processExitWaitMs ?? PROCESS_EXIT_WAIT_MS;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS;
    this.onDisposed = options.onDisposed;
    this.spawn = options.spawn ?? realSpawner;
    this.key = options.key;
    this.log = createLogger({ codexConnection: options.key, backend: 'codex' }, 'run');
    this.configFingerprint = fileFingerprint(configPath());
  }

  get closed(): boolean {
    return this.state === 'closed';
  }

  get ready(): boolean {
    return this.state === 'ready';
  }

  /** A rebuild is in flight; the registry keeps this owner across it. */
  get restarting(): boolean {
    return this.restartRequested;
  }

  get currentGeneration(): number {
    return this.generation;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  /** Threads currently subscribed on this connection. */
  subscribedThreadIds(): string[] {
    return [...this.subscribers.keys()];
  }

  /** Re-key the log identity once the runtime names the session. */
  relabel(key: string): void {
    this.key = key;
    this.log = createLogger({ codexConnection: key, backend: 'codex' }, 'run');
  }

  /** Whether a turn of this connection is in flight. */
  hasActiveTurn(threadId?: string): boolean {
    return threadId ? this.activeTurns.has(threadId) : this.activeTurns.size > 0;
  }

  /** Whether this connection loaded the thread (holds its writer lock). */
  ownsLoadedThread(threadId: string): boolean {
    return this.loadedThreadIds.has(threadId);
  }

  hasRunningTasks(): boolean {
    for (const thread of this.threads.values()) if (thread.book.runningCount() > 0) return true;
    return false;
  }

  canClose(): boolean {
    return this.state === 'ready' && this.activeTurns.size === 0 && this.inFlight === 0 && !this.hasRunningTasks();
  }

  /** Spawn and handshake if needed; concurrent callers share one attempt. */
  ensure(): Promise<void> {
    if (this.ensuring) return this.ensuring;
    const tracked = Promise.resolve()
      .then(() => this.converge())
      .finally(() => {
        this.ensuring = null;
      });
    this.ensuring = tracked;
    return tracked;
  }

  /**
   * Wait for any closing old child, then reuse a ready owner or start one.
   * The loop re-checks state after each wait because a close can land in
   * between; one `ensure` pass shares the same promise with every caller.
   */
  private async converge(): Promise<void> {
    const startedAt = Date.now();
    let waitReason: string | null = null;
    for (;;) {
      if (this.shutdownRequested) {
        this.failEnsure('runtime_start_failed', 'shutdown', 'Codex 连接已随服务关闭', startedAt);
      }
      this.checkConfig();
      if (this.state === 'ready') {
        if (this.fingerprint === binaryFingerprint()) return;
        // A busy connection keeps serving the turn it owns; the next idle
        // check closes it, and the following ensure starts the new binary.
        if (!this.canClose()) return;
        this.restartRequested = true;
        waitReason = 'fingerprint';
        await this.close('restart');
        continue;
      }
      if (this.state === 'starting' && this.starting) {
        try {
          await this.starting;
        } catch (error) {
          this.starting = null;
          this.restartRequested = false;
          this.logEnsureFailed(this.shutdownRequested ? 'shutdown' : 'start_failed', startedAt);
          throw new CodedError('runtime_start_failed', errorMessage(error));
        }
        continue;
      }
      if ((this.state === 'closing' || this.state === 'starting') && this.processExited) {
        // The waiter woke after the real exit; a stale closing/starting label
        // with no live process converges by rebuilding.
        this.state = 'closed';
        continue;
      }
      // The process and its stdio transport are separate. A closed transport
      // settles the runs at once, but the child may still hold the thread's
      // writer lock; starting now would put two app-servers on one session.
      // Wait for the real exit (the kill chain bounds it), then re-check what
      // the wait changed.
      if (this.state === 'closing' || (this.state === 'closed' && this.child !== null && !this.processExited)) {
        this.restartRequested = true;
        this.logEnsureWaiting(waitReason ?? (this.state === 'closing' ? 'closing' : 'process_exit'));
        waitReason = null;
        const exited = await this.waitForExit(this.processExitWaitMs);
        if (this.shutdownRequested) {
          this.failEnsure('runtime_start_failed', 'shutdown', 'Codex 连接已随服务关闭', startedAt);
        }
        if (!exited) {
          this.failEnsure(
            'runtime_start_timeout',
            'wait_timeout',
            '上一个 Codex 进程尚未退出，拒绝启动第二个进程',
            startedAt,
          );
        }
        continue;
      }
      if (this.state === 'idle' || this.state === 'closed') {
        // A same-owner restart is still allowed here: the ops connection has
        // no registry to re-acquire from, and a disposed execution owner is
        // only reachable through a stale reference after its child has really
        // exited.
        this.starting = this.start().finally(() => {
          this.starting = null;
        });
        try {
          await this.starting;
        } catch (error) {
          this.starting = null;
          this.restartRequested = false;
          this.logEnsureFailed(this.shutdownRequested ? 'shutdown' : 'start_failed', startedAt);
          throw new CodedError('runtime_start_failed', errorMessage(error));
        }
        this.starting = null;
        this.restartRequested = false;
        if ((this.state as ConnectionState) === 'ready') return;
        continue;
      }
      this.failEnsure('runtime_start_failed', 'not_ready', 'Codex 连接当前不可用', startedAt);
    }
  }

  private failEnsure(
    code: 'runtime_start_timeout' | 'runtime_start_failed',
    reason: string,
    message: string,
    startedAt: number,
  ): never {
    this.restartRequested = false;
    this.logEnsureFailed(reason, startedAt);
    throw new CodedError(code, message);
  }

  private logEnsureWaiting(reason: string): void {
    this.log.info('connection_ensure_waiting', { connectionKey: this.key, state: this.state, reason });
  }

  private logEnsureFailed(reason: string, startedAt: number): void {
    this.log.warn('connection_ensure_failed', {
      connectionKey: this.key,
      state: this.state,
      waitedMs: Date.now() - startedAt,
      reason,
    });
  }

  /** Resolve true on the next real child exit, false after `timeoutMs`. */
  private waitForExit(timeoutMs: number): Promise<boolean> {
    if (this.processExited) return Promise.resolve(true);
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout;
      const onExit = () => {
        clearTimeout(timer);
        resolve(true);
      };
      this.exitWaiters.push(onExit);
      timer = setTimeout(() => {
        this.exitWaiters = this.exitWaiters.filter((waiter) => waiter !== onExit);
        resolve(false);
      }, timeoutMs);
      timer.unref?.();
    });
  }

  private async start(): Promise<void> {
    this.state = 'starting';
    this.settled = false;
    this.disposed = false;
    this.processExited = false;
    this.closingReason = null;
    this.fingerprint = binaryFingerprint();
    // Every spawn gets its own token. A replaced process may exit long after
    // its successor started; that callback must not settle the new one.
    this.spawnToken += 1;
    const token = this.spawnToken;
    let child: CodexConnectionChild;
    try {
      child = this.spawn(this.cwd, (info) => {
        if (token !== this.spawnToken) return;
        this.processExited = true;
        this.handleExit(info);
      });
    } catch (error) {
      // A synchronous spawn failure never produces an exit callback; without
      // this the connection would stay in `starting` forever.
      const detail = error instanceof Error ? error.message : String(error);
      this.state = 'closed';
      this.restartRequested = false;
      // No child owns this attempt. Leaving an older, already-exited child
      // here would make the next ensure wait for an exit that already fired.
      this.child = null;
      this.processExited = true;
      this.settle({ detail, intentional: false, closeReason: 'crashed', code: null, signal: null, stderrTail: '' });
      this.disposeOnce();
      throw error;
    }
    this.child = child;
    this.client = new CodexClient({
      input: child.stdout,
      output: child.stdin,
      onNotification: (method, params) => this.dispatchNotification(method, params),
      onRequest: (method, params) => this.dispatchServerRequest(method, params),
      onExit: (error) => {
        if (token !== this.spawnToken) return;
        this.handleTransportExit(error);
      },
    });
    try {
      await this.client.request(
        'initialize',
        {
          clientInfo: { name: CLIENT_NAME, version: CLIENT_VERSION },
          // Plan mode and the session methods are experimental; without this
          // opt-in the runtime refuses them instead of doing the work.
          capabilities: { experimentalApi: true },
        },
        this.handshakeTimeoutMs,
      );
      if (this.state !== 'starting') throw new Error('codex connection closed during initialize');
      this.client.notify('initialized');
      this.state = 'ready';
      this.generation += 1;
      this.log.info('connection_ready', { generation: this.generation, pid: this.child.pid, cwd: this.cwd });
      this.scheduleIdle();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.log.warn('connection_start_failed', { error: detail });
      this.state = 'closed';
      // This rebuild is over and failed; let disposal remove the owner once
      // the child is really gone. The child was only just sent SIGTERM, so
      // removing the registry entry now would let a new owner spawn beside it.
      this.restartRequested = false;
      this.client?.dispose(new Error('codex connection failed to initialize'));
      try {
        this.child?.stdin.end();
      } catch {
        /* stdin may already be gone */
      }
      this.child?.kill('SIGTERM');
      this.clearTimers();
      if (!this.processExited) this.scheduleKill('crashed');
      this.settle({ detail, intentional: false, closeReason: 'crashed', code: null, signal: null, stderrTail: '' });
      if (this.processExited) this.disposeOnce();
      throw error;
    }
  }

  /** One JSON-RPC request on the shared connection. */
  async request<T = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
    await this.ensure();
    const client = this.client;
    if (!client || this.state !== 'ready') throw new Error('codex connection is not ready');
    this.inFlight += 1;
    this.clearIdle();
    try {
      const result = await client.request<T>(method, params, timeoutMs);
      if (method === 'thread/start' || method === 'thread/resume' || method === 'thread/fork') {
        const threadId = responseThreadId(result);
        if (threadId) this.loadedThreadIds.add(threadId);
      } else if (method === 'thread/delete') {
        const threadId = requestThreadId(params);
        if (threadId) this.loadedThreadIds.delete(threadId);
      }
      return result;
    } finally {
      this.inFlight -= 1;
      this.scheduleIdle();
    }
  }

  /** Send a notification (no response expected). */
  notify(method: string, params?: unknown): void {
    this.client?.notify(method, params);
  }

  respond(id: unknown, result: unknown): void {
    this.client?.respond(id, result);
  }

  respondError(id: unknown, code: number, message: string, data?: unknown): void {
    this.client?.respondError(id, code, message, data);
  }

  /**
   * Route a thread's notifications, server requests and task snapshots here.
   *
   * A sink may only take over a thread whose turn is not running: subscribing
   * would replace the live run's sink and the runtime would merge the second
   * input into the running turn. `false` means the caller must not start a
   * turn; when no turn is active the newer sink wins and the old one is told it
   * was superseded (it belongs to a finished turn kept only for its terminals).
   */
  subscribe(threadId: string, sink: CodexThreadSink): boolean {
    const previous = this.subscribers.get(threadId);
    if (previous !== sink && this.activeTurns.has(threadId)) return false;
    if (previous && previous !== sink) {
      queueMicrotask(() => {
        previous.onClosed({
          reason: 'closed',
          intentional: true,
          detail: '这个会话的新回合接管了连接',
          stderrTail: '',
          generation: this.generation,
        });
      });
    }
    this.subscribers.set(threadId, sink);
    this.clearIdle();
    return true;
  }

  /** Drop a subscription; with `expected`, only when it is still the owner. */
  unsubscribe(threadId: string, expected?: CodexThreadSink): void {
    if (expected && this.subscribers.get(threadId) !== expected) return;
    this.subscribers.delete(threadId);
    this.stopTaskPolling(threadId);
    this.scheduleIdle();
  }

  /**
   * Listen to global notifications (`skills/changed`, MCP status). They are not
   * routed to a turn sink, and the inventory uses them as invalidation signals.
   * The listener survives a process rebuild because this owner does.
   */
  onGlobalNotification(listener: (method: string, params: unknown) => void): () => void {
    this.globalNotificationSinks.add(listener);
    return () => this.globalNotificationSinks.delete(listener);
  }

  /**
   * Claim the thread's turn slot and its sink in one step.
   *
   * Doing these separately leaves a window where a second run subscribes over
   * the first one's sink before either owns the slot. The runtime would then
   * merge the second input into the first turn. One atomic claim makes the
   * loser fail before it touches the wire; the previous keeper sink (a finished
   * turn that stayed for its terminals) is told it was superseded.
   */
  claimThread(threadId: string, sink: CodexThreadSink): boolean {
    if (this.activeTurns.has(threadId)) return false;
    this.activeTurns.add(threadId);
    const previous = this.subscribers.get(threadId);
    if (previous && previous !== sink) {
      queueMicrotask(() => {
        previous.onClosed({
          reason: 'closed',
          intentional: true,
          detail: '这个会话的新回合接管了连接',
          stderrTail: '',
          generation: this.generation,
        });
      });
    }
    this.subscribers.set(threadId, sink);
    this.clearIdle();
    return true;
  }

  /**
   * Claim the thread's single turn slot. The runtime does not refuse a second
   * `turn/start`; it merges the input into the running turn instead, so the
   * "one turn per thread" rule has to live here.
   */
  startTurn(threadId: string): boolean {
    if (this.activeTurns.has(threadId)) return false;
    this.activeTurns.add(threadId);
    this.clearIdle();
    return true;
  }

  endTurn(threadId: string): void {
    this.activeTurns.delete(threadId);
    this.scheduleIdle();
  }

  /** The thread's last known background terminals. */
  tasks(threadId: string): BackgroundTaskInfo[] {
    return this.threadState(threadId).book.list();
  }

  runningTaskCount(threadId: string): number {
    return this.threadState(threadId).book.runningCount();
  }

  /** Poll the thread's terminals until the subscription or the process ends. */
  startTaskPolling(threadId: string): void {
    const thread = this.threadState(threadId);
    if (thread.timer || this.state !== 'ready') return;
    void this.refreshTasks(threadId);
    thread.timer = setInterval(() => {
      if (this.state !== 'ready' || !this.subscribers.has(threadId)) {
        this.stopTaskPolling(threadId);
        return;
      }
      void this.refreshTasks(threadId);
    }, TASK_POLL_MS);
    thread.timer.unref?.();
  }

  stopTaskPolling(threadId: string): void {
    const thread = this.threads.get(threadId);
    if (!thread?.timer) return;
    clearInterval(thread.timer);
    thread.timer = null;
  }

  /**
   * Read the thread's terminal list. The runtime has no task edge, so the list
   * is the level signal; a changed snapshot goes to the subscriber.
   */
  async refreshTasks(threadId: string): Promise<BackgroundTaskInfo[] | null> {
    const thread = this.threadState(threadId);
    if (this.state !== 'ready' || !this.client) return null;
    if (thread.inFlight) return thread.book.list();
    thread.inFlight = true;
    try {
      const terminals = [];
      let cursor: string | undefined;
      for (let page = 0; page < TASK_LIST_PAGES; page += 1) {
        const response = await this.client.request<Record<string, unknown>>(
          'thread/backgroundTerminals/list',
          { threadId, ...(cursor ? { cursor } : {}) },
          TASK_LIST_TIMEOUT_MS,
        );
        terminals.push(...terminalsFromResponse(response));
        cursor = asString(asObject(response)?.nextCursor);
        if (!cursor) break;
      }
      if (thread.book.reconcile(terminals)) this.publishTasks(threadId);
      return thread.book.list();
    } catch (error) {
      if (error instanceof CodexRpcError && error.code === METHOD_NOT_FOUND) return null;
      this.log.warn('task_list_failed', { threadId, error: error instanceof Error ? error.message : String(error) });
      return null;
    } finally {
      thread.inFlight = false;
      this.scheduleIdle();
    }
  }

  /** A background terminal the subscriber asked to stop. */
  async terminateTask(threadId: string, taskId: string): Promise<TaskStopOutcome> {
    const thread = this.threads.get(threadId);
    if (this.state !== 'ready' || !this.client || !thread) return 'gone';
    const task = thread.book.get(taskId);
    if (!task || task.status !== 'running') return 'gone';
    try {
      const response = await this.client.request<Record<string, unknown>>(
        'thread/backgroundTerminals/terminate',
        { threadId, processId: taskId },
        TASK_LIST_TIMEOUT_MS,
      );
      if (asObject(response)?.terminated === true) {
        if (thread.book.markTerminated(taskId)) this.publishTasks(threadId);
        return 'stopped';
      }
      void this.refreshTasks(threadId);
      return 'gone';
    } catch (error) {
      if (error instanceof CodexRpcError && error.code === METHOD_NOT_FOUND) return 'unsupported';
      if (
        /background terminal|process id|no such process|not found/i.test(error instanceof Error ? error.message : '')
      ) {
        void this.refreshTasks(threadId);
        return 'gone';
      }
      throw error;
    }
  }

  /**
   * Close the process. Subscribers settle through `onClosed`; an intentional
   * close is reported as such so runs end as aborted instead of crashed.
   *
   * The transport and the process are separate: `client.dispose` rejects
   * pending requests and reports the transport loss at once, while the child
   * may still be shutting down. The kill timer is therefore installed
   * unconditionally (unless the process is already gone), and the real exit
   * callback clears it.
   */
  async close(reason: CodexConnectionCloseReason = 'closed'): Promise<void> {
    // Remember this even when the owner is already closed: a rebuild waiter
    // may still be parked on the old child's exit and must not spawn after
    // shutdown.
    if (reason === 'shutdown') this.shutdownRequested = true;
    if (this.state === 'closed' || this.state === 'closing') return;
    if (this.state === 'idle') {
      this.state = 'closed';
      return;
    }
    this.closingReason = reason;
    this.state = 'closing';
    this.clearIdle();
    for (const thread of this.threads.values()) {
      if (thread.timer) clearInterval(thread.timer);
      thread.timer = null;
    }
    this.client?.dispose(new Error(`codex connection closing (${reason})`));
    try {
      this.child?.stdin.end();
    } catch {
      /* stdin may already be gone */
    }
    this.scheduleKill(reason);
  }

  /**
   * The stdio transport is gone. The process usually follows, but not always
   * (a crashed bridge, a child that ignores stdin EOF), so settle the run now
   * and let the kill timer deal with the child. `onDisposed` waits for the real
   * exit so the registry never hands out a process that still holds a writer
   * lock.
   */
  private handleTransportExit(error: Error): void {
    if (this.settled) return;
    const reason = this.closingReason;
    const stderrTail = this.child?.stderrTail() ?? '';
    this.settle({
      detail: reason ? `codex app-server closed (${reason})` : `codex app-server transport closed: ${error.message}`,
      intentional: reason !== null,
      closeReason: reason ?? 'crashed',
      code: null,
      signal: null,
      stderrTail,
      cause: error,
    });
    if (!this.processExited) this.scheduleKill(reason ?? 'crashed');
  }

  /** The real process exit: settle if the transport did not, then dispose. */
  private handleExit(info: CodexConnectionSpawnExit, cause?: Error): void {
    this.processExited = true;
    // Wake rebuilds before disposal: the registry entry survives while
    // `restartRequested` is set, and a waiter re-checks state afterwards.
    for (const waiter of this.exitWaiters.splice(0)) waiter();
    this.clearKill();
    const reason = this.closingReason;
    const stderrTail = stderrDetail(info.stderrTail || (this.child?.stderrTail() ?? ''));
    const closeReason = reason ?? 'crashed';
    this.settle({
      detail: reason
        ? `codex app-server closed (${reason})`
        : `codex app-server exited (code ${info.code ?? 'null'}${info.signal ? `, ${info.signal}` : ''})${
            stderrTail ? `: ${stderrTail}` : ''
          }`,
      intentional: reason !== null,
      closeReason,
      code: info.code,
      signal: info.signal,
      stderrTail,
      ...(cause ? { cause } : {}),
    });
    this.disposeOnce();
  }

  /** Settle subscribers, terminals and state exactly once per process. */
  private settle(input: {
    detail: string;
    intentional: boolean;
    closeReason: CodexConnectionCloseReason;
    code: number | null;
    signal: NodeJS.Signals | null;
    stderrTail: string;
    cause?: Error;
  }): void {
    if (this.settled) return;
    this.settled = true;
    this.state = 'closed';
    this.clearIdle();
    this.loadedThreadIds.clear();
    // Settle every thread's terminals first: the process owned them, so none
    // can still be running once it is gone.
    for (const [threadId, thread] of this.threads) {
      if (thread.timer) clearInterval(thread.timer);
      thread.timer = null;
      if (thread.book.settleAll('stopped')) this.publishTasks(threadId);
    }
    const subscribers = [...this.subscribers.entries()];
    this.subscribers.clear();
    this.activeTurns.clear();
    for (const [, sink] of subscribers) {
      try {
        sink.onClosed({
          reason: input.intentional ? 'closed' : 'crashed',
          intentional: input.intentional,
          detail: input.detail,
          stderrTail: input.stderrTail,
          generation: this.generation,
        });
      } catch (error) {
        this.log.warn('subscriber_close_failed', { error: error instanceof Error ? error.message : String(error) });
      }
    }
    this.log.info('connection_closed', {
      reason: input.closeReason,
      intentional: input.intentional,
      generation: this.generation,
      code: input.code,
      signal: input.signal,
      ...(input.cause ? { error: input.cause.message } : {}),
      stderr: input.stderrTail || undefined,
    });
  }

  private disposeOnce(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.onDisposed?.();
  }

  /** Escalate stdin EOF → SIGTERM → SIGKILL until the real exit clears it. */
  private scheduleKill(reason: CodexConnectionCloseReason): void {
    const child = this.child;
    if (!child || this.processExited || this.killChild === child) return;
    this.killChild = child;
    const first = setTimeout(() => {
      this.killTimers.delete(first);
      if (this.processExited) return;
      this.log.warn('connection_kill', { reason, pid: child.pid, signal: 'SIGTERM' });
      child.kill('SIGTERM');
      const second = setTimeout(() => {
        this.killTimers.delete(second);
        if (this.processExited) return;
        this.log.warn('connection_kill', { reason, pid: child.pid, signal: 'SIGKILL' });
        child.kill('SIGKILL');
        if (this.killChild === child) this.killChild = null;
      }, KILL_GRACE_MS);
      second.unref?.();
      this.killTimers.add(second);
    }, CLOSE_GRACE_MS);
    first.unref?.();
    this.killTimers.add(first);
  }

  private dispatchNotification(method: string, params: unknown): void {
    const threadId = threadIdOfFrame(params);
    if (method === 'thread/started' && threadId) {
      this.loadedThreadIds.add(threadId);
    } else if (method === 'thread/closed' && threadId) {
      this.loadedThreadIds.delete(threadId);
    }
    if (threadId) {
      const sink = this.subscribers.get(threadId);
      if (sink) {
        // Only work we own counts as activity. The runtime also emits global
        // notices (`account/rateLimits/updated`, `thread/status/changed` for
        // threads nobody subscribed to); letting those reset the idle timer
        // would keep an otherwise idle process alive forever.
        this.clearIdle();
        try {
          sink.onNotification?.(method, params);
        } catch (error) {
          this.log.warn('notification_failed', {
            method,
            threadId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        return;
      }
    }
    // Unclaimed notifications go to the modules that own their data. They are
    // not activity: an inventory invalidation must not keep an idle process
    // alive by itself.
    for (const listener of this.globalNotificationSinks) {
      try {
        listener(method, params);
      } catch (error) {
        this.log.warn('global_notification_failed', {
          method,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    // Unclaimed notifications are ignored beyond that: `thread/started` arrives
    // after the `thread/start` response, and global notices have no UI path
    // here yet.
    this.log.debug('notification_unclaimed', { method, threadId: threadId ?? undefined });
  }

  private dispatchServerRequest(method: string, params: unknown): Promise<unknown> | unknown {
    const threadId = threadIdOfFrame(params);
    const sink = threadId ? this.subscribers.get(threadId) : undefined;
    if (sink?.onRequest) {
      try {
        return sink.onRequest(method, params);
      } catch (error) {
        this.log.warn('server_request_failed', {
          method,
          threadId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return unclaimedServerRequestAnswer(method);
  }

  private threadState(threadId: string): ThreadState {
    const existing = this.threads.get(threadId);
    if (existing) return existing;
    const created: ThreadState = { book: new CodexTaskBook(), timer: null, inFlight: false };
    this.threads.set(threadId, created);
    return created;
  }

  private publishTasks(threadId: string): void {
    const sink = this.subscribers.get(threadId);
    if (!sink?.onTasks) return;
    try {
      sink.onTasks(this.threadState(threadId).book.list());
    } catch (error) {
      this.log.warn('tasks_sink_failed', { threadId, error: error instanceof Error ? error.message : String(error) });
    }
  }

  private checkConfig(): void {
    const next = fileFingerprint(configPath());
    if (next === this.configFingerprint) return;
    this.configFingerprint = next;
    // The probe proved the running process rereads config.toml by itself, so
    // there is nothing to restart; the caches derived from it must be re-read.
    markCapabilitiesStale();
    this.log.info('config_reloaded', { file: configPath() });
  }

  private scheduleIdle(): void {
    if (this.state !== 'ready' || this.idleMs <= 0) return;
    this.clearIdle();
    if (!this.canClose()) return;
    if (this.fingerprint !== binaryFingerprint()) {
      // A new binary is installed and nothing is running: rebuild now rather
      // than keep serving stale code for another idle window.
      void this.close('restart');
      return;
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (!this.canClose()) return;
      this.log.info('connection_idle', { idleMs: this.idleMs });
      void this.close('idle');
    }, this.idleMs);
    this.idleTimer.unref?.();
  }

  private clearIdle(): void {
    if (!this.idleTimer) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private clearTimers(): void {
    this.clearIdle();
    this.clearKill();
  }

  private clearKill(): void {
    for (const timer of this.killTimers) clearTimeout(timer);
    this.killTimers.clear();
    this.killChild = null;
  }
}

/* --------------------------- connection registries -------------------------- */

const executionConnections = new Map<string, CodexConnection>();
/**
 * Threads that live inside another session's process without owning a
 * connection of their own. `thread/fork` loads the new thread into the source
 * process and holds its writer lock there, so the fork must reuse that
 * connection for its name, plan and turns.
 */
const threadAliases = new Map<string, CodexConnection>();
let opsConnection: CodexConnection | null = null;

/** The live connection an alias points at, dropping an alias whose owner died. */
function liveAlias(threadId: string): CodexConnection | null {
  const connection = threadAliases.get(threadId);
  if (!connection) return null;
  if (connection.closed && !connection.restarting) {
    threadAliases.delete(threadId);
    return null;
  }
  return connection;
}

/**
 * The execution connection for one session. It is never shared across
 * sessions; callers key it by the session id, or by a temporary run id until
 * `thread/start` names the session.
 *
 * `spawn` is a test seam; production callers leave it out.
 */
export function acquireExecutionConnection(key: string, cwd: string, spawn?: CodexConnectionSpawner): CodexConnection {
  const aliased = liveAlias(key);
  if (aliased) return aliased;
  const existing = executionConnections.get(key);
  if (existing) return existing;
  const connection = new CodexConnection({
    key: `exec:${key}`,
    cwd,
    ...(spawn ? { spawn } : {}),
    onDisposed: () => {
      // A rebuild replaces the process but keeps this owner; the registry entry
      // must survive it. Every other close is final.
      if (connection.restarting) return;
      // The connection may have been re-keyed to its session id after
      // `thread/start`, so remove it by identity, not by the key it started
      // with.
      for (const [registered, candidate] of executionConnections) {
        if (candidate === connection) executionConnections.delete(registered);
      }
      for (const [threadId, candidate] of threadAliases) {
        if (candidate === connection) threadAliases.delete(threadId);
      }
    },
  });
  executionConnections.set(key, connection);
  return connection;
}

/**
 * Point a thread id at the connection that already loaded it. Used after
 * `thread/fork`: the runtime loads the fork into the source process, and a
 * second process would be refused by the writer lock.
 */
export function aliasExecutionConnection(threadId: string, connection: CodexConnection): void {
  if (connection.closed) return;
  threadAliases.set(threadId, connection);
}

/**
 * Move a connection from its temporary run key to the session id the runtime
 * returned. A stale connection still holding that id is closed first: two
 * processes must never hold the same thread's writer lock.
 */
export function adoptExecutionConnection(from: string, to: string, connection: CodexConnection): void {
  if (executionConnections.get(from) === connection) executionConnections.delete(from);
  threadAliases.delete(to);
  const stale = executionConnections.get(to);
  if (stale && stale !== connection) {
    void stale.close('superseded');
  }
  executionConnections.set(to, connection);
  connection.relabel(`exec:${to}`);
}

/** Drop a temporary connection that never became a session. */
export function dropExecutionConnection(key: string, connection: CodexConnection): void {
  if (executionConnections.get(key) === connection) executionConnections.delete(key);
}

/** Every execution connection, for the MCP reload guard and shutdown. */
export function activeExecutionConnections(): CodexConnection[] {
  return [...new Set([...executionConnections.values(), ...threadAliases.values()])];
}

/** Whether any live Hermit connection currently has this thread loaded. */
export function ownsLoadedThread(threadId: string): boolean {
  for (const connection of activeExecutionConnections()) {
    if (!connection.closed && connection.ownsLoadedThread(threadId)) return true;
  }
  if (opsConnection && !opsConnection.closed && opsConnection.ownsLoadedThread(threadId)) return true;
  return false;
}

/**
 * The one shared connection for inventory, settings and session actions.
 * Spawned in the user's home directory because thread-scoped work carries its
 * own cwd; the process's cwd never decides a thread's project layer.
 */
export function codexOpsConnection(spawn?: CodexConnectionSpawner): CodexConnection {
  if (!opsConnection) {
    opsConnection = new CodexConnection({
      key: 'ops',
      cwd: process.env.HOME && process.env.HOME.trim() ? process.env.HOME : process.cwd(),
      ...(spawn ? { spawn } : {}),
    });
  }
  return opsConnection;
}

/** Shutdown: close operations and every execution connection. */
export async function closeCodexConnections(reason: 'shutdown' | 'closed' = 'shutdown'): Promise<void> {
  const connections = new Set<CodexConnection>([...executionConnections.values(), ...threadAliases.values()]);
  if (opsConnection) connections.add(opsConnection);
  executionConnections.clear();
  threadAliases.clear();
  await Promise.allSettled([...connections].map((connection) => connection.close(reason)));
}
