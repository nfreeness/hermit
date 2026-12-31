import type { Telemetry } from '@hermit/protocol';
import { STATE_DIR, readJson, writeJsonAtomic } from '../config.js';
import { canWritePersistentState } from '../supervisor/writer-gate.js';
import path from 'node:path';

const FILE = path.join(STATE_DIR, 'telemetry.json');
const MAX_APPLIED_EVENT_IDS = 1024;

interface StoredTelemetry extends Telemetry {
  bySession: Record<string, { costUsd: number; turns: number; durationMs: number }>;
  /** Bounded replay guard written in the same atomic write as the counters. */
  appliedEventIds?: string[];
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
  const appliedEventIds = Array.isArray(value.appliedEventIds)
    ? value.appliedEventIds.filter((id): id is string => typeof id === 'string')
    : undefined;
  cached = {
    totalCostUsd: Number(value.totalCostUsd) || 0,
    turns: Number(value.turns) || 0,
    durationMs: Number(value.durationMs) || 0,
    bySession: value.bySession && typeof value.bySession === 'object' ? value.bySession : {},
    ...(appliedEventIds ? { appliedEventIds } : {}),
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
  eventId?: string,
): void {
  const value = load();
  if (eventId && value.appliedEventIds?.includes(eventId)) return;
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
  if (eventId) {
    if (!value.appliedEventIds) value.appliedEventIds = [];
    const applied = value.appliedEventIds;
    applied.push(eventId);
    if (applied.length > MAX_APPLIED_EVENT_IDS) applied.splice(0, applied.length - MAX_APPLIED_EVENT_IDS);
  }
  if (!canWritePersistentState()) return;
  try {
    writeJsonAtomic(FILE, value);
  } catch {
    // Telemetry is best effort.
  }
}

/** Test seam: drop the module cache so a later read simulates a restart. */
export function __resetTelemetryForTests(): void {
  cached = null;
}

/** Writer activation reloads telemetry from disk. */
export function reloadTelemetryForWriter(): void {
  cached = null;
}
