import { execFileSync, spawn } from 'node:child_process';
import { linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, watch, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkDeps, FIX_HINT } from './ensure-deps.mjs';
import {
  buildDevEnv,
  devServerLaunch,
  devSupervisorLockPath,
  readDevLaunchState,
  readDevSupervisorLock,
  releaseDevSupervisorLock,
  removeDevSupervisorLockIfPid,
  requestDevServerStop,
} from './dev-server-lib.mjs';

// `pnpm dev`: a supervisor that owns the server, Vite and the dev desktop
// window (the window is optional — `HERMIT_NO_DESKTOP=1` skips it).
//
// The server is started without `tsx watch`, so a file edit does not yank the
// process out from under a streaming run. This script watches `server/src` and
// `packages/protocol/src` itself, waits for in-flight runs to finish, and only
// then restarts the server — with its own backoff if the new build crashes.
//
// Dev lives beside the real app, not inside it: the primary checkout uses port
// 8788 and `~/.hermit-ai-dev`, while a linked worktree gets its own slot, state
// under that worktree's `tmp/`, and an isolated desktop window. User data
// (projects, preferences, per-session state, attachments) always lives beside
// that state, never in the production directory; `dev:fast` uses the same
// state layout, but it has no supervisor, no desktop window and no remote
// listener.

// `path.resolve` drops the trailing slash `new URL('..')` produces; every cwd
// comparison below relies on a normalized root.
const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const PNPM = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';

/**
 * A linked worktree is its own dev instance: state, ports and desktop window
 * all belong to that checkout. That lets several sessions verify in several
 * worktrees at once without touching the primary checkout's dev environment or
 * each other's window.
 */
function isLinkedWorktree() {
  try {
    const gitDir = execFileSync('git', ['rev-parse', '--git-dir'], { cwd: repoRoot, encoding: 'utf8' }).trim();
    const commonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: repoRoot,
      encoding: 'utf8',
    }).trim();
    return path.resolve(repoRoot, gitDir) !== path.resolve(repoRoot, commonDir);
  } catch {
    return false;
  }
}

/** Stable per-checkout slot: one worktree keeps the same ports across restarts. */
function pathSlot(value) {
  let hash = 2166136261;
  for (const ch of value) {
    hash ^= ch.codePointAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return ((hash >>> 0) % 99) + 1;
}

/** `--slot 2`, `--slot=2`, or `HERMIT_DEV_SLOT=2` for a second instance. */
function requestedSlot() {
  const argv = process.argv;
  const index = argv.findIndex((arg) => arg === '--slot' || arg.startsWith('--slot='));
  const raw =
    index >= 0
      ? argv[index].includes('=')
        ? argv[index].slice('--slot='.length)
        : argv[index + 1]
      : process.env.HERMIT_DEV_SLOT;
  if (!raw) return null;
  const slot = Number(raw);
  if (!Number.isInteger(slot) || slot < 1 || slot > 99) {
    console.error('[dev] --slot / HERMIT_DEV_SLOT 需要 1–99 的整数');
    process.exit(1);
  }
  return slot;
}

const LINKED_WORKTREE = isLinkedWorktree();
const DEFAULT_STATE_DIR = path.join(os.homedir(), '.hermit-ai-dev');
const SLOT = LINKED_WORKTREE ? (requestedSlot() ?? pathSlot(repoRoot)) : null;

/**
 * `pnpm dev` started from a Hermit terminal inherits that instance's own PORT
 * and HERMIT_STATE_DIR. Adopting them would write production state and fight
 * the running app for its port, so the app's defaults are ignored; any other
 * value still counts as an explicit override.
 */
const APP_PORT = 8787;
const APP_STATE_DIR = path.join(os.homedir(), '.hermit-ai');
const INHERITED_APP_PORT = process.env.PORT === String(APP_PORT);
const INHERITED_APP_STATE = process.env.HERMIT_STATE_DIR === APP_STATE_DIR;

// The primary checkout keeps its historical 8788/5173 and ~/.hermit-ai-dev.
// A linked worktree derives 8901–8999 / 5201–5299 and keeps state inside its
// own `tmp/`, so no two checkouts can collide by default.
const PORT = Number((INHERITED_APP_PORT ? undefined : process.env.PORT) || (SLOT ? 8900 + SLOT : 8788));
const WEB_PORT = Number(process.env.HERMIT_WEB_PORT || (SLOT ? 5200 + SLOT : 5173));
const STATE_DIR =
  (INHERITED_APP_STATE ? undefined : process.env.HERMIT_STATE_DIR) ||
  (LINKED_WORKTREE ? path.join(repoRoot, 'tmp', 'dev-state') : DEFAULT_STATE_DIR);
const TOKEN_FILE = path.join(STATE_DIR, 'token');
const ISOLATED_DESKTOP = LINKED_WORKTREE || STATE_DIR !== DEFAULT_STATE_DIR;
const DESKTOP_USER_DATA = path.join(STATE_DIR, 'desktop-user-data');

const HEALTH_URL = `http://127.0.0.1:${PORT}/api/health`;
const POLL_MS = 500;
const DRAIN_TIMEOUT_MS = 10 * 60 * 1000;
// The server's own shutdown cap is 6.5s plus a 0.6s identity check; wait past
// it so its audited SIGKILL runs before this blind group kill.
const KILL_TIMEOUT_MS = 9000;
const UNKNOWN_TIMEOUT_MS = 2000;
const WATCH_DEBOUNCE_MS = 300;
const STARTUP_PROBE_MS = 1000;
const STARTUP_RETRIES = 3;
const MAX_CRASH_RESTARTS = 5;
/**
 * `--takeover` (or `HERMIT_DEV_TAKEOVER=1`) is the human shortcut (`hmdev`):
 * re-running the command on the same state directory means "replace the dev
 * environment I left behind". Without it the supervisor refuses to start, so a
 * second terminal or e2e run cannot silently kill in-flight turns.
 */
const TAKEOVER = process.argv.includes('--takeover') || process.env.HERMIT_DEV_TAKEOVER === '1';
/**
 * Dev orchestration lock: `STATE_DIR/supervisor.json` (`app:'hermit-dev'`,
 * `supervisorPid`, child `groups`). This script owns its whole lifecycle.
 *
 * Not to be confused with the product Supervisor state
 * `STATE_DIR/runtime/supervisor.json`, which the server writes; dev only reads
 * it (validity check for F2a auto) and never writes, takes over or cleans it
 * (see `dev-server-lib.mjs`).
 */
const SUPERVISOR_FILE = devSupervisorLockPath(STATE_DIR);
// The server's own shutdown cap is 6.5s plus a 0.6s identity check; give it
// that long before the takeover escalates, same as KILL_TIMEOUT_MS below.
const TAKEOVER_GRACE_MS = 9000;
const TAKEOVER_KILL_WAIT_MS = 2000;
/**
 * A busy state directory is not a crash: the server exits with this code so the
 * supervisor reports once instead of retrying five times. Keep in sync with
 * `EXIT_INSTANCE_BUSY` in `server/src/state/instance.ts`.
 */
const EXIT_INSTANCE_BUSY = 75;
/**
 * The desktop shell is part of `pnpm dev`: the same window as the packaged
 * app, pointed at Vite. It is a convenience around the server, not part of it,
 * so closing the window leaves server and web running; `HERMIT_NO_DESKTOP=1`
 * skips it entirely (e2e, CI, headless runs).
 */
const DESKTOP_ENABLED = process.env.HERMIT_NO_DESKTOP !== '1';
const DESKTOP_START_TIMEOUT_MS = 20_000;
/**
 * A window that dies this soon never became the app the user was working in:
 * a build error, a crash, or a second instance losing the single-instance lock
 * (it exits with code 2). Only a quit after that is the user asking for the
 * whole dev environment to stop.
 */
const DESKTOP_EXIT_GRACE_MS = 5_000;

// Started from a Hermit terminal, the dev run inherits that instance's config
// and log paths; they would point the dev server at the packaged app's files.
// Everything else derives from HERMIT_STATE_DIR (and HERMIT_SUPERVISOR passes
// through so dev follows the product F2a switch). HERMIT_DATA_DIR is the
// deliberate exception: it still overrides the data directory.
const env = buildDevEnv(process.env, {
  PORT: String(PORT),
  HERMIT_STATE_DIR: STATE_DIR,
  HERMIT_OWNER: 'dev',
  // Dev is remote-enabled like the packaged app: the listener is dual-stack,
  // while the source allow-list still limits callers to this machine and the
  // tailnet, and every request needs a token. `HERMIT_HTTPS_ORIGIN` is
  // inherited from the shell (e.g. https://host.ts.net:8443), so a second
  // `tailscale serve` HTTPS port can prove this instance and dev stays
  // reachable alongside the packaged app on 443.
  HERMIT_REMOTE: '1',
  HERMIT_API_PORT: String(PORT),
  HERMIT_WEB_PORT: String(WEB_PORT),
  // The dev shell opens the page already authorized and labels its tray with
  // this instance's port. An isolated window gets its own single-instance
  // lock, so worktrees do not fight the primary checkout's dev window.
  HERMIT_DESKTOP_DEV_HOME: STATE_DIR,
  // Desktop-shell logs and markers follow the dev state dir, not the packaged
  // app's ~/.hermit-ai; the diagnostics page reads desktop logs from STATE_DIR.
  HERMIT_DESKTOP_HOME: STATE_DIR,
  HERMIT_DESKTOP_DEV_PORT: String(PORT),
  ...(ISOLATED_DESKTOP ? { HERMIT_DESKTOP_USER_DATA: DESKTOP_USER_DATA } : {}),
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let serverChild = null;
/** 'supervisor' when the current child is the F2a entry; null for legacy. */
let serverRole = null;
let webChild = null;
let distChild = null;
let desktopChild = null;
let stopping = false;
/** True while we are deliberately cycling the server; crash handling waits. */
let restarting = false;
let changing = false;
let changeTimer = null;
let crashCount = 0;
let crashDelay = 500;

function alive(child) {
  return !!child && child.exitCode === null && child.signalCode === null;
}

function signalGroup(child, name) {
  if (!alive(child)) return;
  try {
    process.kill(-child.pid, name); // the pnpm wrapper, tsx/vite and the server
  } catch {
    try {
      child.kill(name);
    } catch {
      /* already gone */
    }
  }
}

function waitExit(child, timeoutMs) {
  return new Promise((resolve) => {
    if (!alive(child)) return resolve(true);
    const timer = setTimeout(() => {
      child.off('exit', onExit);
      resolve(false);
    }, timeoutMs);
    function onExit() {
      clearTimeout(timer);
      resolve(true);
    }
    child.once('exit', onExit);
  });
}

/* ------------------------------ dev takeover ----------------------------- */

/**
 * One `ps` snapshot; the takeover decisions all come from it. `null` means ps
 * itself failed — callers must treat that as "cannot verify", never as "no
 * processes". (Same distinction `server/src/process/tree.ts` makes.)
 */
function psSnapshot() {
  try {
    const out = execFileSync('ps', ['-Ao', 'pid=,ppid=,pgid=,command='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const rows = [];
    for (const line of out.split('\n')) {
      const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(line);
      if (match) {
        rows.push({ pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), command: match[4] });
      }
    }
    return rows;
  } catch {
    return null;
  }
}

/** A process's start time, used with the pid to detect pid reuse. */
function startTimeOf(pid) {
  try {
    const out = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      // `lstart` is locale-formatted; the lock is compared by other processes
      // with their own locale, so pin the format at both ends.
      env: { ...process.env, LC_ALL: 'C' },
    });
    return out.trim() || null;
  } catch {
    return null;
  }
}

function cwdOf(pid) {
  try {
    const out = execFileSync('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    for (const line of out.split('\n')) {
      if (line.startsWith('n')) return line.slice(1);
    }
  } catch {
    /* the process is gone, or lsof is unavailable */
  }
  return null;
}

/**
 * This checkout, not a nested one: a worktree (`.claude/worktrees/...`) is a
 * different dev environment with its own state and ports, and taking it over
 * would kill someone else's session. Only the root and its direct package
 * directories qualify.
 */
const DEV_CWD_DIRS = new Set(['server', 'web', 'desktop', 'packages', 'scripts']);

function insideRepo(dir) {
  if (!dir) return false;
  const relative = path.relative(repoRoot, dir);
  if (relative === '') return true;
  if (relative.startsWith('..') || path.isAbsolute(relative)) return false;
  const parts = relative.split(path.sep);
  return parts.length === 1 && DEV_CWD_DIRS.has(parts[0]);
}

/**
 * The state directory a process was started with. Two dev environments can
 * share this repo (a worktree, or one launched with a custom port), so the
 * command line and cwd alone are not enough: takeover must only touch the
 * environment that owns the same `HERMIT_STATE_DIR` as ours. Values are split
 * on whitespace, which is fine for this path-shaped variable.
 */
function stateDirOf(pid) {
  try {
    const out = execFileSync('ps', ['eww', '-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const marker = 'HERMIT_STATE_DIR=';
    for (const token of out.split(/\s+/)) {
      if (token.startsWith(marker)) return token.slice(marker.length);
    }
  } catch {
    /* gone, or the environment is not readable */
  }
  return null;
}

function ownsStateDir(pid) {
  return stateDirOf(pid) === STATE_DIR;
}

/**
 * Process names alone are not enough (`node` is everywhere), so the command
 * line has to name this project's dev tooling: the supervisor, Vite, the
 * server's tsx entry, the pnpm wrappers, or the dev shell. Callers still check
 * the cwd is inside the repo and the process is not one of our ancestors.
 */
function isRepoDevCommand(command) {
  return (
    command.includes('scripts/dev-server.mjs') ||
    command.includes('vite/bin/vite.js') ||
    command.includes('tokens/build.mjs') ||
    /(^|[\s/])vite(\s|$)/.test(command) ||
    (command.includes('src/index.ts') && command.includes('tsx')) ||
    command.includes('-C server dev') ||
    command.includes('-C web dev') ||
    command.includes('-C desktop dev') ||
    command.includes('/electron/dist/Electron.app/') ||
    (command.includes('Electron.app') && command.includes('/desktop/'))
  );
}

/** Our own pid and every ancestor: never a takeover target. */
function ancestorInfo(rows) {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const pids = new Set();
  const groups = new Set();
  let pid = process.pid;
  for (let depth = 0; depth < 32 && pid > 1; depth += 1) {
    pids.add(pid);
    const row = byPid.get(pid);
    if (!row) break;
    groups.add(row.pgid);
    pid = row.ppid;
  }
  return { pids, groups };
}

function listenersOn(port) {
  try {
    const out = execFileSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out
      .split('\n')
      .map((line) => Number(line.trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch {
    return [];
  }
}

function signalPid(pid, signal) {
  try {
    process.kill(pid, signal);
  } catch {
    /* already gone */
  }
}

function signalPgid(pgid, signal) {
  try {
    process.kill(-pgid, signal);
  } catch {
    // Only Windows lacks negative-pid signals. On POSIX a failed `kill(-pgid)`
    // means the group is gone; falling back to `kill(pid)` could hit a reused
    // pid that has nothing to do with the group we recorded (see tree.ts).
    if (process.platform === 'win32') signalPid(pgid, signal);
  }
}

function alivePid(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * `missing` (no file), `ok`, or `invalid` (present but unreadable). An invalid
 * file is "cannot verify", never "stale": a concurrent writer must not make us
 * delete a live lock.
 */
function loadSupervisorLock() {
  return readDevSupervisorLock(STATE_DIR);
}

const lockInfo = {
  app: 'hermit-dev',
  supervisorPid: process.pid,
  supervisorStart: startTimeOf(process.pid),
  repoRoot,
  port: PORT,
  webPort: WEB_PORT,
  startedAt: new Date().toISOString(),
  /**
   * Detached children as `{ pid, pgid, start }`; the pid is the group leader.
   * `start` is what makes a recorded group safe to signal later: a reused pid
   * has a different start time, so it is skipped instead of killed.
   */
  groups: [],
};

function lockText() {
  return `${JSON.stringify(lockInfo, null, 2)}\n`;
}

/**
 * Claim the lock atomically (`link` fails with EEXIST if the file exists), so
 * two `hmdev` runs cannot both believe they own the state directory.
 */
function claimSupervisorLock() {
  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  const tmp = `${SUPERVISOR_FILE}.${process.pid}.tmp`;
  writeFileSync(tmp, lockText());
  try {
    for (let attempt = 0; ; attempt += 1) {
      try {
        linkSync(tmp, SUPERVISOR_FILE);
        return;
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
        const current = loadSupervisorLock();
        if (current.kind !== 'ok') {
          throw new Error('supervisor.json 存在但无法解析；确认或手动删除后再启动');
        }
        const rows = psSnapshot();
        const supervisor = rows?.find((row) => row.pid === current.value.supervisorPid);
        const alive =
          supervisor && supervisor.command.includes('scripts/dev-server.mjs') && insideRepo(cwdOf(supervisor.pid));
        if (alive || !rows || attempt >= 2) {
          throw new Error(`另一个 dev 环境刚刚启动（supervisor pid=${current.value.supervisorPid}），请稍后重试`);
        }
        // The claim left by a dead supervisor: drop it and try once more.
        removeLockIfSupervisor(current.value.supervisorPid);
      }
    }
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      /* best effort */
    }
  }
}

function saveSupervisorLock() {
  try {
    mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
    const current = loadSupervisorLock();
    // Never overwrite a lock another supervisor has taken over.
    if (current.kind === 'ok' && current.value.supervisorPid !== process.pid) return;
    const tmp = `${SUPERVISOR_FILE}.${process.pid}.tmp`;
    writeFileSync(tmp, lockText());
    renameSync(tmp, SUPERVISOR_FILE);
  } catch (error) {
    console.warn(`[dev] 无法写入 supervisor.json：${error?.message ?? error}`);
  }
}

function removeLockIfSupervisor(pid) {
  // Dev lock only: never reaches `runtime/supervisor.json`.
  removeDevSupervisorLockIfPid(STATE_DIR, pid);
}

function releaseSupervisorLock() {
  // Dev lock only; invalid or foreign-owner files are preserved.
  releaseDevSupervisorLock(STATE_DIR, process.pid);
}

/** Children are spawned detached, so their pid is also their process group. */
function trackGroup(child) {
  if (!child?.pid) return;
  const start = startTimeOf(child.pid);
  if (!start) return; // without lstart this group cannot be re-verified later
  lockInfo.groups = lockInfo.groups.filter((entry) => entry.pid !== child.pid);
  lockInfo.groups.push({ pid: child.pid, pgid: child.pid, start });
  saveSupervisorLock();
  child.once('exit', () => {
    lockInfo.groups = lockInfo.groups.filter((entry) => entry.pid !== child.pid);
    saveSupervisorLock();
  });
}

/** A recorded child group is still ours only if its leader is the same process. */
function trackedGroupStillOurs(entry, rows) {
  if (!entry || typeof entry.pid !== 'number' || typeof entry.pgid !== 'number') return false;
  if (!entry.start) return false;
  const row = rows.find((item) => item.pid === entry.pid);
  if (!row || row.pgid !== entry.pgid) return false;
  if (startTimeOf(entry.pid) !== entry.start) return false;
  return isRepoDevCommand(row.command) && insideRepo(cwdOf(entry.pid)) && ownsStateDir(entry.pid);
}

/** `--takeover` needs both tools; a missing one must fail loudly, not no-op. */
function missingTool(command, args) {
  try {
    execFileSync(command, args, { stdio: 'ignore' });
    return false;
  } catch (error) {
    return error?.code === 'ENOENT';
  }
}

function requireTakeoverTools() {
  if (process.platform === 'win32') {
    throw new Error('Windows 上不支持 --takeover；请先手动结束旧的 dev 环境');
  }
  if (missingTool('ps', ['-Ao', 'pid='])) {
    throw new Error('无法执行 ps，接管需要它来识别进程');
  }
  if (missingTool('lsof', ['-v'])) {
    throw new Error('无法执行 lsof，接管需要它来确认端口与工作目录');
  }
}

/**
 * Stop the dev environment that owns this state directory, then make sure the
 * ports are actually free. Only processes whose command line and cwd identify
 * this repo's dev tooling are killed; anything else on the ports aborts the
 * takeover instead of being swept.
 */
async function takeover() {
  requireTakeoverTools();
  const rows = psSnapshot();
  if (!rows) throw new Error('读不到进程列表（ps 失败），无法安全接管');
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const ancestor = ancestorInfo(rows);
  const targets = new Set();
  const groups = new Set();
  const addGroup = (pgid) => {
    if (!Number.isInteger(pgid) || pgid <= 1 || ancestor.groups.has(pgid)) return;
    groups.add(pgid);
  };
  const addTarget = (pid) => {
    if (!pid || ancestor.pids.has(pid)) return;
    targets.add(pid);
  };
  /**
   * Only a process that leads its own group may be signalled as a group. The
   * supervisor and pnpm wrappers can share the caller's group (non-interactive
   * launches), and a negative kill would take the caller down with them.
   */
  const addRow = (row) => {
    addTarget(row.pid);
    if (row.pid === row.pgid) addGroup(row.pgid);
  };

  // 1. The supervisor recorded by the last run, plus its child groups. Only a
  //    group whose leader still has our command, cwd, state dir and start time
  //    is signalled; a reused pid is skipped rather than killed.
  const lock = loadSupervisorLock();
  if (lock.kind === 'invalid') {
    throw new Error('supervisor.json 存在但无法解析；确认内容或手动删除后再接管（不会自动删掉无法读取的锁）');
  }
  let recordedSupervisor = null;
  if (lock.kind === 'ok') {
    recordedSupervisor = lock.value.supervisorPid;
    const supervisor = byPid.get(lock.value.supervisorPid);
    const valid =
      supervisor &&
      (lock.value.repoRoot === undefined || lock.value.repoRoot === repoRoot) &&
      supervisor.command.includes('scripts/dev-server.mjs') &&
      insideRepo(cwdOf(supervisor.pid)) &&
      (!lock.value.supervisorStart || startTimeOf(supervisor.pid) === lock.value.supervisorStart);
    if (valid) {
      // Signal the supervisor itself, never its process group: in a
      // non-interactive launch it may share the caller's group. Its detached
      // children are covered by the recorded/validated groups below.
      addTarget(supervisor.pid);
      for (const entry of Array.isArray(lock.value.groups) ? lock.value.groups : []) {
        if (!trackedGroupStillOurs(entry, rows)) continue;
        addTarget(entry.pid);
        addGroup(entry.pgid);
      }
    }
  }

  // 2. The rest of *this* environment — supervisor, server, web, build watch,
  //    dev window — including children a dead supervisor left behind. A
  //    worktree or a custom-port dev run has another HERMIT_STATE_DIR, so it
  //    is not swept up here.
  for (const row of rows) {
    if (ancestor.pids.has(row.pid) || ancestor.groups.has(row.pgid)) continue;
    if (!isRepoDevCommand(row.command)) continue;
    if (!insideRepo(cwdOf(row.pid))) continue;
    if (!ownsStateDir(row.pid)) continue;
    addRow(row);
  }

  // 3. The ports are the tiebreaker: whatever listens on ours must be this
  //    repo's dev tooling (even from another state dir), or we refuse to guess.
  //    Its ancestors are included so a supervisor cannot respawn it.
  const addWithDevAncestry = (row) => {
    addRow(row);
    let parent = byPid.get(row.ppid);
    for (let depth = 0; depth < 8 && parent; depth += 1) {
      if (ancestor.pids.has(parent.pid) || ancestor.groups.has(parent.pgid)) break;
      if (!isRepoDevCommand(parent.command) || !insideRepo(cwdOf(parent.pid))) break;
      addRow(parent);
      parent = byPid.get(parent.ppid);
    }
  };
  for (const port of new Set([PORT, WEB_PORT])) {
    for (const pid of listenersOn(port)) {
      if (ancestor.pids.has(pid)) continue;
      const row = byPid.get(pid);
      const ours = row && isRepoDevCommand(row.command) && insideRepo(cwdOf(pid));
      if (!ours) {
        const what = row ? `，${row.command.slice(0, 100)}` : '';
        throw new Error(
          `端口 ${port} 被一个不属于本仓库 dev 的进程占用（pid=${pid}${what}）。` + '不会自动杀掉它，请先手动停止。',
        );
      }
      addWithDevAncestry(row);
    }
  }

  if (targets.size === 0 && groups.size === 0) {
    // The recorded supervisor is verifiably gone; drop its stale claim only.
    if (recordedSupervisor !== null) removeLockIfSupervisor(recordedSupervisor);
    return;
  }

  console.log(`[dev] 接管旧的 dev 环境（进程 ${targets.size} 个，进程组 ${groups.size} 个）…`);
  for (const pgid of groups) signalPgid(pgid, 'SIGTERM');
  for (const pid of targets) signalPid(pid, 'SIGTERM');

  // The server draining an in-flight run is the reason to wait at all; once
  // the ports are free, anything left (the dev window ignores SIGTERM) can go.
  const gracefulDeadline = Date.now() + TAKEOVER_GRACE_MS;
  let portsFree = false;
  while (Date.now() < gracefulDeadline) {
    portsFree = !(await portOpen(PORT)) && !(await portOpen(WEB_PORT));
    if (portsFree) break;
    await sleep(100);
  }

  const survivors = [...targets].filter(alivePid);
  if (!portsFree) console.log('[dev] 旧环境没有在限期内释放端口，强制停止');
  if (!portsFree || survivors.length > 0) {
    for (const pgid of groups) signalPgid(pgid, 'SIGKILL');
    for (const pid of targets) signalPid(pid, 'SIGKILL');
    const hardDeadline = Date.now() + TAKEOVER_KILL_WAIT_MS;
    while (Date.now() < hardDeadline && [...targets].some(alivePid)) await sleep(100);
  }

  // Only remove the claim we just took over; a concurrent run may already own
  // the file by now, and deleting it would leave that environment lockless.
  if (recordedSupervisor !== null) removeLockIfSupervisor(recordedSupervisor);

  if (!(await waitPortFree(PORT, 3000)) || !(await waitPortFree(WEB_PORT, 3000))) {
    throw new Error(`端口 ${PORT} / ${WEB_PORT} 仍被占用，接管失败`);
  }
  console.log('[dev] 旧环境已停止，端口已释放');
}

/**
 * Without `--takeover`, a dev environment we can see is a refusal: starting a
 * second one would either lose its runs or silently attach the desktop window
 * to a stale Vite.
 */
async function refuseIfBusy() {
  const lock = loadSupervisorLock();
  if (lock.kind === 'invalid') {
    console.error('[dev] supervisor.json 存在但无法解析；确认内容或手动删除后再启动（不会自动删掉无法读取的锁）');
    process.exit(1);
  }
  if (lock.kind === 'ok') {
    const rows = psSnapshot();
    if (!rows) {
      console.error(
        '[dev] 无法读取进程列表（ps 不可用），不能确认 supervisor.json 是否仍然有效；' + '先手动检查或删除它',
      );
      process.exit(1);
    }
    const supervisor = rows.find((row) => row.pid === lock.value.supervisorPid);
    if (supervisor) {
      const cwd = cwdOf(supervisor.pid);
      // A live pid with our command in this checkout is a running supervisor,
      // even if the recorded start time looks different (old lock files carry
      // a locale-formatted time). Deleting its claim would let two supervisors
      // share one state directory, so a mismatch is not proof of staleness.
      if (supervisor.command.includes('scripts/dev-server.mjs') && cwd !== null && insideRepo(cwd)) {
        console.error(
          `[dev] 已有 dev 环境在运行（supervisor pid=${lock.value.supervisorPid}, ` +
            `server :${lock.value.port ?? PORT}, web :${lock.value.webPort ?? WEB_PORT}）。` +
            '重跑一次会接管它：pnpm dev --takeover',
        );
        process.exit(1);
      }
      if (cwd === null) {
        console.error(
          `[dev] supervisor.json 指向的进程 pid=${lock.value.supervisorPid} 仍存在，` +
            '但读不到它的工作目录（lsof 不可用），不能确认是残留；请手动检查后再启动',
        );
        process.exit(1);
      }
    }
    // Verified stale: the recorded pid is gone or now belongs to another job.
    removeLockIfSupervisor(lock.value.supervisorPid);
  }
  for (const port of new Set([PORT, WEB_PORT])) {
    const pids = listenersOn(port);
    if (pids.length === 0) continue;
    console.error(
      `[dev] 端口 ${port} 已被占用（pid=${pids.join(',')}）。` +
        '如果是残留的 dev 环境，用 pnpm dev --takeover 接管；否则先停掉它。' +
        (LINKED_WORKTREE ? '多个 worktree 撞到同一槽位时用 pnpm dev --slot <1–99> 换一套端口。' : ''),
    );
    process.exit(1);
  }
}

function readToken() {
  try {
    const value = readFileSync(TOKEN_FILE, 'utf8').trim();
    return value || null;
  } catch {
    return null;
  }
}

/**
 * One place other sessions and scripts can read: which checkout this instance
 * serves, its ports, state directory and token path. Written next to the
 * supervisor lock and removed on exit, so a file on disk means a running dev
 * environment — not a guess about ports or state.
 */
function writeInstanceFile() {
  const file = instanceFilePath();
  const value = {
    worktree: repoRoot,
    linkedWorktree: LINKED_WORKTREE,
    ...(SLOT ? { slot: SLOT } : {}),
    port: PORT,
    webPort: WEB_PORT,
    stateDir: STATE_DIR,
    tokenFile: TOKEN_FILE,
    webUrl: `http://localhost:${WEB_PORT}/`,
    ...(ISOLATED_DESKTOP ? { desktopUserData: DESKTOP_USER_DATA } : {}),
  };
  try {
    mkdirSync(STATE_DIR, { recursive: true });
    writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  } catch (error) {
    console.warn(`[dev] 无法写入 ${file}：${error?.message ?? error}`);
  }
}

function instanceFilePath() {
  return path.join(STATE_DIR, 'instance.json');
}

/** Remove the file only while it still describes this instance. */
function removeInstanceFile() {
  try {
    const value = JSON.parse(readFileSync(instanceFilePath(), 'utf8'));
    if (value.worktree !== repoRoot || value.port !== PORT) return;
    unlinkSync(instanceFilePath());
  } catch {
    /* missing or unreadable: nothing to remove */
  }
}

async function fetchHealth(token) {
  return fetch(HEALTH_URL, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(1000),
  });
}

/**
 * `ok` with the live counts, `down` when nothing answers, `unknown` when the
 * token is missing or rejected (a starting server, or one with another token).
 */
async function health() {
  const token = readToken();
  if (!token) return { state: 'unknown' };
  try {
    let response = await fetchHealth(token);
    if (response.status === 401 || response.status === 403) {
      // The token may have been rotated; read it once more before giving up.
      const fresh = readToken();
      if (fresh && fresh !== token) response = await fetchHealth(fresh);
    }
    if (response.ok) {
      const body = await response.json();
      return {
        state: 'ok',
        // Drain only what an exit would cut short. A run paused on its
        // wake-up turn owns no background work: the notification stays queued
        // and the next `--resume` handles it. Old servers lack the field.
        activeRuns:
          typeof body.drainableRuns === 'number'
            ? body.drainableRuns
            : typeof body.activeRuns === 'number'
              ? body.activeRuns
              : 0,
        activeTasks: typeof body.activeTasks === 'number' ? body.activeTasks : 0,
      };
    }
    if (response.status === 401 || response.status === 403) return { state: 'unknown' };
    return { state: 'down' };
  } catch {
    return { state: 'down' };
  }
}

/** Wait until no run is streaming; a cut turn loses the answer it was writing. */
async function drain() {
  const deadline = Date.now() + DRAIN_TIMEOUT_MS;
  let reported = -1;
  let failures = 0;
  let unknownSince = null;
  while (Date.now() < deadline) {
    const result = await health();
    if (result.state === 'ok') {
      failures = 0;
      unknownSince = null;
      if (result.activeRuns === 0) {
        if (reported > 0) console.log('[dev] 运行已结束，继续');
        return;
      }
      if (result.activeRuns !== reported) {
        console.log(`[dev] 还有 ${result.activeRuns} 个运行未结束，等它完成后再重启（再按一次 Ctrl+C 立即停止）`);
        reported = result.activeRuns;
      }
    } else if (result.state === 'down') {
      failures++;
      if (failures >= 3) {
        console.log('[dev] server 已不可达，不再等待');
        return;
      }
    } else {
      unknownSince ??= Date.now();
      if (Date.now() - unknownSince > UNKNOWN_TIMEOUT_MS) {
        console.log('[dev] 读不到健康状态，不再等待');
        return;
      }
    }
    await sleep(POLL_MS);
  }
  console.error('[dev] 等待超时，直接停止');
}

function portOpen(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const finish = (value) => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(300);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

function portBusy() {
  return portOpen(PORT);
}

async function waitPortFree(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await portBusy())) return true;
    await sleep(100);
  }
  return !(await portBusy());
}

function attachServer(child) {
  serverChild = child;
  child.on('exit', (code, signal) => {
    if (serverChild === child) serverChild = null;
    if (stopping || restarting) return;
    handleCrash(code, signal);
  });
  const stable = setTimeout(() => {
    if (serverChild === child) {
      crashCount = 0;
      crashDelay = 500;
    }
  }, 30_000);
  stable.unref?.();
  return child;
}

function startServer() {
  const launch = devServerLaunch(env, readDevLaunchState(STATE_DIR));
  serverRole = launch.role;
  const child = attachServer(
    spawn(PNPM, launch.args, {
      cwd: repoRoot,
      env,
      stdio: 'inherit',
      detached: true,
    }),
  );
  trackGroup(child);
  return child;
}

/**
 * The server on PORT serves `web/dist`, not the Vite page on WEB_PORT, so any
 * page loaded from the server itself (a phone through the HTTPS proxy, or
 * another device on the tailnet) reads the build. Keep it current for remote
 * dev (`HERMIT_HTTPS_ORIGIN`) and for linked worktrees, whose dev instances are
 * reachable from other devices; the primary checkout's localhost flow keeps
 * using Vite's HMR and does not pay for a second build process.
 */
function startDistWatch() {
  if (stopping) return;
  console.log('[dev] 监听 web/dist，直接访问 server 端口的页面刷新后即可看到改动');
  const child = spawn(PNPM, ['-C', 'web', 'build:watch'], {
    cwd: repoRoot,
    env,
    stdio: 'inherit',
    detached: true,
  });
  distChild = child;
  trackGroup(child);
  child.on('exit', (code, signal) => {
    if (distChild === child) distChild = null;
    if (stopping) return;
    console.error(`[dev] web/dist 监听退出（${signal ?? code}），服务端页面不会再自动更新`);
  });
  child.on('error', (error) => {
    console.warn(`[dev] web/dist 监听启动失败：${error.message}`);
  });
}

/**
 * The dev shell, started once Vite answers: the window loads its page, and a
 * cold start otherwise paints an error before the dev server is listening.
 */
async function startDesktop() {
  if (!DESKTOP_ENABLED || stopping) return;
  const deadline = Date.now() + DESKTOP_START_TIMEOUT_MS;
  while (Date.now() < deadline && !(await portOpen(WEB_PORT))) {
    if (stopping) return;
    await sleep(200);
  }
  if (stopping) return;
  if (!(await portOpen(WEB_PORT))) {
    console.warn(`[dev] web 在 ${DESKTOP_START_TIMEOUT_MS / 1000} 秒内没有就绪，跳过桌面窗口`);
    return;
  }
  console.log('[dev] 启动桌面窗口…');
  const startedAt = Date.now();
  const child = spawn(PNPM, ['-C', 'desktop', 'dev'], {
    cwd: repoRoot,
    env: {
      ...env,
      HERMIT_DESKTOP_URL: `http://localhost:${WEB_PORT}`,
      // The shell only asks before quitting when this supervisor owns the exit
      // and will stop the whole dev environment with it.
      HERMIT_DEV_SUPERVISOR: '1',
    },
    stdio: 'inherit',
    detached: true,
  });
  desktopChild = child;
  trackGroup(child);
  child.on('exit', (code, signal) => {
    if (desktopChild === child) desktopChild = null;
    if (stopping) return;
    if (code === 2) {
      console.log('[dev] 已有桌面窗口在运行，server 与 web 继续提供');
      return;
    }
    if (Date.now() - startedAt < DESKTOP_EXIT_GRACE_MS) {
      console.warn(`[dev] 桌面窗口启动失败（${signal ?? code}），server 与 web 继续运行`);
      return;
    }
    // Cmd+Q or the tray's quit: the app is the dev environment, so stopping
    // it stops everything. The window's own quit path has already decided not
    // to wait for in-flight runs, so do not drain a second time here.
    console.log('[dev] 桌面窗口已退出，停止 server 与 web');
    void shutdown(0, { skipDrain: true });
  });
  child.on('error', (error) => {
    console.warn(`[dev] 桌面窗口启动失败：${error.message}`);
  });
}

function handleCrash(code, signal) {
  if (code === EXIT_INSTANCE_BUSY) {
    console.error(
      '[dev] server 拒绝启动：状态目录或端口已被另一套 Hermit 占用。' + '用 `pnpm dev --takeover` 接管，或先停掉它。',
    );
    // The other instance owns the state dir; its health is not ours to drain.
    void shutdown(1, { skipDrain: true });
    return;
  }
  crashCount++;
  console.error(`[dev] server 退出（${signal ?? code}）`);
  if (crashCount >= MAX_CRASH_RESTARTS) {
    console.error(`[dev] 连续 ${MAX_CRASH_RESTARTS} 次崩溃，停止自动重启`);
    void shutdown(1);
    return;
  }
  const delay = Math.min(crashDelay, 5000);
  crashDelay = Math.min(crashDelay * 2, 5000);
  console.error(`[dev] ${delay}ms 后重启 server`);
  const timer = setTimeout(() => {
    if (!stopping && !restarting) startServer();
  }, delay);
  timer.unref?.();
}

async function stopServer() {
  const child = serverChild;
  if (!alive(child)) return;
  // A supervised server shares the pnpm process group with its API worker, so
  // a group SIGTERM kills both roles mid-flight and skips the Supervisor's
  // cleanup. Ask the local-owner stop API first; only fall back to signals if
  // it is unreachable or refuses.
  if (serverRole === 'supervisor') {
    const stopped = await requestDevServerStop(PORT, readToken());
    if (stopped.ok) {
      if (await waitExit(child, KILL_TIMEOUT_MS)) return;
    } else {
      signalGroup(child, 'SIGTERM');
      if (await waitExit(child, KILL_TIMEOUT_MS)) return;
    }
  } else {
    signalGroup(child, 'SIGTERM');
    if (await waitExit(child, KILL_TIMEOUT_MS)) return;
  }
  signalGroup(child, 'SIGKILL');
  await waitExit(child, 1000);
}

/** Resolves 'up' when the child is still alive after the startup probe. */
function waitStartup(child) {
  return new Promise((resolve) => {
    if (!alive(child)) return resolve({ code: child.exitCode ?? 1 });
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('exit', onExit);
      resolve(value);
    };
    function onExit(code) {
      finish({ code });
    }
    const timer = setTimeout(() => finish('up'), STARTUP_PROBE_MS);
    child.once('exit', onExit);
  });
}

async function restartServer() {
  if (restarting || stopping) return;
  restarting = true;
  changing = true;
  try {
    console.log('[dev] 检测到改动，准备重启 server…');
    await drain();
    await stopServer();
    if (!(await waitPortFree(3000))) {
      console.error(`[dev] 端口 ${PORT} 仍未释放，重启可能失败`);
    }
    let retries = 0;
    for (;;) {
      const child = startServer();
      const outcome = await waitStartup(child);
      if (outcome === 'up') break;
      if (outcome.code === EXIT_INSTANCE_BUSY) {
        console.error(
          '[dev] server 拒绝启动：状态目录或端口已被另一套 Hermit 占用；' +
            '用 `pnpm dev --takeover` 接管，或先停掉它。',
        );
        // Do not leave a supervisor with web/window but no server, and do not
        // drain someone else's instance.
        void shutdown(1, { skipDrain: true });
        return;
      }
      if (outcome.code === 1 && retries < STARTUP_RETRIES) {
        retries++;
        console.error(`[dev] 新 server 立即退出（1），${retries}/${STARTUP_RETRIES} 次重试`);
        await sleep(500);
        continue;
      }
      console.error('[dev] server 启动失败，停止重试；修好后保存文件即可再次触发');
      break;
    }
  } finally {
    restarting = false;
    changing = false;
  }
}

function scheduleChange() {
  if (stopping) return;
  if (changeTimer) clearTimeout(changeTimer);
  changeTimer = setTimeout(() => {
    changeTimer = null;
    if (changing) return; // pick it up on the next edit; the new build is racing
    void restartServer();
  }, WATCH_DEBOUNCE_MS);
}

function watchTree(relative) {
  const dir = path.join(repoRoot, relative);
  try {
    const watcher = watch(dir, { recursive: true }, () => scheduleChange());
    watcher.on('error', () => {
      /* the next edit re-registers nothing; keep the process alive */
    });
    return watcher;
  } catch (error) {
    console.warn(`[dev] 无法监听 ${relative}：${error?.message ?? error}`);
    return null;
  }
}

async function shutdown(code, { skipDrain = false } = {}) {
  if (stopping) return;
  stopping = true;
  // Close the window first: the server is about to stop answering. Electron
  // ignores SIGTERM on macOS, so escalate instead of leaving a window behind
  // that outlives the supervisor it belongs to.
  const desktop = desktopChild;
  if (desktop) {
    signalGroup(desktop, 'SIGTERM');
    await sleep(1_500);
    try {
      process.kill(-desktop.pid, 'SIGKILL');
    } catch {
      /* the group is already gone */
    }
  }
  // A healthy server still gets its chance to finish in-flight runs — unless
  // the desktop window is the one asking, which has already made that call.
  if (!skipDrain) await drain();
  signalGroup(webChild, 'SIGTERM');
  signalGroup(distChild, 'SIGTERM');
  await stopServer();
  signalGroup(webChild, 'SIGKILL');
  signalGroup(distChild, 'SIGKILL');
  process.exit(code);
}

process.on('SIGINT', () => {
  if (stopping) {
    // Second Ctrl+C: the user does not want to wait. Electron ignores SIGTERM,
    // so the window group needs the hard stop.
    signalGroup(serverChild, 'SIGTERM');
    signalGroup(webChild, 'SIGTERM');
    signalGroup(distChild, 'SIGTERM');
    if (desktopChild) {
      try {
        process.kill(-desktopChild.pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }
    process.exit(130);
  }
  void shutdown(0);
});
process.on('SIGTERM', () => void shutdown(0));
// SIGKILL leaves the file behind; takeover validates the pid before trusting it.
process.on('exit', () => {
  releaseSupervisorLock();
  removeInstanceFile();
});

const depProblems = checkDeps(repoRoot);
if (depProblems.length > 0) {
  console.error('[dev] 依赖不完整，无法启动：');
  for (const problem of depProblems) console.error(`  - ${problem}`);
  console.error(`[dev] ${FIX_HINT}`);
  process.exit(1);
}

const instanceLabel = SLOT ? `worktree 实例 slot ${SLOT}` : '主仓库实例';
if (INHERITED_APP_PORT || INHERITED_APP_STATE) {
  const ignored = [
    INHERITED_APP_PORT ? `PORT=${APP_PORT}` : null,
    INHERITED_APP_STATE ? `HERMIT_STATE_DIR=${APP_STATE_DIR}` : null,
  ].filter(Boolean);
  console.log(`[dev] 忽略继承自 Hermit 实例的 ${ignored.join('、')}，dev 用自己的一套端口与状态`);
}
console.log(
  `[dev] ${instanceLabel}：server :${PORT}（状态 ${STATE_DIR}），web :${WEB_PORT}${DESKTOP_ENABLED ? '，桌面窗口随 web 启动' : ''}`,
);
console.log(`[dev] 页面 http://localhost:${WEB_PORT}/，token 在 ${TOKEN_FILE}`);
console.log(`[dev] 实例信息 ${instanceFilePath()}`);
if (TAKEOVER) {
  try {
    await takeover();
  } catch (error) {
    console.error(`[dev] 接管失败：${error?.message ?? error}`);
    process.exit(1);
  }
} else {
  await refuseIfBusy();
}
try {
  claimSupervisorLock();
} catch (error) {
  console.error(`[dev] 无法占用 dev 状态目录：${error?.message ?? error}`);
  process.exit(1);
}
writeInstanceFile();
startServer();
webChild = spawn(PNPM, ['-C', 'web', 'dev'], {
  cwd: repoRoot,
  env,
  stdio: 'inherit',
  detached: true,
});
trackGroup(webChild);
webChild.on('exit', (code, signal) => {
  if (stopping) return;
  console.error(`[dev] web 退出（${signal ?? code}），停止其余进程`);
  void shutdown(signal === 'SIGINT' ? 130 : (code ?? 1));
});
// Pages loaded from the server read web/dist: remote dev and linked worktrees
// need it current, while the primary checkout's localhost flow keeps using
// Vite's HMR.
if (LINKED_WORKTREE || process.env.HERMIT_HTTPS_ORIGIN) startDistWatch();
void startDesktop();

watchTree('server/src');
watchTree('packages/protocol/src');
