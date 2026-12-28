import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { BackgroundTaskInfo, SubagentDetail, SubagentInfo } from '@hermit/protocol';
import { api } from '../../api';
import { groupTurns } from '../../utils/turns';
import { statusLabel } from '../../utils/status';
import { formatDuration } from '../../utils/duration';
import { compactNumber } from '../../utils/compact-number';
import { buildProcessItems, sortProcessItems, type ProcessItem } from '../../utils/process';
import { stepTaskSettle, type TaskSettleState } from '../../utils/taskSettle';
import { ArrowLeftIcon, SquareActivityIcon, SquareIcon } from '../Icons';
import { MessageItem, TurnView } from '../Message';
import { Tip } from '../ui/Tooltip';
import { ProcessRow } from '../process/ProcessRow';
import { ProcessIcon } from '../process/ProcessIcon';
import { TaskOutput } from '../process/TaskOutput';
import type { ToastNotify } from '../ui/Toast';
import { t } from '@lingui/core/macro';

/**
 * One pane for everything the CLI runs beside the reply: subagents, background
 * shells, monitors and workflows. They are one object model — a process with a
 * status, a label and a clock — and share one list.
 *
 * A command or monitor opens its command and output in place; a subagent has a
 * conversation of its own, so it opens as a detail page. Ambient watchers keep
 * the process alive but are not activity, so they are only counted in a note.
 */
export function TasksTab({
  sessionId,
  runId,
  tasks,
  /** The list is the last known inventory; the runtime could not be asked. */
  stale,
  agents,
  loading,
  version,
  showInternalEvents,
  focusTaskId,
  focusAgentId,
  focusNonce,
  onOpenChange,
  onStopTask,
  onPreviewFile,
  onPreviewImage,
  onToast,
}: {
  sessionId: string | null;
  runId: string | null;
  tasks: BackgroundTaskInfo[];
  /** Those tasks are a memory of the last run, not a live read. */
  stale?: boolean;
  /** The session's agents, fetched once by the app so the chat can share them. */
  agents: SubagentInfo[];
  loading: boolean;
  /** Bumped whenever a list may have changed; refreshes an open detail too. */
  version: number;
  /** Same switch as the transcript: bookkeeping rows stay hidden by default. */
  showInternalEvents: boolean;
  /** A chat entry asked for this object; `focusNonce` re-applies it on re-click. */
  focusTaskId?: string;
  focusAgentId?: string;
  focusNonce?: number;
  /** The detail currently on screen, so the workbench can toggle the same
      transcript entry closed instead of reopening it. */
  onOpenChange?: (id: string | null) => void;
  onStopTask: (taskId: string) => void;
  onPreviewImage?: (sources: string[], index: number, name?: string) => void;
  onPreviewFile?: (path: string) => void;
  onToast: ToastNotify;
}) {
  /** A subagent's own conversation; commands expand inside the list instead. */
  const [selected, setSelected] = useState<string | null>(null);
  /** The one command whose body is open in the list. */
  const [expanded, setExpanded] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const [focused, setFocused] = useState<string | null>(null);
  const appliedFocus = useRef<number | null>(null);
  const flashTimer = useRef<number | null>(null);

  const items = useMemo(() => buildProcessItems(tasks, agents), [tasks, agents]);
  const ambient = tasks.filter((task) => task.ambient === true);
  const visible = items.filter((item) => !item.ambient);
  const running = sortProcessItems(visible.filter((item) => item.status === 'running'));
  const settled = sortProcessItems(visible.filter((item) => item.status !== 'running'));

  const [settling, setSettling] = useState<ReadonlySet<string>>(() => new Set());
  const settleStateRef = useRef<TaskSettleState | null>(null);
  const settleTimersRef = useRef<Map<string, number>>(new Map());

  // Settle marks are applied in a layout effect so the freshly mounted row
  // has its class before the first paint. Only a session switch resets the
  // pending timers; ordinary item updates must not cancel another task's
  // landing timer.
  useLayoutEffect(() => {
    const result = stepTaskSettle(settleStateRef.current, {
      sessionId,
      items: items.map((item) => ({ id: item.id, status: item.status })),
    });
    settleStateRef.current = result.state;
    if (result.reset) {
      for (const timer of settleTimersRef.current.values()) window.clearTimeout(timer);
      settleTimersRef.current.clear();
      setSettling((current) => (current.size === 0 ? current : new Set()));
      return;
    }
    if (result.settle.length === 0) return;
    if (typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      return;
    }
    for (const id of result.settle) {
      const previous = settleTimersRef.current.get(id);
      if (previous !== undefined) window.clearTimeout(previous);
      const timer = window.setTimeout(() => {
        settleTimersRef.current.delete(id);
        setSettling((current) => {
          if (!current.has(id)) return current;
          const next = new Set(current);
          next.delete(id);
          return next;
        });
      }, 150);
      settleTimersRef.current.set(id, timer);
    }
    setSettling((current) => {
      const next = new Set(current);
      for (const id of result.settle) next.add(id);
      return next;
    });
  }, [sessionId, items]);

  useEffect(
    () => () => {
      for (const timer of settleTimersRef.current.values()) window.clearTimeout(timer);
      settleTimersRef.current.clear();
    },
    [],
  );

  const selectedItem = useMemo(() => items.find((item) => item.id === selected) ?? null, [items, selected]);

  const activate = (item: ProcessItem) => {
    if (item.agent) {
      setExpanded(null);
      setSelected(item.id);
      return;
    }
    setSelected(null);
    setExpanded((current) => (current === item.id ? null : item.id));
  };

  // The detail currently on screen, whether an agent conversation or an
  // expanded command. The workbench compares this with the next transcript
  // entry: same object toggles closed, a different one switches.
  const openId = selected ?? expanded;
  useEffect(() => {
    onOpenChange?.(openId);
    return () => onOpenChange?.(null);
  }, [openId, onOpenChange]);

  // Switching sessions invalidates the selection; a refresh must not.
  useEffect(() => {
    setSelected(null);
    setExpanded(null);
    setFocused(null);
  }, [sessionId]);

  useEffect(
    () => () => {
      if (flashTimer.current !== null) window.clearTimeout(flashTimer.current);
    },
    [],
  );

  // A chat entry or an intent names the object it wants. Wait for the list: it
  // may arrive after the request, and applying before it would drop the focus.
  useEffect(() => {
    const target = focusAgentId ?? focusTaskId;
    if (!target || focusNonce === undefined) return;
    if (appliedFocus.current === focusNonce) return;
    const item = items.find((candidate) => candidate.id === target);
    if (item) {
      appliedFocus.current = focusNonce;
      if (item.agent) {
        setExpanded(null);
        setSelected(item.id);
      } else {
        setSelected(null);
        setExpanded(item.id);
      }
      setFocused(target);
      const row = listRef.current?.querySelector<HTMLElement>(`[data-task-id="${CSS.escape(target)}"]`);
      row?.scrollIntoView({ block: 'nearest' });
      if (flashTimer.current !== null) window.clearTimeout(flashTimer.current);
      flashTimer.current = window.setTimeout(() => setFocused(null), 1600);
      return;
    }
    if (!loading && (tasks.length > 0 || agents.length > 0)) {
      appliedFocus.current = focusNonce;
      onToast(t`没有找到这个任务`, { tone: 'error' });
    }
  }, [focusTaskId, focusAgentId, focusNonce, items, loading, tasks.length, agents.length, onToast]);

  if (!sessionId) {
    return (
      <div className="rsb-placeholder">
        <SquareActivityIcon size={22} />
        <span>{t`先选择一个会话`}</span>
        <span className="rsb-placeholder-sub">{t`子代理和后台任务属于单个会话，切换会话后会显示对应的任务。`}</span>
      </div>
    );
  }

  if (selected && selectedItem?.agent) {
    return (
      <ProcessDetail
        key={selectedItem.id}
        sessionId={sessionId}
        runId={runId}
        item={selectedItem}
        version={version}
        showInternalEvents={showInternalEvents}
        onBack={() => setSelected(null)}
        onStopTask={onStopTask}
        onPreviewImage={onPreviewImage}
        onPreviewFile={onPreviewFile}
        onToast={onToast}
      />
    );
  }

  return (
    <div className="rsb-pane process-pane">
      {stale && visible.length > 0 && (
        <p className="process-note">{t`这些任务来自上次运行，可能已结束；是否仍在运行以运行时为准。`}</p>
      )}
      {loading && visible.length === 0 ? (
        <div className="empty-hint">{t`加载任务…`}</div>
      ) : visible.length === 0 ? (
        <div className="rsb-placeholder">
          <span>{t`暂无任务`}</span>
          <span className="rsb-placeholder-sub">
            {ambient.length > 0 ? t`${ambient.length} 个后台监视任务在维持这一轮。` : t`后台任务会显示在这里。`}
          </span>
        </div>
      ) : (
        <div className="process-list hm-scroll-reserve" ref={listRef}>
          {running.length > 0 && (
            <div className="process-section-label">
              {t`运行中 ·`} {running.length}
            </div>
          )}
          {running.map((item) => (
            <ProcessListRow
              key={item.id}
              sessionId={sessionId}
              item={item}
              expanded={expanded === item.id}
              focused={focused === item.id}
              settling={settling.has(item.id)}
              version={version}
              runId={runId}
              onActivate={activate}
              onStopTask={onStopTask}
              onToast={onToast}
            />
          ))}
          {settled.length > 0 && (
            <div className="process-section-label">
              {t`已结束 ·`} {settled.length}
            </div>
          )}
          {settled.map((item) => (
            <ProcessListRow
              key={item.id}
              sessionId={sessionId}
              item={item}
              expanded={expanded === item.id}
              focused={focused === item.id}
              settling={settling.has(item.id)}
              version={version}
              runId={runId}
              onActivate={activate}
              onStopTask={onStopTask}
              onToast={onToast}
            />
          ))}
          {ambient.length > 0 && (
            <p className="process-note">
              {t`另有`} {ambient.length} {t`个后台监视任务在维持这一轮，不计入活动。`}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function ProcessListRow({
  sessionId,
  item,
  expanded,
  focused,
  settling,
  version,
  runId,
  onActivate,
  onStopTask,
  onToast,
}: {
  sessionId: string;
  item: ProcessItem;
  expanded: boolean;
  focused: boolean;
  settling: boolean;
  version: number;
  runId: string | null;
  onActivate: (item: ProcessItem) => void;
  onStopTask: (taskId: string) => void;
  onToast: ToastNotify;
}) {
  // A task started by another app is read-only here: Hermit has no handle on
  // that process, only the transcript's record. A settled task has nothing
  // left to stop.
  const stoppable = Boolean(runId) && item.status === 'running' && Boolean(item.task);
  return (
    <div className={`process-item${expanded ? ' expanded' : ''}`} data-task-id={item.id}>
      <ProcessRow
        status={item.status}
        kind={item.kind}
        label={item.label}
        startedAt={item.startedAt}
        durationMs={item.durationMs}
        expandable={!item.agent}
        expanded={expanded}
        navigates={Boolean(item.agent)}
        onActivate={() => onActivate(item)}
        actions={
          stoppable ? (
            <Tip text={t`停止这个任务`} side="left">
              <button
                className="btn-icon"
                onClick={() => onStopTask(item.task!.taskId)}
                aria-label={t`停止任务：${item.label}`}
              >
                <SquareIcon size={11} />
              </button>
            </Tip>
          ) : undefined
        }
        className={`${focused ? 'focused' : ''}${settling ? ' is-settling' : ''}`.trim()}
      />
      {expanded && item.task && (
        <TaskInline sessionId={sessionId} task={item.task} version={version} onToast={onToast} />
      )}
    </div>
  );
}

/**
 * The detail header's one line of facts. The transcript row deliberately keeps
 * only the name, state and clock; what the object consumed is a record fact,
 * so it lives here, on the page that shows the whole record.
 */
function detailMeta(item: ProcessItem): string {
  const parts: string[] = [];
  if (item.durationMs !== null && item.durationMs > 0) parts.push(formatDuration(item.durationMs));
  if (item.agent) {
    if (item.agent.messageCount > 0) parts.push(t`${item.agent.messageCount} 条消息`);
    if (item.agent.toolUses > 0) parts.push(t`${item.agent.toolUses} 次工具调用`);
    if (item.agent.tokens !== null && item.agent.tokens > 0) {
      parts.push(`${compactNumber(item.agent.tokens)} tokens`);
    }
  } else if (item.task) {
    if (item.task.toolUses) parts.push(t`${item.task.toolUses} 次工具调用`);
    if (item.task.tokens) parts.push(`${compactNumber(item.task.tokens)} tokens`);
    if (item.task.exitCode !== null && item.task.exitCode !== undefined) {
      parts.push(t`退出码 ${item.task.exitCode}`);
    }
  }
  return parts.join(' · ');
}

function ProcessDetail({
  sessionId,
  runId,
  item,
  version,
  showInternalEvents,
  onBack,
  onStopTask,
  onPreviewFile,
  onPreviewImage,
  onToast,
}: {
  sessionId: string;
  runId: string | null;
  item: ProcessItem;
  version: number;
  showInternalEvents: boolean;
  onBack: () => void;
  onStopTask: (taskId: string) => void;
  onPreviewImage?: (sources: string[], index: number, name?: string) => void;
  onPreviewFile?: (path: string) => void;
  onToast: ToastNotify;
}) {
  const agent = item.agent;
  const task = item.task;
  const stoppable = Boolean(runId) && item.status === 'running' && Boolean(task);
  const meta = detailMeta(item);

  return (
    <div className="rsb-pane process-view">
      <div className="process-detail-head">
        <button className="btn-icon" onClick={onBack} aria-label={t`返回任务列表`}>
          <ArrowLeftIcon size={14} />
        </button>
        <div className="process-detail-title">
          <div className="process-detail-line">
            <span className="process-detail-label">{item.label}</span>
            <span className={`process-status-chip ${item.status}`}>
              {statusLabel(item.status, item.terminalReason)}
            </span>
          </div>
          {meta && <span className="process-detail-meta">{meta}</span>}
        </div>
        {stoppable && (
          <Tip text={t`停止这个任务`} side="left">
            <button
              className="btn-icon"
              onClick={() => onStopTask(task!.taskId)}
              aria-label={t`停止任务：${item.label}`}
            >
              <SquareIcon size={11} />
            </button>
          </Tip>
        )}
      </div>
      {agent ? (
        <AgentTranscript
          sessionId={sessionId}
          agent={agent}
          version={version}
          showInternalEvents={showInternalEvents}
          onPreviewImage={onPreviewImage}
          onPreviewFile={onPreviewFile}
          onToast={onToast}
        />
      ) : (
        <div className="empty-hint">{t`没有可显示的内容`}</div>
      )}
    </div>
  );
}

function AgentTranscript({
  sessionId,
  agent,
  version,
  showInternalEvents,
  onPreviewFile,
  onPreviewImage,
  onToast,
}: {
  sessionId: string;
  agent: SubagentInfo;
  version: number;
  showInternalEvents: boolean;
  onPreviewFile?: (path: string) => void;
  onPreviewImage?: (sources: string[], index: number, name?: string) => void;
  onToast: ToastNotify;
}) {
  const [detail, setDetail] = useState<SubagentDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  // A subagent transcript is parsed like any other, so it carries the same
  // internal rows. They follow the transcript's switch instead of leaking in.
  const items = useMemo(
    () => (detail ? (showInternalEvents ? detail.items : detail.items.filter((row) => row.kind !== 'internal')) : []),
    [detail, showInternalEvents],
  );
  const turnsById = useMemo(() => new Map((detail?.turns ?? []).map((turn) => [turn.id, turn])), [detail]);
  const entries = useMemo(() => groupTurns(items, turnsById), [items, turnsById]);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    setDetailLoading(true);
    void api
      .subagent(sessionId, agent.agentId, controller.signal)
      .then((value) => {
        if (!cancelled) setDetail(value);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        if (!cancelled) {
          onToast(error instanceof Error ? error.message : t`加载子代理详情失败`, { tone: 'error' });
        }
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [sessionId, agent.agentId, version, onToast]);

  const live = agent.status === 'running';
  return (
    <div className="process-transcript hm-scroll-reserve">
      {agent.transcriptMissing ? (
        <div className="subagent-offline">
          <ProcessIcon kind="agent" size={20} />
          <span>
            {agent.skillName ? t`技能 ${agent.skillName}` : t`这个子代理`}
            {t`的过程记录不在本会话目录里`}
          </span>
          <span className="subagent-offline-sub">
            {t`会话被分叉或移动后，子代理的对话记录不会跟着复制。这里只能显示它的启动记录和结束状态。`}
          </span>
        </div>
      ) : detailLoading && entries.length === 0 ? (
        <div className="empty-hint">{t`加载子代理…`}</div>
      ) : entries.length === 0 ? (
        <div className="empty-hint">{t`子代理暂无输出`}</div>
      ) : (
        <div className="subagent-message-list">
          {entries.map((entry, index) => {
            if (entry.kind === 'single') {
              return (
                <MessageItem
                  key={entry.item.id}
                  item={entry.item}
                  hideMeta
                  onPreviewImage={onPreviewImage}
                  onPreviewFile={onPreviewFile}
                />
              );
            }
            const turn = entry.turnId ? turnsById.get(entry.turnId) : undefined;
            return (
              <TurnView
                key={entry.id}
                parts={entry.parts}
                startedAt={entry.startedAt}
                // A detail opened on purpose shows the full process; detailed
                // keeps it open and lets the reader fold it by hand.
                timeline="detailed"
                active={live && index === entries.length - 1}
                durationMs={turn?.durationMs}
                aborted={turn?.aborted}
                messageId={entry.id}
                turnId={entry.turnId}
                sessionId={sessionId}
                onPreviewImage={onPreviewImage}
                onPreviewFile={onPreviewFile}
              />
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * A command's body in the list: the command line, then the output tail. It
 * unfolds under its own row instead of replacing the list. The reading itself
 * lives in `TaskOutput`, shared with the transcript row for the same task.
 */
function TaskInline({
  sessionId,
  task,
  version,
  onToast,
}: {
  sessionId: string;
  task: BackgroundTaskInfo;
  version: number;
  onToast: ToastNotify;
}) {
  return (
    <div className="process-expanded">
      <TaskOutput sessionId={sessionId} task={task} version={version} onToast={onToast} />
    </div>
  );
}
