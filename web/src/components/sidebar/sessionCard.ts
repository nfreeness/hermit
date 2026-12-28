import type { SessionActivity } from '@hermit/protocol';
import { t } from '@lingui/core/macro';
import { sessionStatus } from '../../state/attention';
import { activityLabel } from '../../utils/tools';

export type SessionCardTone = 'waiting' | 'running' | 'unread' | 'idle';

export interface SessionCardStatus {
  tone: SessionCardTone;
  label: string;
}

export interface SessionCardStatusInput {
  waiting: boolean;
  running: boolean;
  queued: boolean;
  unread: boolean;
  /** The run is processing a turn rather than paused on background tasks. */
  activeTurn: boolean;
  backgroundTasks: number;
}

/**
 * The hover card's status line: the row's own status priority plus how many
 * live background tasks the run holds. The list has one running signal, so
 * background tasks alone read as running and name what the run waits for.
 */
export function sessionCardStatus(input: SessionCardStatusInput): SessionCardStatus {
  const status = sessionStatus({
    waiting: input.waiting,
    running: input.running,
    queued: input.queued,
    unread: input.unread,
  });
  const backgroundTasks = Math.max(0, input.backgroundTasks);
  if (status === 'waiting') {
    if (backgroundTasks === 0) return { tone: 'waiting', label: t`等你处理` };
    return {
      tone: 'waiting',
      label: input.activeTurn
        ? t`等你处理 · 另有 ${backgroundTasks} 个后台任务`
        : t`等你处理 · 等待 ${backgroundTasks} 个后台任务`,
    };
  }
  if (status === 'running') {
    if (backgroundTasks === 0) return { tone: 'running', label: t`运行中` };
    return {
      tone: 'running',
      label: input.activeTurn
        ? t`运行中 · 另有 ${backgroundTasks} 个后台任务`
        : t`运行中 · 等待 ${backgroundTasks} 个后台任务`,
    };
  }
  if (status === 'unread') return { tone: 'unread', label: t`未读` };
  return { tone: 'idle', label: t`空闲` };
}

/**
 * The session list's one-line activity text. A live server activity summary is
 * authoritative across windows: a window that is not reading the transcript
 * (hidden page, phone list) cannot derive a current step from run items it is
 * not receiving, so a local derivation must never shadow it. Local text is
 * used only for the window-local send state before the server knows the run,
 * or as the fallback when the server publishes no activity (older server).
 * A server activity without a row label (todo updates and the like) falls
 * through to the preview instead of reviving a stale local step.
 */
export function sessionRowActivity(input: {
  activity?: SessionActivity;
  /** Whether the session is in an open/live turn, as the row sees it. */
  live: boolean;
  localActivity?: string | null;
  sending?: boolean;
}): string | null {
  if (input.sending && input.localActivity) return input.localActivity;
  if (input.live && input.activity) return activityLabel(input.activity);
  return input.localActivity ?? null;
}

export interface SessionCardBody {
  text: string;
  /** The card is showing an open turn's reply text rather than a settled preview. */
  live: boolean;
}

function normalizeCardText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * The single text paragraph under the hover card's title. An open turn's
 * server activity wins — the reply text itself, or the current tool / thinking
 * / model-wait step while there is no reply text yet. Background-task and
 * user waits fall back to the transcript preview so the status line and the
 * last reply do not repeat each other. A settled session shows the preview.
 */
export function sessionCardBody(input: { preview?: string; activity?: SessionActivity }): SessionCardBody | null {
  const { activity } = input;
  if (activity) {
    if (activity.kind === 'reply') {
      const text = normalizeCardText(activity.text);
      if (text) return { text, live: true };
    } else if (activity.kind !== 'waiting' || activity.reason === 'model') {
      const label = activityLabel(activity);
      const text = normalizeCardText(label ?? '');
      if (text) return { text, live: false };
    }
  }
  const preview = normalizeCardText(input.preview ?? '');
  return preview ? { text: preview, live: false } : null;
}
