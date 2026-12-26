import assert from 'node:assert/strict';
import test from 'node:test';

import type { SessionDetail } from '@hermit/protocol';
import {
  containsSessionReferenceContext,
  formatSessionReferenceMention,
  hasSessionReferenceContext,
  isSessionReferenceContext,
  renderSessionReferenceContext,
  stripSessionReferenceContent,
  stripSessionReferenceContext,
} from '@hermit/protocol/session-reference';
import { needsReferenceContext, resolveReferenceContext, type ReferenceContextOutcome } from './reference-context.js';
import {
  buildSessionReferenceContext,
  buildSessionReferenceContextAsync,
  type SessionReferenceContextResult,
} from './session-reference.js';

const ENVELOPE = renderSessionReferenceContext('{"entries":[]}');
const MENTION = formatSessionReferenceMention({ sessionId: 's1', label: 'S1' });

function detail(id: string, text = 'hello'): SessionDetail {
  return {
    summary: {
      id,
      projectId: 'p1',
      projectPath: '/work/ref',
      title: id,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:01:00.000Z',
      messageCount: 1,
      model: 'claude-sonnet-5-6',
      permissionMode: 'default',
      costUsd: 0,
      size: 0,
    },
    items: [{ kind: 'user', id: 'u1', text, timestamp: null }],
  };
}

function result(): SessionReferenceContextResult {
  return { text: ENVELOPE, summary: { mentions: 1, bytes: 100, truncated: true, unavailable: 2 } };
}

test('shared filter only recognizes a complete standalone envelope', () => {
  assert.equal(isSessionReferenceContext(ENVELOPE), true);
  assert.equal(isSessionReferenceContext(`  ${ENVELOPE}\n`), true);
  assert.equal(isSessionReferenceContext(`look at this\n${ENVELOPE}`), false);
  assert.equal(
    isSessionReferenceContext(renderSessionReferenceContext('x') + renderSessionReferenceContext('y')),
    false,
  );
  assert.equal(isSessionReferenceContext('## Referenced sessions\n\nmy own markdown'), false);
  assert.equal(containsSessionReferenceContext(`look\n${ENVELOPE}\nmore`), true);
  assert.equal(containsSessionReferenceContext('## Referenced sessions'), false);
});

test('shared strip removes every complete envelope without touching user markdown', () => {
  assert.equal(stripSessionReferenceContext(`hello\n${ENVELOPE}`), 'hello');
  assert.equal(stripSessionReferenceContext(`${ENVELOPE}\nhello`), 'hello');
  assert.equal(stripSessionReferenceContext(`before\n\n${ENVELOPE}\n\nafter`), 'before\nafter');
  assert.equal(stripSessionReferenceContext(`${ENVELOPE}`), '');
  assert.equal(stripSessionReferenceContext(`${ENVELOPE}\n${ENVELOPE}`), '');
  assert.equal(
    stripSessionReferenceContext(`## Referenced sessions\n\nmy notes`),
    '## Referenced sessions\n\nmy notes',
  );
});

test('shared content filter strips only top-level user text and leaves other blocks alone', () => {
  assert.equal(stripSessionReferenceContent(`hello\n${ENVELOPE}`), 'hello');
  assert.deepEqual(
    stripSessionReferenceContent([
      { type: 'text', text: `hello\n${ENVELOPE}` },
      { type: 'text', text: ENVELOPE },
      { type: 'image', source: { data: 'abc' } },
      { type: 'tool_result', tool_use_id: 't1', content: `visible ${ENVELOPE}` },
    ]),
    [
      { type: 'text', text: 'hello' },
      { type: 'image', source: { data: 'abc' } },
      { type: 'tool_result', tool_use_id: 't1', content: `visible ${ENVELOPE}` },
    ],
  );
  assert.equal(hasSessionReferenceContext([{ type: 'tool_result', tool_use_id: 't1', content: ENVELOPE }]), false);
  assert.equal(hasSessionReferenceContext([{ type: 'text', text: `hi\n${ENVELOPE}` }]), true);
});

test('builder summary counts mentions, rendered bytes, truncation and unavailable entries', () => {
  const mention = formatSessionReferenceMention({ sessionId: 's1', label: 'S1' });
  const missing = formatSessionReferenceMention({ sessionId: 's2', label: 'S2' });
  const built = buildSessionReferenceContext(`${mention} ${missing}`, 'self', (id) =>
    id === 's1' ? detail('s1') : null,
  );
  assert.ok(built);
  assert.deepEqual(built.summary, {
    mentions: 2,
    bytes: Buffer.byteLength(built.text, 'utf8'),
    truncated: false,
    unavailable: 1,
  });

  const longItems: SessionDetail['items'] = Array.from({ length: 20 }, (_, index) => ({
    kind: 'assistant' as const,
    id: `a${index}`,
    timestamp: null,
    blocks: [{ kind: 'text' as const, text: `${index} ${'x'.repeat(5000)}` }],
  }));
  const truncated = buildSessionReferenceContext(mention, 'self', () => ({
    ...detail('s1'),
    items: longItems,
  }));
  assert.ok(truncated);
  assert.equal(truncated.summary.truncated, true);
});

test('async builder drops a failed reference as missing and aborts on its own signal', async () => {
  const a = formatSessionReferenceMention({ sessionId: 's1', label: 'S1' });
  const b = formatSessionReferenceMention({ sessionId: 's2', label: 'S2' });
  const result = await buildSessionReferenceContextAsync(`${a} ${b}`, 'self', async (id) => {
    if (id === 's1') throw new Error('worker failed');
    return detail('s2');
  });
  assert.ok(result);
  assert.equal(result.summary.mentions, 2);
  assert.equal(result.summary.unavailable, 1);

  const controller = new AbortController();
  const pending = buildSessionReferenceContextAsync(
    a,
    'self',
    (_id, signal) => {
      assert.equal(signal, controller.signal);
      return new Promise((_, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason));
      });
    },
    { signal: controller.signal },
  );
  controller.abort(new Error('stop'));
  await assert.rejects(pending, /stop/);

  await assert.rejects(
    buildSessionReferenceContextAsync(a, 'self', async () => detail('s1'), { signal: controller.signal }),
    /stop/,
  );
});

test('sync builder passes the signal and rethrows only when that signal aborted', () => {
  const controller = new AbortController();
  let calls = 0;
  const result = buildSessionReferenceContext(
    MENTION,
    'self',
    (_id, signal) => {
      calls += 1;
      assert.equal(signal, controller.signal);
      return detail('s1');
    },
    { signal: controller.signal },
  );
  assert.ok(result);
  assert.equal(calls, 1);

  const partial = buildSessionReferenceContext(MENTION, 'self', () => {
    throw new Error('bad transcript');
  });
  assert.equal(partial?.summary.unavailable, 1);

  controller.abort(new Error('cancelled'));
  assert.throws(
    () => buildSessionReferenceContext(MENTION, 'self', () => detail('s1'), { signal: controller.signal }),
    /cancelled/,
  );
});

test('async failure classification ignores InteractiveCanceledError from another session', async () => {
  const canceled = Object.assign(new Error('session canceled'), {
    name: 'InteractiveCanceledError',
    reason: 'session',
  });
  const result = await buildSessionReferenceContextAsync(MENTION, 'self', async () => {
    throw canceled;
  });
  assert.ok(result);
  assert.equal(result.summary.unavailable, 1);
});

test('resolveReferenceContext does nothing without a mention or reader', async () => {
  let called = 0;
  const prepare = async () => {
    called += 1;
    return result();
  };
  const stop = new AbortController();
  assert.equal(needsReferenceContext('plain prompt', prepare), false);
  assert.equal(needsReferenceContext(MENTION, undefined), false);
  assert.equal(needsReferenceContext(MENTION, prepare), true);
  assert.deepEqual(
    await resolveReferenceContext({
      text: 'plain',
      sessionId: 'self',
      prepare,
      stopSignal: stop.signal,
      isStopped: () => false,
    }),
    { kind: 'none' },
  );
  assert.deepEqual(
    await resolveReferenceContext({
      text: MENTION,
      sessionId: 'self',
      prepare: undefined,
      stopSignal: stop.signal,
      isStopped: () => false,
    }),
    { kind: 'none' },
  );
  assert.equal(called, 0);
});

test('resolveReferenceContext returns attached with the callback summary and signal', async () => {
  const stop = new AbortController();
  let signal: AbortSignal | undefined;
  const outcome = await resolveReferenceContext({
    text: MENTION,
    sessionId: 'self',
    prepare: async (_text, _session, options) => {
      signal = options?.signal;
      assert.equal(_session, 'self');
      return result();
    },
    stopSignal: stop.signal,
    isStopped: () => false,
  });
  assert.equal(outcome.kind, 'attached');
  if (outcome.kind === 'attached') {
    assert.equal(outcome.text, ENVELOPE);
    assert.deepEqual(outcome.summary, { mentions: 1, bytes: 100, truncated: true, unavailable: 2 });
    assert.ok(outcome.durationMs >= 0);
  }
  assert.ok(signal);
  assert.equal(signal?.aborted, false);
});

test('resolveReferenceContext reports timeout, error and swallows a late rejection', async () => {
  const stop = new AbortController();
  let aborted = false;
  let rejectLate: ((error: Error) => void) | undefined;
  const timedOut = await resolveReferenceContext({
    text: MENTION,
    sessionId: null,
    timeoutMs: 5,
    stopSignal: stop.signal,
    isStopped: () => false,
    prepare: (_text, _session, options) =>
      new Promise((_, reject) => {
        rejectLate = reject;
        options?.signal?.addEventListener('abort', () => {
          aborted = true;
        });
      }),
  });
  assert.deepEqual(
    { kind: timedOut.kind, reason: timedOut.kind === 'failed' ? timedOut.reason : null },
    { kind: 'failed', reason: 'timeout' },
  );
  assert.equal(aborted, true);
  rejectLate?.(new Error('late'));
  await new Promise((resolve) => setTimeout(resolve, 0));

  const rejected = await resolveReferenceContext({
    text: MENTION,
    sessionId: null,
    stopSignal: stop.signal,
    isStopped: () => false,
    prepare: async () => {
      throw new Error('boom');
    },
  });
  assert.deepEqual(
    { kind: rejected.kind, reason: rejected.kind === 'failed' ? rejected.reason : null },
    { kind: 'failed', reason: 'error' },
  );
});

test('resolveReferenceContext cancels immediately on stop without waiting for a pending read', async () => {
  const stop = new AbortController();
  let signalAborted = false;
  const started = Date.now();
  const pending = resolveReferenceContext({
    text: MENTION,
    sessionId: null,
    timeoutMs: 60_000,
    stopSignal: stop.signal,
    isStopped: () => false,
    prepare: (_text, _session, options) =>
      new Promise(() => {
        options?.signal?.addEventListener('abort', () => {
          signalAborted = true;
        });
      }),
  });
  await new Promise((resolve) => setTimeout(resolve, 5));
  stop.abort();
  const outcome: ReferenceContextOutcome = await pending;
  assert.equal(outcome.kind, 'cancelled');
  assert.equal(signalAborted, true);
  assert.ok(Date.now() - started < 1000);

  const alreadyStopped = new AbortController();
  alreadyStopped.abort();
  let called = 0;
  assert.equal(
    (
      await resolveReferenceContext({
        text: MENTION,
        sessionId: null,
        stopSignal: alreadyStopped.signal,
        isStopped: () => false,
        prepare: async () => {
          called += 1;
          return result();
        },
      })
    ).kind,
    'cancelled',
  );
  assert.equal(called, 0);
});

test('resolveReferenceContext gives stop priority when timeout and stop coincide', async () => {
  const stop = new AbortController();
  const outcome = await resolveReferenceContext({
    text: MENTION,
    sessionId: null,
    timeoutMs: 1,
    stopSignal: stop.signal,
    isStopped: () => stop.signal.aborted,
    prepare: (_text, _session, options) =>
      new Promise((_, reject) => {
        options?.signal?.addEventListener('abort', () => {
          stop.abort();
          reject(new Error('aborted'));
        });
      }),
  });
  assert.equal(outcome.kind, 'cancelled');
});
