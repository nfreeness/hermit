import { I18n, type MessageDescriptor, type Messages } from '@lingui/core';
import type { AppLocale } from '@hermit/protocol';
import { copy } from './generated/copy.js';
import { LOCALE_MESSAGES } from './generated/locales.js';

export type CopyKey = keyof typeof copy;

export interface ExportTranslator {
  locale: AppLocale;
  t(key: CopyKey, values?: Record<string, string | number>): string;
}

function hasCompiledText(value: unknown): boolean {
  if (typeof value === 'string') return value.trim().length > 0;
  if (!Array.isArray(value)) return false;
  // Lingui v6 compiled entries are `[text]` or `[[param, ...], text]`.
  if (Array.isArray(value[0])) return typeof value[1] === 'string' && value[1].trim().length > 0;
  return typeof value[0] === 'string' && value[0].trim().length > 0;
}

/**
 * One translator per render. It owns a private Lingui instance loaded with the
 * precompiled catalog for `locale`; nothing global is touched, so server
 * requests and web exports can render different languages concurrently.
 *
 * A message missing from the catalog falls back to its zh-CN source text, never
 * to the descriptor hash (the build-time gate is what fails the build for a
 * missing translation; runtime must still stay readable).
 */
export function createTranslator(locale: AppLocale): ExportTranslator {
  const i18n = new I18n({});
  const source = (LOCALE_MESSAGES['zh-CN'] ?? {}) as Record<string, unknown>;
  const catalog = (LOCALE_MESSAGES[locale] ?? {}) as Record<string, unknown>;
  const messages: Record<string, unknown> = { ...source };
  for (const [id, value] of Object.entries(catalog)) {
    if (hasCompiledText(value)) messages[id] = value;
  }
  i18n.load(locale, messages as Messages);
  i18n.activate(locale);
  return {
    locale,
    t(key, values) {
      const descriptor = copy[key] as MessageDescriptor | undefined;
      if (!descriptor) return String(key);
      if (!hasCompiledText(messages[descriptor.id])) return descriptor.message ?? '';
      return i18n._(descriptor.id, values);
    },
  };
}
