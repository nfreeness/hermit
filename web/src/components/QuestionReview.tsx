import type { UserQuestion } from '@hermit/protocol';
import { visibleAskOptions } from '../utils/questions';
import { CheckIcon } from './Icons';
import { Tip } from './ui/Tooltip';
import { t } from '@lingui/core/macro';

export interface QuestionReviewEntry {
  question: UserQuestion;
  /** Option labels the user picked (already matched against the option list). */
  selected: string[];
  /** Free-text answer that is not one of the options. */
  custom?: string;
  notes?: string;
  skipped?: boolean;
  /** The user cancelled or chose "Chat about this" instead of answering. */
  rejected?: boolean;
}

/**
 * The review step and the answered-question card share this list: every
 * question, every option, what was picked, and the per-question note.
 */
export function QuestionReviewList({
  entries,
  editable = false,
  onEdit,
}: {
  entries: QuestionReviewEntry[];
  editable?: boolean;
  onEdit?: (index: number) => void;
}) {
  return (
    <div className="question-review-list">
      {entries.map((entry, index) => {
        const options = visibleAskOptions(entry.question.options);
        const selected = new Set(entry.selected);
        const custom = entry.custom?.trim() ?? '';
        const notes = entry.notes?.trim() ?? '';
        const answered = entry.selected.length > 0 || custom.length > 0;
        return (
          <div className="question-review-item" key={`${entry.question.question}:${index}`}>
            <div className="question-review-q">
              <span className="question-review-q-text">
                {index + 1}. {entry.question.question}
              </span>
              {editable && (
                <button type="button" className="question-review-edit" onClick={() => onEdit?.(index)}>
                  {t`编辑`}
                </button>
              )}
            </div>
            <div className="question-review-options">
              {options.map((option) => {
                const on = selected.has(option.label);
                return (
                  <Tip key={option.label} text={option.description} side="top" wide>
                    <span className={`question-review-chip ${on ? 'selected' : ''}`}>
                      {on && <CheckIcon size={10} />}
                      {option.label}
                    </span>
                  </Tip>
                );
              })}
              {custom && (
                <span className="question-review-chip selected">
                  <CheckIcon size={10} />
                  {t`其他：`}
                  {custom}
                </span>
              )}
              {!answered && !notes && (
                <span className="question-review-chip unanswered">
                  {entry.rejected ? t`已取消` : entry.skipped ? t`已跳过` : t`未回答`}
                </span>
              )}
              {!answered && notes && <span className="question-review-chip unanswered">{t`未选择选项`}</span>}
            </div>
            {notes && (
              <div className="question-review-notes">
                <span className="question-review-notes-label">{t`本题备注`}</span>
                {notes}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
