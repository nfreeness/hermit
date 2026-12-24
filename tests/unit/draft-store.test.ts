import assert from 'node:assert/strict';
import test from 'node:test';
import {
  draftKey,
  isDraftStorageKey,
  LEGACY_KEY,
  listDraftIds,
  migrateDrafts,
  parseDraft,
  parseDraftTable,
  readDraft,
  writeDraft,
} from '../../web/src/state/draftStore.ts';
import { fakeStorage } from './fakeStorage.ts';

const image = {
  id: 'img-1',
  url: '/images/img-1',
  mediaType: 'image/png' as const,
  byteLength: 10,
};

test('a draft is keyed per conversation', () => {
  const storage = fakeStorage();
  writeDraft(storage, 'a', { text: 'first', images: [], imageKeys: [] });
  writeDraft(storage, 'b', { text: 'second', images: [], imageKeys: [] });
  assert.equal(readDraft(storage, 'a').text, 'first');
  assert.equal(readDraft(storage, 'b').text, 'second');
  assert.equal(readDraft(storage, 'c').text, '');
  assert.deepEqual(listDraftIds(storage).sort(), ['a', 'b']);
});

test('writing an empty draft is a no-op, so a loader cannot erase another window', () => {
  const storage = fakeStorage();
  writeDraft(storage, 'a', { text: 'kept', images: [], imageKeys: [] });
  writeDraft(storage, 'a', { text: '', images: [], imageKeys: [] });
  assert.equal(readDraft(storage, 'a').text, 'kept');
});

test('image refs and instance keys survive a round trip and invalid ones are dropped', () => {
  const storage = fakeStorage();
  writeDraft(storage, 'a', { text: 'see', images: [image], imageKeys: ['instance-key'] });
  assert.deepEqual(readDraft(storage, 'a').images, [image]);
  assert.deepEqual(readDraft(storage, 'a').imageKeys, ['instance-key']);
  assert.deepEqual(parseDraft({ text: 'x', images: [{ id: 1 }] }), {
    text: 'x',
    images: [],
    imageKeys: [],
  });
});

test('an old draft without imageKeys gets one unique key per image', () => {
  const parsed = parseDraft({ text: 'old', images: [image, { ...image, id: 'img-2' }] });
  assert.ok(parsed);
  assert.equal(parsed.images.length, 2);
  assert.equal(parsed.imageKeys.length, 2);
  assert.equal(new Set(parsed.imageKeys).size, 2);
  assert.deepEqual(
    parsed.imageKeys.filter((key) => typeof key !== 'string' || key.length === 0),
    [],
  );

  const storage = fakeStorage({
    [draftKey('legacy')]: JSON.stringify({ text: 'old', images: [image] }),
  });
  const read = readDraft(storage, 'legacy');
  assert.equal(read.images.length, 1);
  assert.equal(read.imageKeys.length, 1);
  assert.ok(read.imageKeys[0]?.length);
});

test('filtering invalid images keeps each remaining key aligned with its image', () => {
  const second = { ...image, id: 'img-2' };
  const parsed = parseDraft({
    text: 'mixed',
    images: [image, { id: 'broken' }, second],
    imageKeys: ['key-1', 'key-2', 'key-3'],
  });
  assert.ok(parsed);
  assert.deepEqual(
    parsed.images.map((entry) => entry.id),
    ['img-1', 'img-2'],
  );
  // key-2 belonged to the dropped entry; key-3 stays with img-2.
  assert.deepEqual(parsed.imageKeys, ['key-1', 'key-3']);

  const repaired = parseDraft({
    text: 'short',
    images: [image, second],
    imageKeys: ['dup', 9],
  });
  assert.ok(repaired);
  assert.equal(repaired.imageKeys.length, 2);
  assert.equal(repaired.imageKeys[0], 'dup');
  assert.notEqual(repaired.imageKeys[1], 'dup');
  assert.ok(repaired.imageKeys[1]?.length);
});

test('the legacy table migrates into per-session keys once', () => {
  const storage = fakeStorage({
    [LEGACY_KEY]: JSON.stringify({
      a: { text: 'old a', images: [] },
      b: { text: 'old b', images: [image], imageKeys: ['old-key'] },
    }),
  });
  migrateDrafts(storage);
  assert.equal(storage.getItem(LEGACY_KEY), null);
  assert.equal(readDraft(storage, 'a').text, 'old a');
  assert.equal(readDraft(storage, 'b').text, 'old b');
  assert.deepEqual(readDraft(storage, 'b').imageKeys, ['old-key']);

  // A per-session key that already exists is newer than the table.
  storage.setItem(LEGACY_KEY, JSON.stringify({ a: { text: 'stale', images: [] } }));
  migrateDrafts(storage);
  assert.equal(readDraft(storage, 'a').text, 'old a');
});

test('the storage-event predicate covers legacy and per-session keys', () => {
  assert.equal(isDraftStorageKey(LEGACY_KEY), true);
  assert.equal(isDraftStorageKey(draftKey('a')), true);
  assert.equal(isDraftStorageKey('other'), false);
  assert.equal(isDraftStorageKey(null), false);
});

test('parseDraftTable keeps only usable drafts', () => {
  assert.deepEqual(
    parseDraftTable({
      a: { text: '', images: [] },
      b: { text: 'b', images: 'nope' },
      c: null,
    }),
    { b: { text: 'b', images: [], imageKeys: [] } },
  );
  assert.deepEqual(parseDraftTable([]), {});
});
