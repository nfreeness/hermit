import { useEffect, useRef, useState } from 'react';
import type { BackgroundTaskInfo, TaskOutput as TaskOutputData } from '@hermit/protocol';
import { api } from '../../api';
import { copyTextToClipboard } from '../../utils/clipboard';
import { isNearBottom, selectionTouches, viewportMetrics } from '../../utils/scrollFollow';
import { CopyIcon } from '../Icons';
import type { ToastNotify } from '../ui/Toast';
import { t } from '@lingui/core/macro';

const OUTPUT_POLL_MS = 3_000;

function outputSize(bytes: number): string {
  if (!bytes) return '';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1)} KB`;
}

/**
 * A background task's body: the command it runs, then its output. Shared by
 * the task panel and the transcript's activity row, so the same task reads the
 * same way wherever it is opened — a short output is simply shown, and the
 * panel is for long or live streams, not for information the row can hold.
 *
 * The output is read on mount and polled only while the task is live, so a
 * settled row costs one request.
 */
export function TaskOutput({
  sessionId,
  task,
  version,
  compact = false,
  onToast,
}: {
  sessionId: string | null;
  task: BackgroundTaskInfo;
  /** Bumped by the panel when the list changes; the transcript has none. */
  version?: number;
  /** A transcript row caps the output shorter than the panel does. */
  compact?: boolean;
  onToast?: ToastNotify;
}) {
  const [output, setOutput] = useState<TaskOutputData | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'none'>('loading');
  const [revision, setRevision] = useState(0);
  const bodyRef = useRef<HTMLPreElement | null>(null);
  /** Keep the tail pinned only while the reader has not scrolled up. */
  const stickToBottom = useRef(true);
  const hasStream = task.taskType === 'local_bash' || task.taskType === 'monitor';
  const live = task.status === 'running';

  useEffect(() => {
    if (!sessionId || !hasStream) {
      setOutput(null);
      setState('none');
      return;
    }
    let cancelled = false;
    setState((current) => (current === 'ready' ? current : 'loading'));
    void api
      .taskOutput(sessionId, task.taskId)
      .then((value) => {
        if (cancelled) return;
        setOutput(value);
        setState('ready');
      })
      .catch(() => {
        if (cancelled) return;
        setState((current) => (current === 'ready' ? current : 'none'));
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, task.taskId, hasStream, task.status, version, revision]);

  // Shell output is written while the task runs; read the tail again instead
  // of asking the server to broadcast every byte.
  useEffect(() => {
    if (!hasStream || !live) return;
    const timer = window.setInterval(() => setRevision((value) => value + 1), OUTPUT_POLL_MS);
    return () => window.clearInterval(timer);
  }, [hasStream, live]);

  useEffect(() => {
    const element = bodyRef.current;
    if (element && stickToBottom.current && !selectionTouches(element)) element.scrollTop = element.scrollHeight;
  }, [output?.output]);

  const copy = () => {
    if (!output?.output) return;
    void copyTextToClipboard(output.output).then((ok) =>
      onToast?.(ok ? t`已复制输出` : t`复制失败`, ok ? undefined : { tone: 'error' }),
    );
  };

  const copyCommand = () => {
    if (!task.command) return;
    void copyTextToClipboard(task.command).then((ok) =>
      onToast?.(ok ? t`已复制命令` : t`复制失败`, ok ? undefined : { tone: 'error' }),
    );
  };

  return (
    <>
      {task.command && (
        <div className="process-command">
          <span className="process-command-prompt" aria-hidden>
            $
          </span>
          <code>{task.command}</code>
          <button className="btn-icon" onClick={copyCommand} aria-label={t`复制命令`}>
            <CopyIcon size={12} />
          </button>
        </div>
      )}
      {!hasStream ? (
        <div className="process-expand-hint">{t`这个任务没有命令输出`}</div>
      ) : state === 'loading' && !output ? (
        <div className="process-expand-hint">{t`读取输出…`}</div>
      ) : state === 'none' || !output ? (
        <div className="process-expand-hint">{t`输出不可用`}</div>
      ) : (
        <>
          <div className="process-output-meta">
            <span>
              {live ? t`实时输出` : t`输出`}
              {outputSize(output.totalBytes) ? ` · ${outputSize(output.totalBytes)}` : ''}
            </span>
            <button className="btn-icon" onClick={copy} aria-label={t`复制输出`}>
              <CopyIcon size={12} />
            </button>
          </div>
          {output.truncated && <div className="process-output-note">{t`……较早的输出已丢弃……`}</div>}
          <pre
            className={`process-output-body inline${compact ? ' compact' : ''} hm-scroll-reserve`}
            ref={bodyRef}
            // The <pre> mounts after the first output arrives, so a mount-time
            // listener would never attach. Read the reader's position here.
            onScroll={(event) => {
              const element = event.currentTarget;
              if (selectionTouches(element)) {
                stickToBottom.current = false;
                return;
              }
              stickToBottom.current = isNearBottom(viewportMetrics(element), 24);
            }}
          >
            {output.output || t`（暂无输出）`}
          </pre>
        </>
      )}
    </>
  );
}
