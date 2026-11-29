import assert from 'node:assert/strict';
import test from 'node:test';
import { readJson, readRecord, removeKey, writeJson } from '../../web/src/state/viewStorage.ts';
import { fakeStorage } from './fakeStorage.ts';

test('readJson returns null for a missing or unreadable value', () => {
  const storage = fakeStorage();
  assert.equal(readJson(storage, 'missing'), null);
  storage.setItem('bad', '{not json');
  assert.equal(readJson(storage, 'bad'), null);
});

test('writeJson round-trips and never throws without storage', () => {
  const storage = fakeStorage();
  writeJson(storage, 'k', { a: 1 });
  assert.deepEqual(readJson(storage, 'k'), { a: 1 });
  assert.doesNotThrow(() => writeJson(null, 'k', { a: 1 }));
});

test('readRecord ignores arrays and primitives', () => {
  const storage = fakeStorage({
    array: '[1,2]',
    string: '"x"',
    object: '{"a":1}',
  });
  assert.deepEqual(readRecord(storage, 'array'), {});
  assert.deepEqual(readRecord(storage, 'string'), {});
  assert.deepEqual(readRecord(storage, 'object'), { a: 1 });
});

test('removeKey is best effort', () => {
  const storage = fakeStorage({ k: '1' });
  removeKey(storage, 'k');
  assert.equal(storage.getItem('k'), null);
  assert.doesNotThrow(() => removeKey(null, 'k'));
});
