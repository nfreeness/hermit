import path from 'node:path';
import { isHermitServerCommand } from '../../packages/platform/src/identity.ts';

/**
 * Pure decisions for the installer: target/launch selection, process
 * classification, attach validation, rollback and exit codes. `install.mjs`
 * only performs the I/O around these; keeping them here makes the rules
 * (including the B4 `serverPort` attach field) unit-testable without Electron.
 */

export const DEFAULT_APP_NAME = 'Hermit.app';
export const DEFAULT_APP_PATH = `/Applications/${DEFAULT_APP_NAME}`;

export const ISOLATION_ENV_KEYS = ['HERMIT_DESKTOP_HOME', 'HERMIT_DESKTOP_PORT', 'HERMIT_DESKTOP_USER_DATA'];

/** Environment passed to an isolated launch (LaunchServices drops custom vars). */
export const PASS_THROUGH_ENV_KEYS = [
  ...ISOLATION_ENV_KEYS,
  'HERMIT_DESKTOP_APP_PATH',
  'HERMIT_DESKTOP_STAGE_DIR',
  'HERMIT_DESKTOP_APP_NAME',
  'HERMIT_DESKTOP_DEV_HOME',
  'HERMIT_DESKTOP_DEV_PORT',
  'HERMIT_UPDATE_URL',
  'HERMIT_UPDATE_MOCK',
  'HERMIT_LOG_LEVEL',
  'CLAUDE_BIN',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
];

export const EXIT_CODES = Object.freeze({ ok: 0, failed: 1, rollbackFailed: 2 });

export function isolationEnvPresent(env = {}) {
  return ISOLATION_ENV_KEYS.some((key) => typeof env?.[key] === 'string' && env[key].trim() !== '');
}

/**
 * Target bundle selection. Isolated acceptance requires an explicit non-default
 * target so a forgotten `--app-path` can never replace /Applications/Hermit.app.
 */
export function resolveAppTarget({ appPathArg, env = {}, homeDir = '' } = {}) {
  const argTarget = typeof appPathArg === 'string' ? appPathArg.trim() : '';
  const envTarget = typeof env?.HERMIT_DESKTOP_APP_PATH === 'string' ? env.HERMIT_DESKTOP_APP_PATH.trim() : '';
  const explicit = Boolean(argTarget || envTarget);
  const raw = argTarget || envTarget || DEFAULT_APP_PATH;
  const appPath = path.resolve(raw);
  const defaultPath = path.resolve(DEFAULT_APP_PATH);
  const isolated = isolationEnvPresent(env);

  if (isolated && (!explicit || appPath === defaultPath || path.dirname(appPath) === '/Applications')) {
    return {
      ok: false,
      reason:
        '隔离环境（HERMIT_DESKTOP_*）下必须用 --app-path 或 HERMIT_DESKTOP_APP_PATH 指定 /Applications 之外的目标 App',
    };
  }
  if (!appPath.endsWith('.app')) {
    return { ok: false, reason: `目标 App 路径必须以 .app 结尾：${appPath}` };
  }
  if (appPath === path.parse(appPath).root || (homeDir && appPath === path.resolve(homeDir))) {
    return { ok: false, reason: `目标路径不安全：${appPath}` };
  }
  return {
    ok: true,
    appPath,
    appName: path.basename(appPath),
    parentDir: path.dirname(appPath),
    isolated,
    explicit,
    isDefault: appPath === defaultPath,
  };
}

/**
 * Shared command matcher from `@hermit/platform`. This file is pure policy
 * imported directly by Node tests/install scripts; the platform identity module
 * has no relative runtime imports so Node's type stripping can load it.
 */
export { isHermitServerCommand };

/** A running Hermit app main process (not the Electron-as-Node server). */
export function isAppMainCommand(command) {
  const normalized = String(command ?? '');
  if (isHermitServerCommand(normalized)) return false;
  return /(?:^|\s)\S*\.app\/Contents\/MacOS\/Hermit(?:\s|$)/.test(normalized);
}

export function isAppMainForPath(command, appPath) {
  const normalized = String(command ?? '');
  if (!isAppMainCommand(normalized)) return false;
  const prefix = `${path.resolve(appPath)}/Contents/MacOS/Hermit`;
  return normalized === prefix || normalized.startsWith(`${prefix} `);
}

/** Split `ps` rows into app-shell pids and Hermit server pids. */
export function classifyProcesses(rows = []) {
  const appPids = [];
  const serverPids = [];
  for (const row of rows) {
    if (!row || !Number.isInteger(row.pid) || typeof row.command !== 'string') continue;
    if (isHermitServerCommand(row.command)) {
      serverPids.push(row.pid);
    } else if (isAppMainCommand(row.command)) {
      appPids.push(row.pid);
    }
  }
  return { appPids, serverPids };
}

export function shellPidsForPath(rows = [], appPath) {
  return rows
    .filter((row) => row && Number.isInteger(row.pid) && isAppMainForPath(row.command, appPath))
    .map((row) => row.pid);
}

/**
 * Normal mode launches through LaunchServices (`open -a`). Isolated acceptance
 * spawns the bundle executable directly so HERMIT_DESKTOP_* variables survive.
 */
export function planLaunch({ appPath, isolated, env = {} }) {
  if (!isolated) {
    return { mode: 'open', command: 'open', args: ['-a', appPath], env: {} };
  }
  const picked = {};
  for (const key of PASS_THROUGH_ENV_KEYS) {
    const value = env?.[key];
    if (typeof value === 'string' && value !== '') picked[key] = value;
  }
  return {
    mode: 'spawn',
    command: path.join(appPath, 'Contents', 'MacOS', 'Hermit'),
    args: [],
    env: picked,
  };
}

/**
 * Launch the installed app as Electron even when the installer itself runs in
 * an Electron host that sets ELECTRON_RUN_AS_NODE (e.g. an agent terminal).
 */
export function appLaunchEnv(env = {}) {
  const next = { ...env };
  delete next.ELECTRON_RUN_AS_NODE;
  return next;
}

/** Staging and backup live beside the target bundle, never hardcoded /Applications. */
export function stagingPaths({ appPath, pid, nowMs }) {
  const parentDir = path.dirname(appPath);
  const appName = path.basename(appPath);
  return {
    parentDir,
    appName,
    staging: path.join(parentDir, `.${appName}.installing-${pid}`),
    backup: path.join(parentDir, `.${appName}.backup-${nowMs}`),
    stagingPrefix: `.${appName}.installing-`,
    backupPrefix: `.${appName}.backup-`,
  };
}

/**
 * Interrupted-swap recovery plan for the target's parent directory:
 * old staging dirs are removed, a missing target is restored from the newest
 * backup, and leftover backups beside an existing target are only warned about.
 */
export function planInterruptedRecovery({
  entries = [],
  appName,
  appExists,
  nowMs,
  mtimes = {},
  maxAgeMs = 3_600_000,
}) {
  const stagingPrefix = `.${appName}.installing-`;
  const backupPrefix = `.${appName}.backup-`;
  const removeStaging = entries.filter(
    (name) =>
      name.startsWith(stagingPrefix) &&
      typeof mtimes[name] === 'number' &&
      Number.isFinite(mtimes[name]) &&
      nowMs - mtimes[name] > maxAgeMs,
  );
  const backups = entries.filter((name) => name.startsWith(backupPrefix)).sort();
  if (backups.length === 0) {
    return { removeStaging, restoreBackup: null, warnBackups: [] };
  }
  if (appExists) {
    return { removeStaging, restoreBackup: null, warnBackups: backups };
  }
  return { removeStaging, restoreBackup: backups.at(-1), warnBackups: [] };
}

export function parseLogLines(text) {
  const lines = [];
  for (const raw of String(text ?? '').split('\n')) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      const value = JSON.parse(trimmed);
      if (value && typeof value === 'object' && !Array.isArray(value)) lines.push(value);
    } catch {
      /* non-JSON log line (legacy or truncated) */
    }
  }
  return lines;
}

/**
 * A new `server_attach` line from the installed app. `serverPort` is the
 * single field name shared with `desktop.localServer` (B4); a legacy `port`
 * field or another app version pid does not count.
 */
export function findMatchingAttach(logLines, { expectedVersion, expectedPort, serverPid, expectedMode }) {
  for (const line of logLines ?? []) {
    if (!line || line.msg !== 'server_attach') continue;
    const data = line.data;
    if (!data || typeof data !== 'object') continue;
    if (typeof expectedVersion !== 'string' || data.appVersion !== expectedVersion) continue;
    if (typeof expectedPort !== 'number' || data.serverPort !== expectedPort) continue;
    if (typeof serverPid === 'number' && data.serverPid !== serverPid) continue;
    if (expectedMode && data.mode !== expectedMode) continue;
    return line;
  }
  return null;
}

/**
 * One poll of the post-install attach check. Returns `done:true` only when the
 * new shell is running from the target path, health answers, the server pid
 * stayed the same (when there was one before) and the new desktop.log line
 * proves this app version attached to that server in the expected mode.
 *
 * A legacy shell exits gracefully only after stopping its own server. When the
 * pre-install server had no active runs/tasks/terminals (`beforeIdle: true`),
 * accept the new shell's spawned server instead of rolling back; busy servers
 * still require the original pid so an interruption is never hidden.
 */
export function evaluateAttach({
  shellRunning,
  health,
  logLines,
  expectedVersion,
  expectedPort,
  expectedMode,
  beforeServerPid = null,
  identityMatches,
  beforeIdle = false,
}) {
  if (!shellRunning) {
    return { done: false, reason: '新 App 壳进程尚未运行或命令行不指向目标 App' };
  }
  if (!health?.ok) {
    const status = health?.status ? `HTTP ${health.status}` : '无应答';
    return { done: false, reason: `健康检查未通过（${status}）` };
  }
  const body = health.body ?? {};
  if (body.app !== 'hermit') {
    return { done: false, reason: '健康应答不是 Hermit' };
  }
  const healthPid = typeof body.pid === 'number' && Number.isFinite(body.pid) ? body.pid : null;
  if (healthPid === null) {
    return { done: false, reason: '健康应答缺少 pid' };
  }
  if (beforeServerPid !== null && beforeServerPid !== undefined) {
    if (healthPid !== beforeServerPid) {
      if (beforeIdle === true) {
        const spawned = findMatchingAttach(logLines, {
          expectedVersion,
          expectedPort,
          serverPid: healthPid,
          expectedMode: 'spawned',
        });
        if (!spawned) {
          return {
            done: false,
            reason: `server pid 已变化（${healthPid} != ${beforeServerPid}），等待新 server 的 spawned 附着`,
          };
        }
        return {
          done: true,
          attach: spawned,
          serverPid: healthPid,
          buildId: typeof body.buildId === 'string' ? body.buildId : (spawned.data?.serverBuildId ?? null),
        };
      }
      return { done: false, reason: `server pid 已变化（${healthPid} != ${beforeServerPid}）` };
    }
    if (identityMatches === false) {
      return { done: false, reason: `server pid=${healthPid} 的进程身份与安装前不一致` };
    }
  }
  const attach = findMatchingAttach(logLines, {
    expectedVersion,
    expectedPort,
    serverPid: healthPid,
    expectedMode,
  });
  if (!attach) {
    return {
      done: false,
      reason: `desktop.log 尚未出现匹配的 server_attach（appVersion=${expectedVersion} serverPid=${healthPid} serverPort=${expectedPort} mode=${expectedMode}）`,
    };
  }
  return {
    done: true,
    attach,
    serverPid: healthPid,
    buildId: typeof body.buildId === 'string' ? body.buildId : (attach.data?.serverBuildId ?? null),
  };
}

export function planRollback({ hadOld, backupExists }) {
  if (!hadOld) {
    return {
      action: 'none',
      restoreBackup: false,
      restartOld: false,
      exitCode: EXIT_CODES.failed,
      reason: 'no_previous_app',
    };
  }
  if (!backupExists) {
    return {
      action: 'manual',
      restoreBackup: false,
      restartOld: false,
      exitCode: EXIT_CODES.rollbackFailed,
      reason: 'backup_missing',
    };
  }
  return {
    action: 'restore',
    restoreBackup: true,
    restartOld: true,
    exitCode: EXIT_CODES.failed,
    reason: 'restore_previous_app',
  };
}

export function exitCodeForOutcome(outcome) {
  if (outcome === 'success' || outcome === 'dry-run') return EXIT_CODES.ok;
  if (outcome === 'rollback_failed' || outcome === 'backup_missing') return EXIT_CODES.rollbackFailed;
  return EXIT_CODES.failed;
}

/**
 * Keep the old bundle while an adopted server still runs its old binary.
 * A Node-launched server lives in `<home>/runtime` and keeps running from
 * there after the app bundle is replaced, so the old bundle is not needed;
 * Electron-launched servers (or legacy health without runtimeLauncher) still
 * execute the binary inside the old app bundle.
 */
export function shouldKeepBackup({ hadOld, hadServer, runtimeLauncher, attachMode }) {
  if (!hadOld || !hadServer) return false;
  if (attachMode === 'spawned') return false;
  return runtimeLauncher !== 'node';
}

export function manualRollbackSteps({ appPath, backupPath, isolated = false }) {
  const appName = path.basename(appPath);
  const launch = isolated
    ? `用同样的 HERMIT_DESKTOP_* 环境变量直接运行 "${path.join(appPath, 'Contents', 'MacOS', 'Hermit')}"`
    : `open -a "${appPath}"`;
  return [
    `1. 结束新版本 ${appName} 的壳进程（托盘退出或 SIGTERM；不要停止 server）`,
    `2. 移回旧版本：rm -rf "${appPath}" && mv "${backupPath}" "${appPath}"`,
    `3. 重新启动旧版本：${launch}`,
  ];
}

export function dryRunLines({
  appPath,
  source,
  appPids = [],
  beforeHealth = null,
  hadServer = false,
  isolated = false,
  force = false,
}) {
  const lines = [];
  lines.push('--dry-run：不会退出、替换或启动任何东西。将执行：');
  let step = 1;
  if (appPids.length > 0) {
    lines.push(
      `  ${step++}. 退出 Hermit 壳（pid=${appPids.join(', ')}）：先 SIGTERM，未退出再 SIGKILL${
        force ? '（--force 跳过优雅等待）' : ''
      }；壳退出不会影响 server`,
    );
  } else {
    lines.push(`  ${step++}. 当前没有运行中的 Hermit 壳`);
  }
  lines.push(
    `  ${step++}. 保持 server 运行，运行中的会话与任务继续：不发送停止信号、不等端口释放、不回收其子进程${
      hadServer && (beforeHealth?.body?.pid ?? beforeHealth?.pid)
        ? `（当前 server pid=${beforeHealth?.body?.pid ?? beforeHealth?.pid}）`
        : ''
    }`,
  );
  lines.push(`  ${step++}. ditto ${source} 到 ${path.dirname(appPath)} 的临时目录，校验签名后替换 ${appPath}`);
  lines.push(
    `  ${step++}. 启动新 App${
      isolated ? '（直接 spawn 并显式传递 HERMIT_DESKTOP_* 隔离环境变量）' : ''
    }，等待并校验附着：desktop.log 的新 server_attach 需匹配 appVersion/serverPid/serverPort/mode，server pid 不变且健康（安装前空闲时允许新 App 拉起新 server）`,
  );
  lines.push(`  ${step++}. 校验失败时结束新壳、恢复旧 App 并重启，退出码 1；回滚失败退出码 2`);
  if (force) lines.push('  --force：只跳过等待旧壳优雅退出，不代表中断会话或任务。');
  return lines;
}
