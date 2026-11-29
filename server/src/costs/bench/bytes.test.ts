import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatBytes, parseBytes } from './bytes.js';

test('byte sizes accept the units the benchmark flags use', () => {
  assert.equal(parseBytes('512'), 512);
  assert.equal(parseBytes('32MB'), 32 * 1024 ** 2);
  assert.equal(parseBytes('10 GB'), 10 * 1024 ** 3);
  assert.equal(parseBytes('1.5TB'), Math.round(1.5 * 1024 ** 4));
});

test('invalid sizes are rejected', () => {
  assert.throws(() => parseBytes('lots'), /invalid byte size/);
  assert.throws(() => parseBytes('10PB'), /invalid byte size/);
});

test('formatting keeps the report readable', () => {
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(2 * 1024 ** 2), '2.0 MB');
  assert.equal(formatBytes(10 * 1024 ** 3), '10.00 GB');
});
