export interface PerfNodeVersionCheck {
  ok: boolean;
  current: string | null;
  required: string | null;
  budgetsNode: string | null;
  message: string | null;
}

export interface PerfNodeVersionOptions {
  current?: string;
  repoRoot?: string;
  nodeVersionFile?: string;
  budgetsFile?: string;
}

export function normalizeNodeVersion(value: unknown): string | null;

export function checkPerfNodeVersion(options?: PerfNodeVersionOptions): PerfNodeVersionCheck;

export function enforcePerfNodeVersion(
  options?: PerfNodeVersionOptions,
  hooks?: { exit?: (code: number) => void; stderr?: (line: string) => void },
): PerfNodeVersionCheck;
