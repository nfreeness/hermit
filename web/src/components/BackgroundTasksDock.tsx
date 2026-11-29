import { useMemo } from 'react';
import type { BackgroundTaskInfo, SubagentInfo } from '@hermit/protocol';
import { buildProcessItems } from '../utils/process';
import { ChevronRight, LoaderCircleIcon } from './Icons';
import { t } from '@lingui/core/macro';

/**
 * The composer's task trigger: a single line saying live work is running. It
 * opens the workbench directly — the list has one home, and this is not a
 * second one. Settled history never keeps the trigger on screen.
 */
export function BackgroundTasksDock({
  tasks,
  agents,
  onOpen,
}: {
  tasks: BackgroundTaskInfo[];
  agents: SubagentInfo[];
  onOpen: () => void;
}) {
  const running = useMemo(
    () => buildProcessItems(tasks, agents).filter((item) => !item.ambient && item.status === 'running'),
    [tasks, agents],
  );

  if (running.length === 0) return null;

  return (
    <div className="background-tasks-dock">
      <button
        type="button"
        className="interaction-bar background-tasks-bar"
        aria-label={t`${running.length} 个后台任务运行中，打开后台任务面板`}
        onClick={onOpen}
      >
        <LoaderCircleIcon size={14} className="focus-spinner interaction-icon" />
        <span className="interaction-title">
          {running.length} {t`个后台任务运行中`}
        </span>
        <span className="interaction-meta">{t`查看`}</span>
        <ChevronRight size={13} className="interaction-chevron" />
      </button>
    </div>
  );
}
