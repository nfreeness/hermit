/**
 * Retained size of a parsed value, in bytes.
 *
 * Both the server's parse cache and the browser's IndexedDB cache need to know
 * how much memory a transcript actually occupies. Source bytes understate it
 * badly — parsed items, turns, tool payloads and lookup maps all outlive the
 * text they came from — and `JSON.stringify` is far too expensive to run just
 * to measure. This walks the value once and allocates nothing.
 *
 * Strings dominate (V8 keeps them as two-byte UTF-16 here), and every object
 * and array carries a fixed overhead.
 */
export function weighValue(value: unknown, depth = 0): number {
  if (value === null || value === undefined) return 8;
  if (typeof value === 'string') return value.length * 2 + 16;
  if (typeof value === 'number' || typeof value === 'bigint') return 8;
  if (typeof value === 'boolean') return 4;
  if (typeof value !== 'object') return 8;
  // Tool inputs and attachments can nest; the bound keeps a pathological row
  // from turning a cache trim into a stack overflow.
  if (depth >= 8) return 32;
  let total = 32;
  if (Array.isArray(value)) {
    for (const entry of value) total += weighValue(entry, depth + 1);
    return total;
  }
  const record = value as Record<string, unknown>;
  for (const key in record) {
    total += key.length * 2 + 16 + weighValue(record[key], depth + 1);
  }
  return total;
}
