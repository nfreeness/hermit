/**
 * JSON for a tool input, capped the same way every surface shows it: the live
 * tool card, the exported document and the transcript all truncate at the same
 * length, so a pasted blob reads the same wherever it appears.
 */
export function prettyJson(value: unknown): string {
  try {
    const text = JSON.stringify(value, null, 2);
    if (!text) return '';
    return text.length > 4000 ? `${text.slice(0, 4000)}\n…` : text;
  } catch {
    return String(value);
  }
}
