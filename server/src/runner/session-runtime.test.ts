import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-session-runtime-test-'));
const dataDir = path.join(stateDir, 'data');
fs.mkdirSync(dataDir, { recursive: true });
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_DATA_DIR = dataDir;
process.env.HERMIT_CONFIG_FILE = path.join(stateDir, 'config.json');

const { SessionRuntimeStore, runtimeStatePayload } = await import('./session-runtime.js');
const { RunnerDomain } = await import('./writeback.js');
const { readOutbox } = await import('./outbox.js');
const {
  initializeAppState,
  applyRuntimeState,
  getSessionState,
  setSessionAppliedEffort,
  setSessionContext,
  setSessionModeState,
  __flushStateQueueForTests,
} = await import('../state/app-state.js');

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

function tempDir(name: string): string {
  return fs.mkdtempSync(path.join(stateDir, `${name}-`));
}

const mode = { permissionMode: 'default' as const, planBaseMode: 'plan' as const, bypassAvailable: true };
const context = {
  usedTokens: 5,
  maxTokens: 50,
  percentage: 10,
  source: 'sdk' as const,
  contextAt: '2026-01-01T00:00:00.000Z',
};

test('session runtime seeds on first touch and persists monotonic versions', () => {
  const dir = tempDir('store');
  const file = path.join(dir, 'session-runtime.json');
  const seed = () => ({ mode, context, appliedEffort: 'high' });
  const store = new SessionRuntimeStore({ generation: 1, file, seed });
  assert.deepEqual(store.read('s1'), null);
  const initial = store.get('s1');
  assert.equal(initial.version, 0);
  assert.deepEqual(initial.mode, mode);
  assert.deepEqual(initial.context, context);
  assert.equal(initial.appliedEffort, 'high');
  assert.equal(fs.existsSync(file), false, 'reading a seed does not write');

  const v1 = store.updateMode('s1', { permissionMode: 'acceptEdits', planBaseMode: null, bypassAvailable: false });
  assert.equal(v1.version, 1);
  const v2 = store.updateContext('s1', null);
  assert.equal(v2.version, 2);
  const v3 = store.updateAppliedEffort('s1', 'max');
  assert.equal(v3.version, 3);
  assert.deepEqual(runtimeStatePayload(v3), {
    version: 3,
    mode: { permissionMode: 'acceptEdits', planBaseMode: null, bypassAvailable: false },
    context: null,
    appliedEffort: 'max',
    appliedFastMode: null,
    appliedUltracode: null,
  });

  const reloaded = new SessionRuntimeStore({
    generation: 1,
    file,
    seed: () => ({ mode: null, context: null, appliedEffort: null }),
  });
  const read = reloaded.get('s1');
  assert.equal(read.version, 3);
  assert.equal(read.mode?.permissionMode, 'acceptEdits');
  assert.equal(read.context, null);
  assert.equal(read.appliedEffort, 'max');
  const v4 = reloaded.updateAppliedEffort('s1', 'low');
  assert.equal(v4.version, 4);
  const stored = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    v: number;
    generation: number;
    sessions: Record<string, { version: number }>;
  };
  assert.equal(stored.v, 1);
  assert.equal(stored.generation, 1);
  assert.equal(stored.sessions['s1']!.version, 4);
});

test('session runtime ignores malformed files and invalid entries', () => {
  const dir = tempDir('malformed');
  const file = path.join(dir, 'session-runtime.json');
  fs.writeFileSync(file, '{not json');
  const store = new SessionRuntimeStore({
    generation: 2,
    file,
    seed: () => ({ mode: null, context: null, appliedEffort: null }),
  });
  assert.equal(store.get('s1').version, 0);
  fs.writeFileSync(
    file,
    JSON.stringify({
      v: 1,
      generation: 2,
      sessions: {
        good: { version: 2, mode, context, appliedEffort: 'high', updatedAt: '2026-01-01T00:00:00.000Z' },
        badVersion: { version: -1, mode: null, context: null, appliedEffort: null, updatedAt: 'x' },
        badMode: { version: 1, mode: { permissionMode: 'nope' }, context: null, appliedEffort: null, updatedAt: 'x' },
      },
    }),
  );
  store.reload();
  assert.equal(store.get('good').version, 2);
  assert.equal(store.read('badVersion'), null);
  assert.equal(store.read('badMode')?.mode, null);
});

test('default seed reads the API session state on first touch', async () => {
  initializeAppState();
  await setSessionModeState('seed-session', mode);
  await setSessionContext('seed-session', context);
  await setSessionAppliedEffort('seed-session', 'high');
  await __flushStateQueueForTests();
  const dir = tempDir('seed');
  const store = new SessionRuntimeStore({ generation: 1, file: path.join(dir, 'session-runtime.json') });
  const seeded = store.get('seed-session');
  assert.equal(seeded.version, 0);
  assert.deepEqual(seeded.mode, mode);
  assert.deepEqual(seeded.context, context);
  assert.equal(seeded.appliedEffort, 'high');
});

test('RunnerDomain writes session-runtime before emitting a full runtimeState snapshot', async () => {
  const dir = tempDir('domain');
  const domain = new RunnerDomain({
    generation: 4,
    dir,
    seed: () => ({ mode, context, appliedEffort: 'high' }),
  });
  await domain.setSessionMode('s1', { permissionMode: 'acceptEdits', planBaseMode: null, bypassAvailable: false });
  const runtimeFile = path.join(dir, 'session-runtime.json');
  const stored = JSON.parse(fs.readFileSync(runtimeFile, 'utf8')) as {
    sessions: Record<string, { version: number; mode: { permissionMode: string } }>;
  };
  assert.equal(stored.sessions['s1']!.version, 1);
  assert.equal(stored.sessions['s1']!.mode.permissionMode, 'acceptEdits');

  const read = readOutbox({
    outboxFile: domain.outbox.outboxFile,
    metaFile: domain.outbox.metaFile,
    generation: 4,
  });
  assert.equal(read.events.length, 1);
  assert.equal(read.events[0]!.type, 'session.runtimeState.changed');
  assert.equal(read.events[0]!.critical, true);
  assert.deepEqual(read.events[0]!.payload, {
    version: 1,
    mode: { permissionMode: 'acceptEdits', planBaseMode: null, bypassAvailable: false },
    context,
    appliedEffort: 'high',
    appliedFastMode: null,
    appliedUltracode: null,
  });

  await domain.setSessionContext('s1', null);
  const second = readOutbox({
    outboxFile: domain.outbox.outboxFile,
    metaFile: domain.outbox.metaFile,
    generation: 4,
  });
  assert.equal(second.events[1]!.seq, 2);
  assert.deepEqual(second.events[1]!.payload, {
    version: 2,
    mode: { permissionMode: 'acceptEdits', planBaseMode: null, bypassAvailable: false },
    context: null,
    appliedEffort: 'high',
    appliedFastMode: null,
    appliedUltracode: null,
  });
});

test('RunnerDomain merges best-effort events in a microtask without consuming seq', async () => {
  const dir = tempDir('best-effort');
  const domain = new RunnerDomain({
    generation: 1,
    dir,
    seed: () => ({ mode, context, appliedEffort: 'high' }),
  });
  domain.emit({ type: 'session.transcriptChanged', critical: false, payload: { sessionIds: ['a'] } });
  domain.emit({ type: 'session.transcriptChanged', critical: false, payload: { sessionIds: ['b'] } });
  domain.emit({
    type: 'session.activity',
    critical: false,
    sessionId: 's1',
    payload: { sessionId: 's1', activity: 1 },
  });
  // Nothing appended until the microtask runs.
  assert.equal(fs.existsSync(domain.outbox.outboxFile), false);
  await Promise.resolve();
  const afterMicrotask = readOutbox({
    outboxFile: domain.outbox.outboxFile,
    metaFile: domain.outbox.metaFile,
    generation: 1,
  });
  assert.equal(afterMicrotask.events.length, 2);
  assert.deepEqual(afterMicrotask.events[0]!.payload, { sessionIds: ['a', 'b'] });
  assert.deepEqual(afterMicrotask.events[1]!.payload, { sessionId: 's1', activity: 1 });

  domain.recordTurn('s1', 0.5, 20);
  const afterCritical = readOutbox({
    outboxFile: domain.outbox.outboxFile,
    metaFile: domain.outbox.metaFile,
    generation: 1,
  });
  assert.deepEqual(
    afterCritical.events.map((event) => event.seq),
    [1, 2, 3],
  );
  assert.equal(afterCritical.events[2]!.type, 'telemetry.turn');
});

test('missing session-runtime seeds its version from same-generation state so new changes still apply', async () => {
  initializeAppState();
  const sessionId = 'version-seed-session';
  await applyRuntimeState(sessionId, {
    generation: 1,
    version: 5,
    mode: { permissionMode: 'bypassPermissions', planBaseMode: null, bypassAvailable: true },
    context: null,
    appliedEffort: 'high',
  });
  await __flushStateQueueForTests();
  assert.equal(getSessionState(sessionId).permissionMode, 'bypassPermissions');
  assert.deepEqual(getSessionState(sessionId).runtimeStateVersion, { generation: 1, version: 5 });

  const dir = tempDir('version-missing');
  const file = path.join(dir, 'session-runtime.json');
  const store = new SessionRuntimeStore({ generation: 1, file });
  const seeded = store.get(sessionId);
  assert.equal(seeded.version, 5);
  assert.equal(seeded.mode?.permissionMode, 'bypassPermissions');
  assert.equal(seeded.appliedEffort, 'high');
  assert.equal(fs.existsSync(file), false, 'seeding does not write');

  const next = store.updateMode(sessionId, {
    permissionMode: 'default',
    planBaseMode: 'plan',
    bypassAvailable: true,
  });
  assert.equal(next.version, 6);
  await applyRuntimeState(sessionId, {
    generation: 1,
    version: next.version,
    mode: next.mode,
    context: next.context,
    appliedEffort: next.appliedEffort,
  });
  await __flushStateQueueForTests();
  assert.equal(getSessionState(sessionId).permissionMode, 'default');
  assert.deepEqual(getSessionState(sessionId).runtimeStateVersion, { generation: 1, version: 6 });

  // A new generation still starts from 0 (ordering is by generation first).
  const nextGenDir = tempDir('version-next-gen');
  const nextGen = new SessionRuntimeStore({
    generation: 2,
    file: path.join(nextGenDir, 'session-runtime.json'),
  });
  assert.equal(nextGen.get(sessionId).version, 0);
  assert.equal(
    nextGen.updateMode(sessionId, { permissionMode: 'acceptEdits', planBaseMode: null, bypassAvailable: false })
      .version,
    1,
  );
});

test('a corrupt session-runtime file is quarantined and seeded from state version', async () => {
  initializeAppState();
  const sessionId = 'version-corrupt-session';
  await applyRuntimeState(sessionId, {
    generation: 1,
    version: 7,
    mode: { permissionMode: 'bypassPermissions', planBaseMode: null, bypassAvailable: true },
    context: null,
    appliedEffort: 'med',
  });
  await __flushStateQueueForTests();
  assert.deepEqual(getSessionState(sessionId).runtimeStateVersion, { generation: 1, version: 7 });

  const dir = tempDir('version-corrupt');
  const file = path.join(dir, 'session-runtime.json');
  fs.writeFileSync(file, '{not json');
  const logs: Array<{ event: string; fields: Record<string, unknown> }> = [];
  const log = {
    warn(event: string, fields: Record<string, unknown>) {
      logs.push({ event, fields });
    },
  };
  const store = new SessionRuntimeStore({ generation: 1, file, log: log as never });
  const seeded = store.get(sessionId);
  assert.equal(seeded.version, 7);
  assert.equal(seeded.mode?.permissionMode, 'bypassPermissions');

  const backups = fs.readdirSync(dir).filter((name) => name.startsWith('session-runtime.json.corrupt-'));
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, backups[0]!), 'utf8'), '{not json');
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(
    logs.filter((item) => item.event === 'runner_session_runtime_corrupt').map((item) => item.fields),
    [{ generation: 1, result: 'quarantined' }],
  );

  const next = store.updateMode(sessionId, {
    permissionMode: 'default',
    planBaseMode: null,
    bypassAvailable: true,
  });
  assert.equal(next.version, 8);
  await applyRuntimeState(sessionId, {
    generation: 1,
    version: next.version,
    mode: next.mode,
    context: next.context,
    appliedEffort: next.appliedEffort,
  });
  await __flushStateQueueForTests();
  assert.equal(getSessionState(sessionId).permissionMode, 'default');
  assert.deepEqual(getSessionState(sessionId).runtimeStateVersion, { generation: 1, version: 8 });
});

test('RunnerDomain persistEffort bumps version only when applied effort changes', async () => {
  const dir = tempDir('effort');
  const domain = new RunnerDomain({
    generation: 1,
    dir,
    seed: () => ({ mode, context, appliedEffort: 'high' }),
  });
  domain.persistEffort('s1', { preferredEffort: 'low', effort: 'high' });
  await Promise.resolve();
  let read = readOutbox({
    outboxFile: domain.outbox.outboxFile,
    metaFile: domain.outbox.metaFile,
    generation: 1,
  });
  assert.deepEqual(
    read.events.map((event) => event.type),
    ['session.effort.changed'],
  );
  assert.deepEqual(read.events[0]!.payload, { preferredEffort: 'low', effort: 'high' });
  assert.equal(domain.sessionRuntime.get('s1').version, 0);

  domain.persistEffort('s1', { preferredEffort: 'med', effort: 'max' });
  await Promise.resolve();
  read = readOutbox({
    outboxFile: domain.outbox.outboxFile,
    metaFile: domain.outbox.metaFile,
    generation: 1,
  });
  assert.deepEqual(
    read.events.map((event) => event.type),
    ['session.effort.changed', 'session.runtimeState.changed', 'session.effort.changed'],
  );
  assert.deepEqual(read.events[1]!.payload, {
    version: 1,
    mode,
    context,
    appliedEffort: 'max',
    appliedFastMode: null,
    appliedUltracode: null,
  });
  assert.deepEqual(read.events[2]!.payload, { preferredEffort: 'med', effort: 'max', version: 1 });
});

test('RunnerDomain persistOptions bumps version only when applied options change', async () => {
  const dir = tempDir('options');
  const domain = new RunnerDomain({
    generation: 1,
    dir,
    seed: () => ({ mode, context, appliedEffort: 'high', appliedFastMode: false, appliedUltracode: false }),
  });
  domain.persistOptions('s1', { preferredFastMode: true, fastMode: false });
  await Promise.resolve();
  let read = readOutbox({
    outboxFile: domain.outbox.outboxFile,
    metaFile: domain.outbox.metaFile,
    generation: 1,
  });
  assert.deepEqual(
    read.events.map((event) => event.type),
    ['session.options.changed'],
  );
  assert.deepEqual(read.events[0]!.payload, { preferredFastMode: true, fastMode: false });
  assert.equal(domain.sessionRuntime.get('s1').version, 0);

  domain.persistOptions('s1', {
    preferredFastMode: true,
    fastMode: true,
    preferredUltracode: true,
    ultracode: true,
  });
  await Promise.resolve();
  read = readOutbox({
    outboxFile: domain.outbox.outboxFile,
    metaFile: domain.outbox.metaFile,
    generation: 1,
  });
  assert.deepEqual(
    read.events.map((event) => event.type),
    ['session.options.changed', 'session.runtimeState.changed', 'session.options.changed'],
  );
  assert.deepEqual(read.events[1]!.payload, {
    version: 1,
    mode,
    context,
    appliedEffort: 'high',
    appliedFastMode: true,
    appliedUltracode: true,
  });
  assert.deepEqual(read.events[2]!.payload, {
    preferredFastMode: true,
    fastMode: true,
    preferredUltracode: true,
    ultracode: true,
    version: 1,
  });
});
