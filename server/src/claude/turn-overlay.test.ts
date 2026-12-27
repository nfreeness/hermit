import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * Hermit's recorded worked time is layered onto `getSession`'s turns outside
 * the parser cache. The transcript file does not change when a record is
 * written, so the cache stays valid and the overlay must still be applied on
 * every read: the record wins over both native `turn_duration` and the row
 * span without changing the cached turn objects or the `source` enum.
 */
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-turn-overlay-'));
const configDir = path.join(stateDir, 'claude');
const projectDir = path.join(configDir, 'projects', '-private-tmp-hermit-overlay');
fs.mkdirSync(projectDir, { recursive: true });
process.env.HERMIT_STATE_DIR = path.join(stateDir, 'state');
process.env.HERMIT_DATA_DIR = process.env.HERMIT_STATE_DIR;
process.env.CLAUDE_CONFIG_DIR = configDir;

const { getSession, parseSessionFile, sessionFilePath } = await import('./store.js');
const { configureParserCache } = await import('./parser.js');
// Main-thread parser caches have zero quota by default (the interactive worker
// owns the detail budget); this test's premise is a warmed parse cache.
configureParserCache({ bytes: 128 * 1024 * 1024, transcriptEntries: 8, detailEntries: 8, summaryEntries: 16 });
const { recordTurnDuration, readTurnDurations } = await import('../state/turn-durations.js');
await import('./backend.js');
const { __seedSessionIndexForTests } = await import('../read-model/session-index.js');

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

const SESSION = 'overlay-fixture-0001';

function row(value: Record<string, unknown>): string {
  return JSON.stringify({
    sessionId: SESSION,
    cwd: '/private/tmp/hermit-overlay',
    isSidechain: false,
    isMeta: false,
    ...value,
  });
}

const file = path.join(projectDir, `${SESSION}.jsonl`);
__seedSessionIndexForTests([{ backend: 'claude-code', id: SESSION, file }]);
fs.writeFileSync(
  file,
  `${[
    row({
      type: 'user',
      uuid: 'u1',
      promptId: 'prompt-1',
      parentUuid: 'root-1',
      timestamp: '2026-01-01T10:00:00.000Z',
      message: { role: 'user', content: 'first' },
    }),
    row({
      type: 'assistant',
      uuid: 'a1',
      parentUuid: 'u1',
      timestamp: '2026-01-01T10:00:01.000Z',
      message: { id: 'msg_1', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'one' }] },
    }),
    row({
      type: 'system',
      subtype: 'turn_duration',
      uuid: 'd1',
      parentUuid: 'a1',
      timestamp: '2026-01-01T10:00:02.000Z',
      durationMs: 2_000,
      messageCount: 2,
    }),
    row({
      type: 'user',
      uuid: 'u2',
      promptId: 'prompt-2',
      parentUuid: 'd1',
      timestamp: '2026-01-01T10:01:00.000Z',
      message: { role: 'user', content: 'second' },
    }),
    row({
      type: 'assistant',
      uuid: 'a2',
      parentUuid: 'u2',
      timestamp: '2026-01-01T10:01:05.000Z',
      message: { id: 'msg_2', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'two' }] },
    }),
  ].join('\n')}\n`,
);

test('a record overrides durationMs outside the parser cache with the file untouched', () => {
  const resolved = sessionFilePath(SESSION);
  assert.equal(resolved, file);

  const before = getSession(SESSION);
  assert.ok(before);
  const beforeTurns = before.turns;
  assert.ok(beforeTurns);
  assert.equal(beforeTurns.length, 2);
  assert.equal(beforeTurns[0]?.id, 'u1');
  assert.equal(beforeTurns[0]?.durationMs, 2_000);
  assert.equal(beforeTurns[0]?.source, 'native');
  assert.equal(beforeTurns[1]?.durationMs, undefined);
  assert.equal(beforeTurns[1]?.source, 'span');

  const cacheBefore = parseSessionFile(file, SESSION, true);
  const cachedTurn = cacheBefore.turns[0];
  const statBefore = fs.statSync(file);

  recordTurnDuration(SESSION, 'u1', 4_500);

  // The transcript signature did not move: a cache keyed on it would not be
  // invalidated, yet the next read must already show the recorded value.
  const statAfter = fs.statSync(file);
  assert.equal(statAfter.mtimeMs, statBefore.mtimeMs);
  assert.equal(statAfter.size, statBefore.size);

  const after = getSession(SESSION);
  assert.ok(after);
  const afterTurns = after.turns;
  assert.ok(afterTurns);
  assert.equal(afterTurns[0]?.durationMs, 4_500, 'Hermit record outranks native turn_duration');
  assert.equal(afterTurns[0]?.source, 'native', 'the source enum stays as parsed');
  assert.equal(afterTurns[1]?.durationMs, undefined, 'a turn without a record stays as parsed');
  assert.equal(afterTurns[1]?.source, 'span');
  assert.notEqual(afterTurns[0], cachedTurn, 'the overlay returns a new turn object');

  const cacheAfter = parseSessionFile(file, SESSION, true);
  assert.equal(cacheBefore.turns[0], cacheAfter.turns[0], 'the cached parse object is not replaced');
  assert.equal(cacheAfter.turns[0]?.durationMs, 2_000, 'the cached parse object is not mutated');
});

test('a record also overrides a span-derived turn without changing its source', () => {
  recordTurnDuration(SESSION, 'u2', 7_777);

  const detail = getSession(SESSION);
  assert.ok(detail);
  const detailTurns = detail.turns;
  assert.ok(detailTurns);
  assert.equal(detailTurns[0]?.durationMs, 4_500, 'an earlier record is still applied');
  assert.equal(detailTurns[1]?.durationMs, 7_777, 'Hermit record outranks the row span');
  assert.equal(detailTurns[1]?.source, 'span');
});

test('a prototype-named turn or session id never injects a non-number duration', () => {
  const PROTO_SESSION = 'proto-fixture-0001';
  const protoFile = path.join(projectDir, `${PROTO_SESSION}.jsonl`);
  __seedSessionIndexForTests([{ backend: 'claude-code', id: PROTO_SESSION, file: protoFile }]);
  fs.writeFileSync(
    protoFile,
    `${[
      row({
        sessionId: PROTO_SESSION,
        type: 'user',
        uuid: 'toString',
        promptId: 'prompt-proto',
        parentUuid: 'root-proto',
        timestamp: '2026-01-01T10:00:00.000Z',
        message: { role: 'user', content: 'prototype id' },
      }),
      row({
        sessionId: PROTO_SESSION,
        type: 'assistant',
        uuid: 'proto-a1',
        parentUuid: 'toString',
        timestamp: '2026-01-01T10:00:05.000Z',
        message: {
          id: 'msg_proto',
          model: 'claude-sonnet-5-5',
          content: [{ type: 'text', text: 'answer' }],
        },
      }),
    ].join('\n')}\n`,
  );
  const parsed = getSession(PROTO_SESSION);
  assert.ok(parsed && parsed.turns && parsed.turns.length > 0);
  assert.equal(parsed.turns[0]?.id, 'toString');

  // A valid record in the same session makes the overlay path run; the
  // prototype-named turn must not inherit Object.prototype.toString.
  recordTurnDuration(PROTO_SESSION, 'another-turn', 1_200);
  assert.doesNotThrow(() => recordTurnDuration(PROTO_SESSION, 'toString', 5_000));
  assert.doesNotThrow(() => recordTurnDuration('toString', 'toString', 5_000));

  const detail = getSession(PROTO_SESSION);
  assert.ok(detail && detail.turns);
  assert.equal(detail.turns[0]?.durationMs, undefined);
  assert.notEqual(typeof detail.turns[0]?.durationMs, 'function');
  const recorded = readTurnDurations(PROTO_SESSION);
  assert.equal(recorded['another-turn'], 1_200);
  assert.equal(Object.hasOwn(recorded, 'toString'), false);
  assert.deepEqual(readTurnDurations('toString'), {});
});
