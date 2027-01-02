import { isThemeFamily, type SessionDetail } from '@hermit/protocol';
import { sessionExportFilename } from '@hermit/export/meta';
import type { ExportFormat, ExportRenderOptions } from '@hermit/export';
import { t } from '@lingui/core/macro';
import { getLocale } from '../i18n/core';
import { getDevicePrefsSnapshot } from '../prefs/store';
import { api, getToken } from '../api';
import { serverAssetUrl, serverOrigin } from '../serverBase';
import {
  ExportMemoryLimitError,
  MemoryExportSink,
  fetchExportStream,
  isAbortError,
  openDiskSink,
  prepareWithRetry,
  type ExportSink,
} from './export-client';

export type { ExportFormat } from '@hermit/export';

/** Current page locale, theme, and font scaling for a local (live) export. */
export function currentExportOptions(): ExportRenderOptions {
  const appearance = getDevicePrefsSnapshot().values.appearance;
  const root = typeof document !== 'undefined' ? document.documentElement : null;
  const theme = root?.dataset.theme === 'dark' ? 'dark' : 'light';
  const domFamily = root?.dataset.themeFamily;
  const themeFamily = isThemeFamily(domFamily) ? domFamily : (appearance?.themeFamily ?? 'graphite');
  return {
    locale: getLocale(),
    origin: serverOrigin(),
    themeFamily,
    theme,
    uiFontSize: appearance?.uiFontSize ?? 14,
    codeFontSize: appearance?.codeFontSize ?? 12,
  };
}

function downloadBlob(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function mimeFor(format: ExportFormat): string {
  return format === 'markdown' ? 'text/markdown;charset=utf-8' : 'text/html;charset=utf-8';
}

function memoryLimitError(): Error {
  return new Error(t`导出文件过大，当前浏览器无法流式保存到磁盘，请使用桌面应用或支持文件流式保存的浏览器`);
}

/**
 * Ask the server whether the persisted transcript is up to date with the live
 * run. When a gap remains, poll briefly: the flush normally lands within a
 * moment and the next prepare sees a newer transcript version with no gap.
 */
export function prepareServerExport(
  sessionId: string,
  format: ExportFormat,
  options: { retries?: number; retryDelayMs?: number; onGap?: (liveItems: number) => void } = {},
): Promise<Awaited<ReturnType<typeof api.prepareSessionExport>>> {
  const renderOptions = currentExportOptions();
  const query = {
    format,
    locale: renderOptions.locale,
    themeFamily: renderOptions.themeFamily,
    theme: renderOptions.theme,
    uiFontSize: renderOptions.uiFontSize,
    codeFontSize: renderOptions.codeFontSize,
  };
  return prepareWithRetry({
    ...options,
    prepare: () => api.prepareSessionExport(sessionId, query),
  });
}

/**
 * Download a server-rendered export as a stream. Chunks go directly to the
 * chosen file when File System Access is available; otherwise they are
 * collected in memory up to MAX_MEMORY_EXPORT_BYTES and saved as a Blob.
 * Returns false when the user cancels the file dialog.
 */
export async function downloadExportStream(
  streamUrl: string,
  filename: string,
  signal?: AbortSignal,
): Promise<boolean> {
  let diskSink: ExportSink | null = null;
  try {
    diskSink = await openDiskSink(filename);
  } catch (error) {
    if (isAbortError(error)) return false;
    throw error;
  }
  const memorySink = diskSink ? null : new MemoryExportSink();
  const sink: ExportSink = diskSink ?? memorySink!;
  try {
    await fetchExportStream(serverAssetUrl(streamUrl), getToken(), sink, { signal });
    await sink.close();
    if (memorySink) {
      downloadBlob(filename, memorySink.toBlob(filename.endsWith('.md') ? mimeFor('markdown') : mimeFor('html')));
    }
    return true;
  } catch (error) {
    await sink.abort(error);
    if (isAbortError(error)) return false;
    if (error instanceof ExportMemoryLimitError) throw memoryLimitError();
    throw error;
  }
}

/**
 * Build and download one conversation in the requested format (local render).
 * Returns false when the user cancels the file dialog.
 */
export async function exportSession(
  detail: SessionDetail,
  format: ExportFormat,
  signal?: AbortSignal,
): Promise<boolean> {
  const options = currentExportOptions();
  const filename = sessionExportFilename(detail, format, options.locale);
  let diskSink: ExportSink | null = null;
  try {
    diskSink = await openDiskSink(filename);
  } catch (error) {
    if (isAbortError(error)) return false;
    throw error;
  }
  const memorySink = diskSink ? null : new MemoryExportSink();
  const sink: ExportSink = diskSink ?? memorySink!;
  try {
    const { renderLocalExportToSink } = await import('./local-export');
    await renderLocalExportToSink(detail, format, options, getToken(), sink, signal);
    await sink.close();
    if (memorySink) downloadBlob(filename, memorySink.toBlob(mimeFor(format)));
    return true;
  } catch (error) {
    await sink.abort(error);
    if (isAbortError(error)) return false;
    if (error instanceof ExportMemoryLimitError) throw memoryLimitError();
    throw error;
  }
}
