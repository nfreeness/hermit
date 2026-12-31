/**
 * Supervised API role entry.
 *
 * Requires `--role=api` and `HERMIT_SUPERVISED=1`; connects to the Supervisor's
 * internal IPC socket, authenticates with the per-boot key, then runs the
 * shared server boot in supervised mode on `run/api-<apiBootId>.sock`.
 */
import { setProcessLogRole } from '../logging/role.js';
import { parseEntryArgs } from '../entry-plan.js';

const args = parseEntryArgs(process.argv.slice(2));

if (args.role !== 'api') {
  console.error(`[hermit] unknown_role: api-main 需要 --role=api（收到 ${args.role ?? '(无)'}）`);
  process.exit(1);
} else if (process.env.HERMIT_SUPERVISED !== '1') {
  console.error('[hermit] role_requires_supervised: 角色 api 需要 HERMIT_SUPERVISED=1');
  process.exit(1);
} else {
  setProcessLogRole('api');
  try {
    const { runSupervisedApi } = await import('./supervised-api.js');
    await runSupervisedApi();
  } catch (error) {
    const code =
      (error as NodeJS.ErrnoException | undefined)?.code ??
      ((error as { reason?: string } | undefined)?.reason ? 'ipc_handshake_rejected' : 'api_start_failed');
    const reason = (error as { reason?: string } | undefined)?.reason;
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[hermit] api_start_failed: ${code}${reason ? ` (${reason})` : ''}: ${message}`);
    process.exit(1);
  }
}
