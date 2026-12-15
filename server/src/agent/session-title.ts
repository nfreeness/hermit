import { sessionReferencePlainText } from '@hermit/protocol/session-reference';

const TITLE_MAX = 60;

/**
 * One-line sidebar title derived from a prompt: session references and XML-like
 * tags removed, whitespace collapsed, cut at 60 characters with an ellipsis.
 * Shared by the transcript readers and the origin record written before a
 * transcript exists, so a session's title does not change when the transcript
 * lands.
 */
export function summarizeSessionTitle(text: string): string {
  const cleaned = sessionReferencePlainText(text)
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // Count code points, not UTF-16 units: cutting an emoji's surrogate pair
  // would leave an invalid half that renders as a replacement character.
  const characters = Array.from(cleaned);
  if (characters.length <= TITLE_MAX)
    return cleaned.length === 0 ? cleaned : Buffer.from(cleaned, 'utf8').toString('utf8');
  return `${characters.slice(0, TITLE_MAX).join('').trimEnd()}…`;
}
