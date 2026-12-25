import type { Telemetry } from '@hermit/protocol';
import { STATE_DIR, readJson, writeJsonAtomic } from '../config.js';
import path from 'node:path';

const FILE = path.join(STATE_DIR, 'telemetry.json');

interface StoredTelemetry extends Telemetry {
  bySession: Record<string, { costUsd: number; turns: number; durationMs: number }>;
}

const empty: StoredTelemetry = {
  totalCostUsd: 0,
  turns: 0,
  durationMs: 0,
  bySession: {},
};

let cached: StoredTelemetry | null = null;

function load(): StoredTelemetry {
  if (cached) return cached;
  const value = readJson<StoredTelemetry>(FILE, empty);
  cached = {
    totalCostUsd: Number(value.totalCostUsd) || 0,
    turns: Number(value.turns) || 0,
    durationMs: Number(value.durationMs) || 0,
    bySession: value.bySession && typeof value.bySession === 'object' ? value.bySession : {},
  };
  return cached;
}

export function getTelemetry(): Telemetry {
  const value = load();
  return {
    totalCostUsd: value.totalCostUsd,
    turns: value.turns,
    durationMs: value.durationMs,
  };
}

export function recordTurn(
  sessionId: string | null,
  costUsd: number | undefined,
  durationMs: number | undefined,
): void {
  const value = load();
  const cost = typeof costUsd === 'number' && Number.isFinite(costUsd) ? costUsd : 0;
  const duration = typeof durationMs === 'number' && Number.isFinite(durationMs) ? durationMs : 0;
  value.turns += 1;
  value.totalCostUsd += cost;
  value.durationMs += duration;
  if (sessionId) {
    const entry = value.bySession[sessionId] ?? { costUsd: 0, turns: 0, durationMs: 0 };
    entry.costUsd += cost;
    entry.turns += 1;
    entry.durationMs += duration;
    value.bySession[sessionId] = entry;
  }
  try {
    writeJsonAtomic(FILE, value);
  } catch {
    // Telemetry is best effort.
  }
}
