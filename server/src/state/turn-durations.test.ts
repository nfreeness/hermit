import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-turn-durations-'));
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_DATA_DIR = stateDir;

const {
  readTurnDurations,
  recordTurnDuration,
  loadTurnDurations,
  refreshTurnDurations,
  flushTurnDurations,
  setTurnDurationListener,
} = await import('./turn-durations.js');

const file = path.join(stateDir, 'turn-durations.json');

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

test('records worked time per session and turn, overwriting the same turn', async () => {
  recordTurnDuration('session-a', 'turn-1', 1_500);
  recordTurnDuration('session-a', 'turn-2', 2_500);
  recordTurnDuration('session-b', 'turn-9', 9_000);
  assert.deepEqual(readTurnDurations('session-a'), { 'turn-1': 1_500, 'turn-2': 2_500 });
  assert.deepEqual(readTurnDurations('session-b'), { 'turn-9': 9_000 });

  recordTurnDuration('session-a', 'turn-1', 3_000);
  assert.deepEqual(readTurnDurations('session-a'), { 'turn-1': 3_000, 'turn-2': 2_500 });
  await flushTurnDurations();
  const stored = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    sessions: Record<string, { turns: Record<string, number> }>;
  };
  assert.deepEqual(stored.sessions['session-a']?.turns, { 'turn-2': 2_500, 'turn-1': 3_000 });
});

test('invalid keys and values are ignored', () => {
  recordTurnDuration(null, 'turn-1', 100);
  recordTurnDuration('session-c', null, 100);
  recordTurnDuration('__proto__', 'turn-1', 100);
  recordTurnDuration('session-c', '__proto__', 100);
  recordTurnDuration('session-c', 'turn-1', Number.NaN);
  recordTurnDuration('session-c', 'turn-1', -5);
  assert.deepEqual(readTurnDurations('session-c'), {});
  assert.deepEqual(readTurnDurations('__proto__'), {});
});

test('a malformed file loads as empty and the next record rewrites it', async () => {
  fs.writeFileSync(file, '{not json');
  await loadTurnDurations();
  assert.deepEqual(readTurnDurations('session-d'), {});
  recordTurnDuration('session-d', 'turn-1', 700);
  assert.deepEqual(readTurnDurations('session-d'), { 'turn-1': 700 });
  await flushTurnDurations();
  const stored = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    sessions: Record<string, { turns: Record<string, number> }>;
  };
  assert.deepEqual(stored.sessions['session-d']?.turns, { 'turn-1': 700 });
});

test('invalid stored entries are skipped without discarding valid ones', async () => {
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      sessions: {
        'session-e': {
          turns: { good: 1_000, bad: 'nope', negative: -1 },
          updatedAt: Date.now(),
        },
        __proto__: { turns: { polluted: 1 }, updatedAt: Date.now() },
      },
    }),
  );
  await loadTurnDurations();
  assert.deepEqual(readTurnDurations('session-e'), { good: 1_000 });
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test('prototype-named keys from a JSON-parsed file are ignored and never throw', async () => {
  const now = Date.now();
  // `JSON.parse` (unlike an object literal) keeps `__proto__` as an own key,
  // so this is the shape a real file written by another JSON encoder could
  // have. Every prototype name must be rejected as a session or turn key.
  const raw = JSON.parse(
    `{"version":1,"sessions":{` +
      `"__proto__":{"turns":{"evil":1},"updatedAt":${now}},` +
      `"constructor":{"turns":{"evil":2},"updatedAt":${now}},` +
      `"toString":{"turns":{"toString":1,"evil":3},"updatedAt":${now}},` +
      `"session-p":{"turns":{"toString":400,"constructor":500,"valueOf":600,"good":700},"updatedAt":${now}}` +
      `}}`,
  );
  fs.writeFileSync(file, JSON.stringify(raw));
  await loadTurnDurations();
  assert.deepEqual(readTurnDurations('__proto__'), {});
  assert.deepEqual(readTurnDurations('constructor'), {});
  assert.deepEqual(readTurnDurations('toString'), {});
  assert.deepEqual(readTurnDurations('session-p'), { good: 700 });
  assert.equal(({} as Record<string, unknown>).evil, undefined);
  assert.equal(Object.hasOwn(Object.prototype, 'evil'), false);

  for (const key of ['toString', 'valueOf', 'hasOwnProperty', 'constructor', '__proto__', 'prototype', '']) {
    assert.doesNotThrow(() => recordTurnDuration(key, 'turn-1', 100), `session key ${key}`);
    assert.doesNotThrow(() => recordTurnDuration('session-q', key, 100), `turn key ${key}`);
    assert.doesNotThrow(() => readTurnDurations(key), `read key ${key}`);
  }
  assert.deepEqual(readTurnDurations('session-q'), {});

  // A valid record still loads after prototype entries were present, and the
  // rewritten file no longer carries them.
  recordTurnDuration('session-r', 'turn-1', 250);
  assert.deepEqual(readTurnDurations('session-r'), { 'turn-1': 250 });
  await flushTurnDurations();
  const stored = fs.readFileSync(file, 'utf8');
  assert.ok(!stored.includes('"toString"'));
  assert.ok(!stored.includes('"__proto__"'));
});

test('each session keeps only the most recent turns', async () => {
  const sessionId = 'session-cap';
  for (let index = 0; index < 205; index += 1) recordTurnDuration(sessionId, `turn-${index}`, index);
  const turns = readTurnDurations(sessionId);
  assert.equal(Object.keys(turns).length, 200);
  assert.equal(turns['turn-4'], undefined, 'the oldest turns are dropped');
  assert.equal(turns['turn-5'], 5);
  assert.equal(turns['turn-204'], 204);
  await flushTurnDurations();
  const stored = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    sessions: Record<string, { turns: Record<string, number> }>;
  };
  assert.equal(Object.keys(stored.sessions[sessionId]?.turns ?? {}).length, 200);
});

test('the file keeps a global session cap, dropping the least recently updated', async (t) => {
  fs.rmSync(file, { force: true });
  await loadTurnDurations();
  t.mock.timers.enable({ apis: ['Date'] });
  for (let index = 0; index < 505; index += 1) {
    t.mock.timers.tick(1_000);
    recordTurnDuration(`global-${index}`, 'turn-1', index);
  }
  assert.deepEqual(readTurnDurations('global-4'), {});
  assert.deepEqual(readTurnDurations('global-5'), { 'turn-1': 5 });
  assert.deepEqual(readTurnDurations('global-504'), { 'turn-1': 504 });
  await flushTurnDurations();
  const stored = JSON.parse(fs.readFileSync(file, 'utf8')) as { sessions: Record<string, unknown> };
  assert.equal(Object.keys(stored.sessions).length, 500);
});

test('stale sessions expire after 180 days', async (t) => {
  fs.rmSync(file, { force: true });
  await loadTurnDurations();
  t.mock.timers.enable({ apis: ['Date'] });
  recordTurnDuration('expiring-session', 'turn-1', 1_000);
  t.mock.timers.tick(181 * 24 * 60 * 60 * 1000);
  assert.deepEqual(readTurnDurations('expiring-session'), {});

  recordTurnDuration('fresh-session', 'turn-1', 2_000);
  t.mock.timers.tick(1_000);
  recordTurnDuration('fresh-session', 'turn-2', 3_000);
  assert.deepEqual(readTurnDurations('fresh-session'), { 'turn-1': 2_000, 'turn-2': 3_000 });

  t.mock.timers.tick(181 * 24 * 60 * 60 * 1000);
  assert.deepEqual(readTurnDurations('fresh-session'), {});
  recordTurnDuration('another-session', 'turn-1', 4_000);
  assert.deepEqual(readTurnDurations('fresh-session'), {}, 'an expired session is not kept by a later write');
  await flushTurnDurations();
});

test('writing a new turn to an expired session does not revive its old turns', async (t) => {
  const base = Date.UTC(2026, 0, 1);
  const day = 24 * 60 * 60 * 1000;
  t.mock.timers.enable({ apis: ['Date'] });
  t.mock.timers.setTime(base);
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      sessions: {
        expired: { turns: { 'old-turn': 999 }, updatedAt: base - 200 * day },
        fresh: { turns: { 'kept-turn': 111 }, updatedAt: base - 10 * day },
      },
    }),
  );
  await loadTurnDurations();
  assert.deepEqual(readTurnDurations('expired'), {});
  assert.deepEqual(readTurnDurations('fresh'), { 'kept-turn': 111 });

  recordTurnDuration('expired', 'new-turn', 123);
  assert.deepEqual(readTurnDurations('expired'), { 'new-turn': 123 }, 'old turns are not revived');
  await flushTurnDurations();
  const stored = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    sessions: Record<string, { turns: Record<string, number>; updatedAt: number }>;
  };
  assert.deepEqual(stored.sessions.expired?.turns, { 'new-turn': 123 });

  recordTurnDuration('fresh', 'new-turn', 222);
  assert.deepEqual(readTurnDurations('fresh'), { 'kept-turn': 111, 'new-turn': 222 });
  await flushTurnDurations();
  const after = JSON.parse(fs.readFileSync(file, 'utf8')) as typeof stored;
  assert.deepEqual(after.sessions.fresh?.turns, { 'kept-turn': 111, 'new-turn': 222 });
});

test('a failed write is rolled back and leaves no stale in-memory value', async () => {
  const backup = fs.existsSync(file) ? fs.readFileSync(file) : null;
  fs.rmSync(file, { recursive: true, force: true });
  fs.mkdirSync(file);
  try {
    await loadTurnDurations();
    assert.doesNotThrow(() => recordTurnDuration('readonly-session', 'turn-1', 500));
    assert.deepEqual(readTurnDurations('readonly-session'), { 'turn-1': 500 }, 'visible while the write is pending');
    await flushTurnDurations();
    assert.deepEqual(readTurnDurations('readonly-session'), {}, 'a failed write leaves no ghost record');
  } finally {
    fs.rmSync(file, { recursive: true, force: true });
    if (backup) fs.writeFileSync(file, backup);
    await loadTurnDurations();
  }
});

test('a failed write keeps the last committed value and notifies the revert', async () => {
  fs.rmSync(file, { recursive: true, force: true });
  await loadTurnDurations();
  recordTurnDuration('fail-session', 'turn-1', 1_000);
  await flushTurnDurations();
  const notified: string[] = [];
  setTurnDurationListener((sessionId) => notified.push(sessionId));
  fs.chmodSync(stateDir, 0o500);
  try {
    recordTurnDuration('fail-session', 'turn-2', 2_000);
    assert.deepEqual(readTurnDurations('fail-session'), { 'turn-1': 1_000, 'turn-2': 2_000 });
    await flushTurnDurations();
  } finally {
    fs.chmodSync(stateDir, 0o700);
    setTurnDurationListener(null);
  }
  assert.deepEqual(readTurnDurations('fail-session'), { 'turn-1': 1_000 }, 'no ghost record from a failed write');
  assert.deepEqual(
    notified,
    ['fail-session', 'fail-session'],
    'change notice on record, revert notice after the failed write',
  );
  const stored = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    sessions: Record<string, { turns: Record<string, number> }>;
  };
  assert.deepEqual(stored.sessions['fail-session']?.turns, { 'turn-1': 1_000 });
});

test('reads return isolated copies and never see an external rewrite until reloaded', async () => {
  fs.rmSync(file, { recursive: true, force: true });
  await loadTurnDurations();
  recordTurnDuration('cache-session', 'turn-1', 1_500);
  const first: Record<string, number> = readTurnDurations('cache-session');
  assert.deepEqual(first, { 'turn-1': 1_500 });
  first['turn-1'] = 99;
  (first as Record<string, unknown>).injected = 1;
  const second: Record<string, number> = readTurnDurations('cache-session');
  assert.deepEqual(second, { 'turn-1': 1_500 }, 'a caller mutating its copy cannot touch later reads');
  assert.equal((second as Record<string, unknown>).injected, undefined);
  await flushTurnDurations();

  const now = Date.now();
  fs.writeFileSync(
    file,
    JSON.stringify({ version: 1, sessions: { ext: { turns: { 'turn-1': 111 }, updatedAt: now } } }),
  );
  assert.deepEqual(readTurnDurations('ext'), {}, 'reads are in-memory and do not stat the file');
  await loadTurnDurations();
  assert.deepEqual(readTurnDurations('ext'), { 'turn-1': 111 });
});

test('reloading rediscovers rewrites, truncation, missing and corrupt files', async () => {
  const now = Date.now();
  const write = (payload: object | string) =>
    fs.writeFileSync(file, typeof payload === 'string' ? payload : JSON.stringify(payload));
  write({ version: 1, sessions: { ext: { turns: { 'turn-1': 111 }, updatedAt: now } } });
  await loadTurnDurations();
  assert.deepEqual(readTurnDurations('ext'), { 'turn-1': 111 });
  write({ version: 1, sessions: { ext: { turns: { 'turn-1': 222 }, updatedAt: now } } });
  await loadTurnDurations();
  assert.deepEqual(readTurnDurations('ext'), { 'turn-1': 222 });

  fs.truncateSync(file, 0);
  await loadTurnDurations();
  assert.deepEqual(readTurnDurations('ext'), {}, 'truncation is an empty file');

  write({ version: 1, sessions: { ext: { turns: { 'turn-1': 333 }, updatedAt: now } } });
  await loadTurnDurations();
  assert.deepEqual(readTurnDurations('ext'), { 'turn-1': 333 });

  fs.rmSync(file);
  await loadTurnDurations();
  assert.deepEqual(readTurnDurations('ext'), {});

  write('{not json');
  await loadTurnDurations();
  assert.deepEqual(readTurnDurations('ext'), {});
  write({ version: 1, sessions: { fresh: { turns: { ok: 5 }, updatedAt: now } } });
  await loadTurnDurations();
  assert.deepEqual(readTurnDurations('fresh'), { ok: 5 }, 'repair after corruption is seen on reload');
});

test('age filtering is applied against now on every read while the snapshot stays in memory', async (t) => {
  const base = Date.UTC(2026, 0, 1);
  t.mock.timers.enable({ apis: ['Date'] });
  t.mock.timers.setTime(base);
  fs.rmSync(file, { force: true });
  await loadTurnDurations();
  recordTurnDuration('aged-session', 'turn-1', 700);
  assert.deepEqual(readTurnDurations('aged-session'), { 'turn-1': 700 });
  await flushTurnDurations();

  t.mock.timers.setTime(base + 181 * 24 * 60 * 60 * 1000);
  assert.deepEqual(readTurnDurations('aged-session'), {}, 'past MAX_AGE_MS reads expire');

  t.mock.timers.setTime(base + 24 * 60 * 60 * 1000);
  assert.deepEqual(readTurnDurations('aged-session'), { 'turn-1': 700 }, 'the snapshot does not freeze expiry');
});

test('the write path reads disk fresh so another writer’s record survives', async () => {
  const now = Date.now();
  fs.writeFileSync(
    file,
    JSON.stringify({ version: 1, sessions: { first: { turns: { 'turn-1': 100 }, updatedAt: now } } }),
  );
  await loadTurnDurations();
  assert.deepEqual(readTurnDurations('first'), { 'turn-1': 100 });

  // Another process rewrites the file without this process reloading it.
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      sessions: {
        first: { turns: { 'turn-1': 100 }, updatedAt: now },
        external: { turns: { 'ext-turn': 200 }, updatedAt: now },
      },
    }),
  );
  recordTurnDuration('added', 'turn-1', 300);
  await flushTurnDurations();
  const stored = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    sessions: Record<string, { turns: Record<string, number> }>;
  };
  assert.deepEqual(stored.sessions.first?.turns, { 'turn-1': 100 });
  assert.deepEqual(stored.sessions.external?.turns, { 'ext-turn': 200 }, 'external record survives the write');
  assert.deepEqual(stored.sessions.added?.turns, { 'turn-1': 300 });
  assert.deepEqual(readTurnDurations('external'), { 'ext-turn': 200 }, 'the snapshot catches up with the write base');
});

test('refreshTurnDurations picks up an external rewrite without dropping optimistic records', async () => {
  const now = Date.now();
  fs.writeFileSync(
    file,
    JSON.stringify({ version: 1, sessions: { before: { turns: { 'turn-1': 100 }, updatedAt: now } } }),
  );
  await loadTurnDurations();
  recordTurnDuration('pending', 'turn-1', 250);
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      sessions: {
        before: { turns: { 'turn-1': 100 }, updatedAt: now },
        external: { turns: { 'turn-2': 200 }, updatedAt: now },
      },
    }),
  );
  await refreshTurnDurations();
  assert.deepEqual(readTurnDurations('external'), { 'turn-2': 200 });
  assert.deepEqual(readTurnDurations('pending'), { 'turn-1': 250 });
  await flushTurnDurations();
});

test('a record made while a reload is queued is persisted and not lost', async () => {
  fs.rmSync(file, { force: true });
  await loadTurnDurations();
  recordTurnDuration('reload-race', 'turn-1', 100);
  const reloading = loadTurnDurations();
  recordTurnDuration('reload-race', 'turn-2', 200);
  await Promise.all([reloading, flushTurnDurations()]);
  assert.deepEqual(readTurnDurations('reload-race'), { 'turn-1': 100, 'turn-2': 200 });
  const stored = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    sessions: Record<string, { turns: Record<string, number> }>;
  };
  assert.deepEqual(stored.sessions['reload-race']?.turns, { 'turn-1': 100, 'turn-2': 200 });
});
