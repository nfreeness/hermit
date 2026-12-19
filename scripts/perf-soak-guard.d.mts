import type { SteadyTrend } from './perf-drift.mjs';

export interface GuardState {
  lastSampleKey: string | number | null;
  absolute: Record<string, { count: number; sinceMs: number | null; actual?: number; allowed?: number }>;
  drift: Record<string, { count: number; lastRate?: number; allowed?: number; evaluatedAtMs?: number | null }>;
}

export interface GuardStop {
  kind: 'hard' | 'absolute-sustained' | 'drift-sustained';
  reason: string;
  detail?: unknown;
  metric?: string;
  actual?: number;
  allowed?: number;
  atMs?: number;
  elapsedMs?: number;
  sampleKey?: string | number;
}

export interface GuardInput {
  nowMs?: number;
  sampleKey?: string | number | null;
  sampleAtMs?: number;
  elapsedMs?: number;
  hard?: Array<{ reason: string; detail?: unknown }>;
  absoluteValues?: Record<string, number | null> | null;
  absoluteAllowed?: Record<string, number>;
  driftTrends?: Record<string, SteadyTrend | null> | null;
  driftAllowed?: Record<string, number>;
  config?: {
    absoluteConsecutiveSamples?: number;
    driftEvaluateMs?: number;
    driftConfirmEvaluations?: number;
  };
}

export function createGuardState(): GuardState;
export function sustainedPeak(values: ReadonlyArray<number | null | undefined>, window?: number): number | null;
export function driftEvaluationDue(
  lastEvaluateAtMs: number | null | undefined,
  nowMs: number,
  evaluateMs: number,
): boolean;
export function updateGuard(
  state: GuardState | null | undefined,
  input?: GuardInput,
): { state: GuardState; stop: GuardStop | null };
export function soakDurationSatisfied(input: {
  mode?: string;
  soakSmoke?: boolean;
  soak?: { stoppedEarly?: boolean; smoke?: boolean; completed?: boolean } | null;
}): boolean;
export function soakPasses(input: {
  mode?: string;
  soak?: { stoppedEarly?: boolean; smoke?: boolean; completed?: boolean } | null;
  checks?: Record<string, boolean | undefined> | null;
  budgetsPass?: boolean;
  pageErrors?: unknown[] | null;
}): boolean;
