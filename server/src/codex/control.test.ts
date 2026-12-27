import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { TurnInfo } from '@hermit/protocol';
import {
  clearCodexRolloutStateCacheForTests,
  clearWriterLockProbeCache,
  codexControlErrorCode,
  currentWriterLocks,
  lastCompletedTurnId,
  probeThreadLock,
  readCodexRolloutState,
  readCodexRolloutStateAsync,
  refreshWriterLocks,
  setWriterLockProbeForTests,
  setWriterLockSetForTests,
  writerLockFileExists,
  writerLockFilePath,
  writerLocksDir,
} from './control.js';
import { __seedSessionIndexForTests, resetSessionIndex } from '../read-model/session-index.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-codex-control-'));
const previousHome = process.env.CODEX_HOME;
process.env.CODEX_HOME = path.join(root, 'codex');
test.after(() => {
  setWriterLockProbeForTests(null);
  setWriterLockSetForTests([]);
  clearCodexRolloutStateCacheForTests();
  resetSessionIndex();
  if (previousHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = previousHome;
  fs.rmSync(root, { recursive: true, force: true });
});

function turn(values: Partial<TurnInfo> & { id: string }): TurnInfo {
  return {
    startedAt: '2026-01-02T00:00:00.000Z',
    endedAt: '2026-01-02T00:00:01.000Z',
    ...values,
  } as TurnInfo;
}

test('lastCompletedTurnId skips open, aborted and shutdown turns', () => {
  assert.equal(lastCompletedTurnId([]), null);
  assert.equal(lastCompletedTurnId([turn({ id: 't1', endedAt: null })]), null);
  assert.equal(
    lastCompletedTurnId([
      turn({ id: 't1', nativeId: 'native-1' }),
      turn({ id: 't2', nativeId: 'native-2', aborted: true }),
      turn({ id: 't3', nativeId: 'native-3', shutdown: true }),
      turn({ id: 't4', endedAt: null, nativeId: 'native-4' }),
    ]),
    'native-1',
  );
  assert.equal(lastCompletedTurnId([turn({ id: 't1' })]), 't1');
});

test('codex native errors map to stable session codes', () => {
  assert.equal(
    codexControlErrorCode(new Error('thread abcdef01-2345-6789-abcd-ef0123456789 already has an active writer')),
    'session_controlled',
  );
  assert.equal(codexControlErrorCode(new Error('turn id identifies an in-progress turn')), 'session_fork_changed');
  assert.equal(codexControlErrorCode(new Error('turn not found: turn-1')), 'session_fork_changed');
  assert.equal(codexControlErrorCode(new Error('no rollout found for thread')), 'session_fork_unavailable');
  assert.equal(codexControlErrorCode(new Error('something else')), null);
  assert.equal(codexControlErrorCode('no rollout found'), 'session_fork_unavailable');
});

test('probeThreadLock validates inputs, caches results and maps unknown native output', () => {
  let calls = 0;
  let reply = 'held';
  setWriterLockProbeForTests((locksDir, threadId) => {
    calls += 1;
    assert.equal(locksDir, '/tmp/locks');
    assert.equal(threadId, 'abcdef01-2345-6789-abcd-ef0123456789');
    return reply;
  });
  clearWriterLockProbeCache();

  assert.equal(probeThreadLock('abcdef01-2345-6789-abcd-ef0123456789', { locksDir: '/tmp/locks' }), 'held');
  assert.equal(probeThreadLock('abcdef01-2345-6789-abcd-ef0123456789', { locksDir: '/tmp/locks' }), 'held');
  assert.equal(calls, 1, 'cached probe result');

  reply = 'free';
  assert.equal(
    probeThreadLock('abcdef01-2345-6789-abcd-ef0123456789', { locksDir: '/tmp/locks', force: true }),
    'free',
  );
  assert.equal(calls, 2);

  reply = 'something-weird';
  assert.equal(
    probeThreadLock('abcdef01-2345-6789-abcd-ef0123456789', { locksDir: '/tmp/locks', force: true }),
    'unknown',
  );
  assert.equal(calls, 3);

  // Invalid thread ids and relative directories never reach the native layer.
  assert.equal(probeThreadLock('../escape', { locksDir: '/tmp/locks' }), 'unknown');
  assert.equal(probeThreadLock('UPPER', { locksDir: '/tmp/locks' }), 'unknown');
  assert.equal(probeThreadLock('abcdef01-2345-6789-abcd-ef0123456789', { locksDir: 'relative/locks' }), 'unknown');
  assert.equal(probeThreadLock('', { locksDir: '/tmp/locks' }), 'unknown');
  assert.equal(calls, 3);

  setWriterLockProbeForTests(null);
});

test('writer lock paths derive from CODEX_HOME', () => {
  assert.equal(writerLocksDir(), path.join(process.env.CODEX_HOME!, 'thread-writer-locks'));
  assert.equal(
    writerLockFilePath('abcdef01-2345-6789-abcd-ef0123456789'),
    path.join(process.env.CODEX_HOME!, 'thread-writer-locks', 'abcdef01-2345-6789-abcd-ef0123456789.lock'),
  );
  assert.equal(writerLockFileExists('abcdef01-2345-6789-abcd-ef0123456789'), false);
  const locksDir = path.join(process.env.CODEX_HOME!, 'thread-writer-locks');
  fs.mkdirSync(locksDir, { recursive: true });
  fs.writeFileSync(path.join(locksDir, 'abcdef01-2345-6789-abcd-ef0123456789.lock'), '');
  assert.equal(writerLockFileExists('abcdef01-2345-6789-abcd-ef0123456789'), true);
});

function writeRollout(threadId: string, lines: unknown[]): string {
  const day = path.join(process.env.CODEX_HOME!, 'sessions', '2026', '01', '02');
  fs.mkdirSync(day, { recursive: true });
  const file = path.join(day, `rollout-2026-01-02T03-04-05-${threadId}.jsonl`);
  fs.writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
  return file;
}

function meta(threadId: string): unknown {
  return {
    timestamp: '2026-01-02T03:04:05.000Z',
    type: 'session_meta',
    payload: {
      id: threadId,
      cwd: '/work/app',
      timestamp: '2026-01-02T03:04:05.000Z',
      cli_version: '0.172.0',
      originator: 'cli',
      model_provider: 'provider',
    },
  };
}

test('readCodexRolloutState reports running, completed turn and missing rollouts', () => {
  const missing = readCodexRolloutState('no-such-thread');
  assert.deepEqual(missing, { exists: false, running: true, lastCompletedTurnId: null, fileKey: null });

  const threadId = '11111111-2222-4333-8444-555555555555';
  const times = ['2026-01-02T03:04:05.000Z', '2026-01-02T03:04:06.000Z', '2026-01-02T03:04:07.000Z'];
  const file = writeRollout(threadId, [
    meta(threadId),
    { timestamp: times[0], type: 'turn_context', payload: { turn_id: 'turn-1', cwd: '/work/app', model: 'gpt' } },
    { timestamp: times[0], type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } },
    { timestamp: times[1], type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } },
    { timestamp: times[2], type: 'turn_context', payload: { turn_id: 'turn-2', cwd: '/work/app', model: 'gpt' } },
    { timestamp: times[2], type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-2' } },
  ]);
  const running = readCodexRolloutState(threadId);
  assert.equal(running.exists, true);
  assert.equal(running.running, true);
  assert.equal(running.lastCompletedTurnId, 'turn-1');
  const stat = fs.statSync(file);
  assert.equal(running.fileKey, `${stat.mtimeMs}:${stat.size}`);

  // Once turn-2 completes it becomes the last completed turn.
  writeRollout(threadId, [
    meta(threadId),
    { timestamp: times[0], type: 'turn_context', payload: { turn_id: 'turn-1', cwd: '/work/app', model: 'gpt' } },
    { timestamp: times[0], type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } },
    { timestamp: times[1], type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } },
    { timestamp: times[2], type: 'turn_context', payload: { turn_id: 'turn-2', cwd: '/work/app', model: 'gpt' } },
    { timestamp: times[2], type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-2' } },
    { timestamp: times[2], type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-2' } },
  ]);
  const completed = readCodexRolloutState(threadId);
  assert.equal(completed.exists, true);
  assert.equal(completed.running, false);
  assert.equal(completed.lastCompletedTurnId, 'turn-2');

  // An aborted-only turn is not a valid fork target.
  writeRollout(threadId, [
    meta(threadId),
    { timestamp: times[0], type: 'turn_context', payload: { turn_id: 'turn-1', cwd: '/work/app', model: 'gpt' } },
    { timestamp: times[0], type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } },
    { timestamp: times[1], type: 'event_msg', payload: { type: 'turn_aborted', turn_id: 'turn-1' } },
  ]);
  const aborted = readCodexRolloutState(threadId);
  assert.equal(aborted.running, false);
  assert.equal(aborted.lastCompletedTurnId, null);
});

test('writer-lock set refresh follows lock files appearing and disappearing', async () => {
  const locksDir = path.join(root, 'locks-refresh');
  const one = 'aaaaaaaa-1111-4111-8111-111111111111';
  const two = 'bbbbbbbb-2222-4222-8222-222222222222';
  await refreshWriterLocks(locksDir);
  assert.equal(currentWriterLocks().size, 0);

  fs.mkdirSync(locksDir, { recursive: true });
  fs.writeFileSync(path.join(locksDir, `${one}.lock`), '');
  await refreshWriterLocks(locksDir);
  assert.deepEqual([...currentWriterLocks()], [one]);

  fs.writeFileSync(path.join(locksDir, `${two}.lock`), '');
  fs.writeFileSync(path.join(locksDir, 'not-a-lock.txt'), '');
  await refreshWriterLocks(locksDir);
  assert.deepEqual([...currentWriterLocks()].sort(), [one, two]);

  fs.rmSync(path.join(locksDir, `${one}.lock`));
  await refreshWriterLocks(locksDir);
  assert.deepEqual([...currentWriterLocks()], [two]);

  fs.rmSync(locksDir, { recursive: true, force: true });
  await refreshWriterLocks(locksDir);
  assert.equal(currentWriterLocks().size, 0);
});

test('async rollout state caches by path and fileKey and stays fail-closed', async () => {
  resetSessionIndex();
  clearCodexRolloutStateCacheForTests();
  const threadId = 'cccccccc-3333-4333-8333-333333333333';
  const times = ['2026-01-02T03:04:05.000Z', '2026-01-02T03:04:06.000Z'];
  const file = writeRollout(threadId, [
    meta(threadId),
    { timestamp: times[0], type: 'turn_context', payload: { turn_id: 'turn-1', cwd: '/work/app', model: 'gpt' } },
    { timestamp: times[0], type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } },
    { timestamp: times[1], type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } },
  ]);
  const seed = () => {
    const info = fs.statSync(file);
    __seedSessionIndexForTests([{ backend: 'codex', id: threadId, file, mtimeMs: info.mtimeMs, size: info.size }]);
  };
  seed();

  let parses = 0;
  const reader = async (id: string) => {
    parses += 1;
    return readCodexRolloutState(id);
  };

  const first = await readCodexRolloutStateAsync(threadId, { reader });
  assert.equal(first.result, 'parsed');
  assert.equal(first.state.running, false);
  assert.equal(first.state.lastCompletedTurnId, 'turn-1');
  assert.equal(parses, 1);

  // Same path and fileKey: a held writer lock must hit the cache without
  // parsing the rollup again.
  const cached = await readCodexRolloutStateAsync(threadId, { reader });
  assert.equal(cached.result, 'cache-hit');
  assert.equal(cached.state.lastCompletedTurnId, 'turn-1');
  assert.equal(parses, 1);

  // Once the rollout bytes change the fileKey changes and parsing reruns.
  writeRollout(threadId, [
    meta(threadId),
    { timestamp: times[0], type: 'turn_context', payload: { turn_id: 'turn-1', cwd: '/work/app', model: 'gpt' } },
    { timestamp: times[0], type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } },
    { timestamp: times[1], type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } },
    { timestamp: times[1], type: 'turn_context', payload: { turn_id: 'turn-2', cwd: '/work/app', model: 'gpt' } },
    { timestamp: times[1], type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-2' } },
  ]);
  seed();
  const changed = await readCodexRolloutStateAsync(threadId, { reader });
  assert.equal(changed.result, 'parsed');
  assert.equal(changed.state.running, true);
  assert.equal(parses, 2);

  // A reader failure never reports clear: the state stays fail-closed running.
  clearCodexRolloutStateCacheForTests();
  const failed = await readCodexRolloutStateAsync(threadId, {
    reader: async () => {
      throw new Error('parser unavailable');
    },
  });
  assert.equal(failed.result, 'failed');
  assert.equal(failed.state.running, true);

  // An index miss is a missing result without synchronous filesystem lookup.
  resetSessionIndex();
  clearCodexRolloutStateCacheForTests();
  const missing = await readCodexRolloutStateAsync('dddddddd-4444-4444-8444-444444444444', { reader });
  assert.equal(missing.result, 'missing');
  assert.equal(missing.state.exists, false);
  assert.equal(missing.state.running, true);
});
