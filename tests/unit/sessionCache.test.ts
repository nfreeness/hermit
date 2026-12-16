import assert from 'node:assert/strict';
import test from 'node:test';
import 'fake-indexeddb/auto';
import type { SessionSummary } from '@hermit/protocol';

/**
 * The list cache is written from several places at once (load, deltas, local
 * edits). A slow older snapshot must never overwrite a newer one, and a token
 * change must not leave the old scope behind. These exercise the ordering
 * rules with the main-thread fallback and fake timers.
 */

(globalThis as Record<string, unknown>).window = {
  addEventListener: () => {},
  hermitDesktop: { getToken: () => currentToken },
};
(globalThis as Record<string, unknown>).document = { addEventListener: () => {} };
let currentToken = 'token-a';

const { setToken } = await import('../../web/src/api.ts');
const { readCachedList, scheduleCachedList, writeCachedList } = await import('../../web/src/state/sessionCache.ts');
const { readList } = await import('../../web/src/state/sessionCacheCore.ts');

function summary(id: string): SessionSummary {
  return {
    id,
    projectId: 'project',
    projectPath: '/repo',
    title: id,
    createdAt: null,
    updatedAt: '2026-01-01T00:00:00.000Z',
    messageCount: 1,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 1,
  };
}

function list(id: string) {
  return { projects: [], sessions: [summary(id)], etag: `"${id}"` };
}

async function settled(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

test('list writes keep the newest snapshot and cancel an older scheduled one', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });

  await writeCachedList(list('first'));
  assert.equal((await readCachedList())?.sessions[0]?.id, 'first');

  scheduleCachedList(list('scheduled-old'));
  scheduleCachedList(list('scheduled-new'));
  assert.equal((await readCachedList())?.sessions[0]?.id, 'first');

  await writeCachedList(list('immediate'));
  assert.equal((await readCachedList())?.sessions[0]?.id, 'immediate');

  // The scheduled write was cancelled, not merely delayed: nothing from it
  // lands after the immediate write even once the interval elapses.
  t.mock.timers.tick(30_000);
  await settled();
  assert.equal((await readCachedList())?.sessions[0]?.id, 'immediate');

  scheduleCachedList(list('trailing-a'));
  scheduleCachedList(list('trailing-b'));
  t.mock.timers.tick(30_000);
  await settled();
  assert.equal((await readCachedList())?.sessions[0]?.id, 'trailing-b');
});

test('a token change clears the old list scope and starts a fresh one', async () => {
  currentToken = 'token-a';
  await writeCachedList(list('old-token'));
  assert.equal((await readCachedList())?.sessions[0]?.id, 'old-token');

  setToken('token-b');
  await settled();
  assert.equal(await readCachedList(), null);

  await writeCachedList(list('new-token'));
  assert.equal((await readCachedList())?.sessions[0]?.id, 'new-token');

  // The previous scope's database is gone, not merely shadowed by the new name.
  const fingerprint = (token: string): string => {
    let hash = 0x811c9dc5;
    for (let i = 0; i < token.length; i += 1) {
      hash ^= token.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(36);
  };
  assert.equal(await readList(`hermit.cache.v1.${fingerprint('token-a')}`), null);
});
