/*
 * Cursor guard.
 *
 * Clickability is shown by hover colour, never by a hand cursor
 * (`styles/reset.css` sets `cursor: default` globally and on anchors). This
 * script fails the build on any hand cursor in the web source, stylesheets and
 * inline style objects alike, so a new control cannot quietly bring one back.
 *
 * Run by `pnpm -C web build`; also `pnpm -C web check:cursor`.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.join(here, '..', 'src');
const SOURCE_EXTENSIONS = new Set(['.css', '.ts', '.tsx']);

function sourceFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return SOURCE_EXTENSIONS.has(path.extname(entry.name)) ? [full] : [];
  });
}

/* Blank out CSS comments but keep their newlines, so reported lines still map
   to the file and a commented example cannot fail the build. */
function withoutComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, ' '));
}

const HAND_CURSOR = /\bcursor\s*:\s*['"`]?pointer\b['"`]?/g;
const errors = [];

for (const file of sourceFiles(srcDir)) {
  const rel = path.relative(srcDir, file);
  const text = readFileSync(file, 'utf8');
  const source = file.endsWith('.css') ? withoutComments(text) : text;
  for (const match of source.matchAll(HAND_CURSOR)) {
    const line = source.slice(0, match.index).split('\n').length;
    errors.push(`${rel}:${line}: ${match[0]}; use a hover colour instead`);
  }
}

if (errors.length > 0) {
  console.error('Cursor check failed:\n');
  for (const error of errors) console.error(`  ${error}`);
  console.error(
    '\nThe app never uses a hand cursor; clickability is shown by hover colour, not the pointer shape. ' +
      'See web/src/styles/reset.css and docs/CSS-ARCHITECTURE.md.',
  );
  process.exit(1);
}

console.log('Cursor check passed: no hand cursor in web/src.');
