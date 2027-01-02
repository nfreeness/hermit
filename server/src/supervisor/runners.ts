/**
 * Pure Runner registry state machine for the Supervisor (P2c B1).
 *
 * `supervisor.json.runners[]` is the single authoritative registry of Runner
 * generations; these helpers mutate nothing and return a new `SupervisorState`
 * (shallow copy with a new `runners` array, and `outboxPendingReplay` when a
 * retired/dead generation must still be replayed). B2 wires them into the
 * Supervisor main loop.
 *
 * Invariants:
 * - Generations are allocated as `nextGeneration + 1` and never reused; the
 *   counter only moves forward and refuses to overflow the safe-integer range.
 * - New runners are registered as `trial` and promoted to `active` after the
 *   handshake; retired/dead are terminal.
 * - At most the 32 most recent retired/dead records are kept (live records are
 *   always kept); older history is pruned on every transition.
 */
import type { SupervisorRunnerRecord, SupervisorState } from './schema.js';

export const RUNNER_RETIRED_RECORD_LIMIT = 32;

export type RunnerTransitionError =
  | 'runner_not_found'
  | 'runner_already_exists'
  | 'runner_invalid_generation'
  | 'runner_generation_not_allocated'
  | 'generation_exhausted'
  | 'invalid_transition';

export type RunnerStateResult = { ok: true; state: SupervisorState } | { ok: false; reason: RunnerTransitionError };

export type RunnerAllocateResult =
  | { ok: true; generation: number; state: SupervisorState }
  | { ok: false; reason: 'generation_exhausted' };

function isLiveState(state: SupervisorRunnerRecord['state']): boolean {
  return state === 'trial' || state === 'active' || state === 'draining' || state === 'unresponsive';
}

function withoutUnresponsiveFrom(record: SupervisorRunnerRecord): SupervisorRunnerRecord {
  if (record.unresponsiveFrom === undefined) return record;
  const { unresponsiveFrom: _unresponsiveFrom, ...rest } = record;
  return rest;
}

function withRunners(state: SupervisorState, runners: SupervisorRunnerRecord[]): SupervisorState {
  return pruneRetired({ ...state, runners });
}

function findRunner(state: SupervisorState, generation: number): SupervisorRunnerRecord | null {
  return state.runners.find((record) => record.generation === generation) ?? null;
}

function replaceRunner(state: SupervisorState, next: SupervisorRunnerRecord): SupervisorState {
  return withRunners(
    state,
    state.runners.map((record) => (record.generation === next.generation ? next : record)),
  );
}

/**
 * Allocate the next generation (`nextGeneration + 1`, never reused). Rejects
 * instead of wrapping or producing a non-safe integer at the upper bound.
 */
export function allocateGeneration(state: SupervisorState): RunnerAllocateResult {
  const next = state.nextGeneration;
  if (!Number.isSafeInteger(next) || next < 0 || next >= Number.MAX_SAFE_INTEGER) {
    return { ok: false, reason: 'generation_exhausted' };
  }
  const generation = next + 1;
  return { ok: true, generation, state: { ...state, nextGeneration: generation } };
}

/** Register a freshly spawned Runner in `trial` state (hello accepted). */
export function registerRunner(state: SupervisorState, record: SupervisorRunnerRecord): RunnerStateResult {
  if (!Number.isSafeInteger(record.generation) || record.generation <= 0) {
    return { ok: false, reason: 'runner_invalid_generation' };
  }
  if (record.generation > state.nextGeneration) {
    return { ok: false, reason: 'runner_generation_not_allocated' };
  }
  if (findRunner(state, record.generation)) return { ok: false, reason: 'runner_already_exists' };
  if (record.state !== 'trial') return { ok: false, reason: 'invalid_transition' };
  return { ok: true, state: withRunners(state, [...state.runners, { ...record }]) };
}

/** `trial` (or restored) Runner confirmed its handshake: promote to `active`. */
export function activateRunner(
  state: SupervisorState,
  generation: number,
  options: { heartbeatAt?: string } = {},
): RunnerStateResult {
  const record = findRunner(state, generation);
  if (!record) return { ok: false, reason: 'runner_not_found' };
  if (record.state === 'active') return { ok: true, state };
  if (record.state !== 'trial') return { ok: false, reason: 'invalid_transition' };
  return {
    ok: true,
    state: replaceRunner(state, {
      ...withoutUnresponsiveFrom(record),
      state: 'active',
      ...(options.heartbeatAt ? { lastHeartbeatAt: options.heartbeatAt } : {}),
    }),
  };
}

/**
 * Adopt a live Runner after a Supervisor restart. Idempotent for the same
 * generation/buildKey/socketPath; a differing record for the same generation
 * is rejected. The adopted generation advances `nextGeneration` so it is never
 * reallocated. Unverified adoption must be recorded by the caller and never
 * kill the Runner (plan `runner_adopt_unverified`).
 */
export function adoptRunner(state: SupervisorState, record: SupervisorRunnerRecord): RunnerStateResult {
  if (!Number.isSafeInteger(record.generation) || record.generation <= 0) {
    return { ok: false, reason: 'runner_invalid_generation' };
  }
  if (!isLiveState(record.state)) return { ok: false, reason: 'invalid_transition' };
  const existing = findRunner(state, record.generation);
  if (existing) {
    if (
      existing.buildKey === record.buildKey &&
      existing.socketPath === record.socketPath &&
      existing.pid === record.pid
    ) {
      const nextGeneration = Math.max(state.nextGeneration, record.generation);
      return {
        ok: true,
        state: nextGeneration === state.nextGeneration ? state : { ...state, nextGeneration },
      };
    }
    return { ok: false, reason: 'runner_already_exists' };
  }
  const nextGeneration = Math.max(state.nextGeneration, record.generation);
  return {
    ok: true,
    state: withRunners({ ...state, nextGeneration }, [...state.runners, { ...record }]),
  };
}

/**
 * Heartbeat window exceeded: mark a live Runner `unresponsive` (idempotent)
 * and remember which live state it came from so recovery cannot promote it.
 */
export function markUnresponsive(state: SupervisorState, generation: number): RunnerStateResult {
  const record = findRunner(state, generation);
  if (!record) return { ok: false, reason: 'runner_not_found' };
  if (record.state === 'unresponsive') return { ok: true, state };
  if (record.state === 'trial' || record.state === 'active' || record.state === 'draining') {
    return {
      ok: true,
      state: replaceRunner(state, { ...record, state: 'unresponsive', unresponsiveFrom: record.state }),
    };
  }
  return { ok: false, reason: 'invalid_transition' };
}

/** A heartbeat arrived again: restore the remembered live state and clear the marker. */
export function recoverRunner(state: SupervisorState, generation: number): RunnerStateResult {
  const record = findRunner(state, generation);
  if (!record) return { ok: false, reason: 'runner_not_found' };
  if (record.state === 'unresponsive') {
    const previous = record.unresponsiveFrom ?? 'active';
    return {
      ok: true,
      state: replaceRunner(state, { ...withoutUnresponsiveFrom(record), state: previous }),
    };
  }
  if (record.state === 'trial' || record.state === 'active' || record.state === 'draining') {
    return { ok: true, state };
  }
  return { ok: false, reason: 'invalid_transition' };
}

/** Drain or explicit shutdown requested: stop accepting new work (idempotent). */
export function markDraining(state: SupervisorState, generation: number): RunnerStateResult {
  const record = findRunner(state, generation);
  if (!record) return { ok: false, reason: 'runner_not_found' };
  if (record.state === 'draining') return { ok: true, state };
  if (!isLiveState(record.state)) return { ok: false, reason: 'invalid_transition' };
  return {
    ok: true,
    state: replaceRunner(state, { ...withoutUnresponsiveFrom(record), state: 'draining' }),
  };
}

export interface RunnerTerminalOptions {
  at: string;
  deathReason?: string;
  /** Add the generation to `outboxPendingReplay` (unacked critical outbox may remain). */
  pendingReplay?: boolean;
}

function markTerminal(
  state: SupervisorState,
  generation: number,
  target: 'retired' | 'dead',
  options: RunnerTerminalOptions,
): RunnerStateResult {
  const record = findRunner(state, generation);
  if (!record) return { ok: false, reason: 'runner_not_found' };
  const addPending = (current: SupervisorState): SupervisorState => {
    if (options.pendingReplay !== true) return current;
    if (current.outboxPendingReplay.includes(generation)) return current;
    return { ...current, outboxPendingReplay: [...current.outboxPendingReplay, generation] };
  };
  if (record.state === target) return { ok: true, state: addPending(state) };
  if (!isLiveState(record.state)) return { ok: false, reason: 'invalid_transition' };
  const next: SupervisorRunnerRecord = {
    ...withoutUnresponsiveFrom(record),
    state: target,
    ...(target === 'retired' ? { retiredAt: options.at } : { deadAt: options.at }),
    ...(options.deathReason ? { deathReason: options.deathReason } : {}),
  };
  return {
    ok: true,
    state: addPending(
      withRunners(
        state,
        state.runners.map((item) => (item.generation === generation ? next : item)),
      ),
    ),
  };
}

/** Graceful/exit path (`runner.drain`/idle exit/shutdown): mark `retired`. */
export function markRetired(
  state: SupervisorState,
  generation: number,
  options: RunnerTerminalOptions,
): RunnerStateResult {
  return markTerminal(state, generation, 'retired', options);
}

/** Death reconciliation: mark `dead` (retired/dead terminal records stay idempotent). */
export function markDead(
  state: SupervisorState,
  generation: number,
  options: RunnerTerminalOptions,
): RunnerStateResult {
  return markTerminal(state, generation, 'dead', options);
}

function terminalTimestamp(record: SupervisorRunnerRecord): number {
  const raw = record.state === 'retired' ? record.retiredAt : record.deadAt;
  if (!raw) return 0;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Keep every live record and the 32 most recent retired/dead records. Recency
 * is `retiredAt`/`deadAt` (older first, ties broken by generation ascending so
 * higher generations survive).
 */
export function pruneRetired(state: SupervisorState): SupervisorState {
  const terminal = state.runners.filter((record) => !isLiveState(record.state));
  if (terminal.length <= RUNNER_RETIRED_RECORD_LIMIT) return state;
  const ranked = [...terminal].sort((left, right) => {
    const delta = terminalTimestamp(left) - terminalTimestamp(right);
    if (delta !== 0) return delta;
    return left.generation - right.generation;
  });
  const removeCount = terminal.length - RUNNER_RETIRED_RECORD_LIMIT;
  const removed = new Set(ranked.slice(0, removeCount).map((record) => record.generation));
  return { ...state, runners: state.runners.filter((record) => !removed.has(record.generation)) };
}
