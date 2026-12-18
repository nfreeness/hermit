import assert from 'node:assert/strict';
import test from 'node:test';
import { detectLocale } from '../../web/src/i18n/core.ts';

type GlobalWithBrowser = { window?: unknown; navigator?: unknown };

const globals = globalThis as unknown as GlobalWithBrowser;

function detect(languages: string[]): string {
  const priorWindow = Object.getOwnPropertyDescriptor(globals, 'window');
  const priorNavigator = Object.getOwnPropertyDescriptor(globals, 'navigator');
  Object.defineProperty(globals, 'window', { value: {}, configurable: true, writable: true });
  Object.defineProperty(globals, 'navigator', {
    value: { languages, language: languages[0] ?? '' },
    configurable: true,
  });
  try {
    return detectLocale();
  } finally {
    if (priorWindow) Object.defineProperty(globals, 'window', priorWindow);
    else delete globals.window;
    if (priorNavigator) Object.defineProperty(globals, 'navigator', priorNavigator);
    else delete globals.navigator;
  }
}

test('detects Simplified and Traditional Chinese', () => {
  assert.equal(detect(['zh-CN']), 'zh-CN');
  assert.equal(detect(['zh-Hans-CN']), 'zh-CN');
  assert.equal(detect(['zh-Hans-TW']), 'zh-CN');
  assert.equal(detect(['zh-Hans-HK']), 'zh-CN');
  assert.equal(detect(['zh']), 'zh-CN');
  assert.equal(detect(['zh-TW']), 'zh-TW');
  assert.equal(detect(['zh-Hant']), 'zh-TW');
  assert.equal(detect(['zh-HK']), 'zh-TW');
  assert.equal(detect(['zh-Hant-CN']), 'zh-TW');
});

test('every other language falls back to English', () => {
  assert.equal(detect(['en-US']), 'en');
  assert.equal(detect(['ja-JP']), 'en');
  assert.equal(detect(['ko-KR']), 'en');
  assert.equal(detect(['fr-FR']), 'en');
  assert.equal(detect(['ja-JP', 'zh-CN']), 'en', 'the first preference decides');
  assert.equal(detect([]), 'en');
});
