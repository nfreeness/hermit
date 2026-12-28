import { countText, tr } from './localeCore.js';

/**
 * Pure shell decisions for quitting, the tray server items and confirmation
 * copy. Electron's main process wires these to dialogs and app events; keeping
 * them here makes the quit/stop rules unit-testable without a window.
 */

export interface ActivityCounts {
  activeRuns: number;
  activeTasks: number;
  activeTerminals?: number;
}

export type TrayServerItem = 'restart' | 'stop' | 'start' | 'stopping';

export function hasActiveWork(counts: ActivityCounts | null | undefined): boolean {
  if (!counts) return false;
  return counts.activeRuns > 0 || counts.activeTasks > 0 || (counts.activeTerminals ?? 0) > 0;
}

export function normalizeCounts(counts: Partial<ActivityCounts> | null | undefined): Required<ActivityCounts> {
  return {
    activeRuns: counts?.activeRuns ?? 0,
    activeTasks: counts?.activeTasks ?? 0,
    activeTerminals: counts?.activeTerminals ?? 0,
  };
}

function countValues(counts: ActivityCounts | null | undefined): {
  sessions: string;
  tasks: string;
  terminals: string;
} {
  const normalized = normalizeCounts(counts);
  return {
    sessions: countText('sessions', normalized.activeRuns),
    tasks: countText('tasks', normalized.activeTasks),
    terminals: countText('terminals', normalized.activeTerminals),
  };
}

export function stopConfirmDetail(counts: ActivityCounts | null | undefined): string {
  const body = counts ? tr('dialog.stopServiceBody', countValues(counts)) : tr('dialog.stopServiceUnknownBody');
  return `${body}\n${tr('dialog.stopServiceDetail')}`;
}

export function restartConfirmDetail(counts: ActivityCounts | null | undefined): string {
  return tr('dialog.busyBody', countValues(counts));
}

export function devQuitConfirmDetail(counts: { activeRuns: number; activeTasks: number } | null | undefined): string {
  const sessions = countText('sessions', counts?.activeRuns ?? 0);
  const tasks = countText('tasks', counts?.activeTasks ?? 0);
  return tr('dialog.devQuitBody', { sessions, tasks });
}

/** The `before-quit` clean-exit and detach reason for a packaged shell exit. */
export function packagedQuitReason(updateQuitting: boolean): 'quit' | 'update' {
  return updateQuitting ? 'update' : 'quit';
}

/**
 * Which server actions the tray shows. Dev shells never expose stop: the
 * `pnpm dev` supervisor owns the service. A stopped service offers Start
 * instead of Restart/Stop so the only way up is the user's explicit click.
 */
export function trayServerItems(input: { dev: boolean; stopped: boolean; stopping: boolean }): TrayServerItem[] {
  if (input.dev) return ['restart'];
  if (input.stopped) return ['start'];
  return input.stopping ? ['restart', 'stopping'] : ['restart', 'stop'];
}

export function stoppedDialogChoice(response: number): 'start' | 'quit' {
  return response === 0 ? 'start' : 'quit';
}

export function stopFailureText(reason: string | undefined): string {
  switch (reason) {
    case 'busy':
      return tr('dialog.stopReasonBusy');
    case 'identity_mismatch':
    case 'unverifiable':
      return tr('dialog.stopReasonIdentity');
    case 'token_mismatch':
    case 'local_owner_required':
      return tr('dialog.stopReasonAuth');
    case 'timeout':
    case 'drain_timeout':
      return tr('dialog.stopReasonTimeout');
    case 'signal_failed':
      return tr('dialog.stopReasonSignal');
    default:
      return reason ?? tr('dialog.stopServiceFailed');
  }
}
