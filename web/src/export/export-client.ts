import type { SessionDetail } from '@hermit/protocol';
import type { ExportFormat, ExportImageMap, ExportRenderOptions } from '@hermit/export';
import { collectImageUrls } from '@hermit/export/meta';
import { serverAssetUrl } from '../serverBase';

export { resolveExportImageUrls } from './export-image-urls';

/**
 * Browser-side export primitives without app-store/API imports, so the
 * prepare/retry, stream-read and local-render flow can be tested directly.
 */

/** In-memory fallback ceiling when the browser cannot stream to disk. */
export const MAX_MEMORY_EXPORT_BYTES = 256 * 1024 * 1024;

export class ExportMemoryLimitError extends Error {
  readonly code = 'export_memory_limit';
  readonly limitBytes: number;
  constructor(limitBytes: number) {
    super(`export exceeds in-memory limit of ${limitBytes} bytes`);
    this.name = 'ExportMemoryLimitError';
    this.limitBytes = limitBytes;
  }
}

/** Sequential byte destination for an export (file handle or memory). */
export interface ExportSink {
  write(chunk: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(reason?: unknown): Promise<void>;
}

/** Fallback sink: keeps the whole export in memory, bounded by `limitBytes`. */
export class MemoryExportSink implements ExportSink {
  readonly limitBytes: number;
  private chunks: Uint8Array[] = [];
  private bytes = 0;
  private aborted = false;

  constructor(limitBytes = MAX_MEMORY_EXPORT_BYTES) {
    this.limitBytes = limitBytes;
  }

  get size(): number {
    return this.bytes;
  }

  async write(chunk: Uint8Array): Promise<void> {
    if (this.aborted) throw new Error('export sink aborted');
    if (this.bytes + chunk.byteLength > this.limitBytes) {
      this.aborted = true;
      this.chunks = [];
      this.bytes = 0;
      throw new ExportMemoryLimitError(this.limitBytes);
    }
    this.chunks.push(chunk);
    this.bytes += chunk.byteLength;
  }

  async close(): Promise<void> {}

  async abort(): Promise<void> {
    this.aborted = true;
    this.chunks = [];
    this.bytes = 0;
  }

  toBlob(type: string): Blob {
    return new Blob(this.chunks as BlobPart[], { type });
  }
}

export function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && error.name === 'AbortError')
  );
}

export interface WritableFileWriter {
  write(data: Uint8Array): Promise<void>;
  close(): Promise<void>;
  abort(reason?: unknown): Promise<void>;
}

export interface SaveFileHandle {
  createWritable(): Promise<WritableFileWriter>;
}

export type ShowSaveFilePicker = (options?: { suggestedName?: string }) => Promise<SaveFileHandle>;

class FileExportSink implements ExportSink {
  private readonly writer: WritableFileWriter;
  constructor(writer: WritableFileWriter) {
    this.writer = writer;
  }

  async write(chunk: Uint8Array): Promise<void> {
    await this.writer.write(chunk);
  }

  async close(): Promise<void> {
    await this.writer.close();
  }

  async abort(reason?: unknown): Promise<void> {
    try {
      await this.writer.abort(reason);
    } catch {
      // The stream may already be closed or aborted.
    }
  }
}

/**
 * Prefer the File System Access API so chunks go straight to disk with
 * bounded memory. Returns null when unavailable or refused (e.g. the user
 * activation expired during prepare), so the caller falls back to an
 * in-memory Blob download. User cancellation is rethrown as AbortError.
 */
export async function openDiskSink(
  filename: string,
  pickerOverride?: ShowSaveFilePicker | null,
): Promise<ExportSink | null> {
  const picker =
    pickerOverride !== undefined
      ? pickerOverride
      : typeof window !== 'undefined'
        ? (window as unknown as { showSaveFilePicker?: ShowSaveFilePicker }).showSaveFilePicker
        : undefined;
  if (typeof picker !== 'function') return null;
  try {
    const handle = await picker.call(typeof window !== 'undefined' ? window : globalThis, { suggestedName: filename });
    const writer = await handle.createWritable();
    return new FileExportSink(writer);
  } catch (error) {
    if (isAbortError(error)) throw error;
    return null;
  }
}

function abortError(): Error {
  const error = new Error('export canceled');
  error.name = 'AbortError';
  return error;
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('image read failed'));
    reader.readAsDataURL(blob);
  });
}

/** Fetch attachments once so the exported HTML works offline and carries no token. */
export async function inlineImagesLocal(
  detail: SessionDetail,
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ExportImageMap> {
  const images = new Map<string, string>();
  const headers = token ? { Authorization: `Bearer ${token}` } : undefined;
  await Promise.all(
    collectImageUrls(detail).map(async (url) => {
      if (!url) return;
      try {
        const response = await fetchImpl(serverAssetUrl(url), headers ? { headers } : undefined);
        if (!response.ok) return;
        images.set(url, await blobToDataUrl(await response.blob()));
      } catch {
        // A missing attachment should not abort the whole export.
      }
    }),
  );
  return images;
}

/** Render a fully loaded (including live overlay) transcript with the shared renderer. */
export async function renderLocalExportWithToken(
  detail: SessionDetail,
  format: ExportFormat,
  options: ExportRenderOptions,
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const withImages =
    format === 'html' && !options.images
      ? { ...options, images: await inlineImagesLocal(detail, token, fetchImpl) }
      : options;
  const { renderSessionExport } = await import('@hermit/export');
  return renderSessionExport(detail, format, withImages);
}

export interface PrepareRetryOptions<T extends { liveGap: boolean; liveItems: number }> {
  retries?: number;
  retryDelayMs?: number;
  onGap?: (liveItems: number) => void;
  sleep?: (ms: number) => Promise<void>;
  prepare: () => Promise<T>;
}

/**
 * Ask the server whether the persisted transcript is up to date with the live
 * run. When a gap remains, poll briefly: the flush normally lands within a
 * moment and the next prepare sees a newer transcript version with no gap.
 */
export async function prepareWithRetry<T extends { liveGap: boolean; liveItems: number }>(
  input: PrepareRetryOptions<T>,
): Promise<T> {
  const retries = input.retries ?? 3;
  const retryDelayMs = input.retryDelayMs ?? 400;
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms)));
  let prepared = await input.prepare();
  for (let attempt = 0; prepared.liveGap && attempt < retries; attempt += 1) {
    input.onGap?.(prepared.liveItems);
    await sleep(retryDelayMs);
    prepared = await input.prepare();
  }
  if (prepared.liveGap) input.onGap?.(prepared.liveItems);
  return prepared;
}

export interface FetchExportStreamOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

/**
 * Fetch a server-rendered export as a stream and hand each chunk to `sink`
 * as it arrives, so the response body is never collected into a Blob on the
 * main thread. The bearer token is sent as a header; the stream URL carries
 * no credential. The caller closes the sink on success and aborts it on
 * failure.
 */
export async function fetchExportStream(
  streamUrl: string,
  token: string,
  sink: ExportSink,
  options: FetchExportStreamOptions = {},
): Promise<void> {
  const { fetchImpl = fetch, signal } = options;
  const headers = new Headers();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  const response = await fetchImpl(serverAssetUrl(streamUrl), { headers, ...(signal ? { signal } : {}) });
  if (!response.ok) {
    let message = `HTTP ${response.status}`;
    try {
      const body = (await response.json()) as { error?: string; message?: string };
      message = body.message ?? body.error ?? message;
    } catch {
      // Keep the status text.
    }
    throw new Error(message);
  }
  const reader = response.body?.getReader();
  try {
    if (reader) {
      for (;;) {
        if (signal?.aborted) throw abortError();
        const { done, value } = await reader.read();
        if (done) break;
        if (value?.byteLength) await sink.write(value);
      }
    } else {
      await sink.write(new Uint8Array(await response.arrayBuffer()));
    }
  } catch (error) {
    try {
      await reader?.cancel(error);
    } catch {
      // The stream may already be closed.
    }
    throw error;
  }
}
