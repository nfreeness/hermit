import assert from 'node:assert/strict';
import test from 'node:test';
import type { ExtensionsSnapshot } from '@hermit/protocol';
import {
  EXTENSION_SNAPSHOT_LIMIT,
  EXTENSION_SNAPSHOT_TTL_MS,
  ExtensionSnapshotCache,
  extensionSnapshotKey,
  snapshotIsStale,
} from '../../web/src/components/extensions/snapshotCache.ts';

/**
 * The window-local scan cache is what keeps a runtime switch from showing the
 * loading state again. These cover its key, its reuse window and its bound.
 */

const snap = (backend: string) => ({ backend }) as unknown as ExtensionsSnapshot;

test('the key is the runtime: the page is machine-wide, not per project', () => {
  assert.equal(extensionSnapshotKey('codex'), 'codex');
  assert.equal(extensionSnapshotKey('claude-code'), 'claude-code');
  assert.notEqual(extensionSnapshotKey('codex'), extensionSnapshotKey('claude-code'));
});

test('a scan is fresh inside the TTL and stale after it', () => {
  const cache = new ExtensionSnapshotCache();
  cache.set('codex|/repo', snap('codex'), 1_000);

  assert.equal(cache.isFresh('codex|/repo', 1_000), true);
  assert.equal(cache.isFresh('codex|/repo', 1_000 + EXTENSION_SNAPSHOT_TTL_MS - 1), true);
  assert.equal(cache.isFresh('codex|/repo', 1_000 + EXTENSION_SNAPSHOT_TTL_MS), false);
  assert.equal(cache.isFresh('other|', 1_000), false);
  // A stale entry is still readable: the page paints it while revalidating.
  assert.ok(cache.get('codex|/repo'));
});

test('the oldest key makes room once the cache is full', () => {
  const cache = new ExtensionSnapshotCache();
  for (let index = 0; index < EXTENSION_SNAPSHOT_LIMIT; index += 1) {
    cache.set(`codex|/p${index}`, snap('codex'), index);
  }
  cache.set('codex|/new', snap('codex'), 100);
  assert.equal(cache.get('codex|/p0'), undefined);
  assert.ok(cache.get('codex|/p1'));
  assert.ok(cache.get('codex|/new'));
});

test('re-setting a key refreshes it instead of duplicating it', () => {
  const cache = new ExtensionSnapshotCache(1_000, 2);
  cache.set('a', snap('codex'), 0);
  cache.set('b', snap('codex'), 1);
  cache.set('a', snap('codex'), 2);

  // `a` is now the most recent, so adding a third key evicts `b`, not `a`.
  cache.set('c', snap('codex'), 3);
  assert.ok(cache.get('a'));
  assert.equal(cache.get('b'), undefined);
  assert.ok(cache.get('c'));

  cache.clear();
  assert.equal(cache.get('a'), undefined);

  cache.set('a', snap('codex'), 0);
  cache.delete('a');
  assert.equal(cache.get('a'), undefined);
});

test('any stale scan awaits a follow-up read, including one that failed', () => {
  const withViews = (value: unknown) => value as ExtensionsSnapshot;
  const fresh = withViews({ moduleViews: [{ id: 'skills' }] });
  assert.equal(snapshotIsStale(fresh), false);

  const pending = withViews({ stale: true, moduleViews: [{ id: 'skills', stale: true }] });
  assert.equal(snapshotIsStale(pending), true);

  const failed = withViews({
    stale: true,
    moduleViews: [{ id: 'skills', stale: true, error: { code: 'inventory_read_failed', message: 'failed' } }],
  });
  assert.equal(snapshotIsStale(failed), true);

  const mixed = withViews({
    moduleViews: [
      { id: 'skills', stale: true },
      { id: 'mcp', error: { code: 'inventory_read_failed', message: 'failed' } },
    ],
  });
  assert.equal(snapshotIsStale(mixed), true);
});
