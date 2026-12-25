import assert from 'node:assert/strict';
import test from 'node:test';

const { DETAIL_REQUEST_TIMEOUT_MS, RequestTimeoutError, api } = await import('../../web/src/api.ts');

function abortableHang(): typeof fetch {
  return ((_input: RequestInfo | URL, init?: RequestInit) => {
    const signal = init?.signal;
    return new Promise((_resolve, reject) => {
      if (!signal) return;
      const fail = () => reject(new DOMException('Aborted', 'AbortError'));
      if (signal.aborted) fail();
      else signal.addEventListener('abort', fail, { once: true });
    });
  }) as typeof fetch;
}

test('a stalled tail detail request is aborted by its deadline as a timeout', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = abortableHang();
  try {
    await assert.rejects(
      api.sessionTail('s1', { timeoutMs: 25 }),
      (error: unknown) => error instanceof RequestTimeoutError && error.code === 'timeout',
    );
  } finally {
    globalThis.fetch = original;
  }
});

test('a caller abort stays a cancellation, not a timeout, and the default deadline is bounded', async () => {
  assert.ok(DETAIL_REQUEST_TIMEOUT_MS > 0 && DETAIL_REQUEST_TIMEOUT_MS <= 15_000);
  const original = globalThis.fetch;
  globalThis.fetch = abortableHang();
  try {
    const controller = new AbortController();
    const request = api.sessionPage('s1', { signal: controller.signal, timeoutMs: 1_000 });
    controller.abort();
    await assert.rejects(
      request,
      (error: unknown) =>
        !(error instanceof RequestTimeoutError) &&
        error instanceof Error &&
        (error.name === 'AbortError' || error.name === 'TimeoutError'),
    );
  } finally {
    globalThis.fetch = original;
  }
});
