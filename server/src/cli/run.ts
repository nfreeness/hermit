import { CLI_USAGE, parseCliArgs, type ParsedCliArgs } from './args.js';
import { createCliContext, defaultCliIO, type CliContext, type CliIO, type CliOutcome } from './context.js';
import { CLI_EXIT, CliError } from './errors.js';
import { runInstall } from './install.js';
import { runRestart, runStart, runStatus, runStop } from './lifecycle.js';
import { redactLogLine, runLogs } from './logs.js';
import { runOpen } from './open.js';
import { runCleanup, runService } from './service.js';
import { runUpgrade } from './upgrade.js';
import { readTokenInMemory } from './runtimeState.js';

async function dispatch(ctx: CliContext): Promise<CliOutcome> {
  switch (ctx.args.command) {
    case 'install':
      return runInstall(ctx);
    case 'start':
      return runStart(ctx);
    case 'stop':
      return runStop(ctx);
    case 'restart':
      return runRestart(ctx);
    case 'status':
      return runStatus(ctx);
    case 'logs':
      return runLogs(ctx);
    case 'open':
      return runOpen(ctx);
    case 'upgrade':
      return runUpgrade(ctx);
    case 'service':
      return runService(ctx) as Promise<CliOutcome>;
    case 'cleanup':
      return runCleanup(ctx) as Promise<CliOutcome>;
    default:
      throw new CliError('usage', '未知命令', CLI_EXIT.USAGE, { reason: 'usage' });
  }
}

function logCommand(
  ctx: CliContext,
  args: ParsedCliArgs,
  ok: boolean,
  fields: { reason?: string; buildKey?: string; pid?: number },
): void {
  if (args.command === 'logs' || args.command === 'help') return;
  ctx.log('cli_command', {
    command: args.rawCommand ?? args.command,
    ok,
    ...(fields.reason ? { reason: fields.reason } : {}),
    ...(fields.buildKey ? { buildKey: fields.buildKey } : {}),
    ...(typeof fields.pid === 'number' ? { pid: fields.pid } : {}),
  });
}

function writeOutcome(io: CliIO, args: ParsedCliArgs, outcome: CliOutcome): void {
  if (args.json) {
    const payload = { ok: outcome.ok, command: args.rawCommand ?? args.command, ...(outcome.data ?? {}) };
    io.stdout(JSON.stringify(payload));
    return;
  }
  for (const line of outcome.lines ?? []) io.stdout(`[hermit] ${line}`);
  for (const line of outcome.rawLines ?? []) io.stdout(line);
}

function writeError(io: CliIO, args: ParsedCliArgs, error: CliError, token: string | null): void {
  const message = redactLogLine(error.message || '操作失败', token);
  if (args.json) {
    io.stdout(
      JSON.stringify({
        ok: false,
        command: args.rawCommand ?? args.command,
        code: error.code,
        ...(error.reason ? { reason: error.reason } : {}),
        message,
        ...(error.details ?? {}),
      }),
    );
    return;
  }
  io.stderr(`[hermit] ${message}`);
}

/**
 * CLI entry shared by the wrapper script and tests. Never prints or logs the
 * local token; use --home/--port to isolate state.
 */
export async function runCli(argv: string[], ioOverrides: Partial<CliIO> = {}): Promise<number> {
  const parsed = parseCliArgs(argv);
  const fallbackIO = { ...defaultCliIO(), ...ioOverrides };
  if (!parsed.ok) {
    fallbackIO.stderr(`[hermit] 用法错误：${parsed.message}`);
    return CLI_EXIT.USAGE;
  }
  const args = parsed.args;
  if (args.command === 'help') {
    for (const line of CLI_USAGE.split('\n')) fallbackIO.stdout(line);
    return CLI_EXIT.OK;
  }
  const ctx = createCliContext(args, fallbackIO, { log: args.command !== 'logs' });
  const token = readTokenInMemory(ctx.paths.tokenFile);
  try {
    const outcome = await dispatch(ctx);
    logCommand(ctx, args, outcome.ok, {
      ...(outcome.ok
        ? {}
        : { reason: String(outcome.data?.state ?? outcome.error?.reason ?? outcome.error?.code ?? 'failed') }),
      ...(outcome.logFields ?? {}),
    });
    writeOutcome(ctx.io, args, outcome);
    return outcome.exitCode;
  } catch (error) {
    const cliError =
      error instanceof CliError
        ? error
        : new CliError('cli_failed', error instanceof Error ? error.message : '命令执行失败', CLI_EXIT.FAILED, {
            reason: 'cli_failed',
          });
    if (!(error instanceof CliError)) {
      ctx.log('cli_error', { ok: false, reason: 'unexpected', command: args.rawCommand ?? args.command });
    }
    const details = cliError.details ?? {};
    const detailBuildKey = typeof details.buildKey === 'string' ? details.buildKey : undefined;
    const detailPid = typeof details.pid === 'number' ? details.pid : undefined;
    logCommand(ctx, args, false, {
      reason: cliError.reason ?? cliError.code,
      ...(detailBuildKey ? { buildKey: detailBuildKey } : {}),
      ...(detailPid !== undefined ? { pid: detailPid } : {}),
    });
    writeError(ctx.io, args, cliError, token);
    return cliError.exitCode;
  }
}

export { CLI_EXIT };
