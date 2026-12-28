import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createUiRequestHandler, type UiBundle } from '../../desktop/electron/uiHost.ts';
import { ApiError, api } from '../../web/src/api.ts';
import { resetServerBaseForTests, setServerBaseForTests } from '../../web/src/serverBase.ts';

const scope = globalThis as typeof globalThis & {
  __linguiTestTranslate?: (message: string) => string;
};
const previousHook = scope.__linguiTestTranslate;
const previousFetch = globalThis.fetch;
const APP_ORIGIN = 'http://127.0.0.1:8787';

const BUNDLE: UiBundle = {
  dir: '/',
  realDir: '/',
  indexHtml: '',
  shellCsp: "default-src 'self'",
  plainCsp: "default-src 'self'",
};

function unescapePo(value: string): string {
  return value.replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
}

/** The rendered text for each catalog entry, as the compiled UI would show it. */
function readCatalog(locale: 'zh-CN' | 'en' | 'zh-TW'): Map<string, string> {
  const text = readFileSync(new URL(`../../web/src/locales/${locale}.po`, import.meta.url), 'utf8');
  const catalog = new Map<string, string>();
  let msgid: string | null = null;
  for (const line of text.split('\n')) {
    const id = /^msgid "(.*)"$/.exec(line);
    if (id) {
      msgid = unescapePo(id[1]);
      continue;
    }
    const str = /^msgstr "(.*)"$/.exec(line);
    if (str && msgid !== null) {
      catalog.set(msgid, unescapePo(str[1]));
      msgid = null;
    }
  }
  return catalog;
}

const EXPECTED: Record<'zh-CN' | 'en' | 'zh-TW', string> = {
  'zh-CN': '无法连接 Hermit 服务，请稍后重试',
  en: "Can't reach the Hermit service. Try again shortly.",
  'zh-TW': '無法連線 Hermit 服務，請稍後再試',
};

/** The real same-origin proxy response for a request to a dead local server. */
function proxyFailureHandler() {
  return createUiRequestHandler({
    bundle: BUNDLE,
    appOrigin: APP_ORIGIN,
    fetch: async () => {
      throw new Error('net::ERR_CONNECTION_REFUSED');
    },
    log: () => {},
  });
}

test.after(() => {
  resetServerBaseForTests();
  globalThis.fetch = previousFetch;
  if (previousHook === undefined) delete scope.__linguiTestTranslate;
  else scope.__linguiTestTranslate = previousHook;
});

test('desktop proxy 502 arrives at the UI with a stable code, never an English sentence', async () => {
  const handler = proxyFailureHandler();
  const response = await handler(new Request(`${APP_ORIGIN}/api/meta`));
  assert.equal(response.status, 502);
  const body = (await response.json()) as { error?: unknown; code?: unknown };
  assert.equal(body.code, 'server_unreachable');
  assert.equal(body.error, EXPECTED['zh-CN']);
  assert.ok(!JSON.stringify(body).toLowerCase().includes('server unreachable'));
});

test('parseError localizes the proxy 502 in zh-CN, en and zh-TW', async () => {
  setServerBaseForTests(APP_ORIGIN);
  const handler = proxyFailureHandler();
  globalThis.fetch = (async () => handler(new Request(`${APP_ORIGIN}/api/meta`))) as typeof fetch;

  for (const locale of ['zh-CN', 'en', 'zh-TW'] as const) {
    const catalog = readCatalog(locale);
    scope.__linguiTestTranslate = (message) => catalog.get(message) ?? message;
    await assert.rejects(api.meta(), (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 502);
      assert.equal(error.body?.code, 'server_unreachable');
      assert.equal(error.message, EXPECTED[locale]);
      assert.ok(!error.message.toLowerCase().includes('server unreachable'), locale);
      return true;
    });
  }
});
