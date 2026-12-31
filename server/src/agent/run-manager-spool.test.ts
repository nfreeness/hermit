import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { RunResyncPayload, ServerMsg } from '@hermit/protocol';
import { applyRunResyncFrame, emptyRunResyncAssembly } from '@hermit/protocol';

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-manager-spool-'));
process.env.HERMIT_STATE_DIR = stateDir;
process.env.HERMIT_DATA_DIR = stateDir;
process.env.HERMIT_CONFIG_FILE = path.join(stateDir, 'config.json');

const { RunManager } = await import('./run-manager.js');
const { startTurnClock } = await import('./turn-clock.js');
const { PromptStore } = await import('./system-prompts.js');
const { RunLiveAccumulator } = await import('./run-transition.js');
const { acceptWriteLease, installWriterGate, resetWriterGateForTests } = await import('../supervisor/writer-gate.js');
const promptStore = new PromptStore();

const noHarness = (() => {
  throw new Error('this test does not start runs');
}) as never;

test.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

function seeded(options: { spool?: Record<string, unknown>; sessionId?: string | null; runId?: string } = {}) {
  const calls: string[] = [];
  const broadcasts: Array<Record<string, unknown>> = [];
  const sessionId = options.sessionId === undefined ? 'session-spool' : options.sessionId;
  const runId = options.runId ?? 'run-spool';
  // Each manager owns its own spool dir: shutdown terminates the worker
  // asynchronously, and a late close from the previous test must not unlink a
  // recycled run id's freshly written spool file.
  const caseStateDir = fs.mkdtempSync(path.join(stateDir, 'case-'));
  const handle = {
    runId,
    sessionId,
    abort: () => calls.push('abort'),
    interrupt: () => calls.push('interrupt'),
    steer: () => 'new-turn',
    steerOpensTurn: true,
    tasks: {
      snapshot: () => [],
      refresh: async () => [],
      output: async () => null,
      runningCount: () => 0,
      liveCount: () => 0,
      stop: async () => 'gone' as const,
    },
  };
  const manager = new RunManager(
    {
      broadcast: (message: Record<string, unknown>) => broadcasts.push(message),
      notifySessionsChanged: () => {},
      onSessionChanged: () => {},
    } as never,
    noHarness,
    promptStore,
    undefined,
    {
      spool: {
        stateDir: caseStateDir,
        limits: {
          memoryLimitBytes: 512,
          runLimitBytes: 64 * 1024,
          globalLimitBytes: 256 * 1024,
          softWatermarkBytes: 16 * 1024,
          writeChunkBytes: 4096,
        },
        ...options.spool,
      },
    },
  );
  const entry = {
    handle,
    runId,
    sessionId,
    backend: 'claude-code',
    cwd: caseStateDir,
    startedAt: new Date().toISOString(),
    turnUuid: 'turn-1',
    clock: startTurnClock(Date.now()),
    status: 'running',
    paused: false,
    events: [],
    seq: 0,
    approvals: new Map(),
    questions: new Map(),
    permissions: new Map(),
  };
  (manager as unknown as { runs: Map<string, unknown> }).runs.set(runId, entry);
  if (sessionId) (manager as unknown as { runBySession: Map<string, string> }).runBySession.set(sessionId, runId);
  const emit = (message: ServerMsg) =>
    (manager as unknown as { emit: (entry: unknown, message: ServerMsg) => void }).emit(entry, message);
  return { manager, calls, broadcasts, entry, emit, runId, sessionId, caseStateDir };
}

function runEvents(runId: string, count: number, text: string): ServerMsg[] {
  const out: ServerMsg[] = [];
  out.push({
    type: 'user_item',
    runId,
    item: { kind: 'user', id: 'u1', turnId: 't1', text: 'hello', timestamp: '2026-01-01T00:00:00.000Z' },
  });
  out.push({ type: 'assistant_started', runId, itemId: 'a1', timestamp: '2026-01-01T00:00:01.000Z', turnId: 't1' });
  out.push({ type: 'block_started', runId, itemId: 'a1', blockId: 'a1:0', block: { kind: 'text', text: '' } });
  for (let i = 0; i < count; i += 1) {
    out.push({ type: 'block_delta', runId, itemId: 'a1', blockId: 'a1:0', channel: 'text', text });
  }
  return out;
}

async function waitFor<T>(fn: () => T | undefined | false | null, timeoutMs = 8000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

function collectResync(manager: InstanceType<typeof RunManager>, runId: string, resyncId: string) {
  let state = emptyRunResyncAssembly();
  let resolvePayload!: (payload: RunResyncPayload) => void;
  let rejectPayload!: (error: Error) => void;
  const done = new Promise<RunResyncPayload>((resolve, reject) => {
    resolvePayload = resolve;
    rejectPayload = reject;
  });
  const error = manager.startRunResync(runId, resyncId, {
    onStart: (frame) => {
      const next = applyRunResyncFrame(state, frame);
      assert.equal(next.ok, true);
      state = next.state;
    },
    onChunk: (frame) => {
      const next = applyRunResyncFrame(state, frame);
      assert.equal(next.ok, true);
      state = next.state;
    },
    onCommit: (frame) => {
      const next = applyRunResyncFrame(state, frame);
      if (!next.ok || !next.payload) rejectPayload(new Error(next.ok ? 'missing payload' : next.code));
      else resolvePayload(next.payload);
    },
    onError: (frame) => rejectPayload(new Error(frame.message ? `${frame.code}: ${frame.message}` : frame.code)),
  });
  return { error, done };
}

test('a run that crosses the memory ceiling spills to the spool and resync matches the materialized state', async () => {
  const { manager, emit, runId, broadcasts } = seeded();
  try {
    const all = runEvents(runId, 30, 'abcdefghij'.repeat(20));
    const expected = new RunLiveAccumulator({
      runId,
      sessionId: 'session-spool',
      backend: 'claude-code',
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    for (const message of all) {
      expected.apply(message);
      emit(message);
    }
    await waitFor(() => manager.runSpoolStats().runs === 1);
    assert.ok(broadcasts.length >= all.length);
    const { error, done } = collectResync(manager, runId, 'resync-manager-1');
    assert.equal(error, null);
    const payload = await done;
    assert.deepEqual(payload.items, expected.snapshotItems());
    assert.equal(payload.run.status, 'running');
    assert.equal(payload.run.events.length, 0);
  } finally {
    manager.shutdown();
  }
});

test('draft run resync includes the opening user item emitted before the session id exists', async () => {
  const { manager, emit, entry, runId } = seeded({ sessionId: null });
  try {
    const seed: ServerMsg = {
      type: 'user_item',
      runId,
      item: {
        kind: 'user',
        id: 'turn-1',
        turnId: 'turn-1',
        text: 'opening draft prompt',
        timestamp: '2026-01-01T00:00:00.000Z',
      },
    };
    emit(seed);
    // The runtime assigns the session id only after the first event was emitted.
    (manager as unknown as { adoptSession: (entry: unknown, sessionId: string) => void }).adoptSession(
      entry,
      'session-draft',
    );
    const rest = runEvents(runId, 20, 'draft-'.repeat(8));
    const expected = new RunLiveAccumulator({
      runId,
      sessionId: 'session-draft',
      backend: 'claude-code',
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    expected.apply(seed);
    for (const message of rest) expected.apply(message);
    for (const message of rest) emit(message);
    await waitFor(() => manager.runSpoolStats().runs === 1);

    const { error, done } = collectResync(manager, runId, 'resync-draft');
    assert.equal(error, null);
    const payload = await done;
    assert.equal(payload.items[0]?.id, 'turn-1');
    assert.deepEqual(payload.items, expected.snapshotItems());
    assert.equal(payload.run.sessionId, 'session-draft');
  } finally {
    manager.shutdown();
  }
});

test('a run crossing EVENT_LIMIT trims its event log but resync matches the full accumulated state', async () => {
  const { manager, emit, entry, runId } = seeded({
    spool: {
      limits: {
        memoryLimitBytes: 512,
        runLimitBytes: 32 * 1024 * 1024,
        globalLimitBytes: 64 * 1024 * 1024,
        softWatermarkBytes: 8 * 1024 * 1024,
        writeChunkBytes: 64 * 1024,
      },
    },
  });
  try {
    const expected = new RunLiveAccumulator({
      runId,
      sessionId: 'session-spool',
      backend: 'claude-code',
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    const apply = (message: ServerMsg) => {
      expected.apply(message);
      emit(message);
    };
    for (const message of runEvents(runId, 0, '')) apply(message);
    const total = 4100;
    for (let i = 0; i < total; i += 1) {
      apply({
        type: 'block_delta',
        runId,
        itemId: 'a1',
        blockId: 'a1:0',
        channel: 'text',
        text: `d${i};`,
      });
    }
    assert.ok(entry.seq > 4000);
    assert.ok(entry.events.length <= 4000, 'the event log is capped at EVENT_LIMIT');
    await waitFor(() => manager.runSpoolStats().runs === 1);

    const { error, done } = collectResync(manager, runId, 'resync-long');
    assert.equal(error, null);
    const payload = await done;
    assert.deepEqual(payload.items, expected.snapshotItems());
    assert.equal(payload.run.events.length, 0);
    const assistant = payload.items.find((item) => item.id === 'a1');
    assert.equal(assistant?.kind, 'assistant');
    if (assistant?.kind === 'assistant') {
      const block = assistant.blocks[0];
      assert.equal(block?.kind, 'text');
      if (block?.kind === 'text') {
        assert.ok(block.text.endsWith(`d${total - 1};`));
        assert.ok(block.text.length > 4000 * 2);
      }
    }
  } finally {
    manager.shutdown();
  }
});

test('hitting the per-run spool ceiling stops the run through the normal abort path with a resource-limit error', async () => {
  const { manager, emit, calls, broadcasts, entry, runId } = seeded({
    spool: {
      limits: {
        memoryLimitBytes: 128,
        runLimitBytes: 1024,
        globalLimitBytes: 4096,
        softWatermarkBytes: 512,
        writeChunkBytes: 256,
      },
    },
  });
  try {
    const messages = runEvents(runId, 40, 'overflow-'.repeat(40));
    for (const message of messages) {
      emit(message);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await waitFor(() => calls.includes('abort'));
    const errors = broadcasts.filter((message) => message.type === 'error' && message.code === 'run_resource_limit');
    assert.ok(errors.length >= 1);
    assert.equal(errors[0]!.runId, runId);
    assert.equal((entry as { liveRunClosed?: boolean }).liveRunClosed, true);
    assert.ok(manager.runSpoolStats().hardTerminations >= 1);
    assert.equal(manager.runSpoolStats().runs, 0);
  } finally {
    manager.shutdown();
  }
});

test('a spool write failure stops the run with a resource-limit error', async () => {
  const { manager, emit, calls, broadcasts, runId } = seeded({
    spool: {
      limits: {
        memoryLimitBytes: 128,
        runLimitBytes: 64 * 1024,
        globalLimitBytes: 256 * 1024,
        softWatermarkBytes: 32 * 1024,
        writeChunkBytes: 1024,
      },
      failWritesAfterBytes: 50,
    },
  });
  try {
    for (const message of runEvents(runId, 20, 'diskfull-'.repeat(30))) {
      emit(message);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await waitFor(() => calls.includes('abort'));
    assert.ok(
      broadcasts.some((message) => message.type === 'error' && message.code === 'run_resource_limit'),
      'controlled stop carries run_resource_limit',
    );
    assert.ok(manager.runSpoolStats().writeFailures >= 1);
  } finally {
    manager.shutdown();
  }
});

test('cancel, session release and shutdown delete spool files; a disconnected client leaves them intact', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-manager-spool-clean-'));
  try {
    const { manager, emit, runId, sessionId } = seeded({
      spool: {
        stateDir: dir,
        limits: {
          memoryLimitBytes: 128,
          runLimitBytes: 64 * 1024,
          globalLimitBytes: 256 * 1024,
          softWatermarkBytes: 32 * 1024,
          writeChunkBytes: 1024,
        },
      },
    });
    for (const message of runEvents(runId, 10, 'clean-'.repeat(20))) emit(message);
    await waitFor(() => manager.runSpoolStats().runs === 1);
    const spoolDir = path.join(dir, 'run-spool');
    await waitFor(() => fs.existsSync(spoolDir) && fs.readdirSync(spoolDir).length === 1);
    // No socket action: the spool survives so a reconnecting client can resync.
    assert.equal(manager.runSpoolStats().runs, 1);

    manager.releaseLiveRun(sessionId!);
    await waitFor(() => manager.runSpoolStats().runs === 0);
    await waitFor(() => fs.readdirSync(spoolDir).length === 0);
    manager.shutdown();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('events and spilled spool see the same post-track current-turn fields', async () => {
  const { manager, emit, entry, runId, broadcasts } = seeded();
  try {
    entry.handle.steerOpensTurn = true;
    emit({
      type: 'assistant_started',
      runId,
      itemId: 'a1',
      turnId: 'turn-1',
      timestamp: '2026-01-01T00:00:01.000Z',
    });
    const broadcast = broadcasts.at(-1) as Record<string, unknown>;
    assert.equal(typeof broadcast.turnActiveMs, 'number');
    assert.equal(entry.events.at(-1), broadcast);
    emit({ type: 'block_started', runId, itemId: 'a1', blockId: 'a1:0', block: { kind: 'text', text: '' } });
    for (let i = 0; i < 10; i += 1) {
      emit({ type: 'block_delta', runId, itemId: 'a1', blockId: 'a1:0', channel: 'text', text: 'x'.repeat(80) });
    }
    await waitFor(() => manager.runSpoolStats().runs === 1);
    const { error, done } = collectResync(manager, runId, 'resync-turn-fields');
    assert.equal(error, null);
    const payload = await done;
    assert.equal(payload.run.currentTurnId, 'turn-1');
    const assistant = payload.items.find((item) => item.kind === 'assistant') as { turnId?: string } | undefined;
    assert.equal(assistant?.turnId, 'turn-1');

    // A late old-turn frame keeps its old turn id and no clock field in both
    // the stored events and what is broadcast.
    emit({
      type: 'assistant_started',
      runId,
      itemId: 'old-item',
      turnId: 'turn-old',
      timestamp: '2026-01-01T00:00:02.000Z',
      turnActiveMs: 99,
    });
    const lateBroadcast = broadcasts.at(-1) as Record<string, unknown>;
    assert.equal(lateBroadcast.turnId, 'turn-old');
    assert.equal(lateBroadcast.currentTurnId, 'turn-1');
    assert.equal('turnActiveMs' in lateBroadcast, false);
    assert.equal(entry.events.at(-1), lateBroadcast);
  } finally {
    manager.shutdown();
  }
});

test('a folding runtime materializes its items under the Hermit turn id through spill and resync', async () => {
  const { manager, emit, entry, runId, broadcasts } = seeded();
  try {
    entry.backend = 'codex';
    entry.handle.steerOpensTurn = false;
    emit({
      type: 'assistant_started',
      runId,
      itemId: 'a1',
      turnId: 'codex-runtime-1',
      timestamp: '2026-01-01T00:00:01.000Z',
    });
    const broadcast = broadcasts.at(-1) as Record<string, unknown>;
    assert.equal(broadcast.turnId, 'turn-1');
    assert.equal(broadcast.currentTurnId, 'turn-1');
    assert.equal(entry.events.at(-1), broadcast);
    emit({
      type: 'block_started',
      runId,
      itemId: 'a1',
      blockId: 'a1:0',
      block: { kind: 'text', text: '折叠' },
    });
    for (let i = 0; i < 10; i += 1) {
      emit({ type: 'block_delta', runId, itemId: 'a1', blockId: 'a1:0', channel: 'text', text: 'y'.repeat(80) });
    }
    await waitFor(() => manager.runSpoolStats().runs === 1);
    const { error, done } = collectResync(manager, runId, 'resync-folded');
    assert.equal(error, null);
    const payload = await done;
    assert.equal(payload.run.currentTurnId, 'turn-1');
    const assistant = payload.items.find((item) => item.kind === 'assistant') as { turnId?: string } | undefined;
    assert.equal(assistant?.turnId, 'turn-1');
  } finally {
    manager.shutdown();
  }
});

test('writer activation reload keeps an active spilled run resyncable and removes only orphan spools', async () => {
  const { manager, emit, runId, caseStateDir } = seeded({ runId: 'run-reload' });
  try {
    for (const message of runEvents(runId, 30, 'abcdefghij'.repeat(20))) emit(message);
    await waitFor(() => manager.runSpoolStats().runs === 1);
    const dir = path.join(caseStateDir, 'run-spool');
    const activeFiles = await waitFor(() => {
      try {
        const files = fs
          .readdirSync(dir)
          .filter((name) => name.endsWith('.spool') && name !== 'orphan-from-previous-boot.spool');
        return files.length === 1 ? files : null;
      } catch {
        return null;
      }
    });
    assert.equal(activeFiles.length, 1);
    await waitFor(() => manager.runSpoolStats().pendingBytes === 0);
    const activeFile = path.join(dir, activeFiles[0]!);
    fs.writeFileSync(path.join(dir, 'orphan-from-previous-boot.spool'), 'stale\n');

    installWriterGate('api-reload');
    const holder = { apiBootId: 'api-reload', pid: process.pid, buildKey: 'test-build-key' };
    acceptWriteLease({ epoch: 1, state: 'granted', holder });
    acceptWriteLease({ epoch: 1, state: 'held', holder });
    manager.reloadQueuesForWriterActivation();

    assert.equal(fs.existsSync(activeFile), true, 'active run spool survives queue reload during writer activation');
    assert.equal(fs.existsSync(path.join(dir, 'orphan-from-previous-boot.spool')), false);
    const { error, done } = collectResync(manager, runId, 'resync-after-reload');
    assert.equal(error, null);
    const payload = await done;
    assert.ok(payload.run);
  } finally {
    resetWriterGateForTests();
    manager.shutdown();
  }
});
