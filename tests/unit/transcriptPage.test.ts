import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import type { Item, SessionDetail } from '@hermit/protocol';
import { applyUpdatedItems, mergeOlderPage } from '../../web/src/state/transcriptPage.ts';

/**
 * A delta carries rows from the cursor on. A plan card rewritten by
 * `update_plan` keeps its id but sits before the cursor, so it travels in
 * `updatedItems` and must be replaced in place.
 */

function user(id: string, text: string): Item {
  return { id, kind: 'user', text, timestamp: null };
}

function plan(id: string, text: string): Item {
  return {
    id,
    kind: 'plan',
    timestamp: null,
    plan: {
      scope: 'work',
      items: [{ content: text, status: 'pending' }],
    },
  };
}

test('updated items replace rows in place and never append', () => {
  const items = [user('u0', 'ask'), plan('p1', 'first'), user('u2', 'next')];
  const next = applyUpdatedItems(items, [plan('p1', 'second')]);
  assert.deepEqual(
    next.map((item) => item.id),
    ['u0', 'p1', 'u2'],
  );
  assert.equal(next[1]!.kind === 'plan' && next[1]!.plan.items[0]!.content, 'second');
});

test('an updated row outside the window is dropped, not appended', () => {
  const items = [user('u0', 'ask')];
  // The plan row scrolled out of the loaded window; appending it would put a
  // second plan card at the bottom of the transcript.
  const next = applyUpdatedItems(items, [plan('p1', 'second')]);
  assert.equal(next.length, 1);
  assert.deepEqual(
    next.map((item) => item.id),
    ['u0'],
  );
});

test('no updated rows leaves the window untouched', () => {
  const items = [user('u0', 'ask')];
  assert.equal(applyUpdatedItems(items, undefined), items);
  assert.equal(applyUpdatedItems(items, []), items);
});

/**
 * An older page prepends in front of the loaded window. The cursor has to stay
 * valid: a tail reload while the page was in flight already replaced the window,
 * and prepending then would leave a hole in the transcript.
 */

function session(id: string, items: Item[], page: Pick<SessionDetail, 'hasMoreBefore' | 'before'> = {}): SessionDetail {
  return {
    summary: {
      id,
      projectId: 'project',
      projectPath: '/tmp/project',
      title: id,
      createdAt: null,
      updatedAt: '2026-01-01T00:00:00.000Z',
      messageCount: items.length,
      model: null,
      permissionMode: null,
      costUsd: null,
      size: 1024,
    },
    items,
    ...page,
  };
}

test('an older page lands in front and advances the cursor to its first row', () => {
  const current = session('s1', [user('u3', 'c')], { hasMoreBefore: true, before: 'u3' });
  const page = session('s1', [user('u1', 'a'), user('u2', 'b')], { hasMoreBefore: true, before: 'u1' });
  const merged = mergeOlderPage(current, page, 'u3');
  assert.ok(merged);
  assert.equal(merged.prepended, true);
  assert.deepEqual(
    merged.detail.items.map((item) => item.id),
    ['u1', 'u2', 'u3'],
  );
  assert.equal(merged.detail.before, 'u1');
  assert.equal(merged.detail.hasMoreBefore, true);
});

test('rows already in the window are not duplicated', () => {
  const current = session('s1', [user('u2', 'b'), user('u3', 'c')], { hasMoreBefore: true, before: 'u2' });
  const page = session('s1', [user('u1', 'a'), user('u2', 'b')], { hasMoreBefore: true, before: 'u1' });
  const merged = mergeOlderPage(current, page, 'u2');
  assert.ok(merged);
  assert.deepEqual(
    merged.detail.items.map((item) => item.id),
    ['u1', 'u2', 'u3'],
  );
});

test('a page whose cursor row is gone is rejected', () => {
  // A tail reload replaced the window while the page was in flight.
  const current = session('s1', [user('u9', 'new')], { hasMoreBefore: true, before: 'u9' });
  const page = session('s1', [user('u1', 'a')], { hasMoreBefore: true, before: 'u1' });
  assert.equal(mergeOlderPage(current, page, 'u3'), null);
});

test('an exhausted empty page stops asking, but keeps the cursor', () => {
  const current = session('s1', [user('u2', 'b')], { hasMoreBefore: true, before: 'u2' });
  // Every row on the page is already loaded; the server has nothing older.
  const page = session('s1', [user('u2', 'b')], { hasMoreBefore: false, before: 'u1' });
  const merged = mergeOlderPage(current, page, 'u2');
  assert.ok(merged);
  assert.equal(merged.prepended, false);
  assert.equal(merged.detail.hasMoreBefore, false);
  // Adopting page.before would skip the rows the reader still has not loaded.
  assert.equal(merged.detail.before, 'u2');
});

test('an empty page that still has more leaves the window as it was', () => {
  const current = session('s1', [user('u2', 'b')], { hasMoreBefore: true, before: 'u2' });
  const page = session('s1', [user('u2', 'b')], { hasMoreBefore: true, before: 'u1' });
  const merged = mergeOlderPage(current, page, 'u2');
  assert.ok(merged);
  assert.equal(merged.detail, current);
});

const idArb = fc
  .uniqueArray(fc.integer({ min: 0, max: 999 }), { minLength: 1, maxLength: 12 })
  .map((values) => values.map((value) => `i${value}`));

test('property: an older page prepends without reordering or duplicating the window', () => {
  fc.assert(
    fc.property(idArb, idArb, fc.nat({ max: 1000 }), (currentIds, pageIds, seed) => {
      const current = session(
        's1',
        currentIds.map((id) => user(id, `current-${id}`)),
        { hasMoreBefore: true, before: currentIds[0]! },
      );
      const page = session(
        's1',
        pageIds.map((id) => user(id, `page-${id}`)),
        { hasMoreBefore: true, before: pageIds[0] ?? null },
      );
      const cursor = currentIds[seed % currentIds.length]!;
      const merged = mergeOlderPage(current, page, cursor);
      assert.ok(merged);

      const ids = merged.detail.items.map((item) => item.id);
      assert.equal(new Set(ids).size, ids.length);
      // The loaded window stays a suffix in its original order.
      assert.deepEqual(ids.slice(-currentIds.length), currentIds);
      // Exactly the unknown page rows are prepended, in page order.
      const expectedOlder = pageIds.filter((id) => !currentIds.includes(id));
      assert.deepEqual(ids.slice(0, ids.length - currentIds.length), expectedOlder);
      assert.equal(merged.prepended, expectedOlder.length > 0);
    }),
    { numRuns: 80 },
  );
});

test('property: merging the same page twice does not move the window again', () => {
  fc.assert(
    fc.property(idArb, idArb, fc.nat({ max: 1000 }), (currentIds, pageIds, seed) => {
      const current = session(
        's1',
        currentIds.map((id) => user(id, `current-${id}`)),
        { hasMoreBefore: true, before: currentIds[0]! },
      );
      const page = session(
        's1',
        pageIds.map((id) => user(id, `page-${id}`)),
        { hasMoreBefore: true, before: pageIds[0] ?? null },
      );
      const cursor = currentIds[seed % currentIds.length]!;
      const first = mergeOlderPage(current, page, cursor);
      assert.ok(first);
      const second = mergeOlderPage(first.detail, page, cursor);
      assert.ok(second);

      assert.deepEqual(
        second.detail.items.map((item) => item.id),
        first.detail.items.map((item) => item.id),
      );
      assert.equal(second.prepended, false);
    }),
    { numRuns: 60 },
  );
});

test('property: updated rows replace in place without changing order or count', () => {
  fc.assert(
    fc.property(idArb, idArb, (currentIds, updatedIds) => {
      const current = currentIds.map((id) => user(id, `old-${id}`));
      const updated = updatedIds.map((id) => user(id, `new-${id}`));
      const result = applyUpdatedItems(current, updated);

      assert.equal(result.length, current.length);
      assert.deepEqual(
        result.map((item) => item.id),
        currentIds,
      );
      const replacements = new Map(updated.map((item) => [item.id, item]));
      for (let index = 0; index < result.length; index += 1) {
        // A matching row is the replacement object; everything else is the
        // original row, so an unknown id can never be appended.
        assert.equal(result[index], replacements.get(currentIds[index]!) ?? current[index]);
      }
    }),
    { numRuns: 80 },
  );
});
