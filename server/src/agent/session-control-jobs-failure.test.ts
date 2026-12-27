import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/**
 * The write guard and control plane must fail closed when the Claude jobs
 * directory cannot be read. Treating a broken root as "no jobs" would allow a
 * write while an external background job may still own the session.
 */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-control-jobs-failure-'));
const home = path.join(root, 'home');
const state = path.join(root, 'state');
const configDir = path.join(root, 'claude');
const jobsDir = path.join(configDir, 'jobs');
process.env.HOME = home;
process.env.HERMIT_STATE_DIR = state;
process.env.CLAUDE_CONFIG_DIR = configDir;
fs.mkdirSync(state, { recursive: true });
fs.mkdirSync(configDir, { recursive: true });

const { SessionControlService } = await import('./session-control.js');

test.after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const sessionId = 'aaaa0001-7777-4777-8777-777777777777';

function service(): InstanceType<typeof SessionControlService> {
  return new SessionControlService({
    backendFor: () => 'claude-code',
    fileFor: () => path.join(configDir, 'projects', '-tmp-a', `${sessionId}.jsonl`),
    registryState: () => ({ ok: true, rows: new Map() }),
    readPulse: async () => null,
    emitChanged: () => undefined,
  });
}

test('jobs directory failures keep guard, occupancy and control fail-closed', async () => {
  fs.writeFileSync(jobsDir, 'not a directory');
  const control = service();
  try {
    assert.equal(control.guardSync(sessionId).status, 'unknown');
    assert.equal((await control.assertWritable(sessionId)).status, 'unknown');
    assert.equal((await control.refreshOccupancy(sessionId, { freshRegistry: true })).status, 'unknown');
    const action = await control.controlAction(sessionId, 'stop', 'rev-1');
    assert.deepEqual(action, { ok: false, code: 'session_state_unknown' });

    // A missing jobs directory is genuinely empty and returns clear.
    fs.rmSync(jobsDir);
    assert.equal(control.guardSync(sessionId).status, 'clear');
    assert.equal((await control.assertWritable(sessionId)).status, 'clear');
    assert.equal((await control.refreshOccupancy(sessionId, { freshRegistry: true })).status, 'clear');
  } finally {
    control.shutdown();
  }
});
