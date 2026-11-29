import { useEffect, useRef, useState } from 'react';
import type { ServerErrorCode } from '@hermit/protocol';
import { ArrowUpIcon, SideChatIcon } from '../Icons';
import { Markdown } from '../Markdown';
import { t } from '@lingui/core/macro';
import { useLocale } from '../../i18n/LocaleProvider';
import { errorText } from '../../i18n/server-errors';
import { isNearBottom, selectionTouches, viewportMetrics } from '../../utils/scrollFollow';

export interface SideChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  /** Raw server fallback; `code` and `detail` let the panel re-translate it. */
  error?: string;
  code?: ServerErrorCode;
  detail?: string;
}

export interface SideChatState {
  messages: SideChatMessage[];
  pending: boolean;
  activeRequestId: string | null;
}

export function SideChatTab({
  sessionId,
  chat,
  onAsk,
}: {
  sessionId: string | null;
  chat: SideChatState | null;
  onAsk: (text: string) => boolean;
}) {
  const [text, setText] = useState('');
  const scrollRef = useRef<HTMLDivElement | null>(null);
  /** Follow the latest side answer only while the reader has not scrolled up. */
  const stickToBottom = useRef(true);
  const disabled = !sessionId;
  useLocale();

  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    // A selection in the side chat owns the offset, like the transcript.
    if (selectionTouches(element)) {
      stickToBottom.current = false;
      return;
    }
    if (stickToBottom.current) element.scrollTop = element.scrollHeight;
  }, [chat?.messages, chat?.pending]);

  const send = () => {
    const value = text.trim();
    if (!value || disabled) return;
    if (onAsk(value)) setText('');
  };

  if (!sessionId) {
    return (
      <div className="rsb-placeholder">
        <SideChatIcon size={22} />
        <span>{t`先选择一个会话`}</span>
        <span className="rsb-placeholder-sub">{t`侧边提问会带上当前会话的上下文，但不会写回会话记录。`}</span>
      </div>
    );
  }

  const messages = chat?.messages ?? [];
  const pending = chat?.pending ?? false;

  return (
    <div className="sidechat-pane">
      <div className="sidechat-note">
        {t`等同 Claude Code 的`} <code>/btw</code>
        {t`：带上当前会话上下文，不写入会话记录，也不能调用工具。`}
      </div>
      <div
        className="sidechat-messages hm-scroll-reserve"
        ref={scrollRef}
        onScroll={(event) => {
          const element = event.currentTarget;
          if (selectionTouches(element)) {
            stickToBottom.current = false;
            return;
          }
          stickToBottom.current = isNearBottom(viewportMetrics(element), 24);
        }}
      >
        {messages.length === 0 ? (
          <div className="rsb-placeholder sidechat-empty">
            <SideChatIcon size={22} />
            <span>{t`问一个不打断当前会话的问题`}</span>
            <span className="rsb-placeholder-sub">{t`比如“这段代码里的锁是做什么的？”回答只显示在这里。`}</span>
          </div>
        ) : (
          messages.map((message) => (
            <div key={message.id} className={`sidechat-message ${message.role}`}>
              {message.role === 'assistant' ? (
                message.text ? (
                  <Markdown text={message.text} />
                ) : pending && message.id === chat?.activeRequestId ? (
                  <span className="sidechat-typing">{t`思考中…`}</span>
                ) : null
              ) : (
                <div className="sidechat-question">{message.text}</div>
              )}
              {message.error && (
                <div className="sidechat-error">{errorText(message.code, message.error, message.detail)}</div>
              )}
            </div>
          ))
        )}
        {pending && !messages.some((message) => message.id === chat?.activeRequestId && !message.text) && (
          <div className="sidechat-typing">{t`思考中…`}</div>
        )}
      </div>
      <div className="sidechat-composer">
        <textarea
          value={text}
          placeholder={t`问一个侧边问题…`}
          rows={1}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.shiftKey) {
              event.preventDefault();
              send();
            }
          }}
        />
        <button className="btn-icon" onClick={send} disabled={!text.trim() || pending} aria-label={t`发送侧边问题`}>
          <ArrowUpIcon size={14} />
        </button>
      </div>
    </div>
  );
}
