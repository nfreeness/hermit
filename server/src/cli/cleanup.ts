import { runRuntimeGc, runtimeGcGraceMs, runtimeGcRoleLayoutOn, type RuntimeGcSummary } from '@hermit/runtime/gc';
import type { CliContext, CliOutcome } from './context.js';
import { CLI_EXIT, CliError } from './errors.js';

const KIND_LABEL: Record<string, string> = {
  build: '运行时包',
  deps: '依赖',
  node: 'Node',
  tmp: '临时目录',
  lock: '陈旧锁',
  other: '未知条目',
  role: '角色目录',
  roleDeps: '角色依赖',
  roleNode: '角色 Node',
  generation: 'Runner 代际',
};

const REASON_LABEL: Record<string, string> = {
  upgrade_active: 'upgrade.json 当前版本',
  upgrade_pending: 'upgrade.json 待切换目标',
  upgrade_pending_backoff: 'upgrade.json 待切换目标（退避中）',
  upgrade_pending_paused: 'upgrade.json 待切换目标（已暂停）',
  upgrade_fallback: 'upgrade.json 回退版本',
  upgrade_state_invalid: 'upgrade.json 无法解析',
  current_link: 'current 链接目标',
  node_current_link: 'node/current 链接目标',
  grace: '最近使用宽限期内',
  copy_in_progress: '复制/安装进行中',
  process_reference: '被运行中的进程引用',
  runtime_instance_running: 'server.json 记录运行中实例使用的构建',
  runtime_instance_unverified: '运行中实例记录无法核验',
  supervisor_active_release: 'Supervisor 当前发布',
  rollback_target: 'Supervisor 回滚目标',
  anchor_retained: '发布锚点仍保留',
  runner_trial: 'Runner 代际试用中',
  runner_active: 'Runner 代际活跃',
  runner_draining: 'Runner 代际排空中',
  runner_unresponsive: 'Runner 代际无响应',
  runner_generation: 'Runner 代际仍保留',
  runner_outbox_pending: 'Runner 出站队列未清空',
  runner_interrupted_unacked: 'Runner 中断记录未确认',
  runner_interrupted_unreadable: 'Runner 中断记录无法读取',
  runner_export_ref: 'Runner 导出仍被引用',
  runner_active_exports_unknown: 'Runner 导出集合无法核验',
  runner_unregistered: '未登记的 Runner 代际',
  missing: '条目已不存在',
  unverified: '校验失败',
  referenced: '仍被其他运行时包引用',
  recent: '最近创建',
  lock_active: '锁仍活跃',
  live: '锁持有者仍存活',
  unverifiable: '无法核验锁持有者',
  gc_lock: 'GC 自身锁',
  unknown: '无法识别',
};

function reasonText(reason: string): string {
  return REASON_LABEL[reason] ?? reason;
}

function summaryData(summary: RuntimeGcSummary): Record<string, unknown> {
  return {
    dryRun: summary.dryRun,
    trigger: summary.trigger,
    skipped: summary.skipped,
    skippedReasons: summary.skippedReasons,
    graceMs: summary.graceMs,
    plan: summary.plan,
    removed: summary.removed,
    counts: summary.counts,
    freedBytes: summary.freedBytes,
    protectedBuilds: summary.protectedBuilds,
    entries: summary.entries,
    durationMs: summary.durationMs,
    decisionMs: summary.decisionMs,
    roleLayout: summary.roleLayout,
  };
}

function cleanupLogFields(summary: RuntimeGcSummary): {
  removedBuilds: number;
  removedDeps: number;
  removedNodes: number;
  removedTemps: number;
  removedLocks: number;
  freedBytes: number;
  deferred: number;
} {
  return {
    removedBuilds: summary.counts.removedBuilds,
    removedDeps: summary.counts.removedDeps,
    removedNodes: summary.counts.removedNodes,
    removedTemps: summary.counts.removedTemps,
    removedLocks: summary.counts.removedLocks,
    freedBytes: summary.freedBytes,
    deferred: summary.counts.deferred,
  };
}

function roleSummaryText(roles: RuntimeGcSummary['counts']['roles']['removed']): string {
  return `角色目录 API ${roles.api}、Web ${roles.web}、Runner ${roles.runner}、角色依赖 ${roles.deps}、角色 Node ${roles.node}、Runner 代际 ${roles.generations}`;
}

function describeCounts(summary: RuntimeGcSummary): string {
  const c = summary.counts;
  const roleText = summary.roleLayout ? `；${roleSummaryText(c.roles.removed)}` : '';
  return `运行时包 ${c.removedBuilds}、依赖 ${c.removedDeps}、Node ${c.removedNodes}、临时目录 ${c.removedTemps}、陈旧锁 ${c.removedLocks}${roleText}，释放 ${summary.freedBytes} 字节`;
}

function planCounts(plan: RuntimeGcSummary['plan'], roleLayout: boolean): string {
  const roleText = roleLayout
    ? `、角色目录 API ${plan.roles.api.length}、Web ${plan.roles.web.length}、Runner ${plan.roles.runner.length}、角色依赖 ${plan.roles.deps.length}、角色 Node ${plan.roles.node.length}、Runner 代际 ${plan.roles.generations.length}`
    : '';
  return `运行时包 ${plan.builds.length}、依赖 ${plan.deps.length}、Node ${plan.nodes.length}、临时目录 ${plan.temps.length}、陈旧锁 ${plan.locks.length}${roleText}`;
}

export async function runCleanup(ctx: CliContext): Promise<CliOutcome> {
  const dryRun = ctx.args.dryRun === true;
  const roleLayout = runtimeGcRoleLayoutOn(ctx.io.env);
  let summary: RuntimeGcSummary;
  try {
    summary = await runRuntimeGc({
      paths: ctx.paths,
      host: ctx.host,
      trigger: 'cli',
      dryRun,
      roleLayout,
      graceMs: runtimeGcGraceMs(ctx.io.env),
      now: ctx.io.now,
      log: ctx.log,
    });
  } catch {
    throw new CliError('cleanup_failed', '清理旧运行时失败', CLI_EXIT.FAILED, { reason: 'cleanup_failed' });
  }

  if (summary.skipped) {
    const reason = summary.skipped;
    if (reason === 'lock_busy' || reason === 'ops_busy') {
      throw new CliError(
        'cleanup_locked',
        reason === 'lock_busy' ? '清理未执行：运行时升级正在进行或 GC 锁被占用' : '清理未执行：运行时正在启动或切换',
        CLI_EXIT.FAILED,
        { reason, details: { skipped: reason } },
      );
    }
    throw new CliError('cleanup_failed', '清理未执行：无法获取进程快照', CLI_EXIT.FAILED, {
      reason,
      details: { skipped: reason },
    });
  }

  const data = summaryData(summary);
  if (dryRun) {
    const lines: string[] = [`清理预览（不修改磁盘；最近使用宽限 ${Math.round(summary.graceMs / 1000)} 秒）`];
    for (const entry of summary.entries) {
      const label = KIND_LABEL[entry.kind] ?? entry.kind;
      if (entry.action === 'remove') {
        lines.push(`[将删除] ${label} ${entry.name}`);
      } else if (entry.action === 'protected') {
        lines.push(`[保留] ${label} ${entry.name}（${entry.reasons.map(reasonText).join('、')}）`);
      } else if (entry.action === 'skipped') {
        lines.push(`[跳过] ${label} ${entry.name}（${entry.reasons.map(reasonText).join('、')}）`);
      }
    }
    lines.push(`计划删除：${planCounts(summary.plan, summary.roleLayout)}`);
    return { ok: true, exitCode: CLI_EXIT.OK, lines, data, logFields: cleanupLogFields(summary) };
  }

  const lines = [`清理完成：${describeCounts(summary)}；耗时 ${summary.durationMs} ms`];
  const deferred = summary.entries.filter((entry) => entry.action === 'deferred');
  if (deferred.length > 0) {
    ctx.io.stderr(`[hermit] 警告：${deferred.length} 项未能删除，已留待下次清理`);
    for (const entry of deferred) {
      const label = KIND_LABEL[entry.kind] ?? entry.kind;
      const detail = entry.reasons.map(reasonText).join('、');
      ctx.io.stderr(`[hermit] 警告：${label} ${entry.name} 删除失败${detail ? `（${detail}）` : ''}`);
    }
  }
  return {
    ok: true,
    exitCode: CLI_EXIT.OK,
    lines,
    data,
    logFields: cleanupLogFields(summary),
  };
}
