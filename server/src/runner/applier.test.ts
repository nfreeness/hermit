import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { ContextUsage } from '@hermit/protocol';
import type { Logger } from '../logging/logger.js';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-applier-test-'));
const dataDir = path.join(stateDir, 'data');
fs.mkdirSync(dataDir, { recursive: true });
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_DATA_DIR = dataDir;
process.env.HERMIT_CONFIG_FILE = path.join(stateDir, 'config.json');

const { OutboxConsumer, createCoreOutboxHandlers, readOutboxAckFile } = await import('./applier.js');
const { RunnerOutbox, readOutboxMeta } = await import('./outbox.js');
const { recordTurn, getTelemetry, __resetTelemetryForTests } = await import('../state/telemetry.js');
const { recordTurnDuration, flushTurnDurations, readTurnDurations, loadTurnDurations } = await import(
  '../state/turn-durations.js'
);
const {
  applyRuntimeState,
  applySessionEffort,
  applySessionOptions,
  getSessionState,
  initializeAppState,
  __flushStateQueueForTests,
} = await import('../state/app-state.js');
const { PromptStore } = await import('../agent/system-prompts.js');
const { DATA_DIR, STATE_FILE } = await import('../config.js');
type OutboxHandler = import('./applier.js').OutboxHandler;
type OutboxEnvelope = import('./outbox.js').OutboxEnvelope;

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

function makeCase(generation = 1): {
  dir: string;
  outboxFile: string;
  metaFile: string;
  ackFile: string;
  outbox: InstanceType<typeof RunnerOutbox>;
} {
  const dir = fs.mkdtempSync(path.join(stateDir, 'case-'));
  const outboxFile = path.join(dir, 'outbox.jsonl');
  const metaFile = path.join(dir, 'outbox.meta.json');
  const ackFile = path.join(dir, 'runner-outbox-ack.json');
  const outbox = new RunnerOutbox({ generation, outboxFile, metaFile });
  return { dir, outboxFile, metaFile, ackFile, outbox };
}

function captureLog(): { log: Logger; events: Array<{ event: string; fields: Record<string, unknown> }> } {
  const events: Array<{ event: string; fields: Record<string, unknown> }> = [];
  const log = {
    warn(event: string, fields: Record<string, unknown>) {
      events.push({ event, fields });
    },
  } as unknown as Logger;
  return { log, events };
}

function coreHandlers(promptStore: InstanceType<typeof PromptStore>, saveSpy?: () => void) {
  return createCoreOutboxHandlers({
    recordTurn: (sessionId, costUsd, durationMs, eventId) => recordTurn(sessionId, costUsd, durationMs, eventId),
    recordTurnDuration: async (sessionId, turnId, workedMs) => {
      recordTurnDuration(sessionId, turnId, workedMs);
      await flushTurnDurations();
    },
    applyRuntimeState: (sessionId, input) =>
      applyRuntimeState(sessionId, { ...input, context: input.context as ContextUsage | null }),
    applySessionEffort: (sessionId, input) => applySessionEffort(sessionId, input),
    applySessionOptions: (sessionId, input) => applySessionOptions(sessionId, input),
    savePromptBinding: (sessionId, binding) => {
      saveSpy?.();
      promptStore.saveBinding(sessionId, binding as never);
    },
  });
}

test('applies events in seq order, writes ack only after business persistence, then compacts', async () => {
  const c = makeCase();
  c.outbox.publish({ type: 'a', critical: true, payload: { n: 1 } });
  c.outbox.publish({ type: 'b', critical: true, payload: { n: 2 } });
  c.outbox.publish({ type: 'c', critical: false, payload: { n: 3 } });
  const order: string[] = [];
  const compacted: number[] = [];
  const consumer = new OutboxConsumer({
    generation: 1,
    outboxFile: c.outboxFile,
    metaFile: c.metaFile,
    ackFile: c.ackFile,
    handlers: {
      a: () => {
        order.push('a');
        const ack = readOutboxAckFile(c.ackFile).generations['1'];
        assert.equal(ack?.appliedSeq ?? 0, 0, 'ack must not advance before the handler runs');
      },
      b: () => {
        order.push('b');
      },
      c: () => {
        order.push('c');
      },
    },
    hooks: {
      afterApplyBeforeAck: (event) => {
        const ack = readOutboxAckFile(c.ackFile).generations['1'];
        assert.equal(ack?.appliedSeq ?? 0, event.seq - 1, 'ack still points at the previous event');
      },
    },
    compact: (appliedSeq) => {
      compacted.push(appliedSeq);
      c.outbox.compact(appliedSeq);
    },
  });
  const summary = await consumer.drain();
  assert.deepEqual(order, ['a', 'b', 'c']);
  assert.deepEqual(summary, {
    generation: 1,
    applied: 3,
    skipped: 0,
    appliedSeq: 3,
    appliedCriticalSeq: 2,
    closed: false,
  });
  const ack = readOutboxAckFile(c.ackFile).generations['1']!;
  assert.equal(ack.appliedSeq, 3);
  assert.equal(ack.appliedCriticalSeq, 2);
  assert.deepEqual(ack.recentEventIds, ['1-1', '1-2', '1-3']);
  assert.equal(ack.closed, undefined);
  assert.deepEqual(compacted, [3]);
  assert.equal(fs.readFileSync(c.outboxFile, 'utf8'), '');
  assert.equal(readOutboxMeta(c.metaFile, 1).compactedThroughSeq, 3);
});

test('telemetry crash between business write and ack replays without double counting', async () => {
  fs.rmSync(path.join(stateDir, 'telemetry.json'), { force: true });
  __resetTelemetryForTests();
  const c = makeCase();
  c.outbox.publish({
    type: 'telemetry.turn',
    critical: true,
    sessionId: 's1',
    payload: { sessionId: 's1', costUsd: 0.1, durationMs: 10 },
  });
  c.outbox.publish({
    type: 'telemetry.turn',
    critical: true,
    sessionId: 's1',
    payload: { sessionId: 's1', costUsd: 0.2, durationMs: 20 },
  });
  const promptStore = new PromptStore();
  const handlers = coreHandlers(promptStore);
  let crashed = false;
  const first = new OutboxConsumer({
    generation: 1,
    outboxFile: c.outboxFile,
    metaFile: c.metaFile,
    ackFile: c.ackFile,
    handlers,
    hooks: {
      afterApplyBeforeAck: () => {
        if (!crashed) {
          crashed = true;
          throw new Error('crash after telemetry write before ack');
        }
      },
    },
  });
  await assert.rejects(() => first.drain(), /crash after telemetry write/);
  assert.equal(readOutboxAckFile(c.ackFile).generations['1']?.appliedSeq ?? 0, 0);
  const afterCrash = JSON.parse(fs.readFileSync(path.join(stateDir, 'telemetry.json'), 'utf8')) as {
    turns: number;
    totalCostUsd: number;
    appliedEventIds: string[];
  };
  assert.equal(afterCrash.turns, 1);
  assert.equal(afterCrash.totalCostUsd, 0.1);
  assert.deepEqual(afterCrash.appliedEventIds, ['1-1']);

  // Simulate an API restart: fresh module cache and a fresh consumer replay
  // from the same ack file.
  __resetTelemetryForTests();
  const second = new OutboxConsumer({
    generation: 1,
    outboxFile: c.outboxFile,
    metaFile: c.metaFile,
    ackFile: c.ackFile,
    handlers,
  });
  const summary = await second.drain();
  assert.equal(summary.applied, 2);
  const telemetry = getTelemetry();
  assert.equal(telemetry.turns, 2);
  assert.ok(Math.abs(telemetry.totalCostUsd - 0.3) < 1e-9);
  const finalFile = JSON.parse(fs.readFileSync(path.join(stateDir, 'telemetry.json'), 'utf8')) as {
    turns: number;
    appliedEventIds: string[];
  };
  assert.equal(finalFile.turns, 2);
  assert.deepEqual(finalFile.appliedEventIds, ['1-1', '1-2']);
});

test('turn duration overwrites by sessionId+turnId and replay is idempotent', async () => {
  fs.rmSync(path.join(dataDir, 'turn-durations.json'), { force: true });
  await loadTurnDurations();
  const c = makeCase();
  c.outbox.publish({
    type: 'turnDuration.record',
    critical: true,
    sessionId: 's-dur',
    payload: { sessionId: 's-dur', turnId: 't1', workedMs: 100 },
  });
  c.outbox.publish({
    type: 'turnDuration.record',
    critical: true,
    sessionId: 's-dur',
    payload: { sessionId: 's-dur', turnId: 't1', workedMs: 250 },
  });
  const promptStore = new PromptStore();
  const handlers = coreHandlers(promptStore);
  await new OutboxConsumer({
    generation: 1,
    outboxFile: c.outboxFile,
    metaFile: c.metaFile,
    ackFile: c.ackFile,
    handlers,
  }).drain();
  assert.deepEqual(readTurnDurations('s-dur'), { t1: 250 });

  // Drop the ack file and replay the same events: the value is overwritten
  // with the same result instead of accumulating.
  fs.rmSync(c.ackFile, { force: true });
  await new OutboxConsumer({
    generation: 1,
    outboxFile: c.outboxFile,
    metaFile: c.metaFile,
    ackFile: c.ackFile,
    handlers,
  }).drain();
  assert.deepEqual(readTurnDurations('s-dur'), { t1: 250 });
});

test('runtimeState applies by (generation, version) and effort.changed never beats a newer runtimeState', async () => {
  initializeAppState();
  const c = makeCase(1);
  const context: ContextUsage = {
    usedTokens: 10,
    maxTokens: 100,
    percentage: 10,
    source: 'sdk',
    contextAt: '2026-01-01T00:00:00.000Z',
  };
  const runtimeState = (
    version: number,
    mode: { permissionMode: string; planBaseMode: string | null; bypassAvailable: boolean } | null,
    appliedEffort: string | null,
    ctx: ContextUsage | null,
  ) => ({
    type: 'session.runtimeState.changed',
    critical: true,
    sessionId: 's-runtime',
    payload: { version, mode, context: ctx, appliedEffort },
  });
  c.outbox.publish(
    runtimeState(2, { permissionMode: 'default', planBaseMode: 'plan', bypassAvailable: true }, 'high', context),
  );
  c.outbox.publish(
    runtimeState(1, { permissionMode: 'bypassPermissions', planBaseMode: null, bypassAvailable: false }, 'low', null),
  );
  c.outbox.publish(
    runtimeState(2, { permissionMode: 'bypassPermissions', planBaseMode: null, bypassAvailable: false }, 'low', null),
  );
  c.outbox.publish({
    type: 'session.effort.changed',
    critical: true,
    sessionId: 's-runtime',
    payload: { preferredEffort: 'low', effort: 'stale', generation: 1, version: 2 },
  });
  c.outbox.publish(
    runtimeState(3, { permissionMode: 'acceptEdits', planBaseMode: null, bypassAvailable: false }, 'max', null),
  );
  c.outbox.publish({
    type: 'session.effort.changed',
    critical: true,
    sessionId: 's-runtime',
    payload: { preferredEffort: 'med', effort: 'lower', generation: 1, version: 3 },
  });
  c.outbox.publish({
    type: 'session.effort.changed',
    critical: true,
    sessionId: 's-runtime',
    payload: { preferredEffort: 'x', effort: 'y', generation: 1, version: 4 },
  });
  c.outbox.publish(
    runtimeState(4, { permissionMode: 'acceptEdits', planBaseMode: null, bypassAvailable: false }, 'z', null),
  );

  const promptStore = new PromptStore();
  const handlers = coreHandlers(promptStore);
  await new OutboxConsumer({
    generation: 1,
    outboxFile: c.outboxFile,
    metaFile: c.metaFile,
    ackFile: c.ackFile,
    handlers,
  }).drain();
  await __flushStateQueueForTests();

  let state = getSessionState('s-runtime');
  assert.equal(state.permissionMode, 'acceptEdits');
  assert.equal(state.planBaseMode, null);
  assert.equal(state.bypassAvailable, false);
  assert.equal(state.context, null);
  assert.equal(state.effort, 'z');
  assert.equal(state.preferredEffort, 'x');
  assert.deepEqual(state.runtimeStateVersion, { generation: 1, version: 4 });

  // A newer generation starts at version 1 and is accepted.
  const gen2 = makeCase(2);
  gen2.outbox.publish({
    type: 'session.runtimeState.changed',
    critical: true,
    sessionId: 's-runtime',
    payload: {
      version: 1,
      mode: { permissionMode: 'plan', planBaseMode: null, bypassAvailable: true },
      context: null,
      appliedEffort: 'gen2',
    },
  });
  await new OutboxConsumer({
    generation: 2,
    outboxFile: gen2.outboxFile,
    metaFile: gen2.metaFile,
    ackFile: c.ackFile,
    handlers,
  }).drain();
  await __flushStateQueueForTests();
  state = getSessionState('s-runtime');
  assert.equal(state.permissionMode, 'plan');
  assert.equal(state.effort, 'gen2');
  assert.deepEqual(state.runtimeStateVersion, { generation: 2, version: 1 });

  // A higher version from the older generation is ignored.
  c.outbox.publish(
    runtimeState(9, { permissionMode: 'bypassPermissions', planBaseMode: null, bypassAvailable: false }, 'old', null),
  );
  await new OutboxConsumer({
    generation: 1,
    outboxFile: c.outboxFile,
    metaFile: c.metaFile,
    ackFile: c.ackFile,
    handlers,
  }).drain();
  await __flushStateQueueForTests();
  state = getSessionState('s-runtime');
  assert.equal(state.permissionMode, 'plan');
  assert.equal(state.effort, 'gen2');
  assert.deepEqual(state.runtimeStateVersion, { generation: 2, version: 1 });

  const disk = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) as {
    sessions: Record<string, { runtimeStateVersion?: unknown; effort?: string; permissionMode?: string }>;
  };
  assert.deepEqual(disk.sessions['s-runtime']!.runtimeStateVersion, { generation: 2, version: 1 });
  assert.equal(disk.sessions['s-runtime']!.effort, 'gen2');
  assert.equal(disk.sessions['s-runtime']!.permissionMode, 'plan');
});

test('runtimeState keeps an older generation from overwriting a newer snapshot', async () => {
  initializeAppState();
  const newer = makeCase(3);
  newer.outbox.publish({
    type: 'session.runtimeState.changed',
    critical: true,
    sessionId: 's-old',
    payload: {
      version: 5,
      mode: { permissionMode: 'default', planBaseMode: null, bypassAvailable: false },
      context: null,
      appliedEffort: 'high',
    },
  });
  const older = makeCase(2);
  older.outbox.publish({
    type: 'session.runtimeState.changed',
    critical: true,
    sessionId: 's-old',
    payload: {
      version: 7,
      mode: { permissionMode: 'bypassPermissions', planBaseMode: null, bypassAvailable: true },
      context: null,
      appliedEffort: 'low',
    },
  });
  const promptStore = new PromptStore();
  const handlers = coreHandlers(promptStore);
  await new OutboxConsumer({
    generation: 3,
    outboxFile: newer.outboxFile,
    metaFile: newer.metaFile,
    ackFile: newer.ackFile,
    handlers,
  }).drain();
  await new OutboxConsumer({
    generation: 2,
    outboxFile: older.outboxFile,
    metaFile: older.metaFile,
    ackFile: newer.ackFile,
    handlers,
  }).drain();
  await __flushStateQueueForTests();
  const state = getSessionState('s-old');
  assert.equal(state.permissionMode, 'default');
  assert.equal(state.effort, 'high');
  assert.deepEqual(state.runtimeStateVersion, { generation: 3, version: 5 });
});

test('session.options.changed applies preferences and version-gated applied values', async () => {
  initializeAppState();
  const c = makeCase(1);
  c.outbox.publish({
    type: 'session.options.changed',
    critical: true,
    sessionId: 's-opts',
    payload: { preferredFastMode: true, fastMode: true, preferredUltracode: false, ultracode: false, version: 2 },
  });
  c.outbox.publish({
    type: 'session.runtimeState.changed',
    critical: true,
    sessionId: 's-opts',
    payload: {
      version: 2,
      mode: null,
      context: null,
      appliedEffort: null,
      appliedFastMode: true,
      appliedUltracode: false,
    },
  });
  c.outbox.publish({
    type: 'session.options.changed',
    critical: true,
    sessionId: 's-opts',
    payload: { preferredFastMode: null, fastMode: false, ultracode: true, version: 1 },
  });
  const handlers = coreHandlers(new PromptStore());
  await new OutboxConsumer({
    generation: 1,
    outboxFile: c.outboxFile,
    metaFile: c.metaFile,
    ackFile: c.ackFile,
    handlers,
  }).drain();
  await __flushStateQueueForTests();
  const state = getSessionState('s-opts');
  assert.equal(state.preferredFastMode, null);
  assert.equal(state.fastMode, true);
  assert.equal(state.preferredUltracode, false);
  assert.equal(state.ultracode, false);
});

test('prompt binding writes through the API store and dedupes on sessionId+runId+turn', async () => {
  const c = makeCase();
  const binding = {
    backend: 'claude-code',
    kind: 'custom',
    promptId: 'p1',
    textHash: 'a'.repeat(64),
    createdAt: '2026-01-01T00:00:00.000Z',
  };
  for (let i = 0; i < 2; i += 1) {
    c.outbox.publish({
      type: 'session.promptBinding.changed',
      critical: true,
      sessionId: 's-prompt',
      runId: 'r1',
      payload: { sessionId: 's-prompt', backend: 'claude-code', binding, runId: 'r1', turn: 't1' },
    });
  }
  const promptStore = new PromptStore();
  let saves = 0;
  const handlers = coreHandlers(promptStore, () => {
    saves += 1;
  });
  const summary = await new OutboxConsumer({
    generation: 1,
    outboxFile: c.outboxFile,
    metaFile: c.metaFile,
    ackFile: c.ackFile,
    handlers,
  }).drain();
  assert.equal(saves, 1, 'the second event shares the natural key and is skipped');
  assert.equal(summary.appliedSeq, 2);
  const file = path.join(DATA_DIR, 'prompt-bindings', 's-prompt.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), binding);
});

test('run.turnEnd dedupes on runId+turnId across different event ids', async () => {
  const c = makeCase();
  for (let i = 0; i < 2; i += 1) {
    c.outbox.publish({
      type: 'run.turnEnd',
      critical: true,
      sessionId: 's1',
      runId: 'run-1',
      payload: { sessionId: 's1', runId: 'run-1', turnId: 'turn-1', aborted: false },
    });
  }
  c.outbox.publish({
    type: 'run.turnEnd',
    critical: true,
    sessionId: 's1',
    runId: 'run-1',
    payload: { sessionId: 's1', runId: 'run-1', turnId: 'turn-2', aborted: false },
  });
  const seen: string[] = [];
  const extra: Record<string, OutboxHandler> = {
    'run.turnEnd': (event: OutboxEnvelope) => {
      seen.push((event.payload as { turnId: string }).turnId);
    },
  };
  await new OutboxConsumer({
    generation: 1,
    outboxFile: c.outboxFile,
    metaFile: c.metaFile,
    ackFile: c.ackFile,
    handlers: {},
    extraHandlers: extra,
  }).drain();
  assert.deepEqual(seen, ['turn-1', 'turn-2']);
});

test('missing ack uses compactedThroughSeq as baseline and never re-applies the compacted prefix', async () => {
  const c = makeCase();
  for (let i = 0; i < 3; i += 1) {
    c.outbox.publish({ type: 'x', critical: true, payload: { i } });
  }
  // Simulate a crash between writing meta and rewriting outbox.jsonl: the
  // file still has seq 1..3 while meta says <=2 is compacted, and the ack
  // file is missing.
  fs.writeFileSync(
    c.metaFile,
    `${JSON.stringify({ v: 1, generation: 1, lastSeq: 3, compactedThroughSeq: 2, updatedAt: new Date().toISOString() })}\n`,
  );
  const seen: number[] = [];
  await new OutboxConsumer({
    generation: 1,
    outboxFile: c.outboxFile,
    metaFile: c.metaFile,
    ackFile: c.ackFile,
    handlers: {
      x: (event) => {
        seen.push(event.seq);
      },
    },
  }).drain();
  assert.deepEqual(seen, [3]);
  const ack = readOutboxAckFile(c.ackFile).generations['1']!;
  assert.equal(ack.appliedSeq, 3);
  assert.equal(ack.appliedCriticalSeq, 3);
  assert.deepEqual(ack.recentEventIds, ['1-3']);
});

test('corrupt gap waits while live and is recorded as skipped only for retired/dead at EOF', async () => {
  const c = makeCase();
  for (let i = 0; i < 3; i += 1) {
    c.outbox.publish({ type: 'x', critical: true, payload: { i } });
  }
  const original = fs.readFileSync(c.outboxFile, 'utf8').split('\n').filter(Boolean);
  fs.writeFileSync(c.outboxFile, `${original[0]}\n{not valid json\n${original[2]}\n`);
  const { log, events } = captureLog();
  const seen: number[] = [];
  const handlers: Record<string, OutboxHandler> = {
    x: (event) => {
      seen.push(event.seq);
    },
  };
  const consumer = new OutboxConsumer({
    generation: 1,
    outboxFile: c.outboxFile,
    metaFile: c.metaFile,
    ackFile: c.ackFile,
    handlers,
    log,
  });
  const live = await consumer.drain();
  assert.deepEqual(seen, [1]);
  assert.equal(live.appliedSeq, 1);
  assert.equal(live.closed, false);
  assert.equal(readOutboxAckFile(c.ackFile).generations['1']!.skipped, undefined);
  assert.ok(events.some((item) => item.event === 'runner_outbox_gap' && item.fields.fromSeq === 2));

  const terminal = await consumer.drain({ generationState: 'retired' });
  assert.deepEqual(seen, [1, 3]);
  assert.equal(terminal.appliedSeq, 3);
  assert.equal(terminal.skipped, 1);
  assert.equal(terminal.closed, true);
  const ack = readOutboxAckFile(c.ackFile).generations['1']!;
  assert.deepEqual(ack.skipped, [{ fromSeq: 2, toSeq: 2, reason: 'corrupt_or_truncated' }]);
  assert.equal(ack.closed?.observedThroughSeq, 3);
  assert.ok(events.some((item) => item.event === 'runner_outbox_skipped' && item.fields.fromSeq === 2));
});

test('truncated tail is ignored while live and becomes a skipped gap only for dead generations', async () => {
  const c = makeCase();
  for (let i = 0; i < 3; i += 1) {
    c.outbox.publish({ type: 'x', critical: true, payload: { i } });
  }
  const text = fs.readFileSync(c.outboxFile, 'utf8');
  const lines = text.split('\n').filter(Boolean);
  fs.writeFileSync(c.outboxFile, `${lines[0]}\n${lines[1]}\n${lines[2]!.slice(0, 12)}`);
  const seen: number[] = [];
  const consumer = new OutboxConsumer({
    generation: 1,
    outboxFile: c.outboxFile,
    metaFile: c.metaFile,
    ackFile: c.ackFile,
    handlers: {
      x: (event) => {
        seen.push(event.seq);
      },
    },
  });
  const live = await consumer.drain();
  assert.deepEqual(seen, [1, 2]);
  assert.equal(live.appliedSeq, 2);
  assert.equal(readOutboxAckFile(c.ackFile).generations['1']!.closed, undefined);

  const dead = await consumer.drain({ generationState: 'dead' });
  assert.equal(dead.appliedSeq, 3);
  const ack = readOutboxAckFile(c.ackFile).generations['1']!;
  assert.deepEqual(ack.skipped, [{ fromSeq: 3, toSeq: 3, reason: 'corrupt_or_truncated' }]);
  assert.equal(ack.closed?.observedThroughSeq, 3);
});

test('crash after ack before compaction does not re-apply and compacts on the next drain', async () => {
  const c = makeCase();
  c.outbox.publish({ type: 'x', critical: true, payload: {} });
  let calls = 0;
  let crashed = false;
  const handlers: Record<string, OutboxHandler> = {
    x: () => {
      calls += 1;
    },
  };
  const first = new OutboxConsumer({
    generation: 1,
    outboxFile: c.outboxFile,
    metaFile: c.metaFile,
    ackFile: c.ackFile,
    handlers,
    hooks: {
      afterAckBeforeCompact: () => {
        if (!crashed) {
          crashed = true;
          throw new Error('crash before compact');
        }
      },
    },
  });
  await assert.rejects(() => first.drain(), /crash before compact/);
  assert.equal(calls, 1);
  assert.equal(readOutboxAckFile(c.ackFile).generations['1']!.appliedSeq, 1);
  assert.equal(fs.readFileSync(c.outboxFile, 'utf8').trim().length > 0, true);

  const second = new OutboxConsumer({
    generation: 1,
    outboxFile: c.outboxFile,
    metaFile: c.metaFile,
    ackFile: c.ackFile,
    handlers,
    compact: (seq) => {
      c.outbox.compact(seq);
    },
  });
  await second.drain();
  assert.equal(calls, 1, 'acked event is not re-applied');
  assert.equal(fs.readFileSync(c.outboxFile, 'utf8'), '');
  assert.equal(readOutboxMeta(c.metaFile, 1).compactedThroughSeq, 1);
});

test('handler failure leaves ack unadvanced and retries on the next drain', async () => {
  const c = makeCase();
  c.outbox.publish({ type: 'x', critical: true, payload: { n: 1 } });
  c.outbox.publish({ type: 'x', critical: true, payload: { n: 2 } });
  const { log, events } = captureLog();
  let fail = true;
  const seen: number[] = [];
  const handlers: Record<string, OutboxHandler> = {
    x: (event) => {
      if (fail && event.seq === 2) throw new Error('write failed');
      seen.push(event.seq);
    },
  };
  const first = new OutboxConsumer({
    generation: 1,
    outboxFile: c.outboxFile,
    metaFile: c.metaFile,
    ackFile: c.ackFile,
    handlers,
    log,
  });
  await assert.rejects(() => first.drain(), /write failed/);
  assert.deepEqual(seen, [1]);
  assert.equal(readOutboxAckFile(c.ackFile).generations['1']!.appliedSeq, 1);
  assert.ok(events.some((item) => item.event === 'runner_outbox_apply_failed' && item.fields.seq === 2));

  fail = false;
  const second = new OutboxConsumer({
    generation: 1,
    outboxFile: c.outboxFile,
    metaFile: c.metaFile,
    ackFile: c.ackFile,
    handlers,
  });
  await second.drain();
  assert.deepEqual(seen, [1, 2]);
  assert.equal(readOutboxAckFile(c.ackFile).generations['1']!.appliedSeq, 2);
});

test('unknown event types are logged and acked without breaking the drain', async () => {
  const c = makeCase();
  c.outbox.publish({ type: 'future.event', critical: true, payload: {} });
  const { log, events } = captureLog();
  const summary = await new OutboxConsumer({
    generation: 1,
    outboxFile: c.outboxFile,
    metaFile: c.metaFile,
    ackFile: c.ackFile,
    handlers: {},
    log,
  }).drain();
  assert.equal(summary.appliedSeq, 1);
  assert.ok(events.some((item) => item.event === 'runner_outbox_unknown_event' && item.fields.type === 'future.event'));
});

test('eventId recent list dedupes a replay whose seq is still in the outbox', async () => {
  const c = makeCase();
  c.outbox.publish({ type: 'x', critical: true, payload: {} });
  const seen: number[] = [];
  const handlers: Record<string, OutboxHandler> = {
    x: (event) => {
      seen.push(event.seq);
    },
  };
  await new OutboxConsumer({
    generation: 1,
    outboxFile: c.outboxFile,
    metaFile: c.metaFile,
    ackFile: c.ackFile,
    handlers,
  }).drain();
  // Simulate an ack file whose appliedSeq lagged behind recentEventIds.
  const ackFile = JSON.parse(fs.readFileSync(c.ackFile, 'utf8')) as {
    v: 1;
    generations: Record<
      string,
      { appliedSeq: number; appliedCriticalSeq: number; recentEventIds: string[]; updatedAt: string }
    >;
  };
  ackFile.generations['1']!.appliedSeq = 0;
  ackFile.generations['1']!.appliedCriticalSeq = 0;
  fs.writeFileSync(c.ackFile, JSON.stringify(ackFile));
  await new OutboxConsumer({
    generation: 1,
    outboxFile: c.outboxFile,
    metaFile: c.metaFile,
    ackFile: c.ackFile,
    handlers,
  }).drain();
  assert.deepEqual(seen, [1]);
  assert.equal(readOutboxAckFile(c.ackFile).generations['1']!.appliedSeq, 1);
});
