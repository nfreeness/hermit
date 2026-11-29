/** Token counts keep English units in every language: 12345 → 12.3K, 1234567 → 1.2M.
    Translating them (1.2万) breaks comparison with the values the CLI, model cards
    and provider dashboards show, so this deliberately ignores the active locale. */
const formatter = new Intl.NumberFormat('en-US', {
  notation: 'compact',
  maximumFractionDigits: 1,
});

export function compactNumber(value: number): string {
  return formatter.format(value);
}
