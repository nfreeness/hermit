import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-control-fresh-'));
const home = path.join(root, 'home');
const state = path.join(root, 'state');
const configDir = path.join(root, 'claude');
const jobsDir = path.join(configDir, 'jobs');
process.env.HOME = home;
process.env.HERMIT_STATE_DIR = state;
process.env.CLAUDE_CONFIG_DIR = configDir;
fs.mkdirSync(state, { recursive: true });
fs.mkdirSync(jobsDir, { recursive: true });

const { SessionControlService } = await import('./session-control.js');
const { refreshBackgroundJobsAsync } = await import('../claude/background-jobs.js');

test.after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function writeJob(shortId: string, stateValue: Record<string, unknown>): void {
  const dir = path.join(jobsDir, shortId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(stateValue));
}

test('guardSync and assertWritable observe an external job created after the display snapshot', async () => {
  const sessionId = 'deadbeef-1111-4111-8111-111111111111';
  const service = new SessionControlService({
    backendFor: () => 'claude-code',
    fileFor: () => path.join(configDir, 'projects', '-tmp-a', `${sessionId}.jsonl`),
    registryState: () => ({ ok: true, rows: new Map() }),
    readPulse: async () => null,
    emitChanged: () => undefined,
  });
  try {
    // Publish an empty display snapshot, matching the periodic poll.
    await refreshBackgroundJobsAsync(jobsDir, 'poll');
    assert.equal(service.guardSync(sessionId).status, 'clear');

    // An external CLI starts a job at the write-guard instant; no display
    // refresh or watcher tick happens first.
    writeJob('deadbeef', { state: 'working', sessionId });
    const guard = service.guardSync(sessionId);
    assert.equal(guard.status, 'held');
    assert.equal(guard.status === 'held' && guard.control.holder, 'background');

    // The async write gate re-runs fresh checks and sees the same job.
    const writable = await service.assertWritable(sessionId);
    assert.equal(writable.status, 'held');

    // Stopping the job externally releases the guard on the next check.
    writeJob('deadbeef', { state: 'stopped', sessionId });
    assert.equal(service.guardSync(sessionId).status, 'clear');
  } finally {
    service.shutdown();
  }
});

test('a done job with active tasks blocks writes until it is removed', async () => {
  const sessionId = 'cafebabe-2222-4222-8222-222222222222';
  const service = new SessionControlService({
    backendFor: () => 'claude-code',
    fileFor: () => path.join(configDir, 'projects', '-tmp-a', `${sessionId}.jsonl`),
    registryState: () => ({ ok: true, rows: new Map() }),
    readPulse: async () => null,
    emitChanged: () => undefined,
  });
  try {
    writeJob('cafebabe', {
      state: 'done',
      sessionId,
      inFlight: { tasks: 1, queued: 0, kinds: ['local_bash'] },
    });
    const guard = service.guardSync(sessionId);
    assert.equal(guard.status, 'held');
    assert.equal(guard.status === 'held' && guard.control.holder, 'background');
    if (guard.status === 'held' && guard.control.holder === 'background') {
      assert.equal(guard.control.action, 'stop');
    } else {
      assert.fail('expected background control');
    }

    fs.rmSync(path.join(jobsDir, 'cafebabe'), { recursive: true, force: true });
    assert.equal(service.guardSync(sessionId).status, 'clear');
  } finally {
    service.shutdown();
  }
});
