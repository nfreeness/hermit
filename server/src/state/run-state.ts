import { readJson, writeJsonAtomic } from '../config.js';
import { bumpRuntimeVersion } from './runtime-version.js';
import { runsFilePath } from '../runner/paths.js';

/**
 * A tiny crash breadcrumb: runs that were live when the process died. The
 * server never resumes them — it only tells clients that the turn was
 * interrupted so the transcript is not mistaken for a clean stop.
 */
interface RunStateFile {
  runs: { runId: string; sessionId: string; cwd: string; startedAt: string }[];
}

function load(): RunStateFile {
  const value = readJson<RunStateFile>(runsFilePath(), { runs: [] });
  return value && Array.isArray(value.runs) ? value : { runs: [] };
}

function save(value: RunStateFile): void {
  try {
    writeJsonAtomic(runsFilePath(), value);
  } catch {
    /* best effort */
  }
}

export function markRunStarted(runId: string, sessionId: string, cwd: string): void {
  const value = load();
  if (value.runs.some((run) => run.runId === runId)) return;
  value.runs.push({ runId, sessionId, cwd, startedAt: new Date().toISOString() });
  save(value);
  bumpRuntimeVersion();
}

export function markRunEnded(runId: string): void {
  const value = load();
  const next = value.runs.filter((run) => run.runId !== runId);
  if (next.length !== value.runs.length) {
    save({ runs: next });
    bumpRuntimeVersion();
  }
}

/** Returns interrupted runs once, then clears the crumb file. */
export function takeInterruptedRuns(): { runId: string; sessionId: string; cwd: string }[] {
  const value = load();
  if (value.runs.length === 0) return [];
  save({ runs: [] });
  bumpRuntimeVersion();
  return value.runs;
}
