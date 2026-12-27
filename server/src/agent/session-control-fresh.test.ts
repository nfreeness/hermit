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
const { __setJobRefreshPublishHookForTests, refreshBackgroundJobsAsync } = await import('../claude/background-jobs.js');

test.after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function holdRefresh(): { release: () => void; reached: Promise<void>; reset: () => void } {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered!: () => void;
  const reached = new Promise<void>((resolve) => {
    entered = resolve;
  });
  __setJobRefreshPublishHookForTests(async () => {
    entered();
    await gate;
  });
  return {
    release,
    reached,
    reset: () => __setJobRefreshPublishHookForTests(null),
  };
}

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

test('guardSync, assertWritable and controlAction ignore an in-flight display refresh', async () => {
  const sessionId = 'feedface-3333-4333-8333-333333333333';
  writeJob('feedface', { state: 'working', sessionId });
  await refreshBackgroundJobsAsync(jobsDir, 'poll');
  const actions: string[] = [];
  const service = new SessionControlService({
    backendFor: () => 'claude-code',
    fileFor: () => path.join(configDir, 'projects', '-tmp-a', `${sessionId}.jsonl`),
    registryState: () => ({ ok: true, rows: new Map() }),
    readPulse: async () => null,
    emitChanged: () => undefined,
    jobAction: async (action, targets) => {
      actions.push(action);
      return {
        ok: true,
        results: targets.map((target) => ({
          shortId: target.shortId,
          ok: true,
          command: 'stop' as const,
          exitCode: 0,
        })),
      };
    },
  });
  let hold: ReturnType<typeof holdRefresh> | null = null;
  let inFlight: Promise<unknown> | null = null;
  try {
    const initial = service.guardSync(sessionId);
    assert.equal(initial.status, 'held');
    if (initial.status !== 'held' || initial.control.holder !== 'background') {
      assert.fail('expected background control');
    }
    const staleRevision = initial.control.revision;

    // The display refresh holds a snapshot computed while the job was working.
    hold = holdRefresh();
    inFlight = refreshBackgroundJobsAsync(jobsDir, 'poll');
    await hold.reached;
    writeJob('feedface', { state: 'stopped', sessionId });

    // The write guard and control action must read the job fresh instead of
    // reusing the in-flight display result, and must not wait for it.
    assert.equal(service.guardSync(sessionId).status, 'clear');
    const writable = await withTimeout(service.assertWritable(sessionId), 1_000, 'assertWritable');
    assert.equal(writable.status, 'clear');
    const rejected = await withTimeout(service.controlAction(sessionId, 'stop', staleRevision), 1_000, 'controlAction');
    assert.deepEqual(rejected, { ok: false, code: 'session_job_state_changed' });
    assert.deepEqual(actions, []);

    hold.release();
    await inFlight;
  } finally {
    hold?.release();
    hold?.reset();
    await inFlight?.catch(() => undefined);
    service.shutdown();
    fs.rmSync(path.join(jobsDir, 'feedface'), { recursive: true, force: true });
  }
});

test('guardSync and controlAction see an external job created while a display refresh is in flight', async () => {
  const sessionId = 'badc0ffe-4444-4444-8444-444444444444';
  await refreshBackgroundJobsAsync(jobsDir, 'poll');
  const actions: Array<{ action: string; shortIds: string[] }> = [];
  const service = new SessionControlService({
    backendFor: () => 'claude-code',
    fileFor: () => path.join(configDir, 'projects', '-tmp-a', `${sessionId}.jsonl`),
    registryState: () => ({ ok: true, rows: new Map() }),
    readPulse: async () => null,
    emitChanged: () => undefined,
    jobAction: async (action, targets) => {
      actions.push({ action, shortIds: targets.map((target) => target.shortId) });
      writeJob('badc0ffe', { state: 'stopped', sessionId });
      return {
        ok: true,
        results: targets.map((target) => ({
          shortId: target.shortId,
          ok: true,
          command: 'stop' as const,
          exitCode: 0,
          durationMs: 1,
        })),
      };
    },
  });
  let hold: ReturnType<typeof holdRefresh> | null = null;
  let inFlight: Promise<unknown> | null = null;
  try {
    assert.equal(service.guardSync(sessionId).status, 'clear');

    // The in-flight display refresh computed an empty first snapshot.
    hold = holdRefresh();
    inFlight = refreshBackgroundJobsAsync(jobsDir, 'poll');
    await hold.reached;
    writeJob('badc0ffe', { state: 'working', sessionId });

    const guard = service.guardSync(sessionId);
    assert.equal(guard.status, 'held');
    if (guard.status !== 'held' || guard.control.holder !== 'background') {
      assert.fail('expected background control');
    }
    const writable = await withTimeout(service.assertWritable(sessionId), 1_000, 'assertWritable');
    assert.equal(writable.status, 'held');
    assert.equal(writable.status === 'held' && writable.control.holder, 'background');

    const stopped = await withTimeout(
      service.controlAction(sessionId, 'stop', guard.control.revision),
      1_000,
      'controlAction',
    );
    assert.equal(stopped.ok, true);
    assert.deepEqual(actions, [{ action: 'stop', shortIds: ['badc0ffe'] }]);

    hold.release();
    await inFlight;
  } finally {
    hold?.release();
    hold?.reset();
    await inFlight?.catch(() => undefined);
    service.shutdown();
    fs.rmSync(path.join(jobsDir, 'badc0ffe'), { recursive: true, force: true });
  }
});
