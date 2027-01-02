import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { installMobileThemeSync } from '../../web/src/mobile.ts';
import { terminalTheme } from '../../web/src/theme/terminalTheme.ts';
import { surfaceTone } from '../../web/src/theme/tone.ts';

test('surfaceTone reads hex and rgb colours against the surface threshold', () => {
  assert.equal(surfaceTone('#ffffff'), 'light');
  assert.equal(surfaceTone('#f9f9f7'), 'light');
  assert.equal(surfaceTone('#0b0b0f'), 'dark');
  assert.equal(surfaceTone('#2e3440'), 'dark');
  assert.equal(surfaceTone('rgb(253, 246, 227)'), 'light');
  assert.equal(surfaceTone('rgb(26, 27, 38)'), 'dark');
  assert.equal(surfaceTone('not-a-colour'), null);
});

test('logo colourway follows the resolved surface tone, not the mode attribute', () => {
  const logo = fs.readFileSync(path.join(process.cwd(), 'web/src/styles/logo.css'), 'utf8');
  assert.match(logo, /:root:not\(\[data-theme-tone='dark'\]\)\s+\.logo-mark-dark/);
  assert.match(logo, /:root\[data-theme-tone='dark'\]\s+\.logo-mark-light/);
  assert.doesNotMatch(logo, /data-theme=['"]?dark/);
});

test('theme family names stay English-only and bypass i18n', () => {
  const source = fs.readFileSync(path.join(process.cwd(), 'web/src/components/settings/AppearanceSection.tsx'), 'utf8');
  assert.match(source, /graphite:\s*'Graphite'/);
  assert.match(source, /clay:\s*'Clay'/);
  assert.doesNotMatch(source, /t`(?:石墨|陶土)`/);
});

test('native color-scheme follows the actual surface tone', () => {
  const tokens = fs.readFileSync(path.join(process.cwd(), 'web/src/styles/tokens.css'), 'utf8');
  assert.match(tokens, /:root\[data-theme-tone='light'\]\s*\{\s*color-scheme:\s*light;/);
  assert.match(tokens, /:root\[data-theme-tone='dark'\]\s*\{\s*color-scheme:\s*dark;/);
  const appearance = fs.readFileSync(path.join(process.cwd(), 'web/src/theme/appearance.ts'), 'utf8');
  assert.match(appearance, /root\.style\.colorScheme\s*=\s*tone/);
  assert.doesNotMatch(appearance, /root\.style\.colorScheme\s*=\s*resolved/);
});

test('mobile status bar follows surface tone and resyncs after family CSS arrives', () => {
  const calls: Array<{ dark: boolean; background?: string }> = [];
  const listeners = new Map<string, () => void>();
  const dataset: Record<string, string> = { theme: 'light', themeTone: 'dark' };
  const styles = new Map<string, string>([
    ['--bg', '#1a1b26'],
    ['--surface', '#1a1b26'],
  ]);
  const fakeWindow = {
    hermitMobile: {
      setTheme: (dark: boolean, background?: string) => {
        calls.push({ dark, background });
        return Promise.resolve();
      },
    },
    addEventListener: (name: string, listener: () => void) => {
      listeners.set(name, listener);
    },
    requestAnimationFrame: (callback: () => void) => {
      callback();
      return 1;
    },
  };
  const fakeDocument = { documentElement: { dataset } };
  const fakeStyle = { getPropertyValue: (name: string) => styles.get(name) ?? '' };
  const originals = new Map<string, PropertyDescriptor | undefined>();
  const globals: Array<[string, unknown]> = [
    ['window', fakeWindow],
    ['document', fakeDocument],
    ['getComputedStyle', () => fakeStyle],
  ];
  for (const [key, value] of globals) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  try {
    installMobileThemeSync();
    assert.deepEqual(calls.at(-1), { dark: true, background: '#1a1b26' });

    dataset.theme = 'dark';
    dataset.themeTone = 'light';
    styles.set('--bg', '#f5f3ed');
    listeners.get('hermit:appearance')?.();
    assert.deepEqual(calls.at(-1), { dark: false, background: '#f5f3ed' });

    // A late family stylesheet changes the cascade; the appearance event
    // emitted once it settles makes the status bar resync to the loaded palette.
    dataset.themeTone = 'dark';
    styles.set('--bg', '#2e3440');
    listeners.get('hermit:appearance')?.();
    assert.deepEqual(calls.at(-1), { dark: true, background: '#2e3440' });
  } finally {
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test('terminal selection background follows the actual terminal surface tone', () => {
  const styles = new Map<string, string>([
    ['--term-bg', '#15161f'],
    ['--term-fg', '#c0caf5'],
  ]);
  const fakeStyle = { getPropertyValue: (name: string) => styles.get(name) ?? '' };
  const originals = new Map<string, PropertyDescriptor | undefined>();
  const globals: Array<[string, unknown]> = [
    ['window', {}],
    ['document', { documentElement: {} }],
    ['getComputedStyle', () => fakeStyle],
  ];
  for (const [key, value] of globals) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  try {
    // Dark-only family in light mode: the surface is dark, so the selection
    // uses the light wash instead of the light-mode dark wash.
    assert.equal(terminalTheme('light').selectionBackground, 'rgba(238, 238, 238, 0.22)');
    styles.set('--term-bg', '#f5f3ed');
    assert.equal(terminalTheme('dark').selectionBackground, 'rgba(60, 63, 67, 0.2)');
    styles.clear();
    assert.equal(terminalTheme('dark').selectionBackground, 'rgba(238, 238, 238, 0.22)');
    assert.equal(terminalTheme('light').selectionBackground, 'rgba(60, 63, 67, 0.2)');
  } finally {
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test('boot tolerates a failed family stylesheet and consumers re-read after load', () => {
  const read = (file: string) => fs.readFileSync(path.join(process.cwd(), file), 'utf8');
  assert.match(read('web/src/main.tsx'), /await loadFamilyCss\(bootFamily\)\.catch\(/);
  const appearance = read('web/src/theme/appearance.ts');
  assert.match(appearance, /const notify = \(withSurface: boolean\): void => \{[\s\S]*?dispatch\(\);\s*\};/);
  assert.match(appearance, /\.then\(\(\) => notify\(true\)\)\s*\.catch\(\(\) => notify\(false\)\)/);
  assert.match(read('web/src/components/terminal/TerminalView.tsx'), /addEventListener\('hermit:appearance'/);
});
