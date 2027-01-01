import { useEffect, useId, useRef } from 'react';
import type { Item } from '@hermit/protocol';
import { t } from '@lingui/core/macro';
import { ChevronDown, ChevronRight } from '../Icons';
import { Tip } from '../ui/Tooltip';
import { ProcessIcon } from './ProcessIcon';
import { blankAnswerLabel, questionReply, type QuestionReply } from '../../utils/questionReply';
import { questionItemKey, questionRowKey, useRowDisclosure, useTurnViewStore } from '../../state/turnView';

type QuestionItem = Extract<Item, { kind: 'question' }>;

/**
 * One AskUserQuestion call as a step of the work: the tool row names the ask
 * and its outcome, and the body keeps the question with the answer the reader
 * gave. The row joins the surrounding run, so it folds with the rest of the
 * turn's process instead of staying behind as a card.
 */
export function QuestionRow({ item, pending = false }: { item: QuestionItem; pending?: boolean }) {
  const store = useTurnViewStore();
  const rowKey = questionRowKey(questionItemKey(item));
  const [open, setOpen] = useRowDisclosure(store, rowKey);
  const bodyId = useId();
  const reply = questionReply(item, pending);
  // An external writer blocked on this ask is why the reader is here. Open once
  // so the question and its choices are visible without a click; a manual
  // collapse afterwards stays closed, including across a remount.
  const autoOpened = useRef(false);
  useEffect(() => {
    if (reply.state !== 'waiting' || autoOpened.current) return;
    autoOpened.current = true;
    if (store?.rowOpen(rowKey) !== undefined) return;
    setOpen(true);
  }, [reply.state, store, rowKey, setOpen]);
  // An interrupted call with no result and no writer waiting is not history.
  if (reply.state === 'unanswered') return null;
  const detail =
    reply.state === 'answered'
      ? t`${reply.answered}/${reply.total} 已回答`
      : reply.state === 'waiting'
        ? t`等待回答`
        : reply.state === 'rejected'
          ? t`已取消提问`
          : t`已跳过`;
  const toggle = () => setOpen(!open);
  return (
    <div className={`tool-card question-step${reply.state === 'waiting' ? ' waiting' : ''}${open ? ' open' : ''}`}>
      <div
        className="tool-head"
        role="button"
        tabIndex={0}
        aria-expanded={open}
        aria-controls={bodyId}
        aria-label={t`提问：${detail}`}
        onClick={toggle}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
          toggle();
        }}
      >
        <span className="tool-icon-slot" aria-hidden>
          <ProcessIcon kind="questions" />
        </span>
        <span className="tool-title">{t`提问`}</span>
        <span className="tool-dot" aria-hidden />
        <span className="tool-label-slot">
          <span className="tool-label">{detail}</span>
        </span>
        <span className="tool-caret" aria-hidden>
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </span>
      </div>
      {open && (
        <div className="tool-body" id={bodyId}>
          <div className="tool-body-card">
            <QuestionReplyCard reply={reply} />
          </div>
        </div>
      )}
    </div>
  );
}

/** The answer record: each question keeps the answer, note or outcome it got. */
function QuestionReplyCard({ reply }: { reply: QuestionReply }) {
  const waiting = reply.state === 'waiting';
  // A skipped batch was left as a whole; a rejected one was cancelled after
  // some answers, so only the first has "skipped" per question.
  const unanswered = blankAnswerLabel(reply.state);
  return (
    <div className="question-reply-card">
      {waiting && <p className="question-reply-note">{t`请在外部会话中回答；这里只显示问题，不会代替输入。`}</p>}
      <dl className="question-reply-pairs">
        {reply.pairs.map((pair, index) => (
          <div className="question-reply-pair" key={`${pair.question}:${index}`}>
            <dt className="question-reply-question">
              {pair.header && pair.header !== pair.question && (
                <span className="question-reply-header">{pair.header}</span>
              )}
              {pair.question}
            </dt>
            {waiting && pair.options.length > 0 && (
              <dd className="question-review-options">
                {pair.options.map((option) => (
                  <Tip key={option.label} text={option.description} side="top" wide>
                    <span className="question-review-chip">{option.label}</span>
                  </Tip>
                ))}
              </dd>
            )}
            {!waiting && (
              <dd className="question-reply-answer">
                {pair.answers.length > 0 ? (
                  pair.answers.map((answer, answerIndex) => (
                    <span className="question-reply-answer-line" key={`${answer}:${answerIndex}`}>
                      {answer}
                    </span>
                  ))
                ) : (
                  <span className="question-reply-skipped">{pair.notes ? t`未选择选项` : unanswered}</span>
                )}
                {pair.notes && (
                  <span className="question-reply-notes">
                    <span className="question-reply-notes-label">{t`本题备注`}</span>
                    {pair.notes}
                  </span>
                )}
              </dd>
            )}
          </div>
        ))}
      </dl>
    </div>
  );
}
