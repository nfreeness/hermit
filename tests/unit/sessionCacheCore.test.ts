import assert from 'node:assert/strict';
import test from 'node:test';
import 'fake-indexeddb/auto';
import type { SessionDetail } from '@hermit/protocol';

/**
 * The cache is the only thing between a cold phone and a re-download, so its
 * failure modes are all silent: a stale entry, a scope leak or an eviction bug
 * just shows the wrong conversation. These cover the storage rules directly;
 * the worker is a transport around this module.
 */

const {
  MAX_SESSION_VIEWS,
  MAX_TRANSCRIPT_BYTES,
  MAX_TRANSCRIPTS,
  clearScope,
  deleteSessionView,
  deleteTranscript,
  readList,
  readSessionView,
  readSessionViewIndex,
  readTranscript,
  readTranscriptTail,
  writeList,
  writeSessionView,
  writeTranscript,
} = await import('../../web/src/state/sessionCacheCore.ts');

test.after(async () => {
  await clearScope('test-cache.');
});

let counter = 0;
function scope(): string {
  counter += 1;
  return `test-cache.${counter}`;
}

function detail(id: string, size = 1024, running = false): SessionDetail {
  return {
    summary: {
      id,
      projectId: 'project',
      projectPath: '/tmp/project',
      title: id,
      createdAt: null,
      updatedAt: '2026-01-01T00:00:00.000Z',
      messageCount: 1,
      model: null,
      permissionMode: null,
      costUsd: null,
      size,
      ...(running ? { running: true, held: true, runningSource: 'hermit' as const } : {}),
    },
    items: [{ id: `${id}-item`, kind: 'user', text: 'hi', timestamp: null } as never],
    turns: [],
  };
}

/** Items large enough to span several 2 MB chunks. */
function bigDetail(id: string, count: number, textBytes: number): SessionDetail {
  const base = detail(id, 1024);
  base.items = Array.from({ length: count }, (_, index) => ({
    id: `${id}-${index}`,
    kind: 'user',
    text: `${index}`.padStart(8, '0') + 'x'.repeat(textBytes),
    timestamp: null,
  })) as never;
  return base;
}

/**
 * Items big enough that the entry itself exceeds the per-entry limit. The
 * limit is what the entry retains, not the source file's size: strings are
 * charged two bytes per character, so a 1 MB row weighs 2 MB.
 */
function oversized(id: string): SessionDetail {
  const rows = Math.ceil(MAX_TRANSCRIPT_BYTES / (2 * 1024 * 1024)) + 1;
  return bigDetail(id, rows, 1024 * 1024);
}

test('a transcript round-trips through IndexedDB', async () => {
  const name = scope();
  await writeTranscript(name, 's1', detail('s1'), '"etag-1"');
  const cached = await readTranscript(name, 's1');
  assert.ok(cached);
  assert.equal(cached.etag, '"etag-1"');
  assert.equal(cached.detail.summary.id, 's1');
  assert.equal(cached.detail.items.length, 1);
});

test('a large transcript is chunked, and the tail is the newest screenful', async () => {
  const name = scope();
  const full = bigDetail('s1', 30, 100 * 1024);
  await writeTranscript(name, 's1', full, '"etag"');

  const tail = await readTranscriptTail(name, 's1');
  assert.ok(tail);
  assert.equal(tail.partial, true);
  assert.ok(tail.detail.items.length > 0);
  assert.ok(tail.detail.items.length < 30);
  // The tail ends where the transcript ends, and it is a contiguous run.
  assert.equal(tail.detail.items.at(-1)?.id, 's1-29');
  assert.equal(tail.detail.items[0]?.id, `s1-${30 - tail.detail.items.length}`);
  // A partial paint must still carry a cursor: the first row of the tail is
  // one the server can page before, so scrolling up does not need to reload
  // the tail first.
  assert.equal(tail.detail.hasMoreBefore, true);
  assert.equal(tail.detail.before, tail.detail.items[0]?.id);

  const whole = await readTranscript(name, 's1');
  assert.ok(whole);
  assert.equal(whole.partial, false);
  assert.deepEqual(
    whole.detail.items.map((item) => item.id),
    Array.from({ length: 30 }, (_, index) => `s1-${index}`),
  );
});

test('a small transcript is one chunk and reads as complete', async () => {
  const name = scope();
  await writeTranscript(name, 's1', detail('s1'), null);
  const tail = await readTranscriptTail(name, 's1');
  assert.ok(tail);
  assert.equal(tail.partial, false);
  assert.equal(tail.detail.items.length, 1);
});

test('rewriting with fewer items drops the old chunks', async () => {
  const name = scope();
  await writeTranscript(name, 's1', bigDetail('s1', 30, 100 * 1024), null);
  await writeTranscript(name, 's1', bigDetail('s1', 2, 10), null);
  const whole = await readTranscript(name, 's1');
  assert.ok(whole);
  assert.deepEqual(
    whole.detail.items.map((item) => item.id),
    ['s1-0', 's1-1'],
  );
});

test('the cached copy never carries live run state', async () => {
  const name = scope();
  const value = detail('s1', 1024, true);
  value.summary.turnEnded = false;
  value.summary.activity = { kind: 'thinking', text: 'checking' };
  await writeTranscript(name, 's1', value, null);
  const cached = await readTranscript(name, 's1');
  assert.ok(cached);
  assert.equal('running' in cached.detail.summary, false);
  assert.equal('held' in cached.detail.summary, false);
  assert.equal('runningSource' in cached.detail.summary, false);
  assert.equal('turnEnded' in cached.detail.summary, false);
  assert.equal('activity' in cached.detail.summary, false);
});

test('a fresh list snapshot keeps live run state together with its ETag', async () => {
  const name = scope();
  const summary = detail('s1', 1024, true).summary;
  await writeList(name, { projects: [], sessions: [summary], etag: '"list"' });
  const cached = await readList(name);
  assert.ok(cached);
  // The ETag describes this exact body. A 304 must keep the spinner, not
  // paint a list with its live fields removed.
  assert.equal(cached.sessions[0]?.running, true);
  assert.equal(cached.sessions[0]?.held, true);
  assert.equal(cached.sessions[0]?.runningSource, 'hermit');
  assert.equal(cached.etag, '"list"');
});

test('an aged list snapshot drops live state and its ETag', async () => {
  const name = scope();
  const summary = detail('s1', 1024, true).summary;
  await writeList(name, { projects: [], sessions: [summary], etag: '"list"' });
  const realNow = Date.now;
  Date.now = () => realNow() + 61_000;
  try {
    const cached = await readList(name);
    assert.ok(cached);
    assert.equal(cached.sessions[0]?.running, undefined);
    assert.equal(cached.sessions[0]?.held, undefined);
    assert.equal(cached.sessions[0]?.control, undefined);
    // Without the matching body the ETag cannot revalidate a stripped list.
    assert.equal(cached.etag, null);
  } finally {
    Date.now = realNow;
  }
});

test('control never round-trips through the list cache, and disables its ETag', async () => {
  const name = scope();
  const base = detail('s1', 1024, false).summary;
  const summary = {
    ...base,
    control: {
      holder: 'external' as const,
      phase: 'running' as const,
      revision: 'rev-1',
      fork: { mode: 'full' as const, token: 'tok-1' },
    },
  };
  await writeList(name, { projects: [], sessions: [summary], etag: '"list"' });
  const cached = await readList(name);
  assert.ok(cached);
  assert.equal(cached.sessions[0]?.control, undefined);
  // The stored body no longer matches the ETag it was written with, so the
  // cold start must fetch unconditionally instead of revalidating to a 304.
  assert.equal(cached.etag, null);
});

test('a fresh list without control keeps its ETag', async () => {
  const name = scope();
  const summary = detail('s1', 1024, false).summary;
  await writeList(name, { projects: [], sessions: [summary], etag: '"list-plain"' });
  const cached = await readList(name);
  assert.ok(cached);
  assert.equal(cached.sessions[0]?.control, undefined);
  assert.equal(cached.etag, '"list-plain"');
});

test('an aged list with control strips both control and live fields', async () => {
  const name = scope();
  const base = detail('s1', 1024, true).summary;
  const summary = {
    ...base,
    control: { holder: 'background' as const, phase: 'finished' as const, action: 'release' as const, revision: 'r' },
  };
  await writeList(name, { projects: [], sessions: [summary], etag: '"list"' });
  const realNow = Date.now;
  Date.now = () => realNow() + 61_000;
  try {
    const cached = await readList(name);
    assert.ok(cached);
    assert.equal(cached.sessions[0]?.control, undefined);
    assert.equal(cached.sessions[0]?.running, undefined);
    assert.equal(cached.sessions[0]?.held, undefined);
    assert.equal(cached.sessions[0]?.runningSource, undefined);
    assert.equal(cached.etag, null);
  } finally {
    Date.now = realNow;
  }
});

test('the cached transcript never carries control', async () => {
  const name = scope();
  const value = detail('s1');
  value.summary.control = { holder: 'external', phase: 'idle', revision: 'rev' };
  await writeTranscript(name, 's1', value, null);
  const cached = await readTranscript(name, 's1');
  assert.ok(cached);
  assert.equal(cached.detail.summary.control, undefined);
  const tail = await readTranscriptTail(name, 's1');
  assert.ok(tail);
  assert.equal(tail.detail.summary.control, undefined);
});

test('an entry older than the retention window is not served', async () => {
  const name = scope();
  await writeTranscript(name, 's1', detail('s1'), null);
  const realNow = Date.now;
  Date.now = () => realNow() + 31 * 24 * 60 * 60 * 1000;
  try {
    assert.equal(await readTranscript(name, 's1'), null);
  } finally {
    Date.now = realNow;
  }
});

test('the least recently written transcripts are evicted past the limit', async () => {
  const name = scope();
  for (let i = 0; i < MAX_TRANSCRIPTS + 1; i += 1) {
    await writeTranscript(name, `s${i}`, detail(`s${i}`), null);
  }
  let present = 0;
  for (let i = 0; i < MAX_TRANSCRIPTS + 1; i += 1) {
    if (await readTranscript(name, `s${i}`)) present += 1;
  }
  assert.equal(present, MAX_TRANSCRIPTS);
});

test('a transcript past the per-entry limit is not written', async () => {
  const name = scope();
  assert.equal(await writeTranscript(name, 'big', oversized('big'), null), false);
  assert.equal(await readTranscript(name, 'big'), null);
});

test('the page cursor round-trips, so a switch can keep loading older rows', async () => {
  const name = scope();
  const page = { ...bigDetail('s1', 4, 10), hasMoreBefore: true, before: 's1-0' };
  await writeTranscript(name, 's1', page, null);
  const whole = await readTranscript(name, 's1');
  assert.ok(whole);
  assert.equal(whole.detail.hasMoreBefore, true);
  assert.equal(whole.detail.before, 's1-0');
});

test('the branch list round-trips, so a cold paint keeps its badge', async () => {
  const name = scope();
  const base = bigDetail('s1', 4, 10);
  const branches = [
    {
      tipUuid: 'b2',
      divergenceUuid: 'a1',
      lastAt: '2026-01-01T00:00:00.000Z',
      preview: 'abandoned',
      entrypoint: 'cli',
      messageCount: 2,
    },
  ];
  await writeTranscript(name, 's1', { ...base, branches }, null);
  const whole = await readTranscript(name, 's1');
  assert.ok(whole);
  assert.deepEqual(whole.detail.branches, branches);
  // The first paint reads only the tail chunk; the badge must survive it too.
  const tail = await readTranscriptTail(name, 's1');
  assert.ok(tail);
  assert.deepEqual(tail.detail.branches, branches);
});

test('a cached transcript without branches reads as an empty list', async () => {
  const name = scope();
  await writeTranscript(name, 's1', bigDetail('s1', 4, 10), null);
  const whole = await readTranscript(name, 's1');
  assert.ok(whole);
  assert.deepEqual(whole.detail.branches, []);
});

test('a tail paint carries a cursor for the page above it', async () => {
  const name = scope();
  await writeTranscript(name, 's1', bigDetail('s1', 30, 100 * 1024), null);
  const tail = await readTranscriptTail(name, 's1');
  assert.ok(tail);
  assert.equal(tail.detail.hasMoreBefore, true);
  // Every row id is a server cursor: the page ends just before this one, so
  // the reader can walk upwards without reloading the tail.
  assert.equal(tail.detail.before, tail.detail.items[0]?.id);
});

test('a page of a huge file is charged for the page, not for the file', async () => {
  const name = scope();
  // A 38 MB file whose loaded window is a few rows: the file size would put it
  // near the per-entry limit on its own, but the entry only retains the rows.
  const base = bigDetail('s1', 4, 10);
  const page = { ...base, summary: { ...base.summary, size: 38 * 1024 * 1024 } };
  assert.equal(await writeTranscript(name, 's1', page, null), true);
  const cached = await readTranscript(name, 's1');
  assert.ok(cached);
  assert.equal(cached.detail.summary.size, 38 * 1024 * 1024);
});

test('a deleted transcript is gone', async () => {
  const name = scope();
  await writeTranscript(name, 's1', detail('s1'), null);
  await deleteTranscript(name, 's1');
  assert.equal(await readTranscript(name, 's1'), null);
});

test('scopes do not see each other', async () => {
  const first = scope();
  const second = scope();
  await writeTranscript(first, 's1', detail('s1'), null);
  assert.equal(await readTranscript(second, 's1'), null);
});

test('a record whose summary id does not match the key is not served', async () => {
  const name = scope();
  await writeTranscript(name, 's1', detail('other'), null);
  assert.equal(await readTranscript(name, 's1'), null);
});

test('a write reports whether it landed', async () => {
  const name = scope();
  assert.equal(await writeTranscript(name, 's1', detail('s1'), null), true);
  assert.equal(await writeTranscript(name, 'big', oversized('big'), null), false);
});

test('a reading anchor round-trips, updates, and deletes through the bounded view store', async () => {
  const name = scope();
  assert.equal(await readSessionView(name, 's1'), null);
  const saved = await writeSessionView(name, {
    id: 's1',
    anchorId: 't:turn-1',
    anchorOffset: -12,
    innerId: 'x:block-2',
    innerOffset: 4,
  });
  assert.equal(saved, true);
  const view = await readSessionView(name, 's1');
  assert.ok(view);
  assert.equal(view.id, 's1');
  assert.equal(view.anchorId, 't:turn-1');
  assert.equal(view.anchorOffset, -12);
  assert.equal(view.innerId, 'x:block-2');
  assert.equal(view.innerOffset, 4);
  assert.ok(view.savedAt > 0);

  await writeSessionView(name, { id: 's1', anchorId: 'i:item-9', anchorOffset: 20 });
  const updated = await readSessionView(name, 's1');
  assert.equal(updated?.anchorId, 'i:item-9');
  assert.equal(updated?.innerId, undefined);

  await deleteSessionView(name, 's1');
  assert.equal(await readSessionView(name, 's1'), null);
});

test('the view store stays bounded by newest use and ignores malformed records', async () => {
  const name = scope();
  for (let index = 0; index < MAX_SESSION_VIEWS + 5; index += 1) {
    await writeSessionView(name, { id: 's' + index, anchorId: 'i:item-' + index, anchorOffset: 0 });
  }
  const rows = await readSessionViewIndex(name);
  assert.equal(rows.length, MAX_SESSION_VIEWS);
  // The oldest first-written records were evicted; the newest are kept.
  assert.equal(await readSessionView(name, 's0'), null);
  assert.ok(await readSessionView(name, 's' + (MAX_SESSION_VIEWS + 4)));

  // Malformed records degrade to "no saved anchor" instead of throwing.
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction('session-views', 'readwrite');
    tx.objectStore('session-views').put({
      id: 'broken',
      anchorId: '',
      anchorOffset: Number.NaN,
      savedAt: Date.now(),
      usedAt: Date.now(),
    });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  db.close();
  assert.equal(await readSessionView(name, 'broken'), null);
});

test('upgrade from schema 8 adds the view store without clearing history or tail rows', async () => {
  const name = scope();
  await new Promise<void>((resolve, reject) => {
    const request = indexedDB.open(name, 8);
    request.onupgradeneeded = () => {
      const db = request.result;
      db.createObjectStore('transcripts', { keyPath: 'id' });
      db.createObjectStore('transcript-chunks', { keyPath: ['sessionId', 'index'] });
      db.createObjectStore('lists', { keyPath: 'key' });
      db.createObjectStore('transcript-index', { keyPath: 'id' });
      db.createObjectStore('tail-segments', { keyPath: 'sessionId' });
      db.createObjectStore('tail-index', { keyPath: 'id' });
      db.createObjectStore('tail-state', { keyPath: 'key' });
      request.transaction!.objectStore('lists').put({
        key: 'default',
        schema: 7,
        listVersion: 1,
        list: { projects: [], sessions: [] },
        etag: '\"old-list\"',
        savedAt: Date.now(),
      });
      request.transaction!.objectStore('tail-segments').put({
        sessionId: 's1',
        schema: 8,
        currentEpoch: 'E1',
        metaVersion: 'm1',
        contentOrder: { epoch: 'E1', ms: 1, seq: 1 },
        metadataComplete: true,
        updatedItemsComplete: true,
        summary: detail('s1').summary,
        items: [],
        savedAt: Date.now(),
        bytes: 1,
        usedAt: Date.now(),
      });
    };
    request.onsuccess = () => {
      request.result.close();
      resolve();
    };
    request.onerror = () => reject(request.error);
  });

  // Opening at schema 9 upgrades in place and preserves history/tail rows;
  // the old list row carries the previous list version and is invalidated.
  assert.equal(await readList(name), null);
  const core = await import('../../web/src/state/sessionCacheCore.ts');
  const tail = await core.readTailSegment(name, 's1');
  assert.equal(tail?.metaVersion, 'm1');
  assert.equal(await writeSessionView(name, { id: 's1', anchorId: 't:turn-1', anchorOffset: 3 }), true);
  assert.equal((await readSessionView(name, 's1'))?.anchorId, 't:turn-1');

  const upgraded = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  for (const store of [
    'transcripts',
    'transcript-chunks',
    'lists',
    'transcript-index',
    'tail-segments',
    'tail-index',
    'tail-state',
    'session-views',
  ]) {
    assert.equal(upgraded.objectStoreNames.contains(store), true, store);
  }
  upgraded.close();
});

test('a blocked or unavailable IndexedDB degrades view persistence to no cache', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  try {
    Object.defineProperty(globalThis, 'indexedDB', { value: undefined, configurable: true, writable: true });
    const name = scope();
    assert.equal(await readSessionView(name, 's1'), null);
    assert.equal(await writeSessionView(name, { id: 's1', anchorId: 't:1', anchorOffset: 0 }), false);
    await deleteSessionView(name, 's1');
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'indexedDB', descriptor);
  }
});
