import assert from 'node:assert/strict';
import test from 'node:test';
import { serializeJsonChunks } from './stream-serialize.js';

function serialized(value: unknown, chunkSize = 32 * 1024): string {
  return [...serializeJsonChunks(value, chunkSize)].join('');
}

test('streaming serialization is byte-identical to JSON.stringify', () => {
  const values: unknown[] = [
    null,
    true,
    0,
    -1.25,
    1e21,
    'plain',
    'quote " slash \\ tab\t newline\n ctrl\u0001',
    'emoji 😀 and 中文 and astral 𝌆',
    '\ud800 lone high and \udc00 lone low',
    [1, null, 'x', undefined, () => 1, Symbol('s')],
    { a: 1, b: undefined, c: null, d: [true, false], e: { nested: '值' } },
    { 'weird"key\\': 'v', '\u2028': '\u2029' },
  ];
  for (const value of values) {
    assert.equal(serialized(value), JSON.stringify(value));
    assert.equal(serialized(value, 1), JSON.stringify(value));
    assert.equal(serialized(value, 7), JSON.stringify(value));
  }
});

test('streaming chunks respect the requested chunk size and split surrogate pairs safely', () => {
  const value = {
    text: `${'a'.repeat(10)}😀${'\\'.repeat(5)}${'中'.repeat(20)}`,
    list: Array.from({ length: 50 }, (_, i) => ({ i, s: `${i}-${'x'.repeat(7)}` })),
  };
  const chunks = [...serializeJsonChunks(value, 16)];
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.equal(chunk.length <= 16 * 7 + 16, true);
    // A chunk boundary never leaves half of a surrogate pair escaped.
    assert.equal(/[\ud800-\udbff]$/.test(chunk), false);
  }
  assert.equal(chunks.join(''), JSON.stringify(value));
});

test('serializeJsonChunks does not retain one giant string for large arrays', () => {
  const value = { items: Array.from({ length: 2000 }, (_, i) => ({ id: i, text: 'x'.repeat(100) })) };
  const expected = JSON.stringify(value);
  let total = 0;
  let chunks = 0;
  let maxChunk = 0;
  for (const chunk of serializeJsonChunks(value)) {
    total += chunk.length;
    chunks += 1;
    maxChunk = Math.max(maxChunk, chunk.length);
  }
  assert.equal(total, expected.length);
  assert.ok(chunks > 5);
  assert.ok(maxChunk < expected.length / 2);
});

test('serialization is lazy: the first chunk never walks later values and canceled iteration stops', () => {
  let laterAccesses = 0;
  const value = {
    first: 'a'.repeat(70 * 1024),
    get second(): string {
      laterAccesses += 1;
      return 'b'.repeat(70 * 1024);
    },
    get third(): string {
      laterAccesses += 1;
      return 'c'.repeat(70 * 1024);
    },
  };
  const iterator = serializeJsonChunks(value, 1024);
  const first = iterator.next();
  assert.equal(first.done, false);
  assert.equal(first.value.startsWith('{"first":"'), true);
  assert.equal(first.value.length >= 1024, true);
  assert.equal(laterAccesses, 0, 'first chunk must not serialize later properties');
  iterator.return(undefined);
  assert.equal(laterAccesses, 0);
});

test('large body first chunk is produced without materializing the whole response', () => {
  const items = Array.from({ length: 12000 }, (_, i) => ({
    id: `item-${i}`,
    kind: 'assistant',
    text: `${i}-${'x'.repeat(1800)}`,
  }));
  const value = { summary: { id: 'large' }, items };
  const expectedLength = JSON.stringify(value).length;
  const before = process.memoryUsage();
  const started = performance.now();
  const iterator = serializeJsonChunks(value);
  const first = iterator.next();
  const firstMs = performance.now() - started;
  const after = process.memoryUsage();
  assert.equal(first.done, false);
  const firstChunk = first.value as string;
  assert.ok(firstChunk.length >= 32 * 1024 && firstChunk.length < 256 * 1024);
  assert.ok(firstMs < 500, `first chunk took ${firstMs.toFixed(1)}ms`);
  const heapDelta = after.heapUsed - before.heapUsed;
  const rssDelta = after.rss - before.rss;
  assert.ok(heapDelta < 16 * 1024 * 1024, `first chunk heap growth ${(heapDelta / 1048576).toFixed(1)}MB`);
  assert.ok(rssDelta < 64 * 1024 * 1024, `first chunk RSS growth ${(rssDelta / 1048576).toFixed(1)}MB`);

  let total = firstChunk.length;
  for (const chunk of iterator) total += chunk.length;
  assert.equal(total, expectedLength);
});
