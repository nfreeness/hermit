import type { UserQuestion } from '@hermit/protocol';
import { visibleAskOptions } from './questions.ts';

/**
 * Claude Code's review step exists for every question set except a single
 * single-select question, where picking an option *is* the answer. The rule is
 * `hideSubmitTab = questions.length === 1 && !questions[0].multiSelect`.
 */
export function needsReview(questions: UserQuestion[]): boolean {
  return questions.length > 1 || questions[0]?.multiSelect === true;
}

/** A single-select pick answers and moves on; multi-select waits for a submit. */
export function advancesOnPick(question: UserQuestion): boolean {
  return !question.multiSelect;
}

/**
 * The side-by-side option/preview layout — and the only place Claude Code
 * offers per-question notes — is for single-select questions whose options
 * carry a preview.
 */
export function hasPreviewPanel(question: UserQuestion): boolean {
  return !question.multiSelect && question.options.some((option) => Boolean(option.preview?.trim()));
}

/** Options the card actually draws; model-provided "Other" rows are dropped. */
export function optionCount(question: UserQuestion): number {
  return visibleAskOptions(question.options).length;
}

/** Row numbers after the options: Other is `N + 1`, Chat about this `N + 2`. */
export function otherRowNumber(question: UserQuestion): number {
  return optionCount(question) + 1;
}

export function chatRowNumber(question: UserQuestion): number {
  return optionCount(question) + 2;
}
