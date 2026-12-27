import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  __setJobRefreshPublishHookForTests,
  getBackgroundJobsSnapshot,
  readBackgroundJobsForSessionAsync,
  refreshBackgroundJobs,
  refreshBackgroundJobsAsync,
  scanBackgroundJobs,
} from './background-jobs.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-jobs-snapshot-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

function writeJob(jobsDir: string, shortId: string, state: Record<string, unknown>): void {
  const dir = path.join(jobsDir, shortId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state));
}

test('incremental snapshot follows working -> done -> stopped -> deleted', async () => {
  const jobsDir = path.join(root, 'lifecycle');
  const sessionId = 'aaaaaaaa-1111-4111-8111-111111111111';
  writeJob(jobsDir, 'aaaaaaaa', { state: 'working', sessionId });

  const working = await refreshBackgroundJobsAsync(jobsDir, 'poll');
  assert.equal(working.ok, true);
  assert.equal(working.ok && working.jobs[0]?.phase, 'running');
  assert.equal(working.ok && working.jobs[0]?.action, 'stop');

  // Done with active background tasks still owns the session (stop removes it).
  writeJob(jobsDir, 'aaaaaaaa', {
    state: 'done',
    sessionId,
    inFlight: { tasks: 1, queued: 0, kinds: ['local_bash'] },
  });
  const activeDone = await refreshBackgroundJobsAsync(jobsDir, 'poll');
  assert.equal(activeDone.ok && activeDone.jobs[0]?.stateClass, 'done');
  assert.equal(activeDone.ok && activeDone.jobs[0]?.phase, 'running');
  assert.equal(activeDone.ok && activeDone.jobs[0]?.action, 'stop');

  // Drained done offers release.
  writeJob(jobsDir, 'aaaaaaaa', { state: 'done', sessionId });
  const drained = await refreshBackgroundJobsAsync(jobsDir, 'poll');
  assert.equal(drained.ok && drained.jobs[0]?.phase, 'finished');
  assert.equal(drained.ok && drained.jobs[0]?.action, 'release');

  // Stopped remains in the snapshot but owns nothing.
  writeJob(jobsDir, 'aaaaaaaa', { state: 'stopped', sessionId });
  const stopped = await refreshBackgroundJobsAsync(jobsDir, 'poll');
  assert.equal(stopped.ok && stopped.jobs[0]?.stateClass, 'stopped');
  assert.equal(stopped.ok && stopped.jobs[0]?.phase, null);

  // Removing the directory drops it from the incremental cache.
  fs.rmSync(path.join(jobsDir, 'aaaaaaaa'), { recursive: true, force: true });
  const removed = await refreshBackgroundJobsAsync(jobsDir, 'poll');
  assert.equal(removed.ok, true);
  assert.equal(removed.ok && removed.jobs.length, 0);
  assert.deepEqual(getBackgroundJobsSnapshot(), removed);
});

test('targeted fresh reads see an external job created or changed at the guard instant', async () => {
  const jobsDir = path.join(root, 'fresh');
  fs.mkdirSync(jobsDir, { recursive: true });
  const sessionId = 'bbbbbbbb-2222-4222-8222-222222222222';

  // The published display snapshot is empty, but an external CLI has just
  // created the job directory. The synchronous guard read is deterministic by
  // shortId and must observe it, not reuse the stale snapshot.
  await refreshBackgroundJobsAsync(jobsDir, 'poll');
  const empty = refreshBackgroundJobs(sessionId, jobsDir);
  assert.ok(empty.ok);
  assert.equal(empty.jobs.length, 0);
  writeJob(jobsDir, 'bbbbbbbb', { state: 'working', sessionId });
  const seen = refreshBackgroundJobs(sessionId, jobsDir);
  assert.ok(seen.ok);
  assert.equal(seen.jobs[0]?.stateClass, 'working');
  assert.equal(seen.jobs[0]?.phase, 'running');

  // A second job that maps to the same session under a non-trivial shortId is
  // found via the shared snapshot's session mapping; a state change after the
  // snapshot is still read fresh from state.json.
  const otherSession = 'cccccccc-3333-4333-8333-333333333333';
  writeJob(jobsDir, 'deadbeef', { state: 'running', sessionId: otherSession });
  writeJob(jobsDir, 'deadbeef', { state: 'done', sessionId: otherSession });
  const before = await refreshBackgroundJobsAsync(jobsDir, 'poll');
  assert.equal(before.ok, true);
  writeJob(jobsDir, 'deadbeef', { state: 'stopped', sessionId: otherSession });
  const fresh = await readBackgroundJobsForSessionAsync(otherSession, jobsDir);
  assert.ok(fresh.ok);
  const job = fresh.jobs.find((item) => item.shortId === 'deadbeef');
  assert.equal(job?.stateClass, 'stopped');
  assert.equal(job?.phase, null);

  // The reverse direction: the display refresh runs while the state changes;
  // a guard read after that still sees the latest state.
  await refreshBackgroundJobsAsync(jobsDir, 'poll');
  writeJob(jobsDir, 'bbbbbbbb', { state: 'done', sessionId });
  const afterChange = refreshBackgroundJobs(sessionId, jobsDir);
  assert.ok(afterChange.ok);
  assert.equal(afterChange.jobs[0]?.phase, 'finished');
  assert.equal(afterChange.jobs[0]?.action, 'release');
});

test('an in-flight display refresh is not reused by targeted fresh reads', async () => {
  const jobsDir = path.join(root, 'in-flight');
  const sessionId = 'dddddddd-4444-4444-8444-444444444444';
  writeJob(jobsDir, 'dddddddd', { state: 'working', sessionId });
  await refreshBackgroundJobsAsync(jobsDir, 'poll');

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
  try {
    // The display refresh has computed its (old) snapshot but has not published.
    const inFlight = refreshBackgroundJobsAsync(jobsDir, 'poll');
    await reached;
    writeJob(jobsDir, 'dddddddd', { state: 'stopped', sessionId });

    const targetedSync = refreshBackgroundJobs(sessionId, jobsDir);
    assert.ok(targetedSync.ok);
    assert.equal(targetedSync.jobs[0]?.stateClass, 'stopped');
    assert.equal(targetedSync.jobs[0]?.phase, null);
    const targetedAsync = await readBackgroundJobsForSessionAsync(sessionId, jobsDir);
    assert.ok(targetedAsync.ok);
    assert.equal(targetedAsync.jobs[0]?.stateClass, 'stopped');

    // A concurrent display refresh joins the same single-flight promise.
    const joined = refreshBackgroundJobsAsync(jobsDir, 'poll');
    assert.equal(joined, inFlight);
    release();
    const stale = await inFlight;
    assert.ok(stale.ok);
    assert.equal(stale.jobs[0]?.stateClass, 'working');
    await joined;
  } finally {
    __setJobRefreshPublishHookForTests(null);
    release();
  }
});

test('missing jobs root reads as no jobs while directory-level failures fail closed', async () => {
  const sessionId = 'eeeeeeee-5555-4555-8555-555555555555';
  const missing = path.join(root, 'missing-jobs');
  assert.deepEqual(refreshBackgroundJobs(sessionId, missing), { ok: true, jobs: [] });
  assert.deepEqual(await readBackgroundJobsForSessionAsync(sessionId, missing), { ok: true, jobs: [] });
  assert.deepEqual(scanBackgroundJobs(missing), { ok: true, jobs: [] });

  // A file where the jobs directory is expected (ENOTDIR) must not look empty.
  const notDir = path.join(root, 'jobs-is-a-file');
  fs.writeFileSync(notDir, 'x');
  const syncNotDir = refreshBackgroundJobs(sessionId, notDir);
  const asyncNotDir = await readBackgroundJobsForSessionAsync(sessionId, notDir);
  assert.equal(syncNotDir.ok, false);
  assert.equal(asyncNotDir.ok, false);
  assert.deepEqual(scanBackgroundJobs(notDir).ok, false);
});

test('an unreadable jobs directory fails closed for targeted sync and async reads', {
  skip: typeof process.getuid === 'function' && process.getuid() === 0,
}, async () => {
  const sessionId = 'ffffffff-6666-4666-8666-666666666666';
  const locked = path.join(root, 'locked-jobs');
  fs.mkdirSync(locked, { recursive: true });
  fs.chmodSync(locked, 0o000);
  try {
    const syncResult = refreshBackgroundJobs(sessionId, locked);
    const asyncResult = await readBackgroundJobsForSessionAsync(sessionId, locked);
    assert.equal(syncResult.ok, false);
    assert.equal(asyncResult.ok, false);
    assert.equal(syncResult.ok === false && syncResult.reason, 'EACCES');
    assert.equal(asyncResult.ok === false && asyncResult.reason, 'EACCES');
    assert.equal(scanBackgroundJobs(locked).ok, false);
  } finally {
    fs.chmodSync(locked, 0o700);
  }
});
