import assert from 'node:assert/strict';
import test from 'node:test';
import type { TurnDiffHunk } from '@hermit/protocol';
import { WeightedCache } from '../../web/src/utils/weightedCache.ts';
import { diffCacheStats, diffRows, parsePatch, splitRows } from '../../web/src/components/diff-rows.ts';
import {
  clearHighlightCache,
  ensureCodeHighlight,
  highlightCacheStats,
  highlightCodeLinesSync,
} from '../../web/src/utils/highlight.ts';

test('WeightedCache is LRU-bounded by entries and weight and reports hits/misses', () => {
  const cache = new WeightedCache<string>({ entries: 2, weight: 100 });
  cache.set('a', 'A', 40);
  cache.set('b', 'B', 40);
  assert.equal(cache.get('a'), 'A');
  assert.equal(cache.stats().hits, 1);
  // Adding c evicts b (least recently used), not a.
  cache.set('c', 'C', 40);
  assert.equal(cache.get('a'), 'A');
  assert.equal(cache.get('b'), undefined);
  assert.equal(cache.stats().misses, 1);
  assert.equal(cache.stats().entries, 2);
  assert.equal(cache.stats().weight, 80);
  // Weight limit evicts older entries even below the entry count.
  cache.set('d', 'D', 70);
  assert.equal(cache.get('a'), undefined);
  assert.equal(cache.get('d'), 'D');
  assert.equal(cache.stats().weight <= 100, true);
  // An oversized entry is not cached and does not wipe the cache.
  cache.set('huge', 'H', 500);
  assert.equal(cache.get('huge'), undefined);
  assert.equal(cache.get('d'), 'D');
  // Re-setting a key updates its weight instead of double counting.
  cache.set('d', 'D2', 30);
  assert.equal(cache.stats().weight <= 100, true);
  assert.equal(cache.get('d'), 'D2');
  cache.delete('d');
  assert.equal(cache.has('d'), false);
  cache.clear();
  assert.equal(cache.stats().entries, 0);
});

test('diff rows and split rows hit by item version (array reference) and recompute on a new version', () => {
  const hunk: TurnDiffHunk = {
    oldStart: 1,
    oldLines: 2,
    newStart: 1,
    newLines: 2,
    lines: ['-old', '+new', ' same'],
  };
  const version1: TurnDiffHunk[] = [hunk];
  const rows1 = diffRows(version1);
  assert.equal(diffRows(version1), rows1, 'same item version reuses derived rows');
  const split1 = splitRows(rows1);
  assert.equal(splitRows(rows1), split1, 'split rows reuse the same cache entry');
  // A new item version is a new hunks array and must produce new rows.
  const version2: TurnDiffHunk[] = [{ ...hunk, lines: ['-old', '+newer', ' same'] }];
  const rows2 = diffRows(version2);
  assert.notEqual(rows2, rows1);
  assert.notEqual(rows2[1], rows1[1]);
  assert.equal((rows2[1] as { text: string }).text, 'newer');
});

test('parsePatch cache hits for the same patch text and misses for a changed version, bounded by budget', () => {
  const raw = '@@ -1,2 +1,2 @@\n one\n-two\n+TWO\n';
  const first = parsePatch(raw);
  const before = diffCacheStats();
  assert.equal(parsePatch(raw), first);
  const after = diffCacheStats();
  assert.equal(after.hits, before.hits + 1);
  assert.equal(after.misses, before.misses);
  const changed = parsePatch(raw.replace('TWO', 'THREE'));
  assert.notEqual(changed, first);
  assert.equal((changed[0]?.lines ?? []).includes('+THREE'), true);
  assert.equal(diffCacheStats().misses, after.misses + 1);
  // Oversized patches are parsed fresh and never stored.
  const huge = `@@ -1 +1 @@\n-${'x'.repeat(600_000)}\n+y\n`;
  parsePatch(huge);
  parsePatch(huge);
  assert.equal(diffCacheStats().entries <= 32, true);
  assert.equal(diffCacheStats().weight <= 2_000_000, true);
});

test('highlight cache hits for an unchanged item version, misses on text change, and stays bounded', async () => {
  await ensureCodeHighlight();
  clearHighlightCache();
  const text = 'const answer = 42;\nconsole.log(answer);\n';
  const first = highlightCodeLinesSync(text, 'typescript');
  assert.ok(first && first.length > 0);
  const hitsBefore = highlightCacheStats().hits;
  const second = highlightCodeLinesSync(text, 'typescript');
  assert.equal(second, first, 'same source returns the cached token lines');
  assert.equal(highlightCacheStats().hits, hitsBefore + 1);
  const changed = highlightCodeLinesSync(`${text}const next = 1;\n`, 'typescript');
  assert.notEqual(changed, first);
  assert.equal(highlightCacheStats().misses >= 2, true);
  // A changed language is a different key even for the same source.
  const css = highlightCodeLinesSync('a { color: red; }', 'css');
  assert.ok(css);
  const beforeCss = highlightCacheStats().hits;
  highlightCodeLinesSync('a { color: red; }', 'css');
  assert.equal(highlightCacheStats().hits, beforeCss + 1);
  assert.equal(highlightCacheStats().entries <= 40, true);
  assert.equal(highlightCacheStats().weight <= 4_000_000, true);
});
