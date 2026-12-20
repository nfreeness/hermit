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
  __resetTurnDurationsCacheForTests,
  __turnDurationsReadStatsForTests,
  __setTurnDurationsReadHookForTests,
} = await import('./turn-durations.js');

const file = path.join(stateDir, 'turn-durations.json');

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

test('records worked time per session and turn, overwriting the same turn', () => {
  recordTurnDuration('session-a', 'turn-1', 1_500);
  recordTurnDuration('session-a', 'turn-2', 2_500);
  recordTurnDuration('session-b', 'turn-9', 9_000);
  assert.deepEqual(readTurnDurations('session-a'), { 'turn-1': 1_500, 'turn-2': 2_500 });
  assert.deepEqual(readTurnDurations('session-b'), { 'turn-9': 9_000 });

  recordTurnDuration('session-a', 'turn-1', 3_000);
  assert.deepEqual(readTurnDurations('session-a'), { 'turn-1': 3_000, 'turn-2': 2_500 });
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

test('a malformed file falls back to empty and the next record rewrites it', () => {
  fs.writeFileSync(file, '{not json');
  assert.deepEqual(readTurnDurations('session-d'), {});
  recordTurnDuration('session-d', 'turn-1', 700);
  assert.deepEqual(readTurnDurations('session-d'), { 'turn-1': 700 });
});

test('invalid stored entries are skipped without discarding valid ones', () => {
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
  assert.deepEqual(readTurnDurations('session-e'), { good: 1_000 });
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test('prototype-named keys from a JSON-parsed file are ignored and never throw', () => {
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
  const stored = fs.readFileSync(file, 'utf8');
  assert.ok(!stored.includes('"toString"'));
  assert.ok(!stored.includes('"__proto__"'));
});

test('each session keeps only the most recent turns', () => {
  const sessionId = 'session-cap';
  for (let index = 0; index < 205; index += 1) recordTurnDuration(sessionId, `turn-${index}`, index);
  const turns = readTurnDurations(sessionId);
  assert.equal(Object.keys(turns).length, 200);
  assert.equal(turns['turn-4'], undefined, 'the oldest turns are dropped');
  assert.equal(turns['turn-5'], 5);
  assert.equal(turns['turn-204'], 204);
});

test('the file keeps a global session cap, dropping the least recently updated', (t) => {
  fs.rmSync(file, { force: true });
  t.mock.timers.enable({ apis: ['Date'] });
  for (let index = 0; index < 505; index += 1) {
    t.mock.timers.tick(1_000);
    recordTurnDuration(`global-${index}`, 'turn-1', index);
  }
  const stored = JSON.parse(fs.readFileSync(file, 'utf8')) as { sessions: Record<string, unknown> };
  assert.equal(Object.keys(stored.sessions).length, 500);
  assert.deepEqual(readTurnDurations('global-4'), {});
  assert.deepEqual(readTurnDurations('global-5'), { 'turn-1': 5 });
  assert.deepEqual(readTurnDurations('global-504'), { 'turn-1': 504 });
});

test('stale sessions expire after 180 days', (t) => {
  fs.rmSync(file, { force: true });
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
});

test('writing a new turn to an expired session does not revive its old turns', (t) => {
  const base = Date.UTC(2026, 0, 1);
  const day = 24 * 60 * 60 * 1000;
  t.mock.timers.enable({ apis: ['Date'] });
  t.mock.timers.setTime(base);
  __resetTurnDurationsCacheForTests();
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
  assert.deepEqual(readTurnDurations('expired'), {});
  assert.deepEqual(readTurnDurations('fresh'), { 'kept-turn': 111 });

  recordTurnDuration('expired', 'new-turn', 123);
  const stored = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    sessions: Record<string, { turns: Record<string, number>; updatedAt: number }>;
  };
  assert.deepEqual(stored.sessions.expired?.turns, { 'new-turn': 123 });
  assert.deepEqual(readTurnDurations('expired'), { 'new-turn': 123 }, 'old turns are not revived');

  recordTurnDuration('fresh', 'new-turn', 222);
  const after = JSON.parse(fs.readFileSync(file, 'utf8')) as typeof stored;
  assert.deepEqual(after.sessions.fresh?.turns, { 'kept-turn': 111, 'new-turn': 222 });
  assert.deepEqual(readTurnDurations('fresh'), { 'kept-turn': 111, 'new-turn': 222 });
});

test('a failed write is ignored and leaves no stale in-memory value', () => {
  const backup = fs.existsSync(file) ? fs.readFileSync(file) : null;
  fs.rmSync(file, { recursive: true, force: true });
  fs.mkdirSync(file);
  try {
    assert.doesNotThrow(() => recordTurnDuration('readonly-session', 'turn-1', 500));
    assert.deepEqual(readTurnDurations('readonly-session'), {});
  } finally {
    fs.rmSync(file, { recursive: true, force: true });
    if (backup) fs.writeFileSync(file, backup);
  }
});

test('repeated reads reuse the parsed file and return isolated copies', () => {
  recordTurnDuration('cache-session', 'turn-1', 1_500);
  __resetTurnDurationsCacheForTests();
  const first: Record<string, number> = readTurnDurations('cache-session');
  assert.deepEqual(first, { 'turn-1': 1_500 });
  first['turn-1'] = 99;
  (first as Record<string, unknown>).injected = 1;
  const second: Record<string, number> = readTurnDurations('cache-session');
  assert.deepEqual(second, { 'turn-1': 1_500 }, 'a caller mutating its copy cannot touch later reads');
  assert.equal((second as Record<string, unknown>).injected, undefined);
  assert.deepEqual(__turnDurationsReadStatsForTests(), { parses: 1, hits: 1 });

  // A write invalidates the cache so the next read sees the new value.
  recordTurnDuration('cache-session', 'turn-2', 2_500);
  assert.deepEqual(readTurnDurations('cache-session'), { 'turn-1': 1_500, 'turn-2': 2_500 });
  assert.equal(__turnDurationsReadStatsForTests().parses, 2);
});

test('external rewrites, truncation, missing and corrupt files are rediscovered', () => {
  const now = Date.now();
  fs.writeFileSync(
    file,
    JSON.stringify({ version: 1, sessions: { ext: { turns: { 'turn-1': 111 }, updatedAt: now } } }),
  );
  assert.deepEqual(readTurnDurations('ext'), { 'turn-1': 111 });
  fs.writeFileSync(
    file,
    JSON.stringify({ version: 1, sessions: { ext: { turns: { 'turn-1': 222 }, updatedAt: now } } }),
  );
  assert.deepEqual(readTurnDurations('ext'), { 'turn-1': 222 }, 'same-size rewrite is a new signature');

  fs.truncateSync(file, 0);
  assert.deepEqual(readTurnDurations('ext'), {}, 'truncation is a new signature');

  fs.writeFileSync(
    file,
    JSON.stringify({ version: 1, sessions: { ext: { turns: { 'turn-1': 333 }, updatedAt: now } } }),
  );
  assert.deepEqual(readTurnDurations('ext'), { 'turn-1': 333 });

  fs.rmSync(file);
  assert.deepEqual(readTurnDurations('ext'), {});
  assert.deepEqual(readTurnDurations('ext'), {}, 'a missing file is not cached as an error');

  fs.writeFileSync(file, '{not json');
  assert.deepEqual(readTurnDurations('ext'), {});
  fs.writeFileSync(file, JSON.stringify({ version: 1, sessions: { fresh: { turns: { ok: 5 }, updatedAt: now } } }));
  assert.deepEqual(readTurnDurations('fresh'), { ok: 5 }, 'repair after corruption is seen immediately');
});

test('age filtering is applied against now on every read while the parsed file stays cached', (t) => {
  const base = Date.UTC(2026, 0, 1);
  t.mock.timers.enable({ apis: ['Date'] });
  t.mock.timers.setTime(base);
  __resetTurnDurationsCacheForTests();
  recordTurnDuration('aged-session', 'turn-1', 700);
  __resetTurnDurationsCacheForTests();
  assert.deepEqual(readTurnDurations('aged-session'), { 'turn-1': 700 });

  t.mock.timers.setTime(base + 181 * 24 * 60 * 60 * 1000);
  assert.deepEqual(readTurnDurations('aged-session'), {}, 'past MAX_AGE_MS reads expire');

  t.mock.timers.setTime(base + 24 * 60 * 60 * 1000);
  assert.deepEqual(readTurnDurations('aged-session'), { 'turn-1': 700 }, 'the cached parse does not freeze expiry');
  assert.deepEqual(__turnDurationsReadStatsForTests(), { parses: 1, hits: 2 });
});

test('a failed write leaves the cached value and the file untouched', () => {
  recordTurnDuration('fail-session', 'turn-1', 1_000);
  __resetTurnDurationsCacheForTests();
  assert.deepEqual(readTurnDurations('fail-session'), { 'turn-1': 1_000 });
  assert.equal(__turnDurationsReadStatsForTests().parses, 1);
  fs.chmodSync(stateDir, 0o500);
  try {
    assert.doesNotThrow(() => recordTurnDuration('fail-session', 'turn-2', 2_000));
  } finally {
    fs.chmodSync(stateDir, 0o700);
  }
  assert.deepEqual(readTurnDurations('fail-session'), { 'turn-1': 1_000 }, 'no ghost record from a failed write');
  const stats = __turnDurationsReadStatsForTests();
  assert.equal(stats.parses, 1, 'the write failure did not invalidate or pollute the cache');
  assert.equal(stats.hits, 1);
});

test('the write path parses disk independently instead of reusing the read cache', () => {
  const now = Date.now();
  fs.writeFileSync(
    file,
    JSON.stringify({ version: 1, sessions: { first: { turns: { 'turn-1': 100 }, updatedAt: now } } }),
  );
  __resetTurnDurationsCacheForTests();
  assert.deepEqual(readTurnDurations('first'), { 'turn-1': 100 });

  // Another process rewrites the file without this process reading it.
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
  const stored = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    sessions: Record<string, { turns: Record<string, number> }>;
  };
  assert.deepEqual(stored.sessions.first?.turns, { 'turn-1': 100 });
  assert.deepEqual(stored.sessions.external?.turns, { 'ext-turn': 200 }, 'external record survives the write');
  assert.deepEqual(stored.sessions.added?.turns, { 'turn-1': 300 });
});

test('a read that races a rewrite retries and does not cache old content under a new signature', () => {
  recordTurnDuration('race-session', 'old', 100);
  __resetTurnDurationsCacheForTests();
  let fired = false;
  __setTurnDurationsReadHookForTests(() => {
    if (fired) return;
    fired = true;
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        sessions: { 'race-session': { turns: { newer: 222 }, updatedAt: Date.now() } },
      }),
    );
  });
  try {
    assert.deepEqual(readTurnDurations('race-session'), { newer: 222 });
  } finally {
    __setTurnDurationsReadHookForTests(null);
  }
  assert.equal(fired, true);
  assert.equal(__turnDurationsReadStatsForTests().parses, 2);
  assert.deepEqual(readTurnDurations('race-session'), { newer: 222 });
  assert.equal(__turnDurationsReadStatsForTests().hits, 1, 'the retried parse was cached under the new signature');
});

test('a read that keeps racing returns its parse without caching it', () => {
  recordTurnDuration('race-forever', 'turn-0', 1);
  __resetTurnDurationsCacheForTests();
  let writes = 0;
  __setTurnDurationsReadHookForTests(() => {
    writes += 1;
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        sessions: {
          'race-forever': {
            turns: { [`turn-${writes}`]: writes === 1 ? 99_999 : 100_000 },
            updatedAt: Date.now(),
          },
        },
      }),
    );
  });
  let value: Record<string, number>;
  try {
    value = readTurnDurations('race-forever');
  } finally {
    __setTurnDurationsReadHookForTests(null);
  }
  assert.equal(writes, 2);
  assert.deepEqual(value, { 'turn-2': 100_000 });
  assert.equal(__turnDurationsReadStatsForTests().parses, 2);
  assert.equal(__turnDurationsReadStatsForTests().hits, 0);
  // Nothing was cached: the next read parses disk once more.
  assert.deepEqual(readTurnDurations('race-forever'), { 'turn-2': 100_000 });
  assert.equal(__turnDurationsReadStatsForTests().parses, 3);
});
