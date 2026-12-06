import { useEffect, useMemo, useRef, useState } from 'react';
import type { PendingQuestion } from '@hermit/protocol';
import { buildQuestionAnswers, visibleAskOptions, type AnswerDraft } from '../utils/questions';
import { advancesOnPick, chatRowNumber, hasPreviewPanel, needsReview, otherRowNumber } from '../utils/questionFlow';
import { loadQuestionDraft, saveQuestionDraft, clearQuestionDraft, type WizardDraft } from '../state/questionDrafts';
import { Button } from './ui/Button';
import { Tip } from './ui/Tooltip';
import { Textarea } from './ui/Textarea';
import { Markdown } from './Markdown';
import { QuestionReviewList, type QuestionReviewEntry } from './QuestionReview';
import { CheckIcon, ChevronDown, ChevronUpIcon, PlusIcon } from './Icons';
import { t } from '@lingui/core/macro';

type Annotations = Record<string, { preview?: string; notes?: string }>;

interface Props {
  questions: PendingQuestion[];
  /**
   * The runtime reads the picks back when the user declines to answer
   * ("Chat about this"). Without it the row is absent: declining then means
   * abandoning the question, not discussing it.
   */
  canChat: boolean;
  onAnswer: (requestId: string, answers: Record<string, string> | null, annotations?: Annotations) => void;
  /** Esc / 取消, and the "Chat about this" row. */
  onReject: (
    requestId: string,
    kind?: 'chat',
    answers?: Record<string, string> | null,
    annotations?: Annotations,
  ) => void;
}

function blankAnswer(): AnswerDraft {
  return { selected: [], custom: '', notes: '' };
}

function hasResponse(answer: AnswerDraft | undefined): boolean {
  if (!answer || answer.skipped) return false;
  return answer.selected.length > 0 || answer.custom.trim().length > 0 || answer.notes.trim().length > 0;
}

export function QuestionWizard({ questions, canChat, onAnswer, onReject }: Props) {
  const pending = questions[0];
  if (!pending) return null;
  return (
    <QuestionWizardBody
      key={pending.requestId}
      pending={pending}
      canChat={canChat}
      onAnswer={onAnswer}
      onReject={onReject}
    />
  );
}

function QuestionWizardBody({
  pending,
  canChat,
  onAnswer,
  onReject,
}: {
  pending: PendingQuestion;
  canChat: boolean;
  onAnswer: Props['onAnswer'];
  onReject: Props['onReject'];
}) {
  const list = pending.questions;
  // A single single-select question submits on pick; everything else has a
  // review step, exactly like Claude Code's `hideSubmitTab`.
  const reviewEnabled = needsReview(list);
  const maxIndex = reviewEnabled ? list.length : Math.max(0, list.length - 1);
  const [draft, setDraft] = useState<WizardDraft>(() => {
    const saved = loadQuestionDraft(pending.requestId);
    const savedIndex = Number.isFinite(saved.currentIndex) ? saved.currentIndex : 0;
    return {
      ...saved,
      currentIndex: Math.max(0, Math.min(savedIndex, maxIndex)),
    };
  });
  const [submitting, setSubmitting] = useState(false);
  const [minimized, setMinimized] = useState(false);
  const [customOpen, setCustomOpen] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);
  const [previewIndex, setPreviewIndex] = useState(0);
  // On a touch screen a pick cannot also be a commit: the option is selected
  // first so its preview is readable, and the footer submits.
  const [coarsePointer] = useState(
    () =>
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(pointer: coarse)').matches,
  );
  const rootRef = useRef<HTMLDivElement | null>(null);
  const customRef = useRef<HTMLTextAreaElement | null>(null);
  const notesRef = useRef<HTMLTextAreaElement | null>(null);
  const draftRef = useRef(draft);
  const settledRef = useRef(false);
  draftRef.current = draft;

  const index = Math.min(draft.currentIndex, maxIndex);
  const reviewing = reviewEnabled && index >= list.length;
  const question = reviewing ? undefined : list[index];
  const options = useMemo(() => (question ? visibleAskOptions(question.options) : []), [question]);
  const answer = draft.answers[index] ?? blankAnswer();
  const previewPanel = question ? hasPreviewPanel(question) : false;
  const previewText = previewPanel ? (options[previewIndex]?.preview ?? '') : '';
  // A single single-select question normally commits on pick. Once the user
  // opens the free-text field (or the model gave no options at all), picking no
  // longer applies, so the card needs an explicit commit button.
  const customAnswerActive = customOpen || answer.custom.trim().length > 0 || options.length === 0;

  useEffect(() => {
    saveQuestionDraft(draft);
  }, [draft]);

  useEffect(() => {
    const existing = draft.answers[index];
    setCustomOpen(Boolean(existing?.custom));
    setNotesOpen(Boolean(existing?.notes));
    setPreviewIndex(0);
    // Only when the page changes.
  }, [index, pending.requestId]);

  useEffect(() => {
    if (submitting) return;
    // Keep the card focusable so 1..N / arrows / Enter work without a click.
    rootRef.current?.focus({ preventScroll: true });
  }, [index, pending.requestId, submitting, minimized]);

  useEffect(() => {
    if (!customOpen) return;
    const timer = window.setTimeout(() => customRef.current?.focus(), 30);
    return () => window.clearTimeout(timer);
  }, [customOpen]);

  useEffect(() => {
    if (options.length > 0) return;
    const timer = window.setTimeout(() => customRef.current?.focus(), 30);
    return () => window.clearTimeout(timer);
  }, [index, options.length]);

  useEffect(() => {
    return () => {
      // A resolved question clears its draft; unresolved sessions keep it.
      // `settledRef` survives the 8s fallback, which only re-enables the UI.
      if (settledRef.current) clearQuestionDraft(pending.requestId);
    };
  }, [pending.requestId]);

  /** Write the answer for this page and move to `nextIndex` in one update. */
  const applyAnswer = (patch: Partial<AnswerDraft>, nextIndex: number): WizardDraft => {
    const current = draftRef.current;
    const next: WizardDraft = {
      ...current,
      currentIndex: Math.max(0, Math.min(nextIndex, maxIndex)),
      answers: {
        ...current.answers,
        [index]: { ...(current.answers[index] ?? blankAnswer()), ...patch },
      },
    };
    draftRef.current = next;
    setDraft(next);
    return next;
  };

  const jump = (nextIndex: number) => {
    if (submitting) return;
    const clamped = Math.max(0, Math.min(nextIndex, maxIndex));
    const next = { ...draftRef.current, currentIndex: clamped };
    draftRef.current = next;
    setDraft(next);
  };

  const submitDraft = (next: WizardDraft) => {
    if (submitting) return;
    const built = buildQuestionAnswers(list, next.answers);
    settledRef.current = true;
    setSubmitting(true);
    onAnswer(pending.requestId, built.answers, built.annotations);
    // question_resolved unmounts us; this only recovers from a lost request.
    window.setTimeout(() => setSubmitting(false), 8000);
  };

  const submit = () => submitDraft(draftRef.current);

  const reject = (kind?: 'chat') => {
    if (submitting) return;
    const built = buildQuestionAnswers(list, draftRef.current.answers);
    settledRef.current = true;
    setSubmitting(true);
    onReject(
      pending.requestId,
      kind,
      kind === 'chat' ? built.answers : undefined,
      kind === 'chat' ? built.annotations : undefined,
    );
    window.setTimeout(() => setSubmitting(false), 8000);
  };

  const afterPickIndex = () => (reviewEnabled ? Math.min(index + 1, list.length) : index);

  const pickOption = (label: string, optionIndex: number) => {
    if (submitting || !question) return;
    setPreviewIndex(optionIndex);
    if (!advancesOnPick(question)) {
      const selected = answer.selected.includes(label)
        ? answer.selected.filter((item) => item !== label)
        : [...answer.selected, label];
      applyAnswer({ selected, skipped: false }, index);
      rootRef.current?.focus({ preventScroll: true });
      return;
    }
    const next = applyAnswer({ selected: [label], custom: '', skipped: false }, afterPickIndex());
    setCustomOpen(false);
    if (reviewEnabled) {
      rootRef.current?.focus({ preventScroll: true });
      return;
    }
    if (previewPanel && coarsePointer) {
      // Touch: keep the card open so the preview can be read; the footer
      // button is the commit.
      rootRef.current?.focus({ preventScroll: true });
      return;
    }
    submitDraft(next);
  };

  /** Skip this page: clear its draft and move on without an answer. */
  const skipQuestion = () => {
    if (submitting || !reviewEnabled || !question || question.multiSelect) return;
    applyAnswer({ ...blankAnswer(), skipped: true }, afterPickIndex());
    rootRef.current?.focus({ preventScroll: true });
  };

  const onCustomChange = (value: string) => {
    if (!question) return;
    if (question.multiSelect) {
      applyAnswer({ custom: value, skipped: false }, index);
      return;
    }
    applyAnswer({ custom: value, selected: [], skipped: false }, index);
  };

  const openCustom = () => {
    if (!question || submitting) return;
    setCustomOpen(true);
  };

  const toggleCustom = () => {
    if (!question || submitting) return;
    if (customOpen && !answer.custom.trim()) {
      setCustomOpen(false);
      return;
    }
    // Opening the field must not drop an option the user already picked;
    // `onCustomChange` clears it once they actually type.
    openCustom();
  };

  /** Enter in the free-text field: a single-select answer moves on. */
  const commitCustom = () => {
    if (!question || question.multiSelect) return;
    // Enter with nothing picked is not an answer; Claude Code's pointer
    // always sits on an option, so its Enter never submits an empty reply.
    // A note alone is a valid answer (the CLI records "no option selected").
    if (answer.selected.length === 0 && !answer.custom.trim() && !answer.notes.trim()) {
      return;
    }
    const next = applyAnswer({}, afterPickIndex());
    if (reviewEnabled) rootRef.current?.focus({ preventScroll: true });
    else submitDraft(next);
  };

  /** ⌘/Ctrl+Enter inside the note field: notes-only answers are allowed. */
  const commitFromNotes = () => {
    if (!question || submitting) return;
    if (question.multiSelect) {
      next();
      return;
    }
    commitCustom();
  };

  const openNotes = () => {
    setNotesOpen(true);
    window.setTimeout(() => notesRef.current?.focus(), 30);
  };

  const toggleNotes = () => {
    if (notesOpen) {
      setNotesOpen(false);
      return;
    }
    openNotes();
  };

  const next = () => {
    if (submitting) return;
    if (reviewing) {
      submit();
      return;
    }
    jump(index + 1);
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return;
    // ⌘/Ctrl/Alt combos belong to the app (⌘K, ⌘F, …), never to the card.
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target as HTMLElement;
    const editing = target.tagName === 'TEXTAREA' || target.tagName === 'INPUT' || target.isContentEditable;

    if (event.key === 'Escape') {
      if (editing) {
        target.blur();
        // Keep the card's own shortcuts alive after leaving the field.
        rootRef.current?.focus({ preventScroll: true });
        return;
      }
      if (!submitting) {
        event.preventDefault();
        reject();
      }
      return;
    }

    if (editing) {
      if (event.key === 'Enter' && !event.shiftKey && target === customRef.current && !question?.multiSelect) {
        event.preventDefault();
        commitCustom();
      }
      return;
    }

    // A focused button already activates on Enter/Space; let it, instead of
    // also treating the same key as the card's "next" shortcut.
    if (
      (event.key === 'Enter' || event.key === ' ') &&
      target.closest('button, a, [role="button"], [role="radio"], [role="checkbox"]')
    ) {
      return;
    }

    if (reviewEnabled && list.length > 1) {
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        jump(index - 1);
        return;
      }
      if (event.key === 'ArrowRight') {
        event.preventDefault();
        jump(index + 1);
        return;
      }
    }

    if (question && previewPanel && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      event.preventDefault();
      const step = event.key === 'ArrowUp' ? -1 : 1;
      setPreviewIndex((current) => Math.max(0, Math.min(current + step, options.length - 1)));
      return;
    }

    if (question && previewPanel && (event.key === 'n' || event.key === 'N')) {
      event.preventDefault();
      openNotes();
      return;
    }

    if (event.key === 'Enter') {
      event.preventDefault();
      if (reviewing) submit();
      else if (question?.multiSelect) next();
      else if (question) commitCustom();
      return;
    }

    const match = /^([1-9])$/.exec(event.key);
    if (match && question) {
      const row = Number(match[1]);
      if (row <= options.length) {
        event.preventDefault();
        pickOption(options[row - 1]!.label, row - 1);
        return;
      }
      if (row === otherRowNumber(question)) {
        event.preventDefault();
        openCustom();
        return;
      }
      if (row === chatRowNumber(question)) {
        if (!canChat) return;
        event.preventDefault();
        reject('chat');
      }
    }
  };

  if (minimized) {
    return (
      <div
        className="question-wizard"
        ref={rootRef}
        tabIndex={-1}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || submitting) return;
          if (event.metaKey || event.ctrlKey || event.altKey) return;
          event.preventDefault();
          reject();
        }}
      >
        <div className="question-minimized-bar">
          <button
            type="button"
            className="question-minimized-main"
            onClick={() => setMinimized(false)}
            disabled={submitting}
            aria-label={t`恢复提问`}
          >
            <span className="question-minimized-title">{t`正在提问`}</span>
            <span className="question-minimized-meta">{reviewing ? t`预览回答` : `${index + 1} / ${list.length}`}</span>
          </button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => reject()}
            disabled={submitting}
            aria-label={t`取消提问，不提交任何答案`}
          >
            {t`取消提问`}
          </Button>
          <button
            type="button"
            className="question-minimized-icon"
            onClick={() => setMinimized(false)}
            disabled={submitting}
            aria-label={t`恢复提问`}
          >
            <ChevronUpIcon size={16} />
          </button>
        </div>
      </div>
    );
  }

  const answeredCount = list.filter((_, itemIndex) => hasResponse(draft.answers[itemIndex])).length;
  const reviewReady = list.every((_, itemIndex) => hasResponse(draft.answers[itemIndex]));
  const reviewEntries: QuestionReviewEntry[] = list.map((item, itemIndex) => {
    const saved = draft.answers[itemIndex];
    const visible = visibleAskOptions(item.options);
    return {
      question: item,
      selected: saved
        ? visible.filter((option) => saved.selected.includes(option.label)).map((option) => option.label)
        : [],
      custom: saved?.custom ?? '',
      notes: saved?.notes ?? '',
      skipped: saved?.skipped,
    };
  });
  const last = index === list.length - 1;

  return (
    <div className="question-wizard" ref={rootRef} tabIndex={-1} onKeyDown={onKeyDown}>
      <div className={`question-card ${submitting ? 'submitting' : ''}`}>
        <div className="question-head">
          <div className="question-head-main">
            <span className="question-icon" aria-hidden>
              ?
            </span>
            <span className="question-kicker">{t`提问`}</span>
          </div>
          {reviewEnabled && (
            <div className="ask-dots" role="group" aria-label={t`问题导航`}>
              {list.map((item, itemIndex) => {
                const current = !reviewing && itemIndex === index;
                const done = hasResponse(draft.answers[itemIndex]);
                return (
                  <Tip key={`${item.question}:${itemIndex}`} text={item.header || undefined}>
                    <button
                      type="button"
                      className={`ask-dot ${current ? 'current' : ''} ${done ? 'answered' : ''}`}
                      aria-label={item.header ? `${itemIndex + 1}. ${item.header}` : t`第 ${itemIndex + 1} 题`}
                      aria-current={current ? 'step' : undefined}
                      disabled={submitting}
                      onClick={() => jump(itemIndex)}
                    />
                  </Tip>
                );
              })}
              <button
                type="button"
                className={`ask-dot ${reviewing ? 'current' : ''} ${reviewReady ? 'answered' : ''}`}
                aria-label={t`预览回答`}
                aria-current={reviewing ? 'step' : undefined}
                disabled={submitting}
                onClick={() => jump(list.length)}
              />
            </div>
          )}
          <div className="question-head-right">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => reject()}
              disabled={submitting}
              aria-label={t`取消提问，不提交任何答案`}
            >
              {t`取消提问`}
            </Button>
            <button
              type="button"
              className="question-minimize"
              onClick={() => setMinimized(true)}
              disabled={submitting}
              aria-label={t`最小化提问`}
            >
              <ChevronDown size={16} />
            </button>
          </div>
        </div>

        {/* The option rows reach past the text column with a negative margin;
            a reserved gutter would clip that overhang on one side. */}
        <div className="question-body hm-scroll-auto">
          {reviewing ? (
            <>
              <h3 className="ask-question">{t`预览回答`}</h3>
              <p className="question-review-hint">{t`确认无误后提交。点击“编辑”回到对应题目修改。`}</p>
              <QuestionReviewList entries={reviewEntries} editable onEdit={(itemIndex) => jump(itemIndex)} />
            </>
          ) : (
            <>
              <h3 className="ask-question">
                {question?.question}
                {question?.multiSelect && <span className="ask-multi">{t`多选`}</span>}
              </h3>

              <div className={previewPanel ? 'ask-split' : undefined}>
                <div className="ask-options" role={question?.multiSelect ? 'group' : 'radiogroup'}>
                  {options.map((option, optionIndex) => {
                    const checked = answer.selected.includes(option.label);
                    return (
                      <button
                        key={`${option.label}-${optionIndex}`}
                        type="button"
                        className={`ask-option ${checked ? 'selected' : ''}`}
                        role={question?.multiSelect ? 'checkbox' : 'radio'}
                        aria-checked={checked}
                        disabled={submitting}
                        onMouseEnter={previewPanel ? () => setPreviewIndex(optionIndex) : undefined}
                        onFocus={previewPanel ? () => setPreviewIndex(optionIndex) : undefined}
                        onClick={() => pickOption(option.label, optionIndex)}
                      >
                        <span className={`ask-marker ${checked ? 'checked' : ''}`}>
                          {question?.multiSelect && checked ? <CheckIcon size={12} /> : optionIndex + 1}
                        </span>
                        <span className="ask-option-body">
                          <span className="ask-option-label">{option.label}</span>
                          {option.description && <span className="ask-option-desc">{option.description}</span>}
                        </span>
                      </button>
                    );
                  })}

                  {options.length > 0 && (
                    <button
                      type="button"
                      className={`ask-option ask-option-other ${
                        answer.custom.trim() ? 'selected' : ''
                      } ${customOpen ? 'open' : ''}`}
                      aria-expanded={customOpen}
                      disabled={submitting}
                      onClick={toggleCustom}
                    >
                      <span className={`ask-marker ${question?.multiSelect && answer.custom.trim() ? 'checked' : ''}`}>
                        {question?.multiSelect && answer.custom.trim() ? (
                          <CheckIcon size={12} />
                        ) : question ? (
                          otherRowNumber(question)
                        ) : (
                          options.length + 1
                        )}
                      </span>
                      <span className="ask-option-body">
                        <span className="ask-option-label">{t`其他`}</span>
                        <span className="ask-option-desc">{t`输入自定义回答`}</span>
                      </span>
                    </button>
                  )}

                  {customOpen && (
                    <div className="ask-custom-field">
                      <Textarea
                        ref={customRef}
                        className="ask-field"
                        value={answer.custom}
                        rows={2}
                        maxLength={2000}
                        placeholder={t`输入你的回答…`}
                        disabled={submitting}
                        onChange={(event) => onCustomChange(event.target.value)}
                        onKeyDown={(event) => {
                          if (
                            event.key === 'Enter' &&
                            !event.shiftKey &&
                            !event.nativeEvent.isComposing &&
                            !question?.multiSelect
                          ) {
                            event.preventDefault();
                            event.stopPropagation();
                            commitCustom();
                          }
                        }}
                      />
                    </div>
                  )}

                  {canChat && options.length > 0 && question && (
                    <>
                      <div className="ask-chat-sep" aria-hidden="true" />
                      <button
                        type="button"
                        className="ask-chat-row"
                        disabled={submitting}
                        onClick={() => reject('chat')}
                      >
                        <span className="ask-marker ask-marker-chat">{chatRowNumber(question)}</span>
                        <span className="ask-option-body">
                          <span className="ask-option-label">
                            {list.length > 1 ? t`和助手讨论这些问题` : t`和助手讨论`}
                          </span>
                          <span className="ask-option-desc">{t`不回答，回到对话里说明`}</span>
                        </span>
                      </button>
                    </>
                  )}
                </div>

                {previewPanel && (
                  <div className="ask-preview">
                    <div className="ask-preview-body hm-scroll-reserve">
                      {previewText ? <Markdown text={previewText} /> : <p className="ask-preview-empty">{t`无预览`}</p>}
                    </div>
                    <div className="ask-notes">
                      <button
                        type="button"
                        className="ask-notes-toggle"
                        onClick={toggleNotes}
                        aria-expanded={notesOpen}
                        disabled={submitting}
                      >
                        {notesOpen ? <ChevronDown size={12} /> : <PlusIcon size={12} />}
                        {answer.notes.trim() ? t`本题备注` : t`添加本题备注`}
                      </button>
                      {notesOpen && (
                        <Textarea
                          ref={notesRef}
                          className="ask-field ask-notes-field"
                          rows={2}
                          maxLength={2000}
                          value={answer.notes}
                          placeholder={t`补充说明（仅针对本题）`}
                          disabled={submitting}
                          onChange={(event) => applyAnswer({ notes: event.target.value, skipped: false }, index)}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                              event.preventDefault();
                              event.stopPropagation();
                              commitFromNotes();
                            }
                          }}
                        />
                      )}
                    </div>
                  </div>
                )}
              </div>

              {options.length === 0 && (
                <Textarea
                  ref={customRef}
                  className="ask-field ask-field-standalone"
                  value={answer.custom}
                  rows={3}
                  maxLength={2000}
                  placeholder={t`输入你的回答…`}
                  disabled={submitting}
                  onChange={(event) => onCustomChange(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                      event.preventDefault();
                      event.stopPropagation();
                      commitCustom();
                    }
                  }}
                />
              )}
            </>
          )}
        </div>

        {reviewing ? (
          <div className="question-foot">
            <div className="question-foot-hint">
              <span>
                {answeredCount} / {list.length} {t`题已回答`}
              </span>
            </div>
            <div className="question-foot-actions">
              {submitting && <span className="ask-submitting">{t`提交中…`}</span>}
              <Button size="sm" onClick={() => jump(list.length - 1)} disabled={submitting}>
                {t`返回修改`}
              </Button>
              <Button size="sm" variant="primary" onClick={submit} disabled={submitting}>
                {t`提交`}
              </Button>
            </div>
          </div>
        ) : question?.multiSelect ? (
          <div className="question-foot">
            <div className="question-foot-hint">
              <span>
                1–{otherRowNumber(question)} {t`选择`}
              </span>
              <span>{last ? t`未选择可直接提交` : t`未选择可直接进入下一题`}</span>
              <span>↵ {last ? t`提交` : t`下一题`}</span>
            </div>
            <div className="question-foot-actions">
              {submitting && <span className="ask-submitting">{t`提交中…`}</span>}
              <Button size="sm" variant="primary" onClick={next} disabled={submitting}>
                {last ? t`提交` : t`下一题`}
              </Button>
            </div>
          </div>
        ) : reviewEnabled ? (
          <div className="question-foot">
            <div className="question-foot-hint">
              <span>{t`选择即下一题`}</span>
              <span>{t`Esc 取消`}</span>
            </div>
            <div className="question-foot-actions">
              <Button variant="ghost" size="sm" onClick={skipQuestion} disabled={submitting}>
                {t`跳过此题`}
              </Button>
            </div>
          </div>
        ) : customAnswerActive || (previewPanel && coarsePointer) ? (
          <div className="question-foot">
            <div className="question-foot-hint">
              <span>
                {customAnswerActive
                  ? coarsePointer
                    ? t`输入后点提交`
                    : t`Enter 提交，Shift+Enter 换行`
                  : t`点选答案后提交`}
              </span>
            </div>
            <div className="question-foot-actions">
              {submitting && <span className="ask-submitting">{t`提交中…`}</span>}
              <Button size="sm" variant="primary" onClick={submit} disabled={submitting || !hasResponse(answer)}>
                {t`提交`}
              </Button>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
