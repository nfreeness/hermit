import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import test from 'node:test';

/**
 * The weight ladder: 400 for reading text, 500 for UI emphasis and every
 * page/dialog title, 600 for rationed emphasis (labels, table heads, selected
 * states). Intermediate values (520/550/560/620/650) land on whichever cut the
 * platform font happens to snap to, which differs between macOS, Windows and
 * the CJK fallback, so they are not allowed.
 *
 * 700 is limited to the wordmark plus Markdown's native strong emphasis, which
 * is content rather than chrome and is declared through a token.
 */
const ALLOWED = new Set(['400', '500', '600', 'normal', 'inherit']);
const WORDMARK = { file: 'sidebar.css', selector: '.brand-mark', value: '700' };
const STRONG_TOKEN = '--md-strong-weight';
const WEIGHT_VAR = /^var\((--[a-z-]+-weight)\)$/;

const WEB_SRC = join(import.meta.dirname, '../../web/src');

function cssFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return cssFiles(path);
    return name.endsWith('.css') ? [path] : [];
  });
}

/** Selector + declarations, innermost rules only; works inside @media too. */
function* rules(css: string) {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const re = /([^{}]+)\{([^{}]*)\}/g;
  for (let match = re.exec(stripped); match; match = re.exec(stripped)) {
    yield { selector: match[1].trim(), body: match[2] };
  }
}

test('font weights stay on the 400/500/600 ladder', () => {
  const files = cssFiles(WEB_SRC).map((path) => ({
    path,
    file: relative(join(WEB_SRC, 'styles'), path),
    css: readFileSync(path, 'utf8'),
  }));
  const violations: string[] = [];

  // Weight tokens are checked at their definition, not at each use.
  const tokens = new Map<string, string>();
  for (const { file, css } of files) {
    for (const [, name, raw] of css.matchAll(/(--[a-z-]+-weight)\s*:\s*([^;]+);/g)) {
      const value = raw.trim();
      tokens.set(name, value);
      if (ALLOWED.has(value) || name === STRONG_TOKEN) continue;
      violations.push(`${file} → ${name}: ${value}`);
    }
  }

  for (const { file, css } of files) {
    for (const { selector, body } of rules(css)) {
      for (const [, raw] of body.matchAll(/font-weight\s*:\s*([^;]+);/g)) {
        const value = raw.trim().toLowerCase();
        if (ALLOWED.has(value)) continue;
        if (WORDMARK.value === value && WORDMARK.file === file && WORDMARK.selector === selector) {
          continue;
        }
        const token = value.match(WEIGHT_VAR)?.[1];
        if (token && tokens.has(token)) continue;
        violations.push(`${file} → ${selector || '(root)'}: font-weight: ${value}`);
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `font-weight must be 400/500/600 (700 only for the wordmark and Markdown strong):\n${violations.join('\n')}`,
  );
});
