/// <reference lib="dom" />
import assert from 'node:assert/strict';
import test from 'node:test';
import type { SessionDetail } from '@hermit/protocol';
import { renderSessionExport, type ExportRenderOptions } from '@hermit/export';
import {
  ExportMemoryLimitError,
  MemoryExportSink,
  fetchExportStream,
  openDiskSink,
  prepareWithRetry,
  renderLocalExportWithToken,
  type ExportSink,
} from '../../../web/src/export/export-client';
import { renderLocalExportToSink } from '../../../web/src/export/local-export';

/**
 * Browser export primitives: local worker fallback, authenticated attachment
 * fetching, prepare retry on liveGap, and chunked stream download.
 */
const clientOptions: ExportRenderOptions = {
  locale: 'en',
  origin: 'http://127.0.0.1:8787',
  themeFamily: 'graphite',
  theme: 'light',
  uiFontSize: 14,
  codeFontSize: 12,
  exportedAt: '2026-01-02T00:00:00.000Z',
};

function clientDetail(): SessionDetail {
  const id = 'a'.repeat(64);
  return {
    summary: {
      id: 's-client',
      projectId: 'p',
      projectPath: '/tmp/p',
      backend: 'claude-code',
      title: 'Client export',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-02T00:00:00.000Z',
      messageCount: 1,
      model: null,
      permissionMode: null,
      costUsd: null,
      size: 10,
    },
    items: [
      {
        kind: 'user',
        id: 'u1',
        timestamp: '2026-01-01T00:00:00.000Z',
        text: 'hello',
        images: [
          {
            id,
            url: `/api/attachments/${id}?sig=abc`,
            mediaType: 'image/png',
            byteLength: 4,
            name: 'shot.png',
          },
        ],
      },
    ],
    turns: [],
  };
}

test('local export falls back to the shared renderer when no Worker exists', async () => {
  const detail = clientDetail();
  const sink = new MemoryExportSink();
  await renderLocalExportToSink(detail, 'markdown', clientOptions, 'token', sink);
  const content = await sink.toBlob('text/markdown;charset=utf-8').text();
  assert.equal(content, renderSessionExport(detail, 'markdown', clientOptions));
  assert.match(content, /\*\*User\*\*/);
});

test('local HTML export fetches attachments with the bearer token', async () => {
  const globals = globalThis as unknown as { FileReader?: unknown };
  const previousReader = globals.FileReader;
  const calls: Array<{ url: string; authorization: string | null }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), authorization: new Headers(init?.headers).get('authorization') });
    return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/png' } });
  }) as typeof fetch;
  globals.FileReader = class {
    result: string | null = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    readAsDataURL(blob: Blob) {
      void blob.arrayBuffer().then((bytes) => {
        this.result = `data:${blob.type};base64,${Buffer.from(bytes).toString('base64')}`;
        this.onload?.();
      });
    }
  };
  try {
    const detail = clientDetail();
    const html = await renderLocalExportWithToken(detail, 'html', clientOptions, 'client-token', fetchImpl);
    const user = detail.items[0];
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, user?.kind === 'user' ? user.images?.[0]?.url : '');
    assert.equal(calls[0]?.authorization, 'Bearer client-token');
    assert.match(html, /data:image\/png;base64,AQID/);
  } finally {
    globals.FileReader = previousReader;
  }
});

test('prepare retries while liveGap is reported and warns on each changed gap', async () => {
  const responses = [
    { liveGap: true, liveItems: 2, transcriptVersion: 'v1', streamUrl: '/stream' },
    { liveGap: true, liveItems: 1, transcriptVersion: 'v2', streamUrl: '/stream' },
    { liveGap: false, liveItems: 0, transcriptVersion: 'v3', streamUrl: '/stream' },
  ];
  let calls = 0;
  const gaps: number[] = [];
  const sleeps: number[] = [];
  const prepared = await prepareWithRetry({
    retries: 5,
    retryDelayMs: 7,
    onGap: (liveItems) => gaps.push(liveItems),
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    prepare: async () => {
      calls += 1;
      return responses.shift()!;
    },
  });
  assert.equal(prepared.liveGap, false);
  assert.equal(prepared.transcriptVersion, 'v3');
  assert.equal(calls, 3);
  assert.deepEqual(gaps, [2, 1]);
  assert.deepEqual(sleeps, [7, 7]);

  // Still gapped after the budget: warn once more and return the last prepare.
  let exhaustedCalls = 0;
  const exhaustedGaps: number[] = [];
  const exhausted = await prepareWithRetry({
    retries: 1,
    onGap: (liveItems) => exhaustedGaps.push(liveItems),
    sleep: async () => {},
    prepare: async () => {
      exhaustedCalls += 1;
      return { liveGap: true, liveItems: 4, transcriptVersion: `v${exhaustedCalls}`, streamUrl: '/stream' };
    },
  });
  assert.equal(exhausted.liveGap, true);
  assert.equal(exhaustedCalls, 2);
  assert.deepEqual(exhaustedGaps, [4, 4]);
});

test('stream download reads response chunks with auth instead of fetching a JSON blob', async () => {
  const encoder = new TextEncoder();
  const calls: Array<{ url: string; authorization: string | null }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), authorization: new Headers(init?.headers).get('authorization') });
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('part-one\n'));
        controller.enqueue(encoder.encode('part-two\n'));
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/markdown; charset=utf-8' },
    });
  }) as typeof fetch;
  const sink = new MemoryExportSink();
  await fetchExportStream('/api/sessions/s-client/export/stream?format=markdown', 'client-token', sink, {
    fetchImpl,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.authorization, 'Bearer client-token');
  assert.equal(await sink.toBlob('text/markdown; charset=utf-8').text(), 'part-one\npart-two\n');

  const errorFetch = (async () =>
    new Response(JSON.stringify({ error: '导出失败', code: 'export_failed' }), {
      status: 500,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch;
  await assert.rejects(
    () => fetchExportStream('/stream', 'token', new MemoryExportSink(), { fetchImpl: errorFetch }),
    /导出失败/,
  );
});

test('stream download writes chunks straight to the file sink and falls back when the picker is unavailable', async () => {
  const encoder = new TextEncoder();
  const writes: Uint8Array[] = [];
  let closed = false;
  let suggestedName = '';
  const picker = async (options?: { suggestedName?: string }) => {
    suggestedName = options?.suggestedName ?? '';
    return {
      createWritable: async () => ({
        write: async (chunk: Uint8Array) => {
          writes.push(chunk);
        },
        close: async () => {
          closed = true;
        },
        abort: async () => {},
      }),
    };
  };
  const sink = await openDiskSink('对话.md', picker);
  assert.ok(sink);
  assert.equal(suggestedName, '对话.md');
  const fetchImpl = (async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('alpha'));
        controller.enqueue(encoder.encode('beta'));
        controller.close();
      },
    });
    return new Response(stream, { status: 200 });
  }) as typeof fetch;
  await fetchExportStream('/stream', 'token', sink, { fetchImpl });
  await sink.close();
  assert.equal(closed, true);
  assert.equal(writes.length, 2);
  assert.equal(Buffer.concat(writes.map((chunk) => Buffer.from(chunk))).toString('utf8'), 'alphabeta');

  // Unsupported browser or expired activation: no picker sink, memory fallback.
  assert.equal(await openDiskSink('x.md', null), null);
  const refused = async () => {
    throw new DOMException('activation required', 'SecurityError');
  };
  assert.equal(await openDiskSink('x.md', refused), null);
  const canceled = async () => {
    throw new DOMException('canceled', 'AbortError');
  };
  await assert.rejects(() => openDiskSink('x.md', canceled), /canceled/);

  // Memory fallback is bounded and reports a dedicated error.
  const bounded = new MemoryExportSink(4);
  await bounded.write(new Uint8Array([1, 2, 3]));
  await assert.rejects(() => bounded.write(new Uint8Array([4, 5])), ExportMemoryLimitError);
  await bounded.abort();
  assert.equal(bounded.size, 0);
});

test('stream download aborts and cancels the response reader on signal abort', async () => {
  const controller = new AbortController();
  let readerCanceled = false;
  const fetchImpl = (async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(new TextEncoder().encode('first'));
      },
      cancel() {
        readerCanceled = true;
      },
    });
    return new Response(stream, { status: 200 });
  }) as typeof fetch;
  const sink: ExportSink = {
    write: async () => {
      controller.abort();
    },
    close: async () => {},
    abort: async () => {},
  };
  await assert.rejects(
    () => fetchExportStream('/stream', 'token', sink, { fetchImpl, signal: controller.signal }),
    (error: Error) => error.name === 'AbortError',
  );
  assert.equal(readerCanceled, true);
});

test('local export streams bounded chunks into a sink and honors pre-abort', async () => {
  const detail = clientDetail();
  const longText = '段落'.repeat(40_000);
  const large: SessionDetail = {
    ...detail,
    items: Array.from({ length: 8 }, (_, index) => ({
      kind: 'user' as const,
      id: `u${index}`,
      timestamp: '2026-01-01T00:00:00.000Z',
      text: `${index}:${longText}`,
    })),
  };
  const chunks: Uint8Array[] = [];
  const sink: ExportSink = {
    write: async (chunk) => {
      chunks.push(chunk);
    },
    close: async () => {},
    abort: async () => {},
  };
  await renderLocalExportToSink(large, 'markdown', clientOptions, 'token', sink);
  assert.ok(chunks.length > 1, `expected multiple chunks, got ${chunks.length}`);
  assert.ok(chunks.every((chunk) => chunk.byteLength <= 256 * 1024));
  const content = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8');
  assert.equal(content, renderSessionExport(large, 'markdown', clientOptions));

  const controller = new AbortController();
  controller.abort();
  const unused: ExportSink = {
    write: async () => {
      throw new Error('should not write');
    },
    close: async () => {},
    abort: async () => {},
  };
  await assert.rejects(
    () => renderLocalExportToSink(detail, 'markdown', clientOptions, 'token', unused, controller.signal),
    (error: Error) => error.name === 'AbortError',
  );
});

test('local worker path streams chunks with acks and cancels the worker on abort', async () => {
  const encoder = new TextEncoder();
  const requests = new Map<number, { title: string; chunks: string[]; index: number }>();
  const posted: Array<{ type?: string; id?: number }> = [];
  const FakeWorker = class {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onerror: (() => void) | null = null;
    postMessage(message: { type?: string; id?: number; detail?: SessionDetail }) {
      posted.push(message);
      if (message.type === 'ack' && message.id !== undefined) {
        const request = requests.get(message.id);
        if (!request) return;
        if (request.chunks.length === 0) {
          queueMicrotask(() => this.onmessage?.({ data: { id: message.id, type: 'done' } }));
        } else {
          const next = request.chunks.shift()!;
          const encoded = encoder.encode(next);
          queueMicrotask(() => this.onmessage?.({ data: { id: message.id, type: 'chunk', data: encoded.buffer } }));
        }
        return;
      }
      if (message.type === 'cancel') return;
      if (message.detail && message.id !== undefined) {
        const title = message.detail.summary.title;
        const request = { title, chunks: title === 'cancel' ? ['first'] : ['one', 'two'], index: 0 };
        requests.set(message.id, request);
        const first = request.chunks.shift()!;
        const encoded = encoder.encode(first);
        queueMicrotask(() => this.onmessage?.({ data: { id: message.id, type: 'chunk', data: encoded.buffer } }));
      }
    }
    terminate() {}
  };
  const globals = globalThis as unknown as { Worker?: unknown };
  const previousWorker = globals.Worker;
  globals.Worker = FakeWorker;
  try {
    const detail = clientDetail();
    const writes: string[] = [];
    const sink: ExportSink = {
      write: async (chunk) => {
        writes.push(Buffer.from(chunk).toString('utf8'));
      },
      close: async () => {},
      abort: async () => {},
    };
    await renderLocalExportToSink(detail, 'markdown', clientOptions, 'token', sink);
    assert.deepEqual(writes, ['one', 'two']);
    assert.equal(posted.filter((message) => message.type === 'ack').length, 2);

    const controller = new AbortController();
    const cancelSink: ExportSink = {
      write: async () => {
        controller.abort();
      },
      close: async () => {},
      abort: async () => {},
    };
    const cancelDetail: SessionDetail = { ...detail, summary: { ...detail.summary, title: 'cancel' } };
    await assert.rejects(
      () => renderLocalExportToSink(cancelDetail, 'markdown', clientOptions, 'token', cancelSink, controller.signal),
      (error: Error) => error.name === 'AbortError',
    );
    assert.equal(
      posted.some((message) => message.type === 'cancel'),
      true,
    );
  } finally {
    globals.Worker = previousWorker;
  }
});
