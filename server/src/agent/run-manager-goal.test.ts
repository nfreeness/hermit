import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { GoalState } from '@hermit/protocol';
import type { RunHandle, StartRun } from './harness.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-run-goal-race-'));
process.env.HOME = path.join(root, 'home');
process.env.HERMIT_STATE_DIR = path.join(root, 'state');
process.env.HERMIT_DATA_DIR = path.join(root, 'data');
process.env.HERMIT_CONFIG_FILE = path.join(root, 'config.json');
for (const dir of [process.env.HERMIT_STATE_DIR, process.env.HERMIT_DATA_DIR]) fs.mkdirSync(dir, { recursive: true });

const { RunManager } = await import('./run-manager.js');
const { PromptStore } = await import('./system-prompts.js');

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function goal(text: string, active = true): GoalState {
  return { condition: text, active, paused: false } as GoalState;
}

function makeHandle(): RunHandle {
  return {
    runId: 'run',
    sessionId: 'session',
    abort: () => {},
    interrupt: () => {},
    steer: () => null,
    setPermissionMode: async () => {},
    setModel: async () => {},
    getContextUsage: async () => null,
    reinitialize: async () => null,
    answerPermission: () => false,
    answerQuestion: () => false,
    rejectQuestion: () => false,
    answerApproval: () => false,
  } as unknown as RunHandle;
}

function setup(
  extra: { readGoal?: (id: string) => Promise<GoalState | null | undefined> } & Record<string, unknown> = {},
) {
  const broadcasts: Record<string, unknown>[] = [];
  const captured: { options?: Record<string, unknown> } = {};
  const manager = new RunManager(
    {
      broadcast: (message: Record<string, unknown>) => broadcasts.push(message),
      onSessionChanged: () => {},
      resolveBackend: () => 'claude-code',
      ...extra,
    } as never,
    ((options: Record<string, unknown>) => {
      captured.options = options;
      return makeHandle();
    }) as unknown as StartRun,
    new PromptStore(),
  );
  return { manager, broadcasts, captured };
}

function startRun(manager: InstanceType<typeof RunManager>, sessionId: string, runId = 'run-1') {
  const started = manager.start({
    runId,
    sessionId,
    cwd: root,
    text: 'hi',
    turnUuid: `turn-${runId}`,
    permissionMode: 'default',
    images: [],
  });
  assert.equal(started.ok, true);
}

function emit(entry: { options?: Record<string, unknown> }, message: Record<string, unknown>): void {
  (entry.options as { emit: (message: unknown) => void }).emit(message);
}

function goalUpdates(broadcasts: Record<string, unknown>[]): GoalState[] {
  return broadcasts.filter((message) => message.type === 'goal_update').map((message) => message.goal as GoalState);
}

test('two out-of-order goal reconciles only let the latest write', async () => {
  const first = deferred<GoalState>();
  const second = deferred<GoalState>();
  let calls = 0;
  const readGoal = async (): Promise<GoalState> => {
    calls += 1;
    if (calls === 1) return null as unknown as GoalState; // start seed
    return calls === 2 ? first.promise : second.promise;
  };
  const { manager, broadcasts, captured } = setup({ readGoal });
  startRun(manager, 'race-session');
  await new Promise<void>((resolve) => setImmediate(resolve));
  broadcasts.length = 0;

  emit(captured, { type: 'turn_end', runId: 'run-1', sessionId: 'race-session', aborted: false });
  emit(captured, { type: 'turn_end', runId: 'run-1', sessionId: 'race-session', aborted: false });
  second.resolve(goal('latest'));
  await new Promise<void>((resolve) => setImmediate(resolve));
  first.resolve(goal('stale'));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(
    goalUpdates(broadcasts).map((value) => value.condition),
    ['latest'],
  );
});

test('a slow reconcile discarded after a newer onGoal write', async () => {
  const slow = deferred<GoalState>();
  let calls = 0;
  const readGoal = async (): Promise<GoalState> => {
    calls += 1;
    if (calls === 1) return null as unknown as GoalState;
    return slow.promise;
  };
  const { manager, broadcasts, captured } = setup({ readGoal });
  startRun(manager, 'slow-session');
  await new Promise<void>((resolve) => setImmediate(resolve));
  broadcasts.length = 0;

  emit(captured, { type: 'turn_end', runId: 'run-1', sessionId: 'slow-session', aborted: false });
  const onGoal = captured.options?.onGoal as (sessionId: string, next: GoalState) => void;
  onGoal('slow-session', goal('fresh event'));
  slow.resolve(goal('old transcript'));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(
    goalUpdates(broadcasts).map((value) => value.condition),
    ['fresh event'],
  );
});

test('a run seed race discards the late transcript goal after an onGoal event', async () => {
  const seed = deferred<GoalState>();
  const { manager, broadcasts, captured } = setup({ readGoal: () => seed.promise });
  startRun(manager, 'seed-session');
  const onGoal = captured.options?.onGoal as (sessionId: string, next: GoalState) => void;
  onGoal('seed-session', goal('event goal'));
  seed.resolve(goal('old goal'));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(
    goalUpdates(broadcasts).map((value) => value.condition),
    ['event goal'],
  );
});

test('a turn-end trigger bumps the goal ticket and discards an in-flight seed', async () => {
  const seed = deferred<GoalState>();
  const reconcile = deferred<GoalState>();
  let calls = 0;
  const readGoal = async (): Promise<GoalState> => {
    calls += 1;
    return calls === 1 ? seed.promise : reconcile.promise;
  };
  const { manager, broadcasts, captured } = setup({ readGoal });
  startRun(manager, 'trigger-session');
  emit(captured, { type: 'turn_end', runId: 'run-1', sessionId: 'trigger-session', aborted: false });
  broadcasts.length = 0;
  seed.resolve(goal('seed stale'));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(goalUpdates(broadcasts).length, 0);
  reconcile.resolve(goal('reconciled'));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(
    goalUpdates(broadcasts).map((value) => value.condition),
    ['reconciled'],
  );
});

test('a permission write awaits metadata refresh on a projection miss', async () => {
  let refreshCalls = 0;
  let resolveMeta: (value: {
    cwd: string | null;
    modeInfo: { mode: 'acceptEdits'; planBaseMode: null; bypassAvailable: false };
  }) => void = () => {};
  let observed: { mode: 'acceptEdits'; planBaseMode: null; bypassAvailable: false } | null = null;
  let cwd: string | null = null;
  const { manager } = setup({
    refreshSessionMeta: () =>
      new Promise((resolve) => {
        refreshCalls += 1;
        resolveMeta = resolve;
      }),
    readSessionModeInfo: () => observed,
    readSessionCwd: () => cwd,
  });
  let settled = false;
  const pending = manager.setSessionMode('refresh-session', 'plan').then((result) => {
    settled = true;
    return result;
  });
  assert.equal(refreshCalls, 1);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  observed = { mode: 'acceptEdits', planBaseMode: null, bypassAvailable: false };
  cwd = root;
  resolveMeta({ cwd, modeInfo: observed });
  const result = await pending;
  assert.deepEqual(result, { ok: true });
});

test('a metadata refresh failure does not block a permission write', async () => {
  const { manager } = setup({
    refreshSessionMeta: async () => {
      throw new Error('network');
    },
    readSessionModeInfo: () => null,
    readSessionCwd: () => null,
  });
  const result = await manager.setSessionMode('refresh-fail', 'plan');
  assert.deepEqual(result, { ok: true });
});
