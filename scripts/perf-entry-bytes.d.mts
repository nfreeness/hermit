export interface EntryAsset {
  name: string;
  raw: number;
  gzip: number;
}

export interface EntryReport {
  generatedAt: string;
  metrics: Record<string, number>;
  files: {
    entryJs: EntryAsset[];
    preloadJs: EntryAsset[];
    entryCss: EntryAsset[];
    largestAssets: EntryAsset[];
  };
}

export interface EntryBaseline {
  metrics: Record<string, number>;
  tolerance?: { relative?: number; absoluteBytes?: number };
}

export interface EntryCheckResult {
  pass: boolean;
  checked: Array<{ metric: string; actual: number; limit: number; allowed: number }>;
  failures: Array<{ metric: string; reason: string; actual?: number; limit?: number; allowed?: number }>;
}

export const BASELINE_PATH: string;
export function measureEntryBytes(distDir?: string): EntryReport;
export function checkEntryBaseline(
  measured: { metrics: Record<string, number> },
  baseline: EntryBaseline,
): EntryCheckResult;
