import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CompactViewRows } from './view-rows.js';
import type { ViewRow } from './view.js';

function row(uuid: string, parent: string | null, line: number, extra: Partial<ViewRow> = {}): ViewRow {
  return {
    uuid,
    parent,
    type: 'user',
    timestamp: '2026-01-01T00:00:00.000Z',
    entrypoint: null,
    isSidechain: false,
    line,
    isPrompt: true,
    isAssistant: false,
    preview: `preview-${uuid}`,
    excludeFromLastRow: false,
    ...extra,
  };
}

function dump(rows: CompactViewRows): unknown[] {
  const out: unknown[] = [];
  for (const [uuid, value] of rows) {
    out.push({
      uuid,
      parent: value.parent,
      type: value.type,
      subtype: value.subtype,
      timestamp: value.timestamp,
      entrypoint: value.entrypoint,
      isSidechain: value.isSidechain,
      line: value.line,
      isPrompt: value.isPrompt,
      isAssistant: value.isAssistant,
      messageId: value.messageId,
      preview: value.preview,
      hasPreview: value.hasPreview,
      excludeFromLastRow: value.excludeFromLastRow,
    });
  }
  return out;
}

test('clone copies all rows and lets the copy diverge without touching the original', () => {
  const original = new CompactViewRows();
  original.set(
    'a',
    row('a', null, 0, {
      subtype: 'compact_boundary',
      entrypoint: 'cli',
      isPrompt: false,
      preview: '',
    }),
  );
  original.set(
    'b',
    row('b', 'a', 1, {
      type: 'assistant',
      isPrompt: false,
      isAssistant: true,
      messageId: 'm1',
      preview: 'hi',
      excludeFromLastRow: true,
    }),
  );
  original.set('c', row('c', 'missing-parent', 2, { isSidechain: true, preview: 'side' }));

  const copy = original.clone();
  assert.deepEqual(dump(copy), dump(original));
  assert.equal(copy.size, 3);

  // Appending to the copy does not leak into the original.
  copy.set('d', row('d', 'c', 3, { preview: 'new row' }));
  assert.equal(copy.size, 4);
  assert.equal(original.size, 3);
  assert.equal(original.has('d'), false);
  assert.equal(copy.get('d')?.preview, 'new row');
  assert.equal(copy.get('c')?.parent, 'missing-parent');

  // Appending to the original does not leak into the copy.
  original.set('e', row('e', 'b', 4));
  assert.equal(original.has('e'), true);
  assert.equal(copy.has('e'), false);

  // Mutating flags/preview on an appended copy row leaves original rows intact.
  copy.set('f', row('f', 'd', 5, { type: 'system', preview: 'more' }));
  assert.equal(original.get('b')?.preview, 'hi');
  assert.equal(original.get('a')?.type, 'user');
});

test('clone shares sealed preview chunks and keeps the active buffer private', () => {
  const original = new CompactViewRows();
  // More than 512 KiB of previews seals at least one compressed chunk and
  // leaves another active preview buffer holding the newest rows.
  const big = 'p'.repeat(60_000);
  for (let i = 0; i < 10; i += 1) {
    original.set(`r${i}`, row(`r${i}`, i === 0 ? null : `r${i - 1}`, i, { preview: `${i}:${big}` }));
  }
  const before = dump(original);
  const copy = original.clone();
  assert.deepEqual(dump(copy), before);

  // The active buffer is copied: adding a row to either side only shows up there.
  original.set('r10', row('r10', 'r9', 10, { preview: 'original-only' }));
  copy.set('r10', row('r10', 'r9', 10, { preview: 'copy-only' }));
  assert.equal(original.get('r10')?.preview, 'original-only');
  assert.equal(copy.get('r10')?.preview, 'copy-only');

  // Adding enough rows to the copy seals its own active chunk without breaking
  // the original's reads or the shared sealed chunks.
  for (let i = 11; i < 30; i += 1) {
    copy.set(`r${i}`, row(`r${i}`, `r${i - 1}`, i, { preview: `copy-${i}:${big}` }));
  }
  assert.deepEqual(dump(original), [
    ...before,
    {
      uuid: 'r10',
      parent: 'r9',
      type: 'user',
      subtype: undefined,
      timestamp: '2026-01-01T00:00:00.000Z',
      entrypoint: null,
      isSidechain: false,
      line: 10,
      isPrompt: true,
      isAssistant: false,
      messageId: undefined,
      preview: 'original-only',
      hasPreview: true,
      excludeFromLastRow: false,
    },
  ]);
  assert.equal(copy.get('r0')?.preview, before[0] ? (before[0] as { preview: string }).preview : '');
  assert.equal(copy.get('r29')?.preview, `copy-29:${big}`);
});
