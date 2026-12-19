export interface AbortMarkerResult {
  written: boolean;
  marker: Record<string, unknown> | null;
}

export interface AbortMergeResult {
  merged: boolean;
  marker: Record<string, unknown> | null;
}

export function writeFileNoClobber(file: string, content: string): boolean;
export function readAbortMarker(file: string | null | undefined): Record<string, unknown> | null;
export function writeJsonNoClobber(file: string, value: Record<string, unknown>): AbortMarkerResult;
export function mergeAbortFailedSide(
  file: string,
  side: string,
  writeAtomic?: (file: string, value: Record<string, unknown>) => void,
): AbortMergeResult;
