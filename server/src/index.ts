import './bootstrap.js';
import { setProcessLogRole } from './logging/role.js';
import { planEntry } from './entry-plan.js';
import { warnInvalidSupervisorFlag } from './supervisor/flag.js';

/**
 * Server anchor entry: resolve the role/switch plan first, choose the per-role
 * log file, then load either the unchanged legacy boot body, the Supervisor
 * skeleton, or the supervised API role entry.
 */
const plan = await planEntry(process.argv.slice(2), process.env);

switch (plan.kind) {
  case 'reject': {
    console.error(plan.message);
    process.exit(1);
    break;
  }
  case 'handoff-candidate': {
    // Strict read-only P2a skeleton: no lock, state files, socket or bind.
    console.error('[hermit] handoff_candidate: P2a 无交接指令，退出');
    break;
  }
  case 'api': {
    setProcessLogRole('api');
    await import('./roles/api-main.js');
    break;
  }
  case 'supervisor': {
    setProcessLogRole('supervisor');
    const { runSupervisor } = await import('./supervisor/main.js');
    await runSupervisor({ bootstrapReason: plan.bootstrapReason });
    break;
  }
  case 'legacy': {
    setProcessLogRole('legacy');
    if (plan.invalidSupervisorValue !== undefined) {
      const { ensureStateDir } = await import('./config.js');
      ensureStateDir();
      const { createLogger } = await import('./logging/index.js');
      warnInvalidSupervisorFlag(createLogger({}, 'server'), plan.invalidSupervisorValue);
    }
    await import('./server-boot.js');
    break;
  }
}
