export interface NeededJob {
  result?: string;
  outputs?: Record<string, string>;
}

export function verifyRequired(
  needs: Record<string, NeededJob>,
  expected: {
    eventName: string;
    runUnit: boolean;
    runServerTests: boolean;
    runWebBuild: boolean;
    runE2e: boolean;
  },
): string[];
