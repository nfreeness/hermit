import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isHermitServerCommand as isHermitServerCommandForInstall,
  processIdentityOf,
} from '../electron/processIdentity.ts';
import { machOFor, resolveTargetArch } from './arch.mjs';
import {
  DEFAULT_APP_NAME,
  EXIT_CODES,
  appLaunchEnv,
  classifyProcesses,
  dryRunLines,
  evaluateAttach,
  exitCodeForOutcome,
  isAppMainCommand,
  isAppMainForPath,
  manualRollbackSteps,
  parseLogLines,
  planInterruptedRecovery,
  planLaunch,
  planRollback,
  resolveAppTarget,
  shellPidsForPath,
  shouldKeepBackup,
  stagingPaths,
} from './installPolicy.mjs';

/**
 * 把打好的 Hermit.app 安全地替换到目标路径（默认 /Applications/Hermit.app）。
 *
 *   pnpm desktop:install                     # 装本机架构刚打好的包
 *   pnpm desktop:install --arch=x64          # 装 Intel 包
 *   pnpm desktop:install --dry-run           # 只报告会做什么，不动机器
 *   pnpm desktop:install --force             # 跳过等待旧壳优雅退出，直接结束壳
 *   pnpm desktop:install --app-path <APP>    # 隔离验收用的目标 App 路径
 *
 * 服务挂在状态目录下（独立于壳进程）：安装只结束旧壳、替换 App、启动新壳并
 * 校验它附着到仍在运行的 server（或无 server 时由新壳拉起）。安装不会停止
 * server、不等待端口释放、也不因活跃会话/任务而拒绝安装。
 *
 * 隔离验收（设置 HERMIT_DESKTOP_HOME / HERMIT_DESKTOP_PORT / HERMIT_DESKTOP_USER_DATA）
 * 必须显式提供 /Applications 之外的目标 App；启动时直接 spawn App 可执行文件以
 * 保留隔离环境变量，不经过会丢变量的 `open -a`。
 */

const desktop = fileURLToPath(new URL('..', import.meta.url));
const repoRoot = path.dirname(desktop);
const targetArch = resolveTargetArch(process.argv, 'install');
const expectedMachO = machOFor(targetArch);
const dryRun = process.argv.includes('--dry-run');
const force = process.argv.includes('--force');

const PORT = Number(process.env.HERMIT_DESKTOP_PORT) || 8787;
const HERMIT_HOME = process.env.HERMIT_DESKTOP_HOME || path.join(os.homedir(), '.hermit-ai');
const TOKEN_FILE = path.join(HERMIT_HOME, 'token');
const INSTANCE_FILE = path.join(HERMIT_HOME, 'server.json');
const LOG_FILE = path.join(HERMIT_HOME, 'logs', 'server.log');
const DESKTOP_LOG_FILE = path.join(HERMIT_HOME, 'logs', 'desktop.log');

function argValueEither(argv, name) {
  const prefix = `--${name}=`;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg.startsWith(prefix)) return arg.slice(prefix.length);
    if (arg === `--${name}`) return argv[index + 1] ?? null;
  }
  return null;
}

const targetResult = resolveAppTarget({
  appPathArg: argValueEither(process.argv, 'app-path'),
  env: process.env,
  homeDir: os.homedir(),
});
if (!targetResult.ok) {
  console.error(`[install] ${targetResult.reason}`);
  process.exit(EXIT_CODES.failed);
}
const target = targetResult;
const APP_PATH = target.appPath;
const APP_NAME = target.appName;

const sourceArg = argValueEither(process.argv, 'source');
const source = sourceArg
  ? path.resolve(repoRoot, sourceArg)
  : path.join(desktop, 'dist', `mac-${targetArch}`, DEFAULT_APP_NAME);

const log = (message) => console.log(`[install] ${message}`);
const warn = (message) => console.warn(`[install] ${message}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fail(message, code = EXIT_CODES.failed) {
  console.error(`[install] ${message}`);
  process.exit(code);
}

function run(command, args) {
  execFileSync(command, args, { cwd: repoRoot, stdio: 'inherit' });
}

function capture(command, args) {
  return execFileSync(command, args, { cwd: repoRoot, encoding: 'utf8' });
}

function safeProcessTable() {
  try {
    return processTable();
  } catch {
    return [];
  }
}

function processTable() {
  const output = capture('ps', ['-A', '-o', 'pid=,command=']);
  const rows = [];
  for (const line of output.split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(.*)$/);
    if (match) rows.push({ pid: Number(match[1]), command: match[2] });
  }
  return rows;
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function isHermitServerPid(pid) {
  if (!Number.isInteger(pid) || !isAlive(pid)) return false;
  const identity = processIdentityOf(pid);
  return identity !== null && isHermitServerCommandForInstall(identity.command);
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

function versionFromBundle(appPath) {
  const version = capture('plutil', [
    '-extract',
    'CFBundleShortVersionString',
    'raw',
    path.join(appPath, 'Contents', 'Info.plist'),
  ]).trim();
  if (!version) throw new Error(`无法从 ${appPath}/Contents/Info.plist 读取版本号`);
  return version;
}

/** Finish a swap that a crash interrupted between the two renames. */
function recoverInterruptedSwap() {
  let entries = [];
  try {
    entries = readdirSync(target.parentDir);
  } catch {
    return;
  }
  const mtimes = {};
  for (const name of entries) {
    if (!name.startsWith(`.${APP_NAME}.installing-`) && !name.startsWith(`.${APP_NAME}.backup-`)) continue;
    try {
      mtimes[name] = statSync(path.join(target.parentDir, name)).mtimeMs;
    } catch {
      /* race with another cleanup */
    }
  }
  const plan = planInterruptedRecovery({
    entries,
    appName: APP_NAME,
    appExists: existsSync(APP_PATH),
    nowMs: Date.now(),
    mtimes,
  });
  for (const name of plan.removeStaging) {
    try {
      rmSync(path.join(target.parentDir, name), { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
  if (plan.restoreBackup) {
    const backupPath = path.join(target.parentDir, plan.restoreBackup);
    try {
      renameSync(backupPath, APP_PATH);
      warn(`上次安装在替换途中中断，已恢复 ${backupPath} -> ${APP_PATH}`);
    } catch (error) {
      warn(`恢复中断备份失败（${backupPath}）：${error.message}`);
    }
    return;
  }
  for (const name of plan.warnBackups) {
    warn(`遗留备份 ${path.join(target.parentDir, name)}（新版本已就位，可手工删除）`);
  }
}

/**
 * Stop old app shells only. Never touches the server or its children and never
 * waits for the port: the new shell attaches to the still-running server.
 */
async function stopShells(pids, filterPath, { graceMs = 5000, forceKillWait = false } = {}) {
  const targets = [];
  for (const pid of [...new Set(pids)]) {
    if (!isAlive(pid)) continue;
    const identity = processIdentityOf(pid);
    if (!identity) {
      warn(`跳过 pid=${pid}：无法读取进程身份，不发送信号`);
      targets.push({ pid, identity: null });
      continue;
    }
    const matches = filterPath ? isAppMainForPath(identity.command, filterPath) : isAppMainCommand(identity.command);
    if (!matches || isHermitServerCommandForInstall(identity.command)) {
      warn(`跳过 pid=${pid}：已不是目标 Hermit 壳进程`);
      continue;
    }
    targets.push({ pid, identity });
  }
  const stillSame = (item) => {
    if (!item.identity || !isAlive(item.pid)) return false;
    const now = processIdentityOf(item.pid);
    if (!now || now.startToken !== item.identity.startToken) return false;
    return filterPath
      ? isAppMainForPath(now.command, filterPath)
      : isAppMainCommand(now.command) && !isHermitServerCommandForInstall(now.command);
  };
  const running = () => targets.filter(stillSame);
  const waitGone = async (timeoutMs) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (running().length === 0) return true;
      await sleep(150);
    }
    return running().length === 0;
  };

  for (const item of running()) {
    log(`退出旧壳（pid=${item.pid}）`);
    try {
      process.kill(item.pid, 'SIGTERM');
    } catch {
      /* already gone */
    }
  }
  if (forceKillWait) {
    warn('--force：跳过等待旧壳优雅退出，直接结束仍存活的壳');
  } else if (await waitGone(graceMs)) {
    return true;
  }

  const survivors = running();
  if (survivors.length === 0) return true;
  for (const item of survivors) {
    // Re-verify the pid right before the escalation; a recycled pid must survive.
    if (!stillSame(item)) continue;
    warn(`旧壳 pid=${item.pid} 未在等待时间内退出，发送 SIGKILL`);
    try {
      process.kill(item.pid, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
  if (await waitGone(3000)) return true;
  return running().length === 0;
}

function installBundle(paths) {
  rmSync(paths.staging, { recursive: true, force: true });
  log(`复制到 ${paths.staging}`);
  try {
    // ditto preserves extended attributes required by the signature.
    run('ditto', [source, paths.staging]);
    verifyBundle(paths.staging);
  } catch (error) {
    rmSync(paths.staging, { recursive: true, force: true });
    throw error;
  }

  const hadOld = existsSync(APP_PATH);
  if (hadOld) {
    log(`备份旧版本到 ${paths.backup}`);
    renameSync(APP_PATH, paths.backup);
  }
  try {
    // Same-volume rename keeps the swap atomic; the tiny window between the two
    // renames is recovered by recoverInterruptedSwap() on the next run.
    renameSync(paths.staging, APP_PATH);
  } catch (error) {
    if (hadOld && existsSync(paths.backup)) {
      try {
        renameSync(paths.backup, APP_PATH);
      } catch (restoreError) {
        error.rollbackFailed = true;
        error.backup = paths.backup;
        error.restoreError = restoreError;
      }
    }
    rmSync(paths.staging, { recursive: true, force: true });
    throw error;
  }
  return hadOld ? paths.backup : null;
}

async function launchApp() {
  const plan = planLaunch({ appPath: APP_PATH, isolated: target.isolated, env: process.env });
  const env = appLaunchEnv(process.env);
  if (plan.mode === 'open') {
    execFileSync(plan.command, plan.args, { cwd: repoRoot, stdio: 'ignore', env });
    return;
  }
  if (!existsSync(plan.command)) throw new Error(`找不到可执行文件：${plan.command}`);
  const child = spawn(plan.command, plan.args, {
    cwd: repoRoot,
    env: { ...env, ...plan.env },
    detached: true,
    stdio: 'ignore',
  });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  child.unref();
}

function readAdditionalLogLines(file, state, sinceMs) {
  let buffer;
  try {
    buffer = readFileSync(file);
  } catch {
    return [];
  }
  if (buffer.length < state.offset) state.offset = 0; // rotated or truncated
  if (buffer.length <= state.offset) return [];
  const chunk = buffer.subarray(state.offset).toString('utf8');
  const lastNewline = chunk.lastIndexOf('\n');
  if (lastNewline === -1) return [];
  const complete = chunk.slice(0, lastNewline + 1);
  state.offset += Buffer.byteLength(complete, 'utf8');
  return parseLogLines(complete).filter((line) => {
    if (typeof line.ts !== 'string') return true;
    const ts = Date.parse(line.ts);
    return !Number.isFinite(ts) || ts >= sinceMs;
  });
}

function serverIdentityMatches(pid, beforeIdentity) {
  if (!beforeIdentity) return false;
  const live = processIdentityOf(pid);
  return Boolean(
    live && isHermitServerCommandForInstall(live.command) && live.startToken === beforeIdentity.startToken,
  );
}

async function waitForAttach({
  expectedVersion,
  expectedPort,
  expectedMode,
  beforeServerPid,
  beforeIdentity,
  beforeIdle,
  logState,
  launchedAt,
  timeoutMs = 25_000,
}) {
  const collectedLogLines = [];
  let reason = '等待新 App 启动';
  const deadline = launchedAt + timeoutMs;
  for (;;) {
    collectedLogLines.push(...readAdditionalLogLines(DESKTOP_LOG_FILE, logState, launchedAt));
    const rows = safeProcessTable();
    const shellRunning = shellPidsForPath(rows, APP_PATH).length > 0;
    const currentHealth = await health();
    const identityMatches =
      beforeServerPid !== null && beforeServerPid !== undefined
        ? serverIdentityMatches(beforeServerPid, beforeIdentity)
        : true;
    const evaluation = evaluateAttach({
      shellRunning,
      health: currentHealth,
      logLines: collectedLogLines,
      expectedVersion,
      expectedPort,
      expectedMode,
      beforeServerPid,
      identityMatches,
      beforeIdle,
    });
    if (evaluation.done) {
      return { ok: true, ...evaluation, health: currentHealth.body };
    }
    reason = evaluation.reason;
    if (Date.now() >= deadline) break;
    await sleep(300);
  }
  return { ok: false, reason };
}

function redact(line, key) {
  let result = String(line).replace(/Bearer\s+\S+/g, 'Bearer [redacted]');
  if (key) result = result.replaceAll(key, '[redacted]');
  return result;
}

function printLogTail(file, label) {
  try {
    const key = token();
    const lines = readFileSync(file, 'utf8').trimEnd().split('\n').slice(-15);
    if (lines.length === 0) return;
    console.error(`[install] ${label} 尾部（脱敏）：`);
    for (const line of lines) console.error(`  ${redact(line, key)}`);
  } catch {
    /* no log yet */
  }
}

function printManualSteps(backupPath) {
  const shownBackup = backupPath ?? path.join(target.parentDir, `.${APP_NAME}.backup-*`);
  console.error('[install] 回滚未能自动完成，需要人工处理。');
  console.error(`[install] 旧版本备份：${backupPath ?? '(未找到备份)'}`);
  console.error('[install] 人工步骤：');
  for (const step of manualRollbackSteps({
    appPath: APP_PATH,
    backupPath: shownBackup,
    isolated: target.isolated,
  })) {
    console.error(`  ${step}`);
  }
  console.error('[install] server 未被安装脚本停止，仍在运行。');
}

function launchInstruction() {
  const plan = planLaunch({ appPath: APP_PATH, isolated: target.isolated, env: process.env });
  return plan.mode === 'open'
    ? `open -a "${APP_PATH}"`
    : `用同样的 HERMIT_DESKTOP_* 环境变量直接运行 "${plan.command}"`;
}

async function rollbackAfterFailure({ backup, hadOld, paths }) {
  const newPids = shellPidsForPath(safeProcessTable(), APP_PATH);
  if (newPids.length > 0) {
    const stopped = await stopShells(newPids, APP_PATH, { graceMs: 1500 });
    if (!stopped) warn('新壳未能在回滚前完全退出，继续尝试恢复旧 App');
  }
  const plan = planRollback({ hadOld, backupExists: Boolean(backup && existsSync(backup)) });
  if (plan.action === 'none') {
    log('安装前没有旧版本可回滚；新壳已结束，server 未被停止');
    try {
      rmSync(paths.staging, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
    return exitCodeForOutcome('failed');
  }
  if (plan.action === 'manual') {
    printManualSteps(backup);
    return plan.exitCode;
  }

  try {
    if (existsSync(APP_PATH)) rmSync(APP_PATH, { recursive: true, force: true });
    renameSync(backup, APP_PATH);
  } catch (error) {
    console.error(`[install] 恢复旧 App 失败：${error.message}`);
    printManualSteps(backup);
    return exitCodeForOutcome('rollback_failed');
  }
  try {
    rmSync(paths.staging, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
  try {
    await launchApp();
    log('已重新启动旧版本 App（附着同一个仍在运行的 server）');
  } catch (error) {
    console.error(`[install] 旧 App 已恢复到 ${APP_PATH}，但重新启动失败：${error.message}`);
    console.error(`[install] 请手动启动旧版本：${launchInstruction()}`);
    return exitCodeForOutcome('rollback_failed');
  }
  log('回滚完成：旧 App 已恢复并重启；server 未被停止');
  return plan.exitCode;
}

/* --------------------------------- main ---------------------------------- */

if (!existsSync(source)) {
  fail(`找不到构建产物：${source}\n先运行 pnpm desktop:dist --arch=${targetArch}`);
}

log(`源 ${source}`);
log(`目标 ${APP_PATH}${target.isolated ? '（隔离验收模式）' : ''}`);

const initialRows = safeProcessTable();
const appPids = target.isolated ? shellPidsForPath(initialRows, APP_PATH) : classifyProcesses(initialRows).appPids;
const listener = portListener();
if (listener && !isHermitServerPid(listener.pid)) {
  fail(`端口 ${PORT} 被其他程序占用（pid=${listener.pid} ${listener.command}），先处理它`);
}
const beforeHealth = await health();
if (beforeHealth.status === 401 || beforeHealth.status === 403) {
  fail(
    `server 在运行但 token 不匹配（HTTP ${beforeHealth.status}），无法确认健康状态。\n` +
      `检查 ${TOKEN_FILE}；--force 不会绕过 token 校验。`,
  );
}
if (beforeHealth.status === 200 && !beforeHealth.ok) {
  fail(`端口 ${PORT} 的 /api/health 不是 Hermit 应答，先处理占用程序`);
}
const hadServer = beforeHealth.ok;
const beforeServerPid =
  hadServer && typeof beforeHealth.body?.pid === 'number' && Number.isFinite(beforeHealth.body.pid)
    ? beforeHealth.body.pid
    : null;
const beforeIdentity = beforeServerPid !== null ? processIdentityOf(beforeServerPid) : null;
const beforeRecord = instanceRecord();
const expectedMode = hadServer ? 'adopted' : 'spawned';
const beforeActiveRuns = hadServer ? Number(beforeHealth.body?.activeRuns) || 0 : 0;
const beforeActiveTasks = hadServer ? Number(beforeHealth.body?.activeTasks) || 0 : 0;
const beforeActiveTerminals = hadServer ? Number(beforeHealth.body?.activeTerminals) || 0 : 0;
const beforeIdle = hadServer && beforeActiveRuns === 0 && beforeActiveTasks === 0 && beforeActiveTerminals === 0;

if (appPids.length === 0) {
  log('当前没有运行中的目标 Hermit 壳');
} else {
  log(`发现运行中的 Hermit 壳（pid=${appPids.join(', ')}）；只退出壳，不会停掉 server`);
}
if (hadServer) {
  log(
    `server 运行中（pid=${beforeServerPid ?? '?'} build=${beforeHealth.body?.buildId ?? '?'}` +
      `；活跃会话 ${beforeActiveRuns}、任务 ${beforeActiveTasks}、终端 ${beforeActiveTerminals}），` +
      '安装不会中断它们',
  );
} else {
  log('当前没有可用的 Hermit server；新 App 启动后会自行拉起 server');
}
if (beforeRecord && beforeServerPid !== null && beforeRecord.pid !== beforeServerPid) {
  warn(`server.json 记录的 pid=${beforeRecord.pid} 与健康应答 pid=${beforeServerPid} 不一致，以健康应答为准`);
}

if (dryRun) {
  for (const line of dryRunLines({
    appPath: APP_PATH,
    source,
    appPids,
    beforeHealth,
    hadServer,
    isolated: target.isolated,
    force,
  })) {
    log(line);
  }
  process.exit(exitCodeForOutcome('dry-run'));
}
if (force) {
  warn('--force 只跳过等待旧壳优雅退出，不再表示中断会话或任务。');
}

recoverInterruptedSwap();

if (appPids.length > 0) {
  const ok = await stopShells(appPids, target.isolated ? APP_PATH : null, {
    graceMs: 5000,
    forceKillWait: force,
  });
  if (!ok) {
    fail('无法结束正在运行的旧 Hermit 壳，安装未完成（server 未被停止）');
  }
}

const paths = stagingPaths({ appPath: APP_PATH, pid: process.pid, nowMs: Date.now() });
const hadOld = existsSync(APP_PATH);
let backup = null;
try {
  backup = installBundle(paths);
} catch (error) {
  if (error?.rollbackFailed) {
    console.error(`[install] 替换 App 失败且恢复旧版本失败：${error.message}`);
    printManualSteps(error.backup ?? paths.backup);
    process.exit(exitCodeForOutcome('rollback_failed'));
  }
  console.error(`[install] 替换 App 失败：${error.message}`);
  if (hadOld) {
    console.error(`[install] 旧版本备份：${paths.backup}（若旧 App 不在 ${APP_PATH}，请按备份路径手工移回）`);
  }
  process.exit(exitCodeForOutcome('failed'));
}
log(`已安装到 ${APP_PATH}`);

let launchedAt = Date.now();
let logState = { offset: 0 };
try {
  logState = { offset: statSync(DESKTOP_LOG_FILE).size };
} catch {
  logState = { offset: 0 };
}

let expectedVersion = null;
let launchError = null;
try {
  expectedVersion = versionFromBundle(APP_PATH);
  log(`启动新版本（期望版本 ${expectedVersion}）`);
  launchedAt = Date.now();
  // Re-read the size right before launch so a slow write between the two calls
  // cannot hide the new server_attach line.
  try {
    logState = { offset: statSync(DESKTOP_LOG_FILE).size };
  } catch {
    logState = { offset: 0 };
  }
  await launchApp();
} catch (error) {
  launchError = error;
}

let result;
if (launchError || !expectedVersion) {
  result = {
    ok: false,
    reason: launchError ? `启动新 App 失败：${launchError.message}` : '无法读取新版本号',
  };
} else {
  result = await waitForAttach({
    expectedVersion,
    expectedPort: PORT,
    expectedMode,
    beforeServerPid,
    beforeIdentity,
    beforeIdle,
    logState,
    launchedAt,
    timeoutMs: 25_000,
  });
}

if (!result.ok) {
  console.error(`[install] 新版本 25s 内没有通过附着校验：${result.reason}`);
  printLogTail(DESKTOP_LOG_FILE, 'desktop.log');
  printLogTail(LOG_FILE, 'server.log');
  const code = await rollbackAfterFailure({ backup, hadOld, paths });
  process.exit(code);
}

const attachData = result.attach?.data ?? {};
if (expectedMode === 'adopted' && attachData.mode === 'spawned') {
  log(`安装前 server 空闲，旧壳退出时已结束旧 server；新 App 已自行拉起 server（pid=${result.serverPid}）`);
}
log(
  `附着校验通过：mode=${attachData.mode} appVersion=${attachData.appVersion} ` +
    `serverPid=${attachData.serverPid} serverPort=${attachData.serverPort} build=${result.buildId ?? '?'}`,
);

if (backup) {
  if (
    shouldKeepBackup({
      hadOld,
      hadServer,
      runtimeLauncher: beforeHealth.body?.runtimeLauncher,
      attachMode: attachData.mode,
    })
  ) {
    warn(`旧版本备份保留在 ${backup}（旧 server 仍以旧 App 二进制运行；确认旧 server 退出后可手工删除）`);
  } else {
    try {
      rmSync(backup, { recursive: true, force: true });
    } catch {
      warn(`未能删除备份 ${backup}，可手工清理`);
    }
  }
}
log(
  `完成：server pid=${result.serverPid} build=${result.buildId ?? '?'} ` +
    `app=${expectedVersion} mode=${attachData.mode} http://127.0.0.1:${PORT}`,
);
process.exit(exitCodeForOutcome('success'));
