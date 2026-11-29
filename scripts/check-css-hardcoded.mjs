#!/usr/bin/env node
/**
 * Lists hard-coded colours in component CSS.
 *
 * tokens.css owns the palette; component files must consume `var(--…)`.
 * A line may opt out with a trailing or preceding `/* hardcoded-ok ... *​/`
 * comment — use it for deliberately fixed artefacts such as the theme
 * preview thumbnails or lightbox scrims.
 *
 * Usage:
 *   node scripts/check-css-hardcoded.mjs          # report, exit 0
 *   node scripts/check-css-hardcoded.mjs --strict # exit 1 on findings
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'web', 'src');
const STRICT = process.argv.includes('--strict');

const FILES = [
  'styles.css',
  ...fs
    .readdirSync(path.join(ROOT, 'styles'))
    .filter((file) => file.endsWith('.css'))
    // Generated token sheets own the palette; only component CSS is checked.
    .filter((file) => file !== 'index.css' && !file.startsWith('tokens.'))
    .map((file) => path.join('styles', file)),
];

const COLOUR = /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/;
const IGNORE = /\/\*\s*hardcoded-ok/;
/** mask 渐变里的 #000 是遮罩 alpha，不是主题颜色，整个声明跳过。 */
const MASK = /\b(?:-webkit-)?mask(?:-image)?\s*:/;

let total = 0;
const perFile = [];

for (const relative of FILES) {
  const absolute = path.join(ROOT, relative);
  if (!fs.existsSync(absolute)) continue;
  const lines = fs.readFileSync(absolute, 'utf8').split('\n');
  const hits = [];
  let inMask = false;
  lines.forEach((line, index) => {
    if (inMask || MASK.test(line)) {
      inMask = !line.includes(';') && !line.includes('}');
      return;
    }
    if (!COLOUR.test(line)) return;
    if (IGNORE.test(line) || IGNORE.test(lines[index - 1] ?? '')) return;
    hits.push({ line: index + 1, text: line.trim() });
  });
  if (hits.length) {
    total += hits.length;
    perFile.push({ file: relative, hits });
  }
}

for (const { file, hits } of perFile) {
  console.log(`\n${file} — ${hits.length}`);
  for (const hit of hits) console.log(`  ${String(hit.line).padStart(4)}  ${hit.text}`);
}

console.log(`\n${total} hard-coded colour value(s) across ${perFile.length} file(s).`);
if (total === 0) console.log('OK');
else if (STRICT) process.exitCode = 1;
