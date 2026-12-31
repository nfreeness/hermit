import path from 'node:path';
import type { DesktopLogData } from '@hermit/runtime/log';
import { exportLegacy } from '../runner/export-legacy.js';
import { runnerGeneration } from '../runner/paths.js';
import { MigrationError, type MigrationLog } from '../runner/migration.js';
import type { CliContext, CliOutcome } from './context.js';
import { CLI_EXIT, CliError } from './errors.js';

function failureMessage(error: MigrationError): string {
  const blockers = error.details?.blockers;
  const blockerText =
    Array.isArray(blockers) && blockers.length > 0 ? `（${blockers.map((item) => String(item)).join('、')}）` : '';
  const stateText = error.state ? `；状态保持 ${error.state}` : '';
  return `${error.message}${blockerText}${stateText}`;
}

export async function runExportLegacy(ctx: CliContext): Promise<CliOutcome> {
  const stateDir = ctx.paths.home;
  const dataDir = ctx.io.env.HERMIT_DATA_DIR ? path.resolve(ctx.io.env.HERMIT_DATA_DIR) : stateDir;
  const generation = runnerGeneration(ctx.io.env);
  const log: MigrationLog = {
    info: (msg, data) => ctx.log(msg, (data ?? {}) as DesktopLogData),
    warn: (msg, data) => ctx.log(msg, (data ?? {}) as DesktopLogData),
  };
  try {
    const result = await exportLegacy({
      stateDir,
      dataDir,
      generation,
      host: ctx.host,
      now: ctx.io.now,
      log,
    });
    const data = {
      result: result.result,
      state: result.state,
      generation: result.generation,
      exported: result.exported,
      cleanedGeneration: result.cleanedGeneration,
    };
    if (result.result === 'exported') {
      return {
        ok: true,
        exitCode: CLI_EXIT.OK,
        lines: [
          `导出回退完成：generation ${result.generation} 的 ${result.exported.length} 项已导出回旧路径并写入 rolled_back；新代目录已清理，旧单进程入口可启动`,
        ],
        data,
      };
    }
    if (result.result === 'no_export_needed') {
      return {
        ok: true,
        exitCode: CLI_EXIT.OK,
        lines: [`无需导出回退：当前迁移状态为 ${result.state === 'none' ? '未迁移' : result.state}`],
        data,
      };
    }
    return {
      ok: true,
      exitCode: CLI_EXIT.OK,
      lines: [
        result.cleanedGeneration
          ? '旧布局已回退（rolled_back），并清理了残留的新代目录'
          : '旧布局已回退（rolled_back），无需重复导出',
      ],
      data,
    };
  } catch (error) {
    if (error instanceof MigrationError) {
      throw new CliError('export_legacy_failed', failureMessage(error), CLI_EXIT.FAILED, {
        reason: error.reason,
        details: {
          state: error.state ?? 'none',
          ...(error.details ?? {}),
        },
      });
    }
    throw new CliError('export_legacy_failed', '导出回退失败', CLI_EXIT.FAILED, {
      reason: 'export_legacy_failed',
    });
  }
}
