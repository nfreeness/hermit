import assert from 'node:assert/strict';
import test from 'node:test';
import type { RunResyncPayload, RunResyncStartMsg, RunSnapshot } from '@hermit/protocol';
import {
  RUN_RESYNC_VERSION,
  applyRunResyncFrame,
  bytesToBase64,
  emptyRunResyncAssembly,
  sha256Hex,
} from '@hermit/protocol';

function snapshot(runId = 'r1', seq = 0): RunSnapshot {
  return {
    runId,
    sessionId: 's1',
    cwd: '/tmp',
    startedAt: '2026-01-01T00:00:00.000Z',
    status: 'running',
    events: [],
    seq,
  };
}

function encode(payload: RunResyncPayload) {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  return { bytes, sha: sha256Hex(bytes) };
}

function startFrame(payload: RunResyncPayload, extra: Partial<RunResyncStartMsg> = {}): RunResyncStartMsg {
  const { bytes, sha } = encode(payload);
  return {
    type: 'run_resync_start',
    resyncId: 'rs1',
    runId: 'r1',
    sessionId: 's1',
    seq: payload.run.seq,
    totalBytes: bytes.length,
    totalChunks: 1,
    sha256: sha,
    chunkBytes: bytes.length,
    ...extra,
  };
}

function complete(payload: RunResyncPayload, extra: Partial<RunResyncStartMsg> = {}) {
  const { bytes, sha } = encode(payload);
  let state = emptyRunResyncAssembly();
  const started = applyRunResyncFrame(state, startFrame(payload, extra), 1000);
  assert.equal(started.ok, true);
  state = started.state;
  const chunked = applyRunResyncFrame(state, {
    type: 'run_resync_chunk',
    resyncId: 'rs1',
    runId: 'r1',
    index: 0,
    data: bytesToBase64(bytes),
  });
  assert.equal(chunked.ok, true);
  state = chunked.state;
  const committed = applyRunResyncFrame(state, {
    type: 'run_resync_commit',
    resyncId: 'rs1',
    runId: 'r1',
    seq: payload.run.seq,
    totalBytes: bytes.length,
    totalChunks: 1,
    sha256: sha,
  });
  return { started, committed };
}

test('run_resync_start accepts optional runnerGeneration and reset and records them in the assembly', () => {
  const payload: RunResyncPayload = {
    version: RUN_RESYNC_VERSION,
    run: snapshot('r1', 5),
    items: [{ kind: 'user', id: 'u1', turnId: 't1', text: 'hello', timestamp: '2026-01-01T00:00:00.000Z' }],
  };
  const { started, committed } = complete(payload, { runnerGeneration: 2, reset: true });
  assert.equal(started.ok, true);
  assert.equal(started.state.runnerGeneration, 2);
  assert.equal(started.state.reset, true);
  assert.equal(started.state.seq, 5);
  assert.equal(committed.ok, true);
  assert.deepEqual(committed.ok && committed.payload, payload);

  // Missing fields preserve the old 0.2.4 shape and default values.
  const legacy = complete(payload);
  assert.equal(legacy.started.ok, true);
  assert.equal(legacy.started.state.runnerGeneration, null);
  assert.equal(legacy.started.state.reset, false);
  assert.equal(legacy.committed.ok, true);
});

test('run_resync_start rejects malformed runnerGeneration and reset values', () => {
  const payload: RunResyncPayload = { version: RUN_RESYNC_VERSION, run: snapshot('r1', 0), items: [] };
  for (const runnerGeneration of [0, -1, 1.5, '1', null, Number.NaN]) {
    const result = applyRunResyncFrame(emptyRunResyncAssembly(), {
      ...startFrame(payload),
      runnerGeneration: runnerGeneration as never,
    });
    assert.equal(result.ok, false, String(runnerGeneration));
    assert.equal(result.ok ? '' : result.code, 'resync_invalid_payload');
  }
  for (const reset of [false, 1, 'true', null]) {
    const result = applyRunResyncFrame(emptyRunResyncAssembly(), {
      ...startFrame(payload),
      reset: reset as never,
    });
    assert.equal(result.ok, false, String(reset));
    assert.equal(result.ok ? '' : result.code, 'resync_invalid_payload');
  }
});

test('snapshot seq must match the start/commit cursor seq', () => {
  // Payload says seq 4 while start/commit carry seq 5.
  const mismatched: RunResyncPayload = { version: RUN_RESYNC_VERSION, run: snapshot('r1', 4), items: [] };
  const { bytes, sha } = encode(mismatched);
  const started = applyRunResyncFrame(
    emptyRunResyncAssembly(),
    {
      type: 'run_resync_start',
      resyncId: 'rs1',
      runId: 'r1',
      sessionId: 's1',
      seq: 5,
      runnerGeneration: 1,
      totalBytes: bytes.length,
      totalChunks: 1,
      sha256: sha,
      chunkBytes: bytes.length,
    },
    1000,
  );
  assert.equal(started.ok, true);
  const chunked = applyRunResyncFrame(started.state, {
    type: 'run_resync_chunk',
    resyncId: 'rs1',
    runId: 'r1',
    index: 0,
    data: bytesToBase64(bytes),
  });
  assert.equal(chunked.ok, true);
  const badCommit = applyRunResyncFrame(chunked.state, {
    type: 'run_resync_commit',
    resyncId: 'rs1',
    runId: 'r1',
    seq: 5,
    totalBytes: bytes.length,
    totalChunks: 1,
    sha256: sha,
  });
  assert.equal(badCommit.ok, false);
  assert.equal(badCommit.ok ? '' : badCommit.code, 'resync_invalid_payload');

  // A snapshot without a numeric seq is also rejected.
  const missingSeq: RunResyncPayload = {
    version: RUN_RESYNC_VERSION,
    run: { ...snapshot('r1', 0), seq: undefined as never },
    items: [],
  };
  const { bytes: badBytes, sha: badSha } = encode(missingSeq);
  const missingStart = applyRunResyncFrame(emptyRunResyncAssembly(), {
    type: 'run_resync_start',
    resyncId: 'rs2',
    runId: 'r1',
    sessionId: 's1',
    seq: 0,
    totalBytes: badBytes.length,
    totalChunks: 1,
    sha256: badSha,
    chunkBytes: badBytes.length,
  });
  assert.equal(missingStart.ok, true);
  const missingChunk = applyRunResyncFrame(missingStart.state, {
    type: 'run_resync_chunk',
    resyncId: 'rs2',
    runId: 'r1',
    index: 0,
    data: bytesToBase64(badBytes),
  });
  assert.equal(missingChunk.ok, true);
  const missingCommit = applyRunResyncFrame(missingChunk.state, {
    type: 'run_resync_commit',
    resyncId: 'rs2',
    runId: 'r1',
    seq: 0,
    totalBytes: badBytes.length,
    totalChunks: 1,
    sha256: badSha,
  });
  assert.equal(missingCommit.ok, false);
  assert.equal(missingCommit.ok ? '' : missingCommit.code, 'resync_invalid_payload');
});
