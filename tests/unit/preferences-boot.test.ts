import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { APPEARANCE_LIMITS, DEFAULT_APPEARANCE } from '@hermit/protocol';

const html = readFileSync(new URL('../../web/index.html', import.meta.url), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? '';
assert.ok(script, 'web/index.html contains the first-paint boot script');

interface BootResult {
  dataset: Record<string, string>;
  props: Map<string, string>;
  meta: string;
}

function runBoot(storage: Record<string, string>): BootResult {
  const data = new Map(Object.entries(storage));
  const props = new Map<string, string>();
  const dataset: Record<string, string> = {};
  const meta = {
    content: '',
    setAttribute(_name: string, value: string) {
      this.content = value;
    },
  };
  const document = {
    documentElement: {
      dataset,
      style: {
        colorScheme: '',
        setProperty(key: string, value: string) {
          props.set(key, value);
        },
      },
    },
    querySelector: () => meta,
  };
  const window = { matchMedia: () => ({ matches: false }) };
  const localStorage = { getItem: (key: string) => data.get(key) ?? null };

  runInNewContext(script, {
    window,
    document,
    localStorage,
    String,
    Number,
    Math,
    JSON,
  });

  return { dataset, props, meta: meta.content };
}

test('boot reads the device store before the legacy keys', () => {
  const result = runBoot({
    'hermit.prefs.v1': JSON.stringify({
      version: 1,
      values: {
        appearance: {
          themeFamily: 'clay',
          themeMode: 'dark',
          uiFontSize: 15,
          codeFontSize: 18,
        },
      },
    }),
    'hermit.appearance.v1': JSON.stringify({
      themeFamily: 'graphite',
      themeMode: 'light',
      uiFontSize: 11,
      codeFontSize: 8,
    }),
  });
  assert.equal(result.dataset.theme, 'dark');
  assert.equal(result.dataset.themeFamily, 'clay');
  assert.equal(result.dataset.themeMode, 'dark');
  assert.equal(result.props.get('--app-ui-font-size'), '15px');
  assert.equal(result.props.get('--app-code-font-size'), '18px');
});

test('boot falls back to legacy keys for an un-migrated device', () => {
  const result = runBoot({
    'hermit.appearance.v1': JSON.stringify({
      themeFamily: 'graphite',
      themeMode: 'light',
      uiFontSize: 11,
      codeFontSize: 8,
    }),
  });
  assert.equal(result.dataset.theme, 'light');
  assert.equal(result.dataset.themeFamily, 'graphite');
  assert.equal(result.props.get('--app-ui-font-size'), '11px');
  assert.equal(result.props.get('--app-code-font-size'), '8px');
});

test('boot falls back to legacy when the new key is corrupt', () => {
  const result = runBoot({
    'hermit.prefs.v1': '{not json',
    'hermit.appearance.v1': JSON.stringify({
      themeFamily: 'clay',
      themeMode: 'dark',
      uiFontSize: 14,
      codeFontSize: 12,
    }),
  });
  assert.equal(result.dataset.theme, 'dark');
  assert.equal(result.dataset.themeFamily, 'clay');
});

test('boot uses canonical defaults and clamps out-of-range sizes', () => {
  const defaults = runBoot({});
  assert.equal(defaults.dataset.theme, 'light');
  assert.equal(defaults.dataset.themeMode, 'light');
  assert.equal(defaults.dataset.themeFamily, 'graphite');
  assert.equal(defaults.props.get('--app-ui-font-size'), `${DEFAULT_APPEARANCE.uiFontSize}px`);
  assert.equal(defaults.props.get('--app-code-font-size'), `${DEFAULT_APPEARANCE.codeFontSize}px`);

  // A boot value out of range must land on the same bound as
  // normalizeAppearance, not silently become the default. Comparing against
  // the protocol constants also catches the inline copy drifting when a limit
  // changes.
  const clamped = runBoot({
    'hermit.prefs.v1': JSON.stringify({
      version: 1,
      values: {
        appearance: {
          themeFamily: 'graphite',
          themeMode: 'light',
          uiFontSize: 0,
          codeFontSize: 999,
        },
      },
    }),
  });
  assert.equal(clamped.props.get('--app-ui-font-size'), `${APPEARANCE_LIMITS.uiFontSize.min}px`);
  assert.equal(clamped.props.get('--app-code-font-size'), `${APPEARANCE_LIMITS.codeFontSize.max}px`);
});

test('boot literals stay in sync with the device store and token sources', () => {
  // The inline script cannot import modules, so its keys and first-paint
  // colours are copies. Guard the copies here instead of migrating the boot
  // path to a build-time import.
  const store = readFileSync(new URL('../../web/src/prefs/store.ts', import.meta.url), 'utf8');
  const keys = [
    store.match(/export const DEVICE_PREFS_KEY = '([^']+)'/)?.[1],
    store.match(/const LEGACY_APPEARANCE_KEY = '([^']+)'/)?.[1],
    store.match(/const LEGACY_THEME_KEY = '([^']+)'/)?.[1],
  ];
  for (const key of keys) {
    assert.ok(key, 'device store declares every boot key');
    assert.ok(html.includes(`'${key}'`), `index.html boot script reads ${key}`);
  }

  const colors = JSON.parse(
    readFileSync(new URL('../../web/tokens/color.light.json', import.meta.url), 'utf8'),
  ) as Record<string, { $value: string }>;
  for (const token of ['preview-graphite-bg', 'preview-graphite-bg-dark', 'preview-clay-bg', 'preview-clay-bg-dark']) {
    assert.ok(html.includes(colors[token].$value), `index.html boot script mirrors ${token}`);
  }
});
