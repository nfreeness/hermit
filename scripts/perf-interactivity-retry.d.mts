export const NON_RETRYABLE_INTERACTIVITY_METRICS: readonly string[];

export interface InteractivityRetryInput {
  check: boolean;
  observe?: boolean;
  attemptsDone: number;
  report: { ok?: boolean; errors?: string[] } | null;
  validation?: { pass?: boolean; failures?: string[] } | null;
  budgetResult?: {
    pass?: boolean;
    failures?: Array<{ kind?: string; metric?: string; [key: string]: unknown }>;
  } | null;
}

export interface InteractivityRetryDecision {
  retry: boolean;
  reason: string;
}

export function decideInteractivityRetry(input: InteractivityRetryInput): InteractivityRetryDecision;

export function firstAttemptReportPath(outFile: string): string;
