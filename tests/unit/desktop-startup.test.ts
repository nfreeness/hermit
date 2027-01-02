import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  STARTUP_CACHE_VERSION,
  parseStartupCache,
  readStartupCache,
  sanitizeAppearance,
  serializeStartupCache,
  skeletonDataUrl,
  skeletonHtml,
  windowLoadOnCreate,
  writeStartupCache,
  type StartupCache,
} from '../../desktop/electron/startupCache.ts';
import { STARTUP_LOGO_DARK, STARTUP_LOGO_LIGHT } from '../../desktop/electron/startupLogos.ts';

const appearance = { mode: 'dark', family: 'graphite', resolved: 'dark' } as const;
const themedAppearance = {
  mode: 'light',
  family: 'tokyo-night',
  resolved: 'light',
  surface: '#1a1b26',
  tone: 'dark',
} as const;

test('valid startup cache round-trips appearance only', () => {
  const cache: StartupCache = { version: STARTUP_CACHE_VERSION, appearance: themedAppearance };
  assert.deepEqual(parseStartupCache(JSON.parse(serializeStartupCache(cache))), cache);
});

test('invalid or partial surface hints are dropped instead of failing the cache', () => {
  assert.deepEqual(sanitizeAppearance({ ...appearance, surface: 'red', tone: 'dark' }), appearance);
  assert.deepEqual(sanitizeAppearance({ ...appearance, surface: '#1a1b26', tone: 'dim' }), appearance);
  assert.deepEqual(sanitizeAppearance({ ...appearance, surface: '#1a1b26' }), appearance);
  assert.deepEqual(sanitizeAppearance(themedAppearance), themedAppearance);
});

test('serialize drops tokens, URLs and unknown fields', () => {
  const raw = {
    version: STARTUP_CACHE_VERSION,
    appearance: { ...appearance, token: 'secret-token', url: 'http://127.0.0.1/?token=secret' },
    token: 'secret-token',
    session: 'private',
  };
  const text = serializeStartupCache(raw as never);
  assert.equal(text.includes('secret'), false);
  assert.equal(text.includes('http'), false);
  assert.equal(text.includes('token'), false);
  assert.deepEqual(JSON.parse(text), { version: STARTUP_CACHE_VERSION, appearance });
});

test('malformed, missing or unknown-version cache is rejected', () => {
  assert.equal(parseStartupCache(null), null);
  assert.equal(parseStartupCache([]), null);
  assert.equal(parseStartupCache({ version: 99, appearance }), null);
  assert.equal(parseStartupCache({ version: STARTUP_CACHE_VERSION }), null);
  assert.equal(
    parseStartupCache({ version: STARTUP_CACHE_VERSION, appearance: { ...appearance, mode: 'neon' } }),
    null,
  );
  assert.equal(
    parseStartupCache({ version: STARTUP_CACHE_VERSION, appearance: { ...appearance, resolved: 'auto' } }),
    null,
  );
  assert.equal(
    parseStartupCache({ version: STARTUP_CACHE_VERSION, appearance: { ...appearance, family: '../x' } }),
    null,
  );
  assert.equal(sanitizeAppearance({ mode: 'light', family: 'x'.repeat(33), resolved: 'light' }), null);
});

test('missing, corrupt or oversized cache file reads as a first run', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermit-startup-cache-'));
  try {
    const file = path.join(dir, 'startup-cache.json');
    assert.equal(readStartupCache(file), null);
    fs.writeFileSync(file, '{broken');
    assert.equal(readStartupCache(file), null);
    fs.writeFileSync(file, 'x'.repeat(5000));
    assert.equal(readStartupCache(file), null);
    writeStartupCache(file, { version: STARTUP_CACHE_VERSION, appearance });
    assert.deepEqual(readStartupCache(file), { version: STARTUP_CACHE_VERSION, appearance });
    fs.rmSync(file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('skeleton is script-free, network-free and theme-aware', () => {
  const dark = skeletonHtml({ version: STARTUP_CACHE_VERSION, appearance });
  const light = skeletonHtml(null);
  assert.match(dark, /data-theme="dark"/);
  assert.match(dark, /background:#141414/);
  assert.match(light, /data-theme="light"/);
  assert.match(light, /background:#f5f5f4/);
  for (const html of [dark, light]) {
    assert.equal(html.includes('<script'), false);
    assert.equal(html.includes('http://'), false);
    assert.equal(html.includes('https://'), false);
    assert.equal(html.includes('token'), false);
    assert.match(html, /Content-Security-Policy/);
    assert.match(html, /default-src 'none'/);
  }
  assert.match(skeletonDataUrl(null), /^data:text\/html;charset=utf-8,/);
});

test('skeleton matches the actual surface and logo tone instead of the mode', () => {
  const darkOnlyInLightMode = skeletonHtml({ version: STARTUP_CACHE_VERSION, appearance: themedAppearance });
  assert.match(darkOnlyInLightMode, /data-theme="dark"/);
  assert.match(darkOnlyInLightMode, /background:#1a1b26/);
  assert.ok(darkOnlyInLightMode.includes(STARTUP_LOGO_DARK));

  const lightOnlyInDarkMode = skeletonHtml({
    version: STARTUP_CACHE_VERSION,
    appearance: {
      mode: 'dark',
      family: 'proof',
      resolved: 'dark',
      surface: '#f5f3ed',
      tone: 'light',
    },
  });
  assert.match(lightOnlyInDarkMode, /data-theme="light"/);
  assert.match(lightOnlyInDarkMode, /background:#f5f3ed/);
  assert.ok(lightOnlyInDarkMode.includes(STARTUP_LOGO_LIGHT));
});

test('skeleton logo matches the shipped product mark', () => {
  const decode = (dataUrl: string) => Buffer.from(dataUrl.split(',')[1], 'base64');
  assert.deepEqual(
    decode(STARTUP_LOGO_LIGHT),
    fs.readFileSync(new URL('../../web/public/logo-mark.png', import.meta.url)),
  );
  assert.deepEqual(
    decode(STARTUP_LOGO_DARK),
    fs.readFileSync(new URL('../../web/public/logo-mark-dark.png', import.meta.url)),
  );
  const dark = skeletonHtml({ version: STARTUP_CACHE_VERSION, appearance });
  const light = skeletonHtml(null);
  assert.ok(dark.includes(STARTUP_LOGO_DARK));
  assert.ok(light.includes(STARTUP_LOGO_LIGHT));
  for (const html of [dark, light]) {
    assert.match(html, /<img class="logo" src="data:image\/png;base64,/);
    assert.equal(html.includes('class="card"'), false);
    assert.equal(html.includes('class="line"'), false);
  }
});

test('hidden first window defers loading while a visible one gets the skeleton', () => {
  assert.equal(windowLoadOnCreate({ serverReady: false, showOnStart: true }), 'skeleton');
  assert.equal(windowLoadOnCreate({ serverReady: false, showOnStart: false }), 'defer');
  assert.equal(windowLoadOnCreate({ serverReady: true, showOnStart: false }), 'load');
  assert.equal(windowLoadOnCreate({ serverReady: true, showOnStart: true }), 'load');
});
