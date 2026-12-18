import assert from 'node:assert/strict';
import test from 'node:test';
import type { Item } from '@hermit/protocol';
import {
  PAGE_LIMIT_DEFAULT,
  PAGE_LIMIT_MAX,
  PAGE_MAX_BYTES_MAX,
  PAGE_MAX_BYTES_MIN,
  clampLimit,
  resolvePageQuery,
  sessionPage,
} from './session-page.js';

/**
 * A transcript page is what stands between a phone and a 6.7 MB download, so
 * its boundaries matter: every row must belong to exactly one page, the newest
 * page must be the tail, and a page must not open in the middle of a turn
 * unless honouring that would blow the limit.
 */

/** `rows` assistant rows after each prompt: 1 user + `rows` assistant rows per turn. */
function transcript(turns: number, rows = 2): Item[] {
  const items: Item[] = [];
  for (let turn = 0; turn < turns; turn += 1) {
    items.push({ id: `u${turn}`, kind: 'user', text: `ask ${turn}`, timestamp: null } as never);
    for (let row = 0; row < rows; row += 1) {
      items.push({
        id: `a${turn}-${row}`,
        kind: 'assistant',
        text: 'ok',
        timestamp: null,
      } as never);
    }
  }
  return items;
}

const ids = (items: Item[]) => items.map((item) => item.id);

test('no cursor returns the newest page and says more exists', () => {
  const items = transcript(50);
  const page = sessionPage(items, { limit: 10 });
  // A limit of 10 lands inside a 3-row turn, so the page opens on that prompt
  // and runs a little past the limit rather than starting mid-turn.
  assert.ok(page.items.length >= 10);
  assert.equal(page.items[0]?.kind, 'user');
  assert.equal(page.items.at(-1)?.id, items.at(-1)?.id);
  assert.equal(page.hasMoreBefore, true);
  assert.equal(page.before, page.items[0]?.id);
  assert.equal(page.reset, false);
});

test('a transcript shorter than the limit is one complete page', () => {
  const items = transcript(3);
  const page = sessionPage(items, { limit: 160 });
  assert.deepEqual(ids(page.items), ids(items));
  assert.equal(page.hasMoreBefore, false);
  assert.equal(page.before, 'u0');
});

test('a page starts on a prompt instead of mid-turn', () => {
  // 3 rows per turn; a limit of 10 lands inside turn 3 and backs up to its prompt.
  const items = transcript(50, 2);
  const page = sessionPage(items, { limit: 10 });
  assert.equal(page.items[0]?.kind, 'user');
  assert.ok(page.items.length >= 10);
});

test('walking upwards covers every row exactly once', () => {
  const items = transcript(40, 3);
  const seen: string[] = [];
  let before: string | null = null;
  for (let guard = 0; guard < 100; guard += 1) {
    const page: ReturnType<typeof sessionPage> = sessionPage(items, { before, limit: 7 });
    assert.equal(page.reset, false);
    seen.unshift(...ids(page.items));
    if (!page.hasMoreBefore) break;
    assert.ok(page.before);
    before = page.before;
  }
  assert.deepEqual(seen, ids(items));
});

test('a cursor that is gone asks the client to start over', () => {
  const page = sessionPage(transcript(5), { before: 'nope', limit: 10 });
  assert.equal(page.reset, true);
  assert.deepEqual(page.items, []);
});

test('the page before the first row is empty and complete', () => {
  const items = transcript(2);
  const page = sessionPage(items, { before: 'u0', limit: 10 });
  assert.deepEqual(page.items, []);
  assert.equal(page.hasMoreBefore, false);
  assert.equal(page.before, null);
});

test('one huge turn cannot pull the start back indefinitely', () => {
  // 200 assistant rows with no prompt between them: alignment gives up after
  // 80 rows instead of returning the whole turn.
  const items: Item[] = [{ id: 'u0', kind: 'user', text: 'go', timestamp: null } as never];
  for (let row = 0; row < 200; row += 1) {
    items.push({ id: `a${row}`, kind: 'assistant', text: 'ok', timestamp: null } as never);
  }
  const page = sessionPage(items, { limit: 20 });
  assert.ok(page.items.length <= 20 + 80);
  assert.equal(page.hasMoreBefore, true);
});

test('the limit is clamped to what the server will send', () => {
  assert.equal(clampLimit(null), PAGE_LIMIT_DEFAULT);
  assert.equal(clampLimit(Number.NaN), PAGE_LIMIT_DEFAULT);
  assert.equal(clampLimit(0), 1);
  assert.equal(clampLimit(-5), 1);
  assert.equal(clampLimit(9999), PAGE_LIMIT_MAX);
  assert.equal(clampLimit(12.7), 12);
});

/* --------------------------- byte budget --------------------------- */

function sized(id: string, kind: 'user' | 'assistant', textBytes: number): Item {
  return { id, kind, text: 'x'.repeat(textBytes), timestamp: null } as never;
}

/** Bytes the server counts for one row. */
const wireBytes = (item: Item) => Buffer.byteLength(JSON.stringify(item));

test('a byte budget trims the page and keeps the newest rows', () => {
  const items = Array.from({ length: 10 }, (_, i) => sized(`a${i}`, 'assistant', 50 * 1024));
  const page = sessionPage(items, { limit: 160, maxBytes: 120 * 1024 });
  assert.equal(page.items.length, 2);
  assert.deepEqual(ids(page.items), ['a8', 'a9']);
  assert.equal(page.hasMoreBefore, true);
  assert.equal(page.before, 'a8');
});

test('a single row larger than the budget is still returned', () => {
  const items = [sized('a0', 'assistant', 500 * 1024), sized('a1', 'assistant', 1024)];
  const page = sessionPage(items, { limit: 160, maxBytes: 32 * 1024 });
  // One row is the minimum: the cursor has to advance, or the walk stalls.
  assert.equal(page.items.length, 1);
  assert.deepEqual(ids(page.items), ['a1']);
  assert.equal(page.hasMoreBefore, true);
});

test('alignment is skipped when extending to a prompt would exceed the budget', () => {
  // The budget only fits the small tail rows; the prompt is behind five big ones.
  const items: Item[] = [sized('u0', 'user', 16)];
  for (let i = 0; i < 5; i += 1) items.push(sized(`big${i}`, 'assistant', 50 * 1024));
  for (let i = 0; i < 5; i += 1) items.push(sized(`small${i}`, 'assistant', 1024));
  const page = sessionPage(items, { limit: 160, maxBytes: 8 * 1024 });
  assert.equal(page.items[0]?.kind, 'assistant');
  assert.equal(page.items.at(-1)?.id, 'small4');
});

test('alignment extends to a prompt when the whole page still fits', () => {
  const items: Item[] = [
    sized('u0', 'user', 16),
    sized('a0', 'assistant', 1024),
    sized('a1', 'assistant', 1024),
    sized('a2', 'assistant', 1024),
  ];
  const page = sessionPage(items, { limit: 160, maxBytes: 8 * 1024 });
  assert.equal(page.items[0]?.id, 'u0');
  assert.equal(page.hasMoreBefore, false);
});

test('limit still caps a byte budget that would allow more rows', () => {
  const items = Array.from({ length: 20 }, (_, i) => sized(`a${i}`, 'assistant', 128));
  const page = sessionPage(items, { limit: 5, maxBytes: 1024 * 1024 });
  assert.equal(page.items.length, 5);
  assert.equal(page.hasMoreBefore, true);
});

test('walking upwards with a byte budget covers every row exactly once', () => {
  const items: Item[] = [];
  for (let turn = 0; turn < 30; turn += 1) {
    items.push(sized(`u${turn}`, 'user', 40));
    for (let row = 0; row < 4; row += 1) {
      items.push(sized(`a${turn}-${row}`, 'assistant', 300 + ((turn + row) % 7) * 220));
    }
  }
  const seen: string[] = [];
  let before: string | null = null;
  for (let guard = 0; guard < 500; guard += 1) {
    const page = sessionPage(items, { before, limit: 160, maxBytes: 4096 });
    assert.equal(page.reset, false);
    assert.ok(page.items.length > 0, 'a page must always advance the cursor');
    seen.unshift(...ids(page.items));
    if (!page.hasMoreBefore) break;
    assert.ok(page.before);
    before = page.before;
  }
  assert.deepEqual(seen, ids(items));
});

test('a budget that matches the page exactly keeps every row', () => {
  const items = Array.from({ length: 4 }, (_, i) => sized(`a${i}`, 'assistant', 512));
  const total = items.reduce((sum, item) => sum + wireBytes(item), 0);
  const page = sessionPage(items, { limit: 160, maxBytes: total });
  assert.deepEqual(ids(page.items), ids(items));
  assert.equal(page.hasMoreBefore, false);
});

test('no budget and a null budget keep the row-count behaviour', () => {
  const items = Array.from({ length: 10 }, (_, i) => sized(`a${i}`, 'assistant', 50 * 1024));
  const unlimited = sessionPage(items, { limit: 160 });
  const nullBudget = sessionPage(items, { limit: 160, maxBytes: null });
  assert.deepEqual(ids(unlimited.items), ids(items));
  assert.deepEqual(ids(nullBudget.items), ids(items));
});

test('an empty transcript has no page and no cursor', () => {
  const page = sessionPage([], { limit: 160, maxBytes: 4096 });
  assert.deepEqual(page.items, []);
  assert.equal(page.hasMoreBefore, false);
  assert.equal(page.before, null);
});

/* --------------------------- query parsing --------------------------- */

test('a query without pagination parameters stays a full read', () => {
  // A missing limit must stay null: substituting the default here would turn
  // every full-transcript request into a 160-row page.
  assert.deepEqual(resolvePageQuery({}), { before: null, around: null, limit: null, maxBytes: null });
});

test('around returns the page containing the target and keeps walkable cursors', () => {
  const items = Array.from({ length: 30 }, (_, index) => ({
    kind: index % 3 === 0 ? ('user' as const) : ('assistant' as const),
    id: `item-${index}`,
    timestamp: null,
    text: `row ${index}`,
    blocks: [],
    turnId: `t-${index}`,
  })) as unknown as Item[];
  const page = sessionPage(items, { around: 'item-15', limit: 10 });
  assert.equal(page.reset, false);
  assert.ok(page.items.some((item) => item.id === 'item-15'));
  assert.equal(page.hasMoreBefore, true);
  assert.ok(page.before);
  // A target that is gone resets like a stale cursor.
  const missing = sessionPage(items, { around: 'gone', limit: 10 });
  assert.equal(missing.reset, true);
  assert.deepEqual(missing.items, []);
  assert.equal(resolvePageQuery({ around: 'item-15' }).around, 'item-15');
  assert.equal(resolvePageQuery({ around: '' }).around, null);
});

test('around keeps the target inside the window under maxBytes (early, late and oversized target)', () => {
  const items = Array.from({ length: 30 }, (_, index) => sized(`item-${index}`, 'assistant', 50 * 1024));
  const bytesOf = (pageItems: Item[]) => pageItems.reduce((sum, item) => sum + wireBytes(item), 0);

  // Target near the start: the old oldest-side trim would drop it.
  const early = sessionPage(items, { around: 'item-2', limit: 20, maxBytes: 120 * 1024 });
  assert.equal(early.reset, false);
  assert.ok(early.items.some((item) => item.id === 'item-2'));
  assert.ok(bytesOf(early.items) <= 120 * 1024);
  assert.equal(early.before, early.items[0]?.id);
  assert.equal(early.hasMoreBefore, true);

  // Target near the end: trimming the newer tail away would drop it.
  const late = sessionPage(items, { around: 'item-28', limit: 20, maxBytes: 70 * 1024 });
  assert.equal(late.reset, false);
  assert.deepEqual(
    late.items.map((item) => item.id),
    ['item-28'],
  );
  assert.equal(late.before, 'item-28');
  assert.equal(late.hasMoreBefore, true);

  // The target alone exceeds the budget: it is still returned like the single-row minimum.
  const mixed: Item[] = [
    sized('before-0', 'assistant', 1024),
    sized('before-1', 'assistant', 1024),
    sized('huge-target', 'assistant', 200 * 1024),
    sized('after-0', 'assistant', 1024),
    sized('after-1', 'assistant', 1024),
  ];
  const huge = sessionPage(mixed, { around: 'huge-target', limit: 10, maxBytes: 32 * 1024 });
  assert.equal(huge.reset, false);
  assert.deepEqual(
    huge.items.map((item) => item.id),
    ['huge-target'],
  );
  assert.ok(bytesOf(huge.items) > 32 * 1024);
  assert.equal(huge.before, 'huge-target');
  assert.equal(huge.hasMoreBefore, true);

  // The cursor before the anchored page still walks older rows cleanly.
  const beforePage = sessionPage(items, { before: early.before, limit: 20, maxBytes: 120 * 1024 });
  assert.equal(beforePage.reset, false);
  assert.ok(beforePage.items.length > 0);
  assert.ok(beforePage.items.every((item) => Number(item.id.split('-')[1]) < 2));
});

test('a non-numeric limit is ignored, an empty one keeps the old clamp', () => {
  assert.equal(resolvePageQuery({ limit: 'abc' }).limit, null);
  assert.equal(resolvePageQuery({ limit: '' }).limit, 1);
  assert.equal(resolvePageQuery({ limit: '12.7' }).limit, 12);
});

test('an empty before is the same as no cursor', () => {
  assert.equal(resolvePageQuery({ before: '' }).before, null);
  assert.equal(resolvePageQuery({ before: 'a1' }).before, 'a1');
});

test('a non-positive maxBytes never enables the budget', () => {
  assert.equal(resolvePageQuery({ maxBytes: '0' }).maxBytes, null);
  assert.equal(resolvePageQuery({ maxBytes: '-1' }).maxBytes, null);
  assert.equal(resolvePageQuery({ maxBytes: 'abc' }).maxBytes, null);
});

test('maxBytes is clamped into the range the server honours', () => {
  assert.equal(resolvePageQuery({ maxBytes: '1' }).maxBytes, PAGE_MAX_BYTES_MIN);
  assert.equal(resolvePageQuery({ maxBytes: String(10 * 1024 * 1024) }).maxBytes, PAGE_MAX_BYTES_MAX);
  assert.equal(resolvePageQuery({ maxBytes: String(256 * 1024) }).maxBytes, 256 * 1024);
});

// --- a page is measured in conversation rows, not in bookkeeping rows ---

function internalRow(id: string, size = 20): Item {
  return { id, kind: 'internal', type: 'mode', text: 'x'.repeat(size), timestamp: null } as never;
}

test('a tail made of bookkeeping rows still yields a visible page', () => {
  const items: Item[] = [];
  for (let i = 0; i < 200; i += 1) items.push(internalRow(`i${i}`));
  items.push({ id: 'u1', kind: 'user', text: 'ask', timestamp: null } as never);
  items.push({ id: 'a1', kind: 'assistant', text: 'ok', timestamp: null } as never);
  for (let i = 0; i < 200; i += 1) items.push(internalRow(`j${i}`));

  const page = sessionPage(items, { limit: 2 });
  const visible = page.items.filter((item) => item.kind !== 'internal');
  assert.equal(visible.length, 2, 'the limit counts conversation rows');
  assert.equal(page.hasMoreBefore, true);
});

test('the byte budget never trims the page down to zero visible rows', () => {
  const items: Item[] = [{ id: 'u1', kind: 'user', text: 'ask', timestamp: null } as never];
  for (let i = 0; i < 50; i += 1) items.push(internalRow(`i${i}`, 2000));

  const page = sessionPage(items, { limit: 5, maxBytes: PAGE_MAX_BYTES_MIN });
  assert.equal(
    page.items.some((item) => item.kind === 'user'),
    true,
    'a blank page cannot be walked upwards',
  );
});

test('the row forced back into the page counts against the byte budget', () => {
  // The budget trims away every visible row, so the nearest one — a 200 KB
  // reply — is pulled back in. Its bytes must count, or the alignment pass
  // walks further back to the prompt believing the page still fits.
  const items: Item[] = [
    { id: 'u1', kind: 'user', text: 'ask', timestamp: null } as never,
    ...Array.from({ length: 10 }, (_, i) => internalRow(`i${i}`)),
    { id: 'a1', kind: 'assistant', text: 'x'.repeat(200_000), timestamp: null } as never,
    ...Array.from({ length: 10 }, (_, i) => internalRow(`j${i}`)),
  ];

  const page = sessionPage(items, { limit: 5, maxBytes: PAGE_MAX_BYTES_MIN });
  assert.equal(page.items[0]?.id, 'a1', 'the page stops at the forced row');
});
