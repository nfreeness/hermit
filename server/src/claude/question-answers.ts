import type { UserQuestion } from '@hermit/protocol';

/** Claude Code's placeholder for a question answered with notes only. */
const NO_OPTION_SELECTED = '(no option selected)';
/** Hermit's own placeholder inside the clarify message. */
const NO_ANSWER_PROVIDED = '(No answer provided)';

/**
 * "Chat about this" writes a different result shape: the tool call is denied
 * and the message lists what the user had picked so far.
 *
 *   Questions asked:
 *   <question>
 *   Answer: <answer or "(No answer provided)">
 *   User notes: <notes>
 *
 * Parsing it keeps the partial answers on the history card after a reload —
 * the live event carries them, but the transcript only has this text.
 */
function parseClarifyAnswers(text: string, questions: UserQuestion[]): ParsedQuestionAnswers | null {
  if (!/Questions asked:/i.test(text)) return null;
  const ANSWER = '\nAnswer: ';
  const NOTES = '\nUser notes: ';
  const found = questions
    .map((question) => ({ question, start: text.indexOf(`${question.question}${ANSWER}`) }))
    .filter((entry) => entry.start >= 0)
    .sort((a, b) => a.start - b.start);
  if (found.length === 0) return null;

  const answers: Record<string, string> = {};
  const annotations: Record<string, { notes?: string }> = {};
  found.forEach((entry, index) => {
    const end = index + 1 < found.length ? found[index + 1]!.start : text.length;
    let body = text.slice(entry.start + entry.question.question.length + ANSWER.length, end);
    const notesAt = body.indexOf(NOTES);
    if (notesAt >= 0) {
      const notes = body.slice(notesAt + NOTES.length).trim();
      body = body.slice(0, notesAt);
      if (notes) annotations[entry.question.question] = { notes };
    }
    const answer = body.trim();
    if (answer && answer !== NO_OPTION_SELECTED && answer !== NO_ANSWER_PROVIDED) {
      answers[entry.question.question] = answer;
    }
  });

  if (Object.keys(answers).length === 0 && Object.keys(annotations).length === 0) {
    return null;
  }
  return {
    ...(Object.keys(answers).length > 0 ? { answers } : {}),
    ...(Object.keys(annotations).length > 0 ? { annotations } : {}),
  };
}

interface ParsedQuestionAnswers {
  answers?: Record<string, string>;
  annotations?: Record<string, { preview?: string; notes?: string }>;
  skipped?: boolean;
}

/**
 * Parse the tool_result text Claude Code builds for AskUserQuestion:
 *
 *   "Question"="Answer" selected preview:
 *   <fragment> notes: ...
 *
 * A notes-only answer uses an unquoted sentinel:
 *
 *   "Question"=(no option selected) notes: ...
 *
 * Entries are joined with `, `; questions with neither an answer nor notes are
 * omitted. Markers are matched against this item's questions, so answer text
 * cannot be mistaken for another entry.
 */
export function parseQuestionAnswers(text: string, questions: UserQuestion[]): ParsedQuestionAnswers {
  const entries = questions
    .map((question) => {
      const marker = `"${question.question}"=`;
      const start = text.indexOf(marker);
      return start >= 0 ? { question, start, valueStart: start + marker.length } : null;
    })
    .filter((entry): entry is { question: UserQuestion; start: number; valueStart: number } => entry !== null)
    .sort((a, b) => a.start - b.start);

  if (entries.length === 0) {
    const clarify = parseClarifyAnswers(text, questions);
    if (clarify) return clarify;
    return /did not answer/i.test(text) ? { skipped: true } : {};
  }

  const answers: Record<string, string> = {};
  const annotations: Record<string, { preview?: string; notes?: string }> = {};

  entries.forEach((entry, entryIndex) => {
    const end = entryIndex + 1 < entries.length ? entries[entryIndex + 1]!.start : text.length;
    const segment = text.slice(entry.valueStart, end).replace(/,\s*$/, '');
    let value = '';
    let rest = '';
    if (segment.startsWith('"')) {
      const close = segment.indexOf('"', 1);
      if (close < 0) return;
      value = segment.slice(1, close);
      rest = segment.slice(close + 1);
    } else if (segment.startsWith(NO_OPTION_SELECTED)) {
      // The sentinel is only a placeholder when it is unquoted. A quoted
      // `"(no option selected)"` is a real answer the user typed.
      rest = segment.slice(NO_OPTION_SELECTED.length);
    } else {
      return;
    }
    rest = rest.split(/\.\s+(?:Read the answers carefully|You can now continue)/)[0]!.replace(/,\s*$/, '');
    const preview = /selected preview:\s*([\s\S]*?)(?=\s+notes:|$)/.exec(rest)?.[1]?.trim();
    const notes = /notes:\s*([\s\S]*)$/.exec(rest)?.[1]?.trim();
    if (value) {
      answers[entry.question.question] = value;
    }
    if (preview || notes) {
      annotations[entry.question.question] = {
        ...(preview ? { preview } : {}),
        ...(notes ? { notes } : {}),
      };
    }
  });

  if (Object.keys(answers).length === 0 && Object.keys(annotations).length === 0) {
    return {};
  }
  return {
    ...(Object.keys(answers).length > 0 ? { answers } : {}),
    ...(Object.keys(annotations).length > 0 ? { annotations } : {}),
  };
}
