import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { SessionControl } from '@hermit/protocol';
import { SessionControlService, type SessionControlDeps } from './session-control.js';
import {
  runBackgroundJobAction,
  scanBackgroundJobs,
  type BackgroundActionFailure,
  type BackgroundJobAction,
  type BackgroundJobScan,
  type JobSnapshot,
} from '../claude/background-jobs.js';
import { Logger } from '../logging/logger.js';
import type { ExternalSession } from '../claude/session-registry.js';
import type { SessionPulse } from './turn-pulse.js';
import type {
  ControlForkPlanInput,
  ControlForkPlanResult,
  ControlForkVerifyInput,
  ControlForkVerifyResult,
} from './control-fork.js';
import { hashRawFull, readForkRows, summarizeForkContent } from '../claude/fork-content.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-session-control-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function job(overrides: Partial<JobSnapshot> = {}): JobSnapshot {
  return {
    shortId: 'aaaaaaaa',
    sessionId: 'sess-bg',
    stateClass: 'working',
    phase: 'running',
    action: 'stop',
    blocked: false,
    unreadable: false,
    ...overrides,
  };
}

function externalRow(overrides: Partial<ExternalSession> = {}): ExternalSession {
  return {
    sessionId: 'sess-ext',
    cwd: '/tmp/project',
    pid: 1234,
    status: 'idle',
    entrypoint: 'cli',
    source: 'terminal',
    busy: false,
    held: false,
    waitingFor: null,
    alive: true,
    startedAt: 1_000,
    updatedAt: 1_000,
    statusUpdatedAt: 1_000,
    hasTty: true,
    interactiveByTty: false,
    kind: null,
    jobId: null,
    ...overrides,
  };
}

interface Harness {
  service: SessionControlService;
  changed: string[];
  appeared: string[];
  calls: ControlForkPlanInput[];
  setJobs(jobs: JobSnapshot[] | null): void;
  setRows(rows: ExternalSession[]): void;
  setRegistryOk(ok: boolean): void;
  setBackend(backend: 'claude-code' | 'codex'): void;
  setPlan(fn: (input: ControlForkPlanInput) => Promise<ControlForkPlanResult> | ControlForkPlanResult): void;
}

function harness(overrides: Partial<SessionControlDeps> = {}): Harness {
  let jobs: JobSnapshot[] | null = [];
  let rows: ExternalSession[] = [];
  let registryOk = true;
  let backend: 'claude-code' | 'codex' = 'claude-code';
  let planFn: (input: ControlForkPlanInput) => Promise<ControlForkPlanResult> | ControlForkPlanResult = () => ({
    status: 'ok',
    mode: 'none',
    reason: 'no_completed_turn',
  });
  const changed: string[] = [];
  const appeared: string[] = [];
  const calls: ControlForkPlanInput[] = [];
  const file = path.join(tmp, 'transcript.jsonl');
  const instance = new SessionControlService({
    backendFor: () => backend,
    fileFor: () => file,
    scanJobs: (): BackgroundJobScan => (jobs ? { ok: true, jobs } : { ok: false, reason: 'unreadable' }),
    registryState: () =>
      registryOk
        ? { ok: true, rows: new Map(rows.map((row) => [row.sessionId, row])) }
        : { ok: false, rows: new Map(), reason: 'registry unavailable' },
    readPulse: async (): Promise<SessionPulse | null> => pulse(),
    statFile: () => ({ mtimeMs: 1, size: 10 }),
    forkPlan: async (input) => {
      calls.push(input);
      return planFn(input);
    },
    forkDebounceMs: 5,
    tailPollMs: 20,
    ...overrides,
    emitChanged: (ids) => {
      changed.push(...ids);
      overrides.emitChanged?.(ids);
    },
    onControlAppeared: (id) => {
      appeared.push(id);
      overrides.onControlAppeared?.(id);
    },
  });
  return {
    service: instance,
    changed,
    appeared,
    calls,
    setJobs: (value) => {
      jobs = value;
    },
    setRows: (value) => {
      rows = value;
    },
    setRegistryOk: (value) => {
      registryOk = value;
    },
    setBackend: (value) => {
      backend = value;
    },
    setPlan: (fn) => {
      planFn = fn;
    },
  };
}

function pulse(overrides: Partial<SessionPulse> = {}): SessionPulse {
  return {
    messageCount: 0,
    interrupted: false,
    turnHadContent: false,
    lastActivityAt: null,
    lastTurnEnd: null,
    turnEnded: true,
    liveTasks: [],
    ...overrides,
  };
}

type LogLine = {
  ts: string;
  level: string;
  msg: string;
  bindings: Record<string, unknown>;
  data?: Record<string, unknown>;
};

function captureLogger(name: string): { log: Logger; lines: () => Promise<LogLine[]>; file: string } {
  const file = path.join(tmp, `${name}.jsonl`);
  const log = new Logger({ file, level: 'info', scope: 'state' });
  return {
    log,
    file,
    lines: async () => {
      await log.flush();
      if (!fs.existsSync(file)) return [];
      return fs
        .readFileSync(file, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as LogLine);
    },
  };
}

interface ActionCliRule {
  code?: number;
  stdout?: string;
  stderr?: string;
  effect?: 'stop' | 'remove' | 'none';
}

function actionCli(jobsDir: string, behavior: Record<string, ActionCliRule>): string {
  const cliDir = path.join(path.dirname(jobsDir), '__cli');
  fs.mkdirSync(cliDir, { recursive: true });
  const script = path.join(cliDir, 'fake-claude.mjs');
  const body = `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
const jobsDir = ${JSON.stringify(jobsDir)};
const behavior = ${JSON.stringify(behavior)};
const [command, shortId] = process.argv.slice(2);
const rule = behavior[shortId] ?? {};
if (rule.stdout) process.stdout.write(rule.stdout);
if (rule.stderr) process.stderr.write(rule.stderr);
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
`;
  fs.writeFileSync(script, body);
  fs.chmodSync(script, 0o755);
  return script;
}

function writeJobState(jobsDir: string, shortId: string, state: Record<string, unknown>): void {
  const dir = path.join(jobsDir, shortId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state));
}

function activeDoneJob(sessionId = 'sess-bg'): Record<string, unknown> {
  return { state: 'done', sessionId, inFlight: { tasks: 1, queued: 0, kinds: ['local_bash'] } };
}

function lastCompletedPlan(input: ControlForkPlanInput, suffix = 'a1'): ControlForkPlanResult {
  return {
    status: 'ok',
    mode: 'last-completed-turn',
    targetTurnId: 'turn-1',
    targetSegmentId: 'turn-1#0',
    snapshotKey: `${input.file}:${suffix}`,
    cutRowUuid: 'a1',
    cutRowLine: 1,
    cutRowEndOffset: 20,
    prefixDigest: `raw-${suffix}`,
    prefixContentDigest: `content-${suffix}`,
    prefixRowCount: 2,
  };
}

test('background jobs publish control, stop/release gate expectedRevision, and broadcasts are deduplicated', async () => {
  const h = harness();
  h.setJobs([job()]);

  const guard = await h.service.refreshOccupancy('sess-bg');
  assert.equal(guard.status, 'held');
  const control = h.service.current('sess-bg');
  assert.equal(control?.holder, 'background');
  if (control?.holder === 'background') {
    assert.equal(control.phase, 'running');
    assert.equal(control.action, 'stop');
  }
  assert.deepEqual(h.appeared, ['sess-bg']);
  assert.deepEqual(h.changed, ['sess-bg']);

  // Re-reading the same facts must not broadcast again.
  await h.service.refreshOccupancy('sess-bg');
  assert.deepEqual(h.changed, ['sess-bg']);

  const stale = await h.service.controlAction('sess-bg', 'stop', 'stale');
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'session_job_state_changed');
  const wrongAction = await h.service.controlAction('sess-bg', 'release', control!.revision);
  assert.equal(wrongAction.ok, false);
  assert.equal(wrongAction.code, 'session_job_state_changed');
});

test('controlAction runs the CLI action, rechecks state, and returns the updated control', async () => {
  let currentJobs = [job()];
  const actions: Array<{ action: BackgroundJobAction; targets: string[] }> = [];
  const h = harness({
    scanJobs: () => ({ ok: true, jobs: currentJobs }),
    jobAction: async (action, targets) => {
      actions.push({ action, targets: targets.map((target) => target.shortId) });
      currentJobs = [job({ stateClass: 'stopped', phase: null, action: null })];
      return { ok: true, results: targets.map((target) => ({ shortId: target.shortId, ok: true })) };
    },
  });
  const guard = await h.service.refreshOccupancy('sess-bg');
  assert.equal(guard.status, 'held');
  const before = h.service.current('sess-bg')!;
  const result = await h.service.controlAction('sess-bg', 'stop', before.revision);
  assert.equal(result.ok, true);
  assert.deepEqual(actions, [{ action: 'stop', targets: ['aaaaaaaa'] }]);
  assert.equal(result.ok && result.control, null);
  assert.equal(h.service.current('sess-bg'), null);
});

test('controlAction reports dirty and failed job actions without losing stable codes', async () => {
  for (const failure of ['session_background_dirty', 'session_background_action_failed'] as BackgroundActionFailure[]) {
    const h = harness({
      scanJobs: () => ({ ok: true, jobs: [job({ stateClass: 'done', phase: 'finished', action: 'release' })] }),
      jobAction: async (_action, targets) => ({
        ok: false,
        code: failure,
        results: targets.map((target) => ({ shortId: target.shortId, ok: false, code: failure })),
      }),
    });
    await h.service.refreshOccupancy('sess-bg');
    const control = h.service.current('sess-bg')!;
    const result = await h.service.controlAction('sess-bg', 'release', control.revision);
    assert.deepEqual(result, { ok: false, code: failure });
  }
});

test('done job with active background tasks stays running until tasks drain, then offers release', async () => {
  const active = job({ stateClass: 'done', phase: 'running', action: 'stop' });
  const finished = job({ stateClass: 'done', phase: 'finished', action: 'release' });
  let jobs = [active];
  const h = harness({ scanJobs: () => ({ ok: true, jobs }) });

  const held = await h.service.refreshOccupancy('sess-bg');
  assert.equal(held.status, 'held');
  const running = h.service.current('sess-bg');
  assert.ok(running);
  assert.equal(running.holder, 'background');
  if (running.holder === 'background') {
    assert.equal(running.phase, 'running');
    assert.equal(running.action, 'stop');
  }
  assert.match(running.revision, /^background:running:stop:/);
  assert.deepEqual(h.changed, ['sess-bg']);

  // Re-reading the same facts must not broadcast again.
  await h.service.refreshOccupancy('sess-bg');
  assert.deepEqual(h.changed, ['sess-bg']);

  // Tasks drain: the job is still done, so control flips to finished/release.
  const changesBeforeDrain = h.changed.length;
  jobs = [finished];
  await h.service.onJobsSnapshot({ ok: true, jobs });
  const after = h.service.current('sess-bg');
  assert.ok(after);
  assert.equal(after.holder, 'background');
  if (after.holder === 'background') {
    assert.equal(after.phase, 'finished');
    assert.equal(after.action, 'release');
  }
  assert.match(after.revision, /^background:finished:release:/);
  assert.notEqual(after.revision, running.revision);
  assert.ok(h.changed.length > changesBeforeDrain);
  assert.equal(
    h.changed.every((id) => id === 'sess-bg'),
    true,
  );
});

test('controlAction stops a done job with active tasks by removing it and refuses release', async () => {
  const active = job({ stateClass: 'done', phase: 'running', action: 'stop' });
  let currentJobs = [active];
  const actions: Array<{ action: BackgroundJobAction; targets: string[] }> = [];
  const h = harness({
    scanJobs: () => ({ ok: true, jobs: currentJobs }),
    jobAction: async (action, targets) => {
      actions.push({ action, targets: targets.map((target) => target.shortId) });
      // The CLI `rm` removes the done job directory; the session is free.
      currentJobs = [];
      return { ok: true, results: targets.map((target) => ({ shortId: target.shortId, ok: true })) };
    },
  });
  await h.service.refreshOccupancy('sess-bg');
  const running = h.service.current('sess-bg');
  assert.ok(running);

  const refused = await h.service.controlAction('sess-bg', 'release', running.revision);
  assert.equal(refused.ok, false);
  assert.equal(!refused.ok && refused.code, 'session_job_state_changed');
  assert.deepEqual(actions, []);

  const stopped = await h.service.controlAction('sess-bg', 'stop', running.revision);
  assert.equal(stopped.ok, true);
  assert.deepEqual(actions, [{ action: 'stop', targets: ['aaaaaaaa'] }]);
  assert.equal(stopped.ok && stopped.control, null);
  assert.equal(h.service.current('sess-bg'), null);
  assert.equal(h.service.guardSync('sess-bg').status, 'clear');
});

test('controlAction keeps a done+active job retryable after a dirty or failed stop', async () => {
  for (const failure of ['session_background_dirty', 'session_background_action_failed'] as BackgroundActionFailure[]) {
    const active = job({ stateClass: 'done', phase: 'running', action: 'stop' });
    let currentJobs = [active];
    let attempts = 0;
    const actions: Array<{ action: BackgroundJobAction; targets: string[] }> = [];
    const h = harness({
      scanJobs: () => ({ ok: true, jobs: currentJobs }),
      jobAction: async (action, targets) => {
        actions.push({ action, targets: targets.map((target) => target.shortId) });
        attempts += 1;
        if (attempts === 1) {
          return {
            ok: false,
            code: failure,
            results: targets.map((target) => ({ shortId: target.shortId, ok: false, code: failure })),
          };
        }
        currentJobs = [];
        return { ok: true, results: targets.map((target) => ({ shortId: target.shortId, ok: true })) };
      },
    });
    await h.service.refreshOccupancy('sess-bg');
    const before = h.service.current('sess-bg');
    assert.ok(before);
    const failed = await h.service.controlAction('sess-bg', 'stop', before.revision);
    assert.deepEqual(failed, { ok: false, code: failure }, failure);
    // The fact is unchanged, so the published control and revision stay valid.
    const stillHeld = h.service.current('sess-bg');
    assert.equal(stillHeld?.holder, 'background');
    assert.equal(stillHeld?.revision, before.revision);
    assert.equal(h.service.guardSync('sess-bg').status, 'held');

    const retried = await h.service.controlAction('sess-bg', 'stop', before.revision);
    assert.equal(retried.ok, true, failure);
    assert.equal(retried.ok && retried.control, null);
    assert.equal(h.service.current('sess-bg'), null);
    assert.deepEqual(
      actions,
      [
        { action: 'stop', targets: ['aaaaaaaa'] },
        { action: 'stop', targets: ['aaaaaaaa'] },
      ],
      failure,
    );
  }
});

test('controlAction refuses stop on a done job without active tasks', async () => {
  const actions: Array<{ action: BackgroundJobAction; targets: string[] }> = [];
  const h = harness({
    scanJobs: () => ({ ok: true, jobs: [job({ stateClass: 'done', phase: 'finished', action: 'release' })] }),
    jobAction: async (action, targets) => {
      actions.push({ action, targets: targets.map((target) => target.shortId) });
      return { ok: true, results: targets.map((target) => ({ shortId: target.shortId, ok: true })) };
    },
  });
  await h.service.refreshOccupancy('sess-bg');
  const control = h.service.current('sess-bg');
  assert.ok(control);
  assert.equal(control.holder === 'background' && control.action, 'release');
  const result = await h.service.controlAction('sess-bg', 'stop', control.revision);
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.code, 'session_job_state_changed');
  assert.deepEqual(actions, []);
});

test('guard degradation logs minimal bindings once per throttle window', async () => {
  const capture = captureLogger('control-guard-degraded');
  const h = harness({
    log: capture.log,
    backendFor: () => null,
  });
  assert.equal(h.service.guardSync('sess-unknown').status, 'unknown');
  assert.equal(h.service.guardSync('sess-unknown').status, 'unknown');
  const lines = (await capture.lines()).filter((line) => line.msg === 'occupancy_guard_degraded');
  assert.equal(lines.length, 1);
  const [line] = lines;
  assert.equal(line?.level, 'warn');
  assert.equal(line?.bindings.sessionId, 'sess-unknown');
  assert.equal(line?.data?.backend, 'unknown');
  assert.equal(line?.data?.outcome, 'unknown');
  assert.equal(line?.data?.reason, 'backend unknown');
  assert.equal(line?.data?.source, 'fail-closed');
});

test('controlAction logs a successful CLI stop with actor, command facts and no CLI output text', async () => {
  const jobsDir = path.join(tmp, 'log-success', 'jobs');
  writeJobState(jobsDir, 'aaaaaaaa', activeDoneJob());
  const binary = actionCli(jobsDir, {
    aaaaaaaa: { effect: 'remove', stdout: 'removed aaaaaaaa\n', stderr: 'CLI_STDERR_SECRET' },
  });
  const capture = captureLogger('control-log-success');
  let jobs: BackgroundJobScan = scanBackgroundJobs(jobsDir);
  const h = harness({
    log: capture.log,
    scanJobs: () => jobs,
    jobAction: async (action, targets) => {
      const result = await runBackgroundJobAction(action, targets, { jobsDir, binary });
      jobs = scanBackgroundJobs(jobsDir);
      return result;
    },
  });
  await h.service.refreshOccupancy('sess-bg');
  const control = h.service.current('sess-bg')!;
  const result = await h.service.controlAction('sess-bg', 'stop', control.revision, {
    deviceId: 'device-1',
    clientId: 'client_abc-123',
  });
  assert.equal(result.ok, true);
  const lines = (await capture.lines()).filter((line) => line.msg === 'session_control_action');
  assert.equal(lines.length, 1);
  const line = lines[0]!;
  assert.equal(line.level, 'info');
  assert.equal(typeof line.ts, 'string');
  assert.equal(line.bindings.module, 'state');
  assert.equal(line.bindings.sessionId, 'sess-bg');
  assert.equal(line.bindings.deviceId, 'device-1');
  assert.equal(line.bindings.clientId, 'client_abc-123');
  assert.equal(line.data?.action, 'stop');
  assert.equal(line.data?.outcome, 'ok');
  assert.equal(typeof line.data?.durationMs, 'number');
  assert.deepEqual(line.data?.shortIds, ['aaaaaaaa']);
  const results = line.data?.results as Array<Record<string, unknown>>;
  assert.equal(results.length, 1);
  assert.equal(results[0]?.shortId, 'aaaaaaaa');
  assert.equal(results[0]?.ok, true);
  assert.equal(results[0]?.command, 'rm');
  assert.equal(results[0]?.exitCode, 0);
  assert.equal(typeof results[0]?.durationMs, 'number');
  assert.equal('code' in results[0]!, false);
  const serialized = JSON.stringify(line);
  assert.equal(serialized.includes('removed aaaaaaaa'), false);
  assert.equal(serialized.includes('CLI_STDERR_SECRET'), false);
});

test('controlAction logs dirty worktree and CLI failures as warnings with stable codes', async () => {
  const scenarios: Array<{ name: string; rule: ActionCliRule; code: BackgroundActionFailure }> = [
    {
      name: 'dirty',
      rule: { code: 1, stdout: 'branch kept due to uncommitted changes\n' },
      code: 'session_background_dirty',
    },
    { name: 'failed', rule: { code: 2, stderr: 'CLI_STDERR_SECRET' }, code: 'session_background_action_failed' },
  ];
  for (const scenario of scenarios) {
    const jobsDir = path.join(tmp, `log-${scenario.name}`, 'jobs');
    writeJobState(jobsDir, 'aaaaaaaa', activeDoneJob());
    const binary = actionCli(jobsDir, { aaaaaaaa: scenario.rule });
    const capture = captureLogger(`control-log-${scenario.name}`);
    let jobs: BackgroundJobScan = scanBackgroundJobs(jobsDir);
    const h = harness({
      log: capture.log,
      scanJobs: () => jobs,
      jobAction: async (action, targets) => {
        const result = await runBackgroundJobAction(action, targets, { jobsDir, binary });
        jobs = scanBackgroundJobs(jobsDir);
        return result;
      },
    });
    await h.service.refreshOccupancy('sess-bg');
    const control = h.service.current('sess-bg')!;
    const result = await h.service.controlAction('sess-bg', 'stop', control.revision, { deviceId: 'device-2' });
    assert.deepEqual(result, { ok: false, code: scenario.code }, scenario.name);
    const lines = (await capture.lines()).filter((line) => line.msg === 'session_control_action');
    assert.equal(lines.length, 1, scenario.name);
    const line = lines[0]!;
    assert.equal(line.level, 'warn', scenario.name);
    assert.equal(line.bindings.deviceId, 'device-2', scenario.name);
    assert.equal('clientId' in line.bindings, false, scenario.name);
    assert.equal(line.data?.action, 'stop');
    assert.equal(line.data?.outcome, 'failed');
    assert.equal(line.data?.code, scenario.code);
    assert.equal(typeof line.data?.durationMs, 'number');
    assert.deepEqual(line.data?.shortIds, ['aaaaaaaa']);
    const results = line.data?.results as Array<Record<string, unknown>>;
    assert.equal(results[0]?.shortId, 'aaaaaaaa');
    assert.equal(results[0]?.ok, false);
    assert.equal(results[0]?.code, scenario.code);
    assert.equal(results[0]?.command, 'rm');
    assert.equal(results[0]?.exitCode, scenario.rule.code);
    assert.equal(typeof results[0]?.durationMs, 'number');
    const serialized = JSON.stringify(line);
    assert.equal(serialized.includes('uncommitted'), false, scenario.name);
    assert.equal(serialized.includes('CLI_STDERR_SECRET'), false, scenario.name);
  }
});

test('controlAction logs state changes and unknown state as warnings with rejection codes', async () => {
  const capture = captureLogger('control-log-rejected');
  const h = harness({ log: capture.log });
  h.setJobs([job()]);
  await h.service.refreshOccupancy('sess-bg');
  const stale = await h.service.controlAction('sess-bg', 'stop', 'stale-revision', { deviceId: 'device-3' });
  assert.deepEqual(stale, { ok: false, code: 'session_job_state_changed' });

  const captureUnknown = captureLogger('control-log-unknown');
  const unknownHarness = harness({
    log: captureUnknown.log,
    scanJobs: () => ({ ok: false, reason: 'jobs unreadable' }),
  });
  const unknown = await unknownHarness.service.controlAction('sess-unknown', 'stop', 'rev', { deviceId: 'device-4' });
  assert.deepEqual(unknown, { ok: false, code: 'session_state_unknown' });

  const staleLines = (await capture.lines()).filter((line) => line.msg === 'session_control_action');
  assert.equal(staleLines.length, 1);
  assert.equal(staleLines[0]?.level, 'warn');
  assert.equal(staleLines[0]?.bindings.module, 'state');
  assert.equal(staleLines[0]?.bindings.sessionId, 'sess-bg');
  assert.equal(staleLines[0]?.bindings.deviceId, 'device-3');
  assert.equal(staleLines[0]?.data?.action, 'stop');
  assert.equal(staleLines[0]?.data?.outcome, 'rejected');
  assert.equal(staleLines[0]?.data?.code, 'session_job_state_changed');
  assert.equal(typeof staleLines[0]?.data?.durationMs, 'number');
  assert.equal('shortIds' in (staleLines[0]?.data ?? {}), false);

  const unknownLines = (await captureUnknown.lines()).filter((line) => line.msg === 'session_control_action');
  assert.equal(unknownLines.length, 1);
  assert.equal(unknownLines[0]?.level, 'warn');
  assert.equal(unknownLines[0]?.bindings.sessionId, 'sess-unknown');
  assert.equal(unknownLines[0]?.bindings.deviceId, 'device-4');
  assert.equal(unknownLines[0]?.data?.action, 'stop');
  assert.equal(unknownLines[0]?.data?.outcome, 'rejected');
  assert.equal(unknownLines[0]?.data?.code, 'session_state_unknown');
});

test('controlAction logs results from an injected jobAction that omits CLI command details', async () => {
  const capture = captureLogger('control-log-injected');
  let currentJobs = [job()];
  const h = harness({
    log: capture.log,
    scanJobs: () => ({ ok: true, jobs: currentJobs }),
    jobAction: async (_action, targets) => {
      currentJobs = [];
      return { ok: true, results: targets.map((target) => ({ shortId: target.shortId, ok: true })) };
    },
  });
  await h.service.refreshOccupancy('sess-bg');
  const control = h.service.current('sess-bg')!;
  const result = await h.service.controlAction('sess-bg', 'stop', control.revision);
  assert.equal(result.ok, true);
  const lines = (await capture.lines()).filter((line) => line.msg === 'session_control_action');
  assert.equal(lines.length, 1);
  const line = lines[0]!;
  assert.equal(line.level, 'info');
  assert.equal(line.bindings.sessionId, 'sess-bg');
  assert.equal('deviceId' in line.bindings, false);
  assert.equal('clientId' in line.bindings, false);
  assert.equal(line.data?.action, 'stop');
  assert.equal(line.data?.outcome, 'ok');
  assert.deepEqual(line.data?.shortIds, ['aaaaaaaa']);
  assert.deepEqual(line.data?.results, [{ shortId: 'aaaaaaaa', ok: true }]);
});

test('done job with active background tasks does not allow a full fork', async () => {
  const h = harness();
  h.setJobs([job({ stateClass: 'done', phase: 'running', action: 'stop' })]);
  await h.service.refresh('sess-bg');
  assert.equal(h.service.current('sess-bg')?.holder === 'background' && h.service.current('sess-bg')?.phase, 'running');
  assert.equal(h.calls.at(-1)?.allowFull, false);
  assert.equal(h.service.current('sess-bg')?.fork?.mode, 'none');
});

test('stop and release force a fresh registry read and never publish external occupancy for the stopped job', async () => {
  const bgRow = externalRow({
    sessionId: 'sess-bg',
    pid: 4242,
    entrypoint: 'sdk-ts',
    source: 'external',
    status: 'busy',
    busy: true,
    held: true,
    kind: 'bg',
    jobId: 'aaaaaaaa',
  });
  for (const action of ['stop', 'release'] as const) {
    for (const lingering of [false, true]) {
      const initialJobs =
        action === 'stop' ? [job()] : [job({ stateClass: 'done', phase: 'finished', action: 'release' })];
      let jobs = initialJobs;
      let cached = new Map<string, ExternalSession>([[bgRow.sessionId, bgRow]]);
      const fresh = lingering
        ? new Map<string, ExternalSession>([[bgRow.sessionId, bgRow]])
        : new Map<string, ExternalSession>();
      let freshReads = 0;
      let h!: Harness;
      const emitted: Array<Array<SessionControl | null>> = [];
      h = harness({
        scanJobs: () => ({ ok: true, jobs }),
        registryState: (isFresh) => {
          if (isFresh) {
            freshReads += 1;
            cached = new Map(fresh);
          }
          return { ok: true, rows: new Map(cached) };
        },
        jobAction: async (_act, targets) => {
          jobs = action === 'stop' ? [job({ stateClass: 'stopped', phase: null, action: null })] : [];
          return { ok: true, results: targets.map((target) => ({ shortId: target.shortId, ok: true })) };
        },
        emitChanged: (ids) => {
          emitted.push(ids.map((id) => h.service.current(id)));
        },
      });
      const initial = await h.service.refreshOccupancy('sess-bg');
      assert.equal(initial.status, 'held');
      const before = h.service.current('sess-bg')!;
      assert.equal(before.holder, 'background');
      emitted.length = 0;
      h.changed.length = 0;

      const result = await h.service.controlAction('sess-bg', action, before.revision);
      assert.equal(result.ok, true, `${action} lingering=${lingering}`);
      assert.equal(result.ok && result.control, null);
      // One fresh registry read before deciding the action, one after it so a
      // pre-action daemon row cannot briefly reappear as external occupancy.
      assert.equal(freshReads, 2);
      assert.equal(h.service.current('sess-bg'), null);
      assert.equal(h.service.guardSync('sess-bg').status, 'clear');
      assert.deepEqual(emitted, [[null]]);
      assert.deepEqual(h.changed, ['sess-bg']);
    }
  }
});

test('controlAction fresh registry failure keeps the unknown fail-closed semantics', async () => {
  let ok = true;
  let failFresh = true;
  const h = harness({
    registryState: (fresh) => {
      if (fresh && failFresh) {
        failFresh = false;
        ok = false;
      }
      return ok ? { ok: true, rows: new Map() } : { ok: false, rows: new Map(), reason: 'registry unavailable' };
    },
  });
  const guard = await h.service.refreshOccupancy('sess-ext', { freshRegistry: true });
  assert.equal(guard.status, 'unknown');
  assert.equal(h.service.current('sess-ext'), null);
  assert.equal(h.service.guardSync('sess-ext').status, 'unknown');
  ok = true;
  assert.equal((await h.service.refreshOccupancy('sess-ext', { freshRegistry: true })).status, 'clear');
});

test('a bg daemon registry row is not an external writer; real external rows still block', async () => {
  const h = harness();
  h.setJobs([job({ stateClass: 'stopped', phase: null, action: null })]);
  h.setRows([
    externalRow({
      sessionId: 'sess-bg',
      entrypoint: 'sdk-ts',
      source: 'external',
      status: 'busy',
      busy: true,
      held: true,
      kind: 'bg',
      jobId: 'aaaaaaaa',
    }),
  ]);
  assert.equal((await h.service.refreshOccupancy('sess-bg')).status, 'clear');
  assert.equal(h.service.current('sess-bg'), null);

  h.setRows([externalRow({ sessionId: 'sess-bg', status: 'busy', busy: true, held: true, kind: 'interactive' })]);
  assert.equal((await h.service.refreshOccupancy('sess-bg')).status, 'held');
  assert.equal(h.service.current('sess-bg')?.holder, 'external');

  // While its job is still running the job snapshot wins as background.
  h.setJobs([job()]);
  h.setRows([
    externalRow({
      sessionId: 'sess-bg',
      entrypoint: 'sdk-ts',
      source: 'external',
      status: 'busy',
      busy: true,
      held: true,
      kind: 'bg',
      jobId: 'aaaaaaaa',
    }),
  ]);
  assert.equal((await h.service.refreshOccupancy('sess-bg')).status, 'held');
  const control = h.service.current('sess-bg');
  assert.equal(control?.holder, 'background');
});

test('external registry occupancy maps busy to running and waiting to waiting, and ignores idle', async () => {
  const h = harness();
  h.setRows([externalRow({ sessionId: 'sess-ext', busy: true, held: true })]);
  await h.service.refreshOccupancy('sess-ext');
  let control = h.service.current('sess-ext');
  assert.equal(control?.holder, 'external');
  assert.equal(control?.holder === 'external' && control.phase, 'running');

  h.setRows([externalRow({ sessionId: 'sess-ext', status: 'waiting', waitingFor: 'permission', held: true })]);
  await h.service.refreshOccupancy('sess-ext');
  control = h.service.current('sess-ext');
  assert.equal(control?.holder === 'external' && control.phase, 'waiting');

  const revision = control!.revision;
  h.setRows([externalRow({ sessionId: 'sess-ext', held: false })]);
  await h.service.refreshOccupancy('sess-ext');
  assert.equal(h.service.current('sess-ext'), null);
  assert.notEqual(revision, '');
});

test('external idle process with live tasks becomes background occupancy and stale/expired tasks are filtered', async () => {
  let live: SessionPulse['liveTasks'] = [
    {
      taskId: 'task-1',
      turnId: 'turn-1',
      startedAt: new Date(2_000).toISOString(),
      expiresAt: Date.now() + 60_000,
    },
    {
      taskId: 'old',
      turnId: 'turn-old',
      startedAt: new Date(500).toISOString(),
    },
    {
      taskId: 'expired',
      turnId: 'turn-expired',
      expiresAt: Date.now() - 1,
    },
  ];
  let mtime = 1;
  const h = harness({
    readPulse: async () => pulse({ liveTasks: live }),
    statFile: () => ({ mtimeMs: mtime, size: 10 }),
  });
  h.setRows([externalRow({ sessionId: 'sess-ext', status: 'idle', held: false, alive: true, startedAt: 1_000 })]);
  const guard = await h.service.refreshOccupancy('sess-ext');
  assert.equal(guard.status, 'held');
  const control = h.service.current('sess-ext');
  assert.equal(control?.holder === 'external' && control.phase, 'background');
  await h.service.refresh('sess-ext').catch(() => undefined);
  const planCalls = h.calls.filter((call) => call.sessionId === 'sess-ext');
  assert.equal(planCalls.length, 1);
  assert.deepEqual(planCalls[0]!.liveTasks, [{ taskId: 'task-1', turnId: 'turn-1' }]);

  live = [];
  mtime += 1;
  await h.service.refreshOccupancy('sess-ext');
  assert.equal(h.service.current('sess-ext'), null);
});

test('unknown occupancy with an old control keeps it within TTL, then clears and stays unknown', async () => {
  let now = 10_000;
  let fail = false;
  const h = harness({
    now: () => now,
    unknownTtlMs: 100,
    scanJobs: () => (fail ? { ok: false, reason: 'boom' } : { ok: true, jobs: [job()] }),
  });
  await h.service.refreshOccupancy('sess-bg');
  const oldControl = h.service.current('sess-bg')!;
  assert.equal(oldControl.holder, 'background');
  h.changed.length = 0;

  fail = true;
  const refreshed = await h.service.refreshOccupancy('sess-bg');
  assert.equal(refreshed.status, 'unknown');
  // Current still reports the old control until TTL, while guardSync reports held.
  assert.deepEqual(h.service.current('sess-bg'), oldControl);
  const sync = h.service.guardSync('sess-bg');
  assert.equal(sync.status, 'held');
  assert.deepEqual(sync.status === 'held' && sync.control, oldControl);
  // Refresh mode returns unknown even with the old control still held.
  assert.equal((await h.service.refreshOccupancy('sess-bg')).status, 'unknown');

  now += 100;
  const expired = await h.service.refreshOccupancy('sess-bg');
  assert.equal(expired.status, 'unknown');
  assert.equal(h.service.current('sess-bg'), null);
  assert.ok(h.changed.includes('sess-bg'));
  assert.equal(h.service.guardSync('sess-bg').status, 'unknown');
  // Recovery returns held and notifies.
  fail = false;
  const recovered = await h.service.refreshOccupancy('sess-bg');
  assert.equal(recovered.status, 'held');
});

test('unknown occupancy without an old control never reports held or clear', async () => {
  let now = 5_000;
  const h = harness({
    now: () => now,
    unknownTtlMs: 100,
    scanJobs: () => ({ ok: false, reason: 'boom' }),
  });
  assert.equal((await h.service.refreshOccupancy('sess-bg')).status, 'unknown');
  assert.equal(h.service.current('sess-bg'), null);
  assert.equal(h.service.guardSync('sess-bg').status, 'unknown');
  assert.equal((await h.service.assertWritable('sess-bg')).status, 'unknown');
  now += 1_000;
  assert.equal((await h.service.refreshOccupancy('sess-bg')).status, 'unknown');
  assert.equal(h.service.current('sess-bg'), null);
});

test('local hold suppresses control and guard without parsing', async () => {
  let held = true;
  let scans = 0;
  const h = harness({
    localHold: () => held,
    scanJobs: () => {
      scans += 1;
      return { ok: true, jobs: [job()] };
    },
  });
  await h.service.refreshOccupancy('sess-bg');
  assert.equal(scans, 0);
  assert.equal(h.service.current('sess-bg'), null);
  held = false;
  await h.service.refreshOccupancy('sess-bg');
  assert.equal(h.service.current('sess-bg')?.holder, 'background');
  assert.equal(scans, 1);
});

test('fork plan stays independent from occupancy: failure hides fork, keeps revision, and invalidateFork forces full recompute', async () => {
  let mtime = 1;
  const h = harness({ statFile: () => ({ mtimeMs: mtime, size: 10 }) });
  h.setJobs([job()]);
  h.setPlan((input) => lastCompletedPlan(input, 'one'));

  await h.service.refresh('sess-bg');
  const first = h.service.current('sess-bg')!;
  assert.equal(first.holder, 'background');
  assert.equal(first.fork?.mode, 'last-completed-turn');
  const firstToken = first.fork!.token;
  const revision = first.revision;
  assert.equal(h.appeared.length, 1);

  // Same facts / same plan token: no broadcast.
  h.changed.length = 0;
  await h.service.refresh('sess-bg');
  assert.deepEqual(h.changed, []);

  // Worker failure changes only forkState; occupancy revision stays.
  mtime += 1;
  h.setPlan(() => {
    throw new Error('worker failed');
  });
  await h.service.refresh('sess-bg');
  const failed = h.service.current('sess-bg')!;
  assert.equal(failed.revision, revision);
  assert.equal(failed.fork, undefined);
  assert.deepEqual(h.service.forkStateFor('sess-bg'), { status: 'error', reason: 'worker failed' });
  assert.equal(h.appeared.length, 1);
  // Write guard is still held.
  assert.equal(h.service.guardSync('sess-bg').status, 'held');

  // invalidateFork recovers with a fresh full plan and broadcasts the token change.
  h.changed.length = 0;
  h.setPlan((input) => lastCompletedPlan(input, input.forceFull ? 'two' : 'one'));
  const state = await h.service.invalidateFork('sess-bg');
  assert.equal(state.status, 'ready');
  assert.equal(h.calls.at(-1)!.forceFull, true);
  const recovered = h.service.current('sess-bg')!;
  assert.equal(recovered.revision, revision);
  assert.notEqual(recovered.fork?.token, firstToken);
  assert.ok(h.changed.length >= 1);
});

test('token is stable when appending after the cut does not change the fork plan facts', async () => {
  const h = harness();
  h.setJobs([job()]);
  h.setPlan((input) => lastCompletedPlan(input, 'same'));
  await h.service.refresh('sess-bg');
  const first = h.service.current('sess-bg')!.fork!.token;
  h.changed.length = 0;
  await h.service.refresh('sess-bg');
  assert.equal(h.service.current('sess-bg')!.fork!.token, first);
  assert.deepEqual(h.changed, []);
});

test('revalidateForkPlan accepts appends after the cut and streaming appends without invalidating', async () => {
  const file = path.join(tmp, 'revalidate-append.jsonl');
  const baseRows = [
    { type: 'user', uuid: 'u1', message: { role: 'user', content: 'hello' } },
    { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } },
    { type: 'user', uuid: 'u2', message: { role: 'user', content: 'after' } },
  ];
  const writeRows = (all: unknown[]) => fs.writeFileSync(file, `${all.map((row) => JSON.stringify(row)).join('\n')}\n`);
  writeRows(baseRows);
  let streamAppendDuringRead = false;

  const h = harness({
    fileFor: () => file,
    statFile: () => {
      const stat = fs.statSync(file);
      return { mtimeMs: stat.mtimeMs, size: stat.size };
    },
    readFile: (path) => {
      const buffer = fs.readFileSync(path);
      if (streamAppendDuringRead) {
        streamAppendDuringRead = false;
        const tail = { type: 'assistant', uuid: 'a3', message: { role: 'assistant', content: 'stream tail' } };
        fs.appendFileSync(file, `${JSON.stringify(tail)}\n`);
      }
      return buffer;
    },
  });
  h.setBackend('claude-code');
  h.setPlan((input) => {
    const buffer = fs.readFileSync(file);
    const stat = fs.statSync(file);
    if (input.allowFull) throw new Error('unexpected full plan');
    const rawRows = readForkRows(buffer);
    const cutRow = rawRows[1]!;
    const prefix = summarizeForkContent(rawRows, 1);
    return {
      status: 'ok',
      mode: 'last-completed-turn',
      targetTurnId: 'u1',
      targetSegmentId: 'u1#0',
      cutRowUuid: String(cutRow.row.uuid),
      cutRowLine: cutRow.line,
      cutRowEndOffset: cutRow.endOffset,
      prefixDigest: hashRawPrefixForTest(buffer, cutRow.endOffset),
      prefixContentDigest: prefix.digest,
      prefixRowCount: prefix.rowCount,
      snapshotKey: `${stat.mtimeMs}:${stat.size}|u1#0`,
    };
  });
  h.setJobs([job({ sessionId: 'sess-revalidate' })]);
  await h.service.refresh('sess-revalidate');
  const token = h.service.current('sess-revalidate')!.fork!.token;
  const callsBefore = h.calls.length;
  h.changed.length = 0;

  const ok = await h.service.revalidateForkPlan('sess-revalidate');
  assert.equal(ok.ok, true);
  assert.equal(h.calls.length, callsBefore);
  assert.equal(h.service.forkStateFor('sess-revalidate')?.status, 'ready');

  // Appending after the cut changes snapshotKey/fileKey but not the plan facts.
  writeRows([...baseRows, { type: 'assistant', uuid: 'a2', message: { role: 'assistant', content: 'tail' } }]);
  const appended = await h.service.revalidateForkPlan('sess-revalidate');
  assert.equal(appended.ok, true);
  assert.equal(h.calls.at(-1)?.forceFull, false);
  assert.equal(h.service.forkStateFor('sess-revalidate')?.status, 'ready');
  assert.equal(h.service.current('sess-revalidate')?.fork?.token, token);
  assert.deepEqual(h.changed, []);
  const callsAfterAppend = h.calls.length;
  assert.ok(callsAfterAppend > callsBefore, 'fileKey change re-plans without invalidating');

  // Streaming race: the writer appends after revalidation read the bytes.
  streamAppendDuringRead = true;
  const raced = await h.service.revalidateForkPlan('sess-revalidate');
  assert.equal(raced.ok, true);
  assert.equal(h.calls.at(-1)?.forceFull, false);
  assert.equal(h.service.current('sess-revalidate')?.fork?.token, token);
  assert.deepEqual(h.changed, []);
  assert.ok(h.calls.length > callsAfterAppend);

  // A new open (unfinished) turn after the cut is also just a tail append.
  writeRows([
    ...baseRows,
    { type: 'assistant', uuid: 'a2', message: { role: 'assistant', content: 'tail' } },
    { type: 'user', uuid: 'u9', message: { role: 'user', content: 'next turn' } },
  ]);
  const openTurn = await h.service.revalidateForkPlan('sess-revalidate');
  assert.equal(openTurn.ok, true);
  assert.equal(h.calls.at(-1)?.forceFull, false);
  assert.equal(h.service.current('sess-revalidate')?.fork?.token, token);
});

test('revalidateForkPlan rejects prefix rewrite, target change and live-task disturbance', async () => {
  const file = path.join(tmp, 'revalidate-drift.jsonl');
  const rows = [
    { type: 'user', uuid: 'u1', message: { role: 'user', content: 'hello' } },
    { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } },
    { type: 'user', uuid: 'u2', message: { role: 'user', content: 'after' } },
  ];
  const writeRows = (all: unknown[]) => fs.writeFileSync(file, `${all.map((row) => JSON.stringify(row)).join('\n')}\n`);
  writeRows(rows);
  const state: {
    targetTurnId: string;
    targetSegmentId: string;
    cutIndex: number;
    mode: 'ok' | 'none';
  } = { targetTurnId: 'u1', targetSegmentId: 'u1#0', cutIndex: 1, mode: 'ok' };
  let liveTasks: SessionPulse['liveTasks'] = [];

  const h = harness({
    fileFor: () => file,
    statFile: () => {
      const stat = fs.statSync(file);
      return { mtimeMs: stat.mtimeMs, size: stat.size };
    },
    readPulse: async () => pulse({ liveTasks }),
  });
  h.setBackend('claude-code');
  h.setPlan(() => {
    if (state.mode === 'none') {
      return { status: 'ok', mode: 'none', reason: 'live_task_turn_unknown' };
    }
    const buffer = fs.readFileSync(file);
    const stat = fs.statSync(file);
    const rawRows = readForkRows(buffer);
    const cutRow = rawRows[state.cutIndex]!;
    const prefix = summarizeForkContent(rawRows, state.cutIndex);
    return {
      status: 'ok',
      mode: 'last-completed-turn',
      targetTurnId: state.targetTurnId,
      targetSegmentId: state.targetSegmentId,
      cutRowUuid: String(cutRow.row.uuid),
      cutRowLine: cutRow.line,
      cutRowEndOffset: cutRow.endOffset,
      prefixDigest: hashRawPrefixForTest(buffer, cutRow.endOffset),
      prefixContentDigest: prefix.digest,
      prefixRowCount: prefix.rowCount,
      snapshotKey: `${stat.mtimeMs}:${stat.size}|${state.targetSegmentId}`,
    };
  });
  h.setJobs([job({ sessionId: 'sess-drift' })]);
  await h.service.refresh('sess-drift');
  assert.equal(h.service.forkStateFor('sess-drift')?.status, 'ready');
  const initialToken = h.service.current('sess-drift')!.fork!.token;

  // Content before the cut changed: prefix digest drift.
  writeRows([{ ...rows[0], message: { role: 'user', content: 'changed' } }, rows[1], rows[2]]);
  const prefixDrift = await h.service.revalidateForkPlan('sess-drift');
  assert.equal(prefixDrift.ok, false);
  assert.equal(h.calls.at(-1)?.forceFull, true);
  assert.notEqual(h.service.current('sess-drift')?.fork?.token, initialToken);

  // Reset to the baseline plan.
  writeRows(rows);
  state.targetTurnId = 'u1';
  state.targetSegmentId = 'u1#0';
  state.cutIndex = 1;
  state.mode = 'ok';
  liveTasks = [];
  await h.service.refresh('sess-drift');
  const baselineToken = h.service.current('sess-drift')!.fork!.token;

  // A newer completed turn becomes the target.
  writeRows([
    ...rows,
    { type: 'user', uuid: 'u3', message: { role: 'user', content: 'next' } },
    { type: 'assistant', uuid: 'a2', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } },
  ]);
  state.targetTurnId = 'u3';
  state.targetSegmentId = 'u3#0';
  state.cutIndex = 3;
  const targetDrift = await h.service.revalidateForkPlan('sess-drift');
  assert.equal(targetDrift.ok, false);
  assert.equal(h.calls.at(-1)?.forceFull, true);
  assert.notEqual(h.service.current('sess-drift')?.fork?.token, baselineToken);

  // Reset again, then a live task makes the worker refuse the cut.
  writeRows(rows);
  state.targetTurnId = 'u1';
  state.targetSegmentId = 'u1#0';
  state.cutIndex = 1;
  state.mode = 'ok';
  liveTasks = [];
  await h.service.refresh('sess-drift');
  const beforeLiveToken = h.service.current('sess-drift')!.fork!.token;
  writeRows([...rows, { type: 'user', uuid: 'u4', message: { role: 'user', content: 'next' } }]);
  liveTasks = [{ taskId: 'task-1', turnId: 'turn-1', startedAt: new Date(2_000).toISOString() }];
  state.mode = 'none';
  const disturbed = await h.service.revalidateForkPlan('sess-drift');
  assert.equal(disturbed.ok, false);
  assert.equal(h.calls.at(-1)?.forceFull, true);
  assert.notEqual(h.service.current('sess-drift')?.fork?.token, beforeLiveToken);
});

test('revalidateForkPlan full mode still rejects appends through snapshotKey', async () => {
  const file = path.join(tmp, 'revalidate-full.jsonl');
  const rows = [
    { type: 'user', uuid: 'u1', message: { role: 'user', content: 'hello' } },
    { type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } },
  ];
  const writeRows = (all: unknown[]) => fs.writeFileSync(file, `${all.map((row) => JSON.stringify(row)).join('\n')}\n`);
  writeRows(rows);
  const h = harness({
    fileFor: () => file,
    statFile: () => {
      const stat = fs.statSync(file);
      return { mtimeMs: stat.mtimeMs, size: stat.size };
    },
  });
  h.setBackend('claude-code');
  h.setPlan((input) => {
    if (!input.allowFull) throw new Error('unexpected truncation plan');
    const buffer = fs.readFileSync(file);
    const stat = fs.statSync(file);
    const summary = summarizeForkContent(readForkRows(buffer));
    return {
      status: 'ok',
      mode: 'full',
      fullDigest: hashRawFull(buffer),
      fullSize: buffer.length,
      fullContentDigest: summary.digest,
      fullRowCount: summary.rowCount,
      snapshotKey: `${stat.mtimeMs}:${stat.size}|full`,
    };
  });
  h.setJobs([job({ sessionId: 'sess-full', stateClass: 'done', phase: 'finished', action: 'release' })]);
  await h.service.refresh('sess-full');
  assert.equal(h.service.current('sess-full')?.fork?.mode, 'full');
  const callsBefore = h.calls.length;

  const unchanged = await h.service.revalidateForkPlan('sess-full');
  assert.equal(unchanged.ok, true);
  assert.equal(h.calls.length, callsBefore);

  writeRows([...rows, { type: 'user', uuid: 'u2', message: { role: 'user', content: 'tail' } }]);
  const failed = await h.service.revalidateForkPlan('sess-full');
  assert.equal(failed.ok, false);
  assert.equal(h.calls.at(-1)?.forceFull, true);
});

function hashRawPrefixForTest(buffer: Buffer, endOffset: number): string {
  return createHash('sha256').update(buffer.subarray(0, endOffset)).digest('hex');
}

test('verifyForkFile delegates to the shared worker and returns false on failure', async () => {
  const seen: ControlForkVerifyInput[] = [];
  let reply: ControlForkVerifyResult = { ok: true };
  const h = harness({
    forkVerify: async (input) => {
      seen.push(input);
      return reply;
    },
  });
  const internal = {
    mode: 'last-completed-turn' as const,
    prefixContentDigest: 'digest',
    prefixRowCount: 3,
    backend: 'claude-code' as const,
  };
  assert.equal(await h.service.verifyForkFile('/tmp/new.jsonl', internal, 'new-session'), true);
  assert.deepEqual(seen[0], {
    sessionId: 'new-session',
    file: '/tmp/new.jsonl',
    backend: 'claude-code',
    expected: { mode: 'last-completed-turn', prefixContentDigest: 'digest', prefixRowCount: 3 },
  });
  reply = { ok: false, reason: 'mismatch' };
  assert.equal(await h.service.verifyForkFile('/tmp/new.jsonl', internal), false);
  const fullInternal = {
    mode: 'full' as const,
    fullContentDigest: 'full-digest',
    fullRowCount: 4,
    backend: 'claude-code' as const,
  };
  assert.equal(await h.service.verifyForkFile('/tmp/new.jsonl', fullInternal, 'new-session'), false);
  assert.deepEqual(seen.at(-1), {
    sessionId: 'new-session',
    file: '/tmp/new.jsonl',
    backend: 'claude-code',
    expected: { mode: 'full', fullContentDigest: 'full-digest', fullRowCount: 4 },
  });
});

test('Codex occupancy: own loaded thread is clear, held lock uses rollout phase, unknown probe never clears blindly', async () => {
  let probe: 'held' | 'free' | 'absent' | 'unknown' = 'held';
  let running = true;
  let owns = false;
  let now = 1_000;
  const h = harness({
    backendFor: () => 'codex',
    codexProbe: () => probe,
    codexRolloutState: () => ({
      exists: true,
      running,
      lastCompletedTurnId: 'turn-1',
      fileKey: '1:2',
    }),
    ownsLoadedThread: () => owns,
    now: () => now,
    unknownTtlMs: 50,
  });

  await h.service.refreshOccupancy('thread-1');
  let control: SessionControl | null = h.service.current('thread-1');
  assert.equal(control?.holder, 'external');
  assert.equal(control?.holder === 'external' && control.phase, 'running');

  running = false;
  await h.service.refreshOccupancy('thread-1');
  control = h.service.current('thread-1');
  assert.equal(control?.holder === 'external' && control.phase, 'idle');

  owns = true;
  await h.service.refreshOccupancy('thread-1');
  assert.equal(h.service.current('thread-1'), null);
  owns = false;
  await h.service.refreshOccupancy('thread-1');
  assert.equal(h.service.current('thread-1')?.holder, 'external');

  // Probe unknown with old control keeps it inside TTL, then clears (capability unavailable).
  probe = 'unknown';
  const guarded = await h.service.guardSync('thread-1');
  assert.equal(guarded.status, 'held');
  now += 100;
  assert.equal((await h.service.refreshOccupancy('thread-1')).status, 'clear');
  assert.equal(h.service.current('thread-1'), null);

  // Without an old control probe unknown stays clear (no new control).
  probe = 'unknown';
  assert.equal((await h.service.refreshOccupancy('thread-2')).status, 'clear');
  assert.equal(h.service.current('thread-2'), null);
  probe = 'free';
  assert.equal((await h.service.refreshOccupancy('thread-2')).status, 'clear');
});

test('Codex sync reads use only the cached rollout phase; held with a cold cache stays unknown', async () => {
  let probe: 'held' | 'free' | 'absent' | 'unknown' = 'held';
  let running = true;
  let owns = false;
  let rolloutCalls = 0;
  const now = 1_000;
  const h = harness({
    backendFor: () => 'codex',
    codexProbe: () => probe,
    codexRolloutState: () => {
      rolloutCalls += 1;
      return { exists: true, running, lastCompletedTurnId: 'turn-1', fileKey: `${rolloutCalls}:1` };
    },
    ownsLoadedThread: () => owns,
    now: () => now,
    unknownTtlMs: 50,
  });

  // Before any async refresh the held lock has no cached phase: current does
  // not guess, guardSync fails closed, and no rollout is parsed synchronously.
  assert.equal(h.service.current('thread-1'), null);
  assert.equal(h.service.guardSync('thread-1').status, 'unknown');
  assert.equal(rolloutCalls, 0);

  // Write entry refreshes first, then guardSync reads the cached phase.
  assert.equal((await h.service.assertWritable('thread-1')).status, 'held');
  assert.equal(rolloutCalls, 1);
  const first = h.service.current('thread-1');
  assert.equal(first?.holder === 'external' && first.phase, 'running');

  for (let i = 0; i < 3; i += 1) {
    assert.equal(h.service.guardSync('thread-1').status, 'held');
    assert.equal(h.service.current('thread-1')?.holder, 'external');
  }
  assert.equal(rolloutCalls, 1, 'sync reads never call codexRolloutState');

  running = false;
  await h.service.refreshOccupancy('thread-1');
  assert.equal(rolloutCalls, 2);
  assert.equal(h.service.current('thread-1')?.holder === 'external' && h.service.current('thread-1')?.phase, 'idle');
  const sync = h.service.guardSync('thread-1');
  assert.equal(sync.status, 'held');
  assert.equal(sync.status === 'held' && sync.control.holder === 'external' && sync.control.phase, 'idle');
  assert.equal(rolloutCalls, 2);

  // Probe free clears control and the cache; a later held lock without a new
  // refresh is unknown again rather than reusing the old phase.
  probe = 'free';
  assert.equal(h.service.guardSync('thread-1').status, 'clear');
  assert.equal(h.service.current('thread-1'), null);
  assert.equal(rolloutCalls, 2);
  probe = 'held';
  assert.equal(h.service.guardSync('thread-1').status, 'unknown');
  assert.equal(h.service.current('thread-1'), null);
  assert.equal(rolloutCalls, 2);

  // Own loaded thread is directly clear and clears the cache as well.
  await h.service.refreshOccupancy('thread-1');
  assert.equal(rolloutCalls, 3);
  owns = true;
  assert.equal(h.service.guardSync('thread-1').status, 'clear');
  assert.equal(h.service.current('thread-1'), null);
  owns = false;
  assert.equal(h.service.guardSync('thread-1').status, 'unknown');
  assert.equal(h.service.current('thread-1'), null);
  assert.equal(rolloutCalls, 3);

  // Probe unknown keeps capability-unavailable semantics without new control.
  probe = 'unknown';
  assert.equal((await h.service.refreshOccupancy('thread-2')).status, 'clear');
  assert.equal(h.service.current('thread-2'), null);
  assert.equal(h.service.guardSync('thread-2').status, 'clear');
  assert.equal(rolloutCalls, 3);
});

test('Codex fork plan validation and revalidation', async () => {
  const file = path.join(tmp, 'codex-rollout.jsonl');
  fs.writeFileSync(file, '');
  const probe: 'held' | 'free' = 'held';
  const rolloutRunning = false;
  let lastCompleted: string | null = 'turn-1';
  const now = Date.now();
  const h = harness({
    backendFor: () => 'codex',
    fileFor: () => file,
    codexProbe: () => probe,
    codexRolloutState: () => ({
      exists: true,
      running: rolloutRunning,
      lastCompletedTurnId: lastCompleted,
      fileKey: 'k',
    }),
    statFile: () => ({ mtimeMs: 1, size: 2 }),
    now: () => now,
  });
  h.setPlan((input) => ({
    status: 'ok',
    mode: 'last-completed-turn',
    targetTurnId: input.forceFull ? 'turn-2' : 'turn-1',
    snapshotKey: 'snap',
  }));
  await h.service.refresh('thread-1');
  const control = h.service.current('thread-1');
  assert.equal(control?.holder === 'external' && control.fork?.mode, 'last-completed-turn');
  const token = control!.fork!.token;

  // Append/read refresh with same turn id keeps token.
  await h.service.refresh('thread-1');
  assert.equal(h.service.current('thread-1')!.fork!.token, token);

  // Source drift invalidates and forces full recompute, which returns a new token.
  lastCompleted = 'turn-2';
  const result = await h.service.revalidateForkPlan('thread-1');
  assert.equal(result.ok, false);
  assert.equal(h.calls.at(-1)?.forceFull, true);
  assert.equal(h.service.forkStateFor('thread-1')?.status, 'ready');
  assert.notEqual(h.service.current('thread-1')?.fork?.token, token);
});

test('onJobsSnapshot triggers refresh, broadcast and onControlAppeared only on transitions', async () => {
  let jobsList: JobSnapshot[] = [];
  const h = harness({
    scanJobs: () => ({ ok: true, jobs: jobsList }),
  });
  // No deps readJobs override needed: onJobsSnapshot takes the scan directly.
  await h.service.onJobsSnapshot({ ok: true, jobs: [] });
  assert.equal(h.service.current('sess-bg'), null);

  jobsList = [job()];
  await h.service.onJobsSnapshot({ ok: true, jobs: jobsList });
  assert.equal(h.service.current('sess-bg')?.holder, 'background');
  assert.deepEqual(h.appeared, ['sess-bg']);
  const changes = h.changed.length;

  jobsList = [job({ stateClass: 'blocked', phase: 'blocked', blocked: true })];
  await h.service.onJobsSnapshot({ ok: true, jobs: jobsList });
  assert.equal(h.changed.length, changes + 1);
  const control = h.service.current('sess-bg');
  assert.equal(control?.holder === 'background' && control.phase, 'blocked');

  jobsList = [job({ stateClass: 'stopped', phase: null, action: null })];
  await h.service.onJobsSnapshot({ ok: true, jobs: jobsList });
  assert.equal(h.service.current('sess-bg'), null);
  assert.equal(h.appeared.length, 1);
});

test('unsupported backend metadata fallback is safe and shutdown clears timers', async () => {
  const h = harness();
  assert.equal(h.service.forkStateFor('absent'), null);
  h.service.shutdown();
  assert.equal(h.service.current('absent'), null);
});
