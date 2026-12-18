import { execFile } from 'node:child_process';
import { childProcessEnv } from './host-env.js';

/**
 * Bounded async subprocess runner for heavy request-path commands (`rg`,
 * `git`). Commands run off the main thread through `execFile`, at most
 * `concurrency` at a time, with a bounded waiting queue. Callers may pass an
 * AbortSignal tied to the HTTP request; a queued command cancels without
 * spawning, and an active one is terminated.
 */
export interface CommandResult {
  stdout: string;
  stderr: string;
  code: number;
  timedOut: boolean;
}

export class CommandCanceledError extends Error {
  readonly code = 'ERR_COMMAND_CANCELED';
  constructor(message = 'command canceled') {
    super(message);
    this.name = 'CommandCanceledError';
  }
}

export class CommandQueueFullError extends Error {
  readonly code = 'ERR_COMMAND_QUEUE_FULL';
  constructor(message = 'command queue is full') {
    super(message);
    this.name = 'CommandQueueFullError';
  }
}

export function isCommandCanceled(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === 'ERR_COMMAND_CANCELED';
}

export function isCommandQueueFull(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === 'ERR_COMMAND_QUEUE_FULL';
}

export interface CommandRunOptions {
  cwd?: string;
  timeoutMs?: number;
  maxBuffer?: number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

export interface CommandRunnerStats {
  concurrency: number;
  maxQueue: number;
  active: number;
  queued: number;
  runs: number;
  completed: number;
  canceled: number;
  timedOut: number;
  queueRejected: number;
}

interface QueuedCommand {
  command: string;
  args: string[];
  options: CommandRunOptions;
  resolve: (result: CommandResult) => void;
  reject: (error: Error) => void;
  onAbort?: () => void;
}

export class CommandRunner {
  private readonly queue: QueuedCommand[] = [];
  private active = 0;
  private readonly stats = {
    runs: 0,
    completed: 0,
    canceled: 0,
    timedOut: 0,
    queueRejected: 0,
  };

  constructor(
    private readonly concurrency = 2,
    private readonly maxQueue = 32,
  ) {}

  statsSnapshot(): CommandRunnerStats {
    return {
      concurrency: this.concurrency,
      maxQueue: this.maxQueue,
      active: this.active,
      queued: this.queue.length,
      ...this.stats,
    };
  }

  run(command: string, args: string[], options: CommandRunOptions = {}): Promise<CommandResult> {
    if (options.signal?.aborted) {
      return Promise.reject(new CommandCanceledError());
    }
    if (this.active < this.concurrency && this.queue.length === 0) {
      return this.start(command, args, options);
    }
    if (this.queue.length >= this.maxQueue) {
      this.stats.queueRejected += 1;
      return Promise.reject(new CommandQueueFullError());
    }
    return new Promise<CommandResult>((resolve, reject) => {
      const entry: QueuedCommand = { command, args, options, resolve, reject };
      if (options.signal) {
        entry.onAbort = () => {
          const index = this.queue.indexOf(entry);
          if (index >= 0) {
            this.queue.splice(index, 1);
            this.stats.canceled += 1;
            reject(new CommandCanceledError());
          }
        };
        options.signal.addEventListener('abort', entry.onAbort, { once: true });
      }
      this.queue.push(entry);
    });
  }

  private start(command: string, args: string[], options: CommandRunOptions): Promise<CommandResult> {
    this.active += 1;
    this.stats.runs += 1;
    return new Promise<CommandResult>((resolve, reject) => {
      let settled = false;
      const signal = options.signal;
      const finish = (result: CommandResult, error?: Error) => {
        if (settled) return;
        settled = true;
        if (signal) signal.removeEventListener('abort', onAbort);
        this.active -= 1;
        this.stats.completed += 1;
        if (result.timedOut) this.stats.timedOut += 1;
        if (error && isCommandCanceled(error)) this.stats.canceled += 1;
        this.drain();
        if (error) reject(error);
        else resolve(result);
      };
      const onAbort = () => {
        finish({ stdout: '', stderr: '', code: 1, timedOut: false }, new CommandCanceledError());
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      try {
        execFile(
          command,
          args,
          {
            cwd: options.cwd,
            timeout: options.timeoutMs ?? 15_000,
            maxBuffer: options.maxBuffer ?? 4 * 1024 * 1024,
            encoding: 'utf8',
            env: options.env ?? childProcessEnv(),
            signal: options.signal,
          },
          (error, stdout, stderr) => {
            if (settled) return;
            if (signal?.aborted) {
              finish({ stdout: '', stderr: '', code: 1, timedOut: false }, new CommandCanceledError());
              return;
            }
            let code = 0;
            let timedOut = false;
            if (error) {
              const rawCode = (error as { code?: unknown; killed?: unknown }).code;
              // execFile reports spawn failures (for example a missing rg) with
              // a string errno. Keep those distinct from exit code 1, which
              // callers treat as "command ran and matched nothing", so they can
              // take their fallback path instead of accepting empty stdout.
              code = typeof rawCode === 'number' ? rawCode : 127;
              timedOut = (error as { killed?: unknown }).killed === true && code !== 0;
            }
            finish({ stdout: stdout ?? '', stderr: stderr ?? '', code, timedOut });
          },
        );
      } catch (error) {
        finish(
          { stdout: '', stderr: '', code: 1, timedOut: false },
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    });
  }

  private drain(): void {
    while (this.active < this.concurrency && this.queue.length > 0) {
      const next = this.queue.shift()!;
      if (next.onAbort && next.options.signal) {
        next.options.signal.removeEventListener('abort', next.onAbort);
      }
      if (next.options.signal?.aborted) {
        this.stats.canceled += 1;
        next.reject(new CommandCanceledError());
        continue;
      }
      void this.start(next.command, next.args, next.options).then(next.resolve, next.reject);
    }
  }
}

const configured = Number(process.env.HERMIT_COMMAND_CONCURRENCY);
export const COMMAND_CONCURRENCY =
  Number.isFinite(configured) && configured > 0 ? Math.max(1, Math.min(8, Math.floor(configured))) : 2;
const configuredQueue = Number(process.env.HERMIT_COMMAND_QUEUE_LIMIT);
export const COMMAND_QUEUE_LIMIT =
  Number.isFinite(configuredQueue) && configuredQueue > 0 ? Math.max(1, Math.floor(configuredQueue)) : 32;

/** Shared bounded runner for git requests. */
export const gitCommandRunner = new CommandRunner(COMMAND_CONCURRENCY, COMMAND_QUEUE_LIMIT);
/** Shared bounded runner for file-search `rg` commands. */
export const fileSearchCommandRunner = new CommandRunner(COMMAND_CONCURRENCY, COMMAND_QUEUE_LIMIT);
