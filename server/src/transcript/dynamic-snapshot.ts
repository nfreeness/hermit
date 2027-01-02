import type { AgentBackend, SessionActivity, SessionControl, SessionTurnState } from '@hermit/protocol';
import type { RunManager } from '../agent/run-manager.js';
import type { PromptStore } from '../agent/system-prompts.js';
import { sessionOriginSummary } from '../agent/session-records.js';
import { externalSessions } from '../claude/session-registry.js';
import { getSessionState } from '../state/app-state.js';
import { readTaskInventory } from '../state/task-inventory.js';
import { readTurnDurations } from '../state/turn-durations.js';
import { getDetailVersions } from './detail-version.js';
import { snapshotOwnerStartedAt, type TranscriptDynamicSnapshot } from './detail-merge.js';

export interface CaptureDynamicSnapshotOptions {
  state?: ReturnType<typeof getSessionState>;
  working?: boolean;
  held?: boolean;
  liveActivity?: SessionActivity | null;
  backendHint?: AgentBackend | null;
}

export interface CapturedDynamicSnapshot {
  snapshot: TranscriptDynamicSnapshot;
  stateOrder: ReturnType<ReturnType<typeof getDetailVersions>['nextStateOrder']>;
}

/**
 * Capture every dynamic fact a detail response overlays on the transcript.
 * Called on the main thread at request start and handed to the interactive
 * worker as a serializable snapshot, so the worker computes the final merge
 * with the same pure functions the list routes use.
 */
export function captureDynamicSnapshot(
  id: string,
  runManager: RunManager,
  prompts: PromptStore,
  listed: boolean,
  options: CaptureDynamicSnapshotOptions = {},
  controls?: { current(sessionId: string): SessionControl | null },
): TranscriptDynamicSnapshot {
  const state = options.state ?? getSessionState(id);
  const ext = externalSessions().get(id) ?? null;
  const external = ext
    ? {
        alive: ext.alive,
        busy: ext.busy,
        held: ext.held,
        source: ext.source,
        pid: ext.pid,
        statusUpdatedAt: ext.statusUpdatedAt,
        waitingFor: ext.waitingFor,
        startedAt: ext.startedAt,
      }
    : null;
  const working = options.working ?? runManager.isWorking(id);
  const held = options.held ?? runManager.isRunning(id);
  const runStartedAt = runManager.runStartedAt(id);
  const sessionActivity = runManager.sessionActivity(id);
  const origin = state.origin === 'run' ? sessionOriginSummary(id, state) : null;
  // The recorded session backend wins; transcripts without a state record
  // fall back to the backend their summary carries.
  const binding = prompts.bindingForSummary(id, state.backend ?? options.backendHint ?? undefined) ?? null;
  const control = controls?.current(id) ?? null;
  const liveTurnState = runManager.turnState?.(id) ?? null;
  const turnState = liveTurnState ?? recordedTurnState(id, state.updatedAt);
  return {
    state,
    external,
    run: {
      isWorking: working,
      isRunning: held,
      runStartedAt,
      sessionActivity,
      taskSnapshot: runManager.taskSnapshot(id),
    },
    promptBinding: binding,
    liveActivity: options.liveActivity ?? sessionActivity,
    taskInventory: readTaskInventory(id) ?? null,
    projectionListed: listed,
    originSummary: origin,
    live: held || external?.alive === true,
    ownerStartedAt: snapshotOwnerStartedAt(runStartedAt, external),
    recordedBackend: state.backend ?? null,
    control,
    backgroundOwned: control?.holder === 'background',
    turnState,
  };
}

/**
 * Latest completed turn's recorded worked time when no live run owns the
 * session. Turn durations keep insertion recency order, so the last key is the
 * most recently recorded turn.
 */
function recordedTurnState(sessionId: string, stateUpdatedAt: string | undefined): SessionTurnState | null {
  const recorded = readTurnDurations(sessionId);
  const keys = Object.keys(recorded);
  const turnId = keys[keys.length - 1];
  if (!turnId) return null;
  const workedMs = recorded[turnId]!;
  const parsed = stateUpdatedAt ? Date.parse(stateUpdatedAt) : Number.NaN;
  return {
    turnId,
    phase: 'completed',
    workedMs: Math.max(0, Math.round(workedMs)),
    updatedAt: Number.isFinite(parsed) ? parsed : Date.now(),
  };
}

/** Capture dynamic state and assign its state order in the same synchronous block. */
export function captureDynamicSnapshotWithOrder(
  id: string,
  runManager: RunManager,
  prompts: PromptStore,
  listed: boolean,
  options: CaptureDynamicSnapshotOptions = {},
  controls?: { current(sessionId: string): SessionControl | null },
): CapturedDynamicSnapshot {
  const snapshot = captureDynamicSnapshot(id, runManager, prompts, listed, options, controls);
  const stateOrder = getDetailVersions().nextStateOrder();
  return { snapshot, stateOrder };
}
