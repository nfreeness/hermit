import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { THEME_FAMILIES } from '@hermit/protocol';

// Colour tokens are generated CSS; this guards the semantic contrast pairs that
// the theme work relies on, without pinning every palette value.
const styles = path.join(process.cwd(), 'web/src/styles');
const tokensDir = path.join(process.cwd(), 'web/tokens');

function readVars(files: string[]): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const file of files) {
    const css = fs.readFileSync(path.join(styles, file), 'utf8');
    for (const match of css.matchAll(/^\s*--([\w-]+):\s*(.+?);\s*$/gm)) {
      vars[match[1]] = match[2].trim();
    }
  }
  return vars;
}

function resolve(vars: Record<string, string>, name: string, depth = 0): string {
  const value = vars[name];
  assert.ok(value, `missing token --${name}`);
  if (depth > 8) throw new Error(`token alias loop at --${name}`);
  const alias = value.match(/^var\(--([\w-]+)\)$/);
  return alias ? resolve(vars, alias[1], depth + 1) : value;
}

type Rgb = [number, number, number];

function toRgb(value: string): Rgb {
  if (value.startsWith('#')) {
    const hex = value.slice(1);
    const full =
      hex.length === 3
        ? hex
            .split('')
            .map((c) => c + c)
            .join('')
        : hex;
    return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16)) as Rgb;
  }
  const match = value.match(/^rgba?\(([^)]+)\)$/);
  assert.ok(match, `unsupported colour ${value}`);
  const parts = match[1].split(',').map((part) => parseFloat(part));
  return [parts[0], parts[1], parts[2]];
}

function luminance(rgb: Rgb): number {
  const channel = (value: number): number => {
    const v = value / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2]);
}

function contrast(a: string, b: string): number {
  const la = luminance(toRgb(a));
  const lb = luminance(toRgb(b));
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function oklchLightness(value: string): number {
  const [r, g, b] = toRgb(value).map((channel) => {
    const s = channel / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  }) as Rgb;
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
}

function chroma(value: string): number {
  const [r, g, b] = toRgb(value);
  return Math.max(r, g, b) - Math.min(r, g, b);
}

function hue(value: string): number | null {
  const [r, g, b] = toRgb(value).map((v) => v / 255) as Rgb;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  if (d === 0) return null;
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return (h * 60 + 360) % 360;
}

function rgbDistance(a: string, b: string): number {
  const A = toRgb(a);
  const B = toRgb(b);
  return Math.hypot(A[0] - B[0], A[1] - B[1], A[2] - B[2]);
}

const familyIds = fs
  .readdirSync(tokensDir)
  .map((file) => file.match(/^family\.(.+)\.light\.json$/)?.[1])
  .filter((id): id is string => Boolean(id))
  .sort();

test('token family files match the protocol family list', () => {
  assert.deepEqual(familyIds, [...THEME_FAMILIES].sort());
  assert.deepEqual([...THEME_FAMILIES], familyIds, 'protocol family list is alphabetical');
  for (const id of familyIds) {
    assert.ok(fs.existsSync(path.join(tokensDir, `family.${id}.dark.json`)), `${id} dark token file`);
  }
});

const palettes: Record<string, Record<string, string>> = {};
for (const id of familyIds) {
  palettes[`${id} light`] = readVars(['tokens.light.css', `tokens.${id}.css`]);
  palettes[`${id} dark`] = readVars([
    'tokens.light.css',
    'tokens.dark.css',
    `tokens.${id}.css`,
    `tokens.${id}.dark.css`,
  ]);
}

const textPairs: [string, string][] = [
  ['accent-cta-fg', 'accent-cta-bg'],
  ['accent-cta-fg', 'accent-cta-bg-hover'],
  ['accent-cta-fg', 'accent-cta-bg-pressed'],
  ['accent-text', 'surface'],
  ['accent-text', 'surface-card'],
  ['accent-text', 'sidebar-bg'],
  ['text-primary', 'sidebar-bg'],
  ['search-highlight-active-fg', 'search-highlight-active-bg'],
];
const controlPairs: [string, string][] = [
  ['focus-ring', 'surface'],
  ['status-running', 'surface'],
  ['term-cursor', 'term-bg'],
  ['send-btn-icon', 'send-btn-bg'],
];

for (const [label, vars] of Object.entries(palettes)) {
  test(`${label}: text roles meet WCAG AA`, () => {
    for (const [fg, bg] of textPairs) {
      const ratio = contrast(resolve(vars, fg), resolve(vars, bg));
      assert.ok(ratio >= 4.5, `${label} ${fg} on ${bg} = ${ratio.toFixed(2)}:1`);
    }
  });
  test(`${label}: control roles meet 3:1`, () => {
    for (const [fg, bg] of controlPairs) {
      const ratio = contrast(resolve(vars, fg), resolve(vars, bg));
      assert.ok(ratio >= 3, `${label} ${fg} on ${bg} = ${ratio.toFixed(2)}:1`);
    }
  });
}

test('clay light in-page cards stay off pure white', () => {
  const clay = palettes['clay light'];
  assert.notEqual(resolve(clay, 'surface-card'), '#ffffff');
  assert.notEqual(resolve(clay, 'surface-card'), resolve(clay, 'surface'));
});

test('graphite keeps its surface roles unchanged', () => {
  for (const label of ['graphite light', 'graphite dark']) {
    const vars = palettes[label];
    assert.equal(resolve(vars, 'surface-card'), resolve(vars, 'surface-elevated'));
    assert.equal(resolve(vars, 'accent-text'), resolve(vars, 'accent-cta-bg'));
  }
});

test('every family defines the preview tokens used by the settings thumbnails', () => {
  for (const [label, vars] of Object.entries(palettes)) {
    for (const token of [
      'preview-light-bg',
      'preview-dark-bg',
      'preview-accent',
      'preview-ink-light',
      'preview-ink-dark',
    ]) {
      assert.ok(resolve(vars, token), `${label} defines --${token}`);
    }
  }
});

test('static theme previews mirror every family and mode', () => {
  const css = fs.readFileSync(path.join(styles, 'theme-previews.css'), 'utf8');
  const block = (selector: string) => {
    const match = css.match(new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`));
    assert.ok(match, `missing ${selector}`);
    return Object.fromEntries(
      [...match[1].matchAll(/--([\w-]+):\s*([^;]+);/g)].map((token) => [token[1], token[2].trim()]),
    );
  };
  for (const id of familyIds) {
    const selector = `.theme-preview[data-family='${id}']`;
    const light = block(selector);
    const lightVars = palettes[`${id} light`];
    assert.equal(light['theme-preview-bg'], resolve(lightVars, 'preview-light-bg'), `${id} light bg`);
    assert.equal(light['theme-preview-ink'], resolve(lightVars, 'preview-ink-light'), `${id} light ink`);
    assert.equal(light['theme-preview-accent'], resolve(lightVars, 'preview-accent'), `${id} light accent`);
    const dark = block(`:root[data-theme='dark'] ${selector}`);
    const darkVars = palettes[`${id} dark`];
    assert.equal(dark['theme-preview-bg'], resolve(darkVars, 'preview-dark-bg'), `${id} dark bg`);
    assert.equal(dark['theme-preview-ink'], resolve(darkVars, 'preview-ink-dark'), `${id} dark ink`);
    assert.equal(dark['theme-preview-accent'], resolve(darkVars, 'preview-accent'), `${id} dark accent`);
  }
});

test('segmented tabs keep readable contrast in every family', () => {
  for (const [label, vars] of Object.entries(palettes)) {
    for (const [fg, bg] of [
      ['text-primary', 'segmented-active-bg'],
      ['text-secondary', 'segmented-track-bg'],
    ] as [string, string][]) {
      const ratio = contrast(resolve(vars, fg), resolve(vars, bg));
      assert.ok(ratio >= 3, `${label} ${fg} on ${bg} = ${ratio.toFixed(2)}:1`);
    }
  }
});

test('brand wordmark follows paired theme text and dev marker stays fixed', () => {
  for (const [label, vars] of Object.entries(palettes)) {
    assert.equal(resolve(vars, 'dev-accent'), '#d97a45', `${label} dev accent`);
  }
  const sidebar = fs.readFileSync(path.join(styles, 'sidebar.css'), 'utf8');
  const brand = fs.readFileSync(path.join(process.cwd(), 'web/src/components/Brand.tsx'), 'utf8');
  assert.match(sidebar, /\.brand\s*\{[^}]*color:\s*var\(--text-primary\);/);
  assert.match(sidebar, /\.sidebar-dev-badge\s*\{[^}]*color:\s*var\(--dev-accent\);/);
  assert.doesNotMatch(brand, /isDevBuild|brand-name-dev/);
});

test('preset themes pair deep accents with a light foreground and accessible solid fill', () => {
  const builtIn = new Set(['graphite', 'clay']);
  for (const id of familyIds.filter((family) => !builtIn.has(family))) {
    const vars = palettes[`${id} light`];
    const accent = resolve(vars, 'preview-accent');
    const fg = resolve(vars, 'accent-cta-fg');
    const bg = resolve(vars, 'accent-cta-bg');
    const expected = oklchLightness(accent) >= 0.72 ? '#000000' : '#ffffff';
    assert.equal(fg.toLowerCase(), expected, `${id} solid action foreground`);
    assert.equal(resolve(vars, 'send-btn-icon'), fg, `${id} send icon uses the action foreground`);
    assert.equal(resolve(vars, 'send-btn-bg'), bg, `${id} send button uses the action fill`);
    if (expected === '#ffffff' && contrast(accent, '#ffffff') < 4.5) {
      assert.notEqual(bg.toLowerCase(), accent.toLowerCase(), `${id} solid fill darkened for AA`);
    }
  }
});

test('preset families publish the complete role contract in both modes', () => {
  const presetIds = familyIds.filter((id) => id !== 'graphite' && id !== 'clay');
  const requiredRoles = [
    'surface-elevated',
    'surface-elevated-soft',
    'surface-card-ivory',
    'chat-input-bg',
    'composer-pill-bg',
    'segmented-track-bg',
    'segmented-active-bg',
    'tooltip-bg',
    'tooltip-fg',
    'success',
    'danger',
    'warning',
    ...Array.from({ length: 6 }, (_, index) => `chart-${index + 1}`),
    ...['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'].flatMap((color) => [
      `term-ansi-${color}`,
      `term-ansi-bright-${color}`,
    ]),
  ];
  for (const id of presetIds) {
    for (const mode of ['light', 'dark'] as const) {
      const doc = JSON.parse(fs.readFileSync(path.join(tokensDir, `family.${id}.${mode}.json`), 'utf8')) as Record<
        string,
        unknown
      >;
      // 单变体主题把同一份灯板写到 light、dark 留空 {}，由 light 覆盖两套模式。
      if (mode === 'dark' && Object.keys(doc).length === 0) continue;
      for (const role of requiredRoles) {
        assert.ok(role in doc, `${id}.${mode} missing ${role}`);
      }
    }
  }
});

test('tooltips keep a dark surface and a light foreground in every family and scheme', () => {
  for (const [label, vars] of Object.entries(palettes)) {
    const bg = resolve(vars, 'tooltip-bg');
    const fg = resolve(vars, 'tooltip-fg');
    assert.ok(luminance(toRgb(bg)) < 0.15, `${label} tooltip background too light: ${bg}`);
    assert.ok(luminance(toRgb(fg)) > 0.5, `${label} tooltip foreground too dark: ${fg}`);
    assert.ok(contrast(fg, bg) >= 4.5, `${label} tooltip contrast = ${contrast(fg, bg).toFixed(2)}:1`);
  }
});

test('preset surfaces keep their theme tint instead of washing to white', () => {
  for (const id of familyIds.filter((family) => family !== 'graphite' && family !== 'clay')) {
    const vars = palettes[`${id} light`];
    const surface = resolve(vars, 'surface');
    assert.notEqual(
      resolve(vars, 'surface-card'),
      resolve(vars, 'surface-elevated'),
      `${id} light collapsed card and elevated surface roles`,
    );
    if (chroma(surface) < 6) continue;
    for (const role of [
      'surface-elevated',
      'surface-card-ivory',
      'chat-input-bg',
      'composer-pill-bg',
      'segmented-active-bg',
    ]) {
      const value = resolve(vars, role);
      assert.notEqual(value.toLowerCase(), '#ffffff', `${id} light ${role} washed to white`);
      assert.ok(chroma(value) >= 3, `${id} light ${role} lost theme tint: ${value}`);
    }
  }
});

test('preset text, status, diff, syntax and chart roles stay readable on their own surfaces', () => {
  for (const id of familyIds.filter((family) => family !== 'graphite' && family !== 'clay')) {
    for (const mode of ['light', 'dark'] as const) {
      const vars = palettes[`${id} ${mode}`];
      const label = `${id} ${mode}`;
      const textSurfaces = [
        'surface',
        'surface-card',
        'surface-elevated',
        'surface-elevated-soft',
        'surface-card-ivory',
        'chat-input-bg',
        'composer-pill-bg',
        'segmented-active-bg',
        'sidebar-bg',
      ] as const;
      for (const fg of ['text-primary', 'text-secondary', 'text-tertiary', 'text-tertiary-stone'] as const) {
        for (const bg of textSurfaces) {
          const ratio = contrast(resolve(vars, fg), resolve(vars, bg));
          assert.ok(ratio >= 4.5, `${label} ${fg} on ${bg} = ${ratio.toFixed(2)}:1`);
        }
      }
      for (const status of ['success', 'danger', 'warning'] as const) {
        for (const bg of textSurfaces) {
          const ratio = contrast(resolve(vars, status), resolve(vars, bg));
          assert.ok(ratio >= 4.5, `${label} ${status} on ${bg} = ${ratio.toFixed(2)}:1`);
        }
        const soft = resolve(vars, `${status}-soft`);
        assert.ok(contrast(resolve(vars, status), soft) >= 4.5, `${label} ${status} on ${status}-soft`);
      }
      for (const [fg, bg] of [
        ['diff-add-text', 'diff-add-bg'],
        ['diff-del-text', 'diff-del-bg'],
      ] as const) {
        const ratio = contrast(resolve(vars, fg), resolve(vars, bg));
        assert.ok(ratio >= 4.5, `${label} ${fg} on ${bg} = ${ratio.toFixed(2)}:1`);
      }
      for (const syntax of [
        'syntax-comment',
        'syntax-keyword',
        'syntax-string',
        'syntax-number',
        'syntax-function',
        'syntax-type',
      ]) {
        for (const bg of ['surface-elevated-soft', 'surface-card-ivory', 'chat-input-bg']) {
          const ratio = contrast(resolve(vars, syntax), resolve(vars, bg));
          assert.ok(ratio >= 4.5, `${label} ${syntax} on ${bg} = ${ratio.toFixed(2)}:1`);
        }
      }
      for (let index = 1; index <= 6; index++) {
        for (const bg of ['surface', 'surface-card', 'surface-elevated', 'surface-elevated-soft']) {
          const ratio = contrast(resolve(vars, `chart-${index}`), resolve(vars, bg));
          assert.ok(ratio >= 3, `${label} chart-${index} on ${bg} = ${ratio.toFixed(2)}:1`);
        }
      }
    }
  }
});

test('preset chart palettes follow the theme accent and stay distinct', () => {
  for (const id of familyIds.filter((family) => family !== 'graphite' && family !== 'clay')) {
    for (const mode of ['light', 'dark'] as const) {
      const vars = palettes[`${id} ${mode}`];
      const label = `${id} ${mode}`;
      const accent = resolve(vars, 'accent-text');
      const primary = resolve(vars, 'chart-1');
      if (chroma(accent) >= 24 && chroma(primary) >= 24) {
        const accentHue = hue(accent);
        const primaryHue = hue(primary);
        assert.ok(accentHue != null && primaryHue != null, `${label} accent hue`);
        const delta = Math.abs(accentHue - primaryHue);
        const angle = Math.min(delta, 360 - delta);
        assert.ok(
          angle <= 20,
          `${label} chart-1 hue ${primaryHue.toFixed(0)} drifted from accent ${accentHue.toFixed(0)}`,
        );
      }
      const charts = Array.from({ length: 6 }, (_, index) => resolve(vars, `chart-${index + 1}`));
      for (let i = 0; i < charts.length; i++) {
        for (let j = i + 1; j < charts.length; j++) {
          assert.ok(
            rgbDistance(charts[i], charts[j]) >= 32,
            `${label} chart-${i + 1} and chart-${j + 1} are too close`,
          );
        }
      }
    }
  }
});

test('all sidebars share the sidebar surface token', () => {
  const settings = fs.readFileSync(path.join(styles, 'settings.css'), 'utf8');
  const layout = fs.readFileSync(path.join(styles, 'layout.css'), 'utf8');
  const sidebar = fs.readFileSync(path.join(styles, 'sidebar.css'), 'utf8');
  assert.match(settings, /\.settings-nav\s*\{[^}]*background:\s*var\(--sidebar-bg\);/);
  assert.match(layout, /\.app-shell\.sidebar-floating\s*>\s*\.sidebar\s*\{[^}]*background:\s*var\(--sidebar-bg\);/);
  assert.match(sidebar, /--sidebar-surface:\s*var\(--sidebar-bg\);/);
});
