import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { SessionSummary } from '@hermit/protocol';
import type { SearchUnit } from '../search/session-search.js';
import type { ReadModelSession, ReadModelSnapshot } from './model.js';
import { READ_MODEL_VERSION, buildPersisted, readModelWriteStats } from './persist.js';
import { STORE_CACHE_SIZE_KIB, STORE_MMAP_SIZE_BYTES, STORE_SCHEMA_VERSION } from './store.js';
import { ReadModelStoreClient, type StoreLoadSummary } from './store-client.js';
import { TAIL_PROJECTION_SCHEMA_VERSION } from '../transcript/detail-version.js';

process.env.HERMIT_READ_MODEL_CHECKPOINT_IDLE_MS = '80';

function rootDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-rm-worker-'));
}

function summary(id: string): SessionSummary {
  return {
    id,
    projectId: 'p',
    projectPath: '/tmp/proj-a',
    title: `Title ${id}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    messageCount: 2,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 10,
    goal: null,
    context: null,
  };
}

function unit(id: string, text: string): SearchUnit {
  return { id: `user:${id}`, itemId: id, role: 'user', timestamp: null, text };
}

function session(id: string, text?: string): ReadModelSession {
  return {
    id,
    backend: 'claude-code',
    file: `/tmp/${id}.jsonl`,
    key: '1:10',
    parserVersion: 2,
    summary: summary(id),
    substantive: true,
    ...(text !== undefined ? { units: [unit('u1', text)] } : {}),
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function loadOnce(
  client: ReadModelStoreClient,
  batchSize = 2,
): Promise<{
  result: StoreLoadSummary | null;
  batches: Array<{ sessions: number; units: number }>;
  canceled: boolean;
}> {
  const batches: Array<{ sessions: number; units: number }> = [];
  const outcome = await client.load({
    batchSize,
    onBatch(batch) {
      batches.push({ sessions: batch.sessions.length, units: batch.units.length });
    },
  });
  if (outcome.canceled) return { result: null, batches, canceled: true };
  return { result: outcome.result, batches, canceled: false };
}

function removeDb(dbFile: string): void {
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${dbFile}${suffix}`, { force: true });
}

function trackClients(t: { after(fn: () => void): void }) {
  const clients: ReadModelStoreClient[] = [];
  t.after(() => {
    for (const client of clients) client.dispose();
  });
  return (options: { dbFile: string; legacyFile: string }): ReadModelStoreClient => {
    const client = new ReadModelStoreClient(options);
    clients.push(client);
    return client;
  };
}

test('store worker streams a fresh load, writes incrementally, checkpoints when idle and closes', async (t) => {
  const makeClient = trackClients(t);
  const root = rootDir();
  const stateDir = path.join(root, 'state');
  const dbFile = path.join(stateDir, 'read-model.sqlite');
  const legacyFile = path.join(stateDir, 'read-model.json');
  const client = makeClient({ dbFile, legacyFile });
  const first = await loadOnce(client);
  assert.equal(first.canceled, false);
  assert.equal(first.result?.source, 'fresh');
  assert.equal(first.result?.version, null);
  assert.equal(first.result?.stats?.journalMode, 'wal');
  assert.equal(first.result?.stats?.userVersion, STORE_SCHEMA_VERSION);
  assert.equal(Math.abs(first.result?.stats?.cacheSizeKib ?? 0), STORE_CACHE_SIZE_KIB);
  assert.equal(first.result?.stats?.mmapSizeBytes, STORE_MMAP_SIZE_BYTES);

  const writesBefore = readModelWriteStats();
  const result = await client.writeBatch({
    sessions: [
      { id: 'a', record: session('a', 'alpha') },
      { id: 'b', record: session('b', 'beta') },
    ],
    discoveredPaths: ['/tmp/proj-a'],
    builtAt: '2026-09-01T00:00:00.000Z',
  });
  assert.equal(result.writes, 1);
  assert.ok(result.bytes > 0);
  assert.equal(result.sessionsUpserted, 2);
  assert.equal(result.stats.writes, 1);
  const writesAfter = readModelWriteStats();
  assert.equal(writesAfter.writes, writesBefore.writes + 1);
  assert.equal(writesAfter.bytes >= writesBefore.bytes + result.bytes, true);

  // Idle maintenance sends a store-stats push after truncating the WAL.
  await waitFor(() => client.statsSnapshot()?.walBytes === 0);
  assert.ok((client.statsSnapshot()?.checkpointTruncates ?? 0) >= 1);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(dbFile).mode & 0o777, 0o600);
    assert.equal(fs.statSync(stateDir).mode & 0o777, 0o700);
  }
  await client.close();

  const reopened = new ReadModelStoreClient({ dbFile, legacyFile });
  const second = await loadOnce(reopened);
  assert.equal(second.result?.source, 'sqlite');
  assert.equal(second.result?.version, READ_MODEL_VERSION);
  assert.equal(second.result?.builtAt, '2026-09-01T00:00:00.000Z');
  assert.deepEqual(
    second.batches.reduce((sum, batch) => sum + batch.sessions, 0),
    2,
  );
  await reopened.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('store worker imports legacy v11 JSON once, replaces on newer fallback JSON and quarantines corrupt JSON', async (t) => {
  const makeClient = trackClients(t);
  const root = rootDir();
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const dbFile = path.join(stateDir, 'read-model.sqlite');
  const legacyFile = path.join(stateDir, 'read-model.json');
  const snapshot: ReadModelSnapshot = {
    sessions: new Map([
      ['s1', session('s1', 'legacy text')],
      ['s2', session('s2')],
    ]),
    discoveredPaths: new Set(['/tmp/proj-a']),
    builtAt: null,
  };
  const payload = buildPersisted(snapshot);
  fs.writeFileSync(legacyFile, JSON.stringify(payload));
  const client = makeClient({ dbFile, legacyFile });
  const started: string[] = [];
  const outcome = await client.load({
    batchSize: 1,
    onStart(info) {
      started.push(`${info.source}:${String(info.version)}`);
    },
    onBatch() {},
  });
  assert.equal(outcome.canceled, false);
  if (!outcome.canceled) {
    assert.equal(outcome.result.source, 'imported');
    assert.equal(outcome.result.version, READ_MODEL_VERSION);
    assert.equal(outcome.result.legacyInvalid, false);
    assert.equal(outcome.result.replaced, false);
    assert.equal(outcome.result.stats.writes, 1);
  }
  assert.deepEqual(started, [`imported:${READ_MODEL_VERSION}`]);
  assert.equal(fs.existsSync(legacyFile), false);
  // A second load reads SQLite directly and does not import again.
  await client.close();
  const reader = makeClient({ dbFile, legacyFile });
  const stored = await loadOnce(reader);
  assert.equal(stored.result?.source, 'sqlite');
  assert.equal(
    stored.batches.reduce((sum, batch) => sum + batch.sessions, 0),
    2,
  );
  await reader.close();

  // A later legacy JSON from a JSON-mode fallback is newer than the store and
  // replaces it on the next SQLite boot.
  await new Promise((resolve) => setTimeout(resolve, 20));
  const nextSnapshot: ReadModelSnapshot = {
    sessions: new Map([['s3', session('s3', 'fallback text')]]),
    discoveredPaths: new Set(['/tmp/proj-b']),
    builtAt: null,
  };
  fs.writeFileSync(legacyFile, JSON.stringify(buildPersisted(nextSnapshot)));
  const replacing = makeClient({ dbFile, legacyFile });
  const replaced = await loadOnce(replacing);
  assert.equal(replaced.result?.source, 'imported');
  assert.equal(replaced.result?.replaced, true);
  assert.deepEqual(replaced.batches, [{ sessions: 1, units: 1 }]);
  assert.equal(fs.existsSync(legacyFile), false);
  await replacing.close();
  const after = makeClient({ dbFile, legacyFile });
  const afterLoad = await loadOnce(after);
  assert.equal(afterLoad.result?.source, 'sqlite');
  assert.deepEqual(afterLoad.batches, [{ sessions: 1, units: 1 }]);
  await after.close();

  // Corrupt legacy JSON next to a valid store is quarantined, never replaces it.
  fs.writeFileSync(legacyFile, '{not json');
  const corruptNext = makeClient({ dbFile, legacyFile });
  const corruptOutcome = await corruptNext.load({ onBatch() {} });
  assert.equal(corruptOutcome.canceled, false);
  if (corruptOutcome.canceled) throw new Error('unexpected cancel');
  assert.equal(corruptOutcome.result.source, 'sqlite');
  assert.equal(corruptOutcome.result.legacyInvalid, true);
  assert.equal(corruptOutcome.result.backupFiles.length, 1);
  assert.equal(fs.readFileSync(corruptOutcome.result.backupFiles[0]!, 'utf8'), '{not json');
  assert.equal(fs.existsSync(legacyFile), false);
  await corruptNext.close();

  // Corrupt legacy JSON without a store starts fresh with a backup.
  removeDb(dbFile);
  fs.writeFileSync(legacyFile, '{"broken":');
  const freshClient = makeClient({ dbFile, legacyFile });
  const freshOutcome = await freshClient.load({ onBatch() {} });
  assert.equal(freshOutcome.canceled, false);
  if (freshOutcome.canceled) throw new Error('unexpected cancel');
  assert.equal(freshOutcome.result.source, 'fresh');
  assert.equal(freshOutcome.result.version, null);
  assert.equal(freshOutcome.result.legacyInvalid, true);
  assert.ok(freshOutcome.result.backupFiles.some((file) => file.includes('.bak-')));
  await freshClient.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('store worker load cancellation rolls back an import and keeps the old projection', async (t) => {
  const makeClient = trackClients(t);
  const root = rootDir();
  const stateDir = path.join(root, 'state');
  const dbFile = path.join(stateDir, 'read-model.sqlite');
  const legacyFile = path.join(stateDir, 'read-model.json');
  const seed = makeClient({ dbFile, legacyFile });
  await loadOnce(seed);
  await seed.writeBatch({
    sessions: Array.from({ length: 20 }, (_, index) => ({
      id: `s${String(index).padStart(2, '0')}`,
      record: session(`s${String(index).padStart(2, '0')}`),
    })),
    builtAt: '2026-09-02T00:00:00.000Z',
  });
  await seed.close();

  const client = makeClient({ dbFile, legacyFile });
  let canceled = false;
  let batches = 0;
  const outcome = await client.load({
    batchSize: 1,
    onBatch() {
      batches += 1;
      if (!canceled) {
        canceled = true;
        client.cancelLoad();
      }
    },
  });
  assert.equal(outcome.canceled, true);
  assert.equal(batches, 1);
  await client.close();

  // A replace-import canceled after its first batch also rolls back.
  const snapshot: ReadModelSnapshot = {
    sessions: new Map([
      ['new1', session('new1')],
      ['new2', session('new2')],
    ]),
    discoveredPaths: new Set(['/tmp/proj-a']),
    builtAt: null,
  };
  await new Promise((resolve) => setTimeout(resolve, 20));
  fs.writeFileSync(legacyFile, JSON.stringify(buildPersisted(snapshot)));
  const importClient = makeClient({ dbFile, legacyFile });
  let importBatches = 0;
  const importOutcome = await importClient.load({
    batchSize: 1,
    onBatch() {
      importBatches += 1;
      if (importBatches === 1) importClient.cancelLoad();
    },
  });
  assert.equal(importOutcome.canceled, true);
  assert.equal(importBatches, 1);
  await importClient.close();
  assert.equal(fs.existsSync(legacyFile), true, 'legacy file survives a canceled import');

  const verify = makeClient({ dbFile, legacyFile });
  const verifyOutcome = await verify.load({ batchSize: 50, onBatch() {} });
  assert.equal(verifyOutcome.canceled, false);
  if (!verifyOutcome.canceled) {
    // Legacy JSON is still newer (canceled import left old store), so the next
    // boot imports it cleanly.
    assert.equal(verifyOutcome.result.source, 'imported');
    assert.equal(verifyOutcome.result.replaced, true);
  }
  await verify.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('store client stays unavailable after worker exit and only an explicit load opens a new session', async (t) => {
  const makeClient = trackClients(t);
  const root = rootDir();
  const stateDir = path.join(root, 'state');
  const dbFile = path.join(stateDir, 'read-model.sqlite');
  const legacyFile = path.join(stateDir, 'read-model.json');
  const client = makeClient({ dbFile, legacyFile });
  assert.equal(client.isAvailable(), false);
  await loadOnce(client);
  assert.equal(client.isAvailable(), true);
  await client.writeBatch({
    sessions: [{ id: 'a', record: session('a', 'alpha') }],
    builtAt: '2026-09-01T00:00:00.000Z',
  });

  await client.terminateWorkerForTests();
  await waitFor(() => !client.isAvailable());
  await assert.rejects(
    () =>
      client.writeBatch({
        sessions: [{ id: 'b', record: session('b', 'beta') }],
        builtAt: '2026-09-01T00:00:01.000Z',
      }),
    /worker is not running/,
  );
  await assert.rejects(() => client.stats(), /worker is not running/);
  assert.equal(client.isAvailable(), false, 'failed requests must not respawn an unopened worker');

  // Explicit load starts a fresh worker/store session and keeps written data.
  const reloaded = await loadOnce(client);
  assert.equal(reloaded.canceled, false);
  assert.equal(reloaded.result?.source, 'sqlite');
  assert.equal(
    reloaded.batches.reduce((sum, batch) => sum + batch.sessions, 0),
    1,
  );
  assert.equal(client.isAvailable(), true);
  await client.writeBatch({
    sessions: [{ id: 'b', record: session('b', 'beta') }],
    builtAt: '2026-09-01T00:00:01.000Z',
  });
  await client.close();
  assert.equal(client.isAvailable(), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('store client reports unavailable while the worker is alive but the store failed to open', async (t) => {
  const makeClient = trackClients(t);
  const root = rootDir();
  const blocker = path.join(root, 'not-a-directory');
  fs.writeFileSync(blocker, 'x');
  const broken = makeClient({
    dbFile: path.join(blocker, 'read-model.sqlite'),
    legacyFile: path.join(blocker, 'read-model.json'),
  });
  await assert.rejects(() => loadOnce(broken), /EEXIST|ENOTDIR|not a directory/);
  assert.equal(broken.isAvailable(), false);
  await assert.rejects(() => broken.stats(), /store is not open/);
  assert.equal(broken.isAvailable(), false);

  // A fresh client with a valid store path still opens and reports available.
  const stateDir = path.join(root, 'state');
  const good = makeClient({
    dbFile: path.join(stateDir, 'read-model.sqlite'),
    legacyFile: path.join(stateDir, 'read-model.json'),
  });
  const loaded = await loadOnce(good);
  assert.equal(loaded.canceled, false);
  assert.equal(good.isAvailable(), true);
  await good.close();
  assert.equal(good.isAvailable(), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('store worker writes compressed tails and reads them back after a cold restart', async (t) => {
  const makeClient = trackClients(t);
  const root = rootDir();
  const stateDir = path.join(root, 'state');
  const dbFile = path.join(stateDir, 'read-model.sqlite');
  const legacyFile = path.join(stateDir, 'read-model.json');
  const client = makeClient({ dbFile, legacyFile });
  const first = await loadOnce(client);
  assert.equal(first.result?.source, 'fresh');
  const tailBody: Record<string, unknown> = {
    schemaVersion: TAIL_PROJECTION_SCHEMA_VERSION,
    summary: summary('s1'),
    items: [{ id: 'u1', kind: 'user', text: 'compress-me-'.repeat(2000), timestamp: null }],
    metadataComplete: false,
    metadataPartial: true,
    branches: [],
    hasMoreBefore: false,
    before: null,
    updatedItemsComplete: true,
    ringTruncated: false,
    visibleCount: 1,
    ringRows: 1,
    staticBytes: 0,
  };
  let staticBytes = 0;
  for (;;) {
    tailBody.staticBytes = staticBytes;
    const next = Buffer.byteLength(JSON.stringify(tailBody));
    if (next === staticBytes) break;
    staticBytes = next;
  }
  const record = {
    metaVersion: 'm1',
    contentOrder: { epoch: 'E1', ms: 1, seq: 1 },
    tail: tailBody as never,
    updatedAt: 123,
  };
  const meta = { turns: [{ id: 't1' }], branches: [] };
  const written = await client.writeBatch({
    sessions: [{ id: 's1', record: session('s1', 'hello') }],
    tails: [{ id: 's1', record }],
    tailMetas: [{ id: 's1', metaVersion: 'm1', meta }],
    builtAt: '2026-09-01T00:00:00.000Z',
  });
  assert.equal(written.tailsUpserted, 1);
  assert.ok(written.bytes < staticBytes, 'worker accounting uses compressed tail bytes');
  assert.equal(written.stats.tailStoredBytes, staticBytes);
  assert.deepEqual(await client.readTail('s1'), record);
  assert.deepEqual(await client.readTailMeta('s1', 'm1'), meta);
  await client.close();
  client.dispose();

  const reopened = makeClient({ dbFile, legacyFile });
  const loaded = await loadOnce(reopened);
  assert.equal(loaded.result?.source, 'sqlite');
  assert.deepEqual(await reopened.readTail('s1'), record);
  assert.deepEqual(await reopened.readTailMeta('s1', 'm1'), meta);
  await reopened.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('worker error forwarding preserves SQLite structured fields for fatal classification', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { isNonRetryableStoreError } = await import('./index.js');
  const { storeWorkerError } = await import('./store-client.js');
  // A real node:sqlite failure: the message has no SQLITE_ prefix, only errcode.
  let thrown: unknown;
  try {
    new DatabaseSync('/tmp');
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown instanceof Error);
  const real = thrown as Error & { code?: string; errcode?: number };
  assert.equal(typeof real.errcode, 'number');
  assert.match(real.message, /unable to open database file/);
  // Round-trip through the same payload shape the worker sends and the client rebuilds.
  const rebuilt = storeWorkerError(
    { message: real.message, code: real.code, errcode: real.errcode },
    'fallback',
  ) as Error & { code?: string; errcode?: number };
  assert.equal(rebuilt.message, real.message);
  assert.equal(rebuilt.code, real.code);
  assert.equal(rebuilt.errcode, real.errcode);
  assert.equal(isNonRetryableStoreError(rebuilt), true);
  assert.equal(isNonRetryableStoreError(new Error(real.message)), true);
  assert.equal(isNonRetryableStoreError(new Error('malformed message')), false);
  assert.equal(isNonRetryableStoreError({ errcode: 11 + (2 << 8) }), true, 'extended corrupt code');
  assert.equal(isNonRetryableStoreError({ errcode: 5 }), false, 'SQLITE_BUSY is retryable');
});
