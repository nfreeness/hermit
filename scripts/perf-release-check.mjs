#!/usr/bin/env node
/**
 * Verifies that a release web build does not contain the renderer performance
 * observer. `HERMIT_PERF_OBSERVE` is a build-time define; without it the
 * observer branches fold away and no `window.__hermitPerf` API or snapshot tag
 * string may ship in `web/dist`.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const assetsDir = path.join(repoRoot, 'web', 'dist', 'assets');
const MARKERS = ['__hermitPerf', '__hermitPerfSnapshot', '__HERMIT_PERF_OBSERVE__', 'longtask'];

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

if (!existsSync(assetsDir)) {
  console.error('web/dist/assets not found; run pnpm -C web run build first');
  process.exit(1);
}

const hits = [];
for (const file of walk(assetsDir)) {
  const text = readFileSync(file, 'utf8');
  for (const marker of MARKERS) {
    if (text.includes(marker)) hits.push({ file: path.relative(repoRoot, file), marker });
  }
}

if (hits.length > 0) {
  console.error(`release bundle still contains perf observer markers: ${JSON.stringify(hits)}`);
  process.exit(1);
}
console.log(`release bundle clean: ${walk(assetsDir).length} JS files scanned`);
