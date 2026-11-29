import type { Item, QuestionOption, UserQuestion } from '@hermit/protocol';

export interface AnswerDraft {
  selected: string[];
  custom: string;
  notes: string;
  /** The user pressed 跳过: no option, no custom text, no notes. */
  skipped?: boolean;
}

const FREE_TEXT_RE =
  /^(?:其他(?:答案|选项)?|其它(?:答案|选项)?|other|others|something else|その他|기타)(?=$|\s*[（(【[：:，,、.。\-—－…])/i;

/** The sentinel Claude Code records for a question answered with notes only. */
const NO_OPTION_SELECTED = '(no option selected)';

function isFreeTextAskOptionLabel(label: string): boolean {
  return FREE_TEXT_RE.test(label.trim());
}

/** Model-provided "Other" options are redundant: the host renders its own row. */
export function visibleAskOptions(options: QuestionOption[]): QuestionOption[] {
  return options.filter((option) => !isFreeTextAskOptionLabel(option.label));
}

interface BuiltAnswers {
  answers: Record<string, string> | null;
  annotations?: Record<string, { preview?: string; notes?: string }>;
}

/** Claude Code stores multi-select answers as a comma+space joined string. */
function encodeQuestionAnswer(selected: string[], custom: string, multiSelect: boolean): string {
  const trimmed = custom.trim();
  if (multiSelect) return [...selected, ...(trimmed ? [trimmed] : [])].join(', ');
  return trimmed || selected[0] || '';
}

export function buildQuestionAnswers(questions: UserQuestion[], drafts: Record<number, AnswerDraft>): BuiltAnswers {
  const answers: Record<string, string> = {};
  const annotations: Record<string, { preview?: string; notes?: string }> = {};
  questions.forEach((question, index) => {
    const draft = drafts[index];
    if (!draft || draft.skipped) return;
    const visible = visibleAskOptions(question.options);
    const selected = visible.filter((option) => draft.selected.includes(option.label));
    const value = encodeQuestionAnswer(
      selected.map((option) => option.label),
      draft.custom,
      question.multiSelect,
    );
    const notes = draft.notes.trim();
    // Claude Code accepts a notes-only response: it becomes
    // `"Q"="(no option selected)" notes: ...` in the tool result.
    if (value) answers[question.question] = value;
    else if (notes) answers[question.question] = NO_OPTION_SELECTED;
    const preview = value ? selected.find((option) => option.preview)?.preview : undefined;
    if (preview || notes) {
      annotations[question.question] = {
        ...(preview ? { preview } : {}),
        ...(notes ? { notes } : {}),
      };
    }
  });
  return {
    answers: Object.keys(answers).length > 0 ? answers : null,
    ...(Object.keys(annotations).length > 0 ? { annotations } : {}),
  };
}

/**
 * Claude Code stores a multi-select answer as a comma+space joined string and
 * a single-select answer as-is. A JSON array is also accepted. The notes-only
 * sentinel is not an option, so callers never see it.
 */
export function parseQuestionAnswer(raw: string, multiSelect: boolean): string[] {
  return parseRawAnswer(raw, multiSelect).filter((value) => value !== NO_OPTION_SELECTED);
}

function parseRawAnswer(raw: string, multiSelect: boolean): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      return parsed.map((item) => String(item).trim()).filter(Boolean);
    }
  } catch {
    // Not a JSON array.
  }
  if (!multiSelect) return [trimmed];
  return trimmed
    .split(/,\s*/)
    .map((part) => part.trim())
    .filter(Boolean);
}

type QuestionItem = Extract<Item, { kind: 'question' }>;

/**
 * A question row with no answer, note, skip or cancel is still open. Claude
 * Code writes the call into the transcript when it asks, so an external CLI
 * blocked on the question leaves exactly this shape behind.
 */
export function isOpenQuestion(item: QuestionItem): boolean {
  if (item.skipped || item.rejected) return false;
  return item.questions.every((question) => {
    const answer = item.answers?.[question.question] ?? '';
    const notes = item.annotations?.[question.question]?.notes ?? '';
    return !answer.trim() && !notes.trim();
  });
}

/**
 * The transcript's last AskUserQuestion, but only when it is still open.
 *
 * A session-level "external writer is waiting" flag is not enough: an older
 * unanswered question (the reader interrupted the tool before its result was
 * written) must not borrow the current wait. Looking at the last question only
 * keeps the read-only card on the call that is actually pending.
 */
export function lastOpenQuestionId(items: readonly Item[]): string | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item.kind !== 'question') continue;
    return isOpenQuestion(item) ? item.id : null;
  }
  return null;
}
