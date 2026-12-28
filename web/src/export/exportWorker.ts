/// <reference lib="webworker" />
import type { SessionDetail } from '@hermit/protocol';
import { collectImageUrls, renderExportHtmlChunks, renderExportMarkdownChunks } from '@hermit/export';
import { exportImageFetchUrl, type ExportWorkerRequest } from './export-image-urls';

type ExportRequest = ExportWorkerRequest;

type ExportWorkerMessage = ExportRequest | { type: 'ack'; id: number } | { type: 'cancel'; id: number };

const MAX_CHUNK_CHARS = 64 * 1024;
const encoder = new TextEncoder();
const canceled = new Set<number>();
const ackWaiters = new Map<number, () => void>();

async function toDataUrl(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  const type = blob.type || 'application/octet-stream';
  return `data:${type};base64,${btoa(binary)}`;
}

async function inlineImages(
  detail: SessionDetail,
  imageUrls: Record<string, string> | undefined,
  token?: string,
): Promise<Map<string, string>> {
  const images = new Map<string, string>();
  const headers = token ? { Authorization: `Bearer ${token}` } : undefined;
  await Promise.all(
    collectImageUrls(detail).map(async (url) => {
      if (!url) return;
      try {
        const resolved = exportImageFetchUrl(url, imageUrls);
        const response = await fetch(resolved, headers ? { headers } : undefined);
        if (!response.ok) return;
        images.set(url, await toDataUrl(await response.blob()));
      } catch {
        // Missing attachments keep their server URL.
      }
    }),
  );
  return images;
}

function* splitChunk(chunk: string, maxChars = MAX_CHUNK_CHARS): Generator<string> {
  let start = 0;
  while (start < chunk.length) {
    let end = Math.min(chunk.length, start + maxChars);
    if (end < chunk.length) {
      const code = chunk.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
    }
    if (end <= start) end = Math.min(chunk.length, start + 1);
    yield chunk.slice(start, end);
    start = end;
  }
}

function throwIfCanceled(id: number): void {
  if (canceled.has(id)) {
    const error = new Error('export canceled');
    error.name = 'AbortError';
    throw error;
  }
}

async function runExport(request: ExportRequest): Promise<void> {
  const { id, detail, format, options, token, imageUrls } = request;
  try {
    const withImages =
      format === 'html' && !options.images
        ? { ...options, images: await inlineImages(detail, imageUrls, token) }
        : options;
    throwIfCanceled(id);
    const chunks =
      format === 'markdown'
        ? renderExportMarkdownChunks(detail, withImages)
        : renderExportHtmlChunks(detail, withImages);
    for (const chunk of chunks) {
      throwIfCanceled(id);
      for (const piece of splitChunk(chunk)) {
        throwIfCanceled(id);
        const encoded = encoder.encode(piece);
        const acked = new Promise<void>((resolve) => {
          ackWaiters.set(id, resolve);
        });
        self.postMessage({ id, type: 'chunk', data: encoded.buffer }, [encoded.buffer]);
        await acked;
      }
    }
    throwIfCanceled(id);
    self.postMessage({ id, type: 'done' });
  } catch (error) {
    self.postMessage({
      id,
      type: 'error',
      error: error instanceof Error ? error.message : String(error),
    });
  } finally {
    ackWaiters.delete(id);
    canceled.delete(id);
  }
}

self.onmessage = (event: MessageEvent<ExportWorkerMessage>) => {
  const message = event.data;
  if ('type' in message) {
    if (message.type === 'ack') {
      const resolve = ackWaiters.get(message.id);
      ackWaiters.delete(message.id);
      resolve?.();
      return;
    }
    if (message.type === 'cancel') {
      canceled.add(message.id);
      const resolve = ackWaiters.get(message.id);
      ackWaiters.delete(message.id);
      resolve?.();
      return;
    }
  }
  void runExport(message);
};
