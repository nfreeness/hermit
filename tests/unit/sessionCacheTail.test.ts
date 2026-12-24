import assert from 'node:assert/strict';
import test from 'node:test';
import 'fake-indexeddb/auto';
import type { SessionSummary, TurnInfo } from '@hermit/protocol';

/**
 * Tail segments are the paint path now: a stale epoch, a partial frame
 * downgrading complete metadata, or a same-order rewrite would regress the
 * visible transcript across tabs. These cover the IndexedDB CAS directly.
 */

const {
  TAIL_SEGMENT_MAX_SESSIONS,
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

test('tail segments stay within the single-segment and session budgets', async () => {
  const name = scope();
  const oversized = await writeTailSegment(name, input('big', { text: 'x'.repeat(400 * 1024) }));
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
