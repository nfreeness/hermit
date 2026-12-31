import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { RunnerIdleInput } from './idle.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-idle-test-'));
process.env.HERMIT_STATE_DIR = root;
process.env.HERMIT_DATA_DIR = root;
const { ExportActivity, countUnackedCriticalOutbox, evaluateRunnerIdle, readRevokePendingCount } = await import(
  './idle.js'
);

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

function idleInput(overrides: Partial<RunnerIdleInput> = {}): RunnerIdleInput {
  return {
    activeRuns: 0,
    backgroundTasks: 0,
    monitorObligations: 0,
    pendingCards: 0,
    queuedMessages: 0,
    terminals: 0,
    activeExports: 0,
    activeResyncs: 0,
    revokePending: 0,
    unackedCriticalOutbox: 0,
    ...overrides,
  };
}

function tempDir(name: string): string {
  return fs.mkdtempSync(path.join(root, `${name}-`));
}

test('all-zero input is strictly idle and GC-eligible', () => {
  const decision = evaluateRunnerIdle(idleInput());
  assert.equal(decision.canExitIdle, true);
  assert.equal(decision.canExitWithUnackedOutbox, false);
  assert.equal(decision.canExit, true);
  assert.equal(decision.canGc, true);
  assert.deepEqual(decision.reasons, []);
});

const criteria: Array<[keyof RunnerIdleInput, string]> = [
  ['activeRuns', 'active_runs'],
  ['backgroundTasks', 'background_tasks'],
  ['monitorObligations', 'monitor_obligations'],
  ['pendingCards', 'pending_cards'],
  ['queuedMessages', 'queued_messages'],
  ['terminals', 'terminals'],
  ['activeExports', 'active_exports'],
  ['activeResyncs', 'active_resyncs'],
  ['revokePending', 'revoke_pending'],
  ['unackedCriticalOutbox', 'unacked_critical_outbox'],
];

for (const [field, code] of criteria) {
  test(`criterion ${code} alone blocks strict idle exit`, () => {
    const decision = evaluateRunnerIdle(idleInput({ [field]: 1 }));
    assert.equal(decision.canExitIdle, false);
    if (code === 'unacked_critical_outbox') {
      assert.equal(decision.canExitWithUnackedOutbox, true);
      assert.equal(decision.canExit, true);
    } else {
      assert.equal(decision.canExit, false);
    }
    assert.equal(decision.canGc, false);
    assert.deepEqual(decision.reasons, [{ code, count: 1 }]);
  });
}

test('unacked critical outbox allows exit but forbids GC', () => {
  const decision = evaluateRunnerIdle(idleInput({ unackedCriticalOutbox: 3 }));
  assert.equal(decision.canExitIdle, false);
  assert.equal(decision.canExitWithUnackedOutbox, true);
  assert.equal(decision.canExit, true);
  assert.equal(decision.canGc, false);
  assert.deepEqual(decision.reasons, [{ code: 'unacked_critical_outbox', count: 3 }]);
});

test('unacked outbox with any other blocker cannot exit', () => {
  const decision = evaluateRunnerIdle(idleInput({ unackedCriticalOutbox: 1, queuedMessages: 2 }));
  assert.equal(decision.canExitIdle, false);
  assert.equal(decision.canExitWithUnackedOutbox, false);
  assert.equal(decision.canExit, false);
  assert.equal(decision.canGc, false);
  assert.deepEqual(decision.reasons, [
    { code: 'queued_messages', count: 2 },
    { code: 'unacked_critical_outbox', count: 1 },
  ]);
});

test('a non-empty queue is never idle even when runs/terminals are zero', () => {
  const decision = evaluateRunnerIdle(idleInput({ queuedMessages: 1 }));
  assert.equal(decision.canExitIdle, false);
  assert.equal(decision.canExitWithUnackedOutbox, false);
  assert.equal(decision.canExit, false);
  assert.deepEqual(decision.reasons, [{ code: 'queued_messages', count: 1 }]);
});

test('combined blockers report every reason in fixed order and ignore invalid counts', () => {
  const decision = evaluateRunnerIdle(
    idleInput({
      terminals: 2,
      activeRuns: 1,
      queuedMessages: Number.NaN,
      backgroundTasks: -3,
      pendingCards: 1,
    }),
  );
  assert.equal(decision.canExit, false);
  assert.deepEqual(decision.reasons, [
    { code: 'active_runs', count: 1 },
    { code: 'pending_cards', count: 1 },
    { code: 'terminals', count: 2 },
  ]);
});

test('ExportActivity tracks nested streams and release is idempotent', () => {
  const activity = new ExportActivity();
  assert.equal(activity.count(), 0);
  const first = activity.enter();
  const second = activity.enter();
  assert.equal(activity.count(), 2);
  first();
  first();
  assert.equal(activity.count(), 1);
  second();
  assert.equal(activity.count(), 0);
});

test('readRevokePendingCount understands empty, list, item and map files', async () => {
  const dir = tempDir('revoke');
  assert.equal(await readRevokePendingCount(dir), 0);
  fs.mkdirSync(path.join(dir, 'runtime'), { recursive: true });
  const file = path.join(dir, 'runtime', 'revoke-pending.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, pending: [{ deviceId: 'd1' }, { deviceId: 'd2' }] }));
  assert.equal(await readRevokePendingCount(dir), 2);
  fs.writeFileSync(file, JSON.stringify([{ deviceId: 'd1' }]));
  assert.equal(await readRevokePendingCount(dir), 1);
  fs.writeFileSync(file, JSON.stringify({ deviceId: 'd1' }));
  assert.equal(await readRevokePendingCount(dir), 1);
  fs.writeFileSync(file, JSON.stringify({ deviceA: {}, deviceB: {} }));
  assert.equal(await readRevokePendingCount(dir), 2);
  fs.writeFileSync(file, JSON.stringify({ version: 1 }));
  assert.equal(await readRevokePendingCount(dir), 0);
  fs.writeFileSync(file, '{not json');
  assert.equal(await readRevokePendingCount(dir), 1);
});

test('countUnackedCriticalOutbox counts critical events past appliedCriticalSeq and memory buffer', async () => {
  const stateDir = tempDir('outbox');
  const genDir = path.join(stateDir, 'runner', '2');
  fs.mkdirSync(genDir, { recursive: true });
  const events = [
    {
      v: 1,
      eventId: 'e1',
      generation: 2,
      seq: 1,
      type: 'turn',
      critical: true,
      payload: {},
      createdAt: '2026-01-01T00:00:00Z',
    },
    {
      v: 1,
      eventId: 'e2',
      generation: 2,
      seq: 2,
      type: 'session.activity',
      critical: false,
      payload: {},
      createdAt: '2026-01-01T00:00:01Z',
    },
    {
      v: 1,
      eventId: 'e3',
      generation: 2,
      seq: 3,
      type: 'turn',
      critical: true,
      payload: {},
      createdAt: '2026-01-01T00:00:02Z',
    },
  ];
  fs.writeFileSync(path.join(genDir, 'outbox.jsonl'), `${events.map((event) => JSON.stringify(event)).join('\n')}\n`);
  fs.writeFileSync(
    path.join(genDir, 'outbox.meta.json'),
    JSON.stringify({ v: 1, generation: 2, lastSeq: 3, compactedThroughSeq: 0, updatedAt: '2026-01-01T00:00:02Z' }),
  );
  const ackFile = path.join(stateDir, 'runner-outbox-ack.json');

  assert.equal(await countUnackedCriticalOutbox({ stateDir, generation: 2 }), 2);
  fs.writeFileSync(
    ackFile,
    JSON.stringify({
      v: 1,
      generations: {
        '2': { appliedSeq: 0, appliedCriticalSeq: 2, recentEventIds: [], updatedAt: '2026-01-01T00:00:03Z' },
      },
    }),
  );
  assert.equal(await countUnackedCriticalOutbox({ stateDir, generation: 2 }), 1);
  assert.equal(await countUnackedCriticalOutbox({ stateDir, generation: 2, pendingCritical: 2 }), 3);
  fs.writeFileSync(
    ackFile,
    JSON.stringify({
      v: 1,
      generations: {
        '2': { appliedSeq: 3, appliedCriticalSeq: 3, recentEventIds: [], updatedAt: '2026-01-01T00:00:04Z' },
      },
    }),
  );
  assert.equal(await countUnackedCriticalOutbox({ stateDir, generation: 2 }), 0);
  fs.writeFileSync(ackFile, '{corrupt');
  assert.equal(await countUnackedCriticalOutbox({ stateDir, generation: 2 }), 2);
  assert.equal(await countUnackedCriticalOutbox({ stateDir, generation: 99 }), 0);
});
