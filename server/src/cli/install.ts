import { chmodSync, existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ensureRuntime } from '@hermit/runtime/runtime';
import { compareRuntime, type UpgradeActiveRecord } from '@hermit/runtime/upgradePolicy';
import { readUpgradeState, writeUpgradeState } from '@hermit/runtime/upgradeState';
import { installedWrapperScripts } from '@hermit/runtime/wrapper';
import { roleLayoutOn } from '../feature-flags.js';
import { CLI_EXIT, CliError, errorCodeOf } from './errors.js';
import type { CliContext, CliOutcome } from './context.js';
import { probeHealth, resolveArchiveSource, type ArchiveSource } from './runtimeState.js';
import { installService } from './service.js';

function writeWrapperFile(file: string, content: string, mode: number): void {
  const temp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`;
  writeFileSync(temp, content, { mode });
  chmodSync(temp, mode);
  renameSync(temp, file);
}

export function writeInstalledWrappers(home: string, platform: string): { hermit: string; hermitCmd: string } {
  const binDir = path.join(home, 'runtime', 'bin');
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  const scripts = installedWrapperScripts();
  const hermit = path.join(binDir, 'hermit');
  const hermitCmd = path.join(binDir, 'hermit.cmd');
  writeWrapperFile(hermit, scripts.hermit, platform === 'win32' ? 0o600 : 0o755);
  writeWrapperFile(hermitCmd, scripts.hermitCmd, 0o600);
  return { hermit, hermitCmd };
}

export async function runInstall(ctx: CliContext): Promise<CliOutcome> {
  const roleLayout = roleLayoutOn(ctx.io.env);
  let source: ArchiveSource;
  try {
    source = resolveArchiveSource(ctx.args.positionals[0], ctx.io.defaultArchiveRoot(), ctx.io.platform, ctx.io.arch, {
      roleLayout,
    });
  } catch (error) {
    const cliError =
      error instanceof CliError
        ? error
        : new CliError('runtime_incomplete', '无法读取运行时归档', CLI_EXIT.FAILED, {
            reason: 'runtime_incomplete',
          });
    ctx.log('cli_install', { ok: false, reason: cliError.reason ?? cliError.code });
    throw cliError;
  }
  const candidate = source.descriptor;
  const probe = ctx.args.dryRun ? { state: 'down' as const, reachable: false } : await probeHealth(ctx.paths);
  if (probe.state === 'unauthorized') {
    ctx.log('cli_install', { ok: false, reason: 'identity_unverified', buildKey: candidate.buildKey });
    throw new CliError(
      'server_running',
      '本地服务正在运行但鉴权失败（Unauthorized），无法确认其运行时构建；请先 hermit stop 后再安装',
      CLI_EXIT.FAILED,
      { reason: 'identity_unverified' },
    );
  }
  if (probe.state === 'running') {
    const runningKey = probe.health?.runtimeBuildKey;
    if (!runningKey) {
      ctx.log('cli_install', { ok: false, reason: 'runtime_build_unknown', buildKey: candidate.buildKey });
      throw new CliError(
        'server_running',
        '本地服务正在运行但未报告 runtimeBuildKey，无法确认其运行时构建；请先 hermit stop 后再安装',
        CLI_EXIT.FAILED,
        { reason: 'runtime_build_unknown' },
      );
    }
    if (runningKey !== candidate.buildKey) {
      ctx.log('cli_install', { ok: false, reason: 'server_running', buildKey: candidate.buildKey });
      throw new CliError(
        'server_running',
        '本地服务正在运行且使用的是另一个构建；请先 hermit stop，或使用 hermit upgrade 切换',
        CLI_EXIT.FAILED,
        { reason: 'server_running' },
      );
    }
  }
  const existingState = readUpgradeState(ctx.paths.home).state;
  const active = existingState?.active ?? null;
  const relation = active ? compareRuntime(candidate, active) : null;
  if (relation === 'older' && !ctx.args.force && !ctx.args.downgrade) {
    ctx.log('cli_install', { ok: false, reason: 'older_than_active', buildKey: candidate.buildKey });
    throw new CliError(
      'active_newer',
      '已安装更新的运行时；如需降级请显式使用 --downgrade 或 --force，或执行 hermit upgrade',
      CLI_EXIT.FAILED,
      { reason: 'older_than_active' },
    );
  }
  if (relation === 'unknown' && active?.buildKey !== candidate.buildKey && !ctx.args.force && !ctx.args.downgrade) {
    ctx.log('cli_install', { ok: false, reason: 'version_unknown', buildKey: candidate.buildKey });
    throw new CliError('active_unknown', '无法比较已安装版本与归档版本；如确认覆盖请加 --force', CLI_EXIT.FAILED, {
      reason: 'version_unknown',
    });
  }
  if (ctx.args.dryRun) {
    ctx.log('cli_install', { ok: true, buildKey: candidate.buildKey, dryRun: true });
    return {
      ok: true,
      exitCode: CLI_EXIT.OK,
      lines: [
        `[dry-run] 将安装运行时 ${source.buildId}（buildKey=${candidate.buildKey}）`,
        ...(ctx.args.service ? ['[dry-run] 将同时开启系统服务托管（未修改系统服务）'] : []),
      ],
      data: {
        dryRun: true,
        buildId: source.buildId,
        buildKey: candidate.buildKey,
        runtimeDir: candidate.runtimeDir ?? null,
        launcher: 'node',
        platform: ctx.io.platform,
        arch: ctx.io.arch,
        nodeKey: source.manifest.nodeKey,
        nodeVersion: source.manifest.nodeVersion,
        ...(ctx.args.service ? { service: { action: 'install', dryRun: true } } : {}),
      },
      logFields: { buildKey: candidate.buildKey },
    };
  }
  const durationStarted = ctx.io.now();
  const buildDir = candidate.runtimeDir ? path.join(ctx.paths.home, candidate.runtimeDir) : null;
  const reused = buildDir ? existsSync(buildDir) : false;
  let layout;
  try {
    layout = ensureRuntime({
      stageRoot: source.root,
      home: ctx.paths.home,
      buildId: source.buildId,
      platform: ctx.io.platform,
      arch: ctx.io.arch,
      roleLayout,
      log: (msg, data) => ctx.log(msg, data),
    });
  } catch (error) {
    const code = errorCodeOf(error);
    const known = new Set([
      'runtime_node_missing',
      'runtime_node_incompatible',
      'runtime_incomplete',
      'runtime_copy_failed',
      'runtime_role_manifest_invalid',
      'runtime_dir_conflict',
    ]);
    const reason = code && known.has(code) ? code : 'runtime_copy_failed';
    ctx.log('cli_install', { ok: false, reason, buildKey: candidate.buildKey });
    const message =
      reason === 'runtime_node_missing'
        ? '归档缺少 Node 可执行文件或 nodeKey/nodeVersion'
        : reason === 'runtime_node_incompatible'
          ? 'Node 运行时与当前平台/架构不兼容或文件损坏'
          : reason === 'runtime_role_manifest_invalid'
            ? '归档清单缺少角色布局所需字段或 roleKeys'
            : reason === 'runtime_dir_conflict'
              ? '目标运行时目录已存在且与归档内容不一致（不会覆盖已发布目录）'
              : '复制运行时失败，请检查磁盘空间与目录权限';
    throw new CliError(reason, message, CLI_EXIT.FAILED, { reason });
  }
  const wrappers = writeInstalledWrappers(ctx.paths.home, ctx.io.platform);
  const nowIso = new Date(ctx.io.now()).toISOString();
  const runningSame = probe.state === 'running' && probe.health?.runtimeBuildKey === candidate.buildKey;
  const activeRecord: UpgradeActiveRecord = {
    buildKey: candidate.buildKey ?? layout.buildKey,
    ...(candidate.depsKey ? { depsKey: candidate.depsKey } : {}),
    ...(candidate.buildId ? { buildId: candidate.buildId } : {}),
    ...(candidate.appVersion ? { appVersion: candidate.appVersion } : {}),
    builtAt: candidate.builtAt ?? null,
    ...(candidate.platform ? { platform: candidate.platform } : {}),
    ...(candidate.arch ? { arch: candidate.arch } : {}),
    ...(layout.runtimeDir ? { runtimeDir: layout.runtimeDir } : {}),
    ...(runningSame && probe.health?.pid !== undefined ? { pid: probe.health.pid } : {}),
    ...(runningSame && probe.health?.bootId ? { bootId: probe.health.bootId } : {}),
    observedAt: nowIso,
  };
  let pending = existingState?.pending ?? null;
  if (pending) {
    const pendingRelation = compareRuntime(pending.target, candidate);
    if (pending.target.buildKey === candidate.buildKey || pendingRelation === 'same' || pendingRelation === 'older') {
      pending = null;
    }
  }
  writeUpgradeState(ctx.paths.home, { version: 1, active: activeRecord, pending });
  const durationMs = ctx.io.now() - durationStarted;
  let serviceOutcome: CliOutcome | null = null;
  if (ctx.args.service) {
    try {
      serviceOutcome = await installService(ctx);
    } catch (error) {
      if (error instanceof CliError) {
        ctx.log('cli_install', { ok: false, reason: error.reason ?? error.code, buildKey: candidate.buildKey });
        throw new CliError(error.code, `运行时已安装，但开启系统服务失败：${error.message}`, error.exitCode, {
          ...(error.details ?? {}),
          ...(error.reason ? { reason: error.reason } : {}),
        });
      }
      throw error;
    }
  }
  ctx.log('cli_install', {
    ok: true,
    buildKey: candidate.buildKey,
    buildId: source.buildId,
    nodeKey: source.manifest.nodeKey,
    reused,
    durationMs,
    ...(serviceOutcome ? { service: String(serviceOutcome.data?.state ?? 'installed_enabled') } : {}),
  });
  const lines = [
    `已安装运行时 ${source.buildId}（buildKey=${candidate.buildKey}，launcher=node，nodeKey=${source.manifest.nodeKey}）`,
    `安装包装：${wrappers.hermit} / ${wrappers.hermitCmd}`,
  ];
  if (!serviceOutcome && !runningSame) {
    lines.push('未启动服务；运行 hermit start 启动，hermit open 查看访问地址');
  }
  if (serviceOutcome?.lines) lines.push(...serviceOutcome.lines);
  return {
    ok: true,
    exitCode: CLI_EXIT.OK,
    lines,
    data: {
      installed: true,
      reused,
      buildId: source.buildId,
      buildKey: candidate.buildKey,
      runtimeDir: layout.runtimeDir ?? candidate.runtimeDir ?? null,
      launcher: 'node',
      platform: ctx.io.platform,
      arch: ctx.io.arch,
      nodeKey: source.manifest.nodeKey,
      nodeVersion: source.manifest.nodeVersion,
      version: source.version,
      wrapper: wrappers,
      ...(serviceOutcome ? { service: serviceOutcome.data } : {}),
    },
    logFields: { buildKey: candidate.buildKey },
  };
}
