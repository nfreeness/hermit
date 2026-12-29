import path from 'node:path';
import * as pty from 'node-pty';
import type { IPty } from 'node-pty';
import type { TermErrorCode, TerminalInfo } from '@hermit/protocol';
import { childProcessEnv } from '../process/host-env.js';
import { add, removeById } from '../process/registry.js';
import { host, reapGroup, reapProcess } from '../process/tree.js';
import { createLogger } from '../logging/index.js';
import { OutputRing, TERMINAL_RING_BYTES, type OutputRingStats } from './output-ring.js';

const IDLE_KILL_MS = 30 * 60 * 1000;
const TERM_GRACE_MS = 1500;
const EXIT_GRACE_MS = 500;

/**
 * A shell belongs to the window that opened it. The device id is the auth
 * boundary; the view id is the window identity. Both are compared as-is, so a
 * missing device id is a value (`null`), not "any device".
 */
export interface TerminalOwner {
  deviceId: string | null;
  viewId: string;
}

/**
 * Shells outlive the conversation being viewed, the way tabs do in a terminal
 * app: a window that has opened the panel in a few conversations holds one
 * shell for each of them. The bound is therefore per window, not per
 * conversation, and must be high enough that browsing conversations does not
 * start failing creates.
 */
export const MAX_TERMINALS_PER_VIEW = 24;
const MAX_TERMINALS_TOTAL = 64;

interface TerminalEntry {
  info: TerminalInfo;
  term: IPty;
  ring: OutputRing;
  owner: TerminalOwner;
  idleTimer?: NodeJS.Timeout;
  /** Registry id; removing by pid could delete a successor's record. */
  regId: string;
  /** Epoch ms at spawn, used to reject a recycled pgid during reaping. */
  startedAt: number;
  /** PTY reads paused by gateway backpressure. */
  paused: boolean;
}

export interface TerminalManagerStats {
  terminals: number;
  running: number;
  paused: number;
  ringBytes: number;
  ringLimitPerTerminal: number;
  rings: OutputRingStats[];
}

export interface TrackedTerminal {
  pid: number;
  pgid: number;
  startedAt: number;
}

interface TerminalManagerEvents {
  onData: (terminalId: string, data: string) => void;
  onExit: (terminalId: string, exitCode: number | null, signal: number | null, owner: TerminalOwner) => void;
  onRemove: (terminalId: string, owner: TerminalOwner) => void;
}

type TerminalCreateResult = { ok: true; terminal: TerminalInfo } | { ok: false; error: string; code?: TermErrorCode };

function sameOwner(left: TerminalOwner, right: TerminalOwner): boolean {
  return (left.deviceId ?? null) === (right.deviceId ?? null) && left.viewId === right.viewId;
}

function clampSize(value: unknown, fallback: number): number {
  const number = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.min(500, Math.max(2, number));
}

// A terminal opened inside Hermit should not inherit the host editor's
// session identity; otherwise shells and pagers try to talk to VS Code,
// iTerm, Kitty, WezTerm, tmux, etc.
const HOST_ENV_RE = /^(VSCODE_|TERM_PROGRAM|TERM_SESSION_ID|ITERM_|KITTY_|WEZTERM_|TMUX|STY$)/;

// A packaged app launched from Finder inherits launchd's bare environment,
// which has no locale. Under the C locale tools treat UTF-8 as single bytes:
// pagers escape CJK bytes and wrap mid-character, and line editors misplace
// the cursor. Keep a UTF-8 locale chosen by the user; otherwise give the shell
// one so CJK output and input stay intact.
const FALLBACK_LOCALE = 'en_US.UTF-8';
const UTF8_LOCALE_RE = /utf-?8/i;

export function buildEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  // A shell opened here belongs to the user, not to whatever session started
  // the server. childProcessEnv also keeps Hermit's own launch directory out.
  for (const [key, value] of Object.entries(childProcessEnv(process.env))) {
    if (HOST_ENV_RE.test(key)) continue;
    env[key] = value;
  }
  // POSIX locale precedence: LC_ALL > LC_CTYPE > LANG.
  const locale = env.LC_ALL || env.LC_CTYPE || env.LANG || '';
  if (!UTF8_LOCALE_RE.test(locale)) {
    delete env.LC_ALL;
    delete env.LC_CTYPE;
    env.LANG = FALLBACK_LOCALE;
  }
  env.TERM = 'xterm-256color';
  env.COLORTERM = 'truecolor';
  return env;
}

export class TerminalManager {
  private terminals = new Map<string, TerminalEntry>();
  private events: TerminalManagerEvents;
  private closing = false;

  constructor(events: TerminalManagerEvents) {
    this.events = events;
  }

  list(): TerminalInfo[] {
    return [...this.terminals.values()].map((entry) => entry.info);
  }

  listForView(owner: TerminalOwner): TerminalInfo[] {
    return [...this.terminals.values()].filter((entry) => sameOwner(entry.owner, owner)).map((entry) => entry.info);
  }

  get(terminalId: string): TerminalInfo | null {
    return this.terminals.get(terminalId)?.info ?? null;
  }

  owns(terminalId: string, owner: TerminalOwner): boolean {
    const entry = this.terminals.get(terminalId);
    return entry !== undefined && sameOwner(entry.owner, owner);
  }

  /** Aggregate ring/pause diagnostics for perf snapshots; no session data. */
  stats(): TerminalManagerStats {
    const entries = [...this.terminals.values()];
    return {
      terminals: entries.length,
      running: entries.filter((entry) => entry.info.running).length,
      paused: entries.filter((entry) => entry.paused).length,
      ringBytes: entries.reduce((sum, entry) => sum + entry.ring.byteLength, 0),
      ringLimitPerTerminal: TERMINAL_RING_BYTES,
      rings: entries.map((entry) => entry.ring.stats()),
    };
  }

  /** Pause PTY reads for one terminal (gateway outbound backpressure). */
  pauseOutput(terminalId: string): boolean {
    const entry = this.terminals.get(terminalId);
    if (!entry || entry.paused) return false;
    entry.paused = true;
    try {
      entry.term.pause();
    } catch {
      /* a PTY that already exited has nothing to pause */
    }
    return true;
  }

  /** Resume PTY reads after backpressure cleared. */
  resumeOutput(terminalId: string): boolean {
    const entry = this.terminals.get(terminalId);
    if (!entry || !entry.paused) return false;
    entry.paused = false;
    try {
      entry.term.resume();
    } catch {
      /* a PTY that already exited has nothing to resume */
    }
    return true;
  }

  create(input: {
    terminalId: string;
    cwd: string;
    cols: number;
    rows: number;
    title?: string;
    owner: TerminalOwner;
  }): TerminalCreateResult {
    if (this.closing) {
      return { ok: false, error: '服务正在关闭，无法新建终端', code: 'terminal_server_closing' };
    }
    if (this.terminals.has(input.terminalId)) {
      return { ok: false, error: '终端已存在', code: 'terminal_exists' };
    }
    const owner: TerminalOwner = {
      deviceId: input.owner.deviceId ?? null,
      viewId: input.owner.viewId,
    };
    // A shell that already exited still occupies an entry until it is closed
    // or the idle timer reaps it. Counting only running shells keeps a handful
    // of dead tabs from blocking every new one.
    let runningForView = 0;
    for (const entry of this.terminals.values()) {
      if (entry.info.running && sameOwner(entry.owner, owner)) runningForView += 1;
    }
    if (runningForView >= MAX_TERMINALS_PER_VIEW) {
      return {
        ok: false,
        error: '该窗口的终端数量已达上限',
        code: 'terminal_limit_window',
      };
    }
    if (this.terminals.size >= MAX_TERMINALS_TOTAL) {
      return { ok: false, error: '终端数量已达上限', code: 'terminal_limit' };
    }
    const cols = clampSize(input.cols, 80);
    const rows = clampSize(input.rows, 24);
    const shell = host.defaultShell();
    const log = createLogger({ terminalId: input.terminalId }, 'terminal');
    let term: IPty;
    try {
      term = pty.spawn(shell.file, shell.args, {
        name: 'xterm-256color',
        cols,
        rows,
        cwd: input.cwd,
        env: buildEnv(),
      });
    } catch (error) {
      log.warn('terminal_start_failed', {
        cwd: input.cwd,
        shell: shell.file,
        error: error instanceof Error ? error.message : String(error),
      });
      return {
        ok: false,
        error: error instanceof Error ? error.message : '终端启动失败',
        code: 'terminal_start_failed',
      };
    }

    const info: TerminalInfo = {
      terminalId: input.terminalId,
      cwd: input.cwd,
      // Empty lets the interface supply its localized tab title.
      title: input.title || path.basename(input.cwd) || '',
      cols,
      rows,
      running: true,
      createdAt: new Date().toISOString(),
    };
    const startedAt = Date.now();
    const regId = `terminal:${input.terminalId}:${term.pid}`;
    const entry: TerminalEntry = {
      info,
      term,
      ring: new OutputRing(TERMINAL_RING_BYTES),
      owner,
      idleTimer: undefined,
      regId,
      startedAt,
      paused: false,
    };
    this.terminals.set(input.terminalId, entry);
    add({
      id: regId,
      kind: 'terminal',
      pid: term.pid,
      pgid: term.pid,
      terminalId: input.terminalId,
      command: shell.file,
      startedAt: new Date(startedAt).toISOString(),
    });
    log.info('terminal_started', { pid: term.pid, cwd: input.cwd, shell: shell.file, deviceId: owner.deviceId });

    term.onData((data) => {
      const current = this.terminals.get(input.terminalId);
      if (!current || current.term !== term) return;
      current.ring.append(data);
      this.events.onData(input.terminalId, data);
    });

    term.onExit(({ exitCode, signal }) => {
      const current = this.terminals.get(input.terminalId);
      if (!current || current.term !== term) {
        // terminate/restart already removed the entry and owns the reaping.
        return;
      }
      current.info.running = false;
      log.info('terminal_exited', { pid: term.pid, exitCode, signal: signal ?? null });
      this.events.onExit(input.terminalId, exitCode, signal ?? null, current.owner);
      this.scheduleIdle(input.terminalId);
      // A clean shell exit can leave same-group background jobs behind; the
      // PTY's SIGHUP covers the foreground job, this covers the rest. Keep the
      // breadcrumb if the group could not be confirmed gone, so the next boot
      // retries instead of leaking it.
      void reapGroup(term.pid, { graceMs: EXIT_GRACE_MS, startedAt })
        .then((settled) => {
          if (settled) removeById(regId);
        })
        .catch(() => {});
    });

    this.scheduleIdle(input.terminalId);
    return { ok: true, terminal: info };
  }

  attach(terminalId: string, owner: TerminalOwner): { info: TerminalInfo; data: string } | null {
    const entry = this.terminals.get(terminalId);
    if (!entry || !sameOwner(entry.owner, owner)) return null;
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
    return { info: entry.info, data: entry.ring.toString() };
  }

  detach(terminalId: string, owner: TerminalOwner): boolean {
    const entry = this.terminals.get(terminalId);
    if (!entry || !sameOwner(entry.owner, owner)) return false;
    this.scheduleIdle(terminalId);
    return true;
  }

  write(terminalId: string, owner: TerminalOwner, data: string): boolean {
    const entry = this.terminals.get(terminalId);
    if (!entry || !sameOwner(entry.owner, owner) || !entry.info.running) return false;
    try {
      entry.term.write(data);
      return true;
    } catch {
      return false;
    }
  }

  resize(terminalId: string, owner: TerminalOwner, cols: number, rows: number): boolean {
    const entry = this.terminals.get(terminalId);
    if (!entry || !sameOwner(entry.owner, owner) || !entry.info.running) return false;
    const width = clampSize(cols, entry.info.cols);
    const height = clampSize(rows, entry.info.rows);
    try {
      entry.term.resize(width, height);
      entry.info.cols = width;
      entry.info.rows = height;
      return true;
    } catch {
      return false;
    }
  }

  /** Owner-checked terminate. Internal reapers use `terminateUnchecked`. */
  terminate(terminalId: string, owner: TerminalOwner): boolean {
    const entry = this.terminals.get(terminalId);
    if (!entry || !sameOwner(entry.owner, owner)) return false;
    return this.terminateUnchecked(terminalId);
  }

  /**
   * Kill every shell this key opened. Another view may be attached to the same
   * tab; it loses it too, because the shell itself is what was revoked.
   */
  terminateByDevice(deviceId: string): string[] {
    const ids = [...this.terminals.values()]
      .filter((entry) => entry.owner.deviceId === deviceId)
      .map((entry) => entry.info.terminalId);
    for (const terminalId of ids) this.terminateUnchecked(terminalId);
    return ids;
  }

  /** Kill every shell this window owns; the gateway calls it when the view's
   *  reconnect grace expires. */
  terminateByView(owner: TerminalOwner): string[] {
    const ids = [...this.terminals.values()]
      .filter((entry) => sameOwner(entry.owner, owner))
      .map((entry) => entry.info.terminalId);
    for (const terminalId of ids) this.terminateUnchecked(terminalId);
    return ids;
  }

  restart(terminalId: string, owner: TerminalOwner, cols: number, rows: number, cwd?: string): TerminalCreateResult {
    const entry = this.terminals.get(terminalId);
    if (!entry || !sameOwner(entry.owner, owner)) {
      return { ok: false, error: '终端不存在或无权访问', code: 'terminal_missing' };
    }
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    this.terminals.delete(terminalId);
    // Signal the old tree first, then create the replacement. The old reaper
    // only removes its own registry id, so it cannot touch the new record.
    void this.reapEntry(entry);
    const nextCwd = cwd ?? entry.info.cwd;
    return this.create({
      terminalId,
      cwd: nextCwd,
      cols,
      rows,
      // A restart that fell back to another directory should not keep the old
      // project's tab title; let create() derive it from the new cwd.
      ...(nextCwd === entry.info.cwd ? { title: entry.info.title } : {}),
      // The replacement belongs to whoever opened the original.
      owner: entry.owner,
    });
  }

  /** In-memory terminals for the shutdown deadline; call before shutdown(). */
  processes(): TrackedTerminal[] {
    return [...this.terminals.values()].map((entry) => ({
      pid: entry.term.pid,
      pgid: entry.term.pid,
      startedAt: entry.startedAt,
    }));
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    const entries = [...this.terminals.values()];
    this.terminals.clear();
    for (const entry of entries) {
      if (entry.idleTimer) clearTimeout(entry.idleTimer);
    }
    await Promise.all(entries.map((entry) => this.reapEntry(entry)));
  }

  private terminateUnchecked(terminalId: string): boolean {
    const entry = this.terminals.get(terminalId);
    if (!entry) return false;
    this.terminals.delete(terminalId);
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    // The map and the UI update synchronously; the reaper runs behind them.
    // The entry is gone, so a late onRemove can never touch a successor.
    this.events.onRemove(terminalId, entry.owner);
    void this.reapEntry(entry);
    return true;
  }

  /**
   * Snapshot first, then signal: a terminal's foreground job has its own pgid,
   * so killing the shell before the snapshot reparents the job and loses it.
   */
  private async reapEntry(entry: TerminalEntry): Promise<void> {
    let settled = false;
    try {
      settled = await reapProcess(entry.term.pid, entry.term.pid, {
        graceMs: TERM_GRACE_MS,
        startedAt: entry.startedAt,
      });
    } catch {
      /* best effort */
    }
    try {
      entry.term.kill();
    } catch {
      /* already gone */
    }
    // A group we could not confirm dead keeps its breadcrumb: the next boot's
    // sweep has the start time and can retry without risking a recycled pid.
    if (settled) {
      try {
        removeById(entry.regId);
      } catch {
        /* the registry is best effort on the way out */
      }
    }
  }

  private scheduleIdle(terminalId: string): void {
    const entry = this.terminals.get(terminalId);
    if (!entry) return;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      if (this.terminals.get(terminalId) !== entry) return;
      this.terminateUnchecked(terminalId);
    }, IDLE_KILL_MS);
    entry.idleTimer.unref?.();
  }
}
