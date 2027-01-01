import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

// Colour tokens are generated CSS; this guards the semantic contrast pairs that
// the theme work relies on, without pinning every palette value.
const styles = path.join(process.cwd(), 'web/src/styles');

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

const palettes: Record<string, Record<string, string>> = {
  'graphite light': readVars(['tokens.light.css', 'tokens.graphite.css']),
  'graphite dark': readVars(['tokens.light.css', 'tokens.dark.css', 'tokens.graphite.css', 'tokens.graphite.dark.css']),
  'clay light': readVars(['tokens.light.css', 'tokens.clay.css']),
  'clay dark': readVars(['tokens.light.css', 'tokens.dark.css', 'tokens.clay.css', 'tokens.clay.dark.css']),
};

const textPairs: [string, string][] = [
  ['accent-cta-fg', 'accent-cta-bg'],
  ['accent-cta-fg', 'accent-cta-bg-hover'],
  ['accent-cta-fg', 'accent-cta-bg-pressed'],
  ['accent-text', 'surface'],
  ['accent-text', 'surface-card'],
  ['accent-text', 'sidebar-bg'],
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

test('all sidebars share the sidebar surface token', () => {
  const settings = fs.readFileSync(path.join(styles, 'settings.css'), 'utf8');
  const layout = fs.readFileSync(path.join(styles, 'layout.css'), 'utf8');
  const sidebar = fs.readFileSync(path.join(styles, 'sidebar.css'), 'utf8');
  assert.match(settings, /\.settings-nav\s*\{[^}]*background:\s*var\(--sidebar-bg\);/);
  assert.match(layout, /\.app-shell\.sidebar-floating\s*>\s*\.sidebar\s*\{[^}]*background:\s*var\(--sidebar-bg\);/);
  assert.match(sidebar, /--sidebar-surface:\s*var\(--sidebar-bg\);/);
});
