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
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import StyleDictionary from 'style-dictionary';

const here = path.dirname(fileURLToPath(import.meta.url));

StyleDictionary.registerFormat({
  name: 'css/themed-variables',
  format: ({ dictionary, options }) => {
    const body = dictionary.allTokens.map((token) => `  --${token.name}: ${token.$value ?? token.value};`).join('\n');
    return `${options.selector} {\n${body}\n}\n`;
  },
});

async function build(sources, destination, selector) {
  const dictionary = new StyleDictionary({
    source: sources.map((source) => path.join(here, source)),
    log: { verbosity: 'silent' },
    platforms: {
      css: {
        transforms: ['name/kebab'],
        buildPath: path.join(here, '..', 'src', 'styles') + '/',
        files: [
          {
            destination,
            format: 'css/themed-variables',
            options: { selector },
          },
        ],
      },
    },
  });
  await dictionary.buildAllPlatforms();
}

/** Selectable families. Add a row to add a family. */
const FAMILIES = [
  { id: 'graphite', light: 'family.graphite.light.json', dark: 'family.graphite.dark.json' },
  { id: 'clay', light: 'family.clay.light.json', dark: 'family.clay.dark.json' },
];

/*
 * Colour aliases that live in `styles/tokens.css` as derived colours but are
 * still legitimately overridden per family. Everything else a family may
 * declare must exist in the base palette.
 */
const COLOUR_ALIASES = ['hairline', 'bubble-bg', 'md-code-bg', 'md-pre-bg'];

function readTopLevelKeys(file) {
  return Object.keys(JSON.parse(readFileSync(path.join(here, file), 'utf8')));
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

await build(['color.light.json'], 'tokens.light.css', ':root');
await build(['color.dark.json'], 'tokens.dark.css', ":root[data-theme='dark']");

const generated = ['tokens.light.css', 'tokens.dark.css'];
for (const family of FAMILIES) {
  const base = `:root[data-theme-family='${family.id}']`;
  const lightFile = `tokens.${family.id}.css`;
  const darkFile = `tokens.${family.id}.dark.css`;
  // Light: base palette with the family's light overrides merged in.
  await build(['color.light.json', family.light], lightFile, base);
  // Dark: the complete merged set, so this selector beats the base dark block.
  await build(
    ['color.light.json', 'color.dark.json', family.light, family.dark],
    darkFile,
    `${base}[data-theme='dark']`,
  );
  generated.push(lightFile, darkFile);
  console.log(`tokens: ${family.id} → ${lightFile}, ${darkFile}`);
}

console.log(`tokens: generated ${generated.join(', ')}`);
