import assert from 'node:assert/strict';
import test from 'node:test';
import type { GoalState, SessionSummary } from '@hermit/protocol';
import {
  ensureExactMeta,
  readExactGoal,
  readProjectedMeta,
  resetSessionMetaProjection,
  scheduleMetaRefresh,
  sessionMetaRefreshStats,
  setExactSessionMetaLoader,
  setPortFallbackMetaLoader,
  type SessionMetaDeps,
  type SessionMetaFacts,
} from './session-meta.js';

function summary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 's',
    projectId: 'p',
    projectPath: '/repo',
    backend: 'claude-code',
    title: 's',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    messageCount: 1,
    model: null,
    permissionMode: 'default',
    costUsd: null,
    size: 10,
    ...overrides,
  };
}

const goal = (text: string, active = true): GoalState => ({ condition: text, active, paused: false });

test.after(() => {
  setExactSessionMetaLoader(null);
  setPortFallbackMetaLoader(null);
  resetSessionMetaProjection();
});

test('a projection miss returns empty and schedules an async refresh with cache fill', async () => {
  const deps: SessionMetaDeps = { listedSummary: () => null, projectPath: () => null };
  resetSessionMetaProjection();
  let calls = 0;
  let release: (value: SessionMetaFacts) => void = () => {};
  setExactSessionMetaLoader(
    () =>
      new Promise<SessionMetaFacts>((resolve) => {
        calls += 1;
        release = resolve;
      }),
  );
  assert.equal(readProjectedMeta('miss', deps), null);
  assert.equal(sessionMetaRefreshStats().pending, 1);
  release({
    listed: false,
    cwd: '/repo',
    modeInfo: { mode: 'acceptEdits', planBaseMode: null, bypassAvailable: false },
    goal: null,
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  const facts = readProjectedMeta('miss', deps);
  assert.equal(facts?.cwd, '/repo');
  assert.equal(facts?.modeInfo?.mode, 'acceptEdits');
  assert.equal(calls, 1);
  assert.equal(sessionMetaRefreshStats().pending, 0);
});

test('a listed projection is answered in memory without calling the loader', async () => {
  const deps: SessionMetaDeps = {
    listedSummary: () => summary({ pinnedAt: '2026-01-02T00:00:00.000Z' } as Partial<SessionSummary>),
    projectPath: () => null,
  };
  resetSessionMetaProjection();
  let calls = 0;
  setExactSessionMetaLoader(async () => {
    calls += 1;
    return null;
  });
  const facts = readProjectedMeta('listed', deps);
  assert.equal(facts?.listed, true);
  assert.equal(facts?.cwd, '/repo');
  assert.equal(facts?.modeInfo?.mode, 'default');
  await ensureExactMeta('listed', deps);
  assert.equal(calls, 0);
});

test('ensureExactMeta awaits the loader on a cache miss and retries after a failure', async () => {
  const deps: SessionMetaDeps = { listedSummary: () => null, projectPath: () => null };
  resetSessionMetaProjection();
  let calls = 0;
  let fail = true;
  setExactSessionMetaLoader(async () => {
    calls += 1;
    if (fail) return null;
    return {
      listed: false,
      cwd: '/repo',
      modeInfo: { mode: 'acceptEdits', planBaseMode: null, bypassAvailable: false },
      goal: goal('build'),
    };
  });
  const failed = await ensureExactMeta('retry', deps);
  assert.equal(failed, null);
  assert.ok(calls >= 1);
  const callsBefore = calls;
  fail = false;
  const fresh = await ensureExactMeta('retry', deps);
  assert.equal(fresh?.cwd, '/repo');
  assert.ok(calls > callsBefore);
});

test('readExactGoal prefers the fresh metadata read over a lagging listed summary', async () => {
  const stale = goal('old goal');
  const fresh = goal('new goal');
  const deps: SessionMetaDeps = {
    listedSummary: () => summary({ goal: stale } as Partial<SessionSummary>),
    projectPath: () => null,
  };
  resetSessionMetaProjection();
  setExactSessionMetaLoader(async () => ({
    listed: true,
    cwd: '/repo',
    modeInfo: { mode: 'default', planBaseMode: null, bypassAvailable: false },
    goal: fresh,
  }));
  assert.equal(await readExactGoal('lagging', deps), fresh);

  // If the transcript has not recorded a readable goal, the projection still
  // answers instead of wiping the value away.
  resetSessionMetaProjection();
  setExactSessionMetaLoader(async () => ({
    listed: true,
    cwd: '/repo',
    modeInfo: { mode: 'default', planBaseMode: null, bypassAvailable: false },
    goal: undefined,
  }));
  assert.equal(await readExactGoal('lagging', deps), stale);
});

test('a failed refresh schedules a retry with backoff', async () => {
  resetSessionMetaProjection();
  let calls = 0;
  setExactSessionMetaLoader(async () => {
    calls += 1;
    return null;
  });
  scheduleMetaRefresh('backoff');
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(calls, 1);
  assert.equal(sessionMetaRefreshStats().failed, 1);
  const deadline = Date.now() + 3_000;
  while (calls < 2 && Date.now() < deadline) await new Promise<void>((resolve) => setTimeout(resolve, 20));
  assert.ok(calls >= 2);
});
