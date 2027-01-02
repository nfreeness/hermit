import './bootstrap.js';
import { setProcessLogRole } from './logging/role.js';
import { planEntry } from './entry-plan.js';
import {
  warnInvalidRoleLayoutFlag,
  warnInvalidRunnerProcessFlag,
  warnInvalidSupervisorFlag,
} from './supervisor/flag.js';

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
  case 'runner': {
    await import('./roles/runner-main.js');
    break;
  }
  case 'supervisor': {
    setProcessLogRole('supervisor');
    if (plan.invalidRoleLayoutValue !== undefined || plan.invalidRunnerProcessValue !== undefined) {
      const { ensureStateDir } = await import('./config.js');
      ensureStateDir();
      const { createLogger } = await import('./logging/index.js');
      const log = createLogger({}, 'server');
      if (plan.invalidRoleLayoutValue !== undefined) {
        warnInvalidRoleLayoutFlag(log, plan.invalidRoleLayoutValue);
      }
      if (plan.invalidRunnerProcessValue !== undefined) {
        warnInvalidRunnerProcessFlag(log, plan.invalidRunnerProcessValue);
      }
    }
    const { runSupervisor } = await import('./supervisor/main.js');
    await runSupervisor({ bootstrapReason: plan.bootstrapReason });
    break;
  }
  case 'legacy': {
    setProcessLogRole('legacy');
    if (
      plan.invalidSupervisorValue !== undefined ||
      plan.invalidRoleLayoutValue !== undefined ||
      plan.invalidRunnerProcessValue !== undefined
    ) {
      const { ensureStateDir } = await import('./config.js');
      ensureStateDir();
      const { createLogger } = await import('./logging/index.js');
      const log = createLogger({}, 'server');
      if (plan.invalidSupervisorValue !== undefined) {
        warnInvalidSupervisorFlag(log, plan.invalidSupervisorValue);
      }
      if (plan.invalidRoleLayoutValue !== undefined) {
        warnInvalidRoleLayoutFlag(log, plan.invalidRoleLayoutValue);
      }
      if (plan.invalidRunnerProcessValue !== undefined) {
        warnInvalidRunnerProcessFlag(log, plan.invalidRunnerProcessValue);
      }
    }
    await import('./server-boot.js');
    break;
  }
}
