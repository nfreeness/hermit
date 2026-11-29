/*
 * Scrollbar guard.
 *
 * Every pane shares one geometry: a 10px content gutter with a 2px transparent
 * edge on both sides, leaving a 6px thumb 2px from the pane edge. Slim surfaces
 * (menus, text fields, `.hm-scroll-sm`) keep an 8px gutter and the same 2px
 * edge, so their thumb reads 4px wide, still 2px from the edge.
 *
 * The edge must be symmetric. `::-webkit-scrollbar-thumb` clips its background
 * to the padding box and applies `border-radius` to the border box, so unequal
 * left/right borders give the two pill caps different radii; on a long thumb
 * one end reads as shaved or pointed. A 12px gutter with a 2px right edge used
 * to require `1px 2px 1px 4px`, which caused exactly that, and the sidebar
 * became a one-off override. Keep the shared rule instead.
 *
 * This script fails the build when:
 *   - a thumb's left/right transparent edge is not 2px or not symmetric;
 *   - the content gutter no longer equals 2px + 6px + 2px;
 *   - the sidebar grows its own thumb override or drifts from the global gutter;
 *   - the slim 8px tier is changed without updating this contract;
 *   - a `scrollbar-gutter` declaration appears outside the strategy classes,
 *     the phone shell exception, or an auto-only menu rule;
 *   - a strategy class loses its defined value.
 *
 * Run by `pnpm -C web build`; also `pnpm -C web check:scrollbar`.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.join(here, '..', 'src');
const stylesDir = path.join(srcDir, 'styles');
const rootStyles = path.join(srcDir, 'styles.css');
/* Walk every stylesheet under src, so a new CSS file cannot bypass the policy. */
function cssFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return cssFiles(full);
    return entry.name.endsWith('.css') ? [full] : [];
  });
}
const files = cssFiles(srcDir);
/* Keep policy files keyed by their path relative to styles/, so a nested or
   component CSS file cannot impersonate `menus.css` by basename. */
function fileKey(file) {
  if (file === rootStyles) return 'styles.css';
  const rel = path.relative(stylesDir, file);
  return rel.startsWith('..') ? path.relative(srcDir, file) : rel;
}

const CONTENT_GUTTER = '10px';
const SLIM_GUTTER = '8px';
const EDGE = '2px';
const CONTENT_THUMB = '6px';
const SLIM_THUMB = '4px';

/*
 * A small CSS scanner: returns every declaration with the selector of the
 * nearest rule block. At-rules are tracked on the stack, so declarations inside
 * `@media` report their own selector.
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
      const colon = text.indexOf(':');
      if (colon > 0 && !text.startsWith('@')) {
        const selector = ([...stack].reverse().find((entry) => !entry.startsWith('@')) ?? '')
          .replace(/\s+/g, ' ')
          .trim();
        out.push({
          selector,
          prop: text.slice(0, colon).trim(),
          value: text.slice(colon + 1).trim(),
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

const decls = [];
for (const file of files) {
  const name = fileKey(file);
  const css = readFileSync(file, 'utf8');
  for (const decl of declarations(css)) decls.push({ file: name, ...decl });
}

const at = (file, selector, prop) =>
  decls.filter((d) => d.file === file && d.selector === selector && d.prop === prop).at(-1);

const errors = [];
const fail = (message) => errors.push(message);

/* Expand a `border` / `border-width` value into [top, right, bottom, left]. */
function widths(value) {
  const tokens = value
    .split(/\s+/)
    .filter((token) => /^(?:\d+(?:\.\d+)?(?:px|rem|em)|0)$/.test(token))
    .map((token) => (token === '0' ? '0px' : token));
  if (tokens.length === 1) return [tokens[0], tokens[0], tokens[0], tokens[0]];
  if (tokens.length === 2) return [tokens[0], tokens[1], tokens[0], tokens[1]];
  if (tokens.length === 3) return [tokens[0], tokens[1], tokens[2], tokens[1]];
  if (tokens.length === 4) return tokens;
  return null;
}

/* 1. Every thumb rule must keep a symmetric 2px left/right edge. */
const thumbRules = [
  ...new Set(
    decls.filter((d) => d.selector.includes('::-webkit-scrollbar-thumb')).map((d) => `${d.file}|${d.selector}`),
  ),
];
for (const key of thumbRules) {
  const [file, selector] = key.split('|');
  const rule = decls.filter((d) => d.file === file && d.selector === selector);
  const borderDecls = rule.filter((d) => d.prop === 'border' || d.prop === 'border-width');
  if (borderDecls.length === 0) continue; // inherits the global 2px edge
  const decl = borderDecls.at(-1);
  const box = widths(decl.value);
  if (!box) {
    fail(`${file}:${decl.line} ${selector}: cannot read border width from "${decl.value}"; use literal px values`);
    continue;
  }
  if (box[1] !== box[3]) {
    fail(
      `${file}:${decl.line} ${selector}: left/right edges differ (${box[3]} vs ${box[1]}); asymmetric borders shave one pill cap`,
    );
  }
  if (box[1] !== EDGE || box[3] !== EDGE) {
    fail(`${file}:${decl.line} ${selector}: left/right edge must be ${EDGE}, got ${box[3]}/${box[1]}`);
  }
}

/* 2. Content gutter = 2px edge + 6px thumb + 2px edge. */
const gutter = at('tokens.css', ':root', '--scrollbar-gutter-width');
if (!gutter) {
  fail('tokens.css: --scrollbar-gutter-width is missing; the content tier owns the shared gutter');
} else if (gutter.value !== CONTENT_GUTTER) {
  fail(
    `tokens.css:${gutter.line}: --scrollbar-gutter-width must be ${CONTENT_GUTTER} (= ${EDGE} + ${CONTENT_THUMB} + ${EDGE}), got ${gutter.value}`,
  );
}

for (const prop of ['width', 'height']) {
  const bar = at('ui.css', '*::-webkit-scrollbar', prop);
  const fallback = `var(--scrollbar-gutter-width, ${CONTENT_GUTTER})`;
  if (!bar) {
    fail(`ui.css: *::-webkit-scrollbar { ${prop} } is missing`);
  } else if (bar.value !== fallback) {
    fail(`ui.css:${bar.line}: *::-webkit-scrollbar ${prop} must be ${fallback}, got ${bar.value}`);
  }
}

if (
  !at('ui.css', '*::-webkit-scrollbar-thumb', 'border') &&
  !at('ui.css', '*::-webkit-scrollbar-thumb', 'border-width')
) {
  fail('ui.css: *::-webkit-scrollbar-thumb has no border; the 2px transparent edge defines the thumb width');
}

/* 3. The sidebar shares the global gutter and never grows a thumb override. */
const sidebarGutter = at('sidebar.css', '.sidebar', '--sidebar-scrollbar-gutter');
if (!sidebarGutter) {
  fail('sidebar.css: --sidebar-scrollbar-gutter is missing; view rows align on it');
} else if (gutter && sidebarGutter.value !== gutter.value) {
  fail(
    `sidebar.css:${sidebarGutter.line}: --sidebar-scrollbar-gutter must match the global ${gutter.value}, got ${sidebarGutter.value}`,
  );
}

const sidebarBar = at('sidebar.css', '.sidebar-scroll::-webkit-scrollbar', 'width');
if (!sidebarBar) {
  fail('sidebar.css: .sidebar-scroll::-webkit-scrollbar { width } is missing');
} else if (sidebarBar.value !== 'var(--sidebar-scrollbar-gutter)') {
  fail(
    `sidebar.css:${sidebarBar.line}: .sidebar-scroll width must be var(--sidebar-scrollbar-gutter), got ${sidebarBar.value}`,
  );
}

const sidebarThumb = decls.filter((d) => d.file === 'sidebar.css' && d.selector.includes('::-webkit-scrollbar-thumb'));
if (sidebarThumb.length > 0) {
  const first = sidebarThumb[0];
  fail(`sidebar.css:${first.line} ${first.selector}: the sidebar must inherit the global thumb, not override it`);
}

/* 4. The slim 8px tier stays at 8px gutter with the same 2px edge. */
const slimBars = [
  ['ui.css', 'textarea::-webkit-scrollbar'],
  ['scroll-area.css', '.hm-scroll-sm::-webkit-scrollbar'],
];
for (const [file, selector] of slimBars) {
  const bar = at(file, selector, 'width');
  if (!bar) {
    fail(`${file}: ${selector} { width } is missing`);
  } else if (bar.value !== SLIM_GUTTER) {
    fail(`${file}:${bar.line}: ${selector} width must be ${SLIM_GUTTER}, got ${bar.value}`);
  }
}

const menuBar = decls.find(
  (d) =>
    d.file === 'menus.css' &&
    d.prop === 'width' &&
    d.selector.includes('::-webkit-scrollbar') &&
    !d.selector.includes('::-webkit-scrollbar-thumb') &&
    !d.selector.includes('::-webkit-scrollbar-track'),
);
if (!menuBar) {
  fail('menus.css: the dropdown scrollbar width is missing');
} else if (menuBar.value !== SLIM_GUTTER) {
  fail(`menus.css:${menuBar.line}: dropdown scrollbar width must be ${SLIM_GUTTER}, got ${menuBar.value}`);
}

/* 5. Gutter policy. Scrollers pick a strategy class; only the strategy file,
   an auto-only menu rule, and the phone shell exception may declare it. */
const POLICY_FILES = new Set(['scroll-area.css', 'menus.css', 'mobile-shell.css']);
for (const decl of decls.filter((d) => d.prop === 'scrollbar-gutter')) {
  if (!POLICY_FILES.has(decl.file)) {
    fail(
      `${decl.file}:${decl.line} ${decl.selector}: scrollbar-gutter may only live in scroll-area.css, menus.css, or the phone shell exception; use a strategy class`,
    );
  }
}

/* A strategy class declares its gutter only in scroll-area.css. */
const STRATEGY_CLASS = /\.hm-scroll-(?:reserve|center|auto|hidden|x)\b/;
for (const decl of decls.filter((d) => d.prop === 'scrollbar-gutter' && d.file !== 'scroll-area.css')) {
  if (STRATEGY_CLASS.test(decl.selector)) {
    fail(
      `${decl.file}:${decl.line} ${decl.selector}: strategy classes declare scrollbar-gutter only in scroll-area.css`,
    );
  }
}

const strategies = [
  ['.hm-scroll-reserve', 'stable'],
  ['.hm-scroll-center', 'stable both-edges'],
  ['.hm-scroll-auto', 'auto'],
  ['.hm-scroll-x', 'auto'],
  ['textarea', 'stable'],
];
for (const [selector, value] of strategies) {
  const strategy = at('scroll-area.css', selector, 'scrollbar-gutter');
  if (!strategy) {
    fail(`scroll-area.css: ${selector} must declare scrollbar-gutter: ${value}`);
  } else if (strategy.value !== value) {
    fail(`scroll-area.css:${strategy.line}: ${selector} must be ${value}, got ${strategy.value}`);
  }
}

/* The hidden strategy owns the bar, not the gutter; both hide rules must stay. */
const hiddenWidth = at('scroll-area.css', '.hm-scroll-hidden', 'scrollbar-width');
if (!hiddenWidth) {
  fail('scroll-area.css: .hm-scroll-hidden must keep scrollbar-width: none');
} else if (hiddenWidth.value !== 'none') {
  fail(`scroll-area.css:${hiddenWidth.line}: .hm-scroll-hidden must be none, got ${hiddenWidth.value}`);
}
const hiddenBar = at('scroll-area.css', '.hm-scroll-hidden::-webkit-scrollbar', 'display');
if (!hiddenBar) {
  fail('scroll-area.css: .hm-scroll-hidden::-webkit-scrollbar must keep display: none');
} else if (hiddenBar.value !== 'none') {
  fail(`scroll-area.css:${hiddenBar.line}: the hidden bar must be display: none, got ${hiddenBar.value}`);
}

/* No gutter outside the strategy selectors; a page cannot quietly reserve one. */
const strategySelectors = new Set(strategies.map(([selector]) => selector));
for (const decl of decls.filter((d) => d.file === 'scroll-area.css' && d.prop === 'scrollbar-gutter')) {
  if (!strategySelectors.has(decl.selector)) {
    fail(`scroll-area.css:${decl.line} ${decl.selector}: use one of the strategy selectors, not a local gutter`);
  }
}

/* Menus default to `auto`; filtering lists carry `.hm-scroll-reserve` instead. */
for (const decl of decls.filter((d) => d.file === 'menus.css' && d.prop === 'scrollbar-gutter')) {
  if (decl.value !== 'auto') {
    fail(
      `menus.css:${decl.line} ${decl.selector}: menu panels must stay auto; the filtering lists carry a strategy class`,
    );
  }
}

/* The phone shell keeps one exception: its root session list runs edge to edge. */
for (const decl of decls.filter((d) => d.file === 'mobile-shell.css' && d.prop === 'scrollbar-gutter')) {
  if (decl.selector !== '.mobile-sessions-page .sidebar-scroll' || decl.value !== 'auto') {
    fail(
      `mobile-shell.css:${decl.line} ${decl.selector}: the only phone gutter exception is .mobile-sessions-page .sidebar-scroll: auto`,
    );
  }
}

/* 6. The phone shell keeps its own 8px tier. */
const mobileGutter = at('mobile-shell.css', ':root', '--scrollbar-gutter-width');
if (!mobileGutter) {
  fail('mobile-shell.css: the phone --scrollbar-gutter-width override is missing');
} else if (mobileGutter.value !== SLIM_GUTTER) {
  fail(
    `mobile-shell.css:${mobileGutter.line}: phone --scrollbar-gutter-width must be ${SLIM_GUTTER}, got ${mobileGutter.value}`,
  );
}

if (errors.length > 0) {
  console.error('Scrollbar check failed:\n');
  for (const error of errors) console.error(`  ${error}`);
  console.error(
    '\nScrollbars share one edge contract: 2px transparent edge on both sides, 6px thumb in the content gutter (4px in the slim one). ' +
      'See web/src/styles/ui.css and docs/CSS-ARCHITECTURE.md.',
  );
  process.exit(1);
}

console.log(
  `Scrollbar check passed: content ${CONTENT_GUTTER} = ${EDGE} + ${CONTENT_THUMB} + ${EDGE}; ` +
    `slim ${SLIM_GUTTER} = ${EDGE} + ${SLIM_THUMB} + ${EDGE}.`,
);
