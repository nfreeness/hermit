#!/usr/bin/env node
/**
 * CSS dead-selector check.
 *
 * Finds class names declared in `web/src/styles/*.css` that never appear as a
 * string in the source that renders them (web, export document, server, tests),
 * and custom properties declared there that no other rule or source references.
 * Default report-only exits 0; `--strict` exits 1 on candidates for CI.
 *
 * A class counts as used when its name occurs anywhere in the source text; that
 * deliberately over-accepts (`foo` matches `foobar`), because a false negative
 * is cheap and a false positive costs a triage. Classes and variables built from
 * template literals (`panel-${kind}`) are recognised by their literal prefix.
 * Classes owned by third-party renderers (`hljs-*`, `xterm-*`) are skipped.
 * Generated files are excluded so the bundled CSS cannot count as a consumer.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STYLES = path.join(ROOT, 'web/src/styles');
const SOURCE_ROOTS = [
  path.join(ROOT, 'web/src'),
  path.join(ROOT, 'packages/export/src'),
  path.join(ROOT, 'server/src'),
  path.join(ROOT, 'tests'),
  path.join(ROOT, 'web/index.html'),
];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'generated']);
const TOKEN_FILE = /^tokens(\..+)?\.css$/;
const LIBRARY_PREFIXES = ['hljs-', 'xterm-', 'cm-', 'monaco-', 'katex-'];

function walk(dir, out = []) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(full, out);
    } else {
      out.push(full);
    }
  }
  return out;
}

const textCache = new Map();
function read(file) {
  if (!textCache.has(file)) {
    try {
      textCache.set(file, readFileSync(file, 'utf8'));
    } catch {
      textCache.set(file, '');
    }
  }
  return textCache.get(file);
}

const styleFiles = walk(STYLES).filter((file) => file.endsWith('.css'));
const sourceFiles = SOURCE_ROOTS.flatMap((root) => {
  try {
    return statSync(root).isDirectory() ? walk(root) : [root];
  } catch {
    return [];
  }
}).filter((file) => /\.(ts|tsx|js|jsx|mjs|html)$/.test(file));

const sourceText = sourceFiles.map(read).join('\n');

// Literal prefixes of dynamically built names: `panel-${kind}` → `panel-`.
const dynamicPrefixes = new Set();
for (const match of sourceText.matchAll(/([\w-]+)-\$\{/g)) dynamicPrefixes.add(`${match[1]}-`);

const isDynamic = (name) => {
  for (const prefix of dynamicPrefixes) if (name.startsWith(prefix)) return true;
  return false;
};
const isUsed = (name) => sourceText.includes(name) || isDynamic(name);
const isLibrary = (name) => LIBRARY_PREFIXES.some((prefix) => name.startsWith(prefix));

const classes = new Map(); // name -> [css files]
const variables = new Map(); // name -> [css files]

for (const file of styleFiles) {
  const text = read(file);
  const relative = path.relative(ROOT, file);
  if (!TOKEN_FILE.test(path.basename(file))) {
    for (const match of text.matchAll(/\.([a-zA-Z_][\w-]*)/g)) {
      const name = match[1];
      if (!classes.has(name)) classes.set(name, []);
      classes.get(name).push(relative);
    }
  }
  for (const match of text.matchAll(/(--[\w-]+)\s*:/g)) {
    const name = match[1];
    if (!variables.has(name)) variables.set(name, []);
    variables.get(name).push(relative);
  }
}

const variableUsed = (name) => {
  for (const file of styleFiles) if (read(file).includes(`var(${name}`)) return true;
  return isUsed(name);
};

const unusedClasses = [...classes.keys()].filter((name) => !isLibrary(name) && !isUsed(name)).sort();
const unusedVariables = [...variables.keys()].filter((name) => !isUsed(name) && !variableUsed(name)).sort();
const strict = process.argv.includes('--strict');

console.log(`CSS: ${styleFiles.length} files, ${classes.size} classes, ${variables.size} custom properties`);
if (unusedClasses.length === 0 && unusedVariables.length === 0) {
  console.log('No unreferenced selectors found.');
  process.exit(0);
}

if (unusedClasses.length > 0) {
  console.log(`\nUnreferenced classes (${unusedClasses.length})`);
  for (const name of unusedClasses) console.log(`  .${name}  ${[...new Set(classes.get(name))].join(', ')}`);
}
if (unusedVariables.length > 0) {
  console.log(`\nUnreferenced custom properties (${unusedVariables.length})`);
  for (const name of unusedVariables) console.log(`  ${name}  ${[...new Set(variables.get(name))].join(', ')}`);
}

console.log(
  strict
    ? '\nStrict mode: unreferenced selectors fail this check.'
    : '\nReport only; confirm with a visual/DOM check before deleting.',
);
process.exit(strict ? 1 : 0);
