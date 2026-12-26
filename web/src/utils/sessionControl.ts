import type { SessionControl, SessionControlForkPlan, SessionSummary } from '@hermit/protocol';
import { t } from '@lingui/core/macro';
import type { RunActivity } from './runActivity';

/**
 * One occupancy model for every surface. The server publishes a single live
 * `control` value; the old `running`/`held`/`runningSource`/`backgroundOwned`
 * fields only stay for notification/attention compatibility and must not
 * drive a second occupancy decision here.
 */

export type ControlPhaseKey =
  | 'background-running'
  | 'background-blocked'
  | 'background-finished'
  | 'external-running'
  | 'external-waiting'
  | 'external-background'
  | 'external-idle';

export type ControlAction = 'stop' | 'release';

export function controlPhaseKey(control: SessionControl): ControlPhaseKey {
  if (control.holder === 'background') {
    if (control.phase === 'running') return 'background-running';
    if (control.phase === 'blocked') return 'background-blocked';
    return 'background-finished';
  }
  if (control.phase === 'running') return 'external-running';
  if (control.phase === 'waiting') return 'external-waiting';
  if (control.phase === 'background') return 'external-background';
  return 'external-idle';
}

export function controlGoalTitleKey(control: SessionControl): ControlPhaseKey {
  return controlPhaseKey(control);
}

export function controlGoalTitle(control: SessionControl): string {
  switch (controlPhaseKey(control)) {
    case 'background-running':
      return t`后台任务正在运行`;
    case 'background-blocked':
      return t`后台任务在等你处理`;
    case 'background-finished':
      return t`后台任务已结束`;
    case 'external-running':
      return t`外部会话运行中`;
    case 'external-waiting':
      return t`外部会话等你处理`;
    case 'external-background':
      return t`外部会话有后台任务在运行`;
    case 'external-idle':
      return t`外部会话占用中`;
  }
}

/** Only these two modes produce a fork entry; pending/error and `none` do not. */
export function controlForkPlan(
  control: SessionControl,
): (SessionControlForkPlan & { mode: 'full' | 'last-completed-turn' }) | null {
  const fork = control.fork;
  if (!fork || typeof fork.token !== 'string' || fork.token.length === 0) return null;
  if (fork.mode !== 'full' && fork.mode !== 'last-completed-turn') return null;
  return fork as SessionControlForkPlan & { mode: 'full' | 'last-completed-turn' };
}

export function controlForkMode(control: SessionControl): 'full' | 'last-completed-turn' | null {
  return controlForkPlan(control)?.mode ?? null;
}

export function controlForkAvailable(control: SessionControl): boolean {
  return controlForkPlan(control) !== null;
}

export function controlForkTooltip(mode: 'full' | 'last-completed-turn'): string {
  return mode === 'full'
    ? t`复制完整对话创建新会话。`
    : t`从上一轮已完成对话创建新会话；当前未结束的一轮、未回答的问题和未批准的权限不会带入。`;
}

export function controlAction(control: SessionControl): ControlAction | null {
  return control.holder === 'background' ? control.action : null;
}

/**
 * Whether the session list shows this conversation as working right now: a
 * live background job (including an unreadable job the server keeps holding
 * conservatively) or an external writer generating a reply. Waiting for the
 * reader, a finished job still holding the session and idle occupancy are not
 * running. An SDK registry row can report process-level busy after its turn
 * ended, so a finished external turn is not generating; terminal and desktop
 * writers keep their native semantics.
 */
export function controlShowsRunning(summary: Pick<SessionSummary, 'control' | 'turnEnded' | 'runningSource'>): boolean {
  const control = summary.control;
  if (!control) return false;
  if (control.holder === 'background') return control.phase === 'running';
  if (control.phase === 'running') {
    return !(summary.turnEnded === true && summary.runningSource === 'external');
  }
  return control.phase === 'background';
}

export interface SessionControlState {
  control: SessionControl | null;
  controlled: boolean;
  backgroundOwned: boolean;
  externalControlled: boolean;
  /** The external writer is generating a model response right now. */
  externalBusy: boolean;
  /** The external/background writer holds an open turn (fold stays live). */
  externalHeld: boolean;
  /** An interactive external session sits on a question/permission prompt. */
  externalWaiting: boolean;
}

/**
 * Derive every UI occupancy flag from one summary. A local Hermit run always
 * wins; the server clears `control` for a local hold, and passing `running`
 * keeps a stale cached control from briefly outranking the live turn.
 */
export function deriveSessionControl(
  summary: Pick<SessionSummary, 'control'> | null | undefined,
  running = false,
): SessionControlState {
  const control = !running && summary?.control ? summary.control : null;
  if (!control) {
    return {
      control: null,
      controlled: false,
      backgroundOwned: false,
      externalControlled: false,
      externalBusy: false,
      externalHeld: false,
      externalWaiting: false,
    };
  }
  const background = control.holder === 'background';
  const external = control.holder === 'external';
  const externalBusy = (external && control.phase === 'running') || (background && control.phase === 'running');
  const externalWaiting = external && control.phase === 'waiting';
  const externalHeld = background
    ? control.phase === 'running' || control.phase === 'blocked'
    : external && control.phase !== 'idle';
  return {
    control,
    controlled: true,
    backgroundOwned: background,
    externalControlled: external,
    externalBusy,
    externalHeld,
    externalWaiting,
  };
}

/**
 * The goal bar keeps its own paused/blocked wording only while the window
 * owns the session. Any control makes it read-only, and the control phase
 * supplies the title; a paused goal does not turn an external hold into idle.
 */
export function goalBarActivityFor(
  goal: { paused?: boolean } | null,
  activity: RunActivity,
  controlled: boolean,
): RunActivity {
  if (controlled) return 'external';
  return goal?.paused && activity !== 'external' ? 'idle' : activity;
}

/** Stable identity for pending-action reconciliation and change detection. */
export function controlIdentity(control: SessionControl | null): string {
  if (!control) return 'none';
  const fork = control.fork;
  return [
    control.holder,
    control.phase,
    control.holder === 'background' ? control.action : '',
    control.revision,
    fork?.mode ?? '',
    fork?.token ?? '',
  ].join('|');
}

export function controlChanged(previous: SessionControl | null, next: SessionControl | null): boolean {
  return controlIdentity(previous) !== controlIdentity(next);
}

/** A pending action ends only when the server publishes a new control. */
export function pendingControlSettled(expected: SessionControl, current: SessionControl | null): boolean {
  return controlChanged(expected, current);
}

export function controlSuccessToast(action: ControlAction): string {
  return action === 'stop' ? t`已停止后台任务，可以继续输入了` : t`会话已释放，可以继续输入了`;
}

/**
 * Toasts for a control change the user did not trigger with a pending action.
 * A background job moving running/blocked→finished only swaps the dock copy;
 * it is not a release yet.
 */
export function controlAutoToast(previous: SessionControl | null, next: SessionControl | null): string | null {
  if (!previous || !controlChanged(previous, next)) return null;
  if (next) return null;
  if (previous.holder === 'background') return t`会话已释放，可以继续输入了`;
  return previous.phase === 'background' ? t`后台任务已结束，可以继续输入了` : t`外部会话已结束，可以继续输入了`;
}

export function controlFailureToast(): string {
  return t`操作没有完成，请稍后重试。`;
}

export type HoldActionId = 'stop' | 'release' | 'fork' | 'cancel' | 'confirm-stop' | 'confirm-release' | 'processing';

export interface HoldActionView {
  id: HoldActionId;
  label: string;
  variant: 'primary' | 'ghost';
  danger?: boolean;
  disabled?: boolean;
  spinner?: boolean;
}

export interface HoldConfirmCopy {
  action: ControlAction;
  title: string;
  description: string;
  cancelLabel: string;
  confirmLabel: string;
  danger: boolean;
}

export interface HoldProcessingCopy {
  action: ControlAction;
  title: string;
  description: string;
  buttonLabel: string;
}

export interface SessionHoldView {
  phase: ControlPhaseKey;
  goalTitle: string;
  title: string;
  description: string;
  actions: HoldActionView[];
  fork: SessionControlForkPlan | null;
  forkTooltip: string | null;
}

export function holdConfirmCopy(action: ControlAction): HoldConfirmCopy {
  if (action === 'stop') {
    return {
      action,
      title: t`停止这个后台任务？`,
      description: t`会中断它正在做的事，会话内容保留；停止后就能在这里继续输入。`,
      cancelLabel: t`取消`,
      confirmLabel: t`停止任务`,
      danger: true,
    };
  }
  return {
    action,
    title: t`释放这个会话？`,
    description: t`只解除占用，不会删除对话；可能清理已无改动的任务工作区。释放后就能在这里继续输入。`,
    cancelLabel: t`取消`,
    confirmLabel: t`释放会话`,
    danger: false,
  };
}

export function holdProcessingCopy(action: ControlAction): HoldProcessingCopy {
  if (action === 'stop') {
    return {
      action,
      title: t`正在停止后台任务…`,
      description: t`会话内容会保留，完成后就能在这里继续输入。`,
      buttonLabel: t`处理中`,
    };
  }
  return {
    action,
    title: t`正在释放会话…`,
    description: t`只解除占用，不会删除对话；完成后就能在这里继续输入。`,
    buttonLabel: t`释放中`,
  };
}

function holdTitle(control: SessionControl): string {
  switch (controlPhaseKey(control)) {
    case 'background-running':
      return t`后台任务正在运行，这里不能续聊`;
    case 'background-blocked':
      return t`后台任务在等你处理`;
    case 'background-finished':
      return t`后台任务已结束，但还在占用会话`;
    case 'external-running':
    case 'external-background':
      return t`暂时不能在这里续聊`;
    case 'external-waiting':
      return t`外部会话正在等你处理`;
    case 'external-idle':
      return t`外部会话占用中`;
  }
}

function holdDescription(control: SessionControl, forkAvailable: boolean): string {
  switch (controlPhaseKey(control)) {
    case 'background-running':
    case 'background-blocked':
      return forkAvailable
        ? t`停止任务后就能在这里继续输入；或从上一轮已完成对话分叉。`
        : t`停止任务后就能在这里继续输入。`;
    case 'background-finished':
      return forkAvailable
        ? t`释放只解除占用，不会删除对话；释放后就能在这里继续输入，也可以分叉一份。`
        : t`释放只解除占用，不会删除对话；释放后就能在这里继续输入。`;
    case 'external-running':
      return forkAvailable
        ? t`等外部会话这一轮结束后，就能在这里继续输入；或从上一轮已完成对话分叉。`
        : t`等外部会话这一轮结束后，就能在这里继续输入。`;
    case 'external-waiting':
      return forkAvailable ? t`请到外部会话中回答或批准；或从上一轮已完成对话分叉。` : t`请到外部会话中回答或批准。`;
    case 'external-background':
      return forkAvailable
        ? t`等外部会话的后台任务结束后，就能在这里继续输入；或从上一轮已完成对话分叉。`
        : t`等外部会话的后台任务结束后，就能在这里继续输入。`;
    case 'external-idle':
      return forkAvailable
        ? t`等外部会话释放这个会话后，才能在这里继续输入；或从上一轮已完成对话分叉。`
        : t`等外部会话释放这个会话后，才能在这里继续输入。`;
  }
}

function forkAction(): HoldActionView {
  return { id: 'fork', label: t`分叉继续`, variant: 'primary' };
}

function stopAction(): HoldActionView {
  return { id: 'stop', label: t`停止任务`, variant: 'ghost', danger: true };
}

function releaseAction(): HoldActionView {
  return { id: 'release', label: t`释放会话`, variant: 'primary' };
}

/**
 * The dock's complete render model: main copy, confirm step, or processing
 * step. Fork availability follows `control.fork`; missing/pending/`none`
 * removes the button and the fork half of the description together.
 */
export function sessionHoldView(
  control: SessionControl,
  state: { confirming?: ControlAction | null; pending?: ControlAction | null } = {},
): SessionHoldView {
  const phase = controlPhaseKey(control);
  const goalTitle = controlGoalTitle(control);
  const fork = controlForkPlan(control);
  const forkTooltip = fork ? controlForkTooltip(fork.mode) : null;

  if (state.pending) {
    const processing = holdProcessingCopy(state.pending);
    return {
      phase,
      goalTitle,
      title: processing.title,
      description: processing.description,
      actions: [
        {
          id: 'processing',
          label: processing.buttonLabel,
          variant: 'primary',
          disabled: true,
          spinner: true,
        },
      ],
      fork: null,
      forkTooltip: null,
    };
  }

  if (state.confirming) {
    const confirm = holdConfirmCopy(state.confirming);
    return {
      phase,
      goalTitle,
      title: confirm.title,
      description: confirm.description,
      actions: [
        { id: 'cancel', label: confirm.cancelLabel, variant: 'ghost' },
        {
          id: confirm.action === 'stop' ? 'confirm-stop' : 'confirm-release',
          label: confirm.confirmLabel,
          variant: 'primary',
          ...(confirm.danger ? { danger: true } : {}),
        },
      ],
      fork: null,
      forkTooltip: null,
    };
  }

  let actions: HoldActionView[];
  if (control.holder === 'background') {
    if (control.phase === 'finished') {
      const forkButton: HoldActionView = { id: 'fork', label: t`分叉继续`, variant: 'ghost' };
      actions = fork ? [forkButton, releaseAction()] : [releaseAction()];
    } else {
      actions = fork ? [stopAction(), forkAction()] : [stopAction()];
    }
  } else {
    actions = fork ? [forkAction()] : [];
  }

  return {
    phase,
    goalTitle,
    title: holdTitle(control),
    description: holdDescription(control, fork !== null),
    actions,
    fork,
    forkTooltip,
  };
}
