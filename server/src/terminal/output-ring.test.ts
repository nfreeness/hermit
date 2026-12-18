import assert from 'node:assert/strict';
import test from 'node:test';
import { OutputRing, TERMINAL_RING_BYTES } from './output-ring.js';

test('ring keeps at most the byte limit across many multibyte appends', () => {
  const ring = new OutputRing(64);
  let expected = '';
  for (let index = 0; index < 200; index += 1) {
    const piece = `第${index}行-é-`;
    expected += piece;
    ring.append(piece);
    assert.ok(ring.byteLength <= 64, `ring grew to ${ring.byteLength}`);
    assert.ok(ring.stats().bytes <= 64);
  }
  const snapshot = ring.toString();
  assert.ok(snapshot.endsWith(expected.slice(-20)));
  assert.equal(snapshot.includes('\uFFFD'), false, 'trimming must not split UTF-8 code points');
  assert.ok(Buffer.byteLength(snapshot, 'utf8') <= 64);
});

test('ring truncates a single chunk larger than the limit from the front', () => {
  const ring = new OutputRing(128);
  ring.append('a'.repeat(500));
  assert.equal(ring.byteLength, 128);
  assert.equal(ring.stats().chunks, 1);
  assert.equal(ring.toString(), 'a'.repeat(128));
});

test('ring defaults to 256KB and clear releases bytes', () => {
  const ring = new OutputRing();
  assert.equal(ring.stats().limit, TERMINAL_RING_BYTES);
  assert.equal(TERMINAL_RING_BYTES, 256 * 1024);
  ring.append('x'.repeat(TERMINAL_RING_BYTES + 10_000));
  assert.equal(ring.byteLength, TERMINAL_RING_BYTES);
  ring.clear();
  assert.equal(ring.byteLength, 0);
  assert.equal(ring.toString(), '');
  assert.deepEqual(ring.stats(), { bytes: 0, limit: TERMINAL_RING_BYTES, chunks: 0 });
});

test('ring drops leading continuation bytes left by byte trimming', () => {
  // Each CJK character is 3 bytes; limit 8 lands inside the second character.
  const ring = new OutputRing(8);
  ring.append('汉字测试');
  assert.ok(ring.byteLength <= 8);
  const text = ring.toString();
  assert.equal(text.includes('\uFFFD'), false);
  assert.equal(text, '测试');
});
