export type CiScope = 'docs' | 'server' | 'web' | 'desktop' | 'mixed' | 'full';

export interface CiScopeResult {
  scope: CiScope;
  run_check: boolean;
  run_typecheck: boolean;
  run_unit: boolean;
  run_server_tests: boolean;
  run_web_build: boolean;
  run_e2e: boolean;
}

export function classifyChanges(files: string[], force?: string | null): CiScopeResult;
export function localMergeBlockReason(files: string[]): string | null;
