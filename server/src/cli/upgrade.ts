import { readFileSync } from 'node:fs';
import path from 'node:path';
import { processIdentityOf } from '@hermit/platform/identity';
import { runRuntimeGc, runtimeGcGraceMs, runtimeGcRoleLayoutOn } from '@hermit/runtime/gc';
import {
  alignRuntimeLinks,
  descriptorFromLayout,
  ensureRuntime,
  layoutFromDescriptor,
  layoutIsComplete,
  type RuntimeLayout,
} from '@hermit/runtime/runtime';
import { ServerUpgradeCoordinator, type ServerSwitchOutcome } from '@hermit/runtime/serverUpgrade';
import { compareRuntime, type RuntimeDescriptor, type UpgradeActiveRecord } from '@hermit/runtime/upgradePolicy';
import {
  acquireUpgradeLock,
  clearStaleUpgradeLockFile,
  readUpgradeLock,
  readUpgradeState,
  releaseUpgradeLock,
  upgradeLockPath,
  writeUpgradeState,
  type UpgradeLockV1,
} from '@hermit/runtime/upgradeState';
import { roleLayoutOn } from '../feature-flags.js';
import { CLI_EXIT, CliError, errorCodeOf } from './errors.js';
import { CLI_STOP_WAIT_MS, createCliLocalServer, type CliContext, type CliOutcome } from './context.js';
import {
  loadInstalledLayout,
  probeHealth,
  resolveArchiveSource,
  type ArchiveSource,
  type CliHealth,
  type HealthProbe,
} from './runtimeState.js';

function appVersionFromBuildId(buildId: string | undefined): string | undefined {
  if (!buildId || !buildId.startsWith('desktop@')) return undefined;
  const version = buildId.slice('desktop@'.length);
  return version.length > 0 ? version : undefined;
}

function activeRecordFor(
  target: RuntimeDescriptor,
  health: { pid?: number; bootId?: string } | null,
  nowIso: string,
): UpgradeActiveRecord {
  return {
    ...(target.buildKey ? { buildKey: target.buildKey } : {}),
    ...(target.depsKey ? { depsKey: target.depsKey } : {}),
    ...(target.buildId ? { buildId: target.buildId } : {}),
    ...(target.appVersion ? { appVersion: target.appVersion } : {}),
    builtAt: target.builtAt ?? null,
    ...(target.platform ? { platform: target.platform } : {}),
    ...(target.arch ? { arch: target.arch } : {}),
    ...(target.runtimeDir ? { runtimeDir: target.runtimeDir } : {}),
    ...(health?.pid !== undefined ? { pid: health.pid } : {}),
    ...(health?.bootId ? { bootId: health.bootId } : {}),
    observedAt: nowIso,
  };
}

function describeCounts(health: Pick<CliHealth, 'activeRuns' | 'activeTasks' | 'activeTerminals'>): string {
  return `activeRuns=${health.activeRuns ?? '?'} activeTasks=${health.activeTasks ?? '?'} activeTerminals=${health.activeTerminals ?? '?'}`;
}

function countDetails(
  health: Pick<CliHealth, 'activeRuns' | 'activeTasks' | 'activeTerminals'>,
): Record<string, number> {
  const details: Record<string, number> = {};
  if (health.activeRuns !== undefined) details.activeRuns = health.activeRuns;
  if (health.activeTasks !== undefined) details.activeTasks = health.activeTasks;
  if (health.activeTerminals !== undefined) details.activeTerminals = health.activeTerminals;
  return details;
}

function busyCountsKnown(health: CliHealth): boolean {
  return health.activeRuns !== undefined && health.activeTasks !== undefined && health.activeTerminals !== undefined;
}

function isBusyHealth(health: CliHealth): boolean {
  if (!busyCountsKnown(health)) return true;
  return (health.activeRuns ?? 0) > 0 || (health.activeTasks ?? 0) > 0 || (health.activeTerminals ?? 0) > 0;
}

function mapInstallFailure(error: unknown): CliError {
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
  const message =
    reason === 'runtime_node_missing'
      ? '归档缺少 Node 可执行文件或 nodeKey/nodeVersion'
      : reason === 'runtime_node_incompatible'
        ? 'Node 运行时与当前平台/架构不兼容或文件损坏'
        : reason === 'runtime_incomplete'
          ? '运行时构建不完整'
          : reason === 'runtime_role_manifest_invalid'
            ? '归档清单缺少角色布局所需字段或 roleKeys'
            : reason === 'runtime_dir_conflict'
              ? '目标运行时目录已存在且与归档内容不一致（不会覆盖已发布目录）'
              : '复制新运行时失败，请检查磁盘空间与目录权限';
  return new CliError(reason, message, CLI_EXIT.FAILED, { reason });
}

function existingDescriptor(
  stateActive: UpgradeActiveRecord | null,
  probe: HealthProbe,
  platform: string,
  arch: string,
): RuntimeDescriptor | null {
  if (probe.state === 'running' && probe.health?.runtimeBuildKey) {
    const h = probe.health;
    return {
      buildKey: h.runtimeBuildKey,
      ...(h.buildId ? { buildId: h.buildId } : {}),
      ...(appVersionFromBuildId(h.buildId) ? { appVersion: appVersionFromBuildId(h.buildId) } : {}),
      builtAt: h.runtimeBuiltAt ?? null,
      ...((h.runtimePlatform ?? platform) ? { platform: h.runtimePlatform ?? platform } : {}),
      ...((h.runtimeArch ?? arch) ? { arch: h.runtimeArch ?? arch } : {}),
    };
  }
  return stateActive ?? null;
}

function healthMatchesTarget(
  health: { buildId?: string; runtimeBuildKey?: string; runtimeLauncher?: string } | null | undefined,
  target: RuntimeDescriptor,
): boolean {
  if (!health) return false;
  if (target.buildKey && health.runtimeBuildKey !== undefined && health.runtimeBuildKey !== target.buildKey) {
    return false;
  }
  if (target.buildId && health.buildId && health.buildId !== target.buildId) return false;
  if (health.runtimeLauncher !== undefined && health.runtimeLauncher !== 'node') return false;
  return true;
}

interface UpgradeContext {
  ctx: CliContext;
  source: ArchiveSource;
  target: RuntimeDescriptor;
  targetBuildKey: string;
  previousActive: RuntimeDescriptor | null;
  oldLayout: RuntimeLayout | null;
  startHealth: CliHealth | null;
}

function upgradeLogFields(data: Record<string, unknown>): { buildKey?: string; pid?: number } {
  return {
    ...(typeof data.buildKey === 'string' ? { buildKey: data.buildKey } : {}),
    ...(typeof data.pid === 'number' ? { pid: data.pid } : {}),
  };
}

async function prepareTarget(ctx: CliContext, source: ArchiveSource): Promise<RuntimeLayout> {
  try {
    return ensureRuntime({
      stageRoot: source.root,
      home: ctx.paths.home,
      buildId: source.buildId,
      platform: ctx.io.platform,
      arch: ctx.io.arch,
      roleLayout: roleLayoutOn(ctx.io.env),
      alignLinks: false,
      log: (msg, data) => ctx.log(msg, data),
    });
  } catch (error) {
    const mapped = mapInstallFailure(error);
    ctx.log('cli_upgrade', {
      ok: false,
      outcome: 'failed',
      reason: mapped.reason ?? mapped.code,
      buildKey: source.manifest.buildKey,
    });
    throw mapped;
  }
}

async function upgradeRunning(u: UpgradeContext): Promise<CliOutcome> {
  const { ctx, target, targetBuildKey, startHealth } = u;
  const localServer = createCliLocalServer(ctx, {
    ensureOwnRuntime: async () => {
      const layout = layoutFromDescriptor(ctx.paths.home, target, {
        platform: ctx.io.platform,
        arch: ctx.io.arch,
      });
      if (!layout) throw new CliError('runtime_incomplete', '目标运行时布局不可用', CLI_EXIT.FAILED);
      return layout;
    },
  });
  try {
    await localServer.start();
  } catch (error) {
    const code = errorCodeOf(error) ?? 'attach_failed';
    ctx.log('cli_upgrade', { ok: false, outcome: 'failed', reason: code, buildKey: targetBuildKey });
    throw new CliError(code, error instanceof Error ? error.message : '附着运行中的服务失败', CLI_EXIT.FAILED, {
      reason: code,
    });
  }
  const coordinator = new ServerUpgradeCoordinator({
    home: ctx.paths.home,
    localServer,
    getOwnRuntime: async () => {
      const layout = layoutFromDescriptor(ctx.paths.home, target, {
        platform: ctx.io.platform,
        arch: ctx.io.arch,
      });
      if (!layout) throw new CliError('runtime_incomplete', '目标运行时布局不可用', CLI_EXIT.FAILED);
      return layout;
    },
    buildId: target.buildId ?? 'cli',
    appVersion: target.appVersion ?? u.source.version,
    enabled: true,
    isQuitting: () => false,
    stopWaitMs: CLI_STOP_WAIT_MS,
    log: (msg, data) => ctx.log(msg, data),
    now: ctx.io.now,
  });
  const busyConfirmed =
    !!startHealth && isBusyHealth(startHealth) && (ctx.args.force || ctx.args.confirm || ctx.io.isTty);
  const initialPending = readUpgradeState(ctx.paths.home).state?.pending ?? null;
  let outcome: ServerSwitchOutcome;
  try {
    outcome = await coordinator.switchToTarget({
      target,
      confirmed: busyConfirmed,
      manual: true,
    });
  } finally {
    coordinator.dispose();
  }
  if (outcome.outcome !== 'upgraded') {
    // The CLI switch is explicit, not a deferred shell upgrade: keep the
    // pre-existing pending registration instead of leaving a failed target
    // recorded from this one-off attempt.
    try {
      const current = readUpgradeState(ctx.paths.home).state;
      writeUpgradeState(ctx.paths.home, {
        version: 1,
        active: current?.active ?? null,
        pending: initialPending,
      });
    } catch {
      /* best effort: outcome reporting still reflects the switch result */
    }
  }
  return outcomeToResult(ctx, u, outcome, localServer);
}

async function runUpgradeCleanup(ctx: CliContext): Promise<void> {
  try {
    await runRuntimeGc({
      paths: ctx.paths,
      host: ctx.host,
      trigger: 'upgrade',
      roleLayout: runtimeGcRoleLayoutOn(ctx.io.env),
      graceMs: runtimeGcGraceMs(ctx.io.env),
      now: ctx.io.now,
      log: (msg, data) => ctx.log(msg, data),
    });
  } catch {
    /* GC is best effort and never changes the switch outcome */
  }
}

async function outcomeToResult(
  ctx: CliContext,
  u: UpgradeContext,
  outcome: ServerSwitchOutcome,
  localServer: ReturnType<typeof createCliLocalServer>,
): Promise<CliOutcome> {
  const { target, targetBuildKey } = u;
  if (outcome.outcome === 'upgraded') {
    const finalHealth = (await localServer.health()) ?? (await probeHealth(ctx.paths)).health ?? null;
    const pid = outcome.newPid ?? finalHealth?.pid ?? null;
    ctx.log('cli_upgrade', {
      ok: true,
      outcome: 'upgraded',
      buildKey: targetBuildKey,
      ...(outcome.oldPid !== null && outcome.oldPid !== undefined ? { oldPid: outcome.oldPid } : {}),
      ...(pid !== null ? { newPid: pid } : {}),
    });
    const runtimeDir = target.runtimeDir ?? null;
    const data: Record<string, unknown> = {
      outcome: 'upgraded',
      buildId: finalHealth?.buildId ?? target.buildId ?? null,
      buildKey: finalHealth?.runtimeBuildKey ?? targetBuildKey,
      launcher: finalHealth?.runtimeLauncher ?? 'node',
      platform: finalHealth?.runtimePlatform ?? ctx.io.platform,
      arch: finalHealth?.runtimeArch ?? ctx.io.arch,
      runtimeDir,
      pid,
      oldPid: outcome.oldPid ?? null,
      url: `http://127.0.0.1:${ctx.paths.port}`,
    };
    const lines = [
      `已切换运行时到 ${target.buildId ?? targetBuildKey}（buildKey=${targetBuildKey}）`,
      `服务进程：${outcome.oldPid ?? '?'} → ${pid ?? '?'}（launcher=${String(data.launcher)}）`,
      `访问地址：http://127.0.0.1:${ctx.paths.port}`,
    ];
    await runUpgradeCleanup(ctx);
    return { ok: true, exitCode: CLI_EXIT.OK, lines, data, logFields: upgradeLogFields(data) };
  }
  if (outcome.outcome === 'rolled_back') {
    const reason = outcome.reason ?? 'start_failed';
    const details = {
      outcome: 'rolled_back',
      rolledBack: true,
      reason,
      oldPid: outcome.oldPid ?? null,
      newPid: outcome.newPid ?? null,
    };
    ctx.log('cli_upgrade', {
      ok: false,
      outcome: 'rolled_back',
      reason,
      buildKey: targetBuildKey,
      ...(outcome.oldPid !== null && outcome.oldPid !== undefined ? { oldPid: outcome.oldPid } : {}),
      ...(outcome.newPid !== null && outcome.newPid !== undefined ? { newPid: outcome.newPid } : {}),
    });
    await runUpgradeCleanup(ctx);
    throw new CliError(
      'upgrade_failed',
      `升级失败（${reason}），已自动回滚并恢复旧运行时（pid=${outcome.newPid ?? '?'}）`,
      CLI_EXIT.FAILED,
      { reason, details },
    );
  }
  if (outcome.outcome === 'rollback_failed') {
    const reason = outcome.reason ?? 'rollback_failed';
    const startReason = outcome.startReason;
    const details = {
      outcome: 'rollback_failed',
      rolledBack: false,
      reason,
      ...(startReason ? { startReason } : {}),
      oldPid: outcome.oldPid ?? null,
      newPid: outcome.newPid ?? null,
    };
    ctx.log('cli_upgrade', {
      ok: false,
      outcome: 'rollback_failed',
      reason,
      ...(startReason ? { startReason } : {}),
      buildKey: targetBuildKey,
      ...(outcome.oldPid !== null && outcome.oldPid !== undefined ? { oldPid: outcome.oldPid } : {}),
    });
    throw new CliError(
      'upgrade_rollback_failed',
      `升级失败且回滚失败（${reason}${startReason ? `；启动失败原因：${startReason}` : ''}）；需要人工检查运行时与链接`,
      CLI_EXIT.MANUAL,
      { reason, details },
    );
  }
  if (outcome.outcome === 'deferred') {
    const reason = outcome.reason ?? 'deferred';
    const counts = {
      ...(outcome.activeRuns !== undefined ? { activeRuns: outcome.activeRuns } : {}),
      ...(outcome.activeTasks !== undefined ? { activeTasks: outcome.activeTasks } : {}),
      ...(outcome.activeTerminals !== undefined ? { activeTerminals: outcome.activeTerminals } : {}),
    };
    ctx.log('cli_upgrade', {
      ok: false,
      outcome: 'deferred',
      reason,
      buildKey: targetBuildKey,
      ...counts,
    });
    if (reason === 'busy' || reason === 'busy_race') {
      const text =
        outcome.activeRuns !== undefined
          ? `activeRuns=${outcome.activeRuns} activeTasks=${outcome.activeTasks ?? '?'} activeTerminals=${outcome.activeTerminals ?? '?'}`
          : '活动计数未知';
      throw new CliError(
        'busy',
        `服务正忙（${text}）；升级未执行。可稍后重试、使用 --if-idle 或 --force 确认`,
        CLI_EXIT.FAILED,
        { reason, details: { outcome: 'deferred', ...counts } },
      );
    }
    throw new CliError('upgrade_deferred', `升级已推迟（${reason}）；当前服务未切换`, CLI_EXIT.FAILED, {
      reason,
      details: { outcome: 'deferred', ...counts },
    });
  }
  const reason = outcome.reason ?? 'failed';
  ctx.log('cli_upgrade', {
    ok: false,
    outcome: outcome.outcome === 'prepare_failed' ? 'failed' : outcome.outcome,
    reason,
    buildKey: targetBuildKey,
  });
  throw new CliError(
    outcome.outcome === 'prepare_failed' ? 'upgrade_prepare_failed' : 'upgrade_failed',
    `升级失败（${reason}）；当前运行时未切换`,
    CLI_EXIT.FAILED,
    {
      reason,
      details: { outcome: outcome.outcome === 'prepare_failed' ? 'failed' : outcome.outcome },
    },
  );
}

async function upgradeStopped(u: UpgradeContext): Promise<CliOutcome> {
  const { ctx, target, targetBuildKey } = u;
  const lockPath = upgradeLockPath(ctx.paths.home);
  const lookup = {
    alive: (pid: number) => ctx.host.isAlive(pid),
    identityOf: (pid: number) => {
      const identity = ctx.host.identityOf(pid);
      return identity ? { startToken: identity.startToken } : null;
    },
  };
  const existingLock = readUpgradeLock(ctx.paths.home, lookup);
  const refuseDeferred = (reason: string, message: string): never => {
    ctx.log('cli_upgrade', { ok: false, outcome: 'deferred', reason, buildKey: targetBuildKey });
    throw new CliError('upgrade_deferred', message, CLI_EXIT.FAILED, { reason, details: { outcome: 'deferred' } });
  };
  if (existingLock.status === 'present' && existingLock.lock.owner.pid !== process.pid) {
    const held =
      existingLock.holder === 'live' || existingLock.holder === 'unverifiable' || existingLock.holder === 'stale'
        ? existingLock.holder
        : 'unverifiable';
    if (held !== 'stale') {
      refuseDeferred('lock_busy', '另一个升级或切换正在进行（upgrade.lock 被占用）；请稍后重试');
    }
    clearStaleUpgradeLockFile(lockPath, lookup);
  } else if (existingLock.status === 'invalid') {
    clearStaleUpgradeLockFile(lockPath, lookup);
  }
  const recheck = await probeHealth(ctx.paths);
  if (recheck.state !== 'down' && recheck.state !== 'foreign') {
    refuseDeferred('identity_changed', '服务在升级过程中启动或被其他进程接管；请重试');
  }
  const ownerIdentity = processIdentityOf(process.pid);
  const nowIso = new Date(ctx.io.now()).toISOString();
  const candidateLock: UpgradeLockV1 = {
    version: 1,
    owner: {
      pid: process.pid,
      ...(ownerIdentity?.startToken ? { processStart: ownerIdentity.startToken } : {}),
      startedAt: nowIso,
    },
    acquiredAt: nowIso,
    target: {
      buildKey: targetBuildKey,
      ...(target.buildId ? { buildId: target.buildId } : {}),
      runtimeDir: target.runtimeDir ?? `runtime/${target.buildId ?? 'cli'}`,
    },
    previous: {
      pid: 0,
      ...(u.oldLayout?.buildId ? { buildId: u.oldLayout.buildId } : {}),
      ...(u.previousActive?.buildKey ? { runtimeBuildKey: u.previousActive.buildKey } : {}),
      ...(u.previousActive?.runtimeDir ? { runtimeDir: u.previousActive.runtimeDir } : {}),
      exitMethod: 'api',
    },
    manual: true,
  };
  if (!acquireUpgradeLock(lockPath, candidateLock)) {
    refuseDeferred('lock_busy', '另一个升级或切换正在进行（upgrade.lock 被占用）；请稍后重试');
  }
  const localServer = createCliLocalServer(ctx, {
    ensureOwnRuntime: async () => {
      const layout = layoutFromDescriptor(ctx.paths.home, target, {
        platform: ctx.io.platform,
        arch: ctx.io.arch,
      });
      if (!layout) throw new CliError('runtime_incomplete', '目标运行时布局不可用', CLI_EXIT.FAILED);
      return layout;
    },
  });
  const restoreLinks = (): boolean => {
    if (!u.oldLayout || !layoutIsComplete(u.oldLayout)) return false;
    try {
      const result = alignRuntimeLinks(u.oldLayout, {
        platform: ctx.io.platform,
        log: (msg, data) => ctx.log(msg, data),
      });
      return result.failed.length === 0;
    } catch {
      return false;
    }
  };
  let startedNew = false;
  let linksTouched = false;
  try {
    const targetLayout = layoutFromDescriptor(ctx.paths.home, target, {
      platform: ctx.io.platform,
      arch: ctx.io.arch,
    });
    if (!targetLayout || !layoutIsComplete(targetLayout)) {
      throw new CliError('runtime_incomplete', '新运行时布局不完整', CLI_EXIT.FAILED, {
        reason: 'runtime_incomplete',
      });
    }
    linksTouched = true;
    const linked = alignRuntimeLinks(targetLayout, {
      platform: ctx.io.platform,
      log: (msg, data) => ctx.log(msg, data),
    });
    if (linked.failed.length > 0) {
      throw new CliError(
        'runtime_link_update_failed',
        '更新运行时链接失败（runtime/current 或 node/current）',
        CLI_EXIT.FAILED,
        {
          reason: linked.failed[0].reason,
        },
      );
    }
    const mode = await localServer.startWithLayout(targetLayout);
    if (mode === 'external') {
      throw new CliError('upgrade_deferred', '端口被其他进程占用，无法启动新运行时', CLI_EXIT.FAILED, {
        reason: 'external',
      });
    }
    if (mode !== 'spawned') {
      throw new CliError('wrong_instance', '启动后附着了意外实例，升级中止', CLI_EXIT.FAILED, {
        reason: 'wrong_instance',
      });
    }
    startedNew = true;
    const health = await localServer.health();
    const pid = localServer.identitySnapshot().pid ?? health?.pid ?? null;
    if (!health || pid === null || (health.pid !== undefined && health.pid !== pid)) {
      throw Object.assign(new Error('new server health invalid'), { code: 'health_invalid' });
    }
    if (!healthMatchesTarget(health, target)) {
      throw Object.assign(new Error('runtime mismatch'), { code: 'runtime_mismatch' });
    }
    let instancePid: number | null = null;
    let instanceBuildKey: string | undefined;
    try {
      const raw = JSON.parse(readFileSync(path.join(ctx.paths.home, 'server.json'), 'utf8')) as Record<string, unknown>;
      if (raw && raw.app === 'hermit' && typeof raw.pid === 'number') {
        instancePid = raw.pid;
        if (typeof raw.runtimeBuildKey === 'string') instanceBuildKey = raw.runtimeBuildKey;
      }
    } catch {
      /* server.json absent or unreadable; treat as mismatch below */
    }
    if (
      instancePid === null ||
      instancePid !== pid ||
      (instanceBuildKey && target.buildKey && instanceBuildKey !== target.buildKey)
    ) {
      throw Object.assign(new Error('server.json not updated'), { code: 'wrong_instance' });
    }
    const active = activeRecordFor(
      target,
      { pid, ...(health.bootId ? { bootId: health.bootId } : {}) },
      new Date(ctx.io.now()).toISOString(),
    );
    writeUpgradeState(ctx.paths.home, { version: 1, active, pending: null });
    ctx.log('cli_upgrade', {
      ok: true,
      outcome: 'upgraded',
      buildKey: targetBuildKey,
      newPid: pid,
    });
    const data: Record<string, unknown> = {
      outcome: 'upgraded',
      buildId: health.buildId ?? target.buildId ?? null,
      buildKey: health.runtimeBuildKey ?? targetBuildKey,
      launcher: health.runtimeLauncher ?? 'node',
      platform: health.runtimePlatform ?? ctx.io.platform,
      arch: health.runtimeArch ?? ctx.io.arch,
      runtimeDir: target.runtimeDir ?? null,
      pid,
      oldPid: null,
      url: `http://127.0.0.1:${ctx.paths.port}`,
    };
    const lines = [
      `已安装并切换到 ${target.buildId ?? targetBuildKey}（buildKey=${targetBuildKey}）`,
      `服务进程已启动：pid=${pid}（launcher=${String(data.launcher)}）`,
      `访问地址：http://127.0.0.1:${ctx.paths.port}`,
    ];
    return { ok: true, exitCode: CLI_EXIT.OK, lines, data, logFields: upgradeLogFields(data) };
  } catch (error) {
    const rawReason = errorCodeOf(error) ?? 'upgrade_failed';
    const reason =
      rawReason === 'spawn_failed' || rawReason === 'exited' || rawReason === 'not_ready' ? rawReason : rawReason;
    if (startedNew) {
      try {
        await localServer.stop({ confirm: true });
      } catch {
        /* best effort before rollback */
      }
    }
    if (!linksTouched && !startedNew) {
      ctx.log('cli_upgrade', { ok: false, outcome: 'failed', reason, buildKey: targetBuildKey });
      throw new CliError('upgrade_failed', `升级失败（${reason}）；当前运行时未切换`, CLI_EXIT.FAILED, {
        reason,
        details: { outcome: 'failed' },
      });
    }
    const linksRestored = restoreLinks();
    if (!linksRestored) {
      const rbReason = 'rollback_unavailable';
      ctx.log('cli_upgrade', {
        ok: false,
        outcome: 'rollback_failed',
        reason: rbReason,
        startReason: reason,
        buildKey: targetBuildKey,
      });
      throw new CliError(
        'upgrade_rollback_failed',
        `升级失败（${reason}）且无法回滚旧运行时（${rbReason}）；需要人工检查 runtime/current 与 node/current`,
        CLI_EXIT.MANUAL,
        { reason: rbReason, details: { outcome: 'rollback_failed', startReason: reason } },
      );
    }
    ctx.log('cli_upgrade', {
      ok: false,
      outcome: 'rolled_back',
      reason,
      buildKey: targetBuildKey,
    });
    throw new CliError(
      'upgrade_failed',
      `升级失败（${reason}），已回滚运行时链接到旧版本；旧服务未运行，保持停止`,
      CLI_EXIT.FAILED,
      { reason, details: { outcome: 'rolled_back', rolledBack: true } },
    );
  } finally {
    releaseUpgradeLock(lockPath, candidateLock.owner);
  }
}

export async function runUpgrade(ctx: CliContext): Promise<CliOutcome> {
  let source: ArchiveSource;
  try {
    source = resolveArchiveSource(ctx.args.positionals[0], ctx.io.defaultArchiveRoot(), ctx.io.platform, ctx.io.arch, {
      roleLayout: roleLayoutOn(ctx.io.env),
    });
  } catch (error) {
    const cliError =
      error instanceof CliError
        ? error
        : new CliError('runtime_incomplete', '无法读取运行时归档', CLI_EXIT.FAILED, {
            reason: 'runtime_incomplete',
          });
    ctx.log('cli_upgrade', { ok: false, outcome: 'failed', reason: cliError.reason ?? cliError.code });
    throw cliError;
  }
  const target = source.descriptor;
  const targetBuildKey = target.buildKey as string;
  const probe = await probeHealth(ctx.paths);
  if (probe.state === 'unauthorized') {
    ctx.log('cli_upgrade', {
      ok: false,
      outcome: 'failed',
      reason: 'identity_unverified',
      buildKey: targetBuildKey,
    });
    throw new CliError(
      'server_running',
      '本地服务正在运行但鉴权失败（Unauthorized），无法确认其运行时构建；请先 hermit stop 后再升级',
      CLI_EXIT.FAILED,
      { reason: 'identity_unverified' },
    );
  }
  if (probe.state === 'running' && !probe.health?.runtimeBuildKey) {
    ctx.log('cli_upgrade', {
      ok: false,
      outcome: 'failed',
      reason: 'runtime_build_unknown',
      buildKey: targetBuildKey,
    });
    throw new CliError(
      'server_running',
      '本地服务正在运行但未报告 runtimeBuildKey，无法确认其运行时构建；请先 hermit stop 后再升级',
      CLI_EXIT.FAILED,
      { reason: 'runtime_build_unknown' },
    );
  }
  const running = probe.state === 'running';
  const health = probe.health ?? null;
  const state = readUpgradeState(ctx.paths.home).state;
  const previousActive = existingDescriptor(state?.active ?? null, probe, ctx.io.platform, ctx.io.arch);
  const relation = previousActive ? compareRuntime(target, previousActive) : null;

  if (running && health?.runtimeBuildKey === targetBuildKey) {
    ctx.log('cli_upgrade', { ok: true, outcome: 'noop', buildKey: targetBuildKey });
    const data: Record<string, unknown> = {
      outcome: 'noop',
      buildId: health.buildId ?? target.buildId ?? null,
      buildKey: targetBuildKey,
      launcher: health.runtimeLauncher ?? null,
      platform: health.runtimePlatform ?? null,
      arch: health.runtimeArch ?? null,
      pid: health.pid ?? null,
      url: `http://127.0.0.1:${ctx.paths.port}`,
    };
    return {
      ok: true,
      exitCode: CLI_EXIT.OK,
      lines: [`已运行相同构建（buildKey=${targetBuildKey}），无需切换`],
      data,
      logFields: upgradeLogFields(data),
    };
  }

  if (relation === 'older') {
    if (!ctx.args.downgrade) {
      ctx.log('cli_upgrade', { ok: false, outcome: 'failed', reason: 'downgrade_required', buildKey: targetBuildKey });
      throw new CliError(
        'downgrade_required',
        `目标版本（${source.version}）比当前版本旧；不会自动降级。如确认降级请显式加 --downgrade`,
        CLI_EXIT.FAILED,
        { reason: 'downgrade_required' },
      );
    }
    if (!(ctx.args.force || ctx.args.confirm)) {
      if (ctx.io.isTty) {
        const accepted = await ctx.io.confirm(`[hermit] 即将显式降级到 ${source.version}；确认继续？[y/N] `);
        if (!accepted) {
          ctx.log('cli_upgrade', {
            ok: false,
            outcome: 'failed',
            reason: 'downgrade_refused',
            buildKey: targetBuildKey,
          });
          throw new CliError('downgrade_refused', '已取消降级，未做任何修改', CLI_EXIT.FAILED, {
            reason: 'downgrade_refused',
          });
        }
      } else {
        ctx.log('cli_upgrade', {
          ok: false,
          outcome: 'failed',
          reason: 'downgrade_confirm_required',
          buildKey: targetBuildKey,
        });
        throw new CliError(
          'downgrade_confirm_required',
          '显式降级在非交互环境需要同时提供 --force 确认',
          CLI_EXIT.FAILED,
          { reason: 'downgrade_confirm_required' },
        );
      }
    }
  }
  if (relation === 'unknown' && previousActive && previousActive.buildKey !== targetBuildKey && !ctx.args.force) {
    ctx.log('cli_upgrade', { ok: false, outcome: 'failed', reason: 'version_unknown', buildKey: targetBuildKey });
    throw new CliError(
      'version_unknown',
      '无法比较目标版本与当前版本（缺少版本或构建信息）；如确认切换请加 --force',
      CLI_EXIT.FAILED,
      { reason: 'version_unknown' },
    );
  }

  if (running && health) {
    const busy = isBusyHealth(health);
    if (ctx.args.ifIdle) {
      if (busy) {
        const reason = busyCountsKnown(health) ? 'busy' : 'health_unavailable';
        ctx.log('cli_upgrade', {
          ok: true,
          outcome: 'skipped',
          reason,
          buildKey: targetBuildKey,
          ...countDetails(health),
        });
        const data: Record<string, unknown> = {
          outcome: 'skipped',
          reason,
          buildKey: targetBuildKey,
          ...countDetails(health),
        };
        const lines = [
          busyCountsKnown(health)
            ? `服务正忙（${describeCounts(health)}）；已按 --if-idle 跳过升级，未登记、未修改任何文件`
            : '无法确认服务空闲（健康计数不完整）；已按 --if-idle 跳过升级，未修改任何文件',
        ];
        return { ok: true, exitCode: CLI_EXIT.OK, lines, data, logFields: upgradeLogFields(data) };
      }
    } else if (busy) {
      if (!(ctx.args.force || ctx.args.confirm)) {
        if (ctx.io.isTty) {
          const accepted = await ctx.io.confirm(
            `[hermit] 服务正忙（${describeCounts(health)}），确认中断并升级？[y/N] `,
          );
          if (!accepted) {
            ctx.log('cli_upgrade', {
              ok: false,
              outcome: 'deferred',
              reason: 'busy',
              buildKey: targetBuildKey,
              ...countDetails(health),
            });
            throw new CliError('busy', `服务正忙（${describeCounts(health)}）；升级已取消`, CLI_EXIT.FAILED, {
              reason: 'busy',
              details: countDetails(health),
            });
          }
        } else {
          ctx.log('cli_upgrade', {
            ok: false,
            outcome: 'deferred',
            reason: 'busy',
            buildKey: targetBuildKey,
            ...countDetails(health),
          });
          throw new CliError(
            'busy',
            `服务正忙（${describeCounts(health)}）；升级已拒绝。非交互环境请使用 --force 确认或 --if-idle 跳过`,
            CLI_EXIT.FAILED,
            { reason: 'busy', details: { ...countDetails(health), outcome: 'deferred' } },
          );
        }
      }
    }
  }

  if (ctx.args.dryRun) {
    ctx.log('cli_upgrade', { ok: true, outcome: 'dry_run', buildKey: targetBuildKey });
    const data: Record<string, unknown> = {
      outcome: 'dry_run',
      buildId: source.buildId,
      buildKey: targetBuildKey,
      runtimeDir: target.runtimeDir ?? null,
      running,
      ...(running && health ? countDetails(health) : {}),
    };
    return {
      ok: true,
      exitCode: CLI_EXIT.OK,
      lines: [`[dry-run] 将切换到 ${source.buildId}（buildKey=${targetBuildKey}）；未修改任何文件`],
      data,
      logFields: upgradeLogFields(data),
    };
  }

  let oldLayout: RuntimeLayout | null = null;
  try {
    oldLayout = loadInstalledLayout(ctx);
  } catch {
    oldLayout = null;
  }
  if (running) {
    // The running server layout is the rollback source; the coordinator reads it.
    const layout = await prepareTarget(ctx, source);
    const targetDescriptor = descriptorFromLayout(layout, ctx.paths.home);
    const targetForSwitch: RuntimeDescriptor = {
      ...targetDescriptor,
      buildId: source.buildId,
      appVersion: source.version,
      runtimeDir: layout.runtimeDir ?? target.runtimeDir,
    };
    if (!layout.runtimeDir) {
      throw new CliError('runtime_incomplete', '新运行时缺少 runtimeDir', CLI_EXIT.FAILED, {
        reason: 'runtime_incomplete',
      });
    }
    return upgradeRunning({
      ctx,
      source,
      target: targetForSwitch,
      targetBuildKey,
      previousActive,
      oldLayout,
      startHealth: health,
    });
  }
  const layout = await prepareTarget(ctx, source);
  const targetFromLayout = descriptorFromLayout(layout, ctx.paths.home);
  const targetDescriptor: RuntimeDescriptor = {
    ...targetFromLayout,
    buildId: source.buildId,
    appVersion: source.version,
    runtimeDir: layout.runtimeDir ?? target.runtimeDir,
  };
  return upgradeStopped({
    ctx,
    source,
    target: targetDescriptor,
    targetBuildKey,
    previousActive,
    oldLayout,
    startHealth: health,
  });
}
