import { t } from '@lingui/core/macro';
import { sessionStatus } from '../../state/attention';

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
