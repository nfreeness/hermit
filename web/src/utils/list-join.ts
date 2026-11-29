import { getLocale } from '../i18n/core.ts';

/**
 * Join already-localized fragments with the list separator the current
 * language uses. `Intl.ListFormat` drops the separator for Chinese `unit`
 * lists, so the separator is explicit; a new language adds its entry here and
 * in docs/COPY.md §13.
 */
export function listJoin(parts: readonly string[]): string {
  return parts.join(getLocale() === 'en' ? ', ' : '、');
}
