/**
 * Claude Code builds a model's `description` as `name · capability · price`,
 * e.g. `Haiku 5.5 · Fastest for quick answers · $0.10/$0.50 per Mtok
 * ($0.50/$2.50 for prompts over 100k)`. The SDK exposes no separate price
 * field, so the picker strips the price suffix from the string itself.
 *
 * A description without a price is shown as-is: custom providers describe
 * their models that way (`Custom Opus model (1M context)`, `via magpie`).
 * Only a price shape we cannot strip hides the whole line, so an unknown
 * format never leaks a price into the list.
 */
const PRICE_SUFFIX = /\s·(?:\s*\([^)]*\))?\s*\$[\d.]+\s*\/\s*\$[\d.]+\s*per\s+Mtok.*$/u;

/** A price fragment we could not strip reliably; hide the line instead. */
const PRICE_HINT = /\$\s*\d|\bper\s+(?:Mtok|million)\b/iu;

/** The capability sentence from a model description, without the CLI's price. */
export function modelSubtitle(description?: string | null): string | null {
  if (!description) return null;
  const text = description.trim();
  if (!text) return null;
  const stripped = text.replace(PRICE_SUFFIX, '').trim();
  if (stripped !== text) return stripped || null;
  return PRICE_HINT.test(text) ? null : text;
}
