import { useEffect, useRef, useState } from 'react';
import type { QueueState } from '@hermit/protocol';
import { sessionReferencePlainText } from '@hermit/protocol/session-reference';
import { CornerDownLeftIcon, PencilIcon, XIcon } from './Icons';
import { Tip } from './ui/Tooltip';
import { t } from '@lingui/core/macro';

interface QueuePanelProps {
  queue: QueueState | null;
  running: boolean;
  onStop: () => void;
  onEditQueue: (itemId: string, text: string) => void;
  onRemoveQueue: (itemId: string) => void;
  onSendQueueNow: (itemId?: string) => void;
  onResumeQueue: () => void;
}

/**
 * The editable queue inside an idle composer: edit/remove/send now plus the
 * pause and resume controls. When another writer owns the session the dock is
 * replaced by the read-only strip below, so no write action is rendered there.
 */
export function QueuePanel({
  queue,
  running,
  onStop,
  onEditQueue,
  onRemoveQueue,
  onSendQueueNow,
  onResumeQueue,
}: QueuePanelProps) {
  const queueItems = queue?.items ?? [];
  const [expandedQueue, setExpandedQueue] = useState(false);
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const editRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (!editing) return;
    const timer = window.setTimeout(() => {
      editRef.current?.focus();
      editRef.current?.select();
    }, 20);
    return () => window.clearTimeout(timer);
  }, [editing?.id]);

  // A removed item must not leave an edit box open against a dead id.
  useEffect(() => {
    if (editing && !queueItems.some((item) => item.id === editing.id)) setEditing(null);
  }, [editing, queueItems]);

  if (queueItems.length === 0) return null;
  const shownQueue = expandedQueue ? queueItems : queueItems.slice(0, 3);
  const hiddenQueue = queueItems.length - shownQueue.length;

  return (
    <div className="queue-panel">
      <div className="queue-head">
        <span className="queue-title">
          <span className="queue-dot" />
          {t`队列`} {queueItems.length}
          {queue?.paused && <span className="queue-paused">{t`已暂停`}</span>}
        </span>
        <div className="queue-head-actions">
          {queue?.paused ? (
            <button className="queue-text-btn" onClick={onResumeQueue}>
              {t`继续`}
            </button>
          ) : running ? (
            <button className="queue-text-btn" onClick={onStop}>
              {t`暂停`}
            </button>
          ) : null}
        </div>
      </div>
      <div className="queue-list hm-scroll-reserve">
        {shownQueue.map((item) => (
          <div className="queue-item" key={item.id}>
            {editing?.id === item.id ? (
              <textarea
                ref={editRef}
                className="queue-edit"
                rows={2}
                value={editing.text}
                onChange={(event) => setEditing({ id: item.id, text: event.target.value })}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.shiftKey) {
                    event.preventDefault();
                    const text = editing.text.trim();
                    if (text) onEditQueue(item.id, text);
                    setEditing(null);
                  } else if (event.key === 'Escape') {
                    event.preventDefault();
                    setEditing(null);
                  }
                }}
              />
            ) : (
              <span className="queue-text">{item.text ? sessionReferencePlainText(item.text) : t`（图片）`}</span>
            )}
            <div className="queue-item-actions">
              {editing?.id === item.id ? (
                <>
                  <button
                    onClick={() => {
                      const text = editing.text.trim();
                      if (text) onEditQueue(item.id, text);
                      setEditing(null);
                    }}
                  >
                    {t`保存`}
                  </button>
                  <button onClick={() => setEditing(null)}>{t`取消`}</button>
                </>
              ) : (
                <>
                  <Tip text={t`立即发送（打断当前轮次）`} side="top">
                    <button onClick={() => onSendQueueNow(item.id)} aria-label={t`立即发送`}>
                      <CornerDownLeftIcon size={13} />
                    </button>
                  </Tip>
                  <Tip text={t`编辑`} side="top">
                    <button onClick={() => setEditing({ id: item.id, text: item.text })} aria-label={t`编辑排队消息`}>
                      <PencilIcon size={13} />
                    </button>
                  </Tip>
                  <Tip text={t`删除`} side="top">
                    <button onClick={() => onRemoveQueue(item.id)} aria-label={t`删除排队消息`}>
                      <XIcon size={13} />
                    </button>
                  </Tip>
                </>
              )}
            </div>
          </div>
        ))}
      </div>
      {hiddenQueue > 0 && (
        <button className="queue-more" onClick={() => setExpandedQueue(true)}>
          {t`显示更多（${hiddenQueue}）`}
        </button>
      )}
      {expandedQueue && queueItems.length > 3 && (
        <button className="queue-more" onClick={() => setExpandedQueue(false)}>
          {t`收起`}
        </button>
      )}
    </div>
  );
}

/**
 * The queue under another writer's control: count, first summary and the
 * paused label only. Continuing or sending now would write to the session the
 * other writer owns, so those controls appear again only after control leaves.
 */
export function QueueReadOnlyStrip({ queue }: { queue: QueueState | null }) {
  const queueItems = queue?.items ?? [];
  if (queueItems.length === 0) return null;
  const first = queueItems[0];
  const summary = first?.text ? sessionReferencePlainText(first.text) : t`（图片）`;
  return (
    <div className="queue-strip">
      <span className="queue-title">
        <span className="queue-dot" />
        {t`队列`} {queueItems.length}
      </span>
      <span className="queue-paused">{t`已暂停`}</span>
      <span className="queue-text">{summary}</span>
    </div>
  );
}
