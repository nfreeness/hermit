export interface DesktopLogEntry {
  at: string;
  atMs: number;
  event: string;
  window: number;
  fields: Record<string, unknown>;
}

export interface DesktopMemorySample {
  at: string;
  atMs: number;
  window: number;
  pid?: number;
  workingSetMb: number;
  peakWorkingSetMb: number;
  heapMb?: number;
  periodic?: boolean;
}

export interface DesktopMemoryParse {
  memory: DesktopMemorySample[];
  totalLines: number;
  malformedLines: number;
  invalidMemoryLines: number;
}

export interface DesktopCooldownViolation {
  window: number;
  pid?: number;
  at: string;
  previousAt: string;
  gapMs: number;
  cooldownMs: number;
}

export interface SeriesStats {
  first: number;
  last: number;
  min: number;
  max: number;
  median: number;
  drift: number;
}

export interface DesktopMemoryReport {
  kind: string;
  version: number;
  createdAt: string;
  logFile: string;
  durationMs: number;
  parse: { totalLines: number; malformedLines: number; invalidMemoryLines: number };
  cooldownMs: number;
  thresholdKb: number;
  cooldownViolations: DesktopCooldownViolation[];
  summary: Record<string, SeriesStats>;
  samples: DesktopMemorySample[];
}

export const RENDERER_MEMORY_EVENT: string;
export const MEMORY_LOG_THRESHOLD_KB: number;
export const MEMORY_LOG_COOLDOWN_MS: number;

export function parseLogFields(rest: string): Record<string, unknown> | null;
export function parseDesktopLogLine(line: string): DesktopLogEntry | null;
export function parseDesktopLog(text: string): DesktopMemoryParse;
export function findCooldownViolations(memory: DesktopMemorySample[], cooldownMs?: number): DesktopCooldownViolation[];
export function buildDesktopMemoryReport(options: {
  logFile: string;
  parsed: DesktopMemoryParse;
  cooldownMs?: number;
  createdAt?: string;
}): DesktopMemoryReport;
