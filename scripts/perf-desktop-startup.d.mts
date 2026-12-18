export interface StartupSegment {
  window: number;
  at: string;
  loadPlan: string | null;
  show: boolean;
  createdAtMs: number;
  skeletonLoadedMs: number | null;
  readyToShowMs: number | null;
  serverReadyMs: number | null;
  windowLoadedMs: number | null;
  loadedDeferred: boolean | null;
  loadedShown: boolean | null;
}

export interface StartupHiddenEarlyLoad {
  window: number;
  loadPlan: string | null;
  windowLoadedMs: number | null;
}

export interface StartupParse {
  segments: StartupSegment[];
  totalLines: number;
  malformedLines: number;
  invalidStartupLines: number;
}

export interface StartupSeriesStats {
  first: number;
  last: number;
  min: number;
  max: number;
  median: number;
  drift: number;
}

export interface DesktopStartupReport {
  kind: string;
  version: number;
  createdAt: string;
  logFile: string;
  durationMs: number;
  parse: { totalLines: number; malformedLines: number; invalidStartupLines: number };
  summary: Record<string, StartupSeriesStats>;
  hiddenEarlyLoads?: StartupHiddenEarlyLoad[];
  segments: StartupSegment[];
}

export function parseStartupEvents(text: string): StartupParse;
export function buildDesktopStartupReport(options: {
  logFile: string;
  parsed: StartupParse;
  createdAt?: string;
}): DesktopStartupReport;
