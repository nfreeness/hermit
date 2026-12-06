import { useEffect, useRef, useState } from 'react';
import type { GoalState } from '@hermit/protocol';
import { PauseIcon, PlayIcon, SquarePenIcon, TargetIcon, TrashIcon } from './Icons';
import { Dialog } from './ui/Dialog';
import { Tip } from './ui/Tooltip';
import { formatDuration as formatElapsed } from '../utils/duration';
import { activityIsWork, type RunActivity } from '../utils/runActivity';
import { t } from '@lingui/core/macro';

/** Chip clock: `12分05秒`, `1小时05分`, `1天02小时05分`. */

/** The native `/goal` dialog ticks its elapsed time once a second while active. */
function useElapsed(setAt: number | undefined, active: boolean): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active || typeof setAt !== 'number') return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active, setAt]);
  if (!active || typeof setAt !== 'number') return null;
  return Math.max(0, now - setAt);
}

/**
 * The goal chip is backed by Claude Code's own goal instead of a separate
 * orchestration harness: the CLI has no "goal mode", only a session Stop hook
 * that is either moving or interrupted. "Paused" therefore means "nothing is
 * generating"; continuing sends the next message, which is exactly what the
 * CLI itself says to do.
 *
 * The four activity states are deliberately not collapsed into a boolean: a
 * turn generating, a run waiting on background tasks, an idle session, and a
 * session owned by another process need different words and different
 * controls. The external state is read-only — another writer owns the
 * session, so nothing here may write to it (continued sending, goal edits and
 * clears included).
 */
export function GoalBar({
  goal,
  activity,
  onStop,
  onContinue,
  onClear,
  onEdit,
}: {
  goal: GoalState;
  activity: RunActivity;
  onStop: () => void;
  onContinue: () => void;
  onClear: () => void;
  onEdit: () => void;
}) {
  const working = activityIsWork(activity);
  const external = activity === 'external';
  const title =
    activity === 'generating'
      ? t`目标运行中`
      : activity === 'waiting-background'
        ? t`后台任务运行中`
        : activity === 'external'
          ? t`在别处运行中`
          : t`已暂停`;
  // The clock only exists while the goal is actually moving;
  // a paused goal shows no time rather than a frozen one.
  const elapsed = useElapsed(goal.setAt, working);
  return (
    // `goal-paused` marks the resting state for tests and future styling; the
    // chip itself stays neutral.
    <div className={`interaction-bar goal-bar ${activity === 'idle' ? 'goal-paused' : ''}`}>
      <TargetIcon size={14} strokeWidth={2} className="interaction-icon" />
      <span className="interaction-title">{title}</span>
      <Tip text={goal.condition} side="top" wide>
        <span className="goal-condition">{goal.condition}</span>
      </Tip>
      {/* The turn counter is always shown, including `0 轮` right after the
          goal is set; the native event carries it too. */}
      {typeof goal.iterations === 'number' && (
        <span className="goal-meta goal-iteration">
          {goal.iterations} {t`轮`}
        </span>
      )}
      {elapsed !== null && (
        <Tip text={t`已运行时长`}>
          <span className="goal-meta goal-elapsed">{formatElapsed(elapsed)}</span>
        </Tip>
      )}
      {/* A process that is not this one owns the session: every action here
          would write to a conversation this window cannot drive. Observation
          only, until that writer lets go. */}
      {!external && (
        <>
          <Tip text={t`编辑目标`} side="top">
            <button className="interaction-btn" onClick={onEdit} aria-label={t`编辑目标`}>
              <SquarePenIcon size={14} strokeWidth={2} />
            </button>
          </Tip>
          {activity === 'generating' && (
            <Tip text={t`暂停目标`} side="top">
              <button className="interaction-btn" onClick={onStop} aria-label={t`暂停目标`}>
                <PauseIcon size={14} strokeWidth={2} />
              </button>
            </Tip>
          )}
          {(activity === 'idle' || activity === 'waiting-background') && (
            <Tip text={t`继续目标`} side="top">
              <button className="interaction-btn continue" onClick={onContinue} aria-label={t`继续目标`}>
                <PlayIcon size={14} strokeWidth={2.5} />
              </button>
            </Tip>
          )}
          <Tip text={t`清除目标`} side="top">
            <button className="interaction-btn danger" onClick={onClear} aria-label={t`清除目标`}>
              <TrashIcon size={14} strokeWidth={2} />
            </button>
          </Tip>
        </>
      )}
    </div>
  );
}

/**
 * The goal dialog, with Claude Code's own limits: the native goal takes a
 * single condition (≤4000 chars) and nothing else, so there is no advanced
 * section here — a budget or turn cap would be a second harness.
 */
export function GoalDialog({
  open,
  initial,
  onSubmit,
  onClose,
}: {
  open: boolean;
  initial?: string;
  onSubmit: (condition: string) => void;
  onClose: () => void;
}) {
  const [value, setValue] = useState(initial ?? '');
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const editing = Boolean(initial);

  // Only the open transition seeds the textarea: the
  // caller passes a fresh `onClose` on every render, so depending on it here
  // would re-seed (and wipe) whatever the user has typed mid-dialog. The seed
  // is the `initial` captured by the render that flipped `open` to true.
  // Focus lands on the textarea through the Dialog's `initialFocus`.
  useEffect(() => {
    if (!open) return;
    setValue(initial ?? '');
  }, [open]);

  if (!open) return null;

  return (
    <Dialog
      aria-labelledby="goal-dialog-title"
      scrimClassName="goal-scrim"
      className="goal-dialog"
      initialFocus={inputRef}
      onClose={onClose}
    >
      <h2 id="goal-dialog-title" className="goal-title">
        {editing ? t`编辑目标` : t`新建目标`}
      </h2>
      {!editing && (
        <p className="goal-desc">{t`Claude 会持续朝这个目标工作，直到达成或你停止。条件最多 4000 个字符。`}</p>
      )}
      <div className="goal-field">
        {editing && (
          <label htmlFor="goal-objective" className="goal-label">
            {t`目标`}
          </label>
        )}
        <textarea
          id="goal-objective"
          ref={inputRef}
          className="goal-input"
          maxLength={4000}
          value={value}
          placeholder={editing ? t`描述这个目标要达成什么…` : t`描述要让 Claude 持续达成的目标…`}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            // Same as the composer: Enter submits,
            // Shift+Enter breaks the line, and an IME composition never submits.
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              if (value.trim()) onSubmit(value.trim());
            }
          }}
        />
      </div>
      {editing && <p className="goal-desc">{t`保存后会替换当前目标，轮次与计时从 0 开始。`}</p>}
      <div className="goal-actions">
        <button className="goal-btn" onClick={onClose}>
          {t`取消`}
        </button>
        <button
          className="goal-btn cta"
          disabled={!value.trim()}
          onClick={() => value.trim() && onSubmit(value.trim())}
        >
          {editing ? t`保存目标` : t`开始`}
        </button>
      </div>
    </Dialog>
  );
}
