/**
 * Entry dispatch plan for `server/src/index.ts`.
 *
 * Resolves `--role`, `--handoff-candidate` and the tri-state F2a switch before
 * the log role is picked and before any boot module runs. Only this module
 * reads `state-migration.json` (for the `committed` marker) and
 * `runtime/supervisor.json` (for the auto switch); Supervisor itself never
 * reads migration/business files.
 */
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  parseBooleanFlag,
  parseSupervisorFlag,
  ROLE_LAYOUT_ENV,
  RUNNER_PROCESS_ENV,
  resolveSupervisorDecision,
  runnerProcessOn,
  SUPERVISOR_ENV,
} from './feature-flags.js';
import { isValidSupervisorState, supervisorStatePath } from './supervisor/schema.js';
import { featureFlagsInvalidMessage } from './supervisor/flag.js';

/** Mirrors `STATE_MIGRATION_FILE` in runner/migration.ts (kept out of the import graph). */
const STATE_MIGRATION_FILE = 'state-migration.json';

export interface ParsedEntryArgs {
  role?: string;
  handoffCandidate: boolean;
}

/** Parse `--role=<v>`, `--role <v>` and `--handoff-candidate` from argv. */
export function parseEntryArgs(argv: readonly string[]): ParsedEntryArgs {
  let role: string | undefined;
  let handoffCandidate = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    if (arg === '--handoff-candidate') {
      handoffCandidate = true;
      continue;
    }
    if (arg.startsWith('--role=')) {
      role = arg.slice('--role='.length);
      continue;
    }
    if (arg === '--role') {
      const next = argv[index + 1];
      if (next === undefined) {
        role = '';
      } else {
        role = next;
        index += 1;
      }
    }
  }
  return { ...(role !== undefined ? { role } : {}), handoffCandidate };
}

export interface EntryRuntimeState {
  migrationCommitted: boolean;
  supervisorStateValid: boolean;
}

async function readMigrationCommitted(stateDir: string): Promise<boolean> {
  try {
    const text = await readFile(path.join(stateDir, STATE_MIGRATION_FILE), 'utf8');
    const parsed = JSON.parse(text) as unknown;
    return (
      typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      (parsed as Record<string, unknown>).state === 'committed'
    );
  } catch {
    return false;
  }
}

async function readSupervisorStateValid(stateDir: string): Promise<boolean> {
  try {
    const text = await readFile(supervisorStatePath(stateDir), 'utf8');
    return isValidSupervisorState(JSON.parse(text) as unknown);
  } catch {
    return false;
  }
}

/** Files that decide the F2a auto mode for `stateDir`. */
export async function readEntryRuntimeState(stateDir: string): Promise<EntryRuntimeState> {
  const [migrationCommitted, supervisorStateValid] = await Promise.all([
    readMigrationCommitted(stateDir),
    readSupervisorStateValid(stateDir),
  ]);
  return { migrationCommitted, supervisorStateValid };
}

export type EntryPlan =
  | {
      kind: 'legacy';
      invalidSupervisorValue?: string;
      invalidRoleLayoutValue?: string;
      invalidRunnerProcessValue?: string;
    }
  | {
      kind: 'supervisor';
      bootstrapReason: 'legacy_entry_bootstrap' | 'role_supervisor';
      roleExplicit: boolean;
      invalidRoleLayoutValue?: string;
      invalidRunnerProcessValue?: string;
    }
  | { kind: 'handoff-candidate' }
  | { kind: 'api' }
  | { kind: 'runner'; invalidRunnerProcessValue?: string }
  | {
      kind: 'reject';
      code: 'unknown_role' | 'role_requires_supervised' | 'feature_flags_invalid';
      message: string;
    };

function defaultStateDir(env: NodeJS.ProcessEnv): string {
  if (env.HERMIT_STATE_DIR) return env.HERMIT_STATE_DIR;
  const owner = env.HERMIT_OWNER === 'desktop' || env.HERMIT_OWNER === 'dev' ? env.HERMIT_OWNER : 'cli';
  return owner === 'dev' ? path.join(os.homedir(), '.hermit-ai-dev') : path.join(os.homedir(), '.hermit-ai');
}

function rejection(
  code: 'unknown_role' | 'role_requires_supervised' | 'feature_flags_invalid',
  message: string,
): EntryPlan {
  return { kind: 'reject', code, message };
}

async function resolveFlagsForEnv(
  env: NodeJS.ProcessEnv,
  stateDir: string,
): Promise<ReturnType<typeof resolveSupervisorDecision>> {
  const parsed = parseSupervisorFlag(env[SUPERVISOR_ENV]);
  const flags =
    parsed.invalidValue === undefined && parsed.mode === 'auto'
      ? await readEntryRuntimeState(stateDir)
      : { migrationCommitted: false, supervisorStateValid: false };
  return resolveSupervisorDecision(env, flags);
}

/** Resolve the launch plan for this process. */
export async function planEntry(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  stateDir: string = defaultStateDir(env),
): Promise<EntryPlan> {
  const args = parseEntryArgs(argv);
  const role = args.role;

  if (role === 'api' || role === 'runner') {
    if (env.HERMIT_SUPERVISED !== '1') {
      return rejection(
        'role_requires_supervised',
        `[hermit] role_requires_supervised: 角色 ${role} 需要 HERMIT_SUPERVISED=1`,
      );
    }
    if (role === 'api') return { kind: 'api' };
    const invalidRunnerProcessValue = parseBooleanFlag(env[RUNNER_PROCESS_ENV]).invalidValue;
    if (runnerProcessOn(env)) {
      const { decision } = await resolveFlagsForEnv(env, stateDir);
      if (decision.kind === 'reject') {
        return rejection('feature_flags_invalid', featureFlagsInvalidMessage(decision));
      }
    }
    return {
      kind: 'runner',
      ...(invalidRunnerProcessValue !== undefined ? { invalidRunnerProcessValue } : {}),
    };
  }
  if (role !== undefined && role !== 'supervisor') {
    return rejection('unknown_role', `[hermit] unknown_role: 未知角色 ${role || '(空)'}`);
  }
  if (args.handoffCandidate) return { kind: 'handoff-candidate' };

  const { decision, invalidValue: invalidSupervisorValue } = await resolveFlagsForEnv(env, stateDir);
  if (decision.kind === 'reject') {
    return rejection('feature_flags_invalid', featureFlagsInvalidMessage(decision));
  }
  const invalidRoleLayoutValue = parseBooleanFlag(env[ROLE_LAYOUT_ENV]).invalidValue;
  const invalidRunnerProcessValue = parseBooleanFlag(env[RUNNER_PROCESS_ENV]).invalidValue;
  if (decision.kind === 'supervisor') {
    return {
      kind: 'supervisor',
      bootstrapReason: role === 'supervisor' ? 'role_supervisor' : 'legacy_entry_bootstrap',
      roleExplicit: role === 'supervisor',
      ...(invalidRoleLayoutValue !== undefined ? { invalidRoleLayoutValue } : {}),
      ...(invalidRunnerProcessValue !== undefined ? { invalidRunnerProcessValue } : {}),
    };
  }
  return {
    kind: 'legacy',
    ...(invalidSupervisorValue !== undefined ? { invalidSupervisorValue } : {}),
    ...(invalidRoleLayoutValue !== undefined ? { invalidRoleLayoutValue } : {}),
    ...(invalidRunnerProcessValue !== undefined ? { invalidRunnerProcessValue } : {}),
  };
}
