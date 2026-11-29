import { t } from '@lingui/core/macro';

const pad = (value: number): string => String(value).padStart(2, '0');

/** Local wall-clock time used in the exported document header and message stamps. */
export function formatExportTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return '';
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
}

/** `20261102-1530`, the compact stamp Claude Code puts in its export filename. */
export function formatCompactStamp(date: Date): string {
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(
    date.getHours(),
  )}${pad(date.getMinutes())}`;
}

/** Strip characters that filesystems reject, and keep the name short enough to read. */
export function safeExportName(value: string): string {
  const cleaned = value
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // Slice by code point so an emoji is not cut into a lone surrogate.
  const shortened = Array.from(cleaned || t`会话`)
    .slice(0, 80)
    .join('');
  return shortened.replace(/[. ]+$/, '') || t`会话`;
}

/** Markdown links use the page origin; the attachment token is deliberately left out. */
export function absoluteAssetUrl(url: string): string {
  if (!url || /^(data:|blob:|https?:)/i.test(url)) return url;
  try {
    return new URL(url, window.location.origin).href;
  } catch {
    return url;
  }
}

/**
 * A truncated assistant answer often ends inside an open code fence. Left as
 * is, that fence would swallow every following message in the Markdown file.
 * Track the fence state and append the matching marker when it is still open.
 */
export function closeUnclosedFence(text: string): string {
  let open: { char: string; length: number } | null = null;
  for (const line of text.split('\n')) {
    const match = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (!match) continue;
    const run = match[1];
    if (!open) {
      open = { char: run[0], length: run.length };
    } else if (run[0] === open.char && run.length >= open.length) {
      open = null;
    }
  }
  if (!open) return text;
  return `${text.replace(/\n+$/, '')}\n${open.char.repeat(open.length)}`;
}
