import { isThemeFamily, type AppLocale, type ThemeFamily } from '@hermit/protocol';

export type ExportFormat = 'markdown' | 'html';

/** Original attachment URL → `data:` URL, filled in by the HTML exporter. */
export type ExportImageMap = ReadonlyMap<string, string>;

/** Inputs that keep the shared renderer free of React context, DOM and global i18n. */
export interface ExportRenderOptions {
  locale: AppLocale;
  /** Base origin for absolute attachment links in Markdown and unresolved HTML images. */
  origin: string;
  themeFamily: ThemeFamily;
  theme: 'light' | 'dark';
  uiFontSize: number;
  codeFontSize: number;
  images?: ExportImageMap;
  /** ISO timestamp written into the exported document header. */
  exportedAt?: string;
}

export function normalizeRenderOptions(
  input: Partial<ExportRenderOptions> & Pick<ExportRenderOptions, 'locale'>,
): ExportRenderOptions {
  const uiFontSize = clampFont(input.uiFontSize, 11, 16, 14);
  const codeFontSize = clampFont(input.codeFontSize, 8, 24, 12);
  const themeFamily: ThemeFamily = isThemeFamily(input.themeFamily) ? input.themeFamily : 'graphite';
  return {
    locale: input.locale,
    origin: (input.origin ?? '').replace(/\/+$/, ''),
    themeFamily,
    theme: input.theme === 'dark' ? 'dark' : 'light',
    uiFontSize,
    codeFontSize,
    images: input.images ?? new Map(),
    exportedAt: input.exportedAt ?? new Date().toISOString(),
  };
}

function clampFont(value: unknown, min: number, max: number, fallback: number): number {
  const rounded = Math.round(Number(value));
  if (!Number.isFinite(rounded)) return fallback;
  return Math.min(max, Math.max(min, rounded));
}
