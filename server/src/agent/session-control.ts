import { createHash } from 'node:crypto';
import { readFile as readFileAsync, stat as statAsync } from 'node:fs/promises';
import type {
  AgentBackend,
  ServerErrorCode,
  SessionBackgroundPhase,
  SessionControl,
  SessionControlForkPlan,
  SessionExternalPhase,
} from '@hermit/protocol';
import {
  aggregateBackgroundJobs,
  jobSnapshotKey,
  jobsForSession,
  getBackgroundJobsSnapshot,
  readBackgroundJobsForSessionAsync,
  refreshBackgroundJobs,
  runBackgroundJobAction,
  type BackgroundActionFailure,
  type BackgroundActionJobResult,
  type BackgroundJobAction,
  type BackgroundJobScan,
  type JobSnapshot,
  type SessionJobAggregate,
} from '../claude/background-jobs.js';
import { createLogger, type Logger } from '../logging/index.js';
import { externalSessionsState, externalSessionsStateAsync, type ExternalSession } from '../claude/session-registry.js';
import {
  hashRawFull,
  hashRawPrefix,
  readForkRows,
  summarizeForkContent,
  summarizeForkFile,
} from '../claude/fork-content.js';
import { readTaskTailEvidenceAsync } from '../claude/parser.js';
import { backendOfSession, findTranscriptFile, readModelProfileFor } from './registry.js';
import { currentIndexedFile } from '../read-model/session-index.js';
import { readTranscriptPulse } from './transcript-pulse.js';
import type { LiveTaskPulse, SessionPulse } from './turn-pulse.js';
import { getInteractivePool } from '../transcript/interactive-pool.js';
import { ownsLoadedThread as defaultOwnsLoadedThread } from '../codex/connection.js';
import {
  currentWriterLocks,
  probeThreadLock,
  readCodexRolloutStateAsync,
  type CodexRolloutState,
  type WriterLockProbe,
} from '../codex/control.js';
import type {
  ControlForkLiveTask,
  ControlForkPlanInput,
  ControlForkPlanResult,
  ControlForkVerifyExpected,
  ControlForkVerifyInput,
  ControlForkVerifyResult,
} from './control-fork.js';

export type ControlGuard =
  | { status: 'clear' }
  | { status: 'held'; control: SessionControl }
  | { status: 'unknown'; reason: string };

export const UNKNOWN_TTL_MS = 30_000;
export const FORK_PLAN_DEBOUNCE_MS = 250;
const DEFAULT_TAIL_POLL_MS = 2_000;

export interface ForkPlanInternal {
  mode: 'full' | 'last-completed-turn' | 'none';
  reason?: string;
  targetTurnId?: string;
  targetSegmentId?: string;
  cutRowUuid?: string;
  cutRowLine?: number;
  cutRowEndOffset?: number;
  prefixDigest?: string;
  prefixContentDigest?: string;
  prefixRowCount?: number;
  fullDigest?: string;
  fullSize?: number;
  fullContentDigest?: string;
  fullRowCount?: number;
  snapshotKey?: string;
  fileKey?: string;
  backend?: AgentBackend;
  allowFull?: boolean;
  liveTasks?: ControlForkLiveTask[];
  externalStartedAt?: number | null;
}

export type ForkState =
  | { status: 'pending' }
  | { status: 'none'; reason: string }
  | { status: 'ready'; mode: 'full' | 'last-completed-turn'; token: string; internal: ForkPlanInternal }
  | { status: 'error'; reason: string };

interface BackgroundOccupancy {
  holder: 'background';
  phase: SessionBackgroundPhase;
  action: BackgroundJobAction;
  revision: string;
  jobKey: string;
  jobs: JobSnapshot[];
}

interface ExternalOccupancy {
  holder: 'external';
  phase: SessionExternalPhase;
  revision: string;
  startedAt: number | null;
  source: string;
}

type Occupancy = BackgroundOccupancy | ExternalOccupancy;

interface PulseCacheEntry {
  key: string;
  fileKey: string;
  externalStartedAt: number | null;
  pulse: SessionPulse;
}

interface UnknownState {
  reason: string;
  since: number;
  kind: 'claude' | 'codex';
}

interface Entry {
  occupancy: Occupancy | null;
  control: SessionControl | null;
  publishKey: string;
  forkState: ForkState;
  forkComputedFor?: string;
  forkGeneration: number;
  forkDrain?: Promise<void> | null;
  forkQueued?: { forceFull: boolean } | null;
  forkDebounceTimer?: ReturnType<typeof setTimeout> | null;
  unknown: UnknownState | null;
  unknownTimer?: ReturnType<typeof setTimeout> | null;
  pulse: PulseCacheEntry | null;
  /** Live-task candidates computed from the async pulse/tail snapshot. */
  pulseLive: { key: string; candidates: LiveTaskPulse[] } | null;
  tailCache: Map<string, { key: string; exited: boolean }>;
  tailTimer?: ReturnType<typeof setTimeout> | null;
  tailCandidates: boolean;
  /** Codex rollout phase cached by async refresh; sync hot paths only read it. */
  codexRollout: CodexRolloutState | null;
  occupancyQueue: Promise<unknown>;
  generation: number;
}

/** Request identity carried into the `session_control_action` log bindings. */
export interface ControlActionActor {
  deviceId?: string;
  clientId?: string;
}

export interface SessionControlDeps {
  localHold?(sessionId: string): boolean;
  emitChanged?(sessionIds: string[]): void;
  onControlAppeared?(sessionId: string): void;
  backendFor?(sessionId: string): AgentBackend | null;
  fileFor?(sessionId: string): string | null;
  readPulse?(input: { sessionId: string; file: string; backend: AgentBackend }): Promise<SessionPulse | null>;
  scanJobs?(force: boolean, sessionId?: string): BackgroundJobScan;
  registryState?(
    fresh?: boolean,
    sessionId?: string,
  ): { ok: boolean; rows: Map<string, ExternalSession>; reason?: string };
  registryStateAsync?(
    sessionId?: string,
  ): Promise<{ ok: boolean; rows: Map<string, ExternalSession>; reason?: string }>;
  codexRolloutStateAsync?(threadId: string): Promise<CodexRolloutState>;
  taskTailEvidence?(file: string): Promise<{ exited: boolean }>;
  readFile?(file: string): Buffer;
  statFile?(file: string): { mtimeMs: number; size: number } | null;
  forkPlan?(input: ControlForkPlanInput): Promise<ControlForkPlanResult>;
  forkVerify?(input: ControlForkVerifyInput): Promise<ControlForkVerifyResult>;
  codexProbe?(threadId: string, force?: boolean): WriterLockProbe;
  codexRolloutState?(threadId: string): CodexRolloutState;
  ownsLoadedThread?(threadId: string): boolean;
  jobAction?(
    action: BackgroundJobAction,
    targets: readonly JobSnapshot[],
  ): Promise<{
    ok: boolean;
    code?: BackgroundActionFailure;
    results: BackgroundActionJobResult[];
  }>;
  log?: Logger;
  now?(): number;
  unknownTtlMs?: number;
  forkDebounceMs?: number;
  tailPollMs?: number;
}

function defaultForkPlan(input: ControlForkPlanInput): Promise<ControlForkPlanResult> {
  return getInteractivePool().controlForkPlan(input);
}

function defaultForkVerify(input: ControlForkVerifyInput): Promise<ControlForkVerifyResult> {
  return getInteractivePool().controlForkVerify(input);
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function isWaitingRow(row: ExternalSession): boolean {
  if (row.status === 'waiting' || row.status === 'held') return true;
  if (row.waitingFor !== null) return true;
  return row.held && !row.busy;
}

function waitCondition(row: ExternalSession): boolean {
  return !row.busy && isWaitingRow(row);
}

function externalRevision(phase: SessionExternalPhase, source: string, startedAt: number | null): string {
  return `external:${phase}:${source}:${startedAt ?? '-'}`;
}

function backgroundRevision(aggregate: SessionJobAggregate, jobs: readonly JobSnapshot[]): string {
  return `background:${aggregate.phase}:${aggregate.action}:${jobSnapshotKey(jobs)}`;
}

function makeExternal(phase: SessionExternalPhase, source: string, startedAt: number | null): ExternalOccupancy {
  return {
    holder: 'external',
    phase,
    revision: externalRevision(phase, source, startedAt),
    startedAt,
    source,
  };
}

function makeBackground(aggregate: SessionJobAggregate, jobs: readonly JobSnapshot[]): BackgroundOccupancy {
  return {
    holder: 'background',
    phase: aggregate.phase,
    action: aggregate.action,
    revision: backgroundRevision(aggregate, jobs),
    jobKey: jobSnapshotKey(jobs),
    jobs: aggregate.jobs,
  };
}

export class SessionControlService {
  private readonly entries = new Map<string, Entry>();
  private readonly ttlMs: number;
  private readonly forkDebounceMs: number;
  private readonly tailPollMs: number;
  private readonly log: Logger;
  private jobsUnavailable: { reason: string; since: number } | null = null;
  private lastJobs: JobSnapshot[] | null = null;
  private readonly guardDegradedLog = new Map<string, { sig: string; at: number }>();

  constructor(private readonly deps: SessionControlDeps = {}) {
    this.ttlMs = deps.unknownTtlMs ?? UNKNOWN_TTL_MS;
    this.forkDebounceMs = deps.forkDebounceMs ?? FORK_PLAN_DEBOUNCE_MS;
    this.tailPollMs = deps.tailPollMs ?? DEFAULT_TAIL_POLL_MS;
    this.log = deps.log ?? createLogger({}, 'state');
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private localHold(sessionId: string): boolean {
    return this.deps.localHold?.(sessionId) ?? false;
  }

  private backendOf(sessionId: string): AgentBackend | null {
    return this.deps.backendFor?.(sessionId) ?? backendOfSession(sessionId);
  }

  private fileOf(sessionId: string, backend?: AgentBackend): string | null {
    if (this.deps.fileFor) return this.deps.fileFor(sessionId);
    return findTranscriptFile(sessionId, backend ?? backendOfSession(sessionId));
  }

  private scanJobs(force: boolean, sessionId?: string): BackgroundJobScan {
    if (this.deps.scanJobs) return this.deps.scanJobs(force, sessionId);
    if (!force) return getBackgroundJobsSnapshot();
    return refreshBackgroundJobs(sessionId ?? '');
  }

  private async scanJobsAsync(sessionId: string): Promise<BackgroundJobScan> {
    if (this.deps.scanJobs) return this.deps.scanJobs(true, sessionId);
    return readBackgroundJobsForSessionAsync(sessionId);
  }

  private registryState(
    fresh = false,
    sessionId?: string,
  ): { ok: boolean; rows: Map<string, ExternalSession>; reason?: string } {
    return this.deps.registryState
      ? this.deps.registryState(fresh, sessionId)
      : externalSessionsState(fresh, fresh ? sessionId : undefined);
  }

  private async registryStateAsync(
    sessionId: string,
  ): Promise<{ ok: boolean; rows: Map<string, ExternalSession>; reason?: string }> {
    if (this.deps.registryStateAsync) return this.deps.registryStateAsync(sessionId);
    if (this.deps.registryState) return this.deps.registryState(true, sessionId);
    return externalSessionsStateAsync(sessionId);
  }

  private async statFileAsync(file: string): Promise<{ mtimeMs: number; size: number } | null> {
    if (this.deps.statFile) return this.deps.statFile(file);
    try {
      const stat = await statAsync(file);
      return { mtimeMs: stat.mtimeMs, size: stat.size };
    } catch {
      return null;
    }
  }

  private readPulse(input: { sessionId: string; file: string; backend: AgentBackend }): Promise<SessionPulse | null> {
    if (this.deps.readPulse) return this.deps.readPulse(input);
    return readTranscriptPulse(input.file, input.sessionId, readModelProfileFor(input.backend));
  }

  private codexProbe(threadId: string, force = false): WriterLockProbe {
    return this.deps.codexProbe ? this.deps.codexProbe(threadId, force) : probeThreadLock(threadId, { force });
  }

  private async codexRolloutState(threadId: string): Promise<CodexRolloutState> {
    if (this.deps.codexRolloutState) return await this.deps.codexRolloutState(threadId);
    if (this.deps.codexRolloutStateAsync) return await this.deps.codexRolloutStateAsync(threadId);
    return (await readCodexRolloutStateAsync(threadId)).state;
  }

  private async taskTailExited(file: string): Promise<boolean> {
    if (this.deps.taskTailEvidence) return (await this.deps.taskTailEvidence(file)).exited;
    return (await readTaskTailEvidenceAsync(file)).exited;
  }

  private logGuardDegraded(
    sessionId: string,
    backend: AgentBackend | null,
    outcome: 'held' | 'unknown' | 'rejected',
    reason: string,
    source: 'fresh-check' | 'fail-closed',
  ): void {
    try {
      const sig = `${backend ?? 'unknown'}:${outcome}:${reason}:${source}`;
      const previous = this.guardDegradedLog.get(sessionId);
      const now = this.now();
      if (previous && previous.sig === sig && now - previous.at < 30_000) return;
      this.guardDegradedLog.set(sessionId, { sig, at: now });
      this.log.child({ sessionId }).warn('occupancy_guard_degraded', {
        backend: backend ?? 'unknown',
        outcome,
        reason: reason.slice(0, 160),
        source,
      });
    } catch {
      /* logging must never fail a guard */
    }
  }

  private ownsLoadedThread(threadId: string): boolean {
    return (this.deps.ownsLoadedThread ?? defaultOwnsLoadedThread)(threadId);
  }

  private ensureEntry(sessionId: string): Entry {
    let entry = this.entries.get(sessionId);
    if (!entry) {
      entry = {
        occupancy: null,
        control: null,
        publishKey: 'none',
        forkState: { status: 'pending' },
        forkGeneration: 0,
        forkDrain: null,
        forkQueued: null,
        forkDebounceTimer: null,
        unknown: null,
        unknownTimer: null,
        pulse: null,
        pulseLive: null,
        tailCache: new Map(),
        tailTimer: null,
        tailCandidates: false,
        codexRollout: null,
        occupancyQueue: Promise.resolve(),
        generation: 0,
      };
      this.entries.set(sessionId, entry);
    }
    return entry;
  }

  /* ------------------------------- occupancy ------------------------------- */

  private cheapClaudeOccupancy(
    sessionId: string,
    jobs: readonly JobSnapshot[],
    rows: Map<string, ExternalSession>,
  ): Occupancy | null {
    const sessionJobs = jobsForSession(jobs, sessionId);
    const aggregate = aggregateBackgroundJobs(sessionJobs);
    if (aggregate) return makeBackground(aggregate, sessionJobs);
    const row = rows.get(sessionId);
    if (!row) return null;
    // A background job's daemon writes its own registry row while the job
    // runs. The job snapshot above is authoritative: once the job is stopped
    // (or gone), a briefly lingering daemon row is not an external writer.
    if (row.kind === 'bg') return null;
    if (row.busy) return makeExternal('running', row.source, row.startedAt);
    if (waitCondition(row)) return makeExternal('waiting', row.source, row.startedAt);
    return null;
  }

  private async claudeLiveCandidates(
    entry: Entry,
    pulse: SessionPulse,
    externalStartedAt: number | null,
  ): Promise<LiveTaskPulse[]> {
    const now = this.now();
    const tasks = pulse.liveTasks ?? [];
    const live: LiveTaskPulse[] = [];
    for (const task of tasks) {
      if (!task || typeof task.taskId !== 'string' || !task.taskId) continue;
      const startMs = task.startedAt ? Date.parse(task.startedAt) : Number.NaN;
      if (externalStartedAt !== null && Number.isFinite(startMs) && startMs < externalStartedAt) continue;
      if (typeof task.expiresAt === 'number' && Number.isFinite(task.expiresAt) && task.expiresAt <= now) continue;
      if (typeof task.outputPath === 'string' && task.outputPath) {
        let key = 'missing';
        const stat = await this.statFileAsync(task.outputPath);
        if (stat) key = `${stat.mtimeMs}:${stat.size}`;
        const cached = entry.tailCache.get(task.outputPath);
        let exited = false;
        if (cached && cached.key === key) {
          exited = cached.exited;
        } else {
          exited = await this.taskTailExited(task.outputPath);
          entry.tailCache.set(task.outputPath, { key, exited });
        }
        if (exited) continue;
      }
      live.push(task);
    }
    return live;
  }

  private clearTailTimer(entry: Entry): void {
    if (entry.tailTimer) {
      clearTimeout(entry.tailTimer);
      entry.tailTimer = null;
    }
  }

  private scheduleTailPoll(sessionId: string, entry: Entry, candidates: readonly LiveTaskPulse[]): void {
    const needs = candidates.some(
      (task) => (typeof task.outputPath === 'string' && task.outputPath) || typeof task.expiresAt === 'number',
    );
    entry.tailCandidates = needs;
    if (!needs) {
      this.clearTailTimer(entry);
      return;
    }
    if (entry.tailTimer) return;
    let delay = this.tailPollMs;
    const now = this.now();
    for (const task of candidates) {
      if (typeof task.expiresAt === 'number' && Number.isFinite(task.expiresAt) && task.expiresAt > now) {
        delay = Math.min(delay, Math.max(50, task.expiresAt - now));
      }
    }
    const timer = setTimeout(() => this.tailPollTick(sessionId, entry), delay);
    timer.unref?.();
    entry.tailTimer = timer;
  }

  private tailPollTick(sessionId: string, entry: Entry): void {
    entry.tailTimer = null;
    if (this.entries.get(sessionId) !== entry || !entry.tailCandidates || this.localHold(sessionId)) return;
    void this.refresh(sessionId).catch(() => {});
  }

  private async fetchPulse(
    sessionId: string,
    entry: Entry,
    file: string,
    externalStartedAt: number | null,
  ): Promise<{ pulse: SessionPulse; fileKey: string; externalStartedAt: number | null; key: string } | null> {
    const backend = this.backendOf(sessionId) ?? 'claude-code';
    const stat = await this.statFileAsync(file);
    if (!stat) return null;
    const fileKey = `${stat.mtimeMs}:${stat.size}`;
    const key = `${sessionId}|${fileKey}|${externalStartedAt ?? 'none'}`;
    if (entry.pulse?.key === key) {
      return { pulse: entry.pulse.pulse, fileKey, externalStartedAt, key };
    }
    let pulse: SessionPulse | null = null;
    try {
      pulse = await this.readPulse({ sessionId, file, backend });
    } catch {
      pulse = null;
    }
    if (!pulse) return null;
    entry.pulse = { key, fileKey, externalStartedAt, pulse };
    entry.pulseLive = null;
    return { pulse, fileKey, externalStartedAt, key };
  }

  private async refreshClaudeOccupancy(
    sessionId: string,
    entry: Entry,
    generation: number,
    freshRegistry: boolean,
  ): Promise<ControlGuard> {
    const scan = await this.scanJobsAsync(sessionId);
    if (!scan.ok) return this.applyClaudeUnknown(sessionId, entry, `jobs: ${scan.reason}`, 'refresh');
    if (this.jobsUnavailable) this.jobsUnavailable = null;
    const registry = freshRegistry ? await this.registryStateAsync(sessionId) : this.registryState(false, sessionId);
    if (!registry.ok) {
      return this.applyClaudeUnknown(sessionId, entry, `registry: ${registry.reason ?? 'unavailable'}`, 'refresh');
    }
    let occ = this.cheapClaudeOccupancy(sessionId, scan.jobs, registry.rows);
    const row = registry.rows.get(sessionId);
    if (!occ && row?.alive && !row.busy && !waitCondition(row)) {
      const file = this.fileOf(sessionId, 'claude-code');
      if (file) {
        const fileStat = await this.statFileAsync(file);
        if (!fileStat) {
          return this.applyClaudeUnknown(sessionId, entry, 'transcript unavailable', 'refresh');
        }
        const fetched = await this.fetchPulse(sessionId, entry, file, row.startedAt);
        if (generation !== entry.generation || this.entries.get(sessionId) !== entry) {
          return this.guardSync(sessionId);
        }
        if (!fetched) return this.applyClaudeUnknown(sessionId, entry, 'pulse unavailable', 'refresh');
        const candidates = await this.claudeLiveCandidates(entry, fetched.pulse, row.startedAt);
        if (generation !== entry.generation || this.entries.get(sessionId) !== entry) {
          return this.guardSync(sessionId);
        }
        entry.pulseLive = { key: fetched.key, candidates };
        this.scheduleTailPoll(sessionId, entry, candidates);
        if (candidates.length > 0) {
          occ = makeExternal('background', row.source, row.startedAt);
        } else {
          occ = null;
        }
      } else {
        entry.pulseLive = null;
        this.scheduleTailPoll(sessionId, entry, []);
      }
    }
    if (generation !== entry.generation || this.entries.get(sessionId) !== entry) {
      return this.guardSync(sessionId);
    }
    return this.applyKnownOccupancy(sessionId, entry, occ);
  }

  private async refreshCodexOccupancy(sessionId: string, entry: Entry, generation: number): Promise<ControlGuard> {
    if (this.ownsLoadedThread(sessionId)) {
      entry.codexRollout = null;
      return this.applyKnownOccupancy(sessionId, entry, null);
    }
    const probe = this.codexProbe(sessionId, true);
    if (generation !== entry.generation || this.entries.get(sessionId) !== entry) {
      return this.guardSync(sessionId);
    }
    if (probe === 'unknown') {
      return this.applyCodexUnknown(sessionId, entry, 'writer lock probe unavailable');
    }
    if (probe !== 'held') {
      entry.codexRollout = null;
      return this.applyKnownOccupancy(sessionId, entry, null);
    }
    let rollout: CodexRolloutState;
    try {
      rollout = await this.codexRolloutState(sessionId);
    } catch {
      entry.codexRollout = null;
      return this.applyCodexUnknown(sessionId, entry, 'rollout unavailable');
    }
    if (generation !== entry.generation || this.entries.get(sessionId) !== entry) {
      return this.guardSync(sessionId);
    }
    entry.codexRollout = rollout;
    const occ = makeExternal(rollout.running ? 'running' : 'idle', 'codex', null);
    return this.applyKnownOccupancy(sessionId, entry, occ);
  }

  private clearUnknown(entry: Entry): void {
    if (entry.unknownTimer) {
      clearTimeout(entry.unknownTimer);
      entry.unknownTimer = null;
    }
    entry.unknown = null;
  }

  private scheduleUnknownTimer(sessionId: string, entry: Entry): void {
    if (entry.unknownTimer) return;
    const unknown = entry.unknown;
    if (!unknown || !entry.occupancy) return;
    const remaining = this.ttlMs - (this.now() - unknown.since);
    if (remaining <= 0) return;
    const timer = setTimeout(() => this.unknownTimerTick(sessionId, entry), remaining);
    timer.unref?.();
    entry.unknownTimer = timer;
  }

  private unknownTimerTick(sessionId: string, entry: Entry): void {
    entry.unknownTimer = null;
    if (this.entries.get(sessionId) !== entry) return;
    const current = entry.unknown;
    if (!current) return;
    const still = this.ttlMs - (this.now() - current.since);
    if (still > 0) {
      this.scheduleUnknownTimer(sessionId, entry);
      return;
    }
    if (entry.occupancy) {
      entry.occupancy = null;
      this.resetForkState(entry);
      this.clearPulse(entry);
      this.publishControl(sessionId, entry);
    }
    if (current.kind === 'codex') entry.unknown = null;
  }

  private applyClaudeUnknown(sessionId: string, entry: Entry, reason: string, mode: 'refresh' | 'guard'): ControlGuard {
    const now = this.now();
    if (!entry.unknown || entry.unknown.kind !== 'claude') {
      entry.unknown = { reason, since: now, kind: 'claude' };
    } else {
      entry.unknown.reason = reason;
    }
    const expired = now - entry.unknown.since >= this.ttlMs;
    if (entry.occupancy) {
      if (expired) {
        entry.occupancy = null;
        this.resetForkState(entry);
        this.clearPulse(entry);
        this.publishControl(sessionId, entry);
        this.logGuardDegraded(sessionId, 'claude-code', 'unknown', reason, 'fail-closed');
        return { status: 'unknown', reason };
      }
      this.scheduleUnknownTimer(sessionId, entry);
      if (mode === 'refresh') {
        this.logGuardDegraded(sessionId, 'claude-code', 'unknown', reason, 'fail-closed');
        return { status: 'unknown', reason };
      }
      this.logGuardDegraded(sessionId, 'claude-code', 'held', reason, 'fresh-check');
      return {
        status: 'held',
        control: entry.control ?? this.buildControl(sessionId, entry.occupancy, entry.forkState),
      };
    }
    this.logGuardDegraded(sessionId, 'claude-code', 'unknown', reason, 'fail-closed');
    return { status: 'unknown', reason };
  }

  private applyCodexUnknown(sessionId: string, entry: Entry, reason: string): ControlGuard {
    const now = this.now();
    if (entry.occupancy) {
      if (!entry.unknown || entry.unknown.kind !== 'codex') {
        entry.unknown = { reason, since: now, kind: 'codex' };
      } else {
        entry.unknown.reason = reason;
      }
      if (now - entry.unknown.since >= this.ttlMs) {
        entry.unknown = null;
        entry.occupancy = null;
        entry.codexRollout = null;
        this.resetForkState(entry);
        this.clearPulse(entry);
        this.publishControl(sessionId, entry);
        return { status: 'clear' };
      }
      this.scheduleUnknownTimer(sessionId, entry);
      this.publishControl(sessionId, entry);
      return {
        status: 'held',
        control: entry.control ?? this.buildControl(sessionId, entry.occupancy, entry.forkState),
      };
    }
    if (entry.unknown?.kind === 'codex') this.clearUnknown(entry);
    this.logGuardDegraded(sessionId, 'codex', 'unknown', reason, 'fail-closed');
    return { status: 'clear' };
  }

  private resetForkState(entry: Entry): void {
    entry.forkGeneration += 1;
    entry.forkComputedFor = undefined;
    entry.forkState = { status: 'pending' };
    this.cancelForkDebounce(entry);
    entry.forkQueued = null;
  }

  private clearPulse(entry: Entry): void {
    entry.pulse = null;
    entry.pulseLive = null;
    entry.tailCache.clear();
    entry.tailCandidates = false;
    this.clearTailTimer(entry);
  }

  private applyKnownOccupancy(sessionId: string, entry: Entry, occ: Occupancy | null): ControlGuard {
    this.clearUnknown(entry);
    const oldRevision = entry.occupancy?.revision ?? null;
    const newRevision = occ?.revision ?? null;
    if (oldRevision !== newRevision) {
      entry.forkGeneration += 1;
      entry.forkComputedFor = undefined;
      this.cancelForkDebounce(entry);
      entry.forkQueued = null;
      if (!occ) {
        entry.occupancy = null;
        entry.forkState = { status: 'pending' };
        this.clearPulse(entry);
        this.publishControl(sessionId, entry);
        return { status: 'clear' };
      }
      if (!entry.occupancy) entry.forkState = { status: 'pending' };
      entry.occupancy = occ;
      this.publishControl(sessionId, entry);
    } else {
      entry.occupancy = occ;
      this.publishControl(sessionId, entry);
    }
    return entry.control ? { status: 'held', control: entry.control } : { status: 'clear' };
  }

  /** Sync guard: fresh targeted reads only; never checks localHold. */
  guardSync(sessionId: string): ControlGuard {
    const entry = this.ensureEntry(sessionId);
    const backend = this.backendOf(sessionId);
    if (backend === null) {
      this.logGuardDegraded(sessionId, null, 'unknown', 'backend unknown', 'fail-closed');
      return { status: 'unknown', reason: 'backend unknown' };
    }
    if (backend === 'codex') return this.guardSyncCodex(sessionId, entry);
    return this.guardSyncClaude(sessionId, entry);
  }

  private guardSyncClaude(sessionId: string, entry: Entry): ControlGuard {
    const scan = this.scanJobs(true, sessionId);
    if (!scan.ok) return this.applyClaudeUnknown(sessionId, entry, `jobs: ${scan.reason}`, 'guard');
    if (this.jobsUnavailable) this.jobsUnavailable = null;
    const registry = this.registryState(true, sessionId);
    if (!registry.ok) {
      return this.applyClaudeUnknown(sessionId, entry, `registry: ${registry.reason ?? 'unavailable'}`, 'guard');
    }
    let occ = this.cheapClaudeOccupancy(sessionId, scan.jobs, registry.rows);
    const row = registry.rows.get(sessionId);
    if (!occ && row?.alive && !row.busy && !waitCondition(row)) {
      const file = this.fileOf(sessionId, 'claude-code');
      if (file) {
        let fileKey: string | null = null;
        if (this.deps.statFile) {
          const stat = this.deps.statFile(file);
          if (stat) fileKey = `${stat.mtimeMs}:${stat.size}`;
        } else {
          const indexed = currentIndexedFile(sessionId, 'claude-code');
          if (indexed && indexed.file === file) fileKey = `${indexed.mtimeMs}:${indexed.size}`;
        }
        if (!fileKey) {
          void this.refreshOccupancy(sessionId, { freshRegistry: true }).catch(() => undefined);
          return this.applyClaudeUnknown(sessionId, entry, 'transcript unavailable', 'guard');
        }
        const key = `${sessionId}|${fileKey}|${row.startedAt ?? 'none'}`;
        if (!entry.pulse || entry.pulse.key !== key || !entry.pulseLive || entry.pulseLive.key !== key) {
          void this.refreshOccupancy(sessionId, { freshRegistry: true }).catch(() => undefined);
          return this.applyClaudeUnknown(sessionId, entry, 'pulse pending', 'guard');
        }
        const candidates = entry.pulseLive.candidates;
        this.scheduleTailPoll(sessionId, entry, candidates);
        if (candidates.length > 0) occ = makeExternal('background', row.source, row.startedAt);
      } else {
        void this.refreshOccupancy(sessionId, { freshRegistry: true }).catch(() => undefined);
        return this.applyClaudeUnknown(sessionId, entry, 'transcript index pending', 'guard');
      }
    }
    return this.applyKnownOccupancy(sessionId, entry, occ);
  }

  private guardSyncCodex(sessionId: string, entry: Entry): ControlGuard {
    if (this.ownsLoadedThread(sessionId)) {
      entry.codexRollout = null;
      return this.applyKnownOccupancy(sessionId, entry, null);
    }
    const probe = this.codexProbe(sessionId, true);
    if (probe === 'unknown') return this.applyCodexUnknown(sessionId, entry, 'writer lock probe unavailable');
    if (probe !== 'held') {
      entry.codexRollout = null;
      return this.applyKnownOccupancy(sessionId, entry, null);
    }
    const rollout = entry.codexRollout;
    if (!rollout) {
      this.logGuardDegraded(sessionId, 'codex', 'unknown', 'rollout pending', 'fail-closed');
      return { status: 'unknown', reason: 'rollout pending' };
    }
    const occ = makeExternal(rollout.running ? 'running' : 'idle', 'codex', null);
    return this.applyKnownOccupancy(sessionId, entry, occ);
  }

  async refreshOccupancy(sessionId: string, options: { freshRegistry?: boolean } = {}): Promise<ControlGuard> {
    const entry = this.ensureEntry(sessionId);
    const run = entry.occupancyQueue.then(
      () => this.refreshOccupancyOnce(sessionId, options),
      () => this.refreshOccupancyOnce(sessionId, options),
    );
    entry.occupancyQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async refreshOccupancyOnce(
    sessionId: string,
    options: { freshRegistry?: boolean } = {},
  ): Promise<ControlGuard> {
    const entry = this.ensureEntry(sessionId);
    if (this.localHold(sessionId)) {
      entry.generation += 1;
      this.clearUnknown(entry);
      entry.occupancy = null;
      entry.codexRollout = null;
      this.resetForkState(entry);
      this.clearPulse(entry);
      this.publishControl(sessionId, entry);
      return { status: 'clear' };
    }
    const generation = ++entry.generation;
    const backend = this.backendOf(sessionId);
    if (backend === null) {
      this.logGuardDegraded(sessionId, null, 'unknown', 'backend unknown', 'fail-closed');
      return { status: 'unknown', reason: 'backend unknown' };
    }
    if (backend === 'codex') return this.refreshCodexOccupancy(sessionId, entry, generation);
    return this.refreshClaudeOccupancy(sessionId, entry, generation, options.freshRegistry === true);
  }

  async refresh(sessionId: string): Promise<ControlGuard> {
    const guard = await this.refreshOccupancy(sessionId);
    if (guard.status === 'held') {
      await this.refreshFork(sessionId).catch(() => undefined);
    }
    return guard;
  }

  async refreshIfStale(sessionId: string): Promise<ControlGuard> {
    return this.refreshOccupancy(sessionId);
  }

  async assertWritable(sessionId: string): Promise<ControlGuard> {
    if (this.localHold(sessionId)) return { status: 'clear' };
    await this.refreshOccupancy(sessionId, { freshRegistry: true });
    return this.guardSync(sessionId);
  }

  invalidate(sessionId: string): void {
    const entry = this.entries.get(sessionId);
    if (!entry) return;
    const hadControl = entry.control !== null;
    this.clearUnknown(entry);
    this.cancelForkDebounce(entry);
    this.clearTailTimer(entry);
    this.entries.delete(sessionId);
    if (hadControl) this.deps.emitChanged?.([sessionId]);
  }

  /** Refresh the sessions whose external state the CLI registry can change. */
  async refreshExternal(): Promise<void> {
    const ids = new Set<string>(this.entries.keys());
    const registry = this.registryState();
    if (registry.ok) for (const id of registry.rows.keys()) ids.add(id);
    for (const id of ids) {
      const backend = this.backendOf(id);
      if (backend !== 'claude-code') continue;
      await this.refresh(id).catch(() => undefined);
    }
  }

  /** Poll Codex writer locks and rollout state for known/locked threads. */
  async pollCodex(sessionIds: Iterable<string>): Promise<void> {
    const locks = currentWriterLocks();
    const ids = new Set<string>(sessionIds);
    for (const id of locks) ids.add(id);
    for (const [id, entry] of this.entries) {
      if (this.backendOf(id) === 'codex' && (entry.occupancy || entry.unknown || entry.control)) ids.add(id);
    }
    for (const id of ids) {
      if (this.backendOf(id) !== 'codex') continue;
      const entry = this.entries.get(id);
      const tracked =
        entry !== undefined && (entry.occupancy !== null || entry.unknown !== null || entry.control !== null);
      if (!tracked && !this.ownsLoadedThread(id) && !locks.has(id)) continue;
      await this.refresh(id).catch(() => undefined);
    }
  }

  shutdown(): void {
    for (const entry of this.entries.values()) {
      this.clearUnknown(entry);
      this.cancelForkDebounce(entry);
      this.clearTailTimer(entry);
    }
    this.entries.clear();
    this.guardDegradedLog.clear();
  }

  current(sessionId: string): SessionControl | null {
    if (this.localHold(sessionId)) return null;
    const entry = this.entries.get(sessionId);
    if (entry?.unknown && this.now() - entry.unknown.since >= this.ttlMs) return null;
    if (entry?.control) return entry.control;
    const backend = this.backendOf(sessionId);
    if (backend === null) return null;
    if (backend === 'codex') {
      if (this.ownsLoadedThread(sessionId)) return null;
      let probe: WriterLockProbe;
      try {
        probe = this.codexProbe(sessionId);
      } catch {
        return null;
      }
      if (probe !== 'held') return null;
      // Only the rollout state cached by an async refresh is readable here;
      // never parse the rollout on the synchronous list/detail hot path.
      const rollout = entry?.codexRollout;
      if (!rollout) return null;
      const occ = makeExternal(rollout.running ? 'running' : 'idle', 'codex', null);
      return this.buildControl(sessionId, occ, { status: 'pending' });
    }
    const scan = this.scanJobs(false, sessionId);
    if (!scan.ok) return null;
    const registry = this.registryState(false, sessionId);
    if (!registry.ok) return null;
    const occ = this.cheapClaudeOccupancy(sessionId, scan.jobs, registry.rows);
    if (!occ) return null;
    const forkState =
      entry?.occupancy?.revision === occ.revision ? entry.forkState : ({ status: 'pending' } as ForkState);
    return this.buildControl(sessionId, occ, forkState);
  }

  /* --------------------------------- publish -------------------------------- */

  private forkToken(sessionId: string, internal: ForkPlanInternal): string {
    if (internal.mode === 'last-completed-turn') {
      if (internal.backend === 'codex') {
        return sha256(`${sessionId}|last-completed-turn|codex|${internal.targetTurnId ?? ''}`);
      }
      return sha256(
        `${sessionId}|last-completed-turn|${internal.targetTurnId ?? ''}|${internal.cutRowUuid ?? ''}|${internal.cutRowLine ?? ''}|${internal.cutRowEndOffset ?? ''}|${internal.prefixDigest ?? ''}`,
      );
    }
    return sha256(
      `${sessionId}|full|${internal.fullDigest ?? ''}|${internal.fullSize ?? ''}|${internal.snapshotKey ?? ''}`,
    );
  }

  private noneToken(sessionId: string, reason: string, occupancy: Occupancy): string {
    return sha256(`${sessionId}|none|${reason}|${occupancy.revision}`);
  }

  private forkPlanFor(sessionId: string, occupancy: Occupancy, state: ForkState): SessionControlForkPlan | null {
    if (state.status === 'none') {
      return { mode: 'none', token: this.noneToken(sessionId, state.reason, occupancy) };
    }
    if (state.status !== 'ready') return null;
    if (state.mode === 'full' && !(occupancy.holder === 'background' && occupancy.phase === 'finished')) {
      return null;
    }
    return { mode: state.mode, token: state.token };
  }

  private buildControl(sessionId: string, occupancy: Occupancy, forkState: ForkState): SessionControl {
    const fork = this.forkPlanFor(sessionId, occupancy, forkState);
    if (occupancy.holder === 'background') {
      const base: SessionControl = {
        holder: 'background',
        phase: occupancy.phase,
        action: occupancy.action,
        revision: occupancy.revision,
      };
      return fork ? { ...base, fork } : base;
    }
    const base: SessionControl = {
      holder: 'external',
      phase: occupancy.phase,
      revision: occupancy.revision,
    };
    return fork ? { ...base, fork } : base;
  }

  private publishControl(sessionId: string, entry: Entry): void {
    const occupancy = entry.occupancy;
    const control = occupancy ? this.buildControl(sessionId, occupancy, entry.forkState) : null;
    let forkKey = '-';
    if (occupancy && control?.fork) {
      if (entry.forkState.status === 'none') forkKey = 'none';
      else if (entry.forkState.status === 'ready') forkKey = `${entry.forkState.mode}:${entry.forkState.token}`;
    }
    const key = occupancy && control ? `${control.revision}:${forkKey}` : 'none';
    if (key === entry.publishKey) {
      entry.control = control;
      return;
    }
    const had = entry.control !== null;
    entry.publishKey = key;
    entry.control = control;
    if (!had && control) this.deps.onControlAppeared?.(sessionId);
    this.deps.emitChanged?.([sessionId]);
  }

  /* ---------------------------------- fork ---------------------------------- */

  private cancelForkDebounce(entry: Entry): void {
    if (entry.forkDebounceTimer) {
      clearTimeout(entry.forkDebounceTimer);
      entry.forkDebounceTimer = null;
    }
  }

  private scheduleForkDebounced(sessionId: string): void {
    const entry = this.ensureEntry(sessionId);
    this.cancelForkDebounce(entry);
    const timer = setTimeout(() => this.forkDebounceTick(sessionId, entry), this.forkDebounceMs);
    timer.unref?.();
    entry.forkDebounceTimer = timer;
  }

  private forkDebounceTick(sessionId: string, entry: Entry): void {
    entry.forkDebounceTimer = null;
    if (this.entries.get(sessionId) !== entry) return;
    void this.refreshFork(sessionId).catch(() => {});
  }

  private drainForkQueue(sessionId: string, entry: Entry): Promise<void> {
    if (entry.forkDrain) return entry.forkDrain;
    let drain!: Promise<void>;
    drain = (async () => {
      try {
        while (entry.forkQueued) {
          const job = entry.forkQueued;
          entry.forkQueued = null;
          await this.runForkOnce(sessionId, entry, job.forceFull);
        }
      } finally {
        if (entry.forkDrain === drain) entry.forkDrain = null;
      }
    })();
    entry.forkDrain = drain;
    return drain;
  }

  private async processForkQueue(sessionId: string): Promise<ForkState> {
    const entry = this.ensureEntry(sessionId);
    for (;;) {
      if (entry.forkDrain) {
        await entry.forkDrain.catch(() => undefined);
        continue;
      }
      if (!entry.forkQueued) return entry.forkState;
      try {
        await this.drainForkQueue(sessionId, entry);
      } catch {
        // runForkOnce records failures in forkState.
      }
    }
  }

  refreshFork(sessionId: string): Promise<ForkState> {
    const entry = this.ensureEntry(sessionId);
    entry.forkQueued = { forceFull: entry.forkQueued?.forceFull === true };
    return this.processForkQueue(sessionId);
  }

  invalidateFork(sessionId: string): Promise<ForkState> {
    const entry = this.ensureEntry(sessionId);
    entry.forkGeneration += 1;
    entry.forkComputedFor = undefined;
    entry.forkState = { status: 'pending' };
    this.cancelForkDebounce(entry);
    entry.forkQueued = { forceFull: true };
    this.publishControl(sessionId, entry);
    return this.processForkQueue(sessionId);
  }

  private setForkError(sessionId: string, entry: Entry, reason: string): void {
    entry.forkState = { status: 'error', reason };
    entry.forkComputedFor = undefined;
    this.publishControl(sessionId, entry);
  }

  private storedForkPlan(input: ControlForkPlanInput): Promise<ControlForkPlanResult> {
    return (this.deps.forkPlan ?? defaultForkPlan)(input);
  }

  private async runForkOnce(sessionId: string, entry: Entry, forceFull: boolean): Promise<void> {
    const generation = ++entry.forkGeneration;
    if (this.localHold(sessionId) || !entry.occupancy) return;
    const occupancy = entry.occupancy;
    const backend = this.backendOf(sessionId);
    if (backend === null) {
      this.setForkError(sessionId, entry, 'backend unknown');
      return;
    }
    const stale = (): boolean =>
      generation !== entry.forkGeneration ||
      this.entries.get(sessionId) !== entry ||
      !entry.occupancy ||
      this.localHold(sessionId);
    let file: string | null = null;
    let fileKey = 'none';
    let allowFull = false;
    let liveTasks: ControlForkLiveTask[] = [];
    let externalStartedAt: number | null = null;
    const backendForWorker: AgentBackend = backend;

    if (backend === 'codex') {
      file = this.fileOf(sessionId, 'codex');
      const stat = file ? await this.statFileAsync(file) : null;
      fileKey = stat ? `${stat.mtimeMs}:${stat.size}` : 'none';
      allowFull = false;
      liveTasks = [];
      const inputKey = `codex|${fileKey}`;
      if (
        !forceFull &&
        entry.forkComputedFor === inputKey &&
        (entry.forkState.status === 'ready' || entry.forkState.status === 'none')
      ) {
        return;
      }
    } else {
      file = this.fileOf(sessionId, 'claude-code');
      if (!file) {
        if (stale()) return;
        this.setForkError(sessionId, entry, 'transcript unavailable');
        return;
      }
      const stat = await this.statFileAsync(file);
      if (!stat) {
        if (stale()) return;
        this.setForkError(sessionId, entry, 'transcript unavailable');
        return;
      }
      fileKey = `${stat.mtimeMs}:${stat.size}`;
      allowFull = occupancy.holder === 'background' && occupancy.phase === 'finished';
      const registry = this.registryState();
      const regRow = registry.ok ? registry.rows.get(sessionId) : undefined;
      externalStartedAt =
        occupancy.holder === 'external' ? occupancy.startedAt : regRow?.alive ? regRow.startedAt : null;
      const fetched = await this.fetchPulse(sessionId, entry, file, externalStartedAt);
      if (stale()) return;
      if (!fetched) {
        this.setForkError(sessionId, entry, 'pulse unavailable');
        return;
      }
      const candidates = await this.claudeLiveCandidates(entry, fetched.pulse, externalStartedAt);
      this.scheduleTailPoll(sessionId, entry, candidates);
      liveTasks = candidates.map((task) => ({
        taskId: task.taskId,
        ...(task.turnId ? { turnId: task.turnId } : {}),
      }));
      const liveKey = liveTasks
        .map((task) => `${task.taskId}:${task.turnId ?? '?'}`)
        .sort()
        .join(',');
      const inputKey = `claude|${fileKey}|${allowFull ? 1 : 0}|${liveKey}|${externalStartedAt ?? 'none'}`;
      if (
        !forceFull &&
        entry.forkComputedFor === inputKey &&
        (entry.forkState.status === 'ready' || entry.forkState.status === 'none')
      ) {
        return;
      }
    }

    let result: ControlForkPlanResult;
    try {
      result = await this.storedForkPlan({
        sessionId,
        file: file ?? '',
        backend: backendForWorker,
        allowFull,
        liveTasks,
        forceFull,
      });
    } catch (error) {
      if (stale()) return;
      if (error instanceof Error && /aborted|cancel/i.test(error.message)) return;
      this.setForkError(sessionId, entry, error instanceof Error ? error.message : String(error));
      return;
    }
    if (stale()) return;
    if (result.status === 'stale') {
      this.setForkError(sessionId, entry, 'stale');
      return;
    }
    if (result.status !== 'ok') {
      this.setForkError(sessionId, entry, 'invalid fork plan result');
      return;
    }
    if (result.mode === 'none') {
      entry.forkState = { status: 'none', reason: result.reason };
      entry.forkComputedFor = this.computedKeyFor(backend, fileKey, allowFull, liveTasks, externalStartedAt);
      this.publishControl(sessionId, entry);
      return;
    }
    if (result.mode === 'full') {
      if (
        !allowFull ||
        backend === 'codex' ||
        !result.fullDigest ||
        typeof result.fullSize !== 'number' ||
        !result.fullContentDigest ||
        typeof result.fullRowCount !== 'number' ||
        !result.snapshotKey
      ) {
        this.setForkError(sessionId, entry, 'invalid full fork plan');
        return;
      }
      const internal: ForkPlanInternal = {
        mode: 'full',
        fullDigest: result.fullDigest,
        fullSize: result.fullSize,
        fullContentDigest: result.fullContentDigest,
        fullRowCount: result.fullRowCount,
        snapshotKey: result.snapshotKey,
        fileKey,
        backend: backendForWorker,
        allowFull,
        liveTasks,
        externalStartedAt,
      };
      const token = this.forkToken(sessionId, internal);
      entry.forkState = { status: 'ready', mode: 'full', token, internal };
      entry.forkComputedFor = this.computedKeyFor(backend, fileKey, allowFull, liveTasks, externalStartedAt);
      this.publishControl(sessionId, entry);
      return;
    }
    // last-completed-turn
    if (backend === 'codex') {
      if (!result.targetTurnId || !result.snapshotKey) {
        this.setForkError(sessionId, entry, 'invalid codex fork plan');
        return;
      }
      const internal: ForkPlanInternal = {
        mode: 'last-completed-turn',
        targetTurnId: result.targetTurnId,
        snapshotKey: result.snapshotKey,
        fileKey,
        backend: backendForWorker,
      };
      const token = this.forkToken(sessionId, internal);
      entry.forkState = { status: 'ready', mode: 'last-completed-turn', token, internal };
      entry.forkComputedFor = `codex|${fileKey}`;
      this.publishControl(sessionId, entry);
      return;
    }
    if (
      !result.targetTurnId ||
      !result.targetSegmentId ||
      !result.cutRowUuid ||
      typeof result.cutRowLine !== 'number' ||
      typeof result.cutRowEndOffset !== 'number' ||
      !result.prefixDigest ||
      !result.prefixContentDigest ||
      typeof result.prefixRowCount !== 'number' ||
      !result.snapshotKey
    ) {
      this.setForkError(sessionId, entry, 'invalid fork plan');
      return;
    }
    const internal: ForkPlanInternal = {
      mode: 'last-completed-turn',
      targetTurnId: result.targetTurnId,
      targetSegmentId: result.targetSegmentId,
      cutRowUuid: result.cutRowUuid,
      cutRowLine: result.cutRowLine,
      cutRowEndOffset: result.cutRowEndOffset,
      prefixDigest: result.prefixDigest,
      prefixContentDigest: result.prefixContentDigest,
      prefixRowCount: result.prefixRowCount,
      snapshotKey: result.snapshotKey,
      fileKey,
      backend: backendForWorker,
      allowFull,
      liveTasks,
      externalStartedAt,
    };
    const token = this.forkToken(sessionId, internal);
    entry.forkState = { status: 'ready', mode: 'last-completed-turn', token, internal };
    entry.forkComputedFor = this.computedKeyFor(backend, fileKey, allowFull, liveTasks, externalStartedAt);
    this.publishControl(sessionId, entry);
  }

  private computedKeyFor(
    backend: AgentBackend,
    fileKey: string,
    allowFull: boolean,
    liveTasks: ControlForkLiveTask[],
    externalStartedAt: number | null,
  ): string {
    if (backend === 'codex') return `codex|${fileKey}`;
    const liveKey = liveTasks
      .map((task) => `${task.taskId}:${task.turnId ?? '?'}`)
      .sort()
      .join(',');
    return `claude|${fileKey}|${allowFull ? 1 : 0}|${liveKey}|${externalStartedAt ?? 'none'}`;
  }

  forkStateFor(sessionId: string): ForkState | null {
    return this.entries.get(sessionId)?.forkState ?? null;
  }

  /**
   * Pre-execution source snapshot check. Re-reads the source bytes and re-digests
   * the prefix/full content (never reusing the worker checkpoint); drift triggers
   * invalidateFork so the next attempt starts from a fresh full plan.
   */
  async revalidateForkPlan(sessionId: string): Promise<{ ok: true; internal: ForkPlanInternal } | { ok: false }> {
    const entry = this.entries.get(sessionId);
    const state = entry?.forkState;
    if (!entry || !entry.occupancy || !state || state.status !== 'ready') return { ok: false };
    const internal = state.internal;
    const backend = this.backendOf(sessionId);
    if (backend === 'codex') {
      await this.refreshOccupancy(sessionId);
      const rollout = this.entries.get(sessionId)?.codexRollout;
      if (!rollout || !rollout.exists || rollout.lastCompletedTurnId !== internal.targetTurnId) {
        await this.invalidateFork(sessionId);
        return { ok: false };
      }
      const refreshed = await this.refreshFork(sessionId);
      if (refreshed.status !== 'ready' || refreshed.internal.targetTurnId !== internal.targetTurnId) {
        await this.invalidateFork(sessionId);
        return { ok: false };
      }
      return { ok: true, internal: refreshed.internal };
    }
    const file = this.fileOf(sessionId, 'claude-code');
    if (!file) {
      await this.invalidateFork(sessionId);
      return { ok: false };
    }
    const before = await this.statFileAsync(file);
    let buffer: Buffer;
    try {
      buffer = this.deps.readFile ? this.deps.readFile(file) : await readFileAsync(file);
    } catch {
      await this.invalidateFork(sessionId);
      return { ok: false };
    }
    let matches = false;
    if (internal.mode === 'full') {
      const after = await this.statFileAsync(file);
      if (before && after) {
        const summary = summarizeForkFile(buffer);
        if (
          before.size === internal.fullSize &&
          before.mtimeMs === after.mtimeMs &&
          before.size === after.size &&
          buffer.length === internal.fullSize &&
          hashRawFull(buffer) === internal.fullDigest &&
          summary.digest === internal.fullContentDigest &&
          summary.rowCount === internal.fullRowCount &&
          internal.fileKey === `${before.mtimeMs}:${before.size}` &&
          internal.snapshotKey === `${before.mtimeMs}:${before.size}|full`
        ) {
          matches = true;
        }
      }
    } else if (
      typeof internal.cutRowEndOffset === 'number' &&
      typeof internal.cutRowLine === 'number' &&
      internal.cutRowUuid &&
      internal.prefixDigest &&
      internal.prefixContentDigest &&
      typeof internal.prefixRowCount === 'number'
    ) {
      // Only the bytes up to the cut are bound to the plan: appending after
      // the cut (streaming or a new open turn) is normal and must not drift.
      if (
        buffer.length >= internal.cutRowEndOffset &&
        hashRawPrefix(buffer, internal.cutRowEndOffset) === internal.prefixDigest
      ) {
        const rows = readForkRows(buffer);
        const cutRow = rows[internal.cutRowLine];
        if (cutRow && cutRow.endOffset === internal.cutRowEndOffset && cutRow.row.uuid === internal.cutRowUuid) {
          const summary = summarizeForkContent(rows, internal.cutRowLine);
          if (summary.digest === internal.prefixContentDigest && summary.rowCount === internal.prefixRowCount) {
            matches = true;
          }
        }
      }
    }
    if (!matches) {
      await this.invalidateFork(sessionId);
      return { ok: false };
    }
    const refreshed = await this.refreshFork(sessionId);
    if (refreshed.status !== 'ready') {
      await this.invalidateFork(sessionId);
      return { ok: false };
    }
    const next = refreshed.internal;
    const samePlan =
      next.mode === internal.mode &&
      (internal.mode === 'full'
        ? next.fullDigest === internal.fullDigest &&
          next.fullSize === internal.fullSize &&
          next.fullContentDigest === internal.fullContentDigest &&
          next.fullRowCount === internal.fullRowCount &&
          next.snapshotKey === internal.snapshotKey
        : next.targetTurnId === internal.targetTurnId &&
          next.targetSegmentId === internal.targetSegmentId &&
          next.cutRowUuid === internal.cutRowUuid &&
          next.cutRowLine === internal.cutRowLine &&
          next.cutRowEndOffset === internal.cutRowEndOffset &&
          next.prefixDigest === internal.prefixDigest &&
          next.prefixContentDigest === internal.prefixContentDigest &&
          next.prefixRowCount === internal.prefixRowCount);
    if (!samePlan) {
      await this.invalidateFork(sessionId);
      return { ok: false };
    }
    return { ok: true, internal: next };
  }

  async verifyForkFile(file: string, internal: ForkPlanInternal, newSessionId = ''): Promise<boolean> {
    let expected: ControlForkVerifyExpected;
    if (internal.mode === 'last-completed-turn') {
      if (!internal.prefixContentDigest || typeof internal.prefixRowCount !== 'number') return false;
      expected = {
        mode: 'last-completed-turn',
        prefixContentDigest: internal.prefixContentDigest,
        prefixRowCount: internal.prefixRowCount,
      };
    } else if (internal.mode === 'full') {
      if (!internal.fullContentDigest || typeof internal.fullRowCount !== 'number') return false;
      expected = {
        mode: 'full',
        fullContentDigest: internal.fullContentDigest,
        fullRowCount: internal.fullRowCount,
      };
    } else {
      return false;
    }
    try {
      const result: ControlForkVerifyResult = await (this.deps.forkVerify ?? defaultForkVerify)({
        sessionId: newSessionId,
        file,
        backend: internal.backend ?? 'claude-code',
        expected,
      });
      return result.ok === true;
    } catch {
      return false;
    }
  }

  /* ----------------------------- job snapshots ----------------------------- */

  private recordClaudeUnavailable(reason: string): void {
    const now = this.now();
    for (const [sessionId, entry] of this.entries) {
      if (this.backendOf(sessionId) === 'codex') continue;
      if (!entry.unknown || entry.unknown.kind !== 'claude') {
        entry.unknown = { reason, since: now, kind: 'claude' };
      } else {
        entry.unknown.reason = reason;
      }
      if (entry.occupancy) this.scheduleUnknownTimer(sessionId, entry);
    }
  }

  markJobsUnavailable(reason: string): void {
    const now = this.now();
    this.jobsUnavailable = { reason, since: now };
    this.recordClaudeUnavailable(`jobs: ${reason}`);
  }

  async onJobsSnapshot(result: BackgroundJobScan): Promise<void> {
    if (!result.ok) {
      this.markJobsUnavailable(result.reason);
      return;
    }
    const wasUnavailable = this.jobsUnavailable !== null;
    this.jobsUnavailable = null;
    const previous = this.lastJobs;
    this.lastJobs = result.jobs;
    const affected = new Set<string>();
    const previousBy = new Map<string, JobSnapshot>();
    const nextBy = new Map<string, JobSnapshot>();
    for (const job of previous ?? []) previousBy.set(job.shortId, job);
    for (const job of result.jobs) nextBy.set(job.shortId, job);
    const shortIds = new Set([...previousBy.keys(), ...nextBy.keys()]);
    const signature = (job: JobSnapshot | undefined): string =>
      job
        ? `${job.sessionId}:${job.stateClass}:${job.phase ?? '-'}:${job.action ?? '-'}:${job.blocked ? 1 : 0}:${job.unreadable ? 1 : 0}`
        : '';
    for (const shortId of shortIds) {
      const before = previousBy.get(shortId);
      const after = nextBy.get(shortId);
      if (before && after && signature(before) === signature(after)) continue;
      if (before) affected.add(before.sessionId);
      if (after) affected.add(after.sessionId);
    }
    if (wasUnavailable) {
      for (const [sessionId, entry] of this.entries) {
        if (this.backendOf(sessionId) !== 'claude-code') continue;
        if (entry.unknown?.kind === 'claude') affected.add(sessionId);
      }
    }
    for (const sessionId of affected) {
      await this.refresh(sessionId).catch(() => undefined);
    }
  }

  /* ----------------------------- pulse invalidation ----------------------------- */

  invalidatePulse(sessionId: string): void {
    const entry = this.entries.get(sessionId);
    if (!entry) return;
    entry.pulse = null;
    entry.pulseLive = null;
    entry.tailCache.clear();
    this.clearTailTimer(entry);
  }

  onTranscriptChanged(sessionId: string): void {
    const entry = this.entries.get(sessionId);
    if (!entry) return;
    this.invalidatePulse(sessionId);
    const backend = this.backendOf(sessionId);
    if (backend === null) return;
    if (backend === 'codex') {
      if (entry.occupancy) this.scheduleForkDebounced(sessionId);
      return;
    }
    const registry = this.registryState();
    const row = registry.ok ? registry.rows.get(sessionId) : undefined;
    const pulseDependent =
      entry.unknown?.kind === 'claude' ||
      (entry.occupancy?.holder === 'external' && entry.occupancy.phase === 'background') ||
      (row?.alive === true && !row.busy && !waitCondition(row));
    if (pulseDependent) {
      void this.refreshOccupancy(sessionId)
        .then((guard) => {
          if (guard.status === 'held') this.scheduleForkDebounced(sessionId);
        })
        .catch(() => {});
    } else if (entry.occupancy) {
      this.scheduleForkDebounced(sessionId);
    }
  }

  /* ----------------------------- background actions ----------------------------- */

  private logControlAction(
    sessionId: string,
    action: BackgroundJobAction,
    actor: ControlActionActor | undefined,
    startedAt: number,
    outcome: 'ok' | 'rejected' | 'failed',
    details: {
      code?: ServerErrorCode;
      targets?: readonly JobSnapshot[];
      results?: readonly BackgroundActionJobResult[];
    } = {},
  ): void {
    try {
      const bindings: Record<string, unknown> = { sessionId };
      if (actor?.deviceId) bindings.deviceId = actor.deviceId;
      if (actor?.clientId) bindings.clientId = actor.clientId;
      const data: Record<string, unknown> = {
        action,
        outcome,
        durationMs: Date.now() - startedAt,
      };
      if (details.code) data.code = details.code;
      if (details.targets) {
        data.shortIds = details.targets.map((target) => target.shortId);
        data.results = (details.results ?? []).map((entry) => ({
          shortId: entry.shortId,
          ok: entry.ok,
          ...(entry.code ? { code: entry.code } : {}),
          ...(entry.command ? { command: entry.command } : {}),
          ...(entry.exitCode !== undefined ? { exitCode: entry.exitCode } : {}),
          ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
        }));
      }
      const log = this.log.child(bindings);
      if (outcome === 'ok') log.info('session_control_action', data);
      else log.warn('session_control_action', data);
    } catch {
      /* logging must never fail a control action */
    }
  }

  async controlAction(
    sessionId: string,
    action: BackgroundJobAction,
    expectedRevision: string,
    actor?: ControlActionActor,
  ): Promise<{ ok: true; control: SessionControl | null } | { ok: false; code: ServerErrorCode }> {
    const startedAt = Date.now();
    const reject = (code: ServerErrorCode): { ok: false; code: ServerErrorCode } => {
      this.logControlAction(sessionId, action, actor, startedAt, 'rejected', { code });
      return { ok: false, code };
    };
    const guard = await this.refreshOccupancy(sessionId, { freshRegistry: true });
    if (guard.status === 'unknown') {
      this.logGuardDegraded(sessionId, this.backendOf(sessionId), 'rejected', guard.reason, 'fail-closed');
      return reject('session_state_unknown');
    }
    const control = this.current(sessionId);
    if (
      !control ||
      control.holder !== 'background' ||
      control.action !== action ||
      control.revision !== expectedRevision
    ) {
      return reject('session_job_state_changed');
    }
    if (action === 'release' && control.phase !== 'finished') {
      return reject('session_job_state_changed');
    }
    if (action === 'stop' && control.phase === 'finished') {
      return reject('session_job_state_changed');
    }
    const scan = await this.scanJobsAsync(sessionId);
    if (!scan.ok) return reject('session_state_unknown');
    const jobs = jobsForSession(scan.jobs, sessionId);
    const aggregate = aggregateBackgroundJobs(jobs);
    if (!aggregate) return reject('session_job_state_changed');
    const revision = backgroundRevision(aggregate, jobs);
    if (aggregate.action !== action || revision !== expectedRevision || control.revision !== revision) {
      return reject('session_job_state_changed');
    }
    // A `done` job with active background tasks is phase `running`, so it is a
    // stop target (the CLI action removes that exited job with `rm`); only
    // `finished` jobs (done, no active tasks) can be released.
    const targets =
      action === 'stop'
        ? aggregate.jobs.filter((job) => job.phase === 'running' || job.phase === 'blocked')
        : aggregate.jobs.filter((job) => job.phase === 'finished');
    if (targets.length === 0) return reject('session_job_state_changed');
    const targetSignature = jobSnapshotKey(targets);
    const recheck = await this.scanJobsAsync(sessionId);
    if (!recheck.ok) return reject('session_state_unknown');
    const recheckJobs = jobsForSession(recheck.jobs, sessionId);
    const recheckAggregate = aggregateBackgroundJobs(recheckJobs);
    if (!recheckAggregate || backgroundRevision(recheckAggregate, recheckJobs) !== expectedRevision) {
      return reject('session_job_state_changed');
    }
    const recheckTargets =
      action === 'stop'
        ? recheckAggregate.jobs.filter((job) => job.phase === 'running' || job.phase === 'blocked')
        : recheckAggregate.jobs.filter((job) => job.phase === 'finished');
    if (jobSnapshotKey(recheckTargets) !== targetSignature) {
      return reject('session_job_state_changed');
    }
    const actionRunner =
      this.deps.jobAction ??
      ((act: BackgroundJobAction, targetJobs: readonly JobSnapshot[]) => runBackgroundJobAction(act, targetJobs));
    let result: { ok: boolean; code?: BackgroundActionFailure; results: BackgroundActionJobResult[] };
    try {
      result = await actionRunner(action, targets);
    } catch (error) {
      this.logControlAction(sessionId, action, actor, startedAt, 'failed', {
        code: 'session_background_action_failed',
        targets,
      });
      throw error;
    }
    // The CLI action just changed job state; bypass the shared registry cache
    // so a pre-action busy daemon row cannot briefly reappear as external.
    await this.refreshOccupancy(sessionId, { freshRegistry: true }).catch(() => undefined);
    const currentEntry = this.entries.get(sessionId);
    if (currentEntry?.occupancy) {
      await this.refreshFork(sessionId).catch(() => undefined);
    }
    if (!result.ok) {
      const code = result.code ?? 'session_background_action_failed';
      this.logControlAction(sessionId, action, actor, startedAt, 'failed', {
        code,
        targets,
        results: result.results,
      });
      return { ok: false, code };
    }
    this.logControlAction(sessionId, action, actor, startedAt, 'ok', { targets, results: result.results });
    return { ok: true, control: this.current(sessionId) };
  }
}
