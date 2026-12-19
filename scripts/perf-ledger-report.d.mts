import type { SteadyTrend } from './perf-drift.mjs';

export type LedgerSample = Record<string, unknown>;
export type LedgerNumericPaths = Record<string, (sample: never) => unknown>;

export interface LedgerSummaryEntry {
  first: number;
  last: number;
  min: number;
  max: number;
  median: number;
  drift: number;
  sustainedMax?: number | null;
  trend: SteadyTrend | null;
}

export interface LedgerFailureReportInput {
  error?: unknown;
  errorAtMs?: number;
  samples?: LedgerSample[];
  numericPaths?: LedgerNumericPaths;
  driftCfg?: Record<string, unknown>;
  mode?: string;
  soakSmoke?: boolean;
  samplesCount?: number;
  intervalMs?: number;
  warmupMs?: number;
  protocol?: {
    soakHours?: number;
    earlyStop?: { ledger?: { absoluteConsecutiveSamples?: number } };
  } | null;
  driftMetricKeys?: string[];
  steadyEnabled?: boolean;
  steadyReady?: boolean;
  steadyDiag?: Record<string, unknown> | null;
  setupFailure?: { metric?: string; detail?: string; message?: string } | null;
  observerReady?: boolean;
  indexStatus?: unknown;
  sessionIds?: string[];
  activeId?: string | null;
  pageErrors?: string[];
  startedAtMs?: number | null;
  startedAt?: string | null;
  initialServer?: Record<string, unknown> | null;
  initialDiskBytes?: number;
  initialReadModelWrites?: number;
  initialReadModelWriteBytes?: number;
  initialStoreWrites?: number;
  initialStoreWriteBytes?: number;
  platform?: string;
  arch?: string;
  node?: string;
  chromium?: string | null;
  git?: Record<string, unknown>;
  budgetFile?: string | null;
}

export interface LedgerFailureReport {
  kind: string;
  version: number;
  createdAt: string;
  startedAt: string;
  durationMs: number;
  runnerError: { name: string; message: string; stack: string | null };
  environment: Record<string, unknown>;
  soak: {
    targetHours: number;
    elapsedHours: number;
    completed: boolean;
    stoppedEarly: boolean;
    stop: {
      kind: string;
      reason: string;
      detail?: unknown;
      at: string;
      elapsedMs: number;
      elapsedHours: number;
      collectedSamples: number;
    };
    smoke: boolean;
    samples: number;
    collectedSamples: number;
    intervalMs: number;
    driftWindow: {
      metrics: Record<string, { slopePerHour: number; sustainedDriftPerHour: number } | null>;
      [key: string]: unknown;
    };
    driftChecked: boolean;
  };
  setup: {
    indexStatus: unknown;
    observerReady: boolean;
    sessionRows: number;
    activeSession: boolean;
    steady: Record<string, unknown>;
    setupFailure?: Record<string, unknown>;
    initialDiskBytes: number;
    finalDiskBytes: number;
    readModelWrites: number;
    [key: string]: unknown;
  };
  summary: Record<string, LedgerSummaryEntry>;
  samples: LedgerSample[];
  pageErrors: string[];
  checks: {
    observerReady: boolean;
    clientRssMeasured: boolean;
    pageErrorsClean: boolean;
    steadyStateReady: boolean;
    earlyStopClean: boolean;
    soakDurationSatisfied: boolean;
    [key: string]: unknown;
  };
  budgets: {
    mode: string;
    file?: string;
    checked: unknown[];
    missing: unknown[];
    driftSkipped: boolean;
    failures: Array<Record<string, unknown> & { metric: string }>;
    pass: boolean;
    [key: string]: unknown;
  };
  pass: boolean;
}

export function createLedgerNumericPaths(): LedgerNumericPaths;
export function summarizeLedgerSamples(
  samples: LedgerSample[],
  numericPaths: LedgerNumericPaths,
  driftCfg: Record<string, unknown>,
  rates?: Record<string, number> | null,
  sustainedWindowSamples?: number,
): Record<string, LedgerSummaryEntry>;
export function buildDriftWindow(input: {
  driftCfg: Record<string, unknown>;
  driftMetricKeys: string[];
  samples: LedgerSample[];
  summary: Record<string, LedgerSummaryEntry>;
  startedAtMs?: number | null;
  elapsedHours: number;
}): LedgerFailureReport['soak']['driftWindow'];
export function buildLedgerFailureReport(input?: LedgerFailureReportInput): LedgerFailureReport;
