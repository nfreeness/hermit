import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';

/**
 * Control polling must stay off the synchronous filesystem: a held writer lock
 * with an indexed rollout reads the rollout through the async worker path and
 * the cache, and a locked thread missing from the index fails closed through
 * the async probe. Any main-thread call to the synchronous Codex helpers fails
 * the test.
 */

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-poll-codex-'));
const codexHome = path.join(root, 'codex');
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
process.env.CODEX_HOME = codexHome;
fs.mkdirSync(process.env.HERMIT_STATE_DIR, { recursive: true });

const syncCalls: string[] = [];
const realIo = await import('../codex/rollout/io.js');
mock.module('../codex/rollout/io.js', {
  namedExports: {
    ...realIo,
    findRolloutFile: (id: string) => {
      syncCalls.push(`findRolloutFile:${id}`);
      throw new Error('synchronous findRolloutFile on the main thread');
    },
  },
});
const realControl = await import('../codex/control.js');
mock.module('../codex/control.js', {
  namedExports: {
    ...realControl,
    writerLockFileExists: (id: string) => {
      syncCalls.push(`writerLockFileExists:${id}`);
      throw new Error('synchronous writerLockFileExists on the main thread');
    },
    readCodexRolloutState: (id: string) => {
      syncCalls.push(`readCodexRolloutState:${id}`);
      throw new Error('synchronous readCodexRolloutState on the main thread');
    },
  },
});

const { __seedSessionIndexForTests, resetSessionIndex } = await import('../read-model/session-index.js');
const {
  clearCodexRolloutStateCacheForTests,
  clearWriterLockProbeCache,
  setWriterLockProbeForTests,
  setWriterLockSetForTests,
} = await import('../codex/control.js');
const { SessionControlService } = await import('./session-control.js');

test.after(() => {
  setWriterLockProbeForTests(null);
  setWriterLockSetForTests([]);
  clearWriterLockProbeCache();
  clearCodexRolloutStateCacheForTests();
  resetSessionIndex();
  fs.rmSync(root, { recursive: true, force: true });
});

function noForkPlan() {
  return Promise.resolve({ status: 'ok' as const, mode: 'none' as const, reason: 'no_completed_turn' });
}

const threadId = '55555555-6666-4777-8888-999999999999';
const day = path.join(codexHome, 'sessions', '2026', '01', '02');
fs.mkdirSync(day, { recursive: true });
const rollout = path.join(day, `rollout-2026-01-02T03-04-05-${threadId}.jsonl`);
fs.writeFileSync(
  rollout,
  `${[
    {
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
    },
    {
      timestamp: '2026-01-02T03:04:05.000Z',
      type: 'turn_context',
      payload: { turn_id: 'turn-1', cwd: '/work/app', model: 'gpt' },
    },
    { timestamp: '2026-01-02T03:04:05.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } },
    { timestamp: '2026-01-02T03:04:06.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } },
  ]
    .map((line) => JSON.stringify(line))
    .join('\n')}\n`,
);
const rolloutInfo = fs.statSync(rollout);
__seedSessionIndexForTests([
  { backend: 'codex', id: threadId, file: rollout, mtimeMs: rolloutInfo.mtimeMs, size: rolloutInfo.size },
]);

test('pollCodex reads locks and rollout state without synchronous main-thread reads', async () => {
  clearCodexRolloutStateCacheForTests();
  setWriterLockProbeForTests(() => 'held');
  const missingId = '66666666-7777-4888-8999-aaaaaaaaaaaa';
  setWriterLockSetForTests([threadId, missingId]);
  const service = new SessionControlService({
    backendFor: () => 'codex',
    ownsLoadedThread: () => false,
    forkPlan: noForkPlan,
    emitChanged: () => undefined,
  });
  try {
    await service.pollCodex([]);
    assert.deepEqual(syncCalls, []);

    const control = service.current(threadId);
    assert.equal(control?.holder, 'external');
    assert.equal(control?.holder === 'external' && control.phase, 'idle');

    // The locked thread missing from the index fails closed as running via the
    // async probe; the main thread still performs no synchronous read.
    const missing = service.current(missingId);
    assert.equal(missing?.holder, 'external');
    assert.equal(missing?.holder === 'external' && missing.phase, 'running');

    // A second poll with the unchanged rollout hits the async cache.
    await service.pollCodex([]);
    assert.deepEqual(syncCalls, []);
    assert.equal(service.current(threadId)?.holder, 'external');
  } finally {
    service.shutdown();
  }
});

test('unknown-occupancy timer ticks stay off synchronous main-thread reads', async () => {
  clearCodexRolloutStateCacheForTests();
  clearWriterLockProbeCache();
  let probe: 'held' | 'unknown' = 'held';
  setWriterLockProbeForTests(() => probe);
  setWriterLockSetForTests([threadId]);
  const service = new SessionControlService({
    backendFor: () => 'codex',
    ownsLoadedThread: () => false,
    forkPlan: noForkPlan,
    unknownTtlMs: 25,
    emitChanged: () => undefined,
  });
  try {
    await service.pollCodex([]);
    assert.equal(service.current(threadId)?.holder, 'external');

    probe = 'unknown';
    const guard = await service.refreshOccupancy(threadId);
    assert.equal(guard.status, 'held');
    assert.equal(service.current(threadId)?.holder, 'external');

    // The unknown timer fires after the TTL and clears the occupancy.
    const deadline = Date.now() + 1_000;
    while (service.current(threadId) !== null && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(service.current(threadId), null);
    assert.deepEqual(syncCalls, []);
  } finally {
    service.shutdown();
  }
});
