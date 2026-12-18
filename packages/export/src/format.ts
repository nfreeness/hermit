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
export function safeExportName(value: string, fallback: string): string {
  const cleaned = value
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const shortened = Array.from(cleaned || fallback)
    .slice(0, 80)
    .join('');
  return shortened.replace(/[. ]+$/, '') || fallback;
}

/** Markdown links use the request/page origin; the attachment token is deliberately left out. */
export function absoluteAssetUrl(url: string, origin: string): string {
  if (!url || /^(data:|blob:|https?:)/i.test(url)) return url;
  if (!origin) return url;
  try {
    return new URL(url, origin).href;
  } catch {
    return url;
  }
}

/**
 * A truncated assistant answer often ends inside an open code fence. Left as
 * is, that fence would swallow every following message in the Markdown file.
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

/** Extract the content-addressed attachment id from an attachment URL. */
export function attachmentIdFromUrl(url: string): string | null {
  if (!url) return null;
  const match = /\/attachments\/([a-f0-9]{64})(?:[/?#]|$)/.exec(url);
  return match ? match[1] : null;
}
