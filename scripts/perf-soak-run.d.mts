export interface CommandExit {
  code: number | null;
  signal: string | null;
  error?: string | null;
}

export interface SideExitInput {
  side?: string;
  exit?: CommandExit | null;
  report?: { pass?: unknown; stoppedEarly?: unknown } | null;
  otherAlive?: boolean;
  abortExists?: boolean;
}

export interface SideExitDecision {
  side?: string;
  ok: boolean;
  writeAbort: boolean;
  failure: {
    side?: string;
    exitCode: number | null;
    signal: string | null;
    error: string | null;
    reportMissing: boolean;
    reportPass: unknown;
    stoppedEarly: unknown;
  } | null;
}

export function parseCommandString(value: unknown): string[];
export function decideAfterChildExit(input?: SideExitInput): SideExitDecision;
export function runOrchestrator(options?: Record<string, unknown>): Promise<{
  pass: boolean;
  summary: Record<string, unknown>;
}>;
