export type CiScope = 'docs' | 'ci' | 'server' | 'web' | 'desktop' | 'mixed' | 'full';

export interface CiScopeResult {
  scope: CiScope;
  run_check: boolean;
  run_typecheck: boolean;
  run_unit: boolean;
  run_server_tests: boolean;
  run_web_build: boolean;
  run_e2e: boolean;
  e2e_mode: 'none' | 'affected' | 'full';
  e2e_specs: string;
  e2e_matrix: string;
}

export function classifyChanges(
  files: string[],
  force?: string | null,
  options?: { e2eForce?: 'auto' | 'full' | 'skip' },
): CiScopeResult;
export function localMergeBlockReason(files: string[]): string | null;
