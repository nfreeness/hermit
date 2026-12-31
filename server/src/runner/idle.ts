import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseOutboxAck } from './applier.js';
import { readOutbox, type OutboxStorage } from './outbox.js';
import { OUTBOX_ACK_FILE_NAME, OUTBOX_FILE_NAME, OUTBOX_META_FILE_NAME, RUNNER_DIR_NAME } from './paths.js';

/**
 * Runner idle / exit criteria (architecture §3.8).
 *
 * Pure decision surface: callers gather the domain counts and get both the
 * strict idle verdict and the "may exit but must preserve the generation
 * directory" verdict for unacked critical outbox events. P1 only observes;
 * P2c wires the actual idle-exit path.
 */
export interface RunnerIdleInput {
  /** Open runs, including runs paused for a wake-up turn and native goal loops. */
  activeRuns: number;
  /** What a live run reported as running (background shells, agents, monitors). */
  backgroundTasks: number;
  /** Unfinished Monitor expiry obligations (live Monitor tasks). */
  monitorObligations: number;
  /** Pending approval, question and plan-confirmation cards. */
  pendingCards: number;
  /** Unconsumed queued messages; a non-empty queue is never idle. */
  queuedMessages: number;
  /** Live terminals, including reconnect grace windows. */
  terminals: number;
  /** In-flight transcript export streams. */
  activeExports: number;
  /** In-flight run resync streams. */
  activeResyncs: number;
  /** Unfinished device revocation todos. */
  revokePending: number;
  /** Critical outbox events that the API has not acked yet. */
  unackedCriticalOutbox: number;
}

export type RunnerIdleReasonCode =
  | 'active_runs'
  | 'background_tasks'
  | 'monitor_obligations'
  | 'pending_cards'
  | 'queued_messages'
  | 'terminals'
  | 'active_exports'
  | 'active_resyncs'
  | 'revoke_pending'
  | 'unacked_critical_outbox';

export interface RunnerIdleReason {
  code: RunnerIdleReasonCode;
  count: number;
}

export interface RunnerIdleDecision {
  /** Every §3.8 condition is met, including acked critical outbox events. */
  canExitIdle: boolean;
  /**
   * Only unacked critical outbox events remain: the runner may exit after the
   * bounded wait but must keep its generation directory until the API replays
   * and acks (`outbox.jsonl`, `outbox.meta.json`, `session-runtime.json`,
   * `task-inventory/`).
   */
  canExitWithUnackedOutbox: boolean;
  /** Either clean idle or the preserve-on-exit case. */
  canExit: boolean;
  /** Safe to retire/GC the generation directory (other GC conditions separate). */
  canGc: boolean;
  /** Unmet criteria in the fixed order above; empty when strictly idle. */
  reasons: RunnerIdleReason[];
}

const CRITERIA: readonly RunnerIdleReasonCode[] = [
  'active_runs',
  'background_tasks',
  'monitor_obligations',
  'pending_cards',
  'queued_messages',
  'terminals',
  'active_exports',
  'active_resyncs',
  'revoke_pending',
  'unacked_critical_outbox',
];

function count(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

export function evaluateRunnerIdle(input: RunnerIdleInput): RunnerIdleDecision {
  const counts: Record<RunnerIdleReasonCode, number> = {
    active_runs: count(input.activeRuns),
    background_tasks: count(input.backgroundTasks),
    monitor_obligations: count(input.monitorObligations),
    pending_cards: count(input.pendingCards),
    queued_messages: count(input.queuedMessages),
    terminals: count(input.terminals),
    active_exports: count(input.activeExports),
    active_resyncs: count(input.activeResyncs),
    revoke_pending: count(input.revokePending),
    unacked_critical_outbox: count(input.unackedCriticalOutbox),
  };
  const reasons: RunnerIdleReason[] = [];
  for (const code of CRITERIA) {
    if (counts[code] > 0) reasons.push({ code, count: counts[code] });
  }
  const otherBlockers = reasons.filter((reason) => reason.code !== 'unacked_critical_outbox');
  const canExitWithUnackedOutbox = otherBlockers.length === 0 && counts.unacked_critical_outbox > 0;
  const canExitIdle = reasons.length === 0;
  return {
    canExitIdle,
    canExitWithUnackedOutbox,
    canExit: canExitIdle || canExitWithUnackedOutbox,
    canGc: canExitIdle,
    reasons,
  };
}

/**
 * Tracks in-flight HTTP export streams so the idle decision can see them.
 * Uses explicit reference counting instead of timers or request events so a
 * test can enter/leave directly.
 */
export class ExportActivity {
  private active = 0;

  enter(): () => void {
    this.active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active = Math.max(0, this.active - 1);
    };
  }

  count(): number {
    return this.active;
  }
}

/** Read `runtime/revoke-pending.json`; missing means no pending todo. */
export async function readRevokePendingCount(stateDir: string): Promise<number> {
  const file = path.join(stateDir, 'runtime', 'revoke-pending.json');
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    return 0;
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (Array.isArray(parsed)) return parsed.length;
    if (!parsed || typeof parsed !== 'object') return 1;
    const record = parsed as Record<string, unknown>;
    for (const key of ['pending', 'items', 'revocations']) {
      const list = record[key];
      if (Array.isArray(list)) return list.length;
    }
    if (typeof record.revocationId === 'string' || typeof record.deviceId === 'string') return 1;
    const keys = Object.keys(record).filter((key) => key !== 'version');
    return keys.length;
  } catch {
    // An unreadable todo file cannot prove the todo is settled.
    return 1;
  }
}

/**
 * Count critical outbox events in `runner/<gen>/outbox.jsonl` whose seq is
 * above the API ack's `appliedCriticalSeq`. `pendingCritical` adds events
 * still buffered in memory by the live Runner (unflushed after an append
 * failure) so the live process does not see zero before they land on disk.
 */
export async function countUnackedCriticalOutbox(options: {
  stateDir: string;
  generation: number;
  pendingCritical?: number;
}): Promise<number> {
  const genDir = path.join(options.stateDir, RUNNER_DIR_NAME, String(options.generation));
  const outboxFile = path.join(genDir, OUTBOX_FILE_NAME);
  const metaFile = path.join(genDir, OUTBOX_META_FILE_NAME);
  const ackFile = path.join(options.stateDir, OUTBOX_ACK_FILE_NAME);
  const [outboxText, metaText, ackText] = await Promise.all([
    readFile(outboxFile, 'utf8').catch(() => null),
    readFile(metaFile, 'utf8').catch(() => null),
    readFile(ackFile, 'utf8').catch(() => null),
  ]);
  if (outboxText === null) return count(options.pendingCritical ?? 0);
  const storage: OutboxStorage = {
    read: (file) => (file === outboxFile ? outboxText : file === metaFile ? metaText : null),
    appendLine: () => {},
    writeAtomic: () => {},
  };
  const ack = ackText ? parseOutboxAck(ackText) : { v: 1 as const, generations: {} };
  const entry = ack.generations[String(options.generation)];
  const appliedSeq = entry?.appliedSeq ?? 0;
  const appliedCritical = entry?.appliedCriticalSeq ?? 0;
  const result = readOutbox({
    outboxFile,
    metaFile,
    generation: options.generation,
    appliedSeq,
    storage,
  });
  let unacked = 0;
  for (const event of result.events) {
    if (event.critical && event.seq > appliedCritical) unacked += 1;
  }
  return unacked + count(options.pendingCritical ?? 0);
}
