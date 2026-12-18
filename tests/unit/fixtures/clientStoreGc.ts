/**
 * WeakRef / forced-GC observation for the client entity stores.
 * Run with `node --expose-gc --import ./tests/unit/lingui-setup.mjs`.
 */
import assert from 'node:assert/strict';
import type { Item, SessionSummary } from '@hermit/protocol';
import { resetStoreStats } from '../../../web/src/state/clientStore.ts';
import { SessionListStore } from '../../../web/src/state/sessionStore.ts';
import { TranscriptStore } from '../../../web/src/state/transcriptStore.ts';

function summary(id: string, updatedAt = '2026-01-01T00:00:00.000Z'): SessionSummary {
  return {
    id,
    projectId: 'p',
    projectPath: '/repo',
    title: id,
    createdAt: null,
    updatedAt,
    messageCount: 1,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 1,
  };
}

function item(id: string, text = id): Item {
  return { id, kind: 'user', text, timestamp: null };
}

async function collect(): Promise<void> {
  const gc = (globalThis as { gc?: () => void }).gc;
  assert.equal(typeof gc, 'function', 'expected --expose-gc');
  gc?.();
  await new Promise((resolve) => setTimeout(resolve, 0));
  gc?.();
  await new Promise((resolve) => setTimeout(resolve, 0));
  gc?.();
}

const sessions = new SessionListStore({ stats: true });
sessions.replaceAll([summary('a'), summary('b')]);
assert.equal(sessions.stats?.weakTracked, 2);
resetStoreStats(sessions.stats);
// Replace one entity copy-on-write: the old 'a' entity is only referenced by
// the store's WeakRef record now.
sessions.updateLocal(summary('a', '2026-02-01T00:00:00.000Z'));
await collect();
assert.equal(sessions.instrumentation.aliveAt(0), 2, 'old entity must be collectable, current ones reachable');

const transcript = new TranscriptStore({ stats: true });
transcript.replace({ summary: summary('s'), items: [item('i1'), item('i2')] });
let firstDetail: ReturnType<TranscriptStore['getDetail']> = transcript.getDetail();
const firstGen = transcript.getDetailGeneration();
assert.ok(firstDetail);
firstDetail = null;
resetStoreStats(transcript.stats);
transcript.applyDelta({ summary: summary('s', '2026-02-01T00:00:00.000Z'), items: [item('i2', 'changed')] });
let secondDetail: ReturnType<TranscriptStore['getDetail']> = transcript.getDetail();
const secondGen = transcript.getDetailGeneration();
assert.ok(secondDetail);
secondDetail = null;
assert.notEqual(secondGen, firstGen);
await collect();
assert.equal(transcript.instrumentation.aliveAt(firstGen), 0, 'previous detail snapshot must be collectable');
assert.equal(transcript.instrumentation.aliveAt(secondGen), 1, 'current detail snapshot stays reachable');

// Dispose releases the stores' own references; only WeakRefs remain.
sessions.dispose();
transcript.dispose();
await collect();
assert.equal(sessions.instrumentation.aliveAt(0), 0, 'disposed session store must not retain entities');
assert.equal(transcript.instrumentation.aliveAt(0), 0, 'disposed transcript store must not retain items');
assert.equal(transcript.instrumentation.aliveAt(secondGen), 0, 'disposed transcript store must not retain snapshots');

console.log(
  JSON.stringify({
    oldSessionEntityCollected: true,
    oldDetailCollected: true,
    sessionAliveAfterDispose: sessions.instrumentation.aliveAt(0),
    transcriptAliveAfterDispose: transcript.instrumentation.aliveAt(0),
    transcriptSnapshotAliveAfterDispose: transcript.instrumentation.aliveAt(secondGen),
  }),
);
