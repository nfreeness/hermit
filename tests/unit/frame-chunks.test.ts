import assert from 'node:assert/strict';
import test from 'node:test';
import type { FrameChunkMsg } from '@hermit/protocol';
import {
  MAX_FRAME_PAYLOAD_CHARS,
  applyFrameChunkFrame,
  emptyFrameChunkAssembly,
  isFrameChunkMessage,
} from '@hermit/protocol';

function chunked(payload: string, size: number, id = 'f1'): FrameChunkMsg[] {
  const frames: FrameChunkMsg[] = [];
  const count = Math.max(1, Math.ceil(payload.length / size));
  for (let index = 0; index < count; index += 1) {
    frames.push({
      type: 'frame_chunk',
      id,
      index,
      count,
      data: payload.slice(index * size, (index + 1) * size),
    });
  }
  return frames;
}

function assemble(frames: FrameChunkMsg[]): string {
  let state = emptyFrameChunkAssembly();
  let payload: string | undefined;
  for (const frame of frames) {
    const result = applyFrameChunkFrame(state, frame);
    assert.equal(result.ok, true, result.ok ? '' : result.code);
    state = result.state;
    if (result.payload !== undefined) payload = result.payload;
  }
  assert.ok(payload !== undefined, 'expected completed payload');
  assert.equal(state.id, null);
  assert.equal(state.parts.length, 0);
  return payload;
}

test('ordered chunks reassemble the exact payload and single-chunk frames pass through', () => {
  const payload = JSON.stringify({ type: 'notice', text: 'hello world' });
  const frames = chunked(payload, 7);
  assert.ok(frames.length > 1);
  assert.equal(assemble(frames), payload);

  const single = chunked(payload, payload.length + 10);
  assert.equal(single.length, 1);
  assert.equal(single[0]!.index, 0);
  assert.equal(single[0]!.count, 1);
  assert.equal(assemble(single), payload);
});

test('split surrogate pairs, lone surrogates, controls and CJK survive UTF-16 slicing', () => {
  const payload = JSON.stringify({
    type: 'notice',
    text: `前\u0000后😀\ud800中\u001f 结束`,
  });
  const codeUnits = Array.from({ length: payload.length }, (_, index) => index);
  assert.ok(codeUnits.length > 2);
  for (const size of [1, 2, 3, 5, 13, payload.length - 1]) {
    const frames = chunked(payload, size);
    assert.equal(assemble(frames), payload);
    assert.deepEqual(JSON.parse(assemble(frames)), JSON.parse(payload));
  }
});

test('index 0 restarts assembly and discards a partial frame', () => {
  let state = emptyFrameChunkAssembly();
  const first = applyFrameChunkFrame(state, { type: 'frame_chunk', id: 'old', index: 0, count: 3, data: 'ab' });
  assert.equal(first.ok, true);
  state = first.state;

  const restart = applyFrameChunkFrame(state, { type: 'frame_chunk', id: 'new', index: 0, count: 2, data: 'xy' });
  assert.equal(restart.ok, true);
  state = restart.state;

  // Even the same id at index 0 starts over rather than appending.
  const sameIdRestart = applyFrameChunkFrame(state, {
    type: 'frame_chunk',
    id: 'new',
    index: 0,
    count: 2,
    data: 'X',
  });
  assert.equal(sameIdRestart.ok, true);
  state = sameIdRestart.state;

  const done = applyFrameChunkFrame(state, { type: 'frame_chunk', id: 'new', index: 1, count: 2, data: 'z' });
  assert.equal(done.ok, true);
  assert.equal(done.ok ? done.payload : '', 'Xz');
});

test('out-of-order, duplicate, id/count mismatch and malformed frames are rejected', () => {
  let state = emptyFrameChunkAssembly();
  const first = applyFrameChunkFrame(state, { type: 'frame_chunk', id: 'f1', index: 0, count: 3, data: 'a' });
  assert.equal(first.ok, true);
  state = first.state;

  const cases: Array<{ frame: FrameChunkMsg; code: string }> = [
    { frame: { type: 'frame_chunk', id: 'f1', index: 2, count: 3, data: 'c' }, code: 'frame_chunk_out_of_order' },
    { frame: { type: 'frame_chunk', id: 'f2', index: 1, count: 3, data: 'b' }, code: 'frame_chunk_out_of_order' },
    { frame: { type: 'frame_chunk', id: 'f1', index: 1, count: 4, data: 'b' }, code: 'frame_chunk_out_of_order' },
    { frame: { type: 'frame_chunk', id: '', index: 1, count: 3, data: 'b' }, code: 'frame_chunk_invalid' },
    { frame: { type: 'frame_chunk', id: 'x'.repeat(65), index: 1, count: 3, data: 'b' }, code: 'frame_chunk_invalid' },
    { frame: { type: 'frame_chunk', id: 'f1', index: -1, count: 3, data: 'b' }, code: 'frame_chunk_invalid' },
    { frame: { type: 'frame_chunk', id: 'f1', index: 3, count: 3, data: 'b' }, code: 'frame_chunk_invalid' },
    { frame: { type: 'frame_chunk', id: 'f1', index: 1.5, count: 3, data: 'b' }, code: 'frame_chunk_invalid' },
    { frame: { type: 'frame_chunk', id: 'f1', index: 1, count: 0, data: 'b' }, code: 'frame_chunk_invalid' },
    { frame: { type: 'frame_chunk', id: 'f1', index: 1, count: 3, data: 5 as never }, code: 'frame_chunk_invalid' },
  ];
  for (const entry of cases) {
    const result = applyFrameChunkFrame(state, entry.frame);
    assert.equal(result.ok, false);
    assert.equal(result.ok ? '' : result.code, entry.code, JSON.stringify(entry.frame));
    assert.equal(result.state.id, null, 'an error resets the partial assembly');
  }

  // After a rejected frame, index 0 starts a clean new assembly.
  const fresh = applyFrameChunkFrame(emptyFrameChunkAssembly(), {
    type: 'frame_chunk',
    id: 'f1',
    index: 0,
    count: 2,
    data: 'a',
  });
  assert.equal(fresh.ok, true);
  const done = applyFrameChunkFrame(fresh.state, { type: 'frame_chunk', id: 'f1', index: 1, count: 2, data: 'b' });
  assert.equal(done.ok, true);
  assert.equal(done.ok ? done.payload : '', 'ab');
});

test('isFrameChunkMessage validates fields and safe integers', () => {
  assert.equal(isFrameChunkMessage({ type: 'frame_chunk', id: 'f1', index: 0, count: 1, data: '' }), true);
  assert.equal(
    isFrameChunkMessage({ type: 'frame_chunk', id: 'f1', index: 0, count: Number.MAX_SAFE_INTEGER + 1, data: '' }),
    false,
  );
  for (const value of [
    null,
    [],
    'frame_chunk',
    { type: 'frame_chunk' },
    { type: 'other', id: 'f1', index: 0, count: 1, data: '' },
    { type: 'frame_chunk', id: 1, index: 0, count: 1, data: '' },
    { type: 'frame_chunk', id: 'f1', index: 0, count: 2.5, data: '' },
    { type: 'frame_chunk', id: 'f1', index: 0, count: 1, data: null },
  ]) {
    assert.equal(isFrameChunkMessage(value), false, JSON.stringify(value));
  }
});

test('reassembly rejects payloads past the engine safety ceiling', () => {
  const state = {
    id: 'f1',
    count: 2,
    nextIndex: 1,
    parts: [] as string[],
    chars: MAX_FRAME_PAYLOAD_CHARS,
  };
  const result = applyFrameChunkFrame(state, { type: 'frame_chunk', id: 'f1', index: 1, count: 2, data: 'x' });
  assert.equal(result.ok, false);
  assert.equal(result.ok ? '' : result.code, 'frame_chunk_overflow');
  assert.equal(result.state.id, null);
});
