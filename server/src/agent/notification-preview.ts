import { plainText } from '../search/session-search.js';

/** A notification body shows one short line; the full reply stays in the conversation. */
export const NOTIFICATION_PREVIEW_MAX = 200;

/**
 * One-line preview of an assistant reply, in the same plain-text form the
 * session list uses. Markdown and layout whitespace are dropped so a system
 * toast reads like the rendered message rather than its source.
 */
export function notificationPreview(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const line = plainText(value);
  if (!line) return undefined;
  if (line.length <= NOTIFICATION_PREVIEW_MAX) return line;
  let cut = line.slice(0, NOTIFICATION_PREVIEW_MAX - 1);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return `${cut.trimEnd()}…`;
}
