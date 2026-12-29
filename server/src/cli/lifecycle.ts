import { alignRuntimeLinks, layoutCompatible, type RuntimeLayout } from '@hermit/runtime/runtime';
import type { StopResult } from '@hermit/runtime/localServer';
import { CLI_EXIT, CliError, errorCodeOf } from './errors.js';
import { CLI_STOP_WAIT_MS, createCliLocalServer, type CliContext, type CliOutcome } from './context.js';
import {
  loadInstalledLayout,
  probeHealth,
  readCliInstanceSummary,
  readCliUpgradeState,
  type CliHealth,
} from './runtimeState.js';

interface StopSummary {
  data: Record<string, unknown>;
  lines: string[];
}

function countsDetails(result: {
  activeRuns?: number;
  activeTasks?: number;
  activeTerminals?: number;
}): Record<string, number> {
  const details: Record<string, number> = {};
  if (result.activeRuns !== undefined) details.activeRuns = result.activeRuns;
  if (result.activeTasks !== undefined) details.activeTasks = result.activeTasks;
  if (result.activeTerminals !== undefined) details.activeTerminals = result.activeTerminals;
  return details;
}

function formatCounts(result: { activeRuns?: number; activeTasks?: number; activeTerminals?: number }): string {
  return `activeRuns=${result.activeRuns ?? '?'} activeTasks=${result.activeTasks ?? '?'} activeTerminals=${result.activeTerminals ?? '?'}`;
}

const STOP_REASON_TEXT: Record<string, string> = {
  external: '服务不由本机管理，未执行停止',
  token_mismatch: '令牌不匹配，无法通过本机 owner API 停止服务',
  local_owner_required: '仅本机 owner 可停止服务',
  unverifiable: '无法核验服务身份，保守拒绝停止',
  identity_mismatch: '进程身份不匹配，拒绝停止',
  drain_timeout: '等待服务排空超时',
  timeout: '等待服务停止超时',
  signal_failed: '发送停止信号失败',
};

function stopFailure(result: StopResult): CliError {
  const reason = result.reason ?? 'stop_failed';
  const details = countsDetails(result);
  const text = STOP_REASON_TEXT[reason] ?? `停止失败（${reason}）`;
  const message =
    result.reason === 'busy'
      ? `服务正忙（${formatCounts(result)}）；未停止`
      : Object.keys(details).length > 0 && (reason === 'unverifiable' || reason === 'drain_timeout')
        ? `${text}（${formatCounts(result)}）`
        : text;
  return new CliError('stop_failed', message, CLI_EXIT.FAILED, { reason, details });
}

function startFailure(error: unknown): CliError {
  const code = errorCodeOf(error) ?? 'start_failed';
  const message = error instanceof Error ? error.message : '';
  if (code === 'runtime_launcher_unavailable') {
    return new CliError(
      code,
      '当前运行时仅支持 Electron 启动器；CLI 无法直接启动，请使用包含 Node 运行时的归档升级或使用桌面壳',
      CLI_EXIT.UNSUPPORTED,
      { reason: code },
    );
  }
  if (code === 'runtime_node_missing' || code === 'runtime_node_incompatible' || code === 'runtime_incomplete') {
    return new CliError(code, message || '当前运行时缺少可用的 Node 运行时', CLI_EXIT.FAILED, { reason: code });
  }
  const text = message || `启动失败（${code}）`;
  return new CliError(code, text, CLI_EXIT.FAILED, { reason: code });
}

/** Precheck the selected layout when no server is reachable yet. */
function precheckSpawnLayout(ctx: CliContext): RuntimeLayout | null {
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
  if (!layoutCompatible(layout, ctx.io.platform, ctx.io.arch)) {
    throw new CliError('runtime_incomplete', '当前运行时与当前平台/架构不兼容或不完整', CLI_EXIT.FAILED, {
      reason: 'runtime_incomplete',
    });
  }
  if (layout.launcher !== 'node') {
    throw new CliError(
      'runtime_launcher_unavailable',
      '当前运行时仅支持 Electron 启动器；CLI 无法直接启动，请使用包含 Node 运行时的归档升级或使用桌面壳',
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

async function startCore(ctx: CliContext): Promise<{ data: Record<string, unknown>; lines: string[] }> {
  const probe = await probeHealth(ctx.paths);
  if (probe.state === 'down' || probe.state === 'foreign') {
    try {
      precheckSpawnLayout(ctx);
    } catch (error) {
      const cliError =
        error instanceof CliError
          ? error
          : new CliError('runtime_incomplete', '读取已安装运行时失败', CLI_EXIT.FAILED, {
              reason: 'runtime_incomplete',
            });
      ctx.log('cli_start', { ok: false, reason: cliError.reason ?? cliError.code });
      throw cliError;
    }
  }
  const server = createCliLocalServer(ctx);
  let mode: 'adopted' | 'spawned' | 'external';
  try {
    mode = await server.start();
  } catch (error) {
    const cliError = startFailure(error);
    ctx.log('cli_start', { ok: false, reason: cliError.reason ?? cliError.code });
    throw cliError;
  }
  const health = (await server.health()) ?? (await probeHealth(ctx.paths)).health;
  if (!health) {
    ctx.log('cli_start', { ok: false, reason: 'health_unavailable' });
    throw new CliError('start_failed', '服务已启动但健康检查失败', CLI_EXIT.FAILED, { reason: 'health_unavailable' });
  }
  const pid = health.pid ?? server.identitySnapshot().pid ?? null;
  const port = ctx.paths.port;
  const url = `http://127.0.0.1:${port}`;
  const buildKey = health.runtimeBuildKey ?? null;
  const managedBy = server.managedBy;
  ctx.log('cli_start', {
    ok: true,
    mode,
    managedBy,
    ...(pid !== null ? { pid } : {}),
    ...(buildKey ? { buildKey } : {}),
  });
  const data: Record<string, unknown> = {
    mode,
    managedBy,
    serviceManaged: managedBy === 'service',
    adopted: mode === 'adopted',
    pid,
    port,
    url,
    buildId: health.buildId ?? null,
    buildKey,
    launcher: health.runtimeLauncher ?? null,
    platform: health.runtimePlatform ?? null,
    arch: health.runtimeArch ?? null,
  };
  const lines = [
    mode === 'adopted'
      ? `已附着到运行中的本地服务（pid=${pid ?? '?'}，端口=${port}）`
      : `本地服务已启动（pid=${pid ?? '?'}，端口=${port}）`,
    managedBy === 'service'
      ? '托管方式：系统服务（登录自启，崩溃由系统自动重启）'
      : '托管方式：当前命令行会话直接启动（detached）',
    `访问地址：${url}`,
    `运行时：buildId=${health.buildId ?? '?'} buildKey=${buildKey ?? '?'} launcher=${health.runtimeLauncher ?? '?'}`,
  ];
  return { data, lines };
}

function transientStopFailure(result: StopResult): boolean {
  if (result.ok) return false;
  if (result.reason === 'timeout' || result.reason === 'drain_timeout' || result.reason === 'unverifiable') {
    return true;
  }
  return (
    result.reason === 'busy' &&
    result.activeRuns === undefined &&
    result.activeTasks === undefined &&
    result.activeTerminals === undefined
  );
}

async function stopWithTransientRetry(
  server: ReturnType<typeof createCliLocalServer>,
  confirm: boolean,
): Promise<StopResult> {
  let result = await server.stop({ confirm, waitMs: CLI_STOP_WAIT_MS });
  for (let attempt = 0; attempt < 2 && transientStopFailure(result); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)));
    result = await server.stop({ confirm, waitMs: CLI_STOP_WAIT_MS });
  }
  return result;
}

export async function stopCore(ctx: CliContext): Promise<StopSummary & { result: StopResult }> {
  const server = createCliLocalServer(ctx);
  let result = await stopWithTransientRetry(server, false);
  if (!result.ok && result.reason === 'busy') {
    if (ctx.args.force || ctx.args.confirm) {
      result = await stopWithTransientRetry(server, true);
    } else if (ctx.io.isTty) {
      const accepted = await ctx.io.confirm(`[hermit] 服务正忙（${formatCounts(result)}），确认停止？[y/N] `);
      if (accepted) {
        result = await stopWithTransientRetry(server, true);
      } else {
        const counts = countsDetails(result);
        ctx.log('cli_stop', {
          ok: false,
          reason: 'busy',
          ...(result.pid !== undefined ? { pid: result.pid } : {}),
          ...counts,
        });
        throw new CliError(
          'busy',
          `服务正忙（${formatCounts(result)}）；未停止。可稍后重试或使用 --force 确认停止`,
          CLI_EXIT.FAILED,
          { reason: 'busy', details: counts },
        );
      }
    } else {
      const counts = countsDetails(result);
      ctx.log('cli_stop', {
        ok: false,
        reason: 'busy',
        ...(result.pid !== undefined ? { pid: result.pid } : {}),
        ...counts,
      });
      throw new CliError(
        'busy',
        `服务正忙（${formatCounts(result)}）；未停止。非交互环境请使用 --force 确认停止`,
        CLI_EXIT.FAILED,
        { reason: 'busy', details: counts },
      );
    }
  }
  if (!result.ok) {
    const error = stopFailure(result);
    ctx.log('cli_stop', {
      ok: false,
      reason: error.reason ?? 'stop_failed',
      ...(result.pid !== undefined ? { pid: result.pid } : {}),
      ...countsDetails(result),
    });
    throw error;
  }
  const method = result.method ?? 'none';
  const alreadyStopped = method === 'none';
  ctx.log('cli_stop', {
    ok: true,
    method,
    ...(result.pid !== undefined ? { pid: result.pid } : {}),
    ...(alreadyStopped ? { reason: 'not_running' } : {}),
  });
  const data: Record<string, unknown> = {
    stopped: true,
    alreadyStopped,
    pid: result.pid ?? null,
    method,
    waitedMs: result.waitedMs,
  };
  const lines = alreadyStopped
    ? [result.pid !== undefined ? `本地服务未运行（已清理记录 pid=${result.pid}）` : '本地服务未运行（无需停止）']
    : [`本地服务已停止（pid=${result.pid ?? '?'}，方式=${method}）`];
  return { data, lines, result };
}

export async function runStart(ctx: CliContext): Promise<CliOutcome> {
  const { data, lines } = await startCore(ctx);
  return {
    ok: true,
    exitCode: CLI_EXIT.OK,
    lines,
    data,
    logFields: {
      ...(typeof data.buildKey === 'string' ? { buildKey: data.buildKey } : {}),
      ...(typeof data.pid === 'number' ? { pid: data.pid } : {}),
    },
  };
}

export async function runStop(ctx: CliContext): Promise<CliOutcome> {
  const { data, lines } = await stopCore(ctx);
  return {
    ok: true,
    exitCode: CLI_EXIT.OK,
    lines,
    data,
    logFields: typeof data.pid === 'number' ? { pid: data.pid } : {},
  };
}

export async function runRestart(ctx: CliContext): Promise<CliOutcome> {
  const stop = await stopCore(ctx);
  let started: { data: Record<string, unknown>; lines: string[] };
  try {
    started = await startCore(ctx);
  } catch (error) {
    if (error instanceof CliError) {
      error.details = { ...(error.details ?? {}), stopped: stop.data };
    }
    throw error;
  }
  return {
    ok: true,
    exitCode: CLI_EXIT.OK,
    lines: [...stop.lines, ...started.lines],
    data: {
      ...started.data,
      restarted: true,
      stop: stop.data,
    },
    logFields: {
      ...(typeof started.data.buildKey === 'string' ? { buildKey: started.data.buildKey } : {}),
      ...(typeof started.data.pid === 'number' ? { pid: started.data.pid } : {}),
    },
  };
}

function summarizeActive(active: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!active) return null;
  return {
    buildId: active.buildId ?? null,
    buildKey: active.buildKey ?? null,
    runtimeDir: active.runtimeDir ?? null,
    appVersion: active.appVersion ?? null,
    builtAt: active.builtAt ?? null,
    platform: active.platform ?? null,
    arch: active.arch ?? null,
    observedAt: active.observedAt ?? null,
    ...(typeof active.pid === 'number' ? { pid: active.pid } : {}),
    ...(typeof active.bootId === 'string' ? { bootId: active.bootId } : {}),
  };
}

function summarizePending(pending: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!pending) return null;
  const target = (pending.target as Record<string, unknown> | undefined) ?? {};
  return {
    target: {
      buildId: target.buildId ?? null,
      buildKey: target.buildKey ?? null,
      runtimeDir: target.runtimeDir ?? null,
    },
    status: pending.status ?? null,
    attempts: pending.attempts ?? null,
    nextEligibleAt: pending.nextEligibleAt ?? null,
    registeredAt: pending.registeredAt ?? null,
    ...(pending.lastAttempt ? { lastAttempt: pending.lastAttempt } : {}),
  };
}

async function serviceSummary(ctx: CliContext): Promise<Record<string, unknown>> {
  try {
    const status = await ctx.host.service.status();
    return {
      state: status.state,
      kind: status.kind,
      label: status.label,
      ...(status.reason ? { reason: status.reason } : {}),
      ...(status.running !== undefined ? { running: status.running } : {}),
      managedRunning: status.managedRunning === true,
      ...(status.pid !== undefined ? { pid: status.pid } : {}),
      lastResult: status.lastResult ?? null,
    };
  } catch {
    return {
      state: 'unavailable',
      kind: null,
      label: '',
      reason: 'status_failed',
      managedRunning: false,
      lastResult: null,
    };
  }
}

export async function runStatus(ctx: CliContext): Promise<CliOutcome> {
  const probe = await probeHealth(ctx.paths);
  const state = readCliUpgradeState(ctx.paths.home);
  let installed: RuntimeLayout | null = null;
  let installedError: Record<string, unknown> | null = null;
  try {
    installed = loadInstalledLayout(ctx);
  } catch (error) {
    if (error instanceof CliError) {
      installedError = { code: error.code, reason: error.reason ?? null, message: error.message };
    } else {
      installedError = { code: 'runtime_incomplete', reason: 'runtime_incomplete', message: '读取已安装运行时失败' };
    }
  }
  const health: CliHealth | undefined = probe.health;
  const instance = health ? null : readCliInstanceSummary(ctx.paths.home);
  const running = probe.state === 'running';
  const statusState = running
    ? 'running'
    : probe.state === 'unauthorized'
      ? 'unauthorized'
      : probe.state === 'foreign'
        ? 'foreign'
        : probe.reachable
          ? 'unreachable'
          : 'stopped';
  const service = await serviceSummary(ctx);
  const pid = running ? (health?.pid ?? instance?.pid ?? null) : null;
  const serviceManaged =
    service.state === 'installed_enabled' &&
    service.managedRunning === true &&
    (typeof service.pid !== 'number' || service.pid === pid);
  const handoverDeferred = service.state === 'installed_enabled' && running && !serviceManaged;
  const pick = <T>(primary: T | undefined, fallback: T | undefined | null): T | null =>
    primary !== undefined ? primary : fallback !== undefined && fallback !== null ? fallback : null;
  const data: Record<string, unknown> = {
    running,
    state: statusState,
    reachable: probe.reachable,
    pid,
    port: health?.port ?? ctx.paths.port,
    url: `http://127.0.0.1:${ctx.paths.port}`,
    buildId: pick(health?.buildId, installed?.buildId),
    buildKey: pick(health?.runtimeBuildKey, installed?.buildKey),
    launcher: pick(health?.runtimeLauncher, installed?.launcher),
    platform: pick(health?.runtimePlatform, installed?.platform),
    arch: pick(health?.runtimeArch, installed?.arch),
    runtimeBuiltAt: health?.runtimeBuiltAt ?? installed?.builtAt ?? null,
    nodeVersion: installed?.nodeVersion ?? null,
    nodeKey: installed?.nodeKey ?? null,
    activeRuns: health?.activeRuns ?? null,
    activeTasks: health?.activeTasks ?? null,
    activeTerminals: health?.activeTerminals ?? null,
    installed: installed
      ? {
          buildId: installed.buildId || null,
          buildKey: installed.buildKey,
          runtimeDir: installed.runtimeDir ?? null,
          launcher: installed.launcher,
          platform: installed.platform,
          arch: installed.arch,
          ...(installed.nodeVersion ? { nodeVersion: installed.nodeVersion } : {}),
          ...(installed.nodeKey ? { nodeKey: installed.nodeKey } : {}),
          ...(installed.builtAt ? { builtAt: installed.builtAt } : {}),
        }
      : null,
    ...(installedError ? { installedError } : {}),
    active: summarizeActive(state?.active as Record<string, unknown> | null | undefined),
    pending: summarizePending(state?.pending as Record<string, unknown> | null | undefined),
    upgrade: {
      active: summarizeActive(state?.active as Record<string, unknown> | null | undefined),
      pending: summarizePending(state?.pending as Record<string, unknown> | null | undefined),
    },
    service: {
      ...service,
      serviceManaged,
      handoverDeferred,
    },
  };
  const stateText: Record<string, string> = {
    running: '运行中',
    stopped: '已停止',
    unreachable: '无法连接（端口有响应但健康检查失败）',
    unauthorized: '无法鉴权（令牌不匹配；本机令牌文件可能已变更）',
    foreign: '端口被其他进程占用',
  };
  const lines: string[] = [`状态：${stateText[statusState] ?? statusState}`];
  if (running) {
    lines.push(`pid=${pid ?? '?'} port=${data.port}`);
    lines.push(
      `运行时：buildId=${data.buildId ?? '?'} buildKey=${data.buildKey ?? '?'} launcher=${data.launcher ?? '?'} platform=${data.platform ?? '?'} arch=${data.arch ?? '?'}`,
    );
    lines.push(
      `活动：activeRuns=${data.activeRuns ?? '?'} activeTasks=${data.activeTasks ?? '?'} activeTerminals=${data.activeTerminals ?? '?'}`,
    );
    lines.push(`访问地址：${data.url}`);
  } else if (installed) {
    lines.push(
      `已安装运行时：buildId=${installed.buildId || '?'} buildKey=${installed.buildKey} launcher=${installed.launcher} platform=${installed.platform} arch=${installed.arch}`,
    );
  } else if (installedError) {
    lines.push(`已安装运行时不可用：${String(installedError.reason ?? installedError.code)}`);
  } else {
    lines.push('尚未安装便携运行时');
  }
  const activeSummary = data.active as Record<string, unknown> | null;
  const pendingSummary = data.pending as Record<string, unknown> | null;
  if (activeSummary || pendingSummary) {
    const activeText = activeSummary
      ? `active=${String(activeSummary.buildId ?? '?')} (buildKey=${String(activeSummary.buildKey ?? '?')})`
      : 'active=无';
    const pendingText = pendingSummary
      ? `pending=${String((pendingSummary.target as Record<string, unknown>).buildId ?? '?')} (buildKey=${String((pendingSummary.target as Record<string, unknown>).buildKey ?? '?')}, status=${String(pendingSummary.status ?? '?')}, attempts=${String(pendingSummary.attempts ?? 0)})`
      : 'pending=无';
    lines.push(`升级：${activeText}；${pendingText}`);
  }
  let serviceLine = `服务：${String(service.state ?? 'unknown')}${service.kind ? `（${String(service.kind)}）` : ''}`;
  if (service.state === 'installed_enabled') {
    serviceLine += serviceManaged
      ? `；当前本地服务由系统服务托管${typeof service.pid === 'number' ? `（pid=${service.pid}）` : ''}`
      : handoverDeferred
        ? '；已启用但当前本地服务非管理器托管（下次启动或切换后由系统服务托管）'
        : '；当前本地服务未运行';
  }
  if (service.lastResult) serviceLine += `；上次结果=${String(service.lastResult)}`;
  lines.push(serviceLine);
  if (ctx.args.json) {
    return {
      ok: running,
      exitCode: running ? CLI_EXIT.OK : CLI_EXIT.FAILED,
      data,
      logFields: data.buildKey ? { buildKey: String(data.buildKey) } : {},
    };
  }
  return {
    ok: running,
    exitCode: running ? CLI_EXIT.OK : CLI_EXIT.FAILED,
    lines,
    data,
    logFields: data.buildKey ? { buildKey: String(data.buildKey) } : {},
  };
}
