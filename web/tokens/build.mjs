/**
 * Generates the themed CSS variables from the DTCG sources.
 *
 *   tokens/color.light.json          → src/styles/tokens.light.css   :root
 *   tokens/color.dark.json           → src/styles/tokens.dark.css    :root[data-theme='dark']
 *   tokens/family.<id>.light.json    → src/styles/tokens.<id>.css    :root[data-theme-family='<id>']
 *   tokens/family.<id>.dark.json                                        + [data-theme='dark']
 *
 * The base palette paints on plain `:root`, so every device has a complete
 * palette before any family attribute is applied. Families are *complete*
 * overrides: each family file is merged over the base sources at build time, so
 * a family never inherits a stray colour from another family.
 *
 * The dark file only carries overrides in the base case; family output is the
 * fully merged light+dark set so its selector wins on specificity (0,3,0) over
 * the base dark selector (0,2,0) regardless of import order.
 *
 * A family switches colour only. Shape, type, motion, layout and elevation
 * live in `styles/tokens.css`; `assertColorOnly` rejects any family file that
 * tries to override them. Do not add colour values to `tokens.css` (elevation
 * shadows are the documented exception).
 *
 * Families are discovered from `tokens/family.<id>.light.json`; each must have
 * a matching `.dark.json` (an empty object when the family has one palette
 * for both modes).
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import StyleDictionary from 'style-dictionary';

const here = path.dirname(fileURLToPath(import.meta.url));

function readTokens(file) {
  return JSON.parse(readFileSync(path.join(here, file), 'utf8'));
}

function tokenValue(tokens, key) {
  const value = tokens[key]?.$value ?? tokens[key]?.value;
  if (!value) throw new Error(`tokens: missing ${key}`);
  return value;
}

StyleDictionary.registerFormat({
  name: 'css/themed-variables',
  format: ({ dictionary, options }) => {
    const body = dictionary.allTokens.map((token) => `  --${token.name}: ${token.$value ?? token.value};`).join('\n');
    const rule = `${options.selector} {\n${body}\n}\n`;
    return options.layer ? `@layer ${options.layer} {\n${rule}}\n` : rule;
  },
});

async function build(sources, destination, selector, layer) {
  const dictionary = new StyleDictionary({
    source: sources.map((source) => path.join(here, source)),
    log: { verbosity: 'silent' },
    platforms: {
      css: {
        transforms: ['name/kebab'],
        buildPath: `${path.join(here, '..', 'src', 'styles')}/`,
        files: [
          {
            destination,
            format: 'css/themed-variables',
            options: { selector, layer },
          },
        ],
      },
    },
  });
  await dictionary.buildAllPlatforms();
}

const tokenFiles = readdirSync(here);
const FAMILIES = tokenFiles
  .map((file) => file.match(/^family\.(.+)\.light\.json$/)?.[1])
  .filter(Boolean)
  .sort()
  .map((id) => ({ id, light: `family.${id}.light.json`, dark: `family.${id}.dark.json` }));

for (const family of FAMILIES) {
  if (!tokenFiles.includes(family.dark)) {
    throw new Error(`tokens/${family.light} has no matching ${family.dark}`);
  }
}

/*
 * Colour aliases that live in `styles/tokens.css` as derived colours but are
 * still legitimately overridden per family. Everything else a family may
 * declare must exist in the base palette.
 */
const COLOUR_ALIASES = ['hairline', 'bubble-bg', 'md-code-bg', 'md-pre-bg'];

function readTopLevelKeys(file) {
  return Object.keys(readTokens(file));
}

const COLOUR_KEYS = new Set([
  ...readTopLevelKeys('color.light.json'),
  ...readTopLevelKeys('color.dark.json'),
  ...COLOUR_ALIASES,
]);

/*
 * A family is a colour skin. Shape, type, layout and elevation are shared by
 * every family (see styles/tokens.css), so a non-colour key here is a bug that
 * would make the same control look different under another theme.
 */
function assertColorOnly(file) {
  const extra = readTopLevelKeys(file).filter((key) => !COLOUR_KEYS.has(key));
  if (extra.length > 0) {
    throw new Error(
      `${file}: family files may only override colour tokens. Move ${extra.join(', ')} ` +
        'to styles/tokens.css so every family shares one shape.',
    );
  }
}

for (const family of FAMILIES) {
  assertColorOnly(family.light);
  assertColorOnly(family.dark);
}

const lightBase = readTokens('color.light.json');
const darkBase = readTokens('color.dark.json');

function previewVars(family, mode) {
  const tokens = {
    ...lightBase,
    ...(mode === 'dark' ? darkBase : {}),
    ...readTokens(family.light),
    ...(mode === 'dark' ? readTokens(family.dark) : {}),
  };
  const bg = tokenValue(tokens, mode === 'dark' ? 'preview-dark-bg' : 'preview-light-bg');
  const ink = tokenValue(tokens, mode === 'dark' ? 'preview-ink-dark' : 'preview-ink-light');
  const accent = tokenValue(tokens, 'preview-accent');
  return [
    `  --theme-preview-bg: ${bg};`,
    `  --theme-preview-ink: ${ink};`,
    `  --theme-preview-accent: ${accent};`,
  ].join('\n');
}

const previewRules = FAMILIES.map((family) => {
  const selector = `.theme-preview[data-family='${family.id}']`;
  return [
    `${selector} {\n${previewVars(family, 'light')}\n}`,
    `:root[data-theme='dark'] ${selector} {\n${previewVars(family, 'dark')}\n}`,
  ].join('\n');
}).join('\n\n');
writeFileSync(
  path.join(here, '..', 'src', 'styles', 'theme-previews.css'),
  `/* Generated by tokens/build.mjs from web/tokens/*.json — do not edit. */\n${previewRules}\n`,
);

await build(['color.light.json'], 'tokens.light.css', ':root');
await build(['color.dark.json'], 'tokens.dark.css', ":root[data-theme='dark']");

const generated = ['tokens.light.css', 'tokens.dark.css'];
for (const family of FAMILIES) {
  const base = `:root[data-theme-family='${family.id}']`;
  const lightFile = `tokens.${family.id}.css`;
  const darkFile = `tokens.${family.id}.dark.css`;
  // Light: base palette with the family's light overrides merged in.
  await build(['color.light.json', family.light], lightFile, base, 'tokens');
  // Dark: the complete merged set, so this selector beats the base dark block.
  await build(
    ['color.light.json', 'color.dark.json', family.light, family.dark],
    darkFile,
    `${base}[data-theme='dark']`,
    'tokens',
  );
  generated.push(lightFile, darkFile);
  console.log(`tokens: ${family.id} → ${lightFile}, ${darkFile}`);
}

console.log(`tokens: generated ${generated.join(', ')}`);
