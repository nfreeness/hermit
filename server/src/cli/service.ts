import os from 'node:os';
import path from 'node:path';
import type { ServiceDefinitionOptions, ServiceStatus } from '@hermit/platform';
import { nodeBinaryPath } from '@hermit/runtime/manifest';
import { loginShellPath } from '@hermit/runtime/paths';
import { alignRuntimeLinks, layoutCompatible, layoutIsComplete, type RuntimeLayout } from '@hermit/runtime/runtime';
import { CLI_EXIT, CliError } from './errors.js';
import type { CliContext, CliOutcome } from './context.js';
import { stopCore } from './lifecycle.js';
import { loadInstalledLayout, probeHealth } from './runtimeState.js';

const UNSUPPORTED_REASONS = new Set(['no_systemd', 'no_launchd', 'no_schtasks']);

function serviceKind(ctx: CliContext, status: ServiceStatus | null): string {
  return status?.kind ?? ctx.host.service.kind ?? 'unknown';
}

function serviceLabelOf(ctx: CliContext, status: ServiceStatus | null): string {
  const label = status?.label || ctx.host.service.label;
  return label || 'unknown';
}

function baseFields(
  ctx: CliContext,
  status: ServiceStatus | null,
): {
  state: string;
  kind: string;
  label: string;
  managedRunning: boolean;
  lastResult: string | null;
  pid?: number;
  reason?: string;
} {
  const kind = serviceKind(ctx, status);
  const label = serviceLabelOf(ctx, status);
  return {
    state: status?.state ?? 'unavailable',
    kind,
    label,
    managedRunning: status?.managedRunning === true,
    lastResult: status?.lastResult ?? null,
    ...(status?.pid !== undefined ? { pid: status.pid } : {}),
    ...(status?.reason ? { reason: status.reason } : {}),
  };
}

function unsupportedMessage(reason: string): string {
  if (reason === 'no_systemd') return '当前系统没有可用的用户级 systemd，无法使用系统服务托管（no_systemd）';
  if (reason === 'no_launchd') return '当前系统无法访问 launchd，无法使用系统服务托管（no_launchd）';
  if (reason === 'no_schtasks') return '当前系统无法访问任务计划程序，无法使用系统服务托管（no_schtasks）';
  return `当前平台不支持或无法访问系统服务（${reason}）`;
}

function statusError(ctx: CliContext, status: ServiceStatus, code: string): CliError {
  const fields = baseFields(ctx, status);
  const reason = status.reason ?? status.state;
  if (status.state === 'unsupported') {
    return new CliError('service_unsupported', unsupportedMessage(reason), CLI_EXIT.UNSUPPORTED, {
      reason,
      details: { ...fields, reason },
    });
  }
  return new CliError(code, `无法读取系统服务状态（${reason}）`, CLI_EXIT.FAILED, {
    reason,
    details: { ...fields, reason },
  });
}

function actionFailure(
  ctx: CliContext,
  status: ServiceStatus | null,
  action: 'install' | 'uninstall',
  reason: string,
): CliError {
  const fields = baseFields(ctx, status);
  if (UNSUPPORTED_REASONS.has(reason)) {
    return new CliError('service_unsupported', unsupportedMessage(reason), CLI_EXIT.UNSUPPORTED, {
      reason,
      details: { ...fields, reason },
    });
  }
  const text =
    reason === 'access_denied'
      ? `权限不足，无法${action === 'install' ? '安装' : '卸载'}系统服务（access_denied）`
      : reason === 'write_failed'
        ? '无法写入系统服务配置文件（write_failed）'
        : reason === 'not_installed'
          ? '系统服务尚未安装（not_installed）'
          : `${action === 'install' ? '安装' : '卸载'}系统服务失败（${reason}）`;
  return new CliError(
    action === 'install' ? 'service_install_failed' : 'service_uninstall_failed',
    text,
    CLI_EXIT.FAILED,
    {
      reason,
      details: { ...fields, reason },
    },
  );
}

function requireServiceLayout(ctx: CliContext): RuntimeLayout {
  let layout: RuntimeLayout | null;
  try {
    layout = loadInstalledLayout(ctx);
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError('runtime_incomplete', '读取已安装运行时失败', CLI_EXIT.FAILED, {
      reason: 'runtime_incomplete',
    });
  }
  if (!layout) {
    throw new CliError('runtime_incomplete', '尚未安装便携运行时（请先运行 hermit install）', CLI_EXIT.FAILED, {
      reason: 'not_installed',
    });
  }
  if (!layoutIsComplete(layout) || !layoutCompatible(layout, ctx.io.platform, ctx.io.arch)) {
    throw new CliError('runtime_incomplete', '当前运行时与当前平台/架构不兼容或不完整', CLI_EXIT.FAILED, {
      reason: 'runtime_incomplete',
    });
  }
  if (layout.launcher !== 'node') {
    throw new CliError(
      'service_target_incompatible',
      '当前运行时仅支持 Electron 启动器，无法由系统服务托管；请改用 Node 运行时归档或桌面壳',
      CLI_EXIT.UNSUPPORTED,
      { reason: 'electron_only' },
    );
  }
  const links = alignRuntimeLinks(layout, {
    platform: ctx.io.platform,
    log: (msg, data) => ctx.log(msg, data),
  });
  if (links.failed.length > 0) {
    throw new CliError(
      'runtime_link_update_failed',
      '更新运行时链接失败（runtime/current 或 node/current）',
      CLI_EXIT.FAILED,
      {
        reason: links.failed[0].reason,
      },
    );
  }
  return layout;
}

function serviceEnvironment(ctx: CliContext): Record<string, string> {
  const claudeConfigDir = ctx.io.env.CLAUDE_CONFIG_DIR?.trim();
  const codexHome = ctx.io.env.CODEX_HOME?.trim();
  return {
    PATH: loginShellPath({ platform: ctx.io.platform, env: ctx.io.env }),
    PORT: String(ctx.paths.port),
    HOST: '::',
    HERMIT_STATE_DIR: ctx.paths.home,
    HERMIT_CONFIG_FILE: ctx.paths.configFile,
    HERMIT_OWNER: 'cli',
    HERMIT_KEEP_AWAKE: '1',
    HERMIT_SERVICE_MANAGED: '1',
    HERMIT_LOG_FILE: ctx.paths.logFile,
    ...(claudeConfigDir ? { CLAUDE_CONFIG_DIR: claudeConfigDir } : {}),
    ...(codexHome ? { CODEX_HOME: codexHome } : {}),
  };
}

function serviceDefinition(ctx: CliContext): ServiceDefinitionOptions {
  const home = ctx.paths.home;
  const userId =
    ctx.io.env.USERNAME ||
    ctx.io.env.USER ||
    (() => {
      try {
        return os.userInfo().username;
      } catch {
        return '';
      }
    })();
  return {
    nodePath: path.join(home, 'runtime', 'node', 'current', nodeBinaryPath(ctx.io.platform)),
    entryPath: path.join(home, 'runtime', 'current', 'server', 'src', 'index.ts'),
    workingDirectory: path.join(home, 'runtime', 'current', 'server'),
    logsDir: ctx.paths.logsDir,
    env: serviceEnvironment(ctx),
    description: 'Hermit Local Server',
    ...(ctx.io.platform === 'win32' && userId ? { userId } : {}),
  };
}

async function readServiceStatus(ctx: CliContext): Promise<ServiceStatus> {
  try {
    return await ctx.host.service.status();
  } catch {
    return {
      state: 'unavailable',
      kind: ctx.host.service.kind,
      label: ctx.host.service.label,
      reason: 'status_failed',
    };
  }
}

async function installServiceInto(ctx: CliContext): Promise<{ outcome: CliOutcome; status: ServiceStatus }> {
  const service = ctx.host.service;
  const initial = await readServiceStatus(ctx);
  const kind = serviceKind(ctx, initial);
  const label = serviceLabelOf(ctx, initial);
  ctx.log('service_install_requested', { kind, label });
  if (initial.state === 'unsupported' || initial.state === 'unavailable') {
    ctx.log('service_install_failed', { kind, label, reason: initial.reason ?? initial.state });
    throw statusError(ctx, initial, 'service_unavailable');
  }
  requireServiceLayout(ctx);
  const probe = await probeHealth(ctx.paths);
  const serverRunning = probe.state === 'running' || probe.state === 'unauthorized';
  const alreadyManaged = initial.state === 'installed_enabled' && initial.managedRunning === true;
  let nextStatus: ServiceStatus = initial;
  let changed = false;
  if (!alreadyManaged) {
    const result = await service.install(serviceDefinition(ctx));
    if (!result.ok) {
      const reason = result.reason ?? 'command_failed';
      ctx.log('service_install_failed', { kind, label, reason });
      throw actionFailure(ctx, result.status ?? initial, 'install', reason);
    }
    nextStatus = result.status ?? { state: 'installed_enabled', kind: initial.kind ?? null, label };
    changed = true;
  }
  const handoverDeferred = !alreadyManaged && nextStatus.state === 'installed_enabled' && serverRunning;
  if (handoverDeferred) {
    ctx.log('service_handover_deferred', { reason: 'server_running' });
  }
  ctx.log('service_installed', {
    kind,
    label,
    ...(handoverDeferred ? { handover: 'deferred' } : {}),
  });
  const fields = baseFields(ctx, nextStatus);
  const serviceFile = service.serviceFilePath();
  const data: Record<string, unknown> = {
    action: 'install',
    ...fields,
    serverRunning,
    changed,
    alreadyEnabled: !changed,
    handoverDeferred,
  };
  const lines: string[] = [];
  if (nextStatus.state === 'installed_enabled') {
    lines.push(
      changed
        ? '已开启系统服务托管：登录时自动启动本地服务，崩溃时由系统自动重启；显式停止后保持停止。'
        : '系统服务已启用，无需重复安装；登录时自动启动本地服务，崩溃时由系统自动重启；显式停止后保持停止。',
    );
  } else {
    lines.push(`系统服务当前状态：${nextStatus.state}（未启用自动启动）`);
  }
  lines.push(`服务类型：${fields.kind}；名称：${fields.label}`);
  if (serviceFile) lines.push(`服务文件：${serviceFile}`);
  if (handoverDeferred) {
    lines.push('当前运行中的本地服务不会被中断；下次启动或切换版本后由系统服务托管。');
  }
  lines.push('关闭：hermit service uninstall；查看状态：hermit service status');
  return {
    status: nextStatus,
    outcome: {
      ok: true,
      exitCode: CLI_EXIT.OK,
      lines,
      data,
      logFields: nextStatus.pid !== undefined ? { pid: nextStatus.pid } : {},
    },
  };
}

async function uninstallServiceFrom(ctx: CliContext): Promise<CliOutcome> {
  const service = ctx.host.service;
  const initial = await readServiceStatus(ctx);
  const kind = serviceKind(ctx, initial);
  const label = serviceLabelOf(ctx, initial);
  ctx.log('service_uninstall_requested', { kind, label });
  if (initial.state === 'unsupported' || initial.state === 'unavailable') {
    ctx.log('service_uninstall_failed', { kind, label, reason: initial.reason ?? initial.state });
    throw statusError(ctx, initial, 'service_unavailable');
  }
  if (initial.state === 'not_installed') {
    ctx.log('service_uninstalled', { kind, label, result: 'not_installed' });
    const fields = baseFields(ctx, initial);
    return {
      ok: true,
      exitCode: CLI_EXIT.OK,
      lines: [`系统服务未安装（${kind} ${label}），无需卸载`],
      data: {
        action: 'uninstall',
        ...fields,
        changed: false,
        serviceStopped: false,
        serverRunning: false,
      },
    };
  }
  const probe = await probeHealth(ctx.paths);
  const serverRunning = probe.state === 'running' || probe.state === 'unauthorized';
  const managedRunning = initial.managedRunning === true;
  let serviceStopped = false;
  let stopData: Record<string, unknown> | null = null;
  if (managedRunning) {
    try {
      const stopped = await stopCore(ctx);
      serviceStopped = stopped.result.method !== 'none';
      stopData = stopped.data;
    } catch (error) {
      const reason = error instanceof CliError ? (error.reason ?? error.code) : 'stop_failed';
      ctx.log('service_uninstall_failed', { kind, label, reason });
      throw error;
    }
  }
  const result = await service.uninstall();
  if (!result.ok) {
    const reason = result.reason ?? 'command_failed';
    ctx.log('service_uninstall_failed', { kind, label, reason });
    throw actionFailure(ctx, result.status ?? initial, 'uninstall', reason);
  }
  const nextStatus = result.status ?? { state: 'not_installed', kind: initial.kind ?? null, label };
  ctx.log('service_uninstalled', {
    kind,
    label,
    ...(serviceStopped ? { stopped: true } : {}),
  });
  const detachedRunning = serverRunning && !managedRunning;
  const fields = baseFields(ctx, nextStatus);
  const lines: string[] = [];
  if (managedRunning) {
    lines.push(
      serviceStopped
        ? '已关闭系统服务托管并停止本地服务；登录时不再自动启动。'
        : '已关闭系统服务托管；本地服务未运行，登录时不再自动启动。',
    );
  } else if (detachedRunning) {
    lines.push('已关闭系统服务托管；当前运行中的本地服务未受影响，登录时不再自动启动。');
  } else {
    lines.push('已关闭系统服务托管；登录时不再自动启动。');
  }
  lines.push(`服务类型：${fields.kind}；名称：${fields.label}`);
  if (detachedRunning) lines.push('提示：未停止当前本地服务；需要停止请运行 hermit stop。');
  return {
    ok: true,
    exitCode: CLI_EXIT.OK,
    lines,
    data: {
      action: 'uninstall',
      ...fields,
      managedRunning: false,
      changed: true,
      serviceStopped,
      detachedServerRunning: detachedRunning,
      ...(stopData ? { stop: stopData } : {}),
    },
  };
}

async function serviceStatus(ctx: CliContext): Promise<CliOutcome> {
  const status = await readServiceStatus(ctx);
  const fields = baseFields(ctx, status);
  if (status.state === 'unsupported' || status.state === 'unavailable') {
    throw statusError(ctx, status, 'service_unavailable');
  }
  const probe = await probeHealth(ctx.paths);
  const serverRunning = probe.state === 'running' || probe.state === 'unauthorized';
  const serverPid = probe.health?.pid ?? null;
  const pidMatches = status.pid === undefined || (serverPid !== null && status.pid === serverPid);
  const serviceManaged = status.state === 'installed_enabled' && status.managedRunning === true && pidMatches;
  const handoverDeferred = status.state === 'installed_enabled' && serverRunning && !serviceManaged;
  const stateText: Record<string, string> = {
    not_installed: '未安装（登录时不会自动启动）',
    installed_disabled: '已安装但未启用（登录时不会自动启动）',
    installed_enabled: '已启用（登录时自动启动，崩溃自动重启；显式停止后保持停止）',
  };
  const lines: string[] = [`系统服务：${stateText[status.state] ?? status.state}`];
  lines.push(`服务类型：${fields.kind}；名称：${fields.label}`);
  if (status.state === 'installed_enabled') {
    lines.push(
      `托管进程：${status.managedRunning === true ? `运行中${status.pid !== undefined ? ` pid=${status.pid}` : ''}` : '未运行'}${status.lastResult ? `；上次结果=${status.lastResult}` : ''}`,
    );
    if (serviceManaged) {
      lines.push('当前本地服务：由系统服务托管运行');
    } else if (serverRunning) {
      lines.push('当前本地服务：由桌面应用或手动启动，非系统服务托管（下次启动或切换版本后由系统服务托管）');
    } else {
      lines.push('当前本地服务：未运行；可运行 hermit start 由系统服务启动');
    }
  } else if (status.state === 'installed_disabled') {
    lines.push('可通过 hermit service install 重新启用');
  }
  return {
    ok: true,
    exitCode: CLI_EXIT.OK,
    lines,
    data: {
      action: 'status',
      ...fields,
      serverRunning,
      serverPid,
      serviceManaged,
      handoverDeferred,
    },
  };
}

export async function installService(ctx: CliContext): Promise<CliOutcome> {
  return (await installServiceInto(ctx)).outcome;
}

export async function runService(ctx: CliContext): Promise<CliOutcome> {
  const sub = ctx.args.positionals[0];
  if (sub === 'install') return installService(ctx);
  if (sub === 'uninstall') return uninstallServiceFrom(ctx);
  if (sub === 'status') return serviceStatus(ctx);
  throw new CliError('usage', '用法：hermit service install|uninstall|status', CLI_EXIT.USAGE, { reason: 'usage' });
}

export async function runCleanup(_ctx: CliContext): Promise<never> {
  throw new CliError('cleanup_unsupported', '旧运行时清理尚未启用（cleanup 将在后续版本提供）', CLI_EXIT.UNSUPPORTED, {
    reason: 'not_implemented',
  });
}
