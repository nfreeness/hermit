import { TOOL_RESULT_OMISSION_MARKER } from '@hermit/protocol';

/** How many lines a folded tool body shows before the reader opens it. */
export const TOOL_BODY_FOLD_LINES = 12;

/** Line slicing for long tool output: the head and tail stay, the middle folds. */
export interface HeadTailSlice {
  /** Lines kept from the start; the whole text when nothing is hidden. */
  head: string;
  /** Lines kept from the end; empty when nothing is hidden. */
  tail: string;
  /** Lines between the two slices; 0 when the whole text is shown. */
  hidden: number;
}

/**
 * Split a long text into the head and tail a folded tool body shows. The end
 * survives because that is usually where a failure explains itself; the count
 * lets the toggle say how much is behind it.
 * @param text - the full result text.
 * @param maxLines - how many lines the folded body may show.
 * @param expanded - whether the reader opened the body.
 * @returns the head and tail slices and the hidden line count.
 */
export function headTailSlice(text: string, maxLines: number, expanded: boolean): HeadTailSlice {
  if (expanded) return { head: text, tail: '', hidden: 0 };
  const lines = text.split('\n');
  if (lines.length <= maxLines) return { head: text, tail: '', hidden: 0 };
  const headLines = Math.ceil(maxLines / 2);
  const tailLines = maxLines - headLines;
  return {
    head: lines.slice(0, headLines).join('\n'),
    tail: tailLines > 0 ? lines.slice(-tailLines).join('\n') : '',
    hidden: lines.length - maxLines,
  };
}

/**
 * The server cuts very long tool results in the middle and leaves a marker
 * where the omitted span was. Split on it so the reader sees a notice instead
 * of the raw mark; a text without one comes back as a single part.
 * @param text - the tool result as stored in the transcript.
 * @returns the parts that survived, in order.
 */
export function splitToolOmission(text: string): string[] {
  if (!text.includes(TOOL_RESULT_OMISSION_MARKER)) return [text];
  const parts = text
    .split(TOOL_RESULT_OMISSION_MARKER)
    .map((part) => part.replace(/^\n+|\n+$/g, ''))
    .filter((part) => part !== '');
  return parts.length > 0 ? parts : [''];
}
