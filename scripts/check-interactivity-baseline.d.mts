export const GUARD_RELATIVE_PATH: string;

export interface InteractivityGuardBaseline {
  reviewedSinks: Record<string, { sinks?: Record<string, number>; reason?: string; owner?: string }>;
  boundaryIds: string[];
  hotIds: string[];
  sourceText: string;
  lockedSource: string;
}

export function extractInteractivityGuard(sourceText: string): InteractivityGuardBaseline;

export function compareInteractivityBaselines(
  base: InteractivityGuardBaseline,
  candidate: InteractivityGuardBaseline,
): { pass: boolean; failures: string[] };
