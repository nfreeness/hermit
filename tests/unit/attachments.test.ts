import assert from 'node:assert/strict';
import test from 'node:test';
import type { ImageRef } from '@hermit/protocol';
import {
  addEnteringKeys,
  appendAttachments,
  createAttachmentKey,
  MAX_IMAGES,
  reconcileAttachments,
  removeAttachment,
  retainEnteringKeys,
} from '../../web/src/state/attachments.ts';

const image = (id: string): ImageRef => ({
  id,
  url: `/api/attachments/${id}`,
  mediaType: 'image/png',
  byteLength: 10,
});

test('attachment keys are unique and fall back when randomUUID is unavailable', () => {
  const keys = new Set(Array.from({ length: 20 }, () => createAttachmentKey()));
  assert.equal(keys.size, 20);
  const fallback = new Set(Array.from({ length: 20 }, () => createAttachmentKey(() => undefined)));
  assert.equal(fallback.size, 20);
  for (const key of fallback) assert.match(key, /^att-/);
});

test('reconcileAttachments pairs by position, fills missing and dedupes repeats', () => {
  const images = [image('a'), image('b'), image('c')];
  const paired = reconcileAttachments(images, ['k-a', 'k-b', 'k-c']);
  assert.deepEqual(paired.images, images);
  assert.deepEqual(paired.imageKeys, ['k-a', 'k-b', 'k-c']);

  const oldDraft = reconcileAttachments(images);
  assert.equal(oldDraft.imageKeys.length, 3);
  assert.equal(new Set(oldDraft.imageKeys).size, 3);
  assert.notDeepEqual(
    oldDraft.imageKeys,
    images.map((entry) => entry.id),
  );

  const repaired = reconcileAttachments(images, ['k-a', 7, 'k-a']);
  assert.equal(repaired.imageKeys.length, 3);
  assert.equal(repaired.imageKeys[0], 'k-a');
  assert.equal(new Set(repaired.imageKeys).size, 3);
  assert.ok(repaired.imageKeys[1]?.length);
  assert.notEqual(repaired.imageKeys[2], 'k-a');
  assert.equal(reconcileAttachments([], ['extra']).imageKeys.length, 0);
});

test('same image uploaded twice gets two instance keys', () => {
  const same = image('same-hash');
  const first = appendAttachments(
    { images: [], imageKeys: [] },
    [{ image: same, key: createAttachmentKey() }],
    MAX_IMAGES,
  );
  const second = appendAttachments(first.state, [{ image: same, key: createAttachmentKey() }], MAX_IMAGES);
  assert.equal(second.state.images.length, 2);
  assert.equal(second.state.imageKeys.length, 2);
  assert.notEqual(second.state.imageKeys[0], second.state.imageKeys[1]);
  assert.deepEqual(second.addedKeys, [second.state.imageKeys[1]]);
});

test('overlapping appends build on the latest state and cap by the latest count', () => {
  let state = reconcileAttachments([image('a'), image('b')]);
  const batchOne = appendAttachments(
    state,
    [
      { image: image('c'), key: 'k-c' },
      { image: image('d'), key: 'k-d' },
    ],
    MAX_IMAGES,
  );
  state = batchOne.state;
  // A second upload returns after the first one already committed its batch.
  const batchTwo = appendAttachments(
    state,
    [
      { image: image('e'), key: 'k-e' },
      { image: image('f'), key: 'k-f' },
      { image: image('g'), key: 'k-g' },
    ],
    MAX_IMAGES,
  );
  state = batchTwo.state;
  assert.deepEqual(
    state.images.map((entry) => entry.id),
    ['a', 'b', 'c', 'd', 'e', 'f'],
  );
  assert.equal(state.imageKeys.length, MAX_IMAGES);
  assert.deepEqual(batchOne.addedKeys, ['k-c', 'k-d']);
  assert.deepEqual(batchTwo.addedKeys, ['k-e', 'k-f']);

  const full = appendAttachments(state, [{ image: image('h'), key: 'k-h' }], MAX_IMAGES);
  assert.equal(full.state, state);
  assert.deepEqual(full.addedKeys, []);
});

test('removeAttachment acts on the latest list by key and keeps the rest stable', () => {
  const state = reconcileAttachments([image('a'), image('b'), image('c')], ['k-a', 'k-b', 'k-c']);
  const withoutMiddle = removeAttachment(state, 'k-b');
  assert.deepEqual(
    withoutMiddle.images.map((entry) => entry.id),
    ['a', 'c'],
  );
  assert.deepEqual(withoutMiddle.imageKeys, ['k-a', 'k-c']);

  const withoutFirst = removeAttachment(withoutMiddle, 'k-a');
  assert.deepEqual(withoutFirst.imageKeys, ['k-c']);

  const empty = removeAttachment(withoutFirst, 'k-c');
  assert.deepEqual(empty, { images: [], imageKeys: [] });
  // Removing an unknown key is a no-op, including an already-deleted key.
  assert.equal(removeAttachment(state, 'missing'), state);
  assert.equal(removeAttachment(empty, 'k-c'), empty);
});

test('uploads animate in only for returned keys; restore and reduced motion stay still', () => {
  const added = addEnteringKeys(new Set(), ['k-new'], false);
  assert.deepEqual([...added], ['k-new']);
  assert.equal(addEnteringKeys(added, ['k-new'], false), added);
  assert.equal(addEnteringKeys(new Set(), ['k-new'], true).size, 0);
  // Restoring a draft reconciles keys but never marks them as entering.
  const restored = reconcileAttachments([image('a'), image('b')], ['k-a', 'k-b']);
  assert.deepEqual(restored.imageKeys, ['k-a', 'k-b']);
  assert.deepEqual(addEnteringKeys(new Set(), [], false), new Set());

  const pruned = retainEnteringKeys(new Set(['k-a', 'k-b']), ['k-b']);
  assert.deepEqual([...pruned], ['k-b']);
  const unchanged = new Set(['k-b']);
  assert.equal(retainEnteringKeys(unchanged, ['k-b']), unchanged);
});
