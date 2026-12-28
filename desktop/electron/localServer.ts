import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import path from 'node:path';
import {
  HERMIT_HOME,
  INSTANCE_FILE,
  INSTANCE_LOCK_FILE,
  LOG_DIR,
  LOG_FILE,
  PORT,
  PROCESSES_FILE,
  TOKEN_FILE,
  stageServerDir,
} from './paths.js';
import { MAX_RESTART_ATTEMPTS, STABLE_AFTER_MS, restartDelay } from './restartPolicy.js';
import { tr } from './locale.js';
import { directStageLayout, ensureRuntime, type RuntimeLayout } from './runtime.js';
import {
  clearStaleInstanceLock,
  isHermitServerCommand,
  processIdentityOf,
  recordedProcessStatus,
  type RecordedOwner,
} from './processIdentity.js';

type ProbeResult = 'hermit' | 'unauthorized' | 'foreign' | 'down' | 'shuttingDown';

/**
 * `/api/health` carries this header while the server drains. Mirrors
 * `SHUTDOWN_HEADER` in `server/src/state/instance.ts` (the desktop package
 * cannot import server sources at runtime).
 */
const SHUTDOWN_HEADER = 'X-Hermit-Shutting-Down';

interface InstanceFile {
  app: string;
  pid: number;
  port: number;
  buildId?: string;
  /** Legacy field: process start time recorded just after spawn. */
  startedAt?: string;
  /** `ps -o lstart=` of the server process, when recorded. */
  processStart?: string;
}

interface ProcessRecord {
  kind: 'claude' | 'terminal';
  pid: number;
  pgid: number;
  /** ISO time the server recorded when it started the process. */
  startedAt?: string;
}

export interface ServerHealth {
  pid?: number;
  activeRuns: number;
  activeTasks: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A child killed by a signal keeps `exitCode === null`; check both fields. */
function childRunning(child: ChildProcess | null): boolean {
  return !!child && child.exitCode === null && child.signalCode === null;
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return null;
  }
}

function readInstance(): InstanceFile | null {
  const value = readJson<InstanceFile>(INSTANCE_FILE);
  if (!value || value.app !== 'hermit' || typeof value.pid !== 'number') return null;
  return value;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Epoch milliseconds the process started, from `ps -o etime=`. */
function startedAtOf(pid: number): number {
  try {
    const etime = execFileSync('ps', ['-p', String(pid), '-o', 'etime='], {
      encoding: 'utf8',
      timeout: 1500,
    }).trim();
    const match = etime.match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
    if (!match) return Number.NaN;
    const [, days, hours, minutes, seconds] = match;
    const age = (Number(days) || 0) * 86_400 + (Number(hours) || 0) * 3_600 + Number(minutes) * 60 + Number(seconds);
    return Date.now() - age * 1_000;
  } catch {
    return Number.NaN;
  }
}

function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      /* already gone */
    }
  }
}

function killPid(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    /* already gone */
  }
}

/**
 * Whether `pid` is still running the Hermit server we recorded.
 *
 * `server.json` outlives a crash, and macOS recycles pids — a blind SIGKILL of
 * the recorded number can take down an unrelated process group. The command
 * line rule matches the server's `isHermitServerCommand` (absolute/packaged
 * `server/src/index.ts`, or a relative `src/index.ts` run through a tsx
 * loader such as `pnpm start/dev`).
 *
 * Returns `null` when `ps` cannot tell (the pid is gone or `ps` failed): the
 * caller must not signal on `null`.
 */
export function isHermitServer(pid: number): boolean | null {
  const identity = processIdentityOf(pid);
  if (!identity) return null;
  return isHermitServerCommand(identity.command);
}

/** Whether the recorded `server.json` claim still names the live Hermit process. */
function instanceClaimStatus(instance: InstanceFile): ReturnType<typeof recordedProcessStatus> {
  return recordedProcessStatus(instance, { requireHermitCommand: true });
}

function descendantsOf(pid: number): number[] {
  try {
    const output = execFileSync('ps', ['-A', '-o', 'pid=,ppid='], {
      encoding: 'utf8',
      timeout: 1500,
    });
    const children = new Map<number, number[]>();
    for (const line of output.split('\n')) {
      const [child, parent] = line.trim().split(/\s+/).map(Number);
      if (!child || !parent) continue;
      const list = children.get(parent) ?? [];
      list.push(child);
      children.set(parent, list);
    }
    const found: number[] = [];
    const pending = [pid];
    while (pending.length > 0) {
      for (const child of children.get(pending.pop() as number) ?? []) {
        found.push(child);
        pending.push(child);
      }
    }
    return found;
  } catch {
    return [];
  }
}

async function waitDead(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await sleep(100);
  }
  return !isAlive(pid);
}

function describePortOccupant(): string {
  try {
    return execFileSync('lsof', ['-nP', `-iTCP:${PORT}`, '-sTCP:LISTEN'], {
      encoding: 'utf8',
      timeout: 2000,
    }).trim();
  } catch {
    return tr('start.portInfoFailed', { port: PORT });
  }
}

export interface ServerRecoveryHandlers {
  /**
   * The server answered again after an unexpected exit. A page that was
   * already loaded reconnects on its own; the shell only has to reload a
   * window whose last load failed.
   */
  onRestarted?: () => void;
  /** Every attempt failed; supervision stopped and the shell must speak up. */
  onGaveUp?: (error: Error, attempts: number) => void;
  /**
   * Asked before each attempt. The shell answers false while it is quitting,
   * so a restart cannot race the quit handshake.
   */
  canRestart?: () => boolean;
}

export interface LocalServerOptions {
  /** Dev shell: the server is run by `pnpm dev`, never touched by the app. */
  dev: boolean;
  /** PATH resolved from the login shell, for homebrew/nvm binaries. */
  envPath: string;
  buildId: string;
  recovery?: ServerRecoveryHandlers;
}

export class LocalServer {
  mode: 'adopted' | 'spawned' | 'external' = 'spawned';
  private pid: number | null = null;
  private child: ChildProcess | null = null;
  private readonly options: LocalServerOptions;
  private adoptedBuildId: string | null = null;
  /** Identity of the server we adopted, re-checked before `stop()` kills it. */
  private adoptedRecord: RecordedOwner | null = null;
  /** Set once `start()` confirmed the child we spawned actually answers. */
  private supervised = false;
  /** Set while `stop()` is killing the child on purpose. */
  private stopping = false;
  private restartTimer: NodeJS.Timeout | null = null;
  private stableTimer: NodeJS.Timeout | null = null;
  /** Consecutive restarts since the server last stayed up. */
  private attempts = 0;
  /**
   * Bumped by `stop()`. A start that was already awaiting a probe, a drain or
   * the health check re-checks it before spawning, so a quit cannot be
   * overtaken by a detached server nobody supervises.
   */
  private generation = 0;
  /** Single-flight start: a second caller joins the one in progress. */
  private starting: Promise<'adopted' | 'spawned' | 'external'> | null = null;
  /** A restart that was due while the shell was quitting. */
  private pendingRestart = false;
  /** Liveness poll for a server we adopted instead of spawning. */
  private adoptedWatch: NodeJS.Timeout | null = null;

  constructor(options: LocalServerOptions) {
    this.options = options;
  }

  get external(): boolean {
    return this.mode === 'external';
  }

  /** Build id of the server in use, when it reported one. */
  get serverBuildId(): string | null {
    return this.adoptedBuildId;
  }

  private tryReadToken(): string | null {
    try {
      const value = readFileSync(TOKEN_FILE, 'utf8').trim();
      return value || null;
    } catch {
      return null;
    }
  }

  private async probe(port = PORT): Promise<ProbeResult> {
    const token = this.tryReadToken();
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        signal: AbortSignal.timeout(1000),
      });
      if (response.status === 401 || response.status === 403) return 'unauthorized';
      if (response.headers.get(SHUTDOWN_HEADER) === '1') return 'shuttingDown';
      if (!response.ok) return 'foreign';
      const body = (await response.json()) as { app?: string };
      return body?.app === 'hermit' ? 'hermit' : 'foreign';
    } catch {
      return 'down';
    }
  }

  async start(): Promise<'adopted' | 'spawned' | 'external'> {
    if (this.starting) return this.starting;
    // A second call while our own child is up must not fall through to the
    // probe, which would "adopt" that child and stop trusting its exit event.
    if (this.mode === 'spawned' && this.supervised && childRunning(this.child)) {
      return 'spawned';
    }
    this.starting = this.runStart().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private assertCurrent(generation: number): void {
    if (generation !== this.generation) throw new Error('server start cancelled');
  }

  private async runStart(): Promise<'adopted' | 'spawned' | 'external'> {
    if (this.options.dev) {
      this.mode = 'external';
      return 'external';
    }

    const generation = this.generation;
    const instance = readInstance();
    if (instance && isAlive(instance.pid)) {
      const claim = instanceClaimStatus(instance);
      if (claim === 'stale') {
        // The recorded pid was recycled or belongs to something that is not
        // this Hermit instance: never probe/adopt/kill it; treat the claim as
        // stale and clear only a lock whose own identity is also stale.
        console.warn(`[server] server.json 记录的 pid=${instance.pid} 与进程身份不符，按陈旧声明清理`);
        try {
          unlinkSync(INSTANCE_FILE);
        } catch {
          /* already gone */
        }
        clearStaleInstanceLock(INSTANCE_LOCK_FILE);
      } else {
        const result = await this.probe(instance.port || PORT);
        this.assertCurrent(generation);
        if (result === 'hermit') {
          this.pid = instance.pid;
          this.adoptedBuildId = instance.buildId ?? null;
          this.adoptedRecord = {
            pid: instance.pid,
            ...(instance.startedAt ? { startedAt: instance.startedAt } : {}),
            ...(instance.processStart ? { processStart: instance.processStart } : {}),
          };
          this.mode = 'adopted';
          this.startAdoptedWatch();
          return 'adopted';
        }
        if (result === 'unauthorized') {
          throw new Error(tr('start.tokenMismatch', { pid: instance.pid }));
        }
        if (result === 'foreign') {
          throw new Error(
            tr('start.foreignOnRecordedPort', {
              port: instance.port || PORT,
              detail: describePortOccupant(),
            }),
          );
        }
        if (result === 'shuttingDown') {
          // A previous instance is draining its runs. Wait for it instead of
          // adopting a dying server or sweeping the children it is still
          // finishing; the port probe below then finds it down.
          await waitDead(instance.pid, 8000);
        } else if (claim === 'live') {
          // Alive but not answering: a wedged instance whose recorded start
          // identity still matches. Take the group down, re-checking identity
          // before escalating so a recycled pid is never killed.
          killGroup(instance.pid, 'SIGTERM');
          if (!(await waitDead(instance.pid, 3000)) && instanceClaimStatus(instance) === 'live') {
            killGroup(instance.pid, 'SIGKILL');
          }
          await waitDead(instance.pid, 2000);
        } else {
          // `ps` cannot identify the live pid: never signal or clear an owner
          // we cannot disprove; the spawned server's own guard decides.
          console.warn(`[server] 无法核对 server.json 记录的 pid=${instance.pid} 的进程身份，保守不终止`);
        }
        this.assertCurrent(generation);
      }
    }

    let portResult = await this.probe();
    this.assertCurrent(generation);
    if (portResult === 'shuttingDown') {
      // `server.json` may already be gone while the port still belongs to a
      // draining instance; give it the same deadline, then look again.
      await this.waitShutdown(8000);
      this.assertCurrent(generation);
      portResult = await this.probe();
    }
    if (portResult === 'hermit' || portResult === 'unauthorized' || portResult === 'shuttingDown') {
      throw new Error(tr('start.portHermit', { port: PORT }));
    }
    if (portResult === 'foreign') {
      throw new Error(tr('start.portForeign', { port: PORT, detail: describePortOccupant() }));
    }

    this.assertCurrent(generation);
    this.spawnServer();
    const child = this.child;
    try {
      await this.waitReady(10_000, generation);
    } catch (error) {
      // A child that never answered must not outlive this failed start: the
      // supervisor would either adopt it or race it on the next attempt.
      await this.discardSpawned();
      throw error;
    }
    this.assertCurrent(generation);
    // The port answering is not enough: another Hermit (a stale copy, an
    // adopted server) can hold it while our child exits on the collision.
    if (!child || this.child !== child || !childRunning(child)) {
      await this.discardSpawned();
      throw new Error(tr('start.exited'));
    }
    const health = await this.health();
    this.assertCurrent(generation);
    if (!health || (health.pid !== undefined && health.pid !== this.pid)) {
      await this.discardSpawned();
      throw new Error(tr('start.wrongInstance'));
    }
    this.mode = 'spawned';
    this.supervised = true;
    this.armStableTimer();
    return 'spawned';
  }

  private spawnServer(): void {
    mkdirSync(LOG_DIR, { recursive: true });
    rotateLog();

    const stage = stageServerDir();
    const sourceEntry = path.join(stage, 'src', 'index.ts');
    if (!existsSync(sourceEntry)) {
      throw new Error(tr('start.serverMissing', { stage }));
    }

    // Packaged builds run the server from a copy under the state directory so
    // replacing the app bundle never removes files the running server may
    // still load. An explicit stage override stays in place for dev/acceptance.
    let layout: RuntimeLayout;
    try {
      layout = process.env.HERMIT_DESKTOP_STAGE_DIR
        ? directStageLayout(stage, this.options.buildId)
        : ensureRuntime({
            stageRoot: path.dirname(stage),
            home: HERMIT_HOME,
            buildId: this.options.buildId,
          });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.note(`server runtime unavailable: ${detail}`);
      throw new Error(tr('start.runtimeUnavailable', { detail }));
    }
    this.note(`server runtime ready build=${layout.buildKey} path=${layout.buildDir}`);
    const entry = layout.entry;
    const cwd = layout.serverDir;

    const env: NodeJS.ProcessEnv = { ...process.env };
    // The shell that launched the app may carry experiments; the formal
    // instance gets its own, explicit configuration.
    //
    // `HERMIT_ALLOWED_SOURCES` is deliberately not scrubbed: it is how a user
    // opts into LAN access, the settings page points at it, and the app has no
    // UI for it. A stale export only widens the allow-list to networks the
    // person who exported it chose; every request still needs a key.
    for (const key of [
      'HERMIT_TOKEN',
      'HERMIT_STATE_DIR',
      'HERMIT_CONFIG_FILE',
      'HERMIT_ALLOWED_ORIGINS',
      'HERMIT_HTTPS_ORIGIN',
      // Remote access is an explicit setting of the packaged app: a stale
      // export in the launching shell must not turn it on behind the user's
      // back.
      'HERMIT_REMOTE',
      'HERMIT_OWNER',
      'HERMIT_BUILD_ID',
      'HERMIT_KEEP_AWAKE',
      'HERMIT_LOG_FILE',
      // The shell reads HERMIT_LOG_LEVEL for its own log; the formal server
      // takes its level from its own config at launch, not a stale export.
      'HERMIT_LOG_LEVEL',
      'PORT',
      'HOST',
    ]) {
      delete env[key];
    }
    Object.assign(env, {
      ELECTRON_RUN_AS_NODE: '1',
      PATH: this.options.envPath,
      PORT: String(PORT),
      HOST: '::',
      HERMIT_STATE_DIR: HERMIT_HOME,
      HERMIT_CONFIG_FILE: path.join(HERMIT_HOME, 'config.json'),
      HERMIT_OWNER: 'desktop',
      HERMIT_KEEP_AWAKE: '1',
      HERMIT_BUILD_ID: this.options.buildId,
      HERMIT_LOG_FILE: LOG_FILE,
    });

    const fd = openSync(LOG_FILE, 'a');
    let child;
    try {
      // `--import tsx` runs src/index.ts in place: one process writes
      // server.json, so the spawned pid is the pid that owns the instance.
      child = spawn(process.execPath, ['--import', 'tsx', entry], {
        cwd,
        env,
        detached: true,
        stdio: ['ignore', fd, fd],
      });
    } finally {
      closeSync(fd);
    }
    child.unref();
    if (!child.pid) throw new Error(tr('start.spawnFailed'));
    this.child = child;
    this.pid = child.pid;
    this.adoptedRecord = null;
    this.adoptedBuildId = this.options.buildId;
    // `unref()` only detaches the handle from the event loop; the exit event
    // still fires, and it is the whole basis of supervision.
    child.once('exit', (code, signal) => this.handleExit(child, code, signal));
  }

  /**
   * The spawned server is gone. Anything other than `stop()`'s own SIGTERM is
   * an unexpected exit: bring it back instead of leaving the window talking to
   * a port nobody listens on.
   */
  private handleExit(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.child !== child) return;
    this.child = null;
    this.pid = null;
    this.clearStableTimer();
    const unexpected = this.supervised && !this.stopping;
    this.supervised = false;
    if (!unexpected) return;
    this.note(`server exited unexpectedly (${signal ? `signal ${signal}` : `code ${code}`}); scheduling restart`);
    this.scheduleRestart();
  }

  private canRestart(): boolean {
    return this.options.recovery?.canRestart?.() !== false;
  }

  private notifyGaveUp(error: Error): void {
    try {
      this.options.recovery?.onGaveUp?.(error, this.attempts);
    } catch (callbackError) {
      console.warn('[server] onGaveUp 回调失败', callbackError);
    }
  }

  private scheduleRestart(): void {
    if (this.restartTimer || this.stopping) return;
    if (!this.canRestart()) {
      // The quit handshake owns the app right now; `resumeSupervision()` picks
      // the request up again if the user cancels.
      this.pendingRestart = true;
      return;
    }
    if (this.attempts >= MAX_RESTART_ATTEMPTS) {
      // A restart can succeed and then crash again before the stable window;
      // the budget is spent here, not in `recover()`'s catch. Say so instead
      // of logging "scheduling restart" and going quiet.
      this.pendingRestart = false;
      const error = new Error(tr('start.gaveUp'));
      this.note('restart budget exhausted; giving up');
      this.notifyGaveUp(error);
      return;
    }
    this.attempts += 1;
    this.pendingRestart = false;
    const delay = restartDelay(this.attempts);
    this.note(`restart attempt ${this.attempts}/${MAX_RESTART_ATTEMPTS} in ${delay}ms`);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      void this.recover();
    }, delay);
    this.restartTimer.unref?.();
  }

  private async recover(): Promise<void> {
    if (this.stopping) return;
    if (!this.canRestart()) {
      this.pendingRestart = true;
      return;
    }
    try {
      await this.start();
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.note(`restart attempt ${this.attempts} failed: ${failure.message}`);
      if (!this.canRestart()) {
        this.pendingRestart = true;
        return;
      }
      if (this.attempts >= MAX_RESTART_ATTEMPTS) {
        this.notifyGaveUp(failure);
        return;
      }
      this.scheduleRestart();
      return;
    }
    // The quit handshake may have started while the child was coming up; its
    // own `stop()` takes the child down, and no window reload is wanted.
    if (!this.canRestart()) return;
    this.note(`server recovered on attempt ${this.attempts}`);
    try {
      this.options.recovery?.onRestarted?.();
    } catch (callbackError) {
      console.warn('[server] onRestarted 回调失败', callbackError);
    }
  }

  /** The shell's quit was cancelled: run the restart it deferred. */
  resumeSupervision(): void {
    if (!this.pendingRestart) return;
    this.pendingRestart = false;
    if (this.stopping || this.options.dev) return;
    this.scheduleRestart();
  }

  /**
   * An adopted server is not our child, so `exit` never fires for it. Poll its
   * pid; when it is gone, fall into the normal restart path, which spawns a
   * server we do own.
   */
  private startAdoptedWatch(): void {
    this.stopAdoptedWatch();
    this.adoptedWatch = setInterval(() => {
      if (this.mode !== 'adopted' || this.pid === null) return;
      if (isAlive(this.pid)) return;
      const pid = this.pid;
      this.pid = null;
      this.adoptedRecord = null;
      this.supervised = false;
      this.stopAdoptedWatch();
      this.note(`adopted server pid=${pid} is gone; scheduling restart`);
      this.scheduleRestart();
    }, 10_000);
    this.adoptedWatch.unref?.();
  }

  private stopAdoptedWatch(): void {
    if (!this.adoptedWatch) return;
    clearInterval(this.adoptedWatch);
    this.adoptedWatch = null;
  }

  /** Kill a child that failed `waitReady()` without treating it as a crash. */
  private async discardSpawned(): Promise<void> {
    const pid = this.pid;
    const child = this.child;
    if (pid === null || !child) return;
    const wasStopping = this.stopping;
    this.stopping = true;
    try {
      killGroup(pid, 'SIGTERM');
      if (!(await waitDead(pid, 3_000)) && childRunning(child)) killGroup(pid, 'SIGKILL');
      await waitDead(pid, 2_000);
    } finally {
      // Only clear what this call owned: another start may have installed a
      // newer child while the old one was being discarded.
      if (this.child === child) {
        this.child = null;
        this.pid = null;
      }
      this.stopping = wasStopping;
    }
  }

  /**
   * A restarted server only proves itself by staying up: a crash loop keeps
   * backing off until it has been running for `STABLE_AFTER_MS`.
   */
  private armStableTimer(): void {
    this.clearStableTimer();
    this.stableTimer = setTimeout(() => {
      this.stableTimer = null;
      this.attempts = 0;
    }, STABLE_AFTER_MS);
    this.stableTimer.unref?.();
  }

  private clearStableTimer(): void {
    if (!this.stableTimer) return;
    clearTimeout(this.stableTimer);
    this.stableTimer = null;
  }

  private clearRestartTimer(): void {
    if (!this.restartTimer) return;
    clearTimeout(this.restartTimer);
    this.restartTimer = null;
  }

  /** Supervision decisions land in the same log as the server they concern. */
  private note(message: string): void {
    const line = `[${new Date().toISOString()}] [desktop] ${message}\n`;
    try {
      appendFileSync(LOG_FILE, line);
    } catch {
      /* logging must never break supervision */
    }
    console.warn(`[server] ${message}`);
  }

  async health(): Promise<ServerHealth | null> {
    if (this.mode === 'external') return null;
    const token = this.tryReadToken();
    try {
      const response = await fetch(`http://127.0.0.1:${PORT}/api/health`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        signal: AbortSignal.timeout(1500),
      });
      if (!response.ok) return null;
      const body = (await response.json()) as Record<string, unknown>;
      if (body.app !== 'hermit') return null;
      return {
        pid: typeof body.pid === 'number' ? body.pid : undefined,
        activeRuns: typeof body.activeRuns === 'number' ? body.activeRuns : 0,
        activeTasks: typeof body.activeTasks === 'number' ? body.activeTasks : 0,
      };
    } catch {
      return null;
    }
  }

  async readToken(timeoutMs = 10_000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const token = this.tryReadToken();
      if (token) return token;
      await sleep(100);
    }
    throw new Error(tr('start.tokenMissing'));
  }

  async waitReady(timeoutMs = 10_000, generation = this.generation): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (generation !== this.generation) throw new Error('server start cancelled');
      if ((await this.probe()) === 'hermit') return;
      await sleep(150);
    }
    throw new Error(
      tr('start.notReady', {
        seconds: Math.round(timeoutMs / 1000),
        log: LOG_FILE,
      }),
    );
  }

  /** Wait out a draining instance on the port (bounded by its stop budget). */
  private async waitShutdown(timeoutMs = 8000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if ((await this.probe()) !== 'shuttingDown') return;
      await sleep(150);
    }
  }

  /**
   * SIGTERM the server, give it 8s to finish a turn, then kill the process
   * group and mop up anything still in the registry.
   */
  async stop(): Promise<void> {
    if (this.mode === 'external') return;
    // Cancel a start that is still waiting on a probe or the health check; it
    // checks the generation before spawning, so quitting cannot be overtaken
    // by a detached server left behind.
    this.generation += 1;
    // A stop is deliberate: the exit that follows must not be read as a crash.
    this.supervised = false;
    this.stopping = true;
    this.clearRestartTimer();
    this.clearStableTimer();
    this.stopAdoptedWatch();
    this.pendingRestart = false;
    try {
      const starting = this.starting;
      if (starting) await starting.catch(() => undefined);
      const instance = readInstance();
      const pid = this.pid ?? instance?.pid ?? null;
      const trustedChild = pid !== null && this.child?.pid === pid && childRunning(this.child);
      const record: RecordedOwner | null =
        pid === null
          ? null
          : this.adoptedRecord?.pid === pid
            ? this.adoptedRecord
            : instance?.pid === pid
              ? instance
              : null;
      const recordedOwnerLive = (): boolean =>
        record
          ? recordedProcessStatus(record, { requireHermitCommand: true }) === 'live'
          : pid !== null && isHermitServer(pid) === true;
      const ours = pid !== null && (trustedChild || recordedOwnerLive());

      if (pid && isAlive(pid) && ours) {
        killGroup(pid, 'SIGTERM');
        if (!(await waitDead(pid, 8000))) {
          // Re-check before SIGKILL: eight seconds is ample time for a dead
          // server's pid to be handed to someone else.
          if (trustedChild ? childRunning(this.child) : recordedOwnerLive()) {
            killGroup(pid, 'SIGKILL');
          }
          await waitDead(pid, 2000);
        }
      } else if (pid && isAlive(pid)) {
        console.warn(`[server] pid=${pid} 与记录的本实例进程身份不符，跳过停止`);
      }
      await this.reapRegistered();

      // The server normally removes its own claim on the way out; this covers a
      // server killed before it could (or a stale claim naming a mismatched pid).
      const latest = readInstance();
      if (latest && (!isAlive(latest.pid) || (latest.pid === pid && instanceClaimStatus(latest) === 'stale'))) {
        try {
          unlinkSync(INSTANCE_FILE);
        } catch {
          /* already gone */
        }
      }
    } finally {
      this.pid = null;
      this.adoptedRecord = null;
      this.child = null;
      this.stopping = false;
    }
  }

  /** Fallback when the server died without reaping its children. */
  private async reapRegistered(): Promise<void> {
    const file = readJson<{ processes?: ProcessRecord[] }>(PROCESSES_FILE);
    const records = Array.isArray(file?.processes) ? file.processes : [];
    if (records.length === 0) return;

    // A claude run leads its own group; a terminal's pgid is not guaranteed to
    // equal its pid, so snapshot the children before signalling.
    //
    // `processes.json` outlives a crash and macOS recycles pids, so a record
    // counts only when the process started when the record says it did.
    const targets = records
      .filter((record) => typeof record.pid === 'number' && isAlive(record.pid))
      .filter((record) => {
        const recorded = record.startedAt ? Date.parse(record.startedAt) : Number.NaN;
        const actual = startedAtOf(record.pid);
        if (!Number.isFinite(recorded) || !Number.isFinite(actual)) {
          console.warn(`[server] 无法核对 pid=${record.pid} 的启动时间，跳过回收`);
          return false;
        }
        if (Math.abs(actual - recorded) > 10_000) {
          console.warn(`[server] pid=${record.pid} 的启动时间与登记不符（pid 可能被复用），跳过回收`);
          return false;
        }
        return true;
      })
      .map((record) => ({
        pid: record.pid,
        group: record.kind === 'claude' ? record.pgid || record.pid : null,
        children: record.kind === 'terminal' ? descendantsOf(record.pid) : [],
      }));
    const signalAll = (signal: NodeJS.Signals): void => {
      for (const target of targets) {
        if (target.group) killGroup(target.group, signal);
        for (const child of target.children) killPid(child, signal);
        killPid(target.pid, signal);
      }
    };

    signalAll('SIGTERM');
    await sleep(500);
    signalAll('SIGKILL');
  }

  async restart(): Promise<void> {
    if (this.mode === 'external') return;
    // A manual restart is a fresh start: whatever crash loop preceded it
    // should not leave the next crash without retries.
    this.attempts = 0;
    await this.stop();
    await this.start();
  }
}

function rotateLog(): void {
  try {
    if (statSync(LOG_FILE).size > 10 * 1024 * 1024) {
      renameSync(LOG_FILE, `${LOG_FILE}.1`);
    }
  } catch {
    /* no log yet */
  }
}
