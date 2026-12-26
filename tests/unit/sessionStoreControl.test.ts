import assert from 'node:assert/strict';
import test from 'node:test';
import type { SessionControl, SessionSummary } from '@hermit/protocol';
import { SessionListStore } from '../../web/src/state/sessionStore.ts';

function row(extra: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 's1',
    projectId: 'p',
    projectPath: '/repo',
    title: '会话',
    createdAt: null,
    updatedAt: '2026-12-01T00:00:00.000Z',
    messageCount: 1,
    model: null,
    permissionMode: null,
    costUsd: null,
    size: 1,
    ...extra,
  };
}

function background(phase: 'running' | 'blocked' | 'finished', revision = 'r1'): SessionControl {
  return {
    holder: 'background',
    phase,
    action: phase === 'finished' ? 'release' : 'stop',
    ...(phase === 'finished' ? {} : { fork: { mode: 'none' as const, token: 'tok' } }),
    revision,
  } as SessionControl;
}

function external(
  phase: 'running' | 'waiting' | 'background' | 'idle',
  extra: Partial<Extract<SessionControl, { holder: 'external' }>> = {},
): SessionControl {
  return { holder: 'external', phase, revision: 'r1', ...extra };
}

function setup(initial: SessionSummary) {
  const store = new SessionListStore();
  store.replaceAll([initial]);
  let structureCalls = 0;
  let entityCalls = 0;
  store.subscribeStructure(() => {
    structureCalls += 1;
  });
  store.subscribeSession(initial.id, () => {
    entityCalls += 1;
  });
  const counters = () => ({ structureCalls, entityCalls });
  const reset = () => {
    structureCalls = 0;
    entityCalls = 0;
  };
  const upsert = (patch: Partial<SessionSummary>) => {
    store.applyDelta({ upserts: [{ ...(store.get(initial.id) as SessionSummary), ...patch }] });
  };
  return { store, counters, reset, upsert };
}

test('a control running toggle rebuilds the structure snapshot and notifies both listeners', () => {
  const { store, counters, reset, upsert } = setup(row());
  const before = store.getStructureSnapshot();
  const versionBefore = store.getStructureVersion();

  upsert({ control: background('running') });
  assert.deepEqual(counters(), { structureCalls: 1, entityCalls: 1 });
  assert.notEqual(store.getStructureSnapshot(), before);
  assert.equal(store.getStructureVersion(), versionBefore + 1);
  assert.equal(store.getStructureSnapshot()[0]?.control?.holder, 'background');

  reset();
  const runningSnapshot = store.getStructureSnapshot();
  upsert({ control: background('finished') });
  assert.deepEqual(counters(), { structureCalls: 1, entityCalls: 1 });
  assert.notEqual(store.getStructureSnapshot(), runningSnapshot);
  assert.equal(store.getStructureVersion(), versionBefore + 2);
});

test('control changes that keep the running signal stay row-local', () => {
  const { store, counters, reset, upsert } = setup(row({ control: background('running') }));
  const before = store.getStructureSnapshot();
  const versionBefore = store.getStructureVersion();

  // A new revision and fork token do not flip the derived running signal.
  upsert({
    control: {
      holder: 'background',
      phase: 'running',
      action: 'stop',
      revision: 'r2',
      fork: { mode: 'last-completed-turn', token: 'tok-2' },
    },
  });
  assert.deepEqual(counters(), { structureCalls: 0, entityCalls: 1 });
  assert.equal(store.getStructureSnapshot(), before);
  assert.equal(store.getStructureVersion(), versionBefore);

  reset();
  // A non-running control changing its fork plan is row-local too.
  upsert({ control: external('waiting', { fork: { mode: 'full', token: 'a' } }) });
  reset();
  const waitingSnapshot = store.getStructureSnapshot();
  upsert({ control: external('waiting', { fork: { mode: 'full', token: 'b' } }) });
  assert.deepEqual(counters(), { structureCalls: 0, entityCalls: 1 });
  assert.equal(store.getStructureSnapshot(), waitingSnapshot);
});

test('a preview update with an equal control is row-local', () => {
  const { store, counters, reset, upsert } = setup(row({ control: background('running') }));
  const before = store.getStructureSnapshot();
  reset();
  upsert({ control: background('running'), preview: '新的预览' });
  assert.deepEqual(counters(), { structureCalls: 0, entityCalls: 1 });
  assert.equal(store.getStructureSnapshot(), before);
  assert.equal(store.get('s1')?.preview, '新的预览');
});

test('applyServerControl null flips the running signal and notifies structure', () => {
  const { store, counters, reset } = setup(row({ control: background('running') }));
  const before = store.getStructureSnapshot();
  reset();

  assert.equal(store.applyServerControl('s1', null), true);
  assert.deepEqual(counters(), { structureCalls: 1, entityCalls: 1 });
  assert.notEqual(store.getStructureSnapshot(), before);
  assert.equal(store.get('s1')?.control, undefined);

  // Repeating the same removal is a no-op.
  reset();
  assert.equal(store.applyServerControl('s1', null), false);
  assert.deepEqual(counters(), { structureCalls: 0, entityCalls: 0 });
});

test('a runningSource flip alone can change the running signal structurally', () => {
  const { store, counters, reset, upsert } = setup(
    row({ control: external('running'), turnEnded: true, runningSource: 'external' }),
  );
  const before = store.getStructureSnapshot();
  reset();

  // Same control, same turnEnded; only the owner changes, so the SDK busy
  // correction stops applying and the session now reads as running.
  upsert({ runningSource: 'terminal' });
  assert.deepEqual(counters(), { structureCalls: 1, entityCalls: 1 });
  assert.notEqual(store.getStructureSnapshot(), before);

  reset();
  // A non-running control whose runningSource changes keeps the signal.
  upsert({ control: external('idle'), runningSource: 'external' });
  reset();
  const idleSnapshot = store.getStructureSnapshot();
  upsert({ runningSource: 'terminal' });
  assert.deepEqual(counters(), { structureCalls: 0, entityCalls: 1 });
  assert.equal(store.getStructureSnapshot(), idleSnapshot);
});
