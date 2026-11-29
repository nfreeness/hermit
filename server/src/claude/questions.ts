import type { UserQuestion } from '@hermit/protocol';

/**
 * Normalise the questions a tool call carries.
 *
 * The shape arrives from the CLI as unknown JSON: every field is optional until
 * proven, and a question with no options is dropped rather than rendered as an
 * unanswerable row. Both the transcript parser and the live SDK stream read the
 * same payload, so they must agree on what counts as a question.
 */
export function normalizeQuestions(input: unknown): UserQuestion[] {
  if (!input || typeof input !== 'object') return [];
  const raw = (input as Record<string, unknown>).questions;
  if (!Array.isArray(raw)) return [];
  const questions: UserQuestion[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const q = item as Record<string, unknown>;
    const question = typeof q.question === 'string' ? q.question : '';
    if (!question) continue;
    const options: UserQuestion['options'] = [];
    for (const option of Array.isArray(q.options) ? q.options : []) {
      if (!option || typeof option !== 'object') continue;
      const o = option as Record<string, unknown>;
      const label = typeof o.label === 'string' ? o.label : '';
      if (!label) continue;
      options.push({
        label,
        description: typeof o.description === 'string' ? o.description : '',
        ...(typeof o.preview === 'string' && o.preview ? { preview: o.preview } : {}),
      });
    }
    if (options.length === 0) continue;
    questions.push({
      question,
      header: typeof q.header === 'string' ? q.header : '',
      multiSelect: q.multiSelect === true,
      options,
    });
  }
  return questions;
}
