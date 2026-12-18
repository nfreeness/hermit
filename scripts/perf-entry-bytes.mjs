#!/usr/bin/env node
/**
 * Measures the web entry payload: the scripts and stylesheets the browser must
 * download before first paint (index.html entry + modulepreload + CSS), plus
 * the largest asset chunk. Raw and gzip sizes are recorded so a dependency or
 * eager import creeping into the entry can be caught before release.
 *
 * Usage:
 *   node scripts/perf-entry-bytes.mjs [--dist web/dist] [--json]
 *   node scripts/perf-entry-bytes.mjs --write-baseline
 *   node scripts/perf-entry-bytes.mjs --check
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const BASELINE_PATH = path.join(repoRoot, 'tests', 'perf', 'perf-entry-baseline.json');

function gzipBytes(buffer) {
  return gzipSync(buffer, { level: 9 }).length;
}

function assetPath(distDir, url) {
  const clean = url.split('?')[0].split('#')[0];
  if (!clean.startsWith('/assets/') && !clean.startsWith('assets/')) return null;
  return path.join(distDir, clean.replace(/^\//, ''));
}

function readAsset(distDir, url) {
  const file = assetPath(distDir, url);
  if (!file || !existsSync(file)) return null;
  const buffer = readFileSync(file);
  return {
    url,
    name: path.basename(file),
    raw: buffer.length,
    gzip: gzipBytes(buffer),
  };
}

function sum(entries, field) {
  return entries.reduce((total, entry) => total + (entry?.[field] ?? 0), 0);
}

/**
 * Measure a built dist directory. Missing dist/index.html throws so a caller
 * cannot accidentally record zeros as a baseline.
 */
export function measureEntryBytes(distDir = path.join(repoRoot, 'web', 'dist')) {
  const indexPath = path.join(distDir, 'index.html');
  if (!existsSync(indexPath)) throw new Error(`missing ${indexPath}; run pnpm -C web run build first`);
  const html = readFileSync(indexPath, 'utf8');
  const scriptUrls = [...html.matchAll(/<script\b[^>]*\btype=["']module["'][^>]*\bsrc=["']([^"']+)["'][^>]*>/g)].map(
    (match) => match[1],
  );
  const preloadUrls = [
    ...html.matchAll(/<link\b[^>]*\brel=["']modulepreload["'][^>]*\bhref=["']([^"']+)["'][^>]*>/g),
  ].map((match) => match[1]);
  const cssUrls = [...html.matchAll(/<link\b[^>]*\brel=["']stylesheet["'][^>]*\bhref=["']([^"']+)["'][^>]*>/g)].map(
    (match) => match[1],
  );
  const entryJs = scriptUrls.map((url) => readAsset(distDir, url)).filter(Boolean);
  const preloadJs = preloadUrls.map((url) => readAsset(distDir, url)).filter(Boolean);
  const entryCss = cssUrls.map((url) => readAsset(distDir, url)).filter(Boolean);
  const initialJs = [...entryJs, ...preloadJs];

  const assetsDir = path.join(distDir, 'assets');
  const assets = [];
  if (existsSync(assetsDir)) {
    for (const name of readdirSync(assetsDir)) {
      if (!/\.(js|css)$/.test(name)) continue;
      const buffer = readFileSync(path.join(assetsDir, name));
      assets.push({ name, raw: buffer.length, gzip: gzipBytes(buffer) });
    }
  }
  assets.sort((a, b) => b.gzip - a.gzip);
  const largest = assets[0] ?? { name: '', raw: 0, gzip: 0 };

  return {
    generatedAt: new Date().toISOString(),
    metrics: {
      entryJsRaw: sum(entryJs, 'raw'),
      entryJsGzip: sum(entryJs, 'gzip'),
      preloadJsRaw: sum(preloadJs, 'raw'),
      preloadJsGzip: sum(preloadJs, 'gzip'),
      initialJsRaw: sum(initialJs, 'raw'),
      initialJsGzip: sum(initialJs, 'gzip'),
      entryCssRaw: sum(entryCss, 'raw'),
      entryCssGzip: sum(entryCss, 'gzip'),
      initialTotalRaw: sum(initialJs, 'raw') + sum(entryCss, 'raw'),
      initialTotalGzip: sum(initialJs, 'gzip') + sum(entryCss, 'gzip'),
      largestAssetRaw: largest.raw,
      largestAssetGzip: largest.gzip,
      assetCount: assets.length,
    },
    files: {
      entryJs: entryJs.map(({ name, raw, gzip }) => ({ name, raw, gzip })),
      preloadJs: preloadJs.map(({ name, raw, gzip }) => ({ name, raw, gzip })),
      entryCss: entryCss.map(({ name, raw, gzip }) => ({ name, raw, gzip })),
      largestAssets: assets.slice(0, 8).map(({ name, raw, gzip }) => ({ name, raw, gzip })),
    },
  };
}

/**
 * Compare measured metrics against the recorded baseline. Growth is allowed
 * only within both the relative and absolute tolerance; a missing metric is a
 * failure rather than silently skipped.
 */
export function checkEntryBaseline(measured, baseline) {
  const relative = baseline.tolerance?.relative ?? 0.05;
  const absolute = baseline.tolerance?.absoluteBytes ?? 4096;
  const failures = [];
  const checked = [];
  for (const [metric, limit] of Object.entries(baseline.metrics)) {
    const actual = measured.metrics[metric];
    if (typeof actual !== 'number') {
      failures.push({ metric, reason: 'missing metric', actual, limit });
      continue;
    }
    const allowed = Math.max(limit * (1 + relative), limit + absolute);
    checked.push({ metric, actual, limit, allowed });
    if (actual > allowed) failures.push({ metric, reason: 'exceeded baseline', actual, limit, allowed });
  }
  return { pass: failures.length === 0, checked, failures };
}

function parseArgs(argv) {
  const options = { dist: path.join(repoRoot, 'web', 'dist'), json: false, check: false, writeBaseline: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--json') options.json = true;
    else if (arg === '--check') options.check = true;
    else if (arg === '--write-baseline') options.writeBaseline = true;
    else if (arg === '--dist') options.dist = path.resolve(argv[++index] ?? '');
  }
  return options;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const options = parseArgs(process.argv.slice(2));
  const report = measureEntryBytes(options.dist);
  if (options.writeBaseline) {
    const baseline = {
      version: 1,
      description: 'Web entry payload baseline; growth checked by scripts/perf-entry-bytes.mjs --check',
      tolerance: { relative: 0.05, absoluteBytes: 4096 },
      metrics: report.metrics,
      files: report.files,
    };
    mkdirSync(path.dirname(BASELINE_PATH), { recursive: true });
    writeFileSync(BASELINE_PATH, `${JSON.stringify(baseline, null, 2)}\n`);
    console.log(`wrote ${path.relative(repoRoot, BASELINE_PATH)}`);
    console.log(JSON.stringify(report.metrics, null, 2));
  } else if (options.check) {
    if (!existsSync(BASELINE_PATH)) {
      console.error(`missing baseline ${BASELINE_PATH}; run --write-baseline`);
      process.exit(1);
    }
    const baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8'));
    const result = checkEntryBaseline(report, baseline);
    for (const item of result.checked) {
      console.log(
        `${item.actual <= item.allowed ? 'ok  ' : 'FAIL'} ${item.metric}: ${item.actual} (baseline ${item.limit}, allowed ${Math.round(item.allowed)})`,
      );
    }
    for (const failure of result.failures) {
      console.error(`entry byte budget failed: ${JSON.stringify(failure)}`);
    }
    if (!result.pass) process.exit(1);
  } else if (options.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(JSON.stringify(report.metrics, null, 2));
  }
}
