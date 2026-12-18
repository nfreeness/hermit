import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentBackend, ExtensionsSnapshot } from '@hermit/protocol';
import type { ExtensionListContext } from './provider.js';
import { EXTENSION_CACHE_TTL_MS, ExtensionCacheStore, cachedExtensionList, invalidateExtensionCache } from './cache.js';

/**
 * The extension page, the composer and every runtime/project switch ask for
 * the same scan. These cover the reuse window, the forced read, the merged
 * concurrent read, the project-set key and the write-side invalidation.
 */

const listKey = (cwd: string | null, overview = false, cwds: string[] = []) =>
  ({ cwd, overview, cwds }) satisfies ExtensionListContext;

function snapshot(backend: AgentBackend): ExtensionsSnapshot {
  return {
    backend,
    available: true,
    unavailableReason: null,
    readOnly: true,
    notes: [],
    modules: [],
    actions: { toggle: false, uninstall: false, readSkill: false, reloadMcp: false },
    generatedAt: new Date(0).toISOString(),
    timeZone: 'UTC',
    claude: null,
    codex: null,
  } as unknown as ExtensionsSnapshot;
}

/** A store with a controllable clock, so TTL tests never sleep. */
function makeStore() {
  let now = 1_000;
  const store = new ExtensionCacheStore(EXTENSION_CACHE_TTL_MS, () => now);
  return {
    store,
    advance(ms: number) {
      now += ms;
    },
  };
}

const claudeKey = (cwd: string | null, overview = false) => ({
  backend: 'claude-code' as const,
  cwd,
  overview,
  cwds: '',
});

test('a scan is reused inside the TTL and re-read once it expires', async () => {
  const { store, advance } = makeStore();
  let reads = 0;
  const load = async () => {
    reads += 1;
    return { read: reads };
  };

  const first = await store.read(claudeKey('/repo', true), false, load);
  advance(EXTENSION_CACHE_TTL_MS - 1);
  const second = await store.read(claudeKey('/repo', true), false, load);
  assert.equal(reads, 1);
  // The cached value is handed out as-is; callers treat it as read-only.
  assert.equal(second, first);

  advance(1);
  const third = await store.read(claudeKey('/repo', true), false, load);
  assert.equal(reads, 2);
  assert.notEqual(third, first);
});

test('a forced read ignores a fresh entry and replaces it', async () => {
  const { store } = makeStore();
  let reads = 0;
  const load = async () => {
    reads += 1;
    return reads;
  };

  assert.equal(await store.read(claudeKey(null), false, load), 1);
  assert.equal(await store.read(claudeKey(null), false, load), 1);
  assert.equal(await store.read(claudeKey(null), true, load), 2);
  assert.equal(await store.read(claudeKey(null), false, load), 2);
  assert.equal(reads, 2);
});

test('concurrent reads of one key share a single scan', async () => {
  const { store } = makeStore();
  let reads = 0;
  let release!: (value: string) => void;
  const load = () => {
    reads += 1;
    return new Promise<string>((resolve) => {
      release = resolve;
    });
  };

  const first = store.read(claudeKey('/repo', true), false, load);
  const second = store.read(claudeKey('/repo', true), false, load);
  assert.equal(reads, 1);
  assert.equal(first, second);

  // A forced read that arrives mid-flight joins it rather than doubling the
  // scan; the next forced read starts fresh.
  const forced = store.read(claudeKey('/repo', true), true, load);
  assert.equal(reads, 1);
  release('done');
  assert.equal(await first, 'done');
  assert.equal(await second, 'done');
  assert.equal(await forced, 'done');
  assert.equal(reads, 1);
});

test('a failed read is not cached', async () => {
  const { store } = makeStore();
  let reads = 0;
  let fail = true;
  const load = async () => {
    reads += 1;
    if (fail) throw new Error('scan failed');
    return 'ok';
  };

  await assert.rejects(store.read(claudeKey('/repo'), false, load), /scan failed/);
  fail = false;
  assert.equal(await store.read(claudeKey('/repo'), false, load), 'ok');
  assert.equal(reads, 2);
});

test('invalidation drops the answered views of one runtime, and only those', async () => {
  const { store } = makeStore();
  const calls = { codex: 0, claude: 0 };
  const codexLoad = async () => {
    calls.codex += 1;
    return 'codex';
  };
  const claudeLoad = async () => {
    calls.claude += 1;
    return 'claude';
  };

  await store.read({ backend: 'codex', cwd: '/a', overview: false, cwds: '' }, false, codexLoad);
  await store.read({ backend: 'codex', cwd: '/b', overview: false, cwds: '' }, false, codexLoad);
  await store.read(claudeKey('/a', true), false, claudeLoad);
  assert.deepEqual(calls, { codex: 2, claude: 1 });

  store.invalidate('codex');
  await store.read({ backend: 'codex', cwd: '/a', overview: false, cwds: '' }, false, codexLoad);
  await store.read({ backend: 'codex', cwd: '/b', overview: false, cwds: '' }, false, codexLoad);
  await store.read(claudeKey('/a', true), false, claudeLoad);
  assert.deepEqual(calls, { codex: 4, claude: 1 });
});

test('a read that started before a write cannot land after it', async () => {
  const { store } = makeStore();
  let release!: (value: string) => void;
  const slow = store.read(
    claudeKey('/repo'),
    false,
    () =>
      new Promise<string>((resolve) => {
        release = resolve;
      }),
  );

  store.invalidate('claude-code');
  release('before the write');
  assert.equal(await slow, 'before the write');

  // The late answer was not stored, so the next read scans again.
  let reads = 0;
  const next = await store.read(claudeKey('/repo'), false, async () => {
    reads += 1;
    return 'after the write';
  });
  assert.equal(next, 'after the write');
  assert.equal(reads, 1);
});

/* ----------------------------- public surface ----------------------------- */

test.beforeEach(() => invalidateExtensionCache());

function counter(backend: AgentBackend) {
  const counts = { reads: 0 };
  const load = async () => {
    counts.reads += 1;
    return snapshot(backend);
  };
  return { counts, load };
}

test('project, overview and project-set reads have their own keys', async () => {
  const { counts, load } = counter('claude-code');

  await cachedExtensionList('claude-code', listKey('/repo'), load);
  await cachedExtensionList('claude-code', listKey('/repo'), load);
  assert.equal(counts.reads, 1);

  await cachedExtensionList('claude-code', listKey('/repo', true), load);
  assert.equal(counts.reads, 2);

  // The overview covers a project set: adding one is a different scan.
  await cachedExtensionList('claude-code', listKey('/repo', true, ['/a']), load);
  assert.equal(counts.reads, 3);
  await cachedExtensionList('claude-code', listKey('/repo', true, ['/a', '/b']), load);
  assert.equal(counts.reads, 4);
  // Order does not matter; the key is the set.
  await cachedExtensionList('claude-code', listKey('/repo', true, ['/b', '/a']), load);
  assert.equal(counts.reads, 4);

  // Another runtime never shares a key, even with the same directory.
  const other = counter('codex');
  await cachedExtensionList('codex', listKey('/repo'), other.load);
  assert.equal(other.counts.reads, 1);
});

test('a forced public read bypasses an entry the cache already has', async () => {
  const { counts, load } = counter('claude-code');

  await cachedExtensionList('claude-code', listKey(null), load);
  await cachedExtensionList('claude-code', listKey(null), load);
  assert.equal(counts.reads, 1);

  await cachedExtensionList('claude-code', { ...listKey(null), force: true }, load);
  assert.equal(counts.reads, 2);
});

test('invalidating a runtime drops every view it answered', async () => {
  const { counts, load } = counter('claude-code');

  await cachedExtensionList('claude-code', listKey('/repo', true, ['/a']), load);
  await cachedExtensionList('claude-code', listKey('/repo'), load);
  invalidateExtensionCache('claude-code');

  await cachedExtensionList('claude-code', listKey('/repo', true, ['/a']), load);
  await cachedExtensionList('claude-code', listKey('/repo'), load);
  assert.equal(counts.reads, 4);
});

test('a persisted seed paints first and the scan replaces it behind the answer', async () => {
  const { counts, load } = counter('claude-code');
  const seeded = snapshot('claude-code');
  let seedReads = 0;
  const options = {
    seed: () => {
      seedReads += 1;
      return seeded;
    },
  };

  const first = await cachedExtensionList('claude-code', listKey(null), load, options);
  assert.equal(first, seeded);
  // The scan is deferred: the seed answers without waiting for it.
  assert.equal(counts.reads, 0);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(counts.reads, 1);

  const second = await cachedExtensionList('claude-code', listKey(null), load, options);
  assert.notEqual(second, seeded);
  assert.equal(counts.reads, 1);
  assert.equal(seedReads, 1);

  // A manual refresh is the user's answer, never the projection.
  await cachedExtensionList('claude-code', { ...listKey(null), force: true }, load, options);
  assert.equal(counts.reads, 2);
  assert.equal(seedReads, 1);
});

test('a changed source version is a miss even inside the TTL', async () => {
  const { store } = makeStore();
  let reads = 0;
  const load = async () => {
    reads += 1;
    return { version: reads };
  };
  const key = (version: string) => ({
    backend: 'claude-code' as const,
    cwd: '/repo',
    overview: false,
    cwds: '',
    version,
  });
  await store.read(key('v1'), false, load);
  assert.deepEqual(await store.read(key('v1'), false, load), { version: 1 });
  const changed = await store.read(key('v2'), false, load);
  assert.deepEqual(changed, { version: 2 });
  assert.equal(reads, 2);
});

test('the store evicts by entry count and byte budget and reports stats', async () => {
  let now = 1_000;
  const store = new ExtensionCacheStore(EXTENSION_CACHE_TTL_MS, () => now, 2, 10_000);
  let reads = 0;
  const load = async () => ({ value: `answer-${++reads}`, pad: 'x'.repeat(50) });
  for (const cwd of ['/a', '/b', '/c']) {
    await store.read({ backend: 'claude-code', cwd, overview: false, cwds: '' }, false, load);
  }
  const stats = store.statsSnapshot();
  assert.equal(stats.entries, 2);
  assert.equal(stats.evictions, 1);
  assert.ok(stats.bytes > 0 && stats.bytes <= stats.maxBytes);
  assert.equal(reads, 3);

  // A tiny byte budget refuses to cache an oversized answer.
  const tiny = new ExtensionCacheStore(EXTENSION_CACHE_TTL_MS, () => now, 10, 16);
  let tinyReads = 0;
  const bigLoad = async () => {
    tinyReads += 1;
    return { value: 'x'.repeat(100) };
  };
  await tiny.read({ backend: 'claude-code', cwd: '/big', overview: false, cwds: '' }, false, bigLoad);
  await tiny.read({ backend: 'claude-code', cwd: '/big', overview: false, cwds: '' }, false, bigLoad);
  assert.equal(tinyReads, 2);
  assert.equal(tiny.statsSnapshot().entries, 0);
  now += 1;
});
