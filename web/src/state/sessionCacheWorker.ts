import type { SessionDetail } from '@hermit/protocol';
import {
  clearScope,
  deleteSessionView,
  deleteTailSegment,
  deleteTranscript,
  readList,
  readSessionView,
  readTailSegment,
  readTranscript,
  readTranscriptTail,
  setTailCurrentEpoch,
  writeList,
  writeSessionView,
  writeTailSegment,
  writeTranscript,
  type CachedList,
  type CachedSessionView,
  type TailSegmentInput,
} from './sessionCacheCore';

/**
 * IndexedDB lives on this thread so the main thread never serializes a
 * transcript. Every operation is queued: `postMessage` preserves order, and a
 * serial queue here makes that order the storage order, which is what keeps a
 * delete from being overtaken by a write that was already in flight.
 */

export type CacheRequest =
  | { op: 'readList'; name: string }
  | { op: 'writeList'; name: string; value: CachedList }
  | { op: 'readTranscript'; name: string; key: string }
  | { op: 'readTranscriptTail'; name: string; key: string }
  | { op: 'writeTranscript'; name: string; key: string; detail: SessionDetail; etag: string | null }
  | { op: 'deleteTranscript'; name: string; key: string }
  | { op: 'readTailSegment'; name: string; key: string }
  | { op: 'writeTailSegment'; name: string; key: string; input: TailSegmentInput; expectedEpoch?: string }
  | { op: 'setTailCurrentEpoch'; name: string; epoch: string }
  | { op: 'deleteTailSegment'; name: string; key: string }
  | { op: 'readSessionView'; name: string; key: string }
  | {
      op: 'writeSessionView';
      name: string;
      value: Omit<CachedSessionView, 'savedAt' | 'usedAt'>;
    }
  | { op: 'deleteSessionView'; name: string; key: string }
  | { op: 'clearScope'; prefix: string };

export type CacheResponse = { id: number; ok: true; value: unknown } | { id: number; ok: false; error: string };

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<CacheRequest & { id: number }>) => void) | null;
  postMessage: (message: CacheResponse) => void;
};

async function run(request: CacheRequest): Promise<unknown> {
  switch (request.op) {
    case 'readList':
      return readList(request.name);
    case 'writeList':
      // The result is the "did it land" flag the main thread records.
      return writeList(request.name, request.value);
    case 'readTranscript':
      return readTranscript(request.name, request.key);
    case 'readTranscriptTail':
      return readTranscriptTail(request.name, request.key);
    case 'writeTranscript':
      return writeTranscript(request.name, request.key, request.detail, request.etag);
    case 'deleteTranscript':
      await deleteTranscript(request.name, request.key);
      return null;
    case 'readTailSegment':
      return readTailSegment(request.name, request.key);
    case 'writeTailSegment':
      return writeTailSegment(request.name, { ...request.input, sessionId: request.key }, request.expectedEpoch);
    case 'setTailCurrentEpoch':
      return setTailCurrentEpoch(request.name, request.epoch);
    case 'deleteTailSegment':
      await deleteTailSegment(request.name, request.key);
      return null;
    case 'readSessionView':
      return readSessionView(request.name, request.key);
    case 'writeSessionView':
      return writeSessionView(request.name, request.value);
    case 'deleteSessionView':
      await deleteSessionView(request.name, request.key);
      return null;
    case 'clearScope':
      await clearScope(request.prefix);
      return null;
  }
}

let queue: Promise<void> = Promise.resolve();

scope.onmessage = (event) => {
  const request = event.data;
  queue = queue.then(async () => {
    try {
      const value = await run(request);
      scope.postMessage({ id: request.id, ok: true, value });
    } catch (error) {
      scope.postMessage({ id: request.id, ok: false, error: String(error) });
    }
  });
};
