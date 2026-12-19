import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { TurnInfo } from '@hermit/protocol';
import {
  clearWriterLockProbeCache,
  codexControlErrorCode,
  lastCompletedTurnId,
  probeThreadLock,
  readCodexRolloutState,
  setWriterLockProbeForTests,
  writerLockFileExists,
  writerLockFilePath,
  writerLocksDir,
} from './control.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-codex-control-'));
const previousHome = process.env.CODEX_HOME;
process.env.CODEX_HOME = path.join(root, 'codex');
test.after(() => {
  setWriterLockProbeForTests(null);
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
