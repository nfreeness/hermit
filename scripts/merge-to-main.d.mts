export interface LocalGateStep {
  label: string;
  command?: string[];
  env?: Record<string, string>;
  describe?: string;
  run?: () => void;
}

export function localGateSteps(scope: {
  run_check: boolean;
  run_typecheck: boolean;
  run_unit: boolean;
  run_server_tests: boolean;
  run_web_build: boolean;
  run_e2e: boolean;
  scope?: string;
}): LocalGateStep[];

export interface CiJob {
  name?: string;
  status?: string;
  conclusion?: string | null;
}

export function findFailedJob(jobs: CiJob[]): CiJob | null;

export interface MergeLockOwner {
  branch: string;
  mode: string;
}

export interface MergeLockOptions {
  pollMs?: number;
  staleMs?: number;
  maxWaitMs?: number;
  log?: (message: string) => void;
}

export function acquireMergeLock(lockPath: string, owner: MergeLockOwner, options?: MergeLockOptions): () => void;
