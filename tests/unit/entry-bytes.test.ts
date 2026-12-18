import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { BASELINE_PATH, checkEntryBaseline, measureEntryBytes } from '../../scripts/perf-entry-bytes.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('entry byte measurement separates entry, preload, CSS and largest chunk', () => {
  const dist = mkdtempSync(path.join(os.tmpdir(), 'hermit-entry-'));
  try {
    mkdirSync(path.join(dist, 'assets'), { recursive: true });
    writeFileSync(path.join(dist, 'assets', 'entry-abc.js'), 'console.log("entry");\n'.repeat(20));
    writeFileSync(path.join(dist, 'assets', 'preload-def.js'), 'export const preload = 1;\n'.repeat(10));
    writeFileSync(path.join(dist, 'assets', 'style-ghi.css'), '.a{color:red}\n'.repeat(15));
    writeFileSync(path.join(dist, 'assets', 'lazy-jkl.js'), 'export const lazy = 1;\n'.repeat(200));
    writeFileSync(
      path.join(dist, 'index.html'),
      [
        '<!doctype html>',
        '<script type="module" crossorigin src="/assets/entry-abc.js"></script>',
        '<link rel="modulepreload" crossorigin href="/assets/preload-def.js">',
        '<link rel="stylesheet" crossorigin href="/assets/style-ghi.css">',
      ].join('\n'),
    );
    const report = measureEntryBytes(dist);
    assert.equal(report.files.entryJs.length, 1);
    assert.equal(report.files.entryJs[0]?.name, 'entry-abc.js');
    assert.equal(report.files.preloadJs.length, 1);
    assert.equal(report.files.entryCss.length, 1);
    assert.equal(report.metrics.entryJsRaw, readFileSync(path.join(dist, 'assets', 'entry-abc.js')).length);
    assert.equal(report.metrics.initialJsRaw, report.metrics.entryJsRaw + report.metrics.preloadJsRaw);
    assert.equal(report.metrics.initialTotalRaw, report.metrics.initialJsRaw + report.metrics.entryCssRaw);
    assert.equal(report.metrics.largestAssetRaw, readFileSync(path.join(dist, 'assets', 'lazy-jkl.js')).length);
    assert.ok(report.metrics.entryJsGzip > 0 && report.metrics.entryJsGzip < report.metrics.entryJsRaw);
    assert.equal(report.metrics.assetCount, 4);
  } finally {
    rmSync(dist, { recursive: true, force: true });
  }
});

test('entry byte baseline check passes within tolerance and fails on growth or missing metrics', () => {
  const measured = {
    metrics: {
      entryJsRaw: 1000,
      entryJsGzip: 400,
      initialTotalGzip: 1000,
    },
  };
  const baseline = {
    metrics: {
      entryJsRaw: 1000,
      entryJsGzip: 400,
      initialTotalGzip: 1000,
    },
    tolerance: { relative: 0.05, absoluteBytes: 100 },
  };
  assert.equal(checkEntryBaseline(measured, baseline).pass, true);
  // Within the absolute allowance even if the relative limit is tighter.
  assert.equal(checkEntryBaseline({ metrics: { ...measured.metrics, entryJsRaw: 1050 } }, baseline).pass, true);
  const grown = checkEntryBaseline({ metrics: { ...measured.metrics, entryJsGzip: 700 } }, baseline);
  assert.equal(grown.pass, false);
  assert.equal(grown.failures[0]?.metric, 'entryJsGzip');
  const missing = checkEntryBaseline({ metrics: { entryJsRaw: 1000 } }, baseline);
  assert.equal(missing.pass, false);
  assert.equal(
    missing.failures.some((failure: { reason: string }) => failure.reason === 'missing metric'),
    true,
  );
});

test('checked-in entry byte baseline records the required metrics', () => {
  const baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8'));
  assert.equal(baseline.version, 1);
  for (const metric of [
    'entryJsRaw',
    'entryJsGzip',
    'preloadJsRaw',
    'preloadJsGzip',
    'initialJsRaw',
    'initialJsGzip',
    'entryCssRaw',
    'entryCssGzip',
    'initialTotalRaw',
    'initialTotalGzip',
    'largestAssetRaw',
    'largestAssetGzip',
    'assetCount',
  ]) {
    assert.equal(typeof baseline.metrics[metric], 'number', metric);
    assert.ok(baseline.metrics[metric] >= 0, metric);
  }
  assert.ok(baseline.tolerance.relative > 0 && baseline.tolerance.relative <= 0.1);
  assert.ok(path.isAbsolute(BASELINE_PATH));
  assert.equal(BASELINE_PATH.startsWith(repoRoot), true);
});
