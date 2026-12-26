import type { AgentBackend, ImageRef, Item, RunSnapshot, SessionSummary } from '@hermit/protocol';
import { sessionReferencePlainText } from '@hermit/protocol/session-reference';

const TITLE_MAX = 60;

/**
 * Bounded positive evidence for a draft whose origin record is unavailable:
 * candidates must be in the same project and backend, within this window of
 * the send time, and at most this many are ever inspected.
 */
export const DRAFT_EVIDENCE_BEFORE_MS = 10_000;
export const DRAFT_EVIDENCE_AFTER_MS = 5 * 60_000;
export const DRAFT_EVIDENCE_MAX_CANDIDATES = 5;
/** Retry delays while a list rebuild is partial (`indexBuilding`). */
export const DRAFT_RECONCILE_RETRY_DELAYS_MS: readonly number[] = [200, 400, 800];

/**
 * The local ownership record for a new-conversation send that has not been
 * promoted to a real session yet. It lives only in the window that sent it:
 * other windows see the run and the sidebar through the server.
 */
export interface DraftOwner {
  runId: string;
  cwd: string;
  backend: AgentBackend;
  /** The prompt the user actually sent (text and images, after command rules). */
  sentText: string;
  sentImages: readonly ImageRef[];
  /** The first user item id the run was sent with, for positive evidence. */
  itemId?: string;
  /** Whether the send produces a user transcript row with `itemId`. */
  expectsUserRow: boolean;
  /** Server clock at send; used to bound evidence candidates. */
  sentAt: number;
  /** Sessions this window already knew, so a list match cannot pick one of them. */
  knownSessionIds: readonly string[];
}

/**
 * Same cleaning and truncation as the server's session title summary, so a
 * promoted session's sidebar title agrees with the provisional header.
 */
export function summarizeDraftTitle(text: string): string {
  const cleaned = sessionReferencePlainText(text)
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const characters = Array.from(cleaned);
  if (characters.length <= TITLE_MAX) return cleaned;
  return `${characters.slice(0, TITLE_MAX).join('').trimEnd()}…`;
}

export interface DraftRestoreInput {
  owned: boolean;
  sentText: string;
  sentImageCount: number;
  currentText: string;
  currentImageCount: number;
}

export interface DraftRestoreDecision {
  restoreText: boolean;
  restoreImages: boolean;
}

/**
 * Whether a failed draft run may put its prompt back. A newer draft wins, a
 * compact turn already restored its images, and `/goal clear` is a control
 * rather than a message to restore.
 */
export function draftRestoreDecision(input: DraftRestoreInput): DraftRestoreDecision {
  const none = { restoreText: false, restoreImages: false };
  if (!input.owned) return none;
  if (input.currentText.trim().length > 0) return none;
  if (input.sentText.trim() === '/goal clear') return none;
  if (input.currentImageCount > 0 && input.sentImageCount > 0) return none;
  return {
    restoreText: input.sentText.length > 0,
    restoreImages: input.sentImageCount > 0 && input.currentImageCount === 0,
  };
}

export type DraftRollbackReason = 'rejected' | 'turn_end_error' | 'aborted' | 'connection_lost' | 'user_restore';

export type DraftSnapshotDecision =
  | { kind: 'promote'; sessionId: string }
  | { kind: 'wait' }
  | { kind: 'rollback'; reason: Exclude<DraftRollbackReason, 'rejected' | 'user_restore'>; error?: string }
  | { kind: 'missing' };

/**
 * Classify an authoritative run snapshot for an owned draft. An idle run with
 * no session is over (failed, aborted, or lost); only a live run keeps the
 * optimistic view waiting. A missing run is not judged here because a
 * completed run is evicted after the snapshot TTL and needs list
 * reconciliation.
 */
export function classifyDraftSnapshot(snapshot: RunSnapshot | undefined): DraftSnapshotDecision {
  if (!snapshot) return { kind: 'missing' };
  if (typeof snapshot.sessionId === 'string' && snapshot.sessionId.trim().length > 0) {
    return { kind: 'promote', sessionId: snapshot.sessionId };
  }
  if (snapshot.status !== 'idle') return { kind: 'wait' };
  if (snapshot.error) return { kind: 'rollback', reason: 'turn_end_error', error: snapshot.error };
  if (snapshot.aborted === true) return { kind: 'rollback', reason: 'aborted' };
  return { kind: 'rollback', reason: 'connection_lost' };
}

/** The sessions whose persisted origin is exactly this draft's run. */
export function draftOriginMatches(sessions: readonly SessionSummary[], runId: string): SessionSummary[] {
  if (!runId) return [];
  return sessions.filter((session) => session.originRunId === runId);
}

export interface DraftEvidenceCandidates {
  candidates: SessionSummary[];
  total: number;
  incomplete: boolean;
}

/**
 * Bounded candidates that can carry this draft's own user row when the
 * server has no origin record: same project and normalized backend, not a
 * session this window already knew, created around the send, closest first.
 */
export function draftEvidenceCandidates(
  sessions: readonly SessionSummary[],
  draft: DraftOwner,
): DraftEvidenceCandidates {
  const known = new Set(draft.knownSessionIds);
  const eligible: Array<{ session: SessionSummary; distance: number }> = [];
  for (const session of sessions) {
    if (known.has(session.id)) continue;
    if (session.projectPath !== draft.cwd) continue;
    if ((session.backend ?? 'claude-code') !== draft.backend) continue;
    if (!session.createdAt) continue;
    const createdAt = Date.parse(session.createdAt);
    if (!Number.isFinite(createdAt)) continue;
    if (createdAt < draft.sentAt - DRAFT_EVIDENCE_BEFORE_MS) continue;
    if (createdAt > draft.sentAt + DRAFT_EVIDENCE_AFTER_MS) continue;
    eligible.push({ session, distance: Math.abs(createdAt - draft.sentAt) });
  }
  eligible.sort((a, b) => a.distance - b.distance || a.session.id.localeCompare(b.session.id));
  const total = eligible.length;
  const candidates = eligible.slice(0, DRAFT_EVIDENCE_MAX_CANDIDATES).map((entry) => entry.session);
  return { candidates, total, incomplete: total > candidates.length };
}

export type DraftUnconfirmedReason =
  | 'partial_timeout'
  | 'list_failed'
  | 'multiple_origins'
  | 'multiple_items'
  | 'legacy_no_evidence'
  | 'no_provable_item'
  | 'detail_failed'
  | 'evidence_incomplete';

export type ReconcileDraftOutcome =
  | { kind: 'promoted'; sessionId: string }
  | { kind: 'rollback'; reason: 'connection_lost' }
  | { kind: 'unconfirmed'; reason: DraftUnconfirmedReason; code?: string }
  | { kind: 'discarded' };

export interface DraftListResult {
  sessions: readonly SessionSummary[];
  indexBuilding: boolean;
}

export interface ReconcileDraftDeps {
  draft: DraftOwner;
  revision?: number;
  supportsOriginRun: boolean;
  refreshList: (request: { revision?: number; fresh: true }) => Promise<DraftListResult | null>;
  readDetail: (sessionId: string, signal?: AbortSignal) => Promise<readonly Item[]>;
  isCurrent: () => boolean;
  sleep: (ms: number) => Promise<void>;
  signal?: AbortSignal;
  retryDelaysMs?: readonly number[];
}

function detailFailureCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' && code.length > 0) return code;
  const status = (error as { status?: unknown }).status;
  if (typeof status === 'number' && Number.isFinite(status)) return `http_${status}`;
  return undefined;
}

/**
 * Reconcile a draft whose run disappeared from `hello`: promote when the
 * server's persisted origin names exactly one session; otherwise, on a fresh
 * complete list, decide from bounded `itemId` evidence. A new server only
 * rolls back a provable draft when every candidate read succeeded and no row
 * matched; an old server never rolls back automatically.
 */
export async function reconcileDraftRun(deps: ReconcileDraftDeps): Promise<ReconcileDraftOutcome> {
  const { draft, supportsOriginRun } = deps;
  const retryDelays = deps.retryDelaysMs ?? DRAFT_RECONCILE_RETRY_DELAYS_MS;
  const request = (): { revision?: number; fresh: true } =>
    deps.revision !== undefined ? { revision: deps.revision, fresh: true } : { fresh: true };
  let attempt = 0;

  const retryAfterPartial = async (): Promise<'retry' | 'timeout' | 'discarded'> => {
    if (attempt >= retryDelays.length) return 'timeout';
    const delay = retryDelays[attempt] ?? 0;
    attempt += 1;
    if (delay > 0) {
      await deps.sleep(delay);
      if (!deps.isCurrent()) return 'discarded';
    }
    return 'retry';
  };

  for (;;) {
    if (!deps.isCurrent()) return { kind: 'discarded' };
    let list: DraftListResult | null = null;
    try {
      list = await deps.refreshList(request());
    } catch {
      list = null;
    }
    if (!deps.isCurrent()) return { kind: 'discarded' };
    if (list === null) return { kind: 'unconfirmed', reason: 'list_failed' };

    const sessions = list.sessions ?? [];
    const originMatches = draftOriginMatches(sessions, draft.runId);
    if (originMatches.length === 1) return { kind: 'promoted', sessionId: originMatches[0]!.id };
    if (originMatches.length > 1) return { kind: 'unconfirmed', reason: 'multiple_origins' };

    const partial = list.indexBuilding;
    if (supportsOriginRun && partial) {
      const decision = await retryAfterPartial();
      if (decision === 'discarded') return { kind: 'discarded' };
      if (decision === 'retry') continue;
      return { kind: 'unconfirmed', reason: 'partial_timeout' };
    }

    const itemId = draft.itemId?.trim() ?? '';
    const provable = draft.expectsUserRow && itemId.length > 0;
    if (!provable) {
      if (supportsOriginRun) return { kind: 'unconfirmed', reason: 'no_provable_item' };
      if (!partial) return { kind: 'unconfirmed', reason: 'legacy_no_evidence' };
      const decision = await retryAfterPartial();
      if (decision === 'discarded') return { kind: 'discarded' };
      if (decision === 'retry') continue;
      return { kind: 'unconfirmed', reason: 'partial_timeout' };
    }

    const evidence = draftEvidenceCandidates(sessions, draft);
    if (evidence.incomplete) return { kind: 'unconfirmed', reason: 'evidence_incomplete' };

    const hits: string[] = [];
    for (const candidate of evidence.candidates) {
      let items: readonly Item[];
      try {
        items = await deps.readDetail(candidate.id, deps.signal);
      } catch (error) {
        if (!deps.isCurrent()) return { kind: 'discarded' };
        const code = detailFailureCode(error);
        return code
          ? { kind: 'unconfirmed', reason: 'detail_failed', code }
          : { kind: 'unconfirmed', reason: 'detail_failed' };
      }
      if (!deps.isCurrent()) return { kind: 'discarded' };
      if (items.some((item) => item.kind === 'user' && item.id === itemId)) hits.push(candidate.id);
    }
    if (hits.length === 1) return { kind: 'promoted', sessionId: hits[0]! };
    if (hits.length > 1) return { kind: 'unconfirmed', reason: 'multiple_items' };

    if (!supportsOriginRun) {
      if (!partial) return { kind: 'unconfirmed', reason: 'legacy_no_evidence' };
      const decision = await retryAfterPartial();
      if (decision === 'discarded') return { kind: 'discarded' };
      if (decision === 'retry') continue;
      return { kind: 'unconfirmed', reason: 'partial_timeout' };
    }
    return { kind: 'rollback', reason: 'connection_lost' };
  }
}
