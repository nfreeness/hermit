import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isHermitServerCommand, processIdentityOf, recordedProcessStatus } from '../electron/processIdentity.ts';
import { argValue, machOFor, resolveTargetArch } from './arch.mjs';

/**
 * 把打好的 Hermit.app 安全地替换到 /Applications。
 *
 *   pnpm desktop:install                  # 装本机架构刚打好的包
 *   pnpm desktop:install --arch=x64       # 装 Intel 包
 *   pnpm desktop:install --dry-run        # 只报告会做什么，不动机器
 *   pnpm desktop:install --force          # 有会话在跑也继续（会中断它们）
 *
 * 替换一个正在运行的 App 是 2026-11-05 正式环境白屏的直接原因：当时的流程用
 * pgrep 判断旧实例是否退出（那个环境下 pgrep 看不到进程），随后 rm -rf 覆盖
 * 了仍在运行的 bundle，又把仍在监听 8787 的 server 当成旧进程 kill 掉。
 *
 * 这个脚本把每一步都做成可验证的：
 *   1. 用 ps 找出所有正在运行的 Hermit 副本（不只是 /Applications 这份），
 *      用 /api/health 确认 server 真的在服务；
 *   2. 有会话在跑、token 不匹配、或 App 拒绝退出时默认中止，--force 才继续；
 *   3. 先让 App 自己退出（走 before-quit，会停 server、回收子进程），
 *      不退出就中止（--force 才升级信号，且每次升级前复核 pid 身份）；
 *   4. 复制到同卷临时目录、校验签名后替换；两次 rename 之间仍有极短窗口，
 *      所以启动时会自动恢复遗留的备份；
 *   5. 启动新 App 后不仅要求 /api/health 通过，还要求应答的 server 确实从
 *      刚安装的路径启动，避免旧副本抢答造成“假成功”。
 */

const desktop = fileURLToPath(new URL('..', import.meta.url));
const repoRoot = path.dirname(desktop);
const targetArch = resolveTargetArch(process.argv, 'install');
const expectedMachO = machOFor(targetArch);
const dryRun = process.argv.includes('--dry-run');
const force = process.argv.includes('--force');

const APP_NAME = 'Hermit.app';
const APP_PATH = path.join('/Applications', APP_NAME);
const PORT = Number(process.env.HERMIT_DESKTOP_PORT) || 8787;
const HERMIT_HOME = process.env.HERMIT_DESKTOP_HOME || path.join(os.homedir(), '.hermit-ai');
const TOKEN_FILE = path.join(HERMIT_HOME, 'token');
const INSTANCE_FILE = path.join(HERMIT_HOME, 'server.json');
const PROCESSES_FILE = path.join(HERMIT_HOME, 'processes.json');
const LOG_FILE = path.join(HERMIT_HOME, 'logs', 'server.log');

const sourceArg = argValue(process.argv, 'source');
const source = sourceArg
  ? path.resolve(repoRoot, sourceArg)
  : path.join(desktop, 'dist', `mac-${targetArch}`, APP_NAME);

const log = (message) => console.log(`[install] ${message}`);
const warn = (message) => console.warn(`[install] ${message}`);

function fail(message) {
  console.error(`[install] ${message}`);
  process.exit(1);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function run(command, args) {
  execFileSync(command, args, { cwd: repoRoot, stdio: 'inherit' });
}

function capture(command, args) {
  return execFileSync(command, args, { cwd: repoRoot, encoding: 'utf8' });
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

async function waitGone(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await sleep(150);
  }
  return !isAlive(pid);
}

async function waitAllGone(pids, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pids.every((pid) => !isAlive(pid))) return true;
    await sleep(150);
  }
  return pids.every((pid) => !isAlive(pid));
}

/** `ps` is the only process lookup we trust here: pgrep silently missed the
 *  running app in the incident this script exists to prevent. */
function processTable() {
  const output = capture('ps', ['-A', '-o', 'pid=,command=']);
  const rows = [];
  for (const line of output.split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(.*)$/);
    if (match) rows.push({ pid: Number(match[1]), command: match[2] });
  }
  return rows;
}

const APP_MAIN = /\/Hermit\.app\/Contents\/MacOS\/Hermit(?:\s|$)/;

/**
 * Every running Hermit window, from any path. A translocated copy in
 * ~/Downloads shares the bundle id, the token and port 8787; quitting only
 * /Applications would leave that copy answering the health check.
 */
function appMainPids() {
  return processTable()
    .filter((row) => APP_MAIN.test(row.command))
    .filter((row) => !row.command.includes('server/src/index.ts'))
    .map((row) => row.pid);
}

function isAppMain(pid) {
  if (!Number.isInteger(pid) || !isAlive(pid)) return false;
  try {
    const command = capture('ps', ['-p', String(pid), '-o', 'command=']).trim();
    return APP_MAIN.test(command) && !command.includes('server/src/index.ts');
  } catch {
    return false;
  }
}

function isHermitServer(pid) {
  if (!Number.isInteger(pid) || !isAlive(pid)) return false;
  const identity = processIdentityOf(pid);
  return identity !== null && isHermitServerCommand(identity.command);
}

function instanceRecord() {
  try {
    const value = JSON.parse(readFileSync(INSTANCE_FILE, 'utf8'));
    if (!value || typeof value !== 'object' || value.app !== 'hermit' || typeof value.pid !== 'number') {
      return null;
    }
    return {
      pid: value.pid,
      ...(typeof value.startedAt === 'string' ? { startedAt: value.startedAt } : {}),
      ...(typeof value.processStart === 'string' ? { processStart: value.processStart } : {}),
    };
  } catch {
    return null;
  }
}

function instancePid() {
  return instanceRecord()?.pid ?? null;
}

/** Who holds the port, if anyone. Foreign listeners are a hard stop. */
function portListener() {
  let output = '';
  try {
    output = capture('lsof', ['-nP', `-iTCP:${PORT}`, '-sTCP:LISTEN', '-Fpc']);
  } catch {
    return null;
  }
  let pid = null;
  let command = '';
  for (const line of output.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1));
    if (line.startsWith('c')) command = line.slice(1);
  }
  return pid === null ? null : { pid, command };
}

function token() {
  try {
    return readFileSync(TOKEN_FILE, 'utf8').trim();
  } catch {
    return '';
  }
}

async function health() {
  const key = token();
  try {
    const response = await fetch(`http://127.0.0.1:${PORT}/api/health`, {
      headers: key ? { Authorization: `Bearer ${key}` } : {},
      signal: AbortSignal.timeout(1200),
    });
    if (!response.ok) return { ok: false, status: response.status, body: null };
    const body = await response.json();
    return { ok: body?.app === 'hermit', status: response.status, body };
  } catch {
    return { ok: false, status: 0, body: null };
  }
}

function pgidOf(pid) {
  try {
    const value = Number(capture('ps', ['-p', String(pid), '-o', 'pgid=']).trim());
    return Number.isInteger(value) ? value : null;
  } catch {
    return null;
  }
}

/** Epoch milliseconds the process started, from `ps -o etime=`. */
function startedAtOf(pid) {
  let etime = '';
  try {
    etime = capture('ps', ['-p', String(pid), '-o', 'etime=']).trim();
  } catch {
    return Number.NaN;
  }
  const match = etime.match(/^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/);
  if (!match) return Number.NaN;
  const [, days, hours, minutes, seconds] = match;
  const age = (Number(days) || 0) * 86_400 + (Number(hours) || 0) * 3_600 + Number(minutes) * 60 + Number(seconds);
  return Date.now() - age * 1_000;
}

/**
 * Kill whatever the server registered before it died. `processes.json`
 * outlives a crash and macOS recycles pids, so a record is trusted only when
 * the process started when the record says it did and still sits in the
 * recorded group.
 */
async function reapRegistered() {
  let records = [];
  try {
    const value = JSON.parse(readFileSync(PROCESSES_FILE, 'utf8'));
    records = Array.isArray(value?.processes) ? value.processes : [];
  } catch {
    return;
  }
  const ownGroup = pgidOf(process.pid);
  const targets = new Set();
  for (const record of records) {
    const pid = record?.pid;
    if (!Number.isInteger(pid) || !isAlive(pid)) continue;
    const recordedStart = Date.parse(record.startedAt);
    const actualStart = startedAtOf(pid);
    if (
      !Number.isFinite(recordedStart) ||
      !Number.isFinite(actualStart) ||
      Math.abs(actualStart - recordedStart) > 10_000
    ) {
      warn(`跳过 pid=${pid}：启动时间与登记不符（pid 可能已被复用）`);
      continue;
    }
    const pgid = pgidOf(pid);
    if (Number.isInteger(record.pgid) && pgid === record.pgid && pgid !== ownGroup) {
      targets.add(-pgid);
    } else {
      warn(`跳过 pid=${pid}：已不在登记的进程组里`);
    }
  }
  if (targets.size === 0) return;
  const signalAll = (signal) => {
    for (const target of targets) {
      try {
        process.kill(target, signal);
      } catch {
        /* already gone */
      }
    }
  };
  signalAll('SIGTERM');
  await sleep(500);
  signalAll('SIGKILL');
}

async function stopServer() {
  const record = instanceRecord();
  if (!record || !isAlive(record.pid)) return true;
  const pid = record.pid;
  if (recordedProcessStatus(record, { requireHermitCommand: true }) !== 'live') {
    warn(`server.json 记录的 pid=${pid} 与进程身份不符或无法核对，跳过`);
    return true;
  }
  log(`停止 server pid=${pid}`);
  // The server is spawned detached, so it leads its own group; confirm that
  // before signalling `-pid`, which otherwise names some other group.
  const signalTarget = pgidOf(pid) === pid ? -pid : pid;
  try {
    process.kill(signalTarget, 'SIGTERM');
  } catch {
    /* already gone */
  }
  if (!(await waitGone(pid, 10_000))) {
    // The pid may have exited and been recycled while we waited; never SIGKILL
    // a number whose recorded identity no longer matches.
    if (recordedProcessStatus(record, { requireHermitCommand: true }) !== 'live') return true;
    warn('server 10s 内没有退出，发送 SIGKILL');
    try {
      process.kill(signalTarget, 'SIGKILL');
    } catch {
      /* already gone */
    }
    await waitGone(pid, 2_000);
  }
  await reapRegistered();
  return !isAlive(pid);
}

/**
 * Ask every running copy to quit through its own before-quit. If one refuses
 * (the user cancelled its confirmation, or automation is denied) the install
 * stops unless --force: force-killing here would interrupt the very sessions
 * the health check could not rule out.
 */
async function quitApps(pids) {
  for (const pid of pids) log(`退出正在运行的 Hermit（pid=${pid}）`);
  try {
    execFileSync('osascript', ['-e', 'quit app "Hermit"'], {
      stdio: 'ignore',
      timeout: 5000,
    });
  } catch {
    warn('osascript 没能退出 Hermit（可能是自动化权限或它在等待确认）');
  }
  if (await waitAllGone(pids, 12_000)) return true;

  if (!force) {
    fail(
      'Hermit 没有退出：它可能在等你确认，或没有自动化权限。\n' +
        '请手动退出 Hermit 后重试。确认要中断运行中的会话才加 --force。',
    );
  }

  warn('--force：Hermit 未退出，发送 SIGTERM');
  for (const pid of pids) {
    if (isAppMain(pid)) process.kill(pid, 'SIGTERM');
  }
  if (await waitAllGone(pids, 3_000)) return true;

  warn('Electron 忽略 SIGTERM，发送 SIGKILL');
  for (const pid of pids) {
    if (isAppMain(pid)) process.kill(pid, 'SIGKILL');
  }
  return waitAllGone(pids, 2_000);
}

function verifyBundle(appPath) {
  const binary = path.join(appPath, 'Contents', 'MacOS', 'Hermit');
  if (!existsSync(appPath)) throw new Error(`找不到 ${appPath}`);
  if (!existsSync(binary)) throw new Error(`包内缺少主程序：${binary}`);
  const description = capture('file', ['-b', binary]);
  if (!description.includes(expectedMachO)) {
    throw new Error(`架构不符：期望 ${expectedMachO}，实际 ${description.trim()}`);
  }
  try {
    execFileSync('codesign', ['--verify', '--deep', '--strict', appPath], {
      cwd: repoRoot,
      stdio: 'inherit',
    });
  } catch {
    throw new Error('签名校验失败');
  }
  try {
    execFileSync('xcrun', ['stapler', 'validate', appPath], { stdio: 'ignore' });
    log('公证票据有效');
  } catch {
    warn('没有公证票据（ad-hoc 或未公证构建），继续安装');
  }
}

function installBundle() {
  const staging = path.join('/Applications', `.${APP_NAME}.installing-${process.pid}`);
  const backup = path.join('/Applications', `.${APP_NAME}.backup-${Date.now()}`);
  rmSync(staging, { recursive: true, force: true });

  try {
    log(`复制到 ${staging}`);
    // ditto 保留签名所需的扩展属性；cp -R 在部分文件系统上会丢掉它们。
    run('ditto', [source, staging]);
    verifyBundle(staging);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }

  const hadOld = existsSync(APP_PATH);
  if (hadOld) {
    log(`备份旧版本到 ${backup}`);
    renameSync(APP_PATH, backup);
  }
  try {
    // 同卷 rename 保证不会出现半新半旧的 bundle；两次 rename 之间仍有一个
    // 极短窗口，进程若在那时死掉，下次启动由 recoverInterruptedSwap() 补回。
    renameSync(staging, APP_PATH);
  } catch (error) {
    if (hadOld && existsSync(backup)) renameSync(backup, APP_PATH);
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  return hadOld ? backup : null;
}

/** Finish a swap that a crash interrupted between the two renames. */
function recoverInterruptedSwap() {
  let entries = [];
  try {
    entries = readdirSync('/Applications');
  } catch {
    return;
  }

  const stale = entries.filter((name) => name.startsWith(`.${APP_NAME}.installing-`));
  for (const name of stale) {
    const full = path.join('/Applications', name);
    try {
      if (Date.now() - statSync(full).mtimeMs > 3_600_000) rmSync(full, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }

  const backups = entries.filter((name) => name.startsWith(`.${APP_NAME}.backup-`)).sort();
  if (backups.length === 0) return;
  if (existsSync(APP_PATH)) {
    for (const name of backups) warn(`遗留备份 /Applications/${name}（新版本已就位，可手工删除）`);
    return;
  }
  const newest = backups.at(-1);
  renameSync(path.join('/Applications', newest), APP_PATH);
  warn(`上次安装在替换途中中断，已恢复 /Applications/${newest} -> ${APP_PATH}`);
}

function expectedBuildId() {
  try {
    const version = capture('plutil', [
      '-extract',
      'CFBundleShortVersionString',
      'raw',
      path.join(APP_PATH, 'Contents', 'Info.plist'),
    ]).trim();
    return version ? `desktop@${version}` : null;
  } catch {
    return null;
  }
}

/** The answering server must be the one this bundle just spawned. */
function serverRunsInstalledBundle(pid) {
  if (!Number.isInteger(pid)) return false;
  try {
    const command = capture('ps', ['-p', String(pid), '-o', 'command=']).trim();
    return command.includes(`${APP_PATH}/Contents/`) && command.includes('server/src/index.ts');
  } catch {
    return false;
  }
}

async function waitForInstalled(timeoutMs) {
  const expected = expectedBuildId();
  let reason = '没有应答';
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await health();
    if (!result.ok) {
      reason = result.status ? `HTTP ${result.status}` : '没有应答';
    } else if (expected && result.body?.buildId !== expected) {
      reason = `buildId=${result.body?.buildId ?? '?'}，期望 ${expected}`;
    } else if (!serverRunsInstalledBundle(result.body?.pid)) {
      reason = `应答的 server pid=${result.body?.pid ?? '?'} 不是从 ${APP_PATH} 启动的`;
    } else {
      return { ok: true, body: result.body };
    }
    await sleep(300);
  }
  return { ok: false, reason };
}

function printLogTail() {
  try {
    const lines = readFileSync(LOG_FILE, 'utf8').trimEnd().split('\n').slice(-15);
    console.error(lines.join('\n'));
  } catch {
    /* no log yet */
  }
}

/* --------------------------------- main ---------------------------------- */

if (!existsSync(source)) {
  fail(`找不到构建产物：${source}\n先运行 pnpm desktop:dist --arch=${targetArch}`);
}

log(`源 ${source}`);
const appPids = appMainPids();
const runningHealth = await health();
const listener = portListener();

if (listener && !isHermitServer(listener.pid)) {
  fail(`端口 ${PORT} 被其他程序占用（pid=${listener.pid} ${listener.command}），先处理它`);
}

log(
  appPids.length === 0
    ? 'Hermit 没有在运行'
    : `Hermit 正在运行（pid=${appPids.join(', ')}）${
        runningHealth.ok ? `，server pid=${runningHealth.body?.pid}` : '，server 当前无响应'
      }`,
);

if (runningHealth.status === 401 || runningHealth.status === 403) {
  if (!force) {
    fail(`server 在运行但 token 不匹配，无法确认是否有会话在跑。\n检查 ${TOKEN_FILE}，或确认后用 --force。`);
  }
  warn('token 不匹配，无法确认会话状态，按 --force 继续');
}

if (runningHealth.ok) {
  const activeRuns = Number(runningHealth.body?.activeRuns) || 0;
  const activeTasks = Number(runningHealth.body?.activeTasks) || 0;
  if ((activeRuns > 0 || activeTasks > 0) && !force) {
    fail(
      `还有 ${activeRuns} 个会话、${activeTasks} 个后台任务在运行。\n` +
        '等它们结束，或用 --force 强制安装（会中断它们）。',
    );
  }
  if (activeRuns > 0 || activeTasks > 0) {
    warn(`--force：安装会中断 ${activeRuns} 个会话、${activeTasks} 个后台任务`);
  }
}

if (dryRun) {
  log('--dry-run：不会退出、替换或启动任何东西。将执行：');
  if (appPids.length > 0) {
    log(`  1. 退出 Hermit（pid=${appPids.join(', ')}）；拒绝退出则中止，--force 才升级信号`);
  }
  if (runningHealth.ok || instancePid() !== null) log('  2. 停止 server，并回收它登记的进程');
  log(`  3. ditto 到 /Applications 临时目录，校验签名后替换 ${APP_PATH}`);
  log('  4. 启动新 App，确认应答的 server 确实从新 bundle 启动');
  process.exit(0);
}

recoverInterruptedSwap();

if (appPids.length > 0) {
  if (!(await quitApps(appPids))) fail('无法退出正在运行的 Hermit，安装未完成');
}

if (!(await stopServer())) fail('server 仍在运行，安装未完成');

// The port must be free before the new app tries to bind it.
for (let attempt = 0; attempt < 40; attempt += 1) {
  const holder = portListener();
  if (!holder) break;
  if (attempt === 39) fail(`端口 ${PORT} 仍被 pid=${holder.pid} 占用，安装未完成`);
  await sleep(250);
}

let backup;
try {
  backup = installBundle();
} catch (error) {
  fail(
    `替换 App 失败：${error.message}\n` +
      `旧版本若已备份，请检查 /Applications/.${APP_NAME}.backup-* 并手工移回 ${APP_PATH}`,
  );
}
log(`已安装到 ${APP_PATH}`);

log('启动新版本');
try {
  run('open', ['-a', APP_PATH]);
} catch (error) {
  fail(`启动失败：${error.message}\n旧版本备份：${backup ?? '(无)'}`);
}

const result = await waitForInstalled(25_000);
if (!result.ok) {
  console.error(`[install] 新版本 25s 内没有通过健康检查：${result.reason}。日志尾部：`);
  printLogTail();
  if (backup) {
    console.error('[install] 回滚步骤（先退出新版本，再换回旧包）：');
    console.error('  osascript -e \'quit app "Hermit"\'');
    console.error(`  rm -rf "${APP_PATH}" && mv "${backup}" "${APP_PATH}"`);
    console.error(`  open -a "${APP_PATH}"`);
  }
  process.exit(1);
}

if (backup) {
  try {
    rmSync(backup, { recursive: true, force: true });
  } catch {
    warn(`未能删除备份 ${backup}，可手工清理`);
  }
}
log(`完成：server pid=${result.body.pid ?? '?'} build=${result.body.buildId ?? '?'} ` + `http://127.0.0.1:${PORT}`);
