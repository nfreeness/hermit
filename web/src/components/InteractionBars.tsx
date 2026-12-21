import { useEffect, useRef, useState } from 'react';
import type { GoalState, SessionControl } from '@hermit/protocol';
import { PauseIcon, PlayIcon, SquarePenIcon, TargetIcon, TrashIcon, XIcon } from './Icons';
import { Tip } from './ui/Tooltip';
import { formatDuration as formatElapsed } from '../utils/duration';
import { serverNowMs } from '../state/serverClock';
import { activityIsWork, type RunActivity } from '../utils/runActivity';
import { formatTokenProgress, goalBarView } from '../utils/goalBar';
import { controlGoalTitle } from '../utils/sessionControl';
import { getLocale } from '../i18n/core';
import { useOptionalLocale } from '../i18n/LocaleProvider';
import { t } from '@lingui/core/macro';

/**
 * The native goal's own clock. It ticks from `setAt` once a second while the
 * goal is moving; at rest the last value stays on screen instead of vanishing.
 * A runtime that reports its own used time (Codex's `timeUsedSeconds`) is the
 * authority at rest, since wall time would count the pause as well.
 */
function useElapsed(setAt: number | undefined, active: boolean, usedMs: number | undefined): number | null {
  // `setAt` is the server's timestamp, so the tick has to read the same clock.
  // A phone whose own clock is minutes off would otherwise open a running goal
  // at 00:00 (or hours ahead).
  const [now, setNow] = useState(serverNowMs);
  const last = useRef<{ setAt: number | undefined; elapsed: number } | null>(null);
  useEffect(() => {
    if (!active || typeof setAt !== 'number') return;
    setNow(serverNowMs());
    const timer = window.setInterval(() => setNow(serverNowMs()), 1000);
    return () => window.clearInterval(timer);
  }, [active, setAt]);
  useEffect(() => {
    if (!active || typeof setAt !== 'number') return;
    last.current = { setAt, elapsed: Math.max(0, now - setAt) };
  }, [active, setAt, now]);
  if (active && typeof setAt === 'number') return Math.max(0, now - setAt);
  const used = typeof usedMs === 'number' ? Math.max(0, usedMs) : null;
  // The pause event can carry the goal as it was before the last segment (the
  // driver does not wait for the runtime's used-time answer). Keep the value
  // this window already ticked out instead of dropping the clock to zero.
  if (last.current && last.current.setAt === setAt) return Math.max(used ?? 0, last.current.elapsed);
  // Resting and never observed live: wall time would include the pause (and
  // the time the page was closed), so no clock is more honest than a wrong one.
  return used;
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
 * controls. A waiting-background run keeps the goal active and wakes a new
 * turn on its own, so it offers neither stop nor continue; only an idle
 * session is paused and resumable. The external state and any session control
 * are read-only — another writer owns the session, so nothing here may write
 * to it (continued sending, goal edits and clears included). The control phase
 * supplies the title while the editing marker stays visible for a local draft.
 */
export function GoalBar({
  goal,
  activity,
  editing = false,
  control = null,
  onStop,
  onContinue,
  onClear,
  onEdit,
  onCancelEdit,
}: {
  goal: GoalState;
  activity: RunActivity;
  editing?: boolean;
  control?: SessionControl | null;
  onStop: () => void;
  onContinue: () => void;
  onClear: () => void;
  onEdit: () => void;
  onCancelEdit?: () => void;
}) {
  const working = activityIsWork(activity);
  const view = goalBarView({ goal, activity, editing, canCancelEdit: Boolean(onCancelEdit), control });
  const locale = useOptionalLocale()?.locale ?? getLocale();
  const title =
    view.controlled && control
      ? controlGoalTitle(control)
      : view.titleKey === 'blocked'
        ? t`目标已停滞`
        : view.titleKey === 'limited-budget'
          ? t`目标受限`
          : view.titleKey === 'limited-usage'
            ? t`目标使用受限`
            : view.titleKey === 'generating'
              ? t`进行中的目标`
              : view.titleKey === 'waiting-background'
                ? t`后台任务运行中`
                : view.titleKey === 'external'
                  ? t`在别处运行中`
                  : t`已暂停的目标`;
  const iconLabel =
    view.icon.ariaLabelKey === 'blocked'
      ? t`目标已停滞`
      : view.icon.ariaLabelKey === 'usageLimited'
        ? t`目标使用受限`
        : view.icon.ariaLabelKey === 'budgetLimited'
          ? t`目标受限`
          : null;
  const budgetHint = t`目标已达到 token 预算上限；清除目标后重新创建可解除预算`;
  const elapsed = useElapsed(goal.setAt, working, goal.durationMs);
  const progress =
    view.showTokenProgress && goal.tokenBudget != null
      ? formatTokenProgress(goal.tokens, goal.tokenBudget, locale)
      : null;
  let progressTip = '';
  if (progress && goal.tokenBudget != null) {
    const full = new Intl.NumberFormat(locale);
    const fullProgress = `${full.format(Math.max(0, goal.tokens ?? 0))} / ${full.format(goal.tokenBudget)}`;
    progressTip = view.limited === 'budget' ? `${fullProgress} · ${budgetHint}` : fullProgress;
  }
  const titleNode = <span className="interaction-title">{title}</span>;
  return (
    // `goal-paused` marks the resting state for tests and future styling; the
    // chip itself stays neutral.
    <div className={view.className}>
      <span
        className={view.icon.className}
        {...(iconLabel ? { role: 'img', 'aria-label': iconLabel } : { 'aria-hidden': true })}
      >
        <TargetIcon size={14} strokeWidth={2} />
      </span>
      {view.titleKey === 'limited-budget' ? (
        <Tip text={budgetHint} side="top" wide touch>
          {titleNode}
        </Tip>
      ) : (
        titleNode
      )}
      {view.showReason && goal.reason ? (
        <Tip text={goal.reason} side="top" wide touch>
          <span className="goal-reason" tabIndex={0}>
            {goal.reason}
          </span>
        </Tip>
      ) : null}
      {/* The condition and clock sit against each other, not at the far edge:
          the eye reads them as part of the goal, and the actions keep the free
          width. The condition is the only part that truncates. */}
      <span className="goal-line">
        <Tip text={goal.condition} side="top" wide>
          <span className="goal-condition">{goal.condition}</span>
        </Tip>
        {progress ? (
          <span className="goal-tokens">
            <span className="goal-sep" aria-hidden>
              ·
            </span>
            <Tip text={progressTip} side="top" wide touch>
              <span className="goal-meta goal-progress">{progress}</span>
            </Tip>
          </span>
        ) : elapsed !== null ? (
          <span className="goal-clock">
            <span className="goal-sep" aria-hidden>
              ·
            </span>
            <Tip text={t`已运行时长`}>
              <span className="goal-meta goal-elapsed">{formatElapsed(elapsed)}</span>
            </Tip>
          </span>
        ) : null}
      </span>
      {view.showEditMark ? <span className="goal-meta goal-edit-mark">{t`正在编辑`}</span> : null}
      {/* A process that is not this one owns the session: every action here
          would write to a conversation this window cannot drive. Observation
          only, until that writer lets go; the edit marker above remains so a
          local draft is not lost. */}
      <span className="goal-actions">
        {view.showCancel ? (
          <Tip text={t`取消编辑`} side="top">
            <button className="interaction-btn" onClick={onCancelEdit} aria-label={t`取消编辑`}>
              <XIcon size={14} strokeWidth={2} />
            </button>
          </Tip>
        ) : view.showEdit ? (
          <Tip text={t`编辑目标`} side="top">
            <button className="interaction-btn" onClick={onEdit} aria-label={t`编辑目标`}>
              <SquarePenIcon size={14} strokeWidth={2} />
            </button>
          </Tip>
        ) : null}
        {view.showStop ? (
          <Tip text={t`暂停目标`} side="top">
            <button className="interaction-btn" onClick={onStop} aria-label={t`暂停目标`}>
              <PauseIcon size={14} strokeWidth={2} />
            </button>
          </Tip>
        ) : null}
        {view.showContinue ? (
          <Tip text={t`继续目标`} side="top">
            <button className="interaction-btn continue" onClick={onContinue} aria-label={t`继续目标`}>
              <PlayIcon size={14} strokeWidth={2.5} />
            </button>
          </Tip>
        ) : null}
        {view.showClear ? (
          <Tip text={t`清除目标`} side="top">
            <button className="interaction-btn danger" onClick={onClear} aria-label={t`清除目标`}>
              <TrashIcon size={14} strokeWidth={2} />
            </button>
          </Tip>
        ) : null}
      </span>
    </div>
  );
}
