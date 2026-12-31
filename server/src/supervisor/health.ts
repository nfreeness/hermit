/**
 * Supervisor health payload + API heartbeat cache.
 *
 * `/api/health` is answered from memory only. Release identity fields come
 * from the active release; top-level pid/bootId identify the Supervisor.
 * Counts are trusted only while a fresh heartbeat from the current active API
 * is inside the TTL; otherwise `countsKnown` is false and the legacy numeric
 * fields fall back to `max(lastKnown, 1)` so old shells stay conservative.
 */
import { PROTOCOL_EPOCH } from '@hermit/protocol';
import type { ActiveRelease, SupervisorApiRecord } from './schema.js';
import type { ServerRuntime } from '../state/instance.js';
import { SERVER_TIME_ZONE, serverNow } from '../time.js';

export const API_STATS_TTL_MS = 5_000;

export interface ApiCounts {
  activeRuns: number;
  drainableRuns: number;
  activeTasks: number;
  activeTerminals: number;
  activeExports: string[];
}

export interface ApiStatsPayload {
  statsSeq: number;
  activeRuns: number;
  drainableRuns: number;
  activeTasks: number;
  activeTerminals: number;
  activeExports: string[];
}

export interface CountsSnapshot {
  countsKnown: boolean;
  counts: ApiCounts;
}

function finiteCount(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.floor(value);
}

/** Validate an `api.stats` message; returns null for malformed payloads. */
export function parseApiStats(raw: Record<string, unknown>): ApiStatsPayload | null {
  const statsSeq = raw.statsSeq;
  if (typeof statsSeq !== 'number' || !Number.isInteger(statsSeq) || statsSeq < 1) return null;
  const activeRuns = finiteCount(raw.activeRuns);
  const drainableRuns = finiteCount(raw.drainableRuns);
  const activeTasks = finiteCount(raw.activeTasks);
  const activeTerminals = finiteCount(raw.activeTerminals);
  if (activeRuns === null || drainableRuns === null || activeTasks === null || activeTerminals === null) {
    return null;
  }
  const exportsRaw = raw.activeExports;
  if (!Array.isArray(exportsRaw)) return null;
  if (exportsRaw.length > 256 || !exportsRaw.every((entry) => typeof entry === 'string' && entry.length <= 256)) {
    return null;
  }
  return {
    statsSeq,
    activeRuns,
    drainableRuns,
    activeTasks,
    activeTerminals,
    activeExports: [...exportsRaw],
  };
}

export class ApiStatsTracker {
  private apiBootId: string | null = null;
  private statsSeq = 0;
  private receivedAt = 0;
  private latest: ApiCounts | null = null;
  private lastKnown: ApiCounts | null = null;

  constructor(private readonly ttlMs = API_STATS_TTL_MS) {}

  /** Forget heartbeats for the previous API (lastKnown survives for fallback). */
  reset(): void {
    this.apiBootId = null;
    this.statsSeq = 0;
    this.receivedAt = 0;
    this.latest = null;
  }

  /**
   * Accept a heartbeat from the current active API. Stale sequence numbers and
   * other API boots are ignored; malformed payloads are rejected by the caller.
   */
  accept(apiBootId: string, payload: ApiStatsPayload, now = Date.now()): boolean {
    if (this.apiBootId === apiBootId && payload.statsSeq <= this.statsSeq) return false;
    this.apiBootId = apiBootId;
    this.statsSeq = payload.statsSeq;
    this.receivedAt = now;
    this.latest = {
      activeRuns: payload.activeRuns,
      drainableRuns: payload.drainableRuns,
      activeTasks: payload.activeTasks,
      activeTerminals: payload.activeTerminals,
      activeExports: [...payload.activeExports],
    };
    this.lastKnown = this.latest;
    return true;
  }

  get currentStatsSeq(): number {
    return this.statsSeq;
  }

  snapshot(apiBootId: string | null, now = Date.now()): CountsSnapshot {
    const known =
      apiBootId !== null && this.apiBootId === apiBootId && this.latest !== null && now - this.receivedAt <= this.ttlMs;
    if (known && this.latest) {
      return {
        countsKnown: true,
        counts: { ...this.latest, activeExports: [...this.latest.activeExports] },
      };
    }
    const conservative = (value: number | undefined): number => Math.max(value ?? 0, 1);
    return {
      countsKnown: false,
      counts: {
        activeRuns: conservative(this.lastKnown?.activeRuns),
        drainableRuns: conservative(this.lastKnown?.drainableRuns),
        activeTasks: conservative(this.lastKnown?.activeTasks),
        activeTerminals: conservative(this.lastKnown?.activeTerminals),
        activeExports: [...(this.lastKnown?.activeExports ?? [])],
      },
    };
  }
}

export interface HealthBuildInput {
  /** Supervisor runtime identity (pid/bootId = Supervisor). */
  runtime: ServerRuntime;
  activeRelease: ActiveRelease;
  supervisor: { pid: number; bootId: string; buildKey: string };
  api: SupervisorApiRecord | null;
  apiAvailable: boolean;
  counts: CountsSnapshot;
  protocolV2: boolean;
}

export function buildHealthPayload(input: HealthBuildInput): Record<string, unknown> {
  const release = input.activeRelease;
  const runtime = input.runtime;
  const counts = input.counts.counts;
  const api = input.api;
  return {
    ok: true,
    app: 'hermit',
    version: release.version,
    buildId: release.buildId,
    ...(release.runtimeBuildKey ? { runtimeBuildKey: release.runtimeBuildKey } : {}),
    ...(release.runtimeBuiltAt ? { runtimeBuiltAt: release.runtimeBuiltAt } : {}),
    ...(release.runtimePlatform ? { runtimePlatform: release.runtimePlatform } : {}),
    ...(release.runtimeArch ? { runtimeArch: release.runtimeArch } : {}),
    ...(release.runtimeLauncher ? { runtimeLauncher: release.runtimeLauncher } : {}),
    pid: runtime.pid,
    pgid: runtime.pgid,
    port: runtime.port,
    host: runtime.host,
    bootId: runtime.bootId ?? '',
    startedAt: runtime.startedAt,
    owner: runtime.owner,
    logFile: runtime.logFile,
    tokenRequired: true,
    activeRuns: counts.activeRuns,
    drainableRuns: counts.drainableRuns,
    activeTasks: counts.activeTasks,
    activeTerminals: counts.activeTerminals,
    countsKnown: input.counts.countsKnown,
    supervisor: {
      pid: input.supervisor.pid,
      bootId: input.supervisor.bootId,
      buildKey: input.supervisor.buildKey,
    },
    api: {
      pid: api?.pid ?? null,
      bootId: api?.apiBootId ?? null,
      buildKey: api?.buildKey ?? null,
      available: input.apiAvailable,
    },
    runners: [],
    switchState: 'idle',
    terminalDisabled: process.env.HERMIT_TERMINAL_DISABLED === '1',
    ...(input.protocolV2 ? { protocolEpoch: PROTOCOL_EPOCH } : {}),
    serverTime: serverNow(),
    timeZone: SERVER_TIME_ZONE,
  };
}
