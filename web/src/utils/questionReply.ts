import type { Item } from '@hermit/protocol';
import { t } from '@lingui/core/macro';
import { parseQuestionAnswer, visibleAskOptions } from './questions';

type QuestionItem = Extract<Item, { kind: 'question' }>;

/** One choice the reader could have picked. */
export interface QuestionReplyOption {
  label: string;
  description: string;
}

/** One asked question with the choices and what the reader answered. */
export interface QuestionReplyPair {
  /** The model's short heading, empty when it adds nothing. */
  header: string;
  question: string;
  /** The choices on offer, minus the free-text escape hatch. */
  options: QuestionReplyOption[];
  /** Selected labels followed by a free-text answer, in display order. */
  answers: string[];
  /** Per-question note Claude Code stores beside the answer. */
  notes: string;
}

/**
 * `waiting` is an external writer blocked on this call; `answered` covers a
 * batch with at least one answer or note; `skipped` and `rejected` are the
 * whole-batch outcomes; `unanswered` is an interrupted call with no result and
 * no writer waiting, which the transcript does not show.
 */
export type QuestionState = 'waiting' | 'answered' | 'skipped' | 'rejected' | 'unanswered';

export interface QuestionReply {
  state: QuestionState;
  pairs: QuestionReplyPair[];
  /** Questions with an answer or a note. */
  answered: number;
  total: number;
}

/**
 * Pair each asked question with the answer the reader gave. One derivation
 * serves the transcript row and the static export, so the two surfaces cannot
 * disagree about which labels were selected and which text was typed.
 */
export function questionReply(item: QuestionItem, pending: boolean): QuestionReply {
  const pairs = item.questions.map((question): QuestionReplyPair => {
    const values = parseQuestionAnswer(item.answers?.[question.question] ?? '', question.multiSelect);
    const visible = visibleAskOptions(question.options);
    const labels = new Set(visible.map((option) => option.label));
    return {
      header: question.header?.trim() ?? '',
      question: question.question,
      options: visible.map((option) => ({ label: option.label, description: option.description })),
      answers: [...values.filter((value) => labels.has(value)), ...values.filter((value) => !labels.has(value))],
      notes: item.annotations?.[question.question]?.notes?.trim() ?? '',
    };
  });
  const answered = pairs.filter((pair) => pair.answers.length > 0 || pair.notes !== '').length;
  const state: QuestionState = item.rejected
    ? 'rejected'
    : answered > 0
      ? 'answered'
      : pending && !item.skipped
        ? 'waiting'
        : item.skipped
          ? 'skipped'
          : 'unanswered';
  return { state, pairs, answered, total: pairs.length };
}

/**
 * How a question with no answer reads. A cancelled batch keeps its questions;
 * labelling them "unanswered" would say the reader ignored a prompt they chose
 * to cancel, so the same words as the export apply here.
 */
export function blankAnswerLabel(state: QuestionState): string {
  return state === 'skipped' ? t`已跳过` : state === 'rejected' ? t`已取消提问` : t`未回答`;
}
