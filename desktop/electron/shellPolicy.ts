import { countText, tr } from './localeCore.js';
import type { UpgradeFailureReason } from './upgradePolicy.js';

/**
 * Pure shell decisions for quitting, the tray server items and confirmation
 * copy. Electron's main process wires these to dialogs and app events; keeping
 * them here makes the quit/stop rules unit-testable without a window.
 */

export interface ActivityCounts {
  activeRuns: number;
  activeTasks: number;
  activeTerminals?: number | null;
}

export type TrayServerItemKind =
  | 'restart'
  | 'stop'
  | 'start'
  | 'stopping'
  | 'switch_now'
  | 'retry_switch'
  | 'switching'
  | 'downgrade';

export interface TrayServerItem {
  kind: TrayServerItemKind;
  enabled: boolean;
}

export interface TrayServerInput {
  dev: boolean;
  stopped: boolean;
  stopping: boolean;
  /** Coordinator is switching and the timeout rung is disabled. */
  switching?: boolean;
  pendingState?: 'pending' | 'backoff' | 'paused' | null;
  /** The active runtime is newer than this shell (rollback install). */
  activeNewer?: boolean;
  /** A manual switch to the pending target is currently possible. */
  switchable?: boolean;
}

export function hasActiveWork(counts: ActivityCounts | null | undefined): boolean {
  if (!counts) return false;
  return counts.activeRuns > 0 || counts.activeTasks > 0 || (counts.activeTerminals ?? 0) > 0;
}

export function normalizeCounts(counts: Partial<ActivityCounts> | null | undefined): {
  activeRuns: number;
  activeTasks: number;
  activeTerminals: number;
} {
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

export interface SwitchConfirmInput {
  counts: ActivityCounts | null | undefined;
  terminalsUnknown?: boolean;
  legacyServer?: boolean;
  rollbackUnavailable?: boolean;
}

/**
 * Detail text for a manual switch confirmation. Risk wins over idleness: any
 * of legacy server, unknown terminals, unavailable rollback or busy work adds
 * its own line; counts list all three activity kinds.
 */
export function switchConfirmDetail(input: SwitchConfirmInput): string {
  const lines: string[] = [];
  if (input.counts === null || input.counts === undefined) {
    lines.push(tr('dialog.switchNowUnknownBody'));
  } else if (hasActiveWork(input.counts)) {
    lines.push(tr('dialog.switchNowBody', countValues(input.counts)));
  }
  if (input.terminalsUnknown && input.counts !== null && input.counts !== undefined) {
    lines.push(tr('dialog.switchNowTerminalsUnknown'));
  }
  lines.push(tr('dialog.switchNowDetail'));
  if (input.legacyServer) lines.push(tr('dialog.switchNowLegacyDetail'));
  if (input.rollbackUnavailable) lines.push(tr('dialog.switchNowNoRollback'));
  return lines.join('\n\n');
}

export function downgradeConfirmDetail(counts: ActivityCounts | null | undefined): string {
  const lines: string[] = [];
  if (counts === null || counts === undefined) {
    lines.push(tr('dialog.switchNowUnknownBody'));
  } else if (hasActiveWork(counts)) {
    lines.push(tr('dialog.downgradeBody', countValues(counts)));
  }
  lines.push(tr('dialog.downgradeDetail'));
  return lines.join('\n\n');
}

export interface ManualSwitchDialogSpec {
  message: string;
  detail: string;
  buttons: [string, string];
  defaultId: 0;
  cancelId: 0;
  confirmIndex: 1;
}

/** Native confirmation for a manual switch or explicit downgrade; cancels by default. */
export function manualSwitchDialogSpec(
  input: {
    kind: 'upgrade' | 'downgrade';
  } & SwitchConfirmInput,
): ManualSwitchDialogSpec {
  if (input.kind === 'downgrade') {
    return {
      message: tr('dialog.downgradeTitle'),
      detail: downgradeConfirmDetail(input.counts),
      buttons: [tr('dialog.cancel'), tr('dialog.downgradeButton')],
      defaultId: 0,
      cancelId: 0,
      confirmIndex: 1,
    };
  }
  return {
    message: tr('dialog.switchNowTitle'),
    detail: switchConfirmDetail(input),
    buttons: [tr('dialog.cancel'), tr('dialog.switchNowButton')],
    defaultId: 0,
    cancelId: 0,
    confirmIndex: 1,
  };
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
 * A pending runtime replaces Restart with Switch/Retry; a rollback install
 * offers an explicit downgrade; switching disables both switch and stop.
 */
export function trayServerItems(input: TrayServerInput): TrayServerItem[] {
  if (input.dev) return [{ kind: 'restart', enabled: true }];
  if (input.stopped) return [{ kind: 'start', enabled: true }];
  if (input.switching) {
    return [
      { kind: 'switching', enabled: false },
      { kind: 'stop', enabled: false },
    ];
  }
  const items: TrayServerItem[] = [];
  if (input.pendingState && input.switchable !== false) {
    items.push({ kind: input.pendingState === 'pending' ? 'switch_now' : 'retry_switch', enabled: true });
  } else if (input.activeNewer) {
    items.push({ kind: 'downgrade', enabled: true });
  } else {
    items.push({ kind: 'restart', enabled: true });
  }
  items.push(input.stopping ? { kind: 'stopping', enabled: false } : { kind: 'stop', enabled: true });
  return items;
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

const UPGRADE_REASON_KEYS: Record<UpgradeFailureReason, string> = {
  runtime_copy_failed: 'dialog.upgradeReasonRuntimeCopyFailed',
  runtime_incomplete: 'dialog.upgradeReasonRuntimeIncomplete',
  busy_race: 'dialog.upgradeReasonBusyRace',
  user_stopped: 'dialog.upgradeReasonUserStopped',
  identity_changed: 'dialog.upgradeReasonIdentityChanged',
  lock_busy: 'dialog.upgradeReasonLockBusy',
  token_mismatch: 'dialog.upgradeReasonTokenMismatch',
  local_owner_required: 'dialog.upgradeReasonLocalOwnerRequired',
  identity_mismatch: 'dialog.upgradeReasonIdentityMismatch',
  unverifiable: 'dialog.upgradeReasonUnverifiable',
  stop_timeout: 'dialog.upgradeReasonStopTimeout',
  drain_timeout: 'dialog.upgradeReasonDrainTimeout',
  signal_failed: 'dialog.upgradeReasonSignalFailed',
  stop_unsupported: 'dialog.upgradeReasonStopUnsupported',
  spawn_failed: 'dialog.upgradeReasonSpawnFailed',
  exited: 'dialog.upgradeReasonExited',
  not_ready: 'dialog.upgradeReasonNotReady',
  wrong_instance: 'dialog.upgradeReasonWrongInstance',
  runtime_mismatch: 'dialog.upgradeReasonRuntimeMismatch',
  instance_busy: 'dialog.upgradeReasonInstanceBusy',
  port_foreign: 'dialog.upgradeReasonPortForeign',
  port_hermit: 'dialog.upgradeReasonPortHermit',
  health_invalid: 'dialog.upgradeReasonHealthInvalid',
  rollback_unavailable: 'dialog.upgradeReasonRollbackUnavailable',
  rollback_spawn_failed: 'dialog.upgradeReasonRollbackSpawnFailed',
  rollback_not_ready: 'dialog.upgradeReasonRollbackNotReady',
  rollback_exited: 'dialog.upgradeReasonRollbackExited',
  rollback_wrong_instance: 'dialog.upgradeReasonRollbackWrongInstance',
  rollback_runtime_mismatch: 'dialog.upgradeReasonRollbackRuntimeMismatch',
};

/**
 * Stable switch-failure code → localized copy. Never parses raw error
 * messages; unknown codes get the generic reason.
 */
export function upgradeFailureText(reason: string | undefined): string {
  if (reason && Object.hasOwn(UPGRADE_REASON_KEYS, reason)) {
    return tr(UPGRADE_REASON_KEYS[reason as UpgradeFailureReason]);
  }
  return tr('dialog.upgradeReasonUnknown');
}
