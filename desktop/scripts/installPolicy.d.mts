export const DEFAULT_APP_NAME: string;
export const DEFAULT_APP_PATH: string;
export const ISOLATION_ENV_KEYS: readonly string[];
export const PASS_THROUGH_ENV_KEYS: readonly string[];
export const EXIT_CODES: { readonly ok: 0; readonly failed: 1; readonly rollbackFailed: 2 };

export interface ResolveAppTargetInput {
  appPathArg?: string | null;
  env?: Record<string, string | undefined>;
  homeDir?: string;
}

export type ResolvedAppTarget =
  | {
      ok: true;
      appPath: string;
      appName: string;
      parentDir: string;
      isolated: boolean;
      explicit: boolean;
      isDefault: boolean;
    }
  | { ok: false; reason: string };

export function isolationEnvPresent(env?: Record<string, string | undefined>): boolean;
export function resolveAppTarget(input?: ResolveAppTargetInput): ResolvedAppTarget;
export function isHermitServerCommand(command: string): boolean;
export function isAppMainCommand(command: string): boolean;
export function isAppMainForPath(command: string, appPath: string): boolean;
export function classifyProcesses(rows?: Array<{ pid?: number; command?: string }>): {
  appPids: number[];
  serverPids: number[];
};
export function shellPidsForPath(
  rows: Array<{ pid?: number; command?: string }> | undefined,
  appPath: string,
): number[];

export interface LaunchPlan {
  mode: 'open' | 'spawn';
  command: string;
  args: string[];
  env: Record<string, string>;
}

export function planLaunch(input: {
  appPath: string;
  isolated: boolean;
  env?: Record<string, string | undefined>;
}): LaunchPlan;

export function appLaunchEnv(env?: Record<string, string | undefined>): Record<string, string | undefined>;

export function stagingPaths(input: { appPath: string; pid: number; nowMs: number }): {
  parentDir: string;
  appName: string;
  staging: string;
  backup: string;
  stagingPrefix: string;
  backupPrefix: string;
};

export function planInterruptedRecovery(input: {
  entries?: string[];
  appName: string;
  appExists: boolean;
  nowMs: number;
  mtimes?: Record<string, number>;
  maxAgeMs?: number;
}): { removeStaging: string[]; restoreBackup: string | null; warnBackups: string[] };

export function parseLogLines(text: string | null | undefined): Array<Record<string, unknown>>;

export function findMatchingAttach(
  logLines: Array<Record<string, unknown>> | undefined,
  input: {
    expectedVersion: string;
    expectedPort: number;
    serverPid?: number;
    expectedMode?: string;
  },
): Record<string, unknown> | null;

export interface HealthSnapshot {
  ok: boolean;
  status: number;
  body: Record<string, unknown> | null;
}

export interface AttachEvaluation {
  done: boolean;
  reason?: string;
  attach?: { data?: Record<string, unknown>; [key: string]: unknown };
  serverPid?: number;
  buildId?: string | null;
}

export function evaluateAttach(input: {
  shellRunning: boolean;
  health: HealthSnapshot | null | undefined;
  logLines: Array<Record<string, unknown>> | undefined;
  expectedVersion: string;
  expectedPort: number;
  expectedMode: string;
  beforeServerPid?: number | null;
  identityMatches?: boolean;
  beforeIdle?: boolean;
}): AttachEvaluation;

export function planRollback(input: { hadOld: boolean; backupExists: boolean }): {
  action: 'none' | 'manual' | 'restore';
  restoreBackup: boolean;
  restartOld: boolean;
  exitCode: number;
  reason: string;
};

export function exitCodeForOutcome(outcome: string): number;
export function shouldKeepBackup(input: {
  hadOld: boolean;
  hadServer: boolean;
  runtimeLauncher?: string;
  attachMode?: string;
}): boolean;
export function manualRollbackSteps(input: { appPath: string; backupPath: string; isolated?: boolean }): string[];

export function dryRunLines(input: {
  appPath: string;
  source: string;
  appPids?: number[];
  beforeHealth?: HealthSnapshot | null;
  hadServer?: boolean;
  isolated?: boolean;
  force?: boolean;
}): string[];
