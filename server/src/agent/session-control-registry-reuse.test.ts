import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * A registry file `<pid>.json` can be rewritten in place for a new sessionId
 * (same process switching sessions, or a reused pid). The targeted fresh read
 * used by the write guard and control plane must notice the new row instead of
 * trusting the cached sessionId of that file.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-control-registry-reuse-'));
const home = path.join(root, 'home');
const state = path.join(root, 'state');
const configDir = path.join(root, 'claude');
const sessionsDir = path.join(configDir, 'sessions');
process.env.HOME = home;
process.env.HERMIT_STATE_DIR = state;
process.env.CLAUDE_CONFIG_DIR = configDir;
fs.mkdirSync(sessionsDir, { recursive: true });
fs.mkdirSync(state, { recursive: true });
fs.writeFileSync(path.join(state, 'processes.json'), JSON.stringify({ processes: [] }));

const registry = await import('../claude/session-registry.js');
const { SessionControlService } = await import('./session-control.js');

test.after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const file = path.join(sessionsDir, `${process.pid}.json`);
const fixedMtime = new Date('2026-01-01T00:00:00.000Z');
function writeRow(sessionId: string): void {
  const now = Date.now();
  fs.writeFileSync(
    file,
    JSON.stringify({
      sessionId,
      cwd: '/tmp',
      pid: process.pid,
      status: 'busy',
      entrypoint: 'cli',
      kind: 'interactive',
      startedAt: now - 1_000,
      updatedAt: now,
      statusUpdatedAt: now,
    }),
  );
  // The replacement row has the same byte length and timestamp as the first;
  // only its content tells them apart, so a metadata cache must not skip it.
  fs.utimesSync(file, fixedMtime, fixedMtime);
}

test('a registry file rewritten for another sessionId is seen by targeted reads and guards', async () => {
  writeRow('session-A');
  const initial = registry.externalSessionsFresh();
  assert.deepEqual([...initial.keys()], ['session-A']);

  writeRow('session-B');
  const syncState = registry.externalSessionsState(true, 'session-B');
  assert.equal(syncState.ok, true);
  assert.deepEqual([...syncState.rows.keys()], ['session-B']);
  const asyncState = await registry.externalSessionsStateAsync('session-B');
  assert.equal(asyncState.ok, true);
  assert.deepEqual([...asyncState.rows.keys()], ['session-B']);

  const sessionId = 'session-B';
  const control = new SessionControlService({
    backendFor: () => 'claude-code',
    fileFor: () => path.join(configDir, 'projects', '-tmp-a', `${sessionId}.jsonl`),
    readPulse: async () => null,
    emitChanged: () => undefined,
  });
  try {
    const guard = control.guardSync(sessionId);
    assert.equal(guard.status, 'held');
    assert.equal(guard.status === 'held' && guard.control.holder, 'external');
    assert.equal((await control.assertWritable(sessionId)).status, 'held');
    const action = await control.controlAction(sessionId, 'stop', 'rev-1');
    assert.equal(action.ok, false);
  } finally {
    control.shutdown();
  }
});
