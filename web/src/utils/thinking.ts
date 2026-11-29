/**
 * One-line preview for a collapsed settled thinking row.
 *
 * A settled block previews its first non-empty line. A running row has no
 * content preview: it shows the clock, because the first line of a thought
 * still being written is the sentence the reader should not see yet, and the
 * paragraph it lands in changes while the block streams. Markdown emphasis
 * markers are dropped because the row is plain text.
 */
export function thinkingSummary(text: string): string {
  return firstLine(text).replaceAll('**', '');
}

function firstLine(text: string): string {
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed !== '') return trimmed;
  }
  return '';
}
