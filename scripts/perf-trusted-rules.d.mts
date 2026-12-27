export const TRUSTED_PROTOCOL_PATH: string;
export const TRUSTED_CHECKER_PATH: string;
export const TRUSTED_PAIRING_PATH: string;
export const TRUSTED_BASE_HELPER_PATH: string;
export const TRUSTED_BUDGETS_PATH: string;
export const TRUSTED_NODE_VERSION_PATH: string;
export const TRUSTED_HARNESS_PATHS: Readonly<{
  fixture: string;
  corpus: string;
  codexCorpus: string;
  serverScript: string;
}>;
export const TRUSTED_GATE_PATHS: readonly string[];
export const RULE_CHANGE_ALLOWED_PATTERNS: readonly RegExp[];

export interface TrustedPerfHarness {
  fixtureFile: string;
  corpusFile: string;
  codexCorpusFile: string;
  serverScript: string;
}

export interface TrustedPerfHarnessModules {
  fixtureApi: {
    writeDenseTextTranscript: (file: string, targetBytes?: number, options?: Record<string, unknown>) => unknown;
  };
  corpus: {
    SESSION_IDS: Record<string, string>;
    PROJECT_NAMES: Record<string, string>;
    projectPaths: (repoRoot: string) => Record<string, string>;
    writeCorpus: (options: { claudeConfigDir: string; repoRoot: string }) => void;
  };
  codexCorpus: {
    codexHomeFor: (sandboxDir: string) => string;
    writeCodexCorpus: (options: { codexHome: string; repoRoot: string }) => void;
  };
  serverScript: string;
}

export function importTrustedPerfHarness(harness: TrustedPerfHarness): Promise<TrustedPerfHarnessModules>;

export interface BudgetTighteningResult {
  pass: boolean;
  failures: string[];
}

export function validateInteractivityBudgetTightening(
  baseBudgets: unknown,
  candidateBudgets: unknown,
): BudgetTighteningResult;

export interface TrustedPerfRules {
  ok: boolean;
  failures: string[];
  cleanup: () => void;
  baseRef?: string;
  baseCommit?: string;
  budgets?: Record<string, any>;
  baseBudgets?: Record<string, any>;
  protocol?: {
    INTERACTIVITY_SCENARIO: Record<string, number>;
    INTERACTIVITY_TRIALS: number;
    INTERACTIVITY_REQUIRED_METRICS: readonly string[];
    aggregateTrialMetrics: (trials: Array<Record<string, number>>) => Record<string, number>;
  };
  budgetApi?: {
    validateInteractivityReport: (
      report: unknown,
      budgets: unknown,
      options?: { allowDirty?: boolean },
    ) => { pass: boolean; failures: string[] };
    checkPerfBudgets: (kind: string, report: unknown, budgets: unknown, mode?: string) => unknown;
  };
  budgetsFile?: string;
  baseBudgetsFile?: string;
  baseNodeVersionFile?: string;
  baseEnvironment?: { node?: string; platform?: string } | null;
  pairingApi?: typeof import('./perf-interactivity-pairing.mjs');
  baseHelper?: typeof import('./perf-interactivity-base.mjs');
  pairingFile?: string;
  baseHelperFile?: string;
  harness?: TrustedPerfHarness;
  nodeVersionFile?: string;
  ruleChange?: boolean;
  differingGateFiles?: string[];
}

export function loadTrustedPerfRules(options: {
  repoRoot: string;
  baseRef: string | undefined;
}): Promise<TrustedPerfRules>;
