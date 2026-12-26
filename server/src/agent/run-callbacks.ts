import type { AgentBackend, GoalState } from '@hermit/protocol';
import { backendOfSession, transcripts } from './registry.js';
import { readPermissionModeAvailability, type PermissionModeAvailability } from '../claude/settings.js';
import { invalidateSession } from '../claude/store.js';
import { getSessionState } from '../state/app-state.js';
import {
  buildSessionReferenceContext,
  buildSessionReferenceContextAsync,
  type SessionReferenceContextOptions,
  type SessionReferenceContextResult,
} from './session-reference.js';
import type { InteractivePool } from '../transcript/interactive-pool.js';
import { sessionOriginSummary } from './session-records.js';
import type { SessionModeInfo } from './transcript.js';
import {
  ensureExactMeta,
  readExactGoal,
  readProjectedMeta,
  scheduleMetaRefresh,
  setPortFallbackMetaLoader,
  type SessionMetaDeps,
  type SessionMetaFacts,
} from './session-meta.js';

/**
 * Transcript-backed RunManager callbacks wired by the server composition
 * root. Kept in one module so an integration test can exercise the real
 * callbacks with a real RunManager instead of copying the wiring.
 */
export interface TranscriptRunCallbacks {
  readGoal: (sessionId: string) => Promise<GoalState | null | undefined>;
  readSessionModeInfo: (sessionId: string) => SessionModeInfo | null;
  readModeAvailability: (cwd: string, backend?: AgentBackend) => PermissionModeAvailability;
  readSessionCwd: (sessionId: string) => string | null;
  /** Await worker metadata on a projection miss before exact entry points. */
  refreshSessionMeta: (sessionId: string) => Promise<{ cwd: string | null; modeInfo: SessionModeInfo | null } | null>;
  hasRuntimeSession: (sessionId: string) => boolean;
  referenceContext: (
    text: string,
    sessionId: string | null,
    options?: SessionReferenceContextOptions,
  ) => Promise<SessionReferenceContextResult | null>;
  verifyEditCheckpoint: (sessionId: string, turnUuid: string) => boolean | Promise<boolean>;
  resolveBackend: (sessionId: string | null, requested?: AgentBackend) => AgentBackend;
}

function metaDeps(): SessionMetaDeps {
  return {
    listedSummary: (id) =>
      transcripts.listedSummary?.(id) ?? transcripts.listSessions().find((s) => s.id === id) ?? null,
    projectPath: (id) => {
      const state = getSessionState(id);
      if (state.projectPath) return state.projectPath;
      const origin = state.origin === 'run' ? sessionOriginSummary(id, state) : null;
      return origin?.projectPath ?? null;
    },
  };
}

export function transcriptRunCallbacks(pool?: InteractivePool): TranscriptRunCallbacks {
  const deps = metaDeps();
  setPortFallbackMetaLoader(async (sessionId): Promise<SessionMetaFacts | null> => {
    const listed = deps.listedSummary(sessionId);
    const cwd = listed?.projectPath ?? deps.projectPath(sessionId);
    const goal = await transcripts.readGoal(sessionId);
    const modeInfo = listed
      ? (readProjectedMeta(sessionId, deps)?.modeInfo ?? null)
      : transcripts.readSessionModeInfo(sessionId);
    if (!listed && !cwd && goal === undefined && !modeInfo) return null;
    return { listed: listed !== null, cwd, modeInfo, goal };
  });
  return {
    readGoal: (sessionId) => readExactGoal(sessionId, deps),
    readSessionModeInfo: (sessionId) => {
      const facts = readProjectedMeta(sessionId, deps);
      if (!facts?.modeInfo) scheduleMetaRefresh(sessionId);
      return facts?.modeInfo ?? null;
    },
    refreshSessionMeta: async (sessionId) => {
      const facts = await ensureExactMeta(sessionId, deps);
      if (!facts) return null;
      return { cwd: facts.cwd, modeInfo: facts.modeInfo };
    },
    readModeAvailability: (cwd, backend) =>
      // Claude settings only speak for Claude Code; another runtime has no
      // project-level switch that could disable a mode.
      backend && backend !== 'claude-code'
        ? { autoDisabled: false, bypassDisabled: false }
        : readPermissionModeAvailability(cwd),
    readSessionCwd: (sessionId) => {
      const facts = readProjectedMeta(sessionId, deps);
      if (!facts?.cwd) scheduleMetaRefresh(sessionId);
      return facts?.cwd ?? null;
    },
    // Whether the runtime has anything a resume can find. The composite source
    // checks the recorded backend's files, not just the presence of an id.
    hasRuntimeSession: (sessionId) => transcripts.hasSession(sessionId),
    // A prompt that names other conversations gets a bounded snapshot of each
    // one as a separate text block before sending; the user's text stays as typed.
    // A run-created session whose transcript is not listed yet still resolves
    // from its origin record, matching what the sidebar shows.
    referenceContext: async (text, sessionId, options) => {
      const originFallback = (id: string) => {
        const state = getSessionState(id);
        const summary = state.origin === 'run' ? sessionOriginSummary(id, state) : null;
        return summary ? { summary, items: [], turns: [] } : null;
      };
      if (pool) {
        return buildSessionReferenceContextAsync(
          text,
          sessionId,
          async (id, signal) => {
            const file = transcripts.transcriptFile?.(id) ?? null;
            if (file) {
              const detail = await pool.reference({
                sessionId: id,
                file,
                backend: backendOfSession(id) ?? undefined,
                signal,
              });
              if (detail) return detail;
            }
            return originFallback(id);
          },
          options,
        );
      }
      return buildSessionReferenceContext(
        text,
        sessionId,
        (id) => transcripts.getSession(id) ?? originFallback(id),
        options,
      );
    },
    // Edit-and-resend: the CLI exit stamp must be on disk before the session
    // is released. Drop the parser copy so this read sees the new branch.
    verifyEditCheckpoint: (sessionId, turnUuid) => {
      if (pool) {
        const file = transcripts.transcriptFile?.(sessionId) ?? null;
        if (!file) return false;
        return pool.verifyCheckpoint({
          sessionId,
          file,
          backend: backendOfSession(sessionId) ?? undefined,
          turnUuid,
        });
      }
      invalidateSession(sessionId);
      const detail = transcripts.getSession(sessionId);
      return detail?.items.some((item) => item.kind === 'user' && item.id === turnUuid) ?? false;
    },
    // A session's backend is fixed when it is created. An existing session
    // keeps the one Hermit recorded or its transcript proves; a draft takes
    // what the client picked and falls back to Claude Code.
    resolveBackend: (sessionId, requested) =>
      (sessionId ? (getSessionState(sessionId).backend ?? backendOfSession(sessionId)) : null) ??
      requested ??
      'claude-code',
  };
}
