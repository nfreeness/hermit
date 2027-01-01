/*
 * Shape guard.
 *
 * Shape is shared by every theme (see `styles/tokens.css`). This script keeps
 * it that way:
 *
 *   1. `--radius-full` may only be named where the scale is defined. Pills are
 *      an explicit role (`--radius-pill`), never the fallback.
 *   2. A component may not write a raw radius. It must name a role
 *      (`--radius-control` / `--radius-surface` / `--radius-pill` /
 *      `--radius-circle` and the other shape tokens) or a component token
 *      that aliases one. The role list is derived from `tokens.css`, so a new
 *      role only touches the tokens, never this script.
 *   3. A handful of decorative shapes (chart bars, key caps, mock previews)
 *      are local geometry, not controls, and are allowlisted here.
 *
 * Run by `pnpm -C web build`; also available as `pnpm -C web check:shape`.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const stylesDir = path.join(here, '..', 'src', 'styles');
const files = readdirSync(stylesDir)
  .filter((name) => name.endsWith('.css') && !name.startsWith('tokens.'))
  .map((name) => path.join(stylesDir, name));

const tokensCss = readFileSync(path.join(stylesDir, 'tokens.css'), 'utf8');

/* Shape scale primitives are the ladder roles alias, not roles themselves. */
const SCALE_TOKENS = new Set(['--radius-sm', '--radius-lg', '--radius-xl', '--radius-full']);

/*
 * Every other custom property in tokens.css whose name contains `radius`
 * (the base roles `--radius-*` and component tokens like `--menu-radius`) is
 * a shape role a component may name. Deriving the list keeps a new role in
 * the token file instead of forcing a change to this verification script.
 */
const ROLE_VALUES = [
  ...new Set([...tokensCss.matchAll(/^\s*(--[a-z0-9-]*radius[a-z0-9-]*)\s*:/gm)].map((match) => match[1])),
]
  .filter((name) => !SCALE_TOKENS.has(name))
  .map((name) => `var(${name})`);

/* Values that are not a shape decision at all. */
const VALUE_ALLOWLIST = new Set(['inherit', '0', '0px']);

/*
 * Decorative geometry: chart bars, a key cap, a mockup in the appearance
 * preview, and the tiny stop glyph inside the send button. These are drawings,
 * not controls, so they stay local.
 */
const DECORATIVE = [
  { file: 'controls.css', selector: /\.hm-kbd$/, reason: 'key cap' },
  { file: 'sidebar.css', selector: /\.session-shortcut \.hm-kbd$/, reason: 'key cap' },
  { file: 'composer.css', selector: /\.stop-glyph$/, reason: 'stop glyph' },
  { file: 'costs.css', selector: /\.costs-(window-bar|sky-cell)$/, reason: 'chart bar' },
  { file: 'workspace.css', selector: /\.message-tick::before$/, reason: 'tick mark' },
  { file: 'settings.css', selector: /\.mw-bubble$/, reason: 'appearance mockup' },
  { file: 'composer.css', selector: /\.new-chat-mark$/, reason: 'brand mark' },
  { file: 'search.css', selector: /\.search-row mark$/, reason: 'inline highlight' },
  { file: 'sidebar.css', selector: /\.sidebar-nav-check$/, reason: 'compact checkbox indicator' },
];

function isDecorative(file, selector) {
  return DECORATIVE.some((entry) => entry.file === file && entry.selector.test(selector.trim()));
}

/*
 * A small CSS scanner: returns every declaration with the selector of the
 * nearest rule block. At-rules are tracked on the stack so a declaration
 * inside `@media` still reports its own selector.
 */
function declarations(css) {
  const out = [];
  const stack = [];
  let buffer = '';
  let line = 1;
  let declarationLine = 1;
  let quote = null;

  for (let i = 0; i < css.length; i += 1) {
    const char = css[i];
    if (char === '\n') line += 1;
    if (quote) {
      buffer += char;
      if (char === quote && css[i - 1] !== '\\') quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      buffer += char;
      continue;
    }
    if (char === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      const comment = css.slice(i, end === -1 ? css.length : end + 2);
      line += comment.split('\n').length - 1;
      i = end === -1 ? css.length : end + 1;
      buffer += ' ';
      continue;
    }
    if (char === '{') {
      stack.push(buffer.trim().replace(/,$/, ''));
      buffer = '';
      continue;
    }
    if (char === '}') {
      stack.pop();
      buffer = '';
      continue;
    }
    if (char === ';') {
      const text = buffer.trim();
      buffer = '';
      if (text.startsWith('border-radius:')) {
        const selector = [...stack].reverse().find((entry) => !entry.startsWith('@')) ?? '';
        out.push({
          selector,
          value: text.slice('border-radius:'.length).trim(),
          line: declarationLine,
        });
      }
      continue;
    }
    if (buffer.trim() === '') declarationLine = line;
    buffer += char;
  }
  return out;
}

const errors = [];

for (const file of files) {
  const name = path.basename(file);
  const css = readFileSync(file, 'utf8');
  for (const decl of declarations(css)) {
    const value = decl.value;
    if (VALUE_ALLOWLIST.has(value)) continue;

    if (value.includes('var(--radius-full)')) {
      errors.push(
        `${name}:${decl.line} ${decl.selector}: use --radius-pill or --radius-circle instead of --radius-full`,
      );
      continue;
    }

    if (ROLE_VALUES.some((role) => value.includes(role))) continue;

    if (isDecorative(name, decl.selector)) continue;

    errors.push(
      `${name}:${decl.line} ${decl.selector}: raw border-radius "${value}". ` +
        'Use a shape role from tokens.css (control / surface / pill / circle) ' +
        'or add a documented decorative exception to scripts/check-shape.mjs.',
    );
  }
}

if (errors.length > 0) {
  console.error('Shape check failed:\n');
  for (const error of errors) console.error(`  ${error}`);
  console.error(`\n${errors.length} problem(s). Shape is shared by every theme; see web/src/styles/tokens.css.`);
  process.exit(1);
}

console.log(`Shape check passed (${files.length} stylesheets).`);
