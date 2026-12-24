import { useState } from 'react';
import { ChevronDown, ChevronRight } from '../Icons';
import { formatDuration } from '../../utils/duration';
import { PROCESS_KIND_LABEL } from '../../utils/process';
import { processKindOfActivity, type TurnActivity } from '../../utils/activity';
import { t } from '@lingui/core/macro';
import { ProcessIcon } from './ProcessIcon';
import { useElapsed } from './ProcessRow';
import { TaskOutput } from './TaskOutput';
import { StatusTag } from '../ui/StatusTag';

/**
 * The state phrase after the title. A clean finish says nothing: the row sits
 * in a settled group, and four `已完成` in a column is noise. What needs
 * attention — still running, stopped — is named; a failure takes the status
 * capsule instead, so its exit status rides with it.
 */
function statusPhrase(activity: TurnActivity): string | null {
  switch (activity.status) {
    case 'running':
      return t`运行中`;
    case 'stopped':
      return t`已停止`;
    default:
      return null;
  }
}

/**
 * A line the transcript still owns when the launch record has more to say than
 * the command and output: a failure reason. A recorded shell task shows its
 * real output, so its settlement summary would only repeat it.
 */
function activityNote(activity: TurnActivity): string | null {
  if (activity.task) return activity.task.error ?? null;
  return activity.status === 'running' ? null : activity.summary;
}

/**
 * A subagent or background task at its place in the timeline. It reads as one
 * step of the process — same 24px rhythm, 16px leading slot and grey ink as a
 * tool row — so a finished run folds into the surrounding process group instead
 * of splitting it.
 *
 * Expanding answers the one question the row cannot: what was this asked to
 * do? A subagent shows its launch prompt; a shell task shows its command and
 * output. Both are static once read, and the full record stays one link away.
 */
export function ActivityRow({
  activity,
  sessionId = null,
  onOpen,
  timelineKey,
  className,
}: {
  activity: TurnActivity;
  /** The session the task output is read from; null keeps the command only. */
  sessionId?: string | null;
  onOpen?: (activity: TurnActivity) => void;
  timelineKey?: string;
  /** Extra row state, e.g. the live entrance mark. */
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const running = activity.status === 'running';
  const kind = processKindOfActivity(activity);
  const task = activity.task;
  const streamable = task?.taskType === 'local_bash' || task?.taskType === 'monitor';
  const hasTaskBody = Boolean(task && (task.command || streamable));
  const prompt = activity.kind === 'agent' ? activity.prompt : null;
  const note = activityNote(activity);
  const panel = Boolean(onOpen && (activity.agent || activity.agentId || activity.task));
  const hasBody = Boolean(prompt || hasTaskBody || note || panel);
  const live = useElapsed(activity.startedAt, running);
  const elapsed = running
    ? live
    : activity.durationMs !== null && activity.durationMs > 0
      ? formatDuration(activity.durationMs)
      : '';
  const phrase = statusPhrase(activity);
  const failed = activity.status === 'failed';
  const exitCode = failed ? (task?.exitCode ?? null) : null;
  const label = t`${PROCESS_KIND_LABEL[kind]}：${activity.label}`;
  return (
    <div
      className={`activity-row ${activity.status} kind-${kind}${open ? ' open' : ''}${
        className ? ` ${className}` : ''
      }`}
      data-process-kind={kind}
      data-process-status={activity.status}
      data-timeline-key={timelineKey}
    >
      <button
        type="button"
        className="activity-head"
        aria-label={label}
        aria-expanded={hasBody ? open : undefined}
        disabled={!hasBody}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="activity-icon-slot" aria-hidden>
          <ProcessIcon kind={kind} />
        </span>
        <span className="activity-title">{activity.label}</span>
        {failed ? (
          <>
            <span className="activity-dot" aria-hidden />
            <StatusTag tone="danger" label={exitCode === null ? t`失败` : t`失败，退出码 ${exitCode}`}>
              {exitCode === null ? t`失败` : t`退出码 ${exitCode}`}
            </StatusTag>
          </>
        ) : (
          phrase && (
            <>
              <span className="activity-dot" aria-hidden />
              <span className={`activity-status ${activity.status}`}>{phrase}</span>
            </>
          )
        )}
        {elapsed && <span className="activity-time">{elapsed}</span>}
        {hasBody && (
          <span className="activity-caret" aria-hidden>
            {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </span>
        )}
      </button>
      {open && (
        <div className="activity-body">
          {prompt && <p className="activity-prompt">{prompt}</p>}
          {note && <p className={`activity-note${task?.error ? ' error' : ''}`}>{note}</p>}
          {hasTaskBody && task && (
            <div className="activity-task">
              <TaskOutput sessionId={sessionId} task={task} compact />
            </div>
          )}
          {panel && (
            <button type="button" className="activity-link" onClick={() => onOpen?.(activity)}>
              {activity.kind === 'agent' ? t`查看完整对话` : t`在侧栏中查看`}
              <ChevronRight size={12} />
            </button>
          )}
        </div>
      )}
    </div>
  );
}
