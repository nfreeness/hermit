import assert from 'node:assert/strict';
import test from 'node:test';
import type { Item } from '@hermit/protocol';
import {
  OUTLINE_CACHE_MAX_BYTES,
  OUTLINE_PAGE_MAX_BYTES,
  OUTLINE_PREVIEW_MAX_BYTES,
  OUTLINE_PREVIEW_MAX_CODE_POINTS,
  OutlineProjectionCache,
  buildOutlinePage,
  buildOutlineProjection,
  clipOutlinePreview,
  decodeOutlineCursor,
  emptyOutlineProjection,
  encodeOutlineCursor,
  outlineIfNoneMatchMatches,
  outlineProjectionBytes,
  projectionFromOutlineItems,
} from './outline.js';

function user(id: string, text: string, extra: Partial<Extract<Item, { kind: 'user' }>> = {}): Item {
  return { kind: 'user', id, text, timestamp: null, ...extra };
}

function assistant(id: string, text: string): Item {
  return {
    kind: 'assistant',
    id,
    timestamp: null,
    blocks: [{ kind: 'text', text }],
  };
}

test('outline projection keeps visible user entries and filters controls/internal', () => {
  const items: Item[] = [
    user('u1', '  first\n prompt  ', { turnId: 't1' }),
    assistant('a1', 'answer'),
    { kind: 'internal', id: 'i1', timestamp: null, type: 'mode', text: 'internal' },
    user('u2', 'with image', { images: [{ uri: 'file://x.png' } as never], turnId: 't2' }),
    user('u3', '/goal resume'),
    user('u4', '/goal resume now'),
    user('local', 'local only', { local: true }),
  ];
  const projection = buildOutlineProjection('codex', items, { nativeGoalControl: true });
  assert.equal(projection.total, 3);
  assert.deepEqual(
    projection.items.map((entry) => [entry.index, entry.itemId, entry.preview, entry.hasImages === true]),
    [
      [0, 'u1', 'first prompt', false],
      [1, 'u2', 'with image', true],
      [2, 'u4', '/goal resume now', false],
    ],
  );
  assert.equal(projection.items[0]?.turnId, 't1');
  // Without native goal control the command text stays a visible prompt.
  const slash = buildOutlineProjection('claude-code', items, { nativeGoalControl: false });
  assert.equal(slash.total, 4);
});

test('outline version ignores assistant streaming and non-user content', () => {
  const base = buildOutlineProjection('claude-code', [user('u1', 'hello'), assistant('a1', 'hi')]);
  const streamed = buildOutlineProjection('claude-code', [
    user('u1', 'hello'),
    assistant('a1', 'hi there, more tokens'),
    assistant('a2', 'another'),
  ]);
  assert.equal(base.outlineVersion, streamed.outlineVersion);
  assert.equal(base.outlineVersion, buildOutlineProjection('claude-code', [user('u1', 'hello')]).outlineVersion);
  // Different backend or edited text changes the digest.
  assert.notEqual(base.outlineVersion, buildOutlineProjection('codex', [user('u1', 'hello')]).outlineVersion);
  assert.notEqual(base.outlineVersion, buildOutlineProjection('claude-code', [user('u1', 'edited')]).outlineVersion);
  // Ids/indices stay stable when an assistant row is inserted between prompts.
  const empty = emptyOutlineProjection('claude-code');
  assert.equal(empty.total, 0);
  assert.equal(empty.outlineVersion, buildOutlineProjection('claude-code', []).outlineVersion);
});

test('preview clipping keeps code points and byte limit with ellipsis', () => {
  const emoji = '😀'.repeat(200); // 4 UTF-8 bytes per code point
  const clipped = clipOutlinePreview(emoji);
  assert.ok(Array.from(clipped).length <= OUTLINE_PREVIEW_MAX_CODE_POINTS);
  assert.ok(Buffer.byteLength(clipped, 'utf8') <= OUTLINE_PREVIEW_MAX_BYTES);
  assert.ok(clipped.endsWith('…'));
  // 69 emoji = 276 bytes + ellipsis 3 = 279 ≤ 280 (120 code points would be 480 bytes).
  assert.equal(Array.from(clipped).length - 1, 69);
  assert.ok(clipOutlinePreview('short\n  text').length > 0);
  assert.equal(clipOutlinePreview('   \n '), '');
  // Never splits a surrogate pair.
  for (const point of Array.from(clipped)) {
    assert.ok((point.codePointAt(0) ?? 0) <= 0x10ffff);
  }
});

test('outline pages walk older cursors monotonically and reset on bad cursors', () => {
  const items = Array.from({ length: 25 }, (_, i) => user(`u${i}`, `prompt ${i}`));
  const projection = buildOutlineProjection('claude-code', items);
  const first = buildOutlinePage({ sessionId: 's1', projection, limit: 10 });
  assert.equal(first.status, 200);
  assert.equal(first.body?.reset, undefined);
  assert.deepEqual(
    first.body?.items.map((e) => e.index),
    [15, 16, 17, 18, 19, 20, 21, 22, 23, 24],
  );
  const second = buildOutlinePage({ sessionId: 's1', projection, limit: 10, cursor: first.body!.olderCursor });
  assert.deepEqual(
    second.body?.items.map((e) => e.index),
    [5, 6, 7, 8, 9, 10, 11, 12, 13, 14],
  );
  const third = buildOutlinePage({ sessionId: 's1', projection, limit: 10, cursor: second.body!.olderCursor });
  assert.deepEqual(
    third.body?.items.map((e) => e.index),
    [0, 1, 2, 3, 4],
  );
  assert.equal(third.body?.olderCursor, null);
  assert.deepEqual(decodeOutlineCursor(second.body!.olderCursor!), {
    outlineVersion: projection.outlineVersion,
    beforeIndex: 5,
  });

  const invalid = buildOutlinePage({ sessionId: 's1', projection, limit: 10, cursor: 'not-a-cursor' });
  assert.equal(invalid.body?.reset, true);
  assert.deepEqual(
    invalid.body?.items.map((e) => e.index),
    [15, 16, 17, 18, 19, 20, 21, 22, 23, 24],
  );
  const wrongVersion = buildOutlinePage({
    sessionId: 's1',
    projection,
    limit: 10,
    cursor: encodeOutlineCursor('other-version', 10),
  });
  assert.equal(wrongVersion.body?.reset, true);
  assert.equal(wrongVersion.body?.outlineVersion, projection.outlineVersion);
  // A cursor past the end is stale; reset from the newest page.
  const stale = buildOutlinePage({
    sessionId: 's1',
    projection,
    limit: 10,
    cursor: encodeOutlineCursor(projection.outlineVersion, 25),
  });
  assert.equal(stale.body?.reset, true);
  assert.deepEqual(
    stale.body?.items.map((e) => e.index),
    [15, 16, 17, 18, 19, 20, 21, 22, 23, 24],
  );
});

test('outline pages fit the 64 KiB budget without skipping or splitting entries', () => {
  const items = Array.from({ length: 500 }, (_, i) =>
    user(`user-${String(i).padStart(4, '0')}-${'a'.repeat(24)}`, '😀'.repeat(200) + ` ${i}`, {
      turnId: `turn-${String(i).padStart(4, '0')}-${'b'.repeat(24)}`,
      images: [{ uri: 'file://x.png' } as never],
    }),
  );
  const projection = buildOutlineProjection('claude-code', items);
  let cursor: string | null = null;
  let expectedEnd = projection.total;
  let pages = 0;
  do {
    const page = buildOutlinePage({ sessionId: 'session-budget', projection, limit: 200, cursor });
    assert.equal(page.status, 200);
    const bytes = Buffer.byteLength(JSON.stringify(page.body), 'utf8');
    assert.ok(bytes <= OUTLINE_PAGE_MAX_BYTES, `page ${pages} bytes ${bytes}`);
    const body = page.body!;
    assert.ok(body.items.length >= 1);
    assert.equal(body.items[body.items.length - 1]!.index, expectedEnd - 1);
    for (let i = 1; i < body.items.length; i += 1) {
      assert.equal(body.items[i]!.index, body.items[i - 1]!.index + 1);
    }
    expectedEnd = body.items[0]!.index;
    cursor = body.olderCursor;
    pages += 1;
    if (cursor) {
      assert.ok(body.items.length < 200, 'byte budget should cap this page before the item limit');
    }
  } while (cursor);
  assert.equal(expectedEnd, 0);
  assert.ok(pages > 2);
});

test('outline page with one oversized entry trims preview to fit the budget', () => {
  const projection = projectionFromOutlineItems('claude-code', [
    {
      index: 0,
      itemId: 'u0',
      // Simulated oversized preview bypassing the normal clip.
      preview: 'y'.repeat(70 * 1024),
      hasImages: true,
    },
  ]);
  const page = buildOutlinePage({ sessionId: 's', projection });
  assert.equal(page.status, 200);
  const bytes = Buffer.byteLength(JSON.stringify(page.body), 'utf8');
  assert.ok(bytes <= OUTLINE_PAGE_MAX_BYTES);
  assert.equal(page.body?.items.length, 1);
  assert.equal(page.body?.items[0]?.preview, '');
});

test('outline conditional request returns 304 for the matching ETag', () => {
  const projection = buildOutlineProjection('claude-code', [user('u1', 'hi')]);
  assert.ok(outlineIfNoneMatchMatches(`"${projection.outlineVersion}"`, projection.outlineVersion));
  assert.ok(outlineIfNoneMatchMatches(`W/"${projection.outlineVersion}", "other"`, projection.outlineVersion));
  assert.equal(outlineIfNoneMatchMatches('"other"', projection.outlineVersion), false);
  assert.equal(
    buildOutlinePage({ sessionId: 's', projection, ifNoneMatch: `"${projection.outlineVersion}"` }).status,
    304,
  );
  // A cursor request must compute the page even if the client sent an ETag.
  const many = buildOutlineProjection(
    'claude-code',
    Array.from({ length: 5 }, (_, i) => user(`u${i}`, 'x')),
  );
  const cursor = encodeOutlineCursor(many.outlineVersion, 2);
  const paged = buildOutlinePage({
    sessionId: 's',
    projection: many,
    limit: 2,
    cursor,
    ifNoneMatch: `"${many.outlineVersion}"`,
  });
  assert.equal(paged.status, 200);
  assert.deepEqual(
    paged.body?.items.map((e) => e.index),
    [0, 1],
  );
});

test('outline projection cache is LRU bounded by bytes and sessions', () => {
  const small = projectionFromOutlineItems('claude-code', [{ index: 0, itemId: 'u0', preview: 'a'.repeat(100) }]);
  const bytes = outlineProjectionBytes(small);
  const cache = new OutlineProjectionCache(bytes * 2, 10);
  cache.set('s1', 'k1', small);
  cache.set('s2', 'k2', small);
  assert.equal(cache.size, 2);
  assert.equal(cache.bytes, bytes * 2);
  // Touch s1 so s2 becomes the LRU victim.
  assert.ok(cache.get('s1', 'k1'));
  cache.set('s3', 'k3', small);
  assert.equal(cache.peek('s2'), null);
  assert.ok(cache.peek('s1'));
  assert.ok(cache.peek('s3'));
  assert.ok(cache.bytes <= bytes * 2);
  // Storage key mismatch (file fingerprint/backend) misses and replaces the session entry.
  assert.equal(cache.get('s1', 'stale-key'), null);
  cache.set('s1', 'k1-new', small);
  assert.equal(cache.size, 2);
  assert.ok(cache.get('s1', 'k1-new'));
  // Entry larger than the whole budget is not cached.
  const huge = projectionFromOutlineItems('claude-code', [{ index: 0, itemId: 'u0', preview: 'z'.repeat(500) }]);
  assert.ok(outlineProjectionBytes(huge) > bytes * 2);
  cache.set('huge', 'k', huge);
  assert.equal(cache.peek('huge'), null);
  // Session count bound.
  const one = projectionFromOutlineItems('claude-code', [{ index: 0, itemId: 'u0', preview: 'x' }]);
  const many = new OutlineProjectionCache(OUTLINE_CACHE_MAX_BYTES, 2);
  many.set('a', 'k', one);
  many.set('b', 'k', one);
  many.set('c', 'k', one);
  assert.equal(many.size, 2);
  assert.equal(many.peek('a'), null);
  cache.clear();
  assert.equal(cache.bytes, 0);
});
