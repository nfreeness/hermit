import type { SessionDetail } from '@hermit/protocol';
import {
  renderExportHtmlChunks,
  renderExportMarkdownChunks,
  type ExportFormat,
  type ExportRenderOptions,
} from '@hermit/export';
import { inlineImagesLocal, type ExportSink } from './export-client';

interface ExportWorkerRequest {
  id: number;
  detail: SessionDetail;
  format: ExportFormat;
  options: ExportRenderOptions;
  token?: string;
}

type ExportWorkerResponse =
  | { id: number; type: 'chunk'; data: ArrayBuffer }
  | { id: number; type: 'done' }
  | { id: number; type: 'error'; error?: string };

interface PendingEntry {
  sink: ExportSink;
  chain: Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
  settled: boolean;
}

let worker: Worker | null = null;
let nextId = 1;
const pending = new Map<number, PendingEntry>();

function abortError(): Error {
  const error = new Error('export canceled');
  error.name = 'AbortError';
  return error;
}

function failEntry(id: number, entry: PendingEntry, error: Error): void {
  if (entry.settled) return;
  entry.settled = true;
  pending.delete(id);
  entry.reject(error);
}

function getWorker(): Worker | null {
  if (worker) return worker;
  if (typeof Worker === 'undefined') return null;
  try {
    worker = new Worker(new URL('./exportWorker.ts', import.meta.url), { type: 'module' });
  } catch {
    return null;
  }
  const target = worker;
  target.onmessage = (event: MessageEvent<ExportWorkerResponse>) => {
    const message = event.data;
    const entry = pending.get(message.id);
    if (!entry) return;
    entry.chain = entry.chain
      .then(async () => {
        if (entry.settled) return;
        if (message.type === 'chunk') {
          await entry.sink.write(new Uint8Array(message.data));
          if (!entry.settled) target.postMessage({ type: 'ack', id: message.id });
          return;
        }
        if (message.type === 'done') {
          if (entry.settled) return;
          entry.settled = true;
          pending.delete(message.id);
          entry.resolve();
          return;
        }
        failEntry(message.id, entry, new Error(message.error ?? 'export failed'));
      })
      .catch((error: unknown) => {
        if (entry.settled) return;
        try {
          target.postMessage({ type: 'cancel', id: message.id });
        } catch {
          // Worker already gone.
        }
        failEntry(message.id, entry, error instanceof Error ? error : new Error(String(error)));
      });
  };
  target.onerror = () => {
    for (const [id, entry] of pending) failEntry(id, entry, new Error('export worker failed'));
    pending.clear();
    try {
      target.terminate();
    } catch {
      // Already terminated.
    }
    if (worker === target) worker = null;
  };
  return target;
}

async function renderFallbackToSink(
  detail: SessionDetail,
  format: ExportFormat,
  options: ExportRenderOptions,
  token: string,
  sink: ExportSink,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) throw abortError();
  const withImages =
    format === 'html' && !options.images ? { ...options, images: await inlineImagesLocal(detail, token) } : options;
  if (signal?.aborted) throw abortError();
  const chunks =
    format === 'markdown' ? renderExportMarkdownChunks(detail, withImages) : renderExportHtmlChunks(detail, withImages);
  const encoder = new TextEncoder();
  for (const chunk of chunks) {
    if (signal?.aborted) throw abortError();
    await sink.write(encoder.encode(chunk));
  }
}

/**
 * Render a live/full transcript in a dedicated worker and stream bounded
 * chunks into `sink` with acknowledgements, so neither the worker nor the
 * main thread holds the full rendered export as one string. Falls back to the
 * same shared chunk renderer when workers are unavailable (older WebViews,
 * unit tests).
 */
export function renderLocalExportToSink(
  detail: SessionDetail,
  format: ExportFormat,
  options: ExportRenderOptions,
  token: string,
  sink: ExportSink,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError());
  const target = getWorker();
  if (!target) return renderFallbackToSink(detail, format, options, token, sink, signal);
  const id = nextId++;
  return new Promise<void>((resolve, reject) => {
    const entry: PendingEntry = { sink, chain: Promise.resolve(), resolve, reject, settled: false };
    pending.set(id, entry);
    const onAbort = (): void => {
      if (entry.settled) return;
      try {
        target.postMessage({ type: 'cancel', id });
      } catch {
        // Worker already gone.
      }
      failEntry(id, entry, abortError());
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
      const cleanup = (): void => signal.removeEventListener('abort', onAbort);
      const settleResolve = entry.resolve;
      const settleReject = entry.reject;
      entry.resolve = () => {
        cleanup();
        settleResolve();
      };
      entry.reject = (error) => {
        cleanup();
        settleReject(error);
      };
    }
    const request: ExportWorkerRequest = { id, detail, format, options, token };
    target.postMessage(request);
  });
}
