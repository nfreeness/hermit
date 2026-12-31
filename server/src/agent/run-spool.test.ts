import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import type {
  Item,
  RunResyncCommitMsg,
  RunResyncPayload,
  RunResyncStartMsg,
  RunSnapshot,
  ServerMsg,
} from '@hermit/protocol';
import { applyRunResyncFrame, emptyRunResyncAssembly } from '@hermit/protocol';
import {
  RunSpoolManager,
  __jsonByteLengthForTests,
  type RunSpoolFailure,
  type RunResyncSink,
  type WorkerToSpool,
} from './run-spool.js';
import { writeChunked } from './run-spool-worker.js';
import { RunLiveAccumulator } from './run-transition.js';
import {
  acceptWriteLease,
  canWritePersistentState,
  installWriterGate,
  resetWriterGateForTests,
} from '../supervisor/writer-gate.js';

const dirs: string[] = [];
function tempState(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-spool-test-'));
  dirs.push(dir);
  return dir;
}
test.after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

function baseSnapshot(runId: string, sessionId = 's1'): RunSnapshot {
  return {
    runId,
    sessionId,
    cwd: '/tmp',
    startedAt: '2026-01-01T00:00:00.000Z',
    status: 'running',
    events: [],
    seq: 0,
  };
}

function events(runId: string, count: number, text = 'x'.repeat(200)): ServerMsg[] {
  const out: ServerMsg[] = [];
  out.push({
    type: 'user_item',
    runId,
    item: { kind: 'user', id: 'u1', turnId: 't1', text: 'hello', timestamp: '2026-01-01T00:00:00.000Z' },
  });
  out.push({
    type: 'assistant_started',
    runId,
    itemId: 'a1',
    timestamp: '2026-01-01T00:00:01.000Z',
    turnId: 't1',
  });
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

interface Collected {
  start?: RunResyncStartMsg;
  chunks: number;
  payload?: RunResyncPayload;
  error?: string;
  commit?: RunResyncCommitMsg;
}

function startResync(
  manager: RunSpoolManager,
  runId: string,
  resyncId: string,
  options: { boundarySeq: number; flowControl?: boolean; onFrame?: () => void },
): { collected: Collected; ack: (index: number) => void; done: Promise<Collected> } {
  const collected: Collected = { chunks: 0 };
  let state = emptyRunResyncAssembly();
  let resolveDone!: (value: Collected) => void;
  let rejectDone!: (error: Error) => void;
  const done = new Promise<Collected>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  const sink: RunResyncSink = {
    onStart: (frame) => {
      collected.start = frame;
      options.onFrame?.();
      const result = applyRunResyncFrame(state, frame);
      assert.equal(result.ok, true);
      state = result.state;
      if (options.flowControl) ack(-1);
    },
    onChunk: (frame) => {
      collected.chunks += 1;
      const result = applyRunResyncFrame(state, frame);
      assert.equal(result.ok, true, result.ok ? '' : result.code);
      state = result.state;
      if (options.flowControl) ack(frame.index);
    },
    onCommit: (frame) => {
      collected.commit = frame;
      const result = applyRunResyncFrame(state, frame);
      if (!result.ok) {
        rejectDone(new Error(result.code));
        return;
      }
      collected.payload = result.payload;
      resolveDone(collected);
    },
    onError: (frame) => {
      collected.error = frame.code;
      rejectDone(new Error(frame.code));
    },
  };
  const ack = (index: number) => {
    if (index >= 0) options.onFrame?.();
    manager.ackResync(resyncId, index);
  };
  const error = manager.startResync(
    {
      resyncId,
      runId,
      runState: { ...baseSnapshot(runId), seq: options.boundarySeq },
      boundarySeq: options.boundarySeq,
      ...(options.flowControl ? { flowControl: true } : {}),
    },
    sink,
  );
  assert.equal(error, null);
  return { collected, ack, done };
}

test('spooled run writes NDJSON, compacts past the soft watermark, and resync rebuilds the same state', async () => {
  const stateDir = tempState();
  const logs: string[] = [];
  const manager = new RunSpoolManager({
    stateDir,
    limits: {
      memoryLimitBytes: 1024,
      runLimitBytes: 4 * 1024 * 1024,
      globalLimitBytes: 16 * 1024 * 1024,
      softWatermarkBytes: 4096,
      writeChunkBytes: 1024,
    },
    onLog: (event) => logs.push(event),
  });
  try {
    const all = events('r1', 60, 'abcdefghij'.repeat(40));
    const acc = new RunLiveAccumulator({
      runId: 'r1',
      sessionId: 's1',
      backend: 'claude-code',
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    for (const event of all) acc.apply(event);
    const snapshot = acc.spill();
    assert.equal(manager.openRun('r1', snapshot, acc.weightBytes), true);
    // Append the tail as item events after the snapshot.
    const tail = events('r1', 5, 'tail-tail');
    // Skip the opening events; only deltas belong after the snapshot.
    for (const [index, message] of tail.slice(3).entries()) manager.append('r1', 999 + index, message);
    const expected = new RunLiveAccumulator({
      runId: 'r1',
      sessionId: 's1',
      backend: 'claude-code',
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    for (const event of all) expected.apply(event);
    for (const message of tail.slice(3)) expected.apply(message);

    const { done } = startResync(manager, 'r1', 'resync-1', { boundarySeq: 999 });
    const collected = await done;
    assert.ok(collected.start);
    assert.ok(collected.start!.totalChunks >= 1);
    assert.deepEqual(collected.payload?.items, expected.snapshotItems());
    await waitFor(() => manager.stats().compactions > 0);

    const spoolDir = path.join(stateDir, 'run-spool');
    const dirMode = fs.statSync(spoolDir).mode & 0o777;
    assert.equal(dirMode, 0o700);
    const files = fs.readdirSync(spoolDir);
    assert.equal(files.length, 1);
    const filePath = path.join(spoolDir, files[0]!);
    assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
    const fileSize = fs.statSync(filePath).size;
    assert.ok(fileSize < 1024 * 1024);
    assert.ok(logs.includes('spool_compacted'));
  } finally {
    manager.close();
  }
});

test('run limit and global limit report controlled failures and remove the spool', async () => {
  const stateDir = tempState();
  const failures: Array<[string, RunSpoolFailure]> = [];
  const manager = new RunSpoolManager({
    stateDir,
    limits: {
      memoryLimitBytes: 512,
      runLimitBytes: 5000,
      globalLimitBytes: 8000,
      softWatermarkBytes: 1024,
      writeChunkBytes: 512,
    },
    onFailure: (runId, reason) => failures.push([runId, reason]),
  });
  try {
    const big = new RunLiveAccumulator({
      runId: 'r1',
      sessionId: 's1',
      backend: 'claude-code',
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    for (const event of events('r1', 10, 'y'.repeat(100))) big.apply(event);
    const bigHint = big.weightBytes;
    assert.equal(manager.openRun('r1', big.spill(), bigHint), true);
    // Appending past the per-run ceiling triggers spool_limit.
    for (let i = 0; i < 20; i += 1) {
      manager.append('r1', 100 + i, {
        type: 'block_delta',
        runId: 'r1',
        itemId: 'a1',
        blockId: 'a1:0',
        channel: 'text',
        text: 'z'.repeat(300),
      });
      if (manager.stats().runs === 0) break;
    }
    await waitFor(() => failures.some(([, reason]) => reason === 'spool_limit'));
    assert.equal(manager.stats().runs, 0);

    // Global ceiling rejects a second spool when combined bytes exceed it.
    const small = new RunLiveAccumulator({
      runId: 'r2',
      sessionId: 's2',
      backend: 'claude-code',
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    for (const event of events('r2', 3, 'q'.repeat(100))) small.apply(event);
    assert.equal(manager.openRun('r2', small.spill(), 4500), true);
    assert.equal(manager.openRun('r3', small.spill(), 4500), false);
    await waitFor(() => failures.some(([runId, reason]) => runId === 'r3' && reason === 'spool_global_limit'));
  } finally {
    manager.close();
  }
});

test('tool payload estimates follow actual field size and trigger spool_limit', async () => {
  const stateDir = tempState();
  const failures: Array<[string, RunSpoolFailure]> = [];
  const manager = new RunSpoolManager({
    stateDir,
    limits: {
      memoryLimitBytes: 512,
      runLimitBytes: 2500,
      globalLimitBytes: 64 * 1024,
      softWatermarkBytes: 1024,
      writeChunkBytes: 512,
    },
    onFailure: (runId, reason) => failures.push([runId, reason]),
  });
  try {
    for (const [runId, message] of [
      [
        'result',
        {
          type: 'tool_result',
          runId: 'result',
          itemId: 'a1',
          blockId: 'a1:0',
          result: 'x'.repeat(3000),
          isError: false,
        },
      ],
      [
        'input',
        {
          type: 'tool_input',
          runId: 'input',
          itemId: 'a1',
          blockId: 'a1:0',
          input: { command: 'y'.repeat(3000) },
        },
      ],
    ] as Array<[string, ServerMsg]>) {
      const { snapshot, weight } = snapshotFor(runId, 'hello');
      assert.equal(manager.openRun(runId, snapshot, weight), true);
      assert.equal(manager.append(runId, 1, message), false);
      await waitFor(() => failures.some(([failedRun, reason]) => failedRun === runId && reason === 'spool_limit'));
      assert.equal(manager.stats().runs, 0);
    }
  } finally {
    manager.close();
  }
});

test('multi-byte UTF-8 text and tool inputs are counted by byte size for run and global limits', async () => {
  const stateDir = tempState();
  const failures: Array<[string, RunSpoolFailure]> = [];
  const manager = new RunSpoolManager({
    stateDir,
    limits: {
      memoryLimitBytes: 512,
      runLimitBytes: 1024 * 1024,
      globalLimitBytes: 5000,
      softWatermarkBytes: 1024,
      writeChunkBytes: 512,
    },
    onFailure: (runId, reason) => failures.push([runId, reason]),
  });
  try {
    const { snapshot, weight } = snapshotFor('global-cjk', 'hello');
    assert.equal(manager.openRun('global-cjk', snapshot, weight), true);
    // 2000 CJK characters are 6000 UTF-8 bytes; the old `length * 2` estimate
    // (4000) slipped under the 5000-byte global ceiling.
    const cjk = '汉'.repeat(2000);
    assert.equal(
      manager.append('global-cjk', 1, {
        type: 'block_delta',
        runId: 'global-cjk',
        itemId: 'a1',
        blockId: 'a1:0',
        channel: 'text',
        text: cjk,
      }),
      false,
    );
    await waitFor(() => failures.some(([runId, reason]) => runId === 'global-cjk' && reason === 'spool_global_limit'));

    // Large tool input fields are measured as UTF-8 JSON bytes too.
    const toolManager = new RunSpoolManager({
      stateDir: tempState(),
      limits: {
        memoryLimitBytes: 512,
        runLimitBytes: 25000,
        globalLimitBytes: 64 * 1024,
        softWatermarkBytes: 1024,
        writeChunkBytes: 512,
      },
      onFailure: (runId, reason) => failures.push([runId, reason]),
    });
    try {
      const toolSnap = snapshotFor('tool-cjk', 'hello');
      assert.equal(toolManager.openRun('tool-cjk', toolSnap.snapshot, toolSnap.weight), true);
      // ~30 KB of JSON UTF-8 bytes (10000 * 3) vs the old ~20 KB char*2 count.
      assert.equal(
        toolManager.append('tool-cjk', 1, {
          type: 'tool_input',
          runId: 'tool-cjk',
          itemId: 'a1',
          blockId: 'a1:0',
          input: { command: '汉'.repeat(10000), nested: { quote: '"\\\n', flag: true } },
        }),
        false,
      );
      await waitFor(() => failures.some(([runId, reason]) => runId === 'tool-cjk' && reason === 'spool_limit'));
      assert.equal(toolManager.stats().runs, 0);
    } finally {
      toolManager.close();
    }
  } finally {
    manager.close();
  }
});

test('jsonByteLength matches JSON.stringify for deep values, invalid dates and escaped text', () => {
  let deep: unknown = { leaf: 'ok' };
  for (let depth = 0; depth < 160; depth += 1) {
    deep = depth % 2 === 0 ? { n: deep } : [deep];
  }
  const values: unknown[] = [
    deep,
    { date: new Date('2026-01-02T03:04:05.000Z'), bad: new Date(Number.NaN) },
    [new Date(Number.NaN), undefined, null, -0, Number.POSITIVE_INFINITY],
    {
      ascii: 'plain',
      cjk: '汉字测试',
      control: '\u0000\u0001\u001f\b\t\n\f\r"\\',
      lone: '\ud800\u{1f600}\udfff',
      nested: { a: [1, 2, { b: true, c: false }], empty: {}, list: [] },
    },
    { skipped: undefined, fn: () => 1, sym: Symbol('s'), kept: 1 },
  ];
  for (const value of values) {
    const expected = Buffer.byteLength(JSON.stringify(value), 'utf8');
    assert.equal(__jsonByteLengthForTests(value), expected);
  }
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  const estimate = __jsonByteLengthForTests(cyclic);
  assert.ok(estimate > 0 && estimate < 4096, `cyclic fallback should stay small, got ${estimate}`);
});

test('deeply nested small tool inputs stay below the spool limit instead of being estimated as 64MiB', async () => {
  const stateDir = tempState();
  const failures: Array<[string, RunSpoolFailure]> = [];
  const manager = new RunSpoolManager({
    stateDir,
    limits: {
      memoryLimitBytes: 512,
      runLimitBytes: 4096,
      globalLimitBytes: 64 * 1024,
      softWatermarkBytes: 1024,
      writeChunkBytes: 512,
    },
    onFailure: (runId, reason) => failures.push([runId, reason]),
  });
  try {
    let deep: Record<string, unknown> = { leaf: 'x' };
    for (let depth = 0; depth < 120; depth += 1) deep = { n: deep };
    const { snapshot, weight } = snapshotFor('deep-input', 'hello');
    assert.equal(manager.openRun('deep-input', snapshot, weight), true);
    assert.equal(
      manager.append('deep-input', 1, {
        type: 'tool_input',
        runId: 'deep-input',
        itemId: 'a1',
        blockId: 'a1:0',
        input: deep,
      }),
      true,
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(failures, []);
    assert.equal(manager.stats().runs, 1);
  } finally {
    manager.close();
  }
});

test('write failures (disk full) report spool_write_failed and clean up', async () => {
  const stateDir = tempState();
  const failures: Array<[string, RunSpoolFailure]> = [];
  const manager = new RunSpoolManager({
    stateDir,
    limits: {
      memoryLimitBytes: 512,
      runLimitBytes: 1024 * 1024,
      globalLimitBytes: 4 * 1024 * 1024,
      softWatermarkBytes: 512 * 1024,
      writeChunkBytes: 1024,
    },
    failWritesAfterBytes: 200,
    onFailure: (runId, reason) => failures.push([runId, reason]),
  });
  try {
    const acc = new RunLiveAccumulator({
      runId: 'r1',
      sessionId: 's1',
      backend: 'claude-code',
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    for (const event of events('r1', 2, 'w'.repeat(100))) acc.apply(event);
    manager.openRun('r1', acc.spill(), acc.weightBytes);
    for (let i = 0; i < 10; i += 1) {
      manager.append('r1', 50 + i, {
        type: 'block_delta',
        runId: 'r1',
        itemId: 'a1',
        blockId: 'a1:0',
        channel: 'text',
        text: 'more-'.repeat(20),
      });
    }
    await waitFor(() => failures.some(([, reason]) => reason === 'spool_write_failed'));
    assert.ok(manager.stats().writeFailures >= 1);
  } finally {
    manager.close();
  }
});

test('flow-controlled resync waits for acks between chunks', async () => {
  const stateDir = tempState();
  const manager = new RunSpoolManager({
    stateDir,
    limits: {
      memoryLimitBytes: 1024,
      runLimitBytes: 16 * 1024 * 1024,
      globalLimitBytes: 32 * 1024 * 1024,
      softWatermarkBytes: 8 * 1024 * 1024,
      writeChunkBytes: 1024,
    },
  });
  try {
    const acc = new RunLiveAccumulator({
      runId: 'r1',
      sessionId: 's1',
      backend: 'claude-code',
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    const flowEvents = events('r1', 40, 'flow'.repeat(100));
    for (const event of flowEvents) acc.apply(event);
    const flowHint = acc.weightBytes;
    manager.openRun('r1', acc.spill(), flowHint);
    const expected = new RunLiveAccumulator({
      runId: 'r1',
      sessionId: 's1',
      backend: 'claude-code',
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    for (const event of flowEvents) expected.apply(event);
    let seenChunks = 0;
    let started: RunResyncStartMsg | undefined;
    const acked: number[] = [];
    const { done, collected } = (() => {
      let state = emptyRunResyncAssembly();
      let resolveDone!: (value: Collected) => void;
      let rejectDone!: (error: Error) => void;
      const result: Collected = { chunks: 0 };
      const done = new Promise<Collected>((resolve, reject) => {
        resolveDone = resolve;
        rejectDone = reject;
      });
      const sink: RunResyncSink = {
        onStart: (frame) => {
          started = frame;
          const next = applyRunResyncFrame(state, frame);
          assert.equal(next.ok, true);
          state = next.state;
        },
        onChunk: (frame) => {
          seenChunks += 1;
          result.chunks += 1;
          const next = applyRunResyncFrame(state, frame);
          assert.equal(next.ok, true);
          state = next.state;
          // Ack only the first chunk after a delay to prove pacing.
          if (frame.index === 0) {
            setTimeout(() => {
              acked.push(frame.index);
              manager.ackResync('resync-fc', frame.index);
            }, 40);
          } else {
            acked.push(frame.index);
            manager.ackResync('resync-fc', frame.index);
          }
        },
        onCommit: (frame) => {
          const next = applyRunResyncFrame(state, frame);
          if (!next.ok) rejectDone(new Error(next.code));
          else {
            result.payload = next.payload;
            resolveDone(result);
          }
        },
        onError: (frame) => rejectDone(new Error(frame.code)),
      };
      const error = manager.startResync(
        {
          resyncId: 'resync-fc',
          runId: 'r1',
          runState: { ...baseSnapshot('r1'), seq: 0 },
          boundarySeq: 0,
          flowControl: true,
          chunkBytes: 16 * 1024,
        },
        sink,
      );
      assert.equal(error, null);
      return { done, collected: result };
    })();
    await waitFor(() => started !== undefined);
    assert.equal(seenChunks, 0, 'no chunk may arrive before the start ack');
    assert.equal(acked.length, 0);
    manager.ackResync('resync-fc', -1);
    await waitFor(() => seenChunks >= 1);
    await done;
    assert.deepEqual(collected.payload?.items, expected.snapshotItems());
    assert.ok(acknowledgedInOrder(acked));
  } finally {
    manager.close();
  }
});

function acknowledgedInOrder(acked: number[]): boolean {
  for (let i = 1; i < acked.length; i += 1) if (acked[i]! <= acked[i - 1]!) return false;
  return true;
}

test('orphan spools and incomplete tails are removed on startup', () => {
  const stateDir = tempState();
  const spoolDir = path.join(stateDir, 'run-spool');
  fs.mkdirSync(spoolDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(spoolDir, 'stale-run.ndjson'), '{"type":"snapshot"}\n{"type":"event"', { mode: 0o600 });
  fs.writeFileSync(path.join(spoolDir, 'stale-run.ndjson.tmp'), 'partial', { mode: 0o600 });
  const manager = new RunSpoolManager({ stateDir });
  try {
    assert.deepEqual(fs.readdirSync(spoolDir), []);
    assert.equal(manager.stats().runs, 0);
  } finally {
    manager.close();
  }
});

test('resync on a spooled run reflects the boundary and later appends show up on the next resync', async () => {
  const stateDir = tempState();
  const manager = new RunSpoolManager({
    stateDir,
    limits: {
      memoryLimitBytes: 512,
      runLimitBytes: 4 * 1024 * 1024,
      globalLimitBytes: 16 * 1024 * 1024,
      softWatermarkBytes: 2 * 1024 * 1024,
      writeChunkBytes: 1024,
    },
  });
  try {
    const acc = new RunLiveAccumulator({
      runId: 'r1',
      sessionId: 's1',
      backend: 'claude-code',
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    const expectedAcc = new RunLiveAccumulator({
      runId: 'r1',
      sessionId: 's1',
      backend: 'claude-code',
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    const initial = events('r1', 4, 'first');
    for (const event of initial) {
      acc.apply(event);
      expectedAcc.apply(event);
    }
    const hint = acc.weightBytes;
    manager.openRun('r1', acc.spill(), hint);
    for (const message of events('r1', 2, 'later').slice(3)) {
      manager.append('r1', acc.lastSeq + 1, message);
      acc.apply(message);
      expectedAcc.apply(message);
    }
    const boundarySeq = acc.lastSeq;
    const expectedAtBoundary = expectedAcc.snapshotItems();
    const { done } = startResync(manager, 'r1', 'resync-boundary', { boundarySeq });
    // Append after the resync request: the payload must stop at boundarySeq.
    const after: ServerMsg = {
      type: 'block_delta',
      runId: 'r1',
      itemId: 'a1',
      blockId: 'a1:0',
      channel: 'text',
      text: 'AFTER-BOUNDARY',
    };
    acc.apply(after);
    expectedAcc.apply(after);
    manager.append('r1', boundarySeq + 1, after);
    const collected = await done;
    assert.deepEqual(collected.payload?.items, expectedAtBoundary);
    assert.equal(collected.payload?.run.seq, boundarySeq);

    const next = await startResync(manager, 'r1', 'resync-next', { boundarySeq: boundarySeq + 1 }).done;
    assert.deepEqual(next.payload?.items, expectedAcc.snapshotItems());
    const assistant = next.payload!.items.find((item: Item) => item.id === 'a1');
    assert.equal(assistant?.kind, 'assistant');
    if (assistant?.kind === 'assistant') {
      const block = assistant.blocks[0];
      assert.equal(block?.kind, 'text');
      if (block?.kind === 'text') assert.ok(block.text.endsWith('AFTER-BOUNDARY'));
    }
  } finally {
    manager.close();
  }
});

test('open-ack releases the snapshot hint so pending bytes never double-count spool bytes', async () => {
  const stateDir = tempState();
  const manager = new RunSpoolManager({
    stateDir,
    limits: {
      memoryLimitBytes: 512,
      runLimitBytes: 5000,
      globalLimitBytes: 8000,
      softWatermarkBytes: 4096,
      writeChunkBytes: 256,
    },
  });
  try {
    const acc = new RunLiveAccumulator({
      runId: 'r1',
      sessionId: 's1',
      backend: 'claude-code',
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    acc.apply({
      type: 'user_item',
      runId: 'r1',
      item: {
        kind: 'user',
        id: 'u1',
        turnId: 't1',
        text: 'x'.repeat(2000),
        timestamp: '2026-01-01T00:00:00.000Z',
      },
    });
    const hint = acc.weightBytes;
    assert.ok(hint > 4000);
    assert.equal(manager.openRun('r1', acc.spill(), hint), true);
    await waitFor(() => manager.stats().pendingBytes === 0 && manager.stats().spoolBytes > 0);
    const afterOpen = manager.stats();
    assert.equal(afterOpen.pendingBytes, 0);
    assert.equal(afterOpen.globalBytes, afterOpen.spoolBytes);
    assert.ok(afterOpen.spoolBytes < hint, 'the on-disk snapshot is smaller than the weight hint');

    // The stale hint used to make spool + pending exceed the 5 KB run ceiling here.
    assert.equal(
      manager.append('r1', 2, {
        type: 'assistant_started',
        runId: 'r1',
        itemId: 'a1',
        timestamp: '2026-01-01T00:00:01.000Z',
      }),
      true,
    );
    await waitFor(() => manager.stats().pendingBytes === 0);
    assert.ok(manager.stats().spoolBytes > afterOpen.spoolBytes);
    assert.equal(manager.stats().globalBytes, manager.stats().spoolBytes);

    const second = new RunLiveAccumulator({
      runId: 'r2',
      sessionId: 's2',
      backend: 'claude-code',
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    for (const message of events('r2', 1, 'b'.repeat(40))) second.apply(message);
    assert.equal(manager.openRun('r2', second.spill(), 3000), true);
    await waitFor(() => manager.stats().pendingBytes === 0);
    assert.equal(manager.stats().globalBytes, manager.stats().spoolBytes);
    assert.equal(manager.stats().hardTerminations, 0);
  } finally {
    manager.close();
  }
});

test('writeChunked splits a record into bounded chunks and handles short writes', async () => {
  const writes: Array<{ offset: number; length: number; position: number }> = [];
  const out = Buffer.alloc(10);
  const handle = {
    async write(buffer: Uint8Array, offset: number, length: number, position: number) {
      const take = Math.min(length, 3);
      Buffer.from(buffer).copy(out, position, offset, offset + take);
      writes.push({ offset, length: take, position });
      return { bytesWritten: take };
    },
  };
  const source = Buffer.from('0123456789');
  const total = await writeChunked(handle, source, 0, 4);
  assert.equal(total, 10);
  assert.equal(out.toString(), '0123456789');
  assert.ok(writes.length >= 3);
  assert.ok(writes.every((write) => write.length <= 4));
  let expected = 0;
  for (const write of writes) {
    assert.equal(write.offset, expected);
    assert.equal(write.position, expected);
    expected += write.length;
  }
});

test('after a worker crash a replacement is spawned, existing runs recover and new runs can spill', async () => {
  const stateDir = tempState();
  const logs: string[] = [];
  const manager = new RunSpoolManager({
    stateDir,
    limits: {
      memoryLimitBytes: 512,
      runLimitBytes: 4 * 1024 * 1024,
      globalLimitBytes: 16 * 1024 * 1024,
      softWatermarkBytes: 2 * 1024 * 1024,
      writeChunkBytes: 1024,
    },
    onLog: (event) => logs.push(event),
  });
  try {
    const acc = new RunLiveAccumulator({
      runId: 'r1',
      sessionId: 's1',
      backend: 'claude-code',
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    const initial = events('r1', 4, 'before-crash-'.repeat(4));
    for (const message of initial) acc.apply(message);
    const expected = new RunLiveAccumulator({
      runId: 'r1',
      sessionId: 's1',
      backend: 'claude-code',
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    for (const message of initial) expected.apply(message);
    assert.equal(manager.openRun('r1', acc.spill(), acc.weightBytes), true);
    await waitFor(() => manager.stats().pendingBytes === 0 && manager.stats().spoolBytes > 0);

    const worker = (manager as unknown as { worker: { terminate: () => Promise<number> } }).worker;
    assert.ok(worker);
    await worker.terminate();
    const late: ServerMsg = {
      type: 'block_delta',
      runId: 'r1',
      itemId: 'a1',
      blockId: 'a1:0',
      channel: 'text',
      text: 'AFTER-CRASH',
    };
    // Accepted into the pending queue even while the replacement spawns.
    assert.equal(manager.append('r1', acc.lastSeq + 1, late), true);
    expected.apply(late);
    await waitFor(
      () => logs.includes('spool_worker_recovering') && (manager as unknown as { worker: unknown }).worker !== null,
    );
    await waitFor(() => manager.stats().pendingBytes === 0);
    assert.ok(logs.includes('spool_worker_failed'));

    const collected = await startResync(manager, 'r1', 'resync-after-crash', { boundarySeq: acc.lastSeq + 1 }).done;
    assert.deepEqual(collected.payload?.items, expected.snapshotItems());

    const acc2 = new RunLiveAccumulator({
      runId: 'r2',
      sessionId: 's2',
      backend: 'claude-code',
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    const second = events('r2', 3, 'new-run-'.repeat(4));
    for (const message of second) acc2.apply(message);
    const expected2 = acc2.snapshotItems();
    assert.equal(manager.openRun('r2', acc2.spill(), acc2.weightBytes), true);
    await waitFor(() => manager.stats().pendingBytes === 0);
    const secondResync = await startResync(manager, 'r2', 'resync-new-run', { boundarySeq: acc2.lastSeq }).done;
    assert.deepEqual(secondResync.payload?.items, expected2);
  } finally {
    manager.close();
  }
});

test('worker restart retries are bounded and fail open runs instead of looping forever', async () => {
  const stateDir = tempState();
  const crashModule = path.join(stateDir, 'crash-worker.mjs');
  fs.writeFileSync(
    crashModule,
    "import { parentPort } from 'node:worker_threads';\nparentPort.postMessage({ type: 'ready' });\nprocess.exit(1);\n",
  );
  const logs: string[] = [];
  const failures: Array<[string, RunSpoolFailure]> = [];
  const manager = new RunSpoolManager({
    stateDir,
    workerModule: pathToFileURL(crashModule),
    limits: {
      memoryLimitBytes: 512,
      runLimitBytes: 1024 * 1024,
      globalLimitBytes: 4 * 1024 * 1024,
      softWatermarkBytes: 512 * 1024,
      writeChunkBytes: 1024,
    },
    onLog: (event) => logs.push(event),
    onFailure: (runId, reason) => failures.push([runId, reason]),
  });
  try {
    const acc = new RunLiveAccumulator({
      runId: 'r1',
      sessionId: 's1',
      backend: 'claude-code',
      startedAt: '2026-01-01T00:00:00.000Z',
    });
    for (const message of events('r1', 1, 'crash')) acc.apply(message);
    assert.equal(manager.openRun('r1', acc.spill(), acc.weightBytes), true);
    await waitFor(() => logs.includes('spool_worker_restart_give_up'), 10_000);
    await waitFor(() => failures.length > 0);
    assert.ok(logs.filter((event) => event === 'spool_worker_restart_scheduled').length <= 5);
    assert.equal(failures[0]?.[0], 'r1');
    assert.equal(failures[0]?.[1], 'spool_write_failed');
    assert.equal(manager.stats().runs, 0);
  } finally {
    manager.close();
  }
});

function spoolFiles(stateDir: string): string[] {
  try {
    return fs.readdirSync(path.join(stateDir, 'run-spool')).sort();
  } catch {
    return [];
  }
}

function snapshotFor(runId: string, text: string) {
  const acc = new RunLiveAccumulator({
    runId,
    sessionId: 's1',
    backend: 'claude-code',
    startedAt: '2026-01-01T00:00:00.000Z',
  });
  acc.apply({
    type: 'user_item',
    runId,
    item: { kind: 'user', id: 'u1', turnId: 't1', text, timestamp: '2026-01-01T00:00:00.000Z' },
  });
  const weight = acc.weightBytes;
  const snapshot = acc.spill();
  return { snapshot, weight };
}

/**
 * A wrapper worker that behaves like the real one on its first spawn (until a
 * marker file exists) and then exits non-zero on every later spawn, so tests
 * can let a run write its spool and then force the restart/give-up path.
 */
function flakyWorkerModule(stateDir: string): URL {
  const marker = path.join(stateDir, 'flaky-worker.marker');
  const modulePath = path.join(stateDir, 'flaky-worker.mjs');
  const tsxApiPath = createRequire(import.meta.url).resolve('tsx/esm/api');
  const tsxApi = pathToFileURL(tsxApiPath.replace(/index\.cjs$/, 'index.mjs')).href;
  const realWorker = new URL('./run-spool-worker.ts', import.meta.url).href;
  fs.writeFileSync(
    modulePath,
    [
      "import fs from 'node:fs';",
      "import { parentPort } from 'node:worker_threads';",
      `import { register } from ${JSON.stringify(tsxApi)};`,
      `const marker = ${JSON.stringify(marker)};`,
      'if (fs.existsSync(marker)) {',
      "  parentPort.postMessage({ type: 'ready' });",
      '  process.exit(1);',
      '}',
      "fs.writeFileSync(marker, '1');",
      'register();',
      `const core = await import(${JSON.stringify(realWorker)});`,
      'core.startSpoolWorker((message) => parentPort.postMessage(message));',
      "parentPort.on('message', (message) => core.handleSpoolMessage(message));",
    ].join('\n'),
  );
  return pathToFileURL(modulePath);
}

test('closing a run while the worker is restarting deletes its spool file', async () => {
  const stateDir = tempState();
  const logs: string[] = [];
  const manager = new RunSpoolManager({
    stateDir,
    limits: {
      memoryLimitBytes: 512,
      runLimitBytes: 4 * 1024 * 1024,
      globalLimitBytes: 16 * 1024 * 1024,
      softWatermarkBytes: 2 * 1024 * 1024,
      writeChunkBytes: 1024,
    },
    onLog: (event) => logs.push(event),
  });
  try {
    const { snapshot, weight } = snapshotFor('r1', 'before-outage');
    assert.equal(manager.openRun('r1', snapshot, weight), true);
    await waitFor(() => manager.stats().pendingBytes === 0 && manager.stats().spoolBytes > 0);
    assert.equal(spoolFiles(stateDir).length, 1);

    const worker = (manager as unknown as { worker: { terminate: () => Promise<number> } }).worker;
    await worker.terminate();
    // The replacement is still waiting on its restart timer here.
    manager.closeRun('r1');
    assert.equal(manager.stats().runs, 0);
    assert.equal(manager.stats().globalBytes, 0);
    await waitFor(() => spoolFiles(stateDir).length === 0);

    // Once the replacement worker is up it must not resurrect the closed run.
    await waitFor(() => (manager as unknown as { worker: unknown }).worker !== null);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(spoolFiles(stateDir), []);
    assert.ok(logs.includes('spool_worker_failed'));
  } finally {
    manager.close();
  }
});

test('giving up on worker restarts deletes the spool files of failed runs', async () => {
  const stateDir = tempState();
  const logs: string[] = [];
  const failures: Array<[string, RunSpoolFailure]> = [];
  const manager = new RunSpoolManager({
    stateDir,
    workerModule: flakyWorkerModule(stateDir),
    limits: {
      memoryLimitBytes: 512,
      runLimitBytes: 1024 * 1024,
      globalLimitBytes: 4 * 1024 * 1024,
      softWatermarkBytes: 512 * 1024,
      writeChunkBytes: 1024,
    },
    onLog: (event) => logs.push(event),
    onFailure: (runId, reason) => failures.push([runId, reason]),
  });
  try {
    const { snapshot, weight } = snapshotFor('r1', 'persisted-before-restart-loop');
    assert.equal(manager.openRun('r1', snapshot, weight), true);
    await waitFor(() => manager.stats().pendingBytes === 0 && manager.stats().spoolBytes > 0);
    assert.equal(spoolFiles(stateDir).length, 1);

    const worker = (manager as unknown as { worker: { terminate: () => Promise<number> } }).worker;
    await worker.terminate();
    await waitFor(() => logs.includes('spool_worker_restart_give_up'), 10_000);
    await waitFor(() => failures.length > 0);
    assert.deepEqual(failures[0], ['r1', 'spool_write_failed']);
    assert.equal(manager.stats().runs, 0);
    assert.equal(manager.stats().spoolBytes, 0);
    assert.equal(manager.stats().pendingBytes, 0);
    await waitFor(() => spoolFiles(stateDir).length === 0);

    // A new run during the cooldown fails in a controlled way and leaves nothing behind.
    const second = snapshotFor('r2', 'during-cooldown');
    assert.equal(manager.openRun('r2', second.snapshot, second.weight), false);
    await waitFor(() => failures.length > 1);
    assert.equal(failures[1]?.[0], 'r2');
    assert.deepEqual(spoolFiles(stateDir), []);
  } finally {
    manager.close();
  }
});

test('recovering the worker sweeps spool files and temp files no live run owns', async () => {
  const stateDir = tempState();
  const logs: string[] = [];
  const manager = new RunSpoolManager({
    stateDir,
    limits: {
      memoryLimitBytes: 512,
      runLimitBytes: 4 * 1024 * 1024,
      globalLimitBytes: 16 * 1024 * 1024,
      softWatermarkBytes: 2 * 1024 * 1024,
      writeChunkBytes: 1024,
    },
    onLog: (event) => logs.push(event),
  });
  try {
    const { snapshot, weight } = snapshotFor('r1', 'still-live');
    assert.equal(manager.openRun('r1', snapshot, weight), true);
    await waitFor(() => manager.stats().pendingBytes === 0 && manager.stats().spoolBytes > 0);
    const liveFiles = spoolFiles(stateDir);
    assert.equal(liveFiles.length, 1);

    const dir = path.join(stateDir, 'run-spool');
    fs.writeFileSync(path.join(dir, 'orphan.spool'), 'stale\n');
    fs.writeFileSync(path.join(dir, 'orphan.spool.tmp'), 'stale\n');
    fs.writeFileSync(path.join(dir, `${liveFiles[0]}.tmp`), 'leftover-compaction\n');

    const worker = (manager as unknown as { worker: { terminate: () => Promise<number> } }).worker;
    await worker.terminate();
    await waitFor(() => logs.includes('spool_worker_recovering'));
    await waitFor(() => spoolFiles(stateDir).length === 1);
    assert.deepEqual(spoolFiles(stateDir), liveFiles);
    assert.equal(manager.stats().hardTerminations, 0);
  } finally {
    manager.close();
  }
});

test('a reopened run releases persisted pending appends by seq so bytes are never double-counted', async () => {
  const stateDir = tempState();
  const silentModule = path.join(stateDir, 'silent-worker.mjs');
  fs.writeFileSync(
    silentModule,
    [
      "import { parentPort } from 'node:worker_threads';",
      "parentPort.postMessage({ type: 'ready' });",
      "parentPort.on('message', () => {});",
    ].join('\n'),
  );
  const manager = new RunSpoolManager({
    stateDir,
    workerModule: pathToFileURL(silentModule),
    limits: {
      memoryLimitBytes: 512,
      runLimitBytes: 1024 * 1024,
      globalLimitBytes: 4 * 1024 * 1024,
      softWatermarkBytes: 512 * 1024,
      writeChunkBytes: 1024,
    },
  });
  const deliver = (message: WorkerToSpool) =>
    (manager as unknown as { onWorkerMessage: (message: WorkerToSpool) => void }).onWorkerMessage(message);
  try {
    const { snapshot, weight } = snapshotFor('r1', 'snapshot');
    const snapshotSeq = snapshot.seq;
    assert.equal(manager.openRun('r1', snapshot, weight), true);
    assert.ok(weight > 0);
    assert.equal(manager.stats().pendingBytes, weight);

    deliver({ type: 'open-ack', runId: 'r1', seq: snapshotSeq, fileBytes: 1000 });
    assert.equal(manager.stats().pendingBytes, 0);
    assert.equal(manager.stats().spoolBytes, 1000);
    assert.equal(manager.stats().globalBytes, 1000);

    const delta = (text: string): ServerMsg => ({
      type: 'block_delta',
      runId: 'r1',
      itemId: 'a1',
      blockId: 'a1:0',
      channel: 'text',
      text,
    });
    assert.equal(manager.append('r1', snapshotSeq + 1, delta('two')), true);
    assert.equal(manager.append('r1', snapshotSeq + 2, delta('six')), true);
    const perAppend = manager.stats().pendingBytes / 2;
    assert.ok(perAppend > 0);

    // A stale ack for an already-persisted seq must not release a newer pending append.
    deliver({ type: 'append-ack', runId: 'r1', seq: snapshotSeq + 1, bytes: 0, fileBytes: 1000 });
    assert.equal(manager.stats().pendingBytes, perAppend);
    deliver({ type: 'append-ack', runId: 'r1', seq: snapshotSeq + 2, bytes: 0, fileBytes: 1000 });
    assert.equal(manager.stats().pendingBytes, 0);

    // After a worker crash, both appends were persisted on disk before the
    // reopen: the open-ack releases them together with the new file bytes.
    assert.equal(manager.append('r1', snapshotSeq + 3, delta('one')), true);
    assert.equal(manager.append('r1', snapshotSeq + 4, delta('ten')), true);
    assert.equal(manager.stats().pendingBytes, perAppend * 2);
    deliver({ type: 'open-ack', runId: 'r1', seq: snapshotSeq + 4, fileBytes: 2400 });
    assert.equal(manager.stats().pendingBytes, 0);
    assert.equal(manager.stats().spoolBytes, 2400);
    assert.equal(manager.stats().globalBytes, 2400);
    // The replayed appends are acked again with zero bytes; nothing changes.
    deliver({ type: 'append-ack', runId: 'r1', seq: snapshotSeq + 3, bytes: 0, fileBytes: 2400 });
    deliver({ type: 'append-ack', runId: 'r1', seq: snapshotSeq + 4, bytes: 0, fileBytes: 2400 });
    assert.equal(manager.stats().pendingBytes, 0);
    assert.equal(manager.stats().globalBytes, 2400);
  } finally {
    manager.close();
  }
});

test('a run id reused right after close opens a clean file without racing the old delete', async () => {
  const stateDir = tempState();
  const manager = new RunSpoolManager({
    stateDir,
    limits: {
      memoryLimitBytes: 512,
      runLimitBytes: 4 * 1024 * 1024,
      globalLimitBytes: 16 * 1024 * 1024,
      softWatermarkBytes: 2 * 1024 * 1024,
      writeChunkBytes: 1024,
    },
  });
  try {
    const first = snapshotFor('r1', 'first-incarnation');
    assert.equal(manager.openRun('r1', first.snapshot, first.weight), true);
    await waitFor(() => manager.stats().pendingBytes === 0 && manager.stats().spoolBytes > 0);

    manager.closeRun('r1');
    const second = snapshotFor('r1', 'second-incarnation');
    assert.equal(manager.openRun('r1', second.snapshot, second.weight), true);
    await waitFor(() => manager.stats().pendingBytes === 0 && manager.stats().spoolBytes > 0);
    // Give a stale main-thread delete time to (not) remove the new file.
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(spoolFiles(stateDir).length, 1);

    const collected = await startResync(manager, 'r1', 'resync-reused', { boundarySeq: second.snapshot.seq }).done;
    assert.deepEqual(collected.payload?.items, second.snapshot.items);
    assert.equal(manager.stats().hardTerminations, 0);
  } finally {
    manager.close();
  }
});

test('a worker that exits with code 0 is still treated as a failure', async () => {
  const stateDir = tempState();
  const zeroModule = path.join(stateDir, 'zero-worker.mjs');
  fs.writeFileSync(
    zeroModule,
    [
      "import { parentPort } from 'node:worker_threads';",
      "parentPort.postMessage({ type: 'ready' });",
      'process.exit(0);',
    ].join('\n'),
  );
  const logs: string[] = [];
  const manager = new RunSpoolManager({
    stateDir,
    workerModule: pathToFileURL(zeroModule),
    limits: {
      memoryLimitBytes: 512,
      runLimitBytes: 1024 * 1024,
      globalLimitBytes: 4 * 1024 * 1024,
      softWatermarkBytes: 512 * 1024,
      writeChunkBytes: 1024,
    },
    onLog: (event) => logs.push(event),
  });
  try {
    const { snapshot, weight } = snapshotFor('r1', 'zero-exit');
    manager.openRun('r1', snapshot, weight);
    await waitFor(() => logs.includes('spool_worker_failed'));
    await waitFor(() => logs.includes('spool_worker_restart_scheduled'));
  } finally {
    manager.close();
  }
});

function holdWriter(apiBootId: string): void {
  installWriterGate(apiBootId);
  const holder = { apiBootId, pid: process.pid, buildKey: 'test-build-key' };
  acceptWriteLease({ epoch: 1, state: 'granted', holder });
  acceptWriteLease({ epoch: 1, state: 'held', holder });
}

test('writer activation cleanup preserves active run spools and removes only orphan files', async () => {
  const stateDir = tempState();
  const manager = new RunSpoolManager({
    stateDir,
    limits: {
      memoryLimitBytes: 512,
      runLimitBytes: 4 * 1024 * 1024,
      globalLimitBytes: 16 * 1024 * 1024,
      softWatermarkBytes: 2 * 1024 * 1024,
      writeChunkBytes: 1024,
    },
  });
  try {
    holdWriter('api-live');
    assert.equal(canWritePersistentState(), true);
    const { snapshot, weight } = snapshotFor('live-run', 'still-active');
    assert.equal(manager.openRun('live-run', snapshot, weight), true);
    await waitFor(() => manager.stats().pendingBytes === 0 && manager.stats().spoolBytes > 0);
    const liveFiles = spoolFiles(stateDir);
    assert.equal(liveFiles.length, 1);
    const dir = path.join(stateDir, 'run-spool');
    const liveFile = path.join(dir, liveFiles[0]!);
    const liveTmp = `${liveFile}.tmp`;
    fs.writeFileSync(liveTmp, 'in-flight-compaction\n');
    fs.writeFileSync(path.join(dir, 'orphan-from-previous-boot.spool'), 'stale\n');

    const removed = manager.cleanupOrphanSpools();
    assert.equal(removed, 1, 'only the orphan spool is removed');
    assert.equal(fs.existsSync(liveFile), true, 'active run spool must survive writer activation cleanup');
    assert.equal(fs.existsSync(liveTmp), true, 'active compaction temp file must survive cleanup');
    assert.equal(fs.existsSync(path.join(dir, 'orphan-from-previous-boot.spool')), false);
    assert.equal(manager.hasRun('live-run'), true);

    const resync = startResync(manager, 'live-run', 'resync-active-after-cleanup', {
      boundarySeq: 0,
    });
    const collected = await resync.done;
    assert.ok(collected.commit, 'resync succeeds for the active run after cleanup');
  } finally {
    manager.close();
    resetWriterGateForTests();
  }
});

test('writer activation cleanup keeps a pending run whose spool is not open-acked yet', async () => {
  const stateDir = tempState();
  const silentModule = path.join(stateDir, 'silent-worker.mjs');
  fs.writeFileSync(
    silentModule,
    [
      "import { parentPort } from 'node:worker_threads';",
      "parentPort.postMessage({ type: 'ready' });",
      "parentPort.on('message', () => {});",
    ].join('\n'),
  );
  const manager = new RunSpoolManager({
    stateDir,
    workerModule: pathToFileURL(silentModule),
    limits: {
      memoryLimitBytes: 512,
      runLimitBytes: 1024 * 1024,
      globalLimitBytes: 4 * 1024 * 1024,
      softWatermarkBytes: 512 * 1024,
      writeChunkBytes: 1024,
    },
  });
  try {
    holdWriter('api-pending');
    const { snapshot, weight } = snapshotFor('pending-run', 'pending-open');
    assert.equal(manager.openRun('pending-run', snapshot, weight), true);
    const dir = path.join(stateDir, 'run-spool');
    fs.mkdirSync(dir, { recursive: true });
    const name = `${createHash('sha256').update('pending-run').digest('hex').slice(0, 40)}.spool`;
    const pendingFile = path.join(dir, name);
    fs.writeFileSync(pendingFile, 'pending\r\n');
    fs.writeFileSync(path.join(dir, 'orphan.spool'), 'stale\n');

    assert.equal(manager.cleanupOrphanSpools(), 1);
    assert.equal(fs.existsSync(pendingFile), true, 'pending (unacked) run spool must survive cleanup');
    assert.equal(fs.existsSync(path.join(dir, 'orphan.spool')), false);
  } finally {
    manager.close();
    resetWriterGateForTests();
  }
});

test('read-only supervised process never removes spool files on construct, cleanup or close', () => {
  const stateDir = tempState();
  const dir = path.join(stateDir, 'run-spool');
  fs.mkdirSync(dir, { recursive: true });
  const orphan = path.join(dir, 'orphan-from-previous-boot.spool');
  fs.writeFileSync(orphan, 'keep\n');
  installWriterGate('api-readonly');
  const manager = new RunSpoolManager({ stateDir });
  try {
    assert.equal(canWritePersistentState(), false);
    assert.equal(fs.existsSync(orphan), true, 'constructor must not clean spool files without write ownership');
    fs.writeFileSync(path.join(dir, 'another-orphan.spool'), 'keep\n');
    assert.equal(manager.cleanupOrphanSpools(), 0);
    assert.equal(fs.existsSync(orphan), true);
    assert.equal(fs.existsSync(path.join(dir, 'another-orphan.spool')), true);
  } finally {
    manager.close();
    assert.equal(fs.existsSync(orphan), true, 'close must not clean spool files without write ownership');
    resetWriterGateForTests();
  }
});
