import assert from 'node:assert/strict';
import test from 'node:test';
import type { SessionDetail } from '@hermit/protocol';
import { paintCachedTranscript, type CachePaint, type CachedTranscript } from '../../web/src/state/cachePaint.ts';

/**
 * The cold-start paint is a race against the revalidation request it starts.
 * If a server response lands between the two cache reads, painting the older
 * cached copy over it shows stale content as current. These cover the
 * ordering rules directly; the hook only wires them to refs.
 */

function detail(id: string, items: number): SessionDetail {
  return {
    summary: {
      id,
      projectId: 'project',
      projectPath: '/tmp/project',
      title: id,
      createdAt: null,
      updatedAt: '2026-01-01T00:00:00.000Z',
      messageCount: items,
      model: null,
      permissionMode: null,
      costUsd: null,
      size: 1024,
    },
    items: Array.from({ length: items }, (_, index) => ({
      id: `${id}-${index}`,
      kind: 'user',
      text: 'hi',
      timestamp: null,
    })) as never,
    turns: [],
  };
}

function entry(id: string, items: number, partial: boolean, etag: string | null): CachedTranscript {
  return { detail: detail(id, items), etag, partial };
}

/** Records what the paint callback saw, in order. */
function recorder() {
  const paints: CachePaint[] = [];
  return {
    paints,
    paint: (paint: CachePaint) => {
      paints.push(paint);
    },
    ids: () => paints.map((paint) => paint.detail.items.length),
  };
}

test('a chunked transcript paints the tail, then the whole thing', async () => {
  const order: string[] = [];
  const sink = recorder();
  await paintCachedTranscript(
    's1',
    {
      tail: async () => {
        order.push('tail');
        return entry('s1', 5, true, '"etag"');
      },
      full: async () => {
        order.push('full');
        return entry('s1', 40, false, '"etag"');
      },
    },
    () => false,
    sink.paint,
  );
  assert.deepEqual(order, ['tail', 'full']);
  assert.deepEqual(sink.ids(), [5, 40]);
  // The partial paint must not hand its ETag to the conditional GET: it
  // describes the whole file, which is not on screen yet.
  assert.equal(sink.paints[0]?.etag, null);
  assert.equal(sink.paints[0]?.partial, true);
  assert.equal(sink.paints[1]?.etag, '"etag"');
  assert.equal(sink.paints[1]?.partial, false);
});

test('a single-chunk transcript paints once and never reads the whole entry', async () => {
  let fullReads = 0;
  const sink = recorder();
  await paintCachedTranscript(
    's1',
    {
      tail: async () => entry('s1', 3, false, '"etag"'),
      full: async () => {
        fullReads += 1;
        return entry('s1', 3, false, '"etag"');
      },
    },
    () => false,
    sink.paint,
  );
  assert.equal(fullReads, 0);
  assert.deepEqual(sink.ids(), [3]);
  assert.equal(sink.paints[0]?.etag, '"etag"');
});

test('a response that lands during the tail read suppresses the paint', async () => {
  let stale = false;
  const sink = recorder();
  await paintCachedTranscript(
    's1',
    {
      tail: async () => {
        // The revalidation request resolves while this read is in flight.
        stale = true;
        return entry('s1', 5, true, '"etag"');
      },
      full: async () => entry('s1', 40, false, '"etag"'),
    },
    () => stale,
    sink.paint,
  );
  assert.deepEqual(sink.paints, []);
});

test('a response that lands during the full read keeps the tail and drops the rest', async () => {
  let stale = false;
  const sink = recorder();
  await paintCachedTranscript(
    's1',
    {
      tail: async () => entry('s1', 5, true, '"etag"'),
      full: async () => {
        stale = true;
        return entry('s1', 40, false, '"etag"');
      },
    },
    () => stale,
    sink.paint,
  );
  assert.deepEqual(sink.ids(), [5]);
});

test('an empty cache paints nothing', async () => {
  const sink = recorder();
  await paintCachedTranscript('s1', { tail: async () => null, full: async () => null }, () => false, sink.paint);
  assert.deepEqual(sink.paints, []);
});

test('a partial entry whose chunks vanished still leaves the tail on screen', async () => {
  const sink = recorder();
  await paintCachedTranscript(
    's1',
    { tail: async () => entry('s1', 5, true, '"etag"'), full: async () => null },
    () => false,
    sink.paint,
  );
  assert.deepEqual(sink.ids(), [5]);
  assert.equal(sink.paints[0]?.partial, true);
});
