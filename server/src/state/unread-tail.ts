/**
 * Tail-gated unread exposure.
 *
 * When a turn ends while tail-capable watchers are connected, the mark waits
 * for the tail projection to become ready (or the bounded no-tail deadline)
 * and is delivered after the tail/skip frame on the same connection. Without
 * watchers the existing immediate unread semantics are preserved.
 */
import type { ContentOrder, Order } from '@hermit/protocol';
import { compareOrder } from '@hermit/protocol';
import {
  allSessionStates,
  backfillUnreadPendingTurn,
  cancelUnreadPending,
  clearRewoundUnread,
  clearUnreadIfMatches,
  getSessionState,
  markUnreadPending,
  refreshUnreadOrder,
  setUnread,
  settleUnreadPending,
} from './app-state.js';
import {
  captureSessionContentOrder,
  isTailListable,
  loadModelTail,
  modelTailVersion,
  readModelTail,
  setTailSettledListener,
  tailSettledInfoFor,
  type TailSettledInfo,
} from '../read-model/index.js';
import { getDetailVersions } from '../transcript/detail-version.js';
import { TAIL_READY_DEADLINE_MS, tailTargetPresence } from '../transcript/tail-projection.js';

export interface UnreadTailDeps {
  hasTailWatchers(sessionId: string): boolean;
  /** True when a visible connection already received a frame covering the target version. */
  hasCoveredViewer(sessionId: string, targetOrder: ContentOrder): boolean;
  deliverExposure(sessionId: string, options: { releaseOrder: Order; forceSkip?: boolean }): Promise<void>;
  notifyChanged(sessionId: string): void;
}

let deps: UnreadTailDeps | null = null;
const timers = new Map<string, { epoch: string; timer: NodeJS.Timeout }>();
const settling = new Set<string>();

export function initUnreadTail(next: UnreadTailDeps): void {
  deps = next;
  setTailSettledListener((id, info) => {
    void onTailSettled(id, info);
  });
}

function clearTimer(sessionId: string, epoch?: string): void {
  const entry = timers.get(sessionId);
  if (!entry) return;
  if (epoch && entry.epoch !== epoch) return;
  clearTimeout(entry.timer);
  timers.delete(sessionId);
}

function scheduleDeadline(sessionId: string, epoch: string): void {
  clearTimer(sessionId);
  const timer = setTimeout(() => {
    const current = timers.get(sessionId);
    if (current?.epoch === epoch) timers.delete(sessionId);
    void settleNoTail(sessionId, epoch);
  }, TAIL_READY_DEADLINE_MS);
  timer.unref?.();
  timers.set(sessionId, { epoch, timer });
}

function orderSatisfies(actual: ContentOrder, target: ContentOrder): boolean {
  const cmp = compareOrder(actual, target);
  if (cmp === null) {
    // A restarted clock epoch invalidates old content orders; the current
    // version is authoritative.
    return true;
  }
  return cmp >= 0;
}

/**
 * Called when a turn finishes. Callers have already applied the existing
 * aborted/visible/archived suppression checks.
 */
export async function noteTurnEndUnread(sessionId: string, options: { turnId?: string } = {}): Promise<void> {
  if (!deps) return;
  const state = getSessionState(sessionId);
  if (state.archivedAt) return;
  if (state.unreadAt && !state.unreadPending) return;
  const order = captureSessionContentOrder(sessionId) ?? getDetailVersions().nextStateOrder();
  if (!deps.hasTailWatchers(sessionId)) {
    await setUnread(sessionId, true, {
      contentOrder: order,
      turnId: options.turnId ?? null,
      unreadEpoch: order.epoch,
    });
    clearTimer(sessionId);
    return;
  }
  const next = await markUnreadPending(sessionId, {
    targetContentOrder: order,
    ...(options.turnId ? { targetTurnId: options.turnId } : {}),
  });
  const pending = next.unreadPending;
  if (!pending) return;
  scheduleDeadline(sessionId, pending.epoch);
  void tryFastSettle(sessionId, pending.epoch);
}

async function tryFastSettle(sessionId: string, epoch: string): Promise<void> {
  const state = getSessionState(sessionId);
  const pending = state.unreadPending;
  if (!pending || pending.epoch !== epoch) return;
  const view = readModelTail(sessionId) ?? (await loadModelTail(sessionId));
  if (!view) return;
  const current = getSessionState(sessionId).unreadPending;
  if (!current || current.epoch !== epoch) return;
  if (!orderSatisfies(view.contentOrder, current.targetContentOrder)) return;
  await settleTailReady(sessionId, epoch, view.contentOrder, view.tail.lastTurnId);
}

/**
 * Cancel the pending unread while a visible window is reading the session,
 * matched by pending epoch so a replaced pending survives. Cancelling only a
 * pending exposes nothing and needs no broadcast. When a concurrent settle
 * wins the CAS and exposes the mark we tried to cancel, clear only that new
 * mark; an unread that already existed (a manual "mark unread") is never
 * touched here.
 */
async function cancelPendingForViewer(sessionId: string, epoch?: string): Promise<boolean> {
  if (!deps) return false;
  const before = getSessionState(sessionId);
  const pending = before.unreadPending;
  if (!pending || (epoch !== undefined && pending.epoch !== epoch)) return false;
  if (!deps.hasCoveredViewer(sessionId, pending.targetContentOrder)) return false;
  clearTimer(sessionId, pending.epoch);
  const cancelled = await cancelUnreadPending(sessionId, { epoch: pending.epoch });
  if (cancelled) return false;
  const after = getSessionState(sessionId);
  if (after.unreadAt && after.unreadAt !== before.unreadAt) {
    return clearUnreadIfMatches(sessionId, after.unreadAt);
  }
  return false;
}

/**
 * A tail frame, current ack or skip covering the pending target was delivered
 * to a visible viewer. Cancelling only a pending exposes nothing, so no list
 * update is broadcast.
 */
export async function noteSessionTailDelivered(sessionId: string): Promise<boolean> {
  if (!deps) return false;
  const pending = getSessionState(sessionId).unreadPending;
  if (!pending) return false;
  if (!deps.hasCoveredViewer(sessionId, pending.targetContentOrder)) return false;
  return cancelPendingForViewer(sessionId, pending.epoch);
}

async function settleTailReady(
  sessionId: string,
  epoch: string,
  contentOrder: ContentOrder,
  turnId?: string,
): Promise<void> {
  if (!deps) return;
  const guardKey = `${sessionId}\u0000${epoch}`;
  if (settling.has(guardKey)) return;
  settling.add(guardKey);
  try {
    const pending = getSessionState(sessionId).unreadPending;
    if (!pending || pending.epoch !== epoch) return;
    if (!orderSatisfies(contentOrder, pending.targetContentOrder)) return;
    clearTimer(sessionId, epoch);
    if (deps.hasCoveredViewer(sessionId, pending.targetContentOrder)) {
      if (await cancelPendingForViewer(sessionId, epoch)) deps.notifyChanged(sessionId);
      return;
    }
    await deps.deliverExposure(sessionId, { releaseOrder: contentOrder });
    const afterDeliver = getSessionState(sessionId).unreadPending;
    if (!afterDeliver || afterDeliver.epoch !== epoch) return;
    if (deps.hasCoveredViewer(sessionId, afterDeliver.targetContentOrder)) {
      if (await cancelPendingForViewer(sessionId, epoch)) deps.notifyChanged(sessionId);
      return;
    }
    const settled = await settleUnreadPending(
      sessionId,
      { epoch, targetTurnId: afterDeliver.targetTurnId ?? null },
      { contentOrder, turnId: afterDeliver.targetTurnId ?? turnId ?? null },
    );
    if (settled) deps.notifyChanged(sessionId);
  } finally {
    settling.delete(guardKey);
  }
}

function currentReleaseOrder(sessionId: string): Order {
  return (
    modelTailVersion(sessionId)?.contentOrder ??
    captureSessionContentOrder(sessionId) ??
    getDetailVersions().nextStateOrder()
  );
}

async function settleNoTail(sessionId: string, epoch: string): Promise<void> {
  if (!deps) return;
  const pending = getSessionState(sessionId).unreadPending;
  if (!pending || pending.epoch !== epoch) return;
  clearTimer(sessionId, epoch);
  if (deps.hasCoveredViewer(sessionId, pending.targetContentOrder)) {
    if (await cancelPendingForViewer(sessionId, epoch)) deps.notifyChanged(sessionId);
    return;
  }
  const releaseOrder = currentReleaseOrder(sessionId);
  await deps.deliverExposure(sessionId, { releaseOrder, forceSkip: true });
  const afterDeliver = getSessionState(sessionId).unreadPending;
  if (!afterDeliver || afterDeliver.epoch !== epoch) return;
  if (deps.hasCoveredViewer(sessionId, afterDeliver.targetContentOrder)) {
    if (await cancelPendingForViewer(sessionId, epoch)) deps.notifyChanged(sessionId);
    return;
  }
  const settled = await settleUnreadPending(
    sessionId,
    { epoch, targetTurnId: afterDeliver.targetTurnId ?? null },
    { contentOrder: releaseOrder, turnId: afterDeliver.targetTurnId ?? null },
  );
  if (settled) deps.notifyChanged(sessionId);
}

async function onTailSettled(sessionId: string, info: TailSettledInfo): Promise<void> {
  if (!deps) return;
  const state = getSessionState(sessionId);
  const pending = state.unreadPending;
  if (!pending) {
    // An exposed unread whose target turn was removed by a branch reset/rewind
    // is cleared on the first complete parse that proves absence.
    if (info.ok && state.unreadAt && state.unreadTurnId) {
      if (tailTargetPresence(info, state.unreadTurnId) === 'absent') {
        const cleared = await clearRewoundUnread(sessionId);
        if (cleared) deps.notifyChanged(sessionId);
        return;
      }
    }
    if (info.ok && state.unreadAt) {
      const current = state.unreadContentOrder;
      const cmp = current ? compareOrder(current, info.contentOrder) : null;
      if (!current || cmp === null || cmp < 0) {
        const refreshed = await refreshUnreadOrder(sessionId, info.contentOrder, state.unreadTurnId ?? undefined);
        if (refreshed) deps.notifyChanged(sessionId);
      }
    }
    return;
  }
  if (!info.ok) {
    void settleNoTail(sessionId, pending.epoch);
    return;
  }
  let turnId = pending.targetTurnId;
  if (!turnId && info.lastTurnId) {
    const filled = await backfillUnreadPendingTurn(sessionId, pending.epoch, info.lastTurnId);
    if (filled) turnId = info.lastTurnId;
  }
  const latest = getSessionState(sessionId).unreadPending;
  if (!latest || latest.epoch !== pending.epoch) return;
  const presence = tailTargetPresence(info, turnId);
  if (presence === 'unknown') return;
  if (presence === 'absent') {
    // Rewind removed the pending target from the active branch.
    clearTimer(sessionId, pending.epoch);
    const cancelled = await cancelUnreadPending(sessionId, { epoch: pending.epoch });
    if (cancelled) deps.notifyChanged(sessionId);
    return;
  }
  await settleTailReady(sessionId, pending.epoch, info.contentOrder, info.lastTurnId);
}

/**
 * Last tail-capable watcher left while a pending existed: expose immediately.
 * Defer one microtask so a disconnecting client's visible record is removed
 * before `settleNoTail` checks whether anyone is still viewing.
 */
export function noteTailWatchersIdle(sessionId: string): void {
  queueMicrotask(() => {
    const pending = getSessionState(sessionId).unreadPending;
    if (!pending) return;
    void settleNoTail(sessionId, pending.epoch);
  });
}

export function noteUnreadCancelled(sessionId: string): void {
  clearTimer(sessionId);
}

/**
 * Startup reconciliation: cancel pending/unread for non-listable or archived
 * sessions, then refresh exposed orders to the current epoch's registered
 * content order (or a freshly allocated state order when none exists).
 */
export async function reconcileUnreadOnStartup(): Promise<void> {
  if (!deps) return;
  const changedIds: string[] = [];
  for (const [id, state] of Object.entries(allSessionStates())) {
    const hasUnread =
      state.unreadAt !== undefined ||
      state.unreadContentOrder !== undefined ||
      state.unreadTurnId !== undefined ||
      state.unreadEpoch !== undefined ||
      state.unreadPending !== undefined;
    if (!hasUnread) continue;
    if (state.archivedAt || !isTailListable(id)) {
      clearTimer(id);
      if (await clearRewoundUnread(id)) changedIds.push(id);
      continue;
    }
    const currentOrder = captureSessionContentOrder(id);
    if (state.unreadAt) {
      const target = currentOrder ?? getDetailVersions().nextStateOrder();
      const refreshed = await refreshUnreadOrder(id, target, state.unreadTurnId ?? undefined);
      if (refreshed) changedIds.push(id);
      continue;
    }
    if (state.unreadPending) {
      scheduleDeadline(id, state.unreadPending.epoch);
      const view = readModelTail(id);
      if (view) {
        await onTailSettled(id, tailSettledInfoFor(view.tail, view.metaVersion, view.contentOrder));
      }
    }
  }
  for (const id of changedIds) deps.notifyChanged(id);
}
