import { spawn, type ChildProcess } from 'node:child_process';
import type { SpawnOptions, SpawnedProcess } from '@anthropic-ai/claude-agent-sdk';
import { childProcessEnv, isHostSessionEnv, launchWasInsideHostSession } from './host-env.js';
import { add, removeById } from './registry.js';
import { reapGroup, signalTarget } from './tree.js';

/**
 * Spawns the Claude Code CLI as a process-group leader and registers it.
 *
 * The SDK only knows about its direct child; Claude Code's own MCP servers and
 * Bash tool children are not in its reach. Giving each run its own group means
 * `kill(-pgid)` takes the whole tree down, including anything that outlived the
 * leader.
 */

interface SpawnMeta {
  runId: string;
  sessionId: string;
}

const STDERR_LIMIT = 8 * 1024;
const KILL_GRACE_MS = 1500;

/** Diagnostics: how the CLI process this run spawned ended. */
interface SpawnExitInfo {
  pid: number;
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Last bytes the CLI wrote to stderr, bounded by STDERR_LIMIT. */
  stderrTail: string;
}

interface SpawnObserver {
  /** The process is up; `stderrTail` reads what it has written so far. */
  onSpawn?: (info: { pid: number; stderrTail: () => string }) => void;
  onExit?: (info: SpawnExitInfo) => void;
}

/**
 * How much of the process tree belongs to the run.
 *
 * A Claude Code run owns everything it starts, so an abort or an exit takes
 * the whole group down. The Codex app-server is only a transport: shell
 * commands it launched are meant to outlive the turn, so that run signals the
 * app-server alone and leaves its group alone.
 */
interface SpawnPolicy {
  /** Route `child.kill()` through the process group. Default true. */
  killGroup?: boolean;
  /** SIGTERM/SIGKILL the group when the run aborts or the child exits. Default true. */
  reapOnExit?: boolean;
}

/** The identity the SDK adds for the CLI it is about to start. */
function isSdkIdentity(key: string, value: string): boolean {
  return key.startsWith('CLAUDE_AGENT_SDK_') || (key === 'CLAUDE_CODE_ENTRYPOINT' && value === 'sdk-ts');
}

/**
 * The desktop app runs the server with ELECTRON_RUN_AS_NODE set. Children must
 * not inherit it. Neither may they inherit a host session's namespace when the
 * server itself was started inside one — bootstrap already cleaned
 * `process.env`, but the SDK composes the child environment from it and this is
 * the last place that can tell the two apart.
 */
export function sanitizeEnv(env: Record<string, string | undefined> | undefined): Record<string, string> {
  const source = env ?? process.env;
  const clean = childProcessEnv(source);
  if (launchWasInsideHostSession()) {
    for (const [key, value] of Object.entries(source)) {
      if (typeof value === 'string' && isHostSessionEnv(key) && isSdkIdentity(key, value)) clean[key] = value;
    }
  }
  return clean;
}

/** Drain stderr so a chatty child cannot fill the pipe and block on writes. */
function consumeStderr(child: ChildProcess): () => string {
  let tail = '';
  child.stderr?.on('data', (chunk: Buffer | string) => {
    tail += String(chunk);
    if (tail.length > STDERR_LIMIT) tail = tail.slice(-STDERR_LIMIT);
  });
  child.stderr?.resume();
  return () => tail;
}

/** Route kill() through the platform target rules, falling back to the direct child handle. */
function wrapTargetKill(child: ChildProcess, pid: number, pgid: number | null): void {
  const original = child.kill.bind(child);
  child.kill = ((signal?: NodeJS.Signals | number) => {
    const sig = signal ?? 'SIGTERM';
    if (signalTarget(pid, sig, pgid)) return true;
    try {
      return original(sig as NodeJS.Signals);
    } catch {
      return false;
    }
  }) as ChildProcess['kill'];
}

export function createClaudeSpawner(meta: SpawnMeta, observer: SpawnObserver = {}, policy: SpawnPolicy = {}) {
  const killGroup = policy.killGroup !== false;
  const reapOnExit = policy.reapOnExit !== false;
  return (options: SpawnOptions): SpawnedProcess => {
    const child = spawn(options.command, options.args, {
      cwd: options.cwd,
      env: sanitizeEnv(options.env),
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const pid = child.pid;
    // A failed spawn (missing cwd or executable) is reported as an `error`
    // event after spawn() returns, and Node raises an unhandled one as an
    // uncaught exception that exits the server. Listen before the pid check
    // can throw, so a project whose folder was deleted cannot kill the app.
    let recordId: string | null = null;
    child.once('error', () => {
      if (recordId) removeById(recordId);
    });
    if (!pid) throw new Error('claude spawn failed');

    recordId = `claude:${meta.runId}:${pid}`;
    const startedAt = new Date().toISOString();

    add({
      id: recordId,
      kind: 'claude',
      pid,
      pgid: pid,
      runId: meta.runId,
      sessionId: meta.sessionId,
      command: `${options.command} ${options.args.join(' ')}`.slice(0, 240),
      startedAt,
    });

    const stderrTail = consumeStderr(child);
    // Group leaders (`pgid === pid`) go through `-pgid` on POSIX; non-group
    // transports and Windows only ever signal the positive pid.
    wrapTargetKill(child, pid, killGroup ? pid : null);
    if (observer.onSpawn) {
      try {
        observer.onSpawn({ pid, stderrTail });
      } catch {
        /* diagnostics must not affect spawning */
      }
    }

    // Reaping is asynchronous so a group that ignores SIGTERM cannot block the
    // event loop, but SIGTERM is still sent synchronously inside reapGroup
    // before its first await. The breadcrumb lives until the group is confirmed
    // gone (or proven not ours); a failed `ps` keeps it for the next sweep.
    let reaping: Promise<void> | null = null;
    const reap = (): Promise<void> => {
      reaping ??= reapGroup(pid, {
        graceMs: KILL_GRACE_MS,
        startedAt: Date.parse(startedAt),
      })
        .then((settled) => {
          if (settled) removeById(recordId);
        })
        .catch(() => {});
      return reaping;
    };

    // The SDK aborts this signal only after stdin EOF and its graceful-exit
    // window, so the CLI has had its chance to shut down on its own. A run
    // that does not own its group only signals the process it started.
    const terminateSelf = (): void => {
      if (child.exitCode !== null) return;
      try {
        child.kill('SIGTERM');
      } catch {
        /* already gone */
      }
    };
    const onAbort = (): void => {
      if (child.exitCode !== null) return;
      if (reapOnExit) void reap();
      else terminateSelf();
    };
    if (options.signal.aborted) {
      onAbort();
    } else {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    if (reapOnExit) {
      // Even a clean exit can leave MCP/tool children behind. The leader is
      // gone so it cannot be used to find them, but its group id still can.
      child.once('exit', () => void reap());
    } else {
      // The child's own background children are not ours to kill, so there is
      // no group to wait for: remove the breadcrumb as soon as the process we
      // spawned is gone, and leave the group members running.
      child.once('exit', () => removeById(recordId));
    }
    // `exit` is the reliable end signal here: a tool child that inherited
    // stdout can hold `close` back for as long as it lives. The tail is what
    // the CLI itself wrote before it went away. The observer must never throw
    // into the reap path.
    if (observer.onExit) {
      child.once('exit', (code, signal) => {
        try {
          observer.onExit?.({ pid, code, signal, stderrTail: stderrTail() });
        } catch {
          /* diagnostics must not affect reaping */
        }
      });
    }

    return child;
  };
}
