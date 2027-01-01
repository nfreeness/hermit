export interface E2eArea {
  name: string;
  paths: RegExp[];
  specs: string[];
}

export interface E2eScopeResult {
  e2e_mode: 'none' | 'affected' | 'full';
  e2e_specs: string;
  e2e_matrix: string;
}

export const E2E_SHARDS: number;
export const E2E_AREAS: E2eArea[];
export const E2E_BASE_SPECS: string[];
export function classifyE2e(
  files: string[],
  options?: { runE2e?: boolean; force?: 'auto' | 'full' | 'skip' },
): E2eScopeResult;
