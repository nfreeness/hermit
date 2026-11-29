import { useEffect, useState, type ReactNode } from 'react';
import { CheckIcon, ChevronDown, ChevronRight, InfoIcon, LoaderCircleIcon, SquareIcon, XIcon } from '../Icons';
import { formatDuration } from '../../utils/duration';
import { Tip } from '../ui/Tooltip';
import { serverNowMs } from '../../state/serverClock';
import { PROCESS_KIND_LABEL, type ProcessKind } from '../../utils/process';
import type { SubagentStatus } from '@hermit/protocol';
import { t } from '@lingui/core/macro';
import { ProcessIcon } from './ProcessIcon';

const STATUS_ICON: Record<SubagentStatus, ReactNode> = {
  running: <LoaderCircleIcon size={12} className="focus-spinner" />,
  completed: <CheckIcon size={12} />,
  failed: <XIcon size={12} />,
  stopped: <SquareIcon size={10} />,
  unknown: <InfoIcon size={12} />,
};

/** The only status mark a task-like row uses. */
export function ProcessStatusMark({ status, className = '' }: { status: SubagentStatus; className?: string }) {
  return (
    <span className={`process-status ${status}${className ? ` ${className}` : ''}`} aria-hidden>
      {status === 'running' ? <LoaderCircleIcon size={12} className="focus-spinner" /> : STATUS_ICON[status]}
    </span>
  );
}

/** Seconds tick only while a row is live; settled rows read `durationMs`. */
export function useElapsed(startedAt: string | null | undefined, running: boolean): string {
  const start = startedAt ? Date.parse(startedAt) : Number.NaN;
  const [now, setNow] = useState(() => serverNowMs());
  useEffect(() => {
    if (!running || !Number.isFinite(start)) return;
    setNow(serverNowMs());
    const timer = window.setInterval(() => setNow(serverNowMs()), 1_000);
    return () => window.clearInterval(timer);
  }, [running, start]);
  // `startedAt` is written by the server, so the clock must be the server's
  // mirrored one; the browser and the machine running Claude Code can differ.
  if (!Number.isFinite(start)) return '';
  return formatDuration(Math.max(0, (running ? now : serverNowMs()) - start));
}

export interface ProcessRowProps {
  status: SubagentStatus;
  kind: ProcessKind;
  label: string;
  /** One secondary line: live progress or the settled summary. */
  detail?: string | null;
  startedAt?: string | null;
  durationMs?: number | null;
  /** Clock is live. Defaults to `status === 'running'`. */
  running?: boolean;
  expandable?: boolean;
  expanded?: boolean;
  /** Row opens another surface; the caret says so without implying inline body. */
  navigates?: boolean;
  onActivate?: () => void;
  /** Buttons at the trailing edge, outside the row's own hit target. */
  actions?: ReactNode;
  className?: string;
  ariaLabel?: string;
  /** Stable row id for the scroll anchor; timeline rows only. */
  timelineKey?: string;
}

/**
 * The one row shape for tools, reasoning, subagents and background tasks.
 * It answers three questions — what this is, whether it is running, how long
 * it has run — and leaves tokens, tool counts and full output to the detail.
 */
export function ProcessRow({
  status,
  kind,
  label,
  detail,
  startedAt,
  durationMs,
  running = status === 'running',
  expandable = false,
  expanded = false,
  navigates = false,
  onActivate,
  actions,
  className = '',
  ariaLabel,
  timelineKey,
}: ProcessRowProps) {
  const settledDuration = durationMs ?? null;
  const live = useElapsed(startedAt, running);
  const elapsed = running
    ? live
    : settledDuration !== null && settledDuration > 0
      ? formatDuration(settledDuration)
      : '';

  const activate = onActivate;
  return (
    <div
      className={`process-row ${status} kind-${kind}${className ? ` ${className}` : ''}`}
      data-process-kind={kind}
      data-process-status={status}
      data-timeline-key={timelineKey}
    >
      <div
        className="process-main"
        role={activate ? 'button' : undefined}
        tabIndex={activate ? 0 : undefined}
        aria-label={ariaLabel ?? t`${PROCESS_KIND_LABEL[kind]}：${label}`}
        aria-expanded={expandable ? expanded : undefined}
        onClick={activate}
        onKeyDown={
          activate
            ? (event) => {
                if (event.key !== 'Enter' && event.key !== ' ') return;
                event.preventDefault();
                activate();
              }
            : undefined
        }
      >
        <span className="process-kind" aria-hidden>
          <ProcessIcon kind={kind} />
        </span>
        <span className="process-body">
          <span className="process-label">{label}</span>
          {detail && (
            <Tip text={detail} side="top" wide>
              <span className="process-detail">{detail}</span>
            </Tip>
          )}
        </span>
        {/* The leading slot belongs to the kind, so identity never disappears.
            The state mark is only there when it needs attention; a clean finish
            is already said by the section the row sits in. */}
        {status !== 'completed' && <ProcessStatusMark status={status} />}
        {elapsed && <span className="process-time">{elapsed}</span>}
        {(expandable || navigates) && (
          <span className="process-caret" aria-hidden>
            {expandable ? (
              expanded ? (
                <ChevronDown size={13} />
              ) : (
                <ChevronRight size={13} />
              )
            ) : (
              <ChevronRight size={13} />
            )}
          </span>
        )}
      </div>
      {actions && <span className="process-actions">{actions}</span>}
    </div>
  );
}
