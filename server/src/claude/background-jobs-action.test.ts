import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  aggregateBackgroundJobs,
  jobSnapshotKey,
  jobsForSession,
  runBackgroundJobAction,
  scanBackgroundJobs,
  type JobSnapshot,
} from './background-jobs.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-bg-action-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

function writeJob(jobsDir: string, shortId: string, state: Record<string, unknown> | string | null): void {
  const dir = path.join(jobsDir, shortId);
  fs.mkdirSync(dir, { recursive: true });
  if (state === null) return;
  fs.writeFileSync(path.join(dir, 'state.json'), typeof state === 'string' ? state : JSON.stringify(state));
}

function makeJobsDir(name: string): string {
  const configDir = path.join(root, name);
  const jobsDir = path.join(configDir, 'jobs');
  fs.mkdirSync(jobsDir, { recursive: true });
  return jobsDir;
}

interface FakeBehavior {
  code?: number;
  stdout?: string;
  stderr?: string;
  /** Filesystem effect on success (rc 0). */
  effect?: 'stop' | 'remove' | 'none';
  /** Ignore the command and wait until the caller's timeout kills the CLI. */
  hang?: boolean;
}

function fakeCli(
  _dir: string,
  jobsDir: string,
  behavior: Record<string, FakeBehavior>,
): { binary: string; logFile: string } {
  const cliDir = path.join(path.dirname(jobsDir), '__cli');
  fs.mkdirSync(cliDir, { recursive: true });
  const script = path.join(cliDir, 'fake-claude.mjs');
  const logFile = path.join(cliDir, 'invocations.jsonl');
  const code = `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
const jobsDir = ${JSON.stringify(jobsDir)};
const behavior = ${JSON.stringify(behavior)};
const logFile = ${JSON.stringify(logFile)};
const [command, shortId] = process.argv.slice(2);
fs.appendFileSync(logFile, JSON.stringify({ command, shortId, configDir: process.env.CLAUDE_CONFIG_DIR, cwd: process.cwd() }) + '\\n');
const rule = behavior[shortId] ?? {};
if (rule.stdout) process.stdout.write(rule.stdout);
if (rule.stderr) process.stderr.write(rule.stderr);
if (rule.hang) {
  setTimeout(() => {}, 10_000);
} else {
const code = rule.code ?? 0;
if (code === 0) {
  const jobDir = path.join(jobsDir, shortId);
  if (command === 'stop' && rule.effect === 'stop') {
    const stateFile = path.join(jobDir, 'state.json');
    if (fs.existsSync(stateFile)) {
      const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      state.state = 'stopped';
      fs.writeFileSync(stateFile, JSON.stringify(state));
    }
  } else if (command === 'rm' && rule.effect === 'remove') {
    fs.rmSync(jobDir, { recursive: true, force: true });
  }
}
process.exit(code);
}
`;
  fs.writeFileSync(script, code);
  fs.chmodSync(script, 0o755);
  return { binary: script, logFile };
}

function readLog(logFile: string): Array<{ command: string; shortId: string; configDir: string; cwd: string }> {
  if (!fs.existsSync(logFile)) return [];
  return fs
    .readFileSync(logFile, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test('scan classifies job states and unreadable entries without touching files', () => {
  const jobsDir = makeJobsDir('scan');
  writeJob(jobsDir, '11111111', { state: 'working', sessionId: 's-working' });
  writeJob(jobsDir, '22222222', { state: 'working', sessionId: 's-blocked', tempo: 'blocked' });
  writeJob(jobsDir, '33333333', { state: 'working', sessionId: 's-needs', needs: ['question'] });
  writeJob(jobsDir, '44444444', { state: 'working', sessionId: 's-ask', needsAsk: 'permission' });
  writeJob(jobsDir, '55555555', { state: 'blocked', sessionId: 's-state-blocked' });
  writeJob(jobsDir, '66666666', { state: 'done', sessionId: 's-done', cwd: '/tmp/project' });
  writeJob(jobsDir, '77777777', { state: 'stopped', sessionId: 's-stopped' });
  writeJob(jobsDir, '88888888', '{broken');
  writeJob(jobsDir, '99999999', null);
  writeJob(jobsDir, 'aaaaaaaa', { state: 'working', resumeSessionId: 's-resume' });
  fs.writeFileSync(path.join(jobsDir, 'pins.json'), '{}');
  fs.mkdirSync(path.join(jobsDir, 'notes'));

  const scan = scanBackgroundJobs(jobsDir);
  assert.equal(scan.ok, true);
  const byId = new Map(scan.jobs.map((job) => [job.shortId, job]));
  assert.equal(byId.get('11111111')?.stateClass, 'working');
  assert.equal(byId.get('11111111')?.phase, 'running');
  assert.equal(byId.get('11111111')?.action, 'stop');
  assert.equal(byId.get('22222222')?.stateClass, 'blocked');
  assert.equal(byId.get('33333333')?.blocked, true);
  assert.equal(byId.get('44444444')?.blocked, true);
  assert.equal(byId.get('55555555')?.phase, 'blocked');
  assert.equal(byId.get('66666666')?.phase, 'finished');
  assert.equal(byId.get('66666666')?.action, 'release');
  assert.equal(byId.get('66666666')?.cwd, '/tmp/project');
  assert.equal(byId.get('77777777')?.phase, null);
  assert.equal(byId.get('77777777')?.action, null);
  assert.equal(byId.get('aaaaaaaa')?.sessionId, 's-resume');
  assert.equal(byId.has('pins'), false);
  assert.equal(byId.has('notes'), false);

  for (const id of ['88888888', '99999999']) {
    const job = byId.get(id);
    assert.equal(job?.stateClass, 'unreadable');
    assert.equal(job?.phase, 'running');
    assert.equal(job?.action, 'stop');
    assert.equal(job?.sessionId, id);
    assert.equal(job?.unreadable, true);
  }
  // Unknown state is unreadable as well.
  writeJob(jobsDir, 'bbbbbbbb', { state: 'mystery', sessionId: 's-mystery' });
  const after = scanBackgroundJobs(jobsDir);
  const mystery = after.ok ? after.jobs.find((job) => job.shortId === 'bbbbbbbb') : undefined;
  assert.equal(mystery?.stateClass, 'unreadable');
  assert.equal(mystery?.sessionId, 's-mystery');
});

test('done jobs with active inFlight work stay running; drained, legacy and malformed ones finish', () => {
  const jobsDir = makeJobsDir('done-active');
  // Observed CLI shape: the turn ended (`done`) while a background bash task
  // still runs (`inFlight.tasks > 0`, fan entry without `doneAt`).
  writeJob(jobsDir, '11111111', {
    state: 'done',
    sessionId: 's-done-active',
    inFlight: { tasks: 1, queued: 0, kinds: ['local_bash'], drainableMonitors: 0 },
    fan: [{ id: 'buihk30oq', kind: 'shell', label: 'sleep 120', startedAt: 1798263939882 }],
  });
  // Drained: inFlight is empty; fan keeps the completed entry with `doneAt`.
  writeJob(jobsDir, '22222222', {
    state: 'done',
    sessionId: 's-done-drained',
    inFlight: { tasks: 0, queued: 0, kinds: [], drainableMonitors: 0 },
    fan: [{ id: 'b5vkczm7p', kind: 'shell', label: 'gh run watch', startedAt: 1, doneAt: 2 }],
  });
  // Pending queued work is not drained yet.
  writeJob(jobsDir, '33333333', {
    state: 'done',
    sessionId: 's-done-queued',
    inFlight: { tasks: 0, queued: 2, kinds: ['local_bash'], drainableMonitors: 0 },
  });
  // Older CLI state without inFlight: no active tasks.
  writeJob(jobsDir, '44444444', { state: 'done', sessionId: 's-done-legacy' });
  // Malformed inFlight fields never throw or invent running work.
  writeJob(jobsDir, '55555555', { state: 'done', sessionId: 's-done-malformed', inFlight: 'bad' });
  writeJob(jobsDir, '66666666', {
    state: 'done',
    sessionId: 's-done-malformed-tasks',
    inFlight: { tasks: '1', queued: 0 },
  });
  writeJob(jobsDir, '77777777', {
    state: 'done',
    sessionId: 's-done-malformed-queued',
    inFlight: { tasks: 0, queued: '2' },
  });
  writeJob(jobsDir, '88888888', { state: 'mystery', sessionId: 's-mystery', inFlight: { tasks: 1 } });
  writeJob(jobsDir, '99999999', { state: 'stopped', sessionId: 's-stopped', inFlight: { tasks: 1 } });

  const scan = scanBackgroundJobs(jobsDir);
  assert.equal(scan.ok, true);
  const byId = new Map(scan.jobs.map((job) => [job.shortId, job]));
  for (const id of ['11111111', '33333333']) {
    const active = byId.get(id);
    assert.equal(active?.stateClass, 'done', id);
    assert.equal(active?.phase, 'running', id);
    assert.equal(active?.action, 'stop', id);
    assert.equal(active?.blocked, false, id);
    assert.equal(active?.unreadable, false, id);
  }
  for (const id of ['22222222', '44444444', '55555555', '66666666', '77777777']) {
    const finished = byId.get(id);
    assert.equal(finished?.stateClass, 'done', id);
    assert.equal(finished?.phase, 'finished', id);
    assert.equal(finished?.action, 'release', id);
  }
  // Unknown and stopped states keep their existing classification.
  assert.equal(byId.get('88888888')?.stateClass, 'unreadable');
  assert.equal(byId.get('88888888')?.phase, 'running');
  assert.equal(byId.get('88888888')?.action, 'stop');
  assert.equal(byId.get('99999999')?.stateClass, 'stopped');
  assert.equal(byId.get('99999999')?.phase, null);
  assert.equal(byId.get('99999999')?.action, null);

  // Snapshot key flips when the last task drains.
  const before = scan.ok ? jobSnapshotKey(scan.jobs) : '';
  writeJob(jobsDir, '11111111', {
    state: 'done',
    sessionId: 's-done-active',
    inFlight: { tasks: 0, queued: 0, kinds: [], drainableMonitors: 0 },
    fan: [{ id: 'buihk30oq', kind: 'shell', label: 'sleep 120', startedAt: 1798263939882, doneAt: 3 }],
  });
  const drained = scanBackgroundJobs(jobsDir);
  assert.ok(drained.ok);
  assert.notEqual(jobSnapshotKey(drained.jobs), before);
  const aggregate = drained.ok ? aggregateBackgroundJobs(jobsForSession(drained.jobs, 's-done-active')) : null;
  assert.equal(aggregate?.phase, 'finished');
  assert.equal(aggregate?.action, 'release');
});

test('aggregation ranks running over blocked over finished and ignores stopped', () => {
  const jobsDir = makeJobsDir('aggregate');
  writeJob(jobsDir, '11111111', { state: 'done', sessionId: 's-aggregate' });
  writeJob(jobsDir, '22222222', { state: 'blocked', sessionId: 's-aggregate' });
  writeJob(jobsDir, '33333333', { state: 'stopped', sessionId: 's-aggregate' });
  let scan = scanBackgroundJobs(jobsDir);
  assert.equal(scan.ok, true);
  const aggregate = scan.ok ? aggregateBackgroundJobs(jobsForSession(scan.jobs, 's-aggregate')) : null;
  assert.equal(aggregate?.phase, 'blocked');
  assert.equal(aggregate?.action, 'stop');
  assert.deepEqual(
    aggregate?.jobs.map((job) => job.shortId),
    ['11111111', '22222222'],
  );

  writeJob(jobsDir, '44444444', { state: 'working', sessionId: 's-aggregate' });
  scan = scanBackgroundJobs(jobsDir);
  const running = scan.ok ? aggregateBackgroundJobs(jobsForSession(scan.jobs, 's-aggregate')) : null;
  assert.equal(running?.phase, 'running');

  // Unreadable job belongs to its synthetic short-id session.
  writeJob(jobsDir, '55555555', null);
  const shortScan = scanBackgroundJobs(jobsDir);
  const unreadable = shortScan.ok ? jobsForSession(shortScan.jobs, '55555555') : [];
  assert.equal(unreadable.length, 1);

  const key = scan.ok ? jobSnapshotKey(scan.jobs) : '';
  writeJob(jobsDir, '44444444', { state: 'blocked', sessionId: 's-aggregate' });
  const changed = scanBackgroundJobs(jobsDir);
  assert.ok(changed.ok);
  assert.notEqual(jobSnapshotKey(changed.jobs), key);
});

test('stop and release succeed through the CLI and rescan the resulting state', async () => {
  const jobsDir = makeJobsDir('success');
  writeJob(jobsDir, '11111111', { state: 'working', sessionId: 's-stop' });
  writeJob(jobsDir, '22222222', { state: 'done', sessionId: 's-release' });
  const { binary, logFile } = fakeCli(root, jobsDir, {
    '11111111': { effect: 'stop' },
    '22222222': { effect: 'remove' },
  });
  const scan = scanBackgroundJobs(jobsDir);
  assert.ok(scan.ok);
  const stopTarget = scan.jobs.find((job) => job.shortId === '11111111')!;
  const releaseTarget = scan.jobs.find((job) => job.shortId === '22222222')!;

  const stop = await runBackgroundJobAction('stop', [stopTarget], { jobsDir, binary });
  assert.equal(stop.ok, true);
  const release = await runBackgroundJobAction('release', [releaseTarget], { jobsDir, binary });
  assert.equal(release.ok, true);

  const log = readLog(logFile);
  assert.deepEqual(
    log.map((entry) => [entry.command, entry.shortId]),
    [
      ['stop', '11111111'],
      ['rm', '22222222'],
    ],
  );
  assert.equal(log[0]!.configDir, path.dirname(jobsDir));
  assert.equal(fs.existsSync(path.join(jobsDir, '22222222')), false);
});

test('release refuses running and stop refuses done before invoking the CLI', async () => {
  const jobsDir = makeJobsDir('guard');
  writeJob(jobsDir, '11111111', { state: 'working', sessionId: 's-running' });
  writeJob(jobsDir, '22222222', { state: 'done', sessionId: 's-done' });
  const { binary, logFile } = fakeCli(root, jobsDir, {});
  const scan = scanBackgroundJobs(jobsDir);
  assert.ok(scan.ok);
  const running = scan.jobs.find((job) => job.shortId === '11111111')!;
  const done = scan.jobs.find((job) => job.shortId === '22222222')!;

  const release = await runBackgroundJobAction('release', [running], { jobsDir, binary });
  assert.equal(release.ok, false);
  assert.equal(release.code, 'session_background_action_failed');
  const stop = await runBackgroundJobAction('stop', [done], { jobsDir, binary });
  assert.equal(stop.ok, false);
  assert.equal(stop.results[0]?.ok, false);
  assert.deepEqual(readLog(logFile), []);
});

test('stop accepts a done job with active tasks via rm and release refuses it before invoking the CLI', async () => {
  const jobsDir = makeJobsDir('done-active-action');
  writeJob(jobsDir, '11111111', {
    state: 'done',
    sessionId: 's-active',
    inFlight: { tasks: 1, queued: 0, kinds: ['local_bash'] },
  });
  // The real CLI `stop` on a done job kills the daemon, writes adopt.json and
  // leaves state.json / the job directory in place; `rm` is the native command
  // that removes an already-exited session (and its background shells).
  const { binary, logFile } = fakeCli(root, jobsDir, { '11111111': { effect: 'remove' } });
  const scan = scanBackgroundJobs(jobsDir);
  assert.ok(scan.ok);
  const target = scan.jobs.find((job) => job.shortId === '11111111');
  assert.ok(target);
  assert.equal(target.stateClass, 'done');
  assert.equal(target.phase, 'running');

  const release = await runBackgroundJobAction('release', [target], { jobsDir, binary });
  assert.equal(release.ok, false);
  assert.equal(release.code, 'session_background_action_failed');
  assert.equal(release.results[0]?.ok, false);
  assert.deepEqual(readLog(logFile), []);

  const stop = await runBackgroundJobAction('stop', [target], { jobsDir, binary });
  assert.equal(stop.ok, true);
  assert.deepEqual(
    readLog(logFile).map((entry) => [entry.command, entry.shortId]),
    [['rm', '11111111']],
  );
  const after = scanBackgroundJobs(jobsDir);
  assert.ok(after.ok);
  assert.equal(
    after.jobs.find((job) => job.shortId === '11111111'),
    undefined,
  );
});

test('stop on a done job whose rm leaves the job directory is reported as failed and retryable', async () => {
  const jobsDir = makeJobsDir('done-active-noeffect');
  writeJob(jobsDir, '11111111', {
    state: 'done',
    sessionId: 's-active-noeffect',
    inFlight: { tasks: 1, queued: 0, kinds: ['local_bash'] },
  });
  const { binary, logFile } = fakeCli(root, jobsDir, { '11111111': { effect: 'none' } });
  const scan = scanBackgroundJobs(jobsDir);
  assert.ok(scan.ok);
  const target = scan.jobs.find((job) => job.shortId === '11111111');
  assert.ok(target);

  const result = await runBackgroundJobAction('stop', [target], { jobsDir, binary });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'session_background_action_failed');
  assert.equal(result.results[0]?.ok, false);
  assert.deepEqual(
    readLog(logFile).map((entry) => [entry.command, entry.shortId]),
    [['rm', '11111111']],
  );
  // The job stays a running/stop target, so a later retry is still possible.
  const retryScan = scanBackgroundJobs(jobsDir);
  assert.ok(retryScan.ok);
  const retryTarget = retryScan.jobs.find((job) => job.shortId === '11111111');
  assert.equal(retryTarget?.phase, 'running');
  assert.equal(retryTarget?.action, 'stop');
});

test('stop on a done job maps rm exit failures and dirty worktrees to stable codes', async () => {
  const jobsDir = makeJobsDir('done-active-failures');
  const activeDone = (sessionId: string) => ({
    state: 'done',
    sessionId,
    inFlight: { tasks: 1, queued: 0, kinds: ['local_bash'] },
  });
  writeJob(jobsDir, '11111111', activeDone('s-dirty-out'));
  writeJob(jobsDir, '22222222', activeDone('s-dirty-err'));
  writeJob(jobsDir, '33333333', activeDone('s-nonzero'));
  writeJob(jobsDir, '44444444', activeDone('s-clean-fail'));
  const { binary, logFile } = fakeCli(root, jobsDir, {
    '11111111': { code: 1, stdout: 'branch kept due to uncommitted changes\n' },
    '22222222': { code: 1, stderr: 'fatal: kept worktree\n' },
    '33333333': { code: 2, stderr: 'boom' },
    '44444444': { code: 1, stdout: 'boom' },
  });
  const scan = scanBackgroundJobs(jobsDir);
  assert.ok(scan.ok);
  const target = (id: string) => {
    const job = scan.jobs.find((entry) => entry.shortId === id);
    assert.ok(job, id);
    return job;
  };

  const dirtyOut = await runBackgroundJobAction('stop', [target('11111111')], { jobsDir, binary });
  assert.equal(dirtyOut.ok, false);
  assert.equal(dirtyOut.code, 'session_background_dirty');
  assert.equal(dirtyOut.results[0]?.code, 'session_background_dirty');

  const dirtyErr = await runBackgroundJobAction('stop', [target('22222222')], { jobsDir, binary });
  assert.equal(dirtyErr.code, 'session_background_dirty');

  const nonzero = await runBackgroundJobAction('stop', [target('33333333')], { jobsDir, binary });
  assert.equal(nonzero.ok, false);
  assert.equal(nonzero.code, 'session_background_action_failed');

  // Dirty beats other failures in a mixed batch.
  const mixed = await runBackgroundJobAction('stop', [target('44444444'), target('22222222')], { jobsDir, binary });
  assert.equal(mixed.ok, false);
  assert.equal(mixed.code, 'session_background_dirty');
  assert.deepEqual(
    mixed.results.map((result) => [result.shortId, result.ok, result.code]),
    [
      ['44444444', false, 'session_background_action_failed'],
      ['22222222', false, 'session_background_dirty'],
    ],
  );
  // None of the failed targets were removed.
  const after = scanBackgroundJobs(jobsDir);
  assert.ok(after.ok);
  assert.equal(after.jobs.length, 4);
  assert.equal(readLog(logFile).length, 5);
  assert.equal(
    readLog(logFile).every((entry) => entry.command === 'rm'),
    true,
  );
});

test('stop applies rm only to done+active targets and stop to working targets', async () => {
  const jobsDir = makeJobsDir('mixed-targets');
  writeJob(jobsDir, '11111111', { state: 'working', sessionId: 's-mixed' });
  writeJob(jobsDir, '22222222', {
    state: 'done',
    sessionId: 's-mixed',
    inFlight: { tasks: 1, queued: 0, kinds: ['local_bash'] },
  });
  const { binary, logFile } = fakeCli(root, jobsDir, {
    '11111111': { effect: 'stop' },
    '22222222': { effect: 'remove' },
  });
  const scan = scanBackgroundJobs(jobsDir);
  assert.ok(scan.ok);
  const result = await runBackgroundJobAction('stop', scan.jobs, { jobsDir, binary });
  assert.equal(result.ok, true);
  assert.deepEqual(
    readLog(logFile).map((entry) => [entry.command, entry.shortId]),
    [
      ['stop', '11111111'],
      ['rm', '22222222'],
    ],
  );
  const after = scanBackgroundJobs(jobsDir);
  assert.ok(after.ok);
  assert.equal(after.jobs.find((job) => job.shortId === '11111111')?.stateClass, 'stopped');
  assert.equal(
    after.jobs.find((job) => job.shortId === '22222222'),
    undefined,
  );
});

test('dirty release output maps to session_background_dirty and beats other failures', async () => {
  const jobsDir = makeJobsDir('dirty');
  writeJob(jobsDir, '11111111', { state: 'done', sessionId: 's-dirty' });
  writeJob(jobsDir, '22222222', { state: 'done', sessionId: 's-dirty-too' });
  writeJob(jobsDir, '33333333', { state: 'done', sessionId: 's-clean-fail' });
  const { binary, logFile } = fakeCli(root, jobsDir, {
    '11111111': { code: 1, stdout: 'branch kept due to uncommitted changes\n' },
    '22222222': { code: 1, stderr: 'fatal: kept worktree\n' },
    '33333333': { code: 1, stdout: 'boom' },
  });
  const scan = scanBackgroundJobs(jobsDir);
  assert.ok(scan.ok);
  const target = (id: string) => scan.jobs.find((job) => job.shortId === id)!;

  const stdoutDirty = await runBackgroundJobAction('release', [target('11111111')], { jobsDir, binary });
  assert.equal(stdoutDirty.ok, false);
  assert.equal(stdoutDirty.code, 'session_background_dirty');
  assert.equal(stdoutDirty.results[0]?.code, 'session_background_dirty');

  const stderrDirty = await runBackgroundJobAction('release', [target('22222222')], { jobsDir, binary });
  assert.equal(stderrDirty.code, 'session_background_dirty');

  const mixed = await runBackgroundJobAction('release', [target('33333333'), target('11111111')], { jobsDir, binary });
  assert.equal(mixed.ok, false);
  assert.equal(mixed.code, 'session_background_dirty');
  assert.deepEqual(
    mixed.results.map((result) => [result.shortId, result.ok, result.code]),
    [
      ['33333333', false, 'session_background_action_failed'],
      ['11111111', false, 'session_background_dirty'],
    ],
  );
  assert.equal(readLog(logFile).length, 4);
});

test('rc 0 with an unchanged state is a failed action; a missing cwd falls back to home', async () => {
  const jobsDir = makeJobsDir('noeffect');
  writeJob(jobsDir, '11111111', { state: 'working', sessionId: 's-noeffect', cwd: path.join(root, 'missing-dir') });
  writeJob(jobsDir, '22222222', { state: 'working', sessionId: 's-noeffect' });
  const { binary, logFile } = fakeCli(root, jobsDir, {
    '11111111': { effect: 'stop' },
    '22222222': { effect: 'none' },
  });
  const scan = scanBackgroundJobs(jobsDir);
  assert.ok(scan.ok);
  const missingCwd = scan.jobs.find((job) => job.shortId === '11111111')!;
  const noEffect = scan.jobs.find((job) => job.shortId === '22222222')!;

  const missing = await runBackgroundJobAction('stop', [missingCwd], { jobsDir, binary });
  assert.equal(missing.ok, true);
  const log = readLog(logFile);
  assert.equal(log.length, 1);
  assert.equal(log[0]?.cwd, os.homedir());

  const unchanged = await runBackgroundJobAction('stop', [noEffect], { jobsDir, binary });
  assert.equal(unchanged.ok, false);
  assert.equal(unchanged.results[0]?.ok, false);
  assert.equal(readLog(logFile).length, 2);
});

test('partial success reports per-job results and aggregates failure', async () => {
  const jobsDir = makeJobsDir('partial');
  writeJob(jobsDir, '11111111', { state: 'working', sessionId: 's-partial' });
  writeJob(jobsDir, '22222222', { state: 'working', sessionId: 's-partial' });
  const { binary, logFile } = fakeCli(root, jobsDir, {
    '11111111': { effect: 'stop' },
    '22222222': { code: 2, stderr: 'refused' },
  });
  const scan = scanBackgroundJobs(jobsDir);
  assert.ok(scan.ok);
  const targets: JobSnapshot[] = scan.jobs;
  const result = await runBackgroundJobAction('stop', targets, { jobsDir, binary });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'session_background_action_failed');
  assert.deepEqual(
    result.results.map((entry) => [entry.shortId, entry.ok]),
    [
      ['11111111', true],
      ['22222222', false],
    ],
  );
  assert.equal(readLog(logFile).length, 2);
  const after = scanBackgroundJobs(jobsDir);
  assert.ok(after.ok);
  assert.equal(after.jobs.find((job) => job.shortId === '11111111')?.stateClass, 'stopped');
});

test('invalid short ids are rejected without invoking the CLI', async () => {
  const jobsDir = makeJobsDir('invalid');
  const { binary, logFile } = fakeCli(root, jobsDir, {});
  const result = await runBackgroundJobAction(
    'stop',
    [
      {
        shortId: '../escape',
        sessionId: 's',
        stateClass: 'working',
        phase: 'running',
        action: 'stop',
        blocked: false,
        unreadable: false,
      },
    ],
    { jobsDir, binary },
  );
  assert.equal(result.ok, false);
  assert.deepEqual(readLog(logFile), []);
  const rejected = result.results[0]!;
  assert.equal(rejected.code, 'session_background_action_failed');
  assert.equal(rejected.command, undefined);
  assert.equal(rejected.exitCode, undefined);
  assert.equal(rejected.durationMs, undefined);
});

test('action results report the executed command, exit code and duration without CLI output text', async () => {
  const jobsDir = makeJobsDir('result-fields');
  writeJob(jobsDir, '11111111', { state: 'working', sessionId: 's-stop' });
  writeJob(jobsDir, '22222222', { state: 'done', sessionId: 's-release' });
  writeJob(jobsDir, '33333333', {
    state: 'done',
    sessionId: 's-done-active',
    inFlight: { tasks: 1, queued: 0, kinds: ['local_bash'] },
  });
  writeJob(jobsDir, '44444444', { state: 'done', sessionId: 's-dirty' });
  writeJob(jobsDir, '55555555', { state: 'done', sessionId: 's-nonzero' });
  writeJob(jobsDir, '66666666', { state: 'done', sessionId: 's-noeffect' });
  writeJob(jobsDir, '77777777', { state: 'done', sessionId: 's-timeout' });
  writeJob(jobsDir, '88888888', {
    state: 'working',
    sessionId: 's-missing-cwd',
    cwd: path.join(root, 'missing-action-dir'),
  });
  const { binary } = fakeCli(root, jobsDir, {
    '11111111': { effect: 'stop' },
    '22222222': { effect: 'remove' },
    '33333333': { effect: 'remove' },
    '44444444': { code: 1, stdout: 'branch kept due to uncommitted changes\n', stderr: 'SECRET_STDERR_TEXT' },
    '55555555': { code: 3, stderr: 'SECRET_STDERR_TEXT' },
    '66666666': { effect: 'none' },
    '77777777': { hang: true },
  });
  const scan = scanBackgroundJobs(jobsDir);
  assert.ok(scan.ok);
  const target = (id: string) => {
    const found = scan.jobs.find((entry) => entry.shortId === id);
    assert.ok(found, id);
    return found;
  };
  const durationOf = (result: { durationMs?: number }): number => {
    assert.equal(typeof result.durationMs, 'number');
    assert.ok(Number.isFinite(result.durationMs) && result.durationMs! >= 0);
    return result.durationMs!;
  };

  const stop = await runBackgroundJobAction('stop', [target('11111111')], { jobsDir, binary });
  assert.equal(stop.ok, true);
  assert.equal(stop.results[0]?.command, 'stop');
  assert.equal(stop.results[0]?.exitCode, 0);
  durationOf(stop.results[0]!);

  const release = await runBackgroundJobAction('release', [target('22222222')], { jobsDir, binary });
  assert.equal(release.ok, true);
  assert.equal(release.results[0]?.command, 'rm');
  assert.equal(release.results[0]?.exitCode, 0);
  durationOf(release.results[0]!);

  const doneActive = await runBackgroundJobAction('stop', [target('33333333')], { jobsDir, binary });
  assert.equal(doneActive.ok, true);
  assert.equal(doneActive.results[0]?.command, 'rm');
  assert.equal(doneActive.results[0]?.exitCode, 0);

  const dirty = await runBackgroundJobAction('release', [target('44444444')], { jobsDir, binary });
  assert.equal(dirty.ok, false);
  assert.equal(dirty.code, 'session_background_dirty');
  assert.equal(dirty.results[0]?.code, 'session_background_dirty');
  assert.equal(dirty.results[0]?.command, 'rm');
  assert.equal(dirty.results[0]?.exitCode, 1);
  durationOf(dirty.results[0]!);

  const nonzero = await runBackgroundJobAction('release', [target('55555555')], { jobsDir, binary });
  assert.equal(nonzero.code, 'session_background_action_failed');
  assert.equal(nonzero.results[0]?.command, 'rm');
  assert.equal(nonzero.results[0]?.exitCode, 3);
  durationOf(nonzero.results[0]!);

  const noEffect = await runBackgroundJobAction('release', [target('66666666')], { jobsDir, binary });
  assert.equal(noEffect.ok, false);
  assert.equal(noEffect.results[0]?.code, 'session_background_action_failed');
  assert.equal(noEffect.results[0]?.command, 'rm');
  assert.equal(noEffect.results[0]?.exitCode, 0);
  durationOf(noEffect.results[0]!);

  // Timed-out CLI: the command ran but reported no exit code.
  const timedOut = await runBackgroundJobAction('release', [target('77777777')], {
    jobsDir,
    binary,
    timeoutMs: 120,
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.results[0]?.code, 'session_background_action_failed');
  assert.equal(timedOut.results[0]?.command, 'rm');
  assert.equal(timedOut.results[0]?.exitCode, null);
  durationOf(timedOut.results[0]!);

  // Missing cwd falls back to home and still runs the CLI.
  const missingCwd = await runBackgroundJobAction('stop', [target('88888888')], { jobsDir, binary });
  assert.equal(missingCwd.ok, false);
  assert.equal(missingCwd.results[0]?.command, 'stop');
  assert.equal(missingCwd.results[0]?.exitCode, 0);
  durationOf(missingCwd.results[0]!);

  // A target refused before the CLI runs carries no command facts.
  const refused = await runBackgroundJobAction('release', [target('11111111')], { jobsDir, binary });
  assert.equal(refused.ok, false);
  assert.equal(refused.results[0]?.code, 'session_background_action_failed');
  assert.equal(refused.results[0]?.command, undefined);
  assert.equal(refused.results[0]?.exitCode, undefined);
  assert.equal(refused.results[0]?.durationMs, undefined);

  // Results feed structured logs; CLI stdout/stderr text must never ride along.
  const serialized = JSON.stringify([dirty, nonzero, timedOut]);
  assert.equal(serialized.includes('uncommitted'), false);
  assert.equal(serialized.includes('SECRET_STDERR_TEXT'), false);
  assert.equal(serialized.includes('stdout'), false);
  assert.equal(serialized.includes('stderr'), false);
});
