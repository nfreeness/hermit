import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { TranscriptChangedError } from '../transcript/read.js';
import {
  __compactEntryForTests,
  __compactWeightForTests,
  __transcriptWeightForTests,
  compactIndexOfId,
  compactItemCount,
  compactItemRef,
  configureParserCache,
  createCompactItemMaterializer,
  loadCooperativeDetail,
  materializeCompactAll,
  materializeCompactItems,
  parseSessionFile,
  parserCacheStats,
  invalidateSession,
} from './parser.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-compact-cache-'));

test.after(() => {
  configureParserCache({ bytes: 0, transcriptEntries: 0, detailEntries: 0, summaryEntries: 0 });
  fs.rmSync(root, { recursive: true, force: true });
});

function rows(turns: number, textSize = 240): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  let parent: string | null = null;
  for (let i = 0; i < turns; i += 1) {
    const userUuid = `u-${i}`;
    const assistantUuid = `a-${i}`;
    out.push({
      type: 'user',
      uuid: userUuid,
      parentUuid: parent,
      timestamp: new Date(Date.parse('2026-01-01T00:00:00.000Z') + i * 2000).toISOString(),
      message: { role: 'user', content: `question ${i} ${'q'.repeat(textSize)}` },
    });
    out.push({
      type: 'assistant',
      uuid: assistantUuid,
      parentUuid: userUuid,
      timestamp: new Date(Date.parse('2026-01-01T00:00:01.000Z') + i * 2000).toISOString(),
      message: {
        role: 'assistant',
        model: 'claude-sonnet-5-5',
        content: [
          { type: 'text', text: `answer ${i} ${'a'.repeat(textSize)}` },
          { type: 'tool_use', id: `tool-${i}`, name: 'Read', input: { file_path: `/tmp/${i}.txt` } },
        ],
      },
    });
    out.push({
      type: 'user',
      uuid: `r-${i}`,
      parentUuid: assistantUuid,
      timestamp: new Date(Date.parse('2026-01-01T00:00:02.000Z') + i * 2000).toISOString(),
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tool-${i}`, content: `ok ${i}` }] },
    });
    parent = `r-${i}`;
  }
  return out;
}

function write(name: string, content: Record<string, unknown>[]): string {
  const file = path.join(root, `${name}.jsonl`);
  fs.writeFileSync(file, `${content.map((row) => JSON.stringify(row)).join('\n')}\n`);
  return file;
}

function resetCache(bytes: number, extra: { compactHardMaxBytes?: number; oversizedCompactBytes?: number } = {}): void {
  configureParserCache({
    bytes,
    transcriptEntries: 8,
    detailEntries: 8,
    summaryEntries: 64,
    compactHardMaxBytes: 64 * 1024 * 1024,
    // Tests that exercise the legacy one-oversized-entry path opt into an
    // explicit allowance; default production config has none unless reserved.
    oversizedCompactBytes: 64 * 1024 * 1024,
    ...extra,
  });
}

test('compact index materializes the same session as a fresh full parse', async () => {
  const file = write('equivalent', rows(12));
  resetCache(0);
  const baseline = parseSessionFile(file, 'equivalent', true);
  resetCache(4096);
  const result = await loadCooperativeDetail(file, 'equivalent', false, {}, true);
  assert.equal(result.kind, 'compact');
  const entry = result.kind === 'compact' ? result.compact : null;
  assert.ok(entry);
  assert.equal(__compactEntryForTests(file), entry);
  assert.ok((__compactWeightForTests(file) ?? 0) > 0);
  const materialized = materializeCompactAll(entry!);
  assert.deepEqual(materialized.summary, baseline.summary);
  assert.deepEqual(materialized.items, baseline.items);
  assert.deepEqual(materialized.turns, baseline.turns);
  assert.deepEqual(materialized.branches, baseline.branches);
  assert.deepEqual(materialized.pulse, baseline.pulse);
  assert.deepEqual(materialized.tasks, baseline.tasks);
  assert.equal(materialized.substantive, baseline.substantive);
  assert.equal(compactItemCount(entry!), baseline.items.length);
  const index = compactIndexOfId(entry!, baseline.items[3]!.id);
  assert.equal(index, 3);
  assert.equal(compactItemRef(entry!, 3)?.id, baseline.items[3]!.id);
  assert.deepEqual(materializeCompactItems(entry!, 2, 5), baseline.items.slice(2, 5));

  // Second load reuses the compact entry without rebuilding.
  const again = await loadCooperativeDetail(file, 'equivalent', false, {}, true);
  assert.equal(again.kind, 'compact');
  if (again.kind === 'compact') assert.equal(again.compact, entry);
});

test('compact index verifies the file snapshot and rebuilds after an append', async () => {
  const file = write('snapshot', rows(8));
  resetCache(2048);
  const first = await loadCooperativeDetail(file, 'snapshot', false, {}, true);
  assert.equal(first.kind, 'compact');
  const entry = first.kind === 'compact' ? first.compact : null;
  assert.ok(entry);
  const oldCount = materializeCompactItems(entry!).length;
  assert.ok(oldCount > 0);

  // Appending while the compact index is cached must make the read rebuild.
  const appended = {
    type: 'user',
    uuid: 'u-new',
    parentUuid: 'r-7',
    timestamp: '2026-01-01T00:10:00.000Z',
    message: { role: 'user', content: 'after append' },
  };
  fs.appendFileSync(file, `${JSON.stringify(appended)}\n`);
  assert.throws(() => materializeCompactItems(entry!), TranscriptChangedError);
  const second = await loadCooperativeDetail(file, 'snapshot', false, {}, true);
  assert.equal(second.kind, 'compact');
  if (second.kind === 'compact') {
    assert.notEqual(second.compact, entry);
    const items = materializeCompactItems(second.compact);
    assert.ok(items.some((item) => item.id.includes('u-new') || item.kind === 'user'));
    assert.ok(items.length > oldCount);
  }
});

test('a compact index over the hard cap is not cached but still served', async () => {
  const file = write('hard-cap', rows(6));
  resetCache(64, { compactHardMaxBytes: 32 });
  const result = await loadCooperativeDetail(file, 'hard-cap', false, {}, true);
  assert.equal(result.kind, 'compact');
  assert.equal(__compactEntryForTests(file), null);
  if (result.kind === 'compact') {
    assert.ok(materializeCompactItems(result.compact).length > 0);
  }
});

test('at most one oversized compact index is kept and normal eviction is bounded', async () => {
  const fileA = write('oversized-a', rows(6));
  const fileB = write('oversized-b', rows(6));
  resetCache(128);
  await loadCooperativeDetail(fileA, 'oversized-a', false, {}, true);
  const first = __compactEntryForTests(fileA);
  assert.ok(first);
  assert.equal(first!.oversized, true);
  await loadCooperativeDetail(fileB, 'oversized-b', false, {}, true);
  const stats = parserCacheStats();
  assert.equal(__compactEntryForTests(fileA), null);
  assert.ok(__compactEntryForTests(fileB));
  assert.equal(stats.compact.oversized, 1);
  assert.equal(stats.compact.entries + stats.transcript.entries, 1);

  // Fit two entries by measuring the compact weight and setting a budget that
  // holds only one of them.
  const weight = __compactWeightForTests(fileB) ?? 0;
  resetCache(weight * 2, { compactHardMaxBytes: weight * 10 });
  const fileC = write('normal-c', rows(6));
  await loadCooperativeDetail(fileB, 'oversized-b', false, {}, true);
  await loadCooperativeDetail(fileC, 'normal-c', false, {}, true);
  // A third entry under the same one-entry budget evicts the LRU one.
  const fileD = write('normal-d', rows(6));
  await loadCooperativeDetail(fileD, 'normal-d', false, {}, true);
  const after = parserCacheStats();
  assert.ok(after.compact.entries <= 2);
  assert.ok(after.compact.bytes <= weight * 2 + 2048);
});

test('full cache weight includes incremental state and matches a fresh parse after append', async () => {
  const file = write('weight', rows(5));
  resetCache(4 * 1024 * 1024);
  const first = await loadCooperativeDetail(file, 'weight', false, {}, true);
  assert.equal(first.kind, 'full');
  const weightBefore = __transcriptWeightForTests(file);
  assert.ok(weightBefore && weightBefore > 0);
  const appended = {
    type: 'user',
    uuid: 'u-weight-new',
    parentUuid: 'r-4',
    timestamp: '2026-01-01T00:10:00.000Z',
    message: { role: 'user', content: 'incremental row' },
  };
  fs.appendFileSync(file, `${JSON.stringify(appended)}\n`);
  const incremental = await loadCooperativeDetail(file, 'weight', false, {}, true);
  assert.equal(incremental.kind, 'full');
  const incrementalWeight = __transcriptWeightForTests(file);
  assert.ok(incrementalWeight && incrementalWeight > 0);
  assert.ok(incrementalWeight > weightBefore);

  // Rebuild the same file from scratch and compare the full-parse weight.
  invalidateSession('weight');
  const fresh = parseSessionFile(file, 'weight', true);
  assert.equal(__transcriptWeightForTests(file), incrementalWeight);
  assert.equal(fresh.summary.messageCount, incremental.kind === 'full' ? incremental.parsed.summary.messageCount : -1);
});

test('oversized compact exception is bounded by the configured allowance', async () => {
  const file = write('oversized-budget', rows(8));
  const baselineFile = write('oversized-budget-baseline', rows(8));
  resetCache(0, { oversizedCompactBytes: 0 });
  await loadCooperativeDetail(baselineFile, 'oversized-budget-baseline', false, {}, true);
  resetCache(128, { oversizedCompactBytes: 64 * 1024 * 1024 });
  await loadCooperativeDetail(file, 'oversized-budget', false, {}, true);
  const weight = __compactWeightForTests(file) ?? 0;
  assert.ok(weight > 128);
  assert.equal(parserCacheStats().compact.oversized, 1);
  assert.equal(parserCacheStats().compact.oversizedAllowanceBytes, 64 * 1024 * 1024);
  assert.equal(parserCacheStats().compact.limitBytes, 128);

  // No allowance: the compact index is still served but not retained.
  resetCache(128, { oversizedCompactBytes: 0 });
  assert.equal(__compactEntryForTests(file), null);
  const noAllowance = await loadCooperativeDetail(file, 'oversized-budget', false, {}, true);
  assert.equal(noAllowance.kind, 'compact');
  assert.equal(__compactEntryForTests(file), null);
  assert.equal(parserCacheStats().compact.entries, 0);
  assert.equal(parserCacheStats().compact.oversized, 0);

  // Allowance smaller than weight - bytes: rejected from cache and not counted.
  resetCache(128, { oversizedCompactBytes: weight - 128 - 1 });
  await loadCooperativeDetail(file, 'oversized-budget', false, {}, true);
  assert.equal(__compactEntryForTests(file), null);
  assert.equal(parserCacheStats().compact.entries, 0);
  assert.equal(parserCacheStats().compact.oversized, 0);

  // Allowance exactly covering weight - bytes: retained as the single oversized entry.
  resetCache(128, { oversizedCompactBytes: weight - 128 });
  await loadCooperativeDetail(file, 'oversized-budget', false, {}, true);
  const cached = __compactEntryForTests(file);
  assert.ok(cached);
  assert.equal(cached!.oversized, true);
  const stats = parserCacheStats();
  assert.equal(stats.compact.oversized, 1);
  assert.equal(stats.compact.entries + stats.transcript.entries, 1);
  assert.ok(stats.compact.bytes <= stats.compact.limitBytes + stats.compact.oversizedAllowanceBytes);
});

test('compact item materializer inflates a chunk once across itemAt and range calls', async () => {
  const file = write('materializer-reuse', rows(12));
  resetCache(4096);
  const result = await loadCooperativeDetail(file, 'materializer-reuse', false, {}, true);
  assert.equal(result.kind, 'compact');
  const entry = result.kind === 'compact' ? result.compact : null;
  assert.ok(entry);
  const materializer = createCompactItemMaterializer(entry!);
  const baseline = parseSessionFile(file, 'materializer-reuse', true);
  for (let i = 0; i < 6; i += 1) {
    assert.deepEqual(materializer.itemAt(i), baseline.items[i]);
  }
  const slice = materializer.range(2, 10);
  assert.deepEqual(slice, baseline.items.slice(2, 10));
  assert.equal(materializer.inflatedChunkCount(), 1);
  assert.deepEqual(materializer.range(0, entry!.itemRefs.length), baseline.items);

  // The snapshot check stays tied to the file and rejects stale reads.
  fs.appendFileSync(
    file,
    `${JSON.stringify({ type: 'user', uuid: 'u-after', parentUuid: 'r-11', timestamp: '2026-01-01T00:10:00.000Z', message: { role: 'user', content: 'late' } })}\n`,
  );
  const stale = createCompactItemMaterializer(entry!);
  assert.throws(() => stale.range(0, 2), TranscriptChangedError);
});
