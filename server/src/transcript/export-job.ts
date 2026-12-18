import type { AppLocale, ExportFormat, SessionSummary, ThemeFamily } from '@hermit/protocol';

/** Serializable export render parameters sent to the interactive worker. */
export interface ExportJobOptions {
  format: ExportFormat;
  locale: AppLocale;
  themeFamily: ThemeFamily;
  theme: 'light' | 'dark';
  uiFontSize: number;
  codeFontSize: number;
  origin: string;
  exportedAt: string;
}

/**
 * Lightweight persisted-transcript identity returned by the worker's
 * `exportPrepare` job. The main thread uses it for the live-gap comparison and
 * filename/version fallbacks without ever receiving the full item list.
 */
export interface ExportPrepareSnapshot {
  summary: SessionSummary;
  itemCount: number;
  itemIds: string[];
  messageIds: string[];
  toolUseIds: string[];
}
