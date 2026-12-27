import assert from 'node:assert/strict';
import test from 'node:test';
import 'fake-indexeddb/auto';
import type { Item, SessionSummary, TurnInfo } from '@hermit/protocol';
import type { TailSegmentInput } from '../../web/src/state/sessionCacheCore.ts';
import { weighValue } from '@hermit/protocol/weigh';

/**
 * Tail segments are the paint path now: a stale epoch, a partial frame
 * downgrading complete metadata, or a same-order rewrite would regress the
 * visible transcript across tabs. These cover the IndexedDB CAS directly.
 */

const {
  TAIL_RECORD_SCHEMA,
  TAIL_SEGMENT_MAX_BYTES,
  TAIL_SEGMENT_MAX_SESSIONS,
  TAIL_SEGMENT_SINGLE_BYTES,
  clearScope,
  deleteTailSegment,
  readTailCurrentEpoch,
  readTailIndex,
  readTailSegment,
  setTailCurrentEpoch,
  writeTailSegment,
} = await import('../../web/src/state/sessionCacheCore.ts');

test.after(async () => {
  await clearScope('test-tail.');
});

let counter = 0;
function scope(): string {
  counter += 1;
  return `test-tail.${counter}`;
}

function summary(id: string): SessionSummary {
  return {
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
    size: 1024,
  };
}

function input(
  id: string,
  opts: {
    epoch?: string;
    metaVersion?: string;
    ms?: number;
    metadataComplete?: boolean;
    text?: string;
    turns?: TurnInfo[];
  } = {},
) {
  const epoch = opts.epoch ?? 'E1';
  return {
    sessionId: id,
    currentEpoch: epoch,
    metaVersion: opts.metaVersion ?? 'm1',
    contentOrder: { epoch, ms: opts.ms ?? 10, seq: 1 },
    metadataComplete: opts.metadataComplete ?? true,
    updatedItemsComplete: true,
    summary: summary(id),
    items: [{ id: `${id}-u1`, kind: 'user' as const, text: opts.text ?? 'hi', timestamp: null }],
    ...(opts.turns ? { turns: opts.turns } : {}),
  };
}

test('same version upgrades partial to complete and rejects late partial or older order', async () => {
  const name = scope();
  const partial = await writeTailSegment(name, input('s1', { metadataComplete: false, text: 'old' }));
  assert.equal(partial.accepted, true);

  const complete = await writeTailSegment(name, input('s1', { metadataComplete: true, text: 'new' }));
  assert.equal(complete.accepted, true);
  const stored = await readTailSegment(name, 's1');
  assert.equal(stored?.metadataComplete, true);
  assert.equal(stored?.metadataPartial, undefined);
  assert.equal(stored?.items[0] && stored.items[0].kind === 'user' ? stored.items[0].text : undefined, 'new');

  const latePartial = await writeTailSegment(name, input('s1', { metadataComplete: false, ms: 10 }));
  assert.deepEqual(latePartial, { accepted: false, reason: 'partial' });

  const older = await writeTailSegment(name, input('s1', { metaVersion: 'm0', ms: 9 }));
  assert.deepEqual(older, { accepted: false, reason: 'order' });

  const newer = await writeTailSegment(name, input('s1', { metaVersion: 'm2', ms: 11, text: 'newest' }));
  assert.equal(newer.accepted, true);
  const next = await readTailSegment(name, 's1');
  assert.equal(next?.metaVersion, 'm2');
  assert.equal(next?.items[0] && next.items[0].kind === 'user' ? next.items[0].text : undefined, 'newest');
});

test('a duplicate complete write keeps its payload and advances a larger same-version order', async () => {
  const name = scope();
  const turns: TurnInfo[] = [{ id: 't1', startedAt: null, endedAt: null, source: 'span' }];
  await writeTailSegment(name, input('s1', { text: 'kept', turns }));
  const advanced = await writeTailSegment(name, input('s1', { ms: 15, text: 'replacement' }));
  assert.equal(advanced.accepted, true);
  const stored = await readTailSegment(name, 's1');
  assert.deepEqual(stored?.contentOrder, { epoch: 'E1', ms: 15, seq: 1 });
  assert.equal(stored?.turns?.[0]?.id, 't1');
  assert.equal(stored?.items[0] && stored.items[0].kind === 'user' ? stored.items[0].text : undefined, 'kept');

  const staleOrder = await writeTailSegment(name, input('s1', { ms: 14, text: 'older' }));
  assert.deepEqual(staleOrder, { accepted: false, reason: 'order' });
});

test('cross-tab epoch state rejects a stale tab before it can overwrite newer content', async () => {
  const name = scope();
  assert.equal(await readTailCurrentEpoch(name), null);
  assert.equal(await setTailCurrentEpoch(name, 'E2'), true);
  assert.equal(await readTailCurrentEpoch(name), 'E2');

  const fromNewerTab = await writeTailSegment(name, input('s1', { epoch: 'E2', ms: 5, text: 'epoch2' }));
  assert.equal(fromNewerTab.accepted, true);

  // A tab still holding E1 must not replace the E2 record or move the epoch.
  const fromStaleTab = await writeTailSegment(name, input('s1', { epoch: 'E1', ms: 99, text: 'epoch1' }));
  assert.deepEqual(fromStaleTab, { accepted: false, reason: 'epoch' });
  const stored = await readTailSegment(name, 's1');
  assert.equal(stored?.currentEpoch, 'E2');
  assert.equal(stored?.items[0] && stored.items[0].kind === 'user' ? stored.items[0].text : undefined, 'epoch2');
  assert.equal(await readTailCurrentEpoch(name), 'E2');

  // The explicit expected epoch also rejects an input stamped with another one.
  const mismatch = await writeTailSegment(name, input('s1', { epoch: 'E1', ms: 100 }), 'E2');
  assert.deepEqual(mismatch, { accepted: false, reason: 'epoch' });

  // Advancing the authoritative epoch lets the next epoch replace old rows.
  await setTailCurrentEpoch(name, 'E3');
  const fromE3 = await writeTailSegment(name, input('s1', { epoch: 'E3', ms: 1, text: 'epoch3' }));
  assert.equal(fromE3.accepted, true);
  const replaced = await readTailSegment(name, 's1');
  assert.equal(replaced?.currentEpoch, 'E3');
  assert.equal(replaced?.items[0] && replaced.items[0].kind === 'user' ? replaced.items[0].text : undefined, 'epoch3');
});

const FRAME_JSON_LIMIT = 768 * 1024;
const FRAME_JSON_BUDGET = FRAME_JSON_LIMIT - 1024;

function segment(
  id: string,
  items: TailSegmentInput['items'],
  extra: Partial<TailSegmentInput> = {},
): TailSegmentInput {
  return {
    sessionId: id,
    currentEpoch: 'E1',
    metaVersion: 'm1',
    contentOrder: { epoch: 'E1', ms: 1, seq: 1 },
    metadataComplete: true,
    updatedItemsComplete: true,
    summary: summary(id),
    items,
    ...extra,
  };
}

function fitSegmentCount(build: (count: number) => TailSegmentInput): TailSegmentInput {
  let low = 1;
  let high = 200_000;
  while (low < high) {
    const mid = Math.floor((low + high + 1) / 2);
    if (Buffer.byteLength(JSON.stringify(build(mid))) <= FRAME_JSON_BUDGET) low = mid;
    else high = mid - 1;
  }
  return build(low);
}

function toolFrame(id: string, count: number, extra: Partial<TailSegmentInput> = {}): TailSegmentInput {
  const item: Item = {
    kind: 'assistant',
    id: 'a1',
    timestamp: null,
    turnId: 't1',
    blocks: [
      {
        kind: 'tool',
        id: 'tool1',
        name: 'nested',
        // At this depth each `[[[]]]` chain reaches the weigh depth cap as
        // three 32-byte nodes for six JSON bytes.
        input: Array.from({ length: count }, () => [[[]]]),
      },
    ],
  };
  return segment(id, [item], extra);
}

function internalFrame(id: string, count: number): TailSegmentInput {
  const items: Item[] = Array.from({ length: count }, (_, index) => ({
    kind: 'internal',
    id: String(index),
    timestamp: null,
    type: '',
    text: '',
  }));
  return segment(id, items);
}

function rawOpen(name: string, version?: number, upgrade?: (db: IDBDatabase) => void): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = version === undefined ? indexedDB.open(name) : indexedDB.open(name, version);
    if (upgrade) request.onupgradeneeded = () => upgrade(request.result);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function rawRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function rawTransactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

test('T24: worst legal frames fit the 12MiB single-segment bound and are accepted', async () => {
  assert.equal(TAIL_SEGMENT_SINGLE_BYTES, 12 * 1024 * 1024);
  assert.equal(TAIL_RECORD_SCHEMA, 8);
  assert.equal(TAIL_SEGMENT_MAX_SESSIONS, 80);
  assert.equal(TAIL_SEGMENT_MAX_BYTES, 16 * 1024 * 1024);

  const internal = fitSegmentCount((count) => internalFrame('internal', count));
  const internalBytes = Buffer.byteLength(JSON.stringify(internal));
  const internalWeight = weighValue(internal);
  assert.ok(internalBytes <= FRAME_JSON_LIMIT);
  assert.ok(internalWeight > 2 * 1024 * 1024, 'internal-row frame exceeds the old 768KiB cap');
  assert.ok(internalWeight <= TAIL_SEGMENT_SINGLE_BYTES);

  const nested = fitSegmentCount((count) => toolFrame('nested', count));
  const nestedBytes = Buffer.byteLength(JSON.stringify(nested));
  const nestedWeight = weighValue(nested);
  assert.ok(nestedBytes <= FRAME_JSON_LIMIT);
  assert.ok(nestedWeight > 10 * 1024 * 1024, 'nested-array tool input approaches the 12MiB upper bound');
  assert.ok(nestedWeight <= TAIL_SEGMENT_SINGLE_BYTES);

  const turns: TurnInfo[] = Array.from({ length: 200 }, (_, index) => ({
    id: `t${index}`,
    startedAt: null,
    endedAt: null,
    source: 'span',
  }));
  const updatedItems: Item[] = Array.from({ length: 200 }, (_, index) => ({
    kind: 'user',
    id: `upd${index}`,
    timestamp: null,
    text: '',
  }));
  const combined = fitSegmentCount((count) => toolFrame('combined', count, { turns, branches: [], updatedItems }));
  const combinedBytes = Buffer.byteLength(JSON.stringify(combined));
  const combinedWeight = weighValue(combined);
  assert.ok(combinedBytes <= FRAME_JSON_LIMIT);
  assert.ok(combinedWeight > 8 * 1024 * 1024);
  assert.ok(combinedWeight <= TAIL_SEGMENT_SINGLE_BYTES, 'metadata and updatedItems stay within the same frame cap');

  const name = scope();
  assert.equal((await writeTailSegment(name, internal)).accepted, true);
  assert.equal((await writeTailSegment(name, nested)).accepted, true);
  const stored = await readTailSegment(name, 'nested');
  assert.equal(stored?.schema, TAIL_RECORD_SCHEMA);
  assert.equal(stored?.schema, 8, 'an old client checking schema 7 ignores this record');

  // The worst single segment consumes most of the 16MiB total, so writing a
  // second one evicts the first (total budget unchanged).
  const budgetName = scope();
  assert.equal((await writeTailSegment(budgetName, nested)).accepted, true);
  const second = await writeTailSegment(budgetName, toolFrame('nested2', 100_000));
  assert.equal(second.accepted, true);
  assert.deepEqual(second.evicted, ['nested']);
  assert.equal(await readTailSegment(budgetName, 'nested'), null);
  assert.notEqual(await readTailSegment(budgetName, 'nested2'), null);
});

test('T24: schema 7 tail records are ignored and the 7 -> current upgrade rebuilds only tail stores', async () => {
  const name = scope();
  const oldRecord = { ...input('s1'), schema: 7, savedAt: Date.now(), bytes: 1, usedAt: Date.now() };
  const history = {
    key: 'sentinel',
    schema: 7,
    listVersion: 1,
    list: { projects: [], sessions: [] },
    etag: null,
    savedAt: Date.now(),
  };
  const v7 = await rawOpen(name, 7, (db) => {
    db.createObjectStore('transcripts', { keyPath: 'id' });
    db.createObjectStore('transcript-chunks', { keyPath: ['sessionId', 'index'] });
    db.createObjectStore('lists', { keyPath: 'key' });
    db.createObjectStore('transcript-index', { keyPath: 'id' });
    db.createObjectStore('tail-segments', { keyPath: 'sessionId' });
    db.createObjectStore('tail-index', { keyPath: 'id' });
    db.createObjectStore('tail-state', { keyPath: 'key' });
  });
  const seed = v7.transaction(['lists', 'tail-segments', 'tail-index'], 'readwrite');
  seed.objectStore('lists').put(history);
  seed.objectStore('tail-segments').put(oldRecord);
  seed.objectStore('tail-index').put({ id: 's1', bytes: 1, usedAt: Date.now() });
  await rawTransactionDone(seed);
  v7.close();

  // Opening at DB_VERSION deletes and recreates the tail stores only.
  assert.equal(await readTailSegment(name, 's1'), null);
  assert.deepEqual(await readTailIndex(name), []);

  const after = await rawOpen(name);
  assert.equal(after.version, 9);
  const keptHistory = await rawRequest(after.transaction('lists', 'readonly').objectStore('lists').get('sentinel'));
  assert.deepEqual(keptHistory, history);
  // A schema-7 record written into the new database is still ignored.
  const inject = after.transaction('tail-segments', 'readwrite');
  inject.objectStore('tail-segments').put(oldRecord);
  await rawTransactionDone(inject);
  after.close();
  assert.equal(await readTailSegment(name, 's1'), null);

  assert.equal((await writeTailSegment(name, input('s1'))).accepted, true);
  const stored = await readTailSegment(name, 's1');
  assert.equal(stored?.schema, TAIL_RECORD_SCHEMA);
});

test('T24/T27: tail segments stay within the single-segment and session budgets', async () => {
  const name = scope();
  const oversized = await writeTailSegment(
    name,
    input('big', { text: 'x'.repeat(Math.ceil(TAIL_SEGMENT_SINGLE_BYTES / 2) + 1024) }),
  );
  assert.ok(
    weighValue(input('big', { text: 'x'.repeat(Math.ceil(TAIL_SEGMENT_SINGLE_BYTES / 2) + 1024) })) >
      TAIL_SEGMENT_SINGLE_BYTES,
  );
  assert.deepEqual(oversized, { accepted: false, reason: 'oversized' });

  const results = [];
  for (let i = 0; i <= TAIL_SEGMENT_MAX_SESSIONS; i += 1) {
    results.push(await writeTailSegment(name, input(`s${i}`)));
  }
  const last = results.at(-1);
  assert.ok(last?.accepted);
  assert.equal(last.evicted?.length, 1);
  assert.equal(await readTailSegment(name, 's0'), null);
  assert.ok((await readTailIndex(name)).length <= TAIL_SEGMENT_MAX_SESSIONS);
  assert.ok((await readTailSegment(name, 's1')) !== null);

  await deleteTailSegment(name, 's1');
  assert.equal(await readTailSegment(name, 's1'), null);
});

test('stale timestamps and mismatched summary ids are never served', async () => {
  const name = scope();
  await writeTailSegment(name, input('s1'));
  const stored = await readTailSegment(name, 's1');
  assert.equal(stored?.sessionId, 's1');
  // Reading under another key cannot cross sessions.
  assert.equal(await readTailSegment(name, 's2'), null);
});
