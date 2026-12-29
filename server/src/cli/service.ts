import { CLI_EXIT, CliError } from './errors.js';
import type { CliContext } from './context.js';

/** Parse-only stubs for commands owned by later slices (D service, E cleanup). */
export async function runService(_ctx: CliContext): Promise<never> {
  throw new CliError(
    'service_unsupported',
    '系统服务托管尚未启用（service install|uninstall|status 将在后续版本提供）；当前请使用 hermit start/stop',
    CLI_EXIT.UNSUPPORTED,
    { reason: 'not_implemented' },
  );
}

export async function runCleanup(_ctx: CliContext): Promise<never> {
  throw new CliError('cleanup_unsupported', '旧运行时清理尚未启用（cleanup 将在后续版本提供）', CLI_EXIT.UNSUPPORTED, {
    reason: 'not_implemented',
  });
}
