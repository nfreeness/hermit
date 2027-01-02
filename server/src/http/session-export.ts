import { statSync } from 'node:fs';
import { stat as statAsync } from 'node:fs/promises';
import type { Request, Response } from 'express';
import {
  LOCALES,
  isThemeFamily,
  type AppLocale,
  type ExportFormat,
  type ExportPrepareResponse,
  type Item,
  type SessionDetail,
  type SessionSummary,
  type ThemeFamily,
} from '@hermit/protocol';
import { sessionExportFilename } from '@hermit/export/meta';
import type { ExportRenderOptions } from '@hermit/export';
import type { RunManager } from '../agent/run-manager.js';
import type { PersistedTranscriptSnapshot } from '../agent/run-transition.js';
import type { TranscriptSource } from '../agent/transcript.js';
import { sendError } from './errors.js';
import { waitForDrain } from './backpressure.js';
import { inlineExportImages } from './export-attachments.js';

export interface ExportQuery {
  format: ExportFormat;
  locale: AppLocale;
  themeFamily: ThemeFamily;
  theme: 'light' | 'dark';
  uiFontSize: number;
  codeFontSize: number;
}

export function parseExportQuery(query: Record<string, unknown>): ExportQuery | null {
  const rawFormat = typeof query.format === 'string' ? query.format : 'markdown';
  if (rawFormat !== 'markdown' && rawFormat !== 'html') return null;
  const rawLocale = typeof query.locale === 'string' ? query.locale : 'zh-CN';
  const locale: AppLocale = (LOCALES as readonly string[]).includes(rawLocale) ? (rawLocale as AppLocale) : 'zh-CN';
  const themeFamily: ThemeFamily = isThemeFamily(query.themeFamily) ? query.themeFamily : 'graphite';
  const theme = query.theme === 'dark' ? 'dark' : 'light';
  const clamp = (value: unknown, min: number, max: number, fallback: number): number => {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  };
  return {
    format: rawFormat,
    locale,
    themeFamily,
    theme,
    uiFontSize: clamp(query.uiFontSize, 11, 16, 14),
    codeFontSize: clamp(query.codeFontSize, 8, 24, 12),
  };
}

export function requestOrigin(req: Request): string {
  const forwardedProto = String(req.headers['x-forwarded-proto'] ?? '')
    .split(',')[0]
    ?.trim();
  const forwardedHost = String(req.headers['x-forwarded-host'] ?? '')
    .split(',')[0]
    ?.trim();
  const proto = forwardedProto || req.protocol || 'http';
  const host = forwardedHost || req.get('host') || '127.0.0.1';
  return `${proto}://${host}`;
}

function summaryVersion(summary: SessionSummary, itemCount: number): string | null {
  if (summary.updatedAt) return `${summary.updatedAt}:${itemCount}`;
  return itemCount > 0 ? `items:${itemCount}` : null;
}

export function transcriptVersionForSummary(
  transcript: Pick<TranscriptSource, 'transcriptFile'>,
  id: string,
  summary: SessionSummary,
  itemCount: number,
): string | null {
  const file = transcript.transcriptFile?.(id);
  if (file) {
    try {
      const stat = statSync(file);
      return `${stat.size}:${Math.trunc(stat.mtimeMs)}`;
    } catch {
      // Fall through to the summary-derived identity.
    }
  }
  return summaryVersion(summary, itemCount);
}

/** Async main-thread counterpart of {@link transcriptVersionForSummary}. */
export async function transcriptVersionForSummaryAsync(
  transcript: Pick<TranscriptSource, 'transcriptFile'>,
  id: string,
  summary: SessionSummary,
  itemCount: number,
): Promise<string | null> {
  const file = transcript.transcriptFile?.(id);
  if (file) {
    try {
      const stat = await statAsync(file);
      return `${stat.size}:${Math.trunc(stat.mtimeMs)}`;
    } catch {
      // Fall through to the summary-derived identity.
    }
  }
  return summaryVersion(summary, itemCount);
}

export function transcriptVersionFor(
  transcript: Pick<TranscriptSource, 'transcriptFile'>,
  id: string,
  detail: SessionDetail,
): string | null {
  return transcriptVersionForSummary(transcript, id, detail.summary, detail.items.length);
}

export interface ExportDeps {
  transcript: Pick<TranscriptSource, 'getSession' | 'transcriptFile'>;
  runManager?: Partial<Pick<RunManager, 'liveRunGap' | 'markLiveRunFlushed'>>;
}

export interface ExportPersistedIdentity {
  itemIds: readonly string[];
  messageIds?: readonly string[];
  toolUseIds?: readonly string[];
}

export function collectExportIdentity(items: readonly Item[]): ExportPersistedIdentity {
  const itemIds: string[] = [];
  const messageIds: string[] = [];
  const toolUseIds: string[] = [];
  for (const item of items) {
    itemIds.push(item.id);
    if ((item.kind === 'assistant' || item.kind === 'question') && item.messageId) messageIds.push(item.messageId);
    if (item.kind === 'question' && item.toolUseId) toolUseIds.push(item.toolUseId);
  }
  return { itemIds, messageIds, toolUseIds };
}

export function buildExportStreamUrl(id: string, query: ExportQuery): string {
  const params = new URLSearchParams({
    format: query.format,
    locale: query.locale,
    themeFamily: query.themeFamily,
    theme: query.theme,
    uiFontSize: String(query.uiFontSize),
    codeFontSize: String(query.codeFontSize),
  });
  return `/api/sessions/${encodeURIComponent(id)}/export/stream?${params.toString()}`;
}

/**
 * Finish prepare from a persisted snapshot: compare the active Hermit run's
 * materialized live items (by item id / assistant message id / question
 * tool-use id and the flush watermark), advance the run's flush watermark when
 * everything is persisted, and build the download coordinates.
 */
export function finalizePrepareExport(
  deps: Pick<ExportDeps, 'runManager'>,
  id: string,
  query: ExportQuery,
  input: {
    transcriptVersion: string | null;
    filename: string;
    identity: ExportPersistedIdentity;
  },
): ExportPrepareResponse {
  const snapshot: PersistedTranscriptSnapshot = {
    transcriptVersion: input.transcriptVersion,
    itemIds: new Set(input.identity.itemIds),
    ...(input.identity.messageIds ? { messageIds: new Set(input.identity.messageIds) } : {}),
    ...(input.identity.toolUseIds ? { toolUseIds: new Set(input.identity.toolUseIds) } : {}),
  };
  const report = deps.runManager?.liveRunGap?.(id, snapshot) ?? null;
  if (report && !report.liveGap && report.seq > 0 && input.transcriptVersion) {
    deps.runManager?.markLiveRunFlushed?.(id, report.seq, input.transcriptVersion);
  }
  return {
    liveGap: report?.liveGap ?? false,
    liveItems: report?.liveItems ?? 0,
    transcriptVersion: report?.transcriptVersion ?? input.transcriptVersion,
    streamUrl: buildExportStreamUrl(id, query),
    filename: input.filename,
  };
}

/**
 * Compare the active Hermit run's materialized live items with the persisted
 * transcript snapshot and return the download coordinates. An active run whose
 * items are all persisted, a session with no live items, a finished session
 * and an external-writer session all report `liveGap=false`.
 */
export function prepareSessionExport(deps: ExportDeps, id: string, query: ExportQuery): ExportPrepareResponse | null {
  let detail: SessionDetail | null;
  try {
    detail = deps.transcript.getSession(id);
  } catch {
    return null;
  }
  if (!detail) return null;
  return finalizePrepareExport(deps, id, query, {
    transcriptVersion: transcriptVersionFor(deps.transcript, id, detail),
    filename: sessionExportFilename(detail, query.format, query.locale),
    identity: collectExportIdentity(detail.items),
  });
}

/** Async main-thread counterpart of {@link prepareSessionExport}. */
export async function prepareSessionExportAsync(
  deps: ExportDeps,
  id: string,
  query: ExportQuery,
): Promise<ExportPrepareResponse | null> {
  let detail: SessionDetail | null;
  try {
    detail = deps.transcript.getSession(id);
  } catch {
    return null;
  }
  if (!detail) return null;
  return finalizePrepareExport(deps, id, query, {
    transcriptVersion: await transcriptVersionForSummaryAsync(deps.transcript, id, detail.summary, detail.items.length),
    filename: sessionExportFilename(detail, query.format, query.locale),
    identity: collectExportIdentity(detail.items),
  });
}

class ExportCanceledError extends Error {
  constructor() {
    super('export canceled');
    this.name = 'ExportCanceledError';
  }
}

function writeChunk(res: Response, chunk: string | Buffer, signal: AbortSignal): Promise<void> {
  if (signal.aborted || res.destroyed) return Promise.reject(new ExportCanceledError());
  if (chunk.length === 0) return Promise.resolve();
  if (res.write(chunk)) return Promise.resolve();
  return waitForDrain(res, signal).catch(() => {
    throw new ExportCanceledError();
  });
}

export { writeChunk as writeExportChunk };

export interface StreamExportOptions {
  origin: string;
  signal: AbortSignal;
}

/**
 * Stream one exported document from the persisted transcript slice. Chunks are
 * written with backpressure; aborting the signal (client disconnect) stops the
 * generator between chunks and rejects the pending drain.
 */
export async function streamSessionExport(
  res: Response,
  deps: ExportDeps,
  id: string,
  query: ExportQuery,
  options: StreamExportOptions,
): Promise<void> {
  let detail: SessionDetail | null;
  try {
    detail = deps.transcript.getSession(id);
  } catch (error) {
    if (!res.headersSent)
      sendError(res, 500, 'export_failed', error instanceof Error ? error.message : 'export failed');
    return;
  }
  if (!detail) {
    if (!res.headersSent) sendError(res, 404, 'session_missing', 'session not found');
    return;
  }
  if (res.headersSent || res.writableEnded) return;
  const images = query.format === 'html' ? await inlineExportImages(detail) : new Map<string, string>();
  if (options.signal.aborted || res.destroyed) return;
  const renderOptions: ExportRenderOptions = {
    locale: query.locale,
    origin: options.origin,
    themeFamily: query.themeFamily,
    theme: query.theme,
    uiFontSize: query.uiFontSize,
    codeFontSize: query.codeFontSize,
    images,
    exportedAt: new Date().toISOString(),
  };
  const filename = sessionExportFilename(detail, query.format, query.locale);
  res.status(200);
  res.setHeader(
    'Content-Type',
    query.format === 'markdown' ? 'text/markdown; charset=utf-8' : 'text/html; charset=utf-8',
  );
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const { renderExportHtmlChunks, renderExportMarkdownChunks } = await import('@hermit/export');
  const chunks =
    query.format === 'markdown'
      ? renderExportMarkdownChunks(detail, renderOptions)
      : renderExportHtmlChunks(detail, renderOptions);
  try {
    for (const chunk of chunks) {
      if (options.signal.aborted || res.destroyed) return;
      await writeChunk(res, chunk, options.signal);
    }
    if (!options.signal.aborted && !res.destroyed) res.end();
  } catch (error) {
    if (error instanceof ExportCanceledError || options.signal.aborted) {
      if (!res.destroyed) res.destroy();
      return;
    }
    if (!res.headersSent) {
      sendError(res, 500, 'export_failed', error instanceof Error ? error.message : 'export failed');
    } else if (!res.destroyed) {
      res.destroy();
    }
  }
}
