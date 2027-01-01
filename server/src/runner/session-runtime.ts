import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, renameSync } from 'node:fs';
import type { ContextUsage, PermissionMode } from '@hermit/protocol';
import type { Logger } from '../logging/logger.js';
import { isPermissionMode, writeJsonAtomic } from '../config.js';
import { getSessionState } from '../state/app-state.js';
import { errorReason } from './outbox.js';
import { sessionRuntimeFilePath } from './paths.js';

/**
 * Runner-owned authoritative runtime state per session: the permission mode,
 * the context snapshot and the applied effort / fast mode / Ultracode. Every change bumps the
 * session's monotonic `version` and is persisted here *before* the
 * `session.runtimeState.changed` outbox event is emitted, so the API applies
 * `state.json` by `(generation, version)` without racing the runner.
 *
 * P1 keeps this in the same process as the API; P2c/P4 seed a new generation
 * from the latest `session-runtime.json` and compare versions the same way.
 */
export interface SessionModeSnapshot {
  permissionMode: PermissionMode;
  planBaseMode: PermissionMode | null;
  bypassAvailable: boolean;
}

export interface SessionRuntimeSnapshot {
  version: number;
  mode: SessionModeSnapshot | null;
  context: ContextUsage | null;
  appliedEffort: string | null;
  appliedFastMode: boolean | null;
  appliedUltracode: boolean | null;
  updatedAt: string;
}

interface StoredFile {
  v: 1;
  generation: number;
  sessions: Record<string, SessionRuntimeSnapshot>;
}

export interface SessionRuntimeSeed {
  mode: SessionModeSnapshot | null;
  context: ContextUsage | null;
  appliedEffort: string | null;
  appliedFastMode?: boolean | null;
  appliedUltracode?: boolean | null;
  /** Same-generation version already persisted in `state.json`, if any. */
  runtimeStateVersion?: { generation: number; version: number } | null;
}

function emptyFile(generation: number): StoredFile {
  return { v: 1, generation, sessions: Object.create(null) as Record<string, SessionRuntimeSnapshot> };
}

function seedFromState(sessionId: string): SessionRuntimeSeed {
  try {
    const state = getSessionState(sessionId);
    const mode: SessionModeSnapshot | null = isPermissionMode(state.permissionMode)
      ? {
          permissionMode: state.permissionMode,
          planBaseMode: isPermissionMode(state.planBaseMode) ? state.planBaseMode : null,
          bypassAvailable: state.bypassAvailable === true,
        }
      : null;
    const stored = state.runtimeStateVersion;
    const runtimeStateVersion =
      stored &&
      typeof stored.generation === 'number' &&
      Number.isFinite(stored.generation) &&
      typeof stored.version === 'number' &&
      Number.isFinite(stored.version)
        ? { generation: stored.generation, version: stored.version }
        : null;
    return {
      mode,
      context: state.context ?? null,
      appliedEffort: state.effort ?? null,
      appliedFastMode: typeof state.fastMode === 'boolean' ? state.fastMode : null,
      appliedUltracode: typeof state.ultracode === 'boolean' ? state.ultracode : null,
      runtimeStateVersion,
    };
  } catch {
    return {
      mode: null,
      context: null,
      appliedEffort: null,
      appliedFastMode: null,
      appliedUltracode: null,
      runtimeStateVersion: null,
    };
  }
}

function parseStored(raw: unknown, generation: number): StoredFile | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const sessionsRaw = (raw as { sessions?: unknown }).sessions;
  if (!sessionsRaw || typeof sessionsRaw !== 'object' || Array.isArray(sessionsRaw)) return null;
  const file = emptyFile(generation);
  for (const [sessionId, value] of Object.entries(sessionsRaw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const entry = value as Partial<SessionRuntimeSnapshot>;
    if (typeof entry.version !== 'number' || !Number.isFinite(entry.version) || entry.version < 0) continue;
    const modeRaw = entry.mode;
    let mode: SessionModeSnapshot | null = null;
    if (modeRaw && typeof modeRaw === 'object' && isPermissionMode((modeRaw as SessionModeSnapshot).permissionMode)) {
      mode = {
        permissionMode: (modeRaw as SessionModeSnapshot).permissionMode,
        planBaseMode: isPermissionMode((modeRaw as SessionModeSnapshot).planBaseMode)
          ? (modeRaw as SessionModeSnapshot).planBaseMode
          : null,
        bypassAvailable: (modeRaw as SessionModeSnapshot).bypassAvailable === true,
      };
    }
    file.sessions[sessionId] = {
      version: entry.version,
      mode,
      context: entry.context ?? null,
      appliedEffort: typeof entry.appliedEffort === 'string' ? entry.appliedEffort : null,
      appliedFastMode: typeof entry.appliedFastMode === 'boolean' ? entry.appliedFastMode : null,
      appliedUltracode: typeof entry.appliedUltracode === 'boolean' ? entry.appliedUltracode : null,
      updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : new Date(0).toISOString(),
    };
  }
  return file;
}

export class SessionRuntimeStore {
  readonly generation: number;
  readonly file: string;
  private readonly seed: (sessionId: string) => SessionRuntimeSeed;
  private readonly log?: Logger;
  private data: StoredFile | null = null;

  constructor(options: {
    generation: number;
    file?: string;
    seed?: (sessionId: string) => SessionRuntimeSeed;
    log?: Logger;
  }) {
    this.generation = options.generation;
    this.file = options.file ?? sessionRuntimeFilePath(options.generation);
    this.seed = options.seed ?? seedFromState;
    this.log = options.log;
  }

  private logEvent(event: string, fields: Record<string, unknown>): void {
    try {
      this.log?.warn(event, fields);
    } catch {
      /* logging must never break the runtime-state write path */
    }
  }

  /** Keep a corrupt snapshot beside the file instead of overwriting it silently. */
  private quarantineCorrupt(): void {
    const backup = `${this.file}.corrupt-${Date.now()}-${randomBytes(4).toString('hex')}`;
    try {
      renameSync(this.file, backup);
      this.logEvent('runner_session_runtime_corrupt', {
        generation: this.generation,
        result: 'quarantined',
      });
    } catch (error) {
      this.logEvent('runner_session_runtime_corrupt', {
        generation: this.generation,
        reason: errorReason(error),
        result: 'quarantine_failed',
      });
    }
  }

  private load(): StoredFile {
    if (this.data) return this.data;
    if (!existsSync(this.file)) {
      this.data = emptyFile(this.generation);
      return this.data;
    }
    let parsed: StoredFile | null = null;
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8')) as unknown;
      parsed = parseStored(raw, this.generation);
    } catch {
      parsed = null;
    }
    if (!parsed) {
      this.quarantineCorrupt();
      this.data = emptyFile(this.generation);
      return this.data;
    }
    this.data = parsed;
    return this.data;
  }

  /** Drop the cache and re-read the file (tests, or a reloaded runner). */
  reload(): void {
    this.data = null;
  }

  private ensure(sessionId: string): SessionRuntimeSnapshot {
    const data = this.load();
    const existing = data.sessions[sessionId];
    if (existing) return existing;
    const seed = this.seed(sessionId);
    const stored = seed.runtimeStateVersion;
    const version =
      stored && stored.generation === this.generation && Number.isFinite(stored.version) && stored.version >= 0
        ? Math.floor(stored.version)
        : 0;
    const entry: SessionRuntimeSnapshot = {
      version,
      mode: seed.mode,
      context: seed.context,
      appliedEffort: seed.appliedEffort,
      appliedFastMode: seed.appliedFastMode ?? null,
      appliedUltracode: seed.appliedUltracode ?? null,
      updatedAt: new Date().toISOString(),
    };
    data.sessions[sessionId] = entry;
    return entry;
  }

  private save(): void {
    const data = this.load();
    writeJsonAtomic(this.file, data);
  }

  /** Current authoritative snapshot; seeds from API state on first touch. */
  get(sessionId: string): SessionRuntimeSnapshot {
    return { ...this.ensure(sessionId) };
  }

  /** Read an existing snapshot without seeding; `null` when absent. */
  read(sessionId: string): SessionRuntimeSnapshot | null {
    const existing = this.load().sessions[sessionId];
    return existing ? { ...existing } : null;
  }

  updateMode(sessionId: string, mode: SessionModeSnapshot): SessionRuntimeSnapshot {
    const entry = this.ensure(sessionId);
    const next: SessionRuntimeSnapshot = {
      ...entry,
      version: entry.version + 1,
      mode: { ...mode },
      updatedAt: new Date().toISOString(),
    };
    this.load().sessions[sessionId] = next;
    this.save();
    return { ...next };
  }

  updateContext(sessionId: string, context: ContextUsage | null): SessionRuntimeSnapshot {
    const entry = this.ensure(sessionId);
    const next: SessionRuntimeSnapshot = {
      ...entry,
      version: entry.version + 1,
      context: context ? { ...context } : null,
      updatedAt: new Date().toISOString(),
    };
    this.load().sessions[sessionId] = next;
    this.save();
    return { ...next };
  }

  updateAppliedEffort(sessionId: string, effort: string | null): SessionRuntimeSnapshot {
    const entry = this.ensure(sessionId);
    const next: SessionRuntimeSnapshot = {
      ...entry,
      version: entry.version + 1,
      appliedEffort: effort,
      updatedAt: new Date().toISOString(),
    };
    this.load().sessions[sessionId] = next;
    this.save();
    return { ...next };
  }

  updateAppliedOptions(sessionId: string, value: { fastMode?: boolean; ultracode?: boolean }): SessionRuntimeSnapshot {
    const entry = this.ensure(sessionId);
    const fastMode = value.fastMode !== undefined ? value.fastMode : entry.appliedFastMode;
    const ultracode = value.ultracode !== undefined ? value.ultracode : entry.appliedUltracode;
    if (fastMode === entry.appliedFastMode && ultracode === entry.appliedUltracode) return { ...entry };
    const next: SessionRuntimeSnapshot = {
      ...entry,
      version: entry.version + 1,
      appliedFastMode: fastMode,
      appliedUltracode: ultracode,
      updatedAt: new Date().toISOString(),
    };
    this.load().sessions[sessionId] = next;
    this.save();
    return { ...next };
  }
}

/** Full snapshot payload carried by `session.runtimeState.changed`. */
export function runtimeStatePayload(snapshot: SessionRuntimeSnapshot): {
  version: number;
  mode: SessionModeSnapshot | null;
  context: ContextUsage | null;
  appliedEffort: string | null;
  appliedFastMode: boolean | null;
  appliedUltracode: boolean | null;
} {
  return {
    version: snapshot.version,
    mode: snapshot.mode ? { ...snapshot.mode } : null,
    context: snapshot.context ? { ...snapshot.context } : null,
    appliedEffort: snapshot.appliedEffort,
    appliedFastMode: snapshot.appliedFastMode,
    appliedUltracode: snapshot.appliedUltracode,
  };
}
