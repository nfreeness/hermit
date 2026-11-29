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
  writeDraft(storage, 'a', { text: 'first', images: [] });
  writeDraft(storage, 'b', { text: 'second', images: [] });
  assert.equal(readDraft(storage, 'a').text, 'first');
  assert.equal(readDraft(storage, 'b').text, 'second');
  assert.equal(readDraft(storage, 'c').text, '');
  assert.deepEqual(listDraftIds(storage).sort(), ['a', 'b']);
});

test('writing an empty draft is a no-op, so a loader cannot erase another window', () => {
  const storage = fakeStorage();
  writeDraft(storage, 'a', { text: 'kept', images: [] });
  writeDraft(storage, 'a', { text: '', images: [] });
  assert.equal(readDraft(storage, 'a').text, 'kept');
});

test('image refs survive a round trip and invalid ones are dropped', () => {
  const storage = fakeStorage();
  writeDraft(storage, 'a', { text: 'see', images: [image] });
  assert.deepEqual(readDraft(storage, 'a').images, [image]);
  assert.deepEqual(parseDraft({ text: 'x', images: [{ id: 1 }] }), {
    text: 'x',
    images: [],
  });
});

test('the legacy table migrates into per-session keys once', () => {
  const storage = fakeStorage({
    [LEGACY_KEY]: JSON.stringify({
      a: { text: 'old a', images: [] },
      b: { text: 'old b', images: [] },
    }),
  });
  migrateDrafts(storage);
  assert.equal(storage.getItem(LEGACY_KEY), null);
  assert.equal(readDraft(storage, 'a').text, 'old a');
  assert.equal(readDraft(storage, 'b').text, 'old b');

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
    { b: { text: 'b', images: [] } },
  );
  assert.deepEqual(parseDraftTable([]), {});
});
