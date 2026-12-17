import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-turn-durations-'));
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_DATA_DIR = stateDir;

const { readTurnDurations, recordTurnDuration } = await import('./turn-durations.js');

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
  assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, 'evil'), false);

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
