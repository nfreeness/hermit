export type PairingSideName = 'base' | 'candidate';

export interface PairingTrialMetrics {
  [metric: string]: number | undefined;
}

export interface PairingTrialLike {
  errors?: string[];
  metrics?: PairingTrialMetrics;
}

export interface PairingTriggerResult {
  trigger: boolean;
  reason: string;
  metrics?: string[];
}

export interface PairingMetricDecision {
  meanLogRatio: number;
  centeredMeanLogRatio: number;
  medianLogRatio: number;
  centeredMedianLogRatio: number;
  medianRatio: number;
  centeredMedianRatio: number;
  medianDeltaMs: number;
  effect: number;
  eligible: boolean;
}

export interface PairingCompositeDecision {
  meanLogRatio: number;
  medianLogRatio: number;
  medianRatio: number;
  effect: number;
  positivePairs: number;
  eligible: boolean;
}

export interface PairingDecision {
  ok: boolean;
  failures: string[];
  regression: boolean;
  k?: number;
  alpha?: number;
  oneSided?: string;
  permutationPatterns?: number;
  permutationCount?: number;
  pValue?: number;
  decisiveMetric?: string;
  decisiveKind?: 'metric' | 'composite';
  observedEffect?: number | null;
  maxEffect?: number;
  meanLogRatio?: number;
  medianLogRatio?: number;
  medianRatio?: number;
  medianDeltaMs?: number | null;
  centeredMedianRatio?: number | null;
  consistency?: { positivePairs: number; requiredPairs: number; pass: boolean };
  practicalThreshold?: {
    ratio: number;
    centeredRatio: number | null;
    minAbsoluteDeltaMs: number | null;
    pass: boolean;
  };
  ci95?: { statistic: string; seed: number; lowerRatio: number; upperRatio: number };
  composite?: PairingCompositeDecision;
  metrics?: Record<string, PairingMetricDecision>;
}

export interface AbsoluteSloDiagnostic {
  metric: string;
  candidate: number;
  base: number;
  threshold: number;
  deferrable: boolean;
  candidateOver: boolean;
  baseOver: boolean;
  classification:
    | 'both-over-threshold'
    | 'candidate-over-base-within'
    | 'base-over-candidate-within'
    | 'both-within-threshold';
}

export interface AbsoluteSloResult {
  pass: boolean;
  failures: Array<{
    metric: string;
    reason: string;
    candidate?: number;
    base?: number;
    threshold?: number;
  }>;
  diagnostics: AbsoluteSloDiagnostic[];
}

export interface PairEnvironment {
  node?: string;
  platform?: string;
  arch?: string;
  cpus?: number;
  totalMemBytes?: number;
}

export interface PairProtocolSnapshot {
  trials?: number;
  probeIntervalMs?: number;
  steadyMs?: number;
  diagIntervalMs?: number;
  corpus?: Record<string, number | string | boolean | undefined>;
  backfill?: { staleParserVersion?: number; clearedTailTables?: boolean };
}

export const PAIRING_PAIRS: number;
export const PAIRING_ALPHA: number;
export const PAIRING_PRACTICAL_RATIO: number;
export const PAIRING_CENTERED_PRACTICAL_RATIO: number;
export const PAIRING_COMPOSITE_PRACTICAL_RATIO: number;
export const PAIRING_POWER_EFFECT_RATIO: number;
export const PAIRING_TIMEOUT_MS: number;
export const PAIRING_MIN_ABSOLUTE_DELTA_MS: number;
export const PAIRING_LANE_MIN_ABSOLUTE_DELTA: number;
export const PAIRING_MIN_ABSOLUTE_DELTA_FRACTION: number;
export const PAIRING_BOOTSTRAP_RESAMPLES: number;
export const PAIRING_BOOTSTRAP_SEED: number;
export const PAIRING_COMPOSITE_DECISIVE_METRIC: string;
export const PAIRING_LANE_METRICS: readonly string[];
export const PAIRING_DEFERRABLE_METRICS: readonly string[];

export function buildPairingOrder(pairs?: number): PairingSideName[];
export function evaluatePairingTrigger(input: {
  check?: boolean;
  observe?: boolean;
  trusted?: boolean;
  report?: { ok?: boolean; errors?: unknown[] } | null;
  validation?: { pass?: boolean; failures?: unknown[] } | null;
  budgetResult?: { pass?: boolean; failures?: Array<{ kind?: string; metric?: string }> } | null;
}): PairingTriggerResult;
export function validatePairTrials(input: {
  side: PairingSideName;
  trials: PairingTrialLike[];
  requiredMetrics: readonly string[];
  expectedCount?: number;
}): string[];
export function validatePairScenario(input: {
  protocol: PairProtocolSnapshot | null | undefined;
  expectedScenario: Record<string, number>;
  expectedTrials?: number;
}): string[];
export function validatePairEnvironment(input: {
  environment: PairEnvironment | null | undefined;
  expectedEnvironment: PairEnvironment | null | undefined;
}): string[];
export function validatePairProvenance(input: {
  side: PairingSideName;
  commit: string | undefined;
  dirty: boolean | undefined;
  expectedCommit: string;
  allowDirty?: boolean;
}): string[];
export function maxTrialMetrics(trials: PairingTrialLike[]): Record<string, number>;
export function evaluateAbsoluteSlo(input: {
  candidateMax: Record<string, number>;
  baseMax: Record<string, number>;
  thresholds: Record<string, number>;
}): AbsoluteSloResult;
export function computePairingDecision(input: {
  pairs: Array<{ base: Record<string, number>; candidate: Record<string, number> }>;
  thresholds: Record<string, number>;
}): PairingDecision;
