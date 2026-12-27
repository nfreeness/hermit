export interface BaseStepResult {
  ok: boolean;
  timedOut: boolean;
  failures: string[];
}

export interface InstallBaseResult extends BaseStepResult {
  code: number | null;
  stderrTail: string;
}

export interface WorkspaceResolutionResult {
  ok: boolean;
  failures: string[];
  packages: Record<string, string>;
}

export function createBaseCheckoutDir(repoRoot: string): string;
export function extractBaseCheckout(input: {
  repoRoot: string;
  baseCommit: string;
  destDir: string;
  deadlineAt?: number | null;
  timeoutMs?: number;
}): Promise<BaseStepResult>;
export function installBaseDependencies(input: {
  baseDir: string;
  deadlineAt?: number | null;
  timeoutMs?: number;
}): Promise<InstallBaseResult>;
export function verifyBaseWorkspaceResolution(input: {
  baseDir: string;
  packages?: string[];
}): WorkspaceResolutionResult;
export function cleanupBaseCheckout(destDir: string | null | undefined): boolean;
