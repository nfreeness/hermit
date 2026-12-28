import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  SERVER_ORIGIN_ARG,
  normalizePreloadOrigin,
  parsePreloadArgs,
  preloadArgumentsFor,
} from '../../desktop/electron/preloadArgs.ts';
import { servingModeFor } from '../../desktop/electron/uiHost.ts';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

test('local-UI windows receive the normalized APP_ORIGIN as a preload argument', () => {
  const args = preloadArgumentsFor({
    primary: true,
    serving: { mode: 'local' },
    appOrigin: 'http://127.0.0.1:8787/',
  });
  assert.deepEqual(args, ['--hermit-primary', `${SERVER_ORIGIN_ARG}http://127.0.0.1:8787`]);
  assert.deepEqual(parsePreloadArgs(args), {
    primary: true,
    serverOrigin: 'http://127.0.0.1:8787',
  });

  const secondary = preloadArgumentsFor({
    primary: false,
    serving: { mode: 'local' },
    appOrigin: 'http://127.0.0.1:8787',
  });
  assert.deepEqual(secondary, [`${SERVER_ORIGIN_ARG}http://127.0.0.1:8787`]);
  assert.deepEqual(parsePreloadArgs(secondary), {
    primary: false,
    serverOrigin: 'http://127.0.0.1:8787',
  });
});

test('Vite dev windows never receive a server origin argument', () => {
  for (const primary of [true, false]) {
    const args = preloadArgumentsFor({
      primary,
      serving: { mode: 'vite' },
      appOrigin: 'http://127.0.0.1:8787',
    });
    assert.deepEqual(args, primary ? ['--hermit-primary'] : []);
    const parsed = parsePreloadArgs(args);
    assert.equal(parsed.primary, primary);
    assert.equal(Object.hasOwn(parsed, 'serverOrigin'), false);
  }
});

test('only local serving mode injects, including packaged apps that ignore HERMIT_DESKTOP_URL', () => {
  const cases = [
    {
      packaged: false,
      env: { HERMIT_DESKTOP_URL: 'http://localhost:5173' },
      injects: false,
    },
    {
      packaged: false,
      env: { HERMIT_DESKTOP_URL: '  ' },
      injects: true,
    },
    {
      packaged: false,
      env: {},
      injects: true,
    },
    {
      packaged: true,
      env: { HERMIT_DESKTOP_URL: 'http://localhost:5173' },
      injects: true,
    },
  ];
  for (const entry of cases) {
    const serving = servingModeFor({ packaged: entry.packaged, env: entry.env });
    const args = preloadArgumentsFor({
      primary: true,
      serving,
      appOrigin: 'http://127.0.0.1:8787',
    });
    const parsed = parsePreloadArgs(args);
    assert.equal(
      Object.hasOwn(parsed, 'serverOrigin'),
      entry.injects,
      `${JSON.stringify(entry)} -> ${JSON.stringify(serving)}`,
    );
    if (entry.injects) assert.equal(parsed.serverOrigin, 'http://127.0.0.1:8787');
  }
});

test('parsePreloadArgs tolerates missing, malformed and legacy arguments', () => {
  assert.deepEqual(parsePreloadArgs([]), { primary: false });
  assert.deepEqual(parsePreloadArgs(['--other-flag']), { primary: false });
  assert.deepEqual(parsePreloadArgs(['--hermit-primary']), { primary: true });
  for (const value of [
    '',
    'not-a-url',
    'http://127.0.0.1:8787/path',
    'http://user@127.0.0.1:8787',
    'ws://127.0.0.1:8787',
    'http://127.0.0.1:8787/?x=1',
  ]) {
    const parsed = parsePreloadArgs([`${SERVER_ORIGIN_ARG}${value}`]);
    assert.equal(Object.hasOwn(parsed, 'serverOrigin'), false, value);
  }
  assert.deepEqual(parsePreloadArgs([`${SERVER_ORIGIN_ARG}http://127.0.0.1:8787/`]), {
    primary: false,
    serverOrigin: 'http://127.0.0.1:8787',
  });
});

test('preload origin normalization rejects non-origin values', () => {
  assert.equal(normalizePreloadOrigin('https://server.example:8443/'), 'https://server.example:8443');
  assert.equal(normalizePreloadOrigin('http://127.0.0.1:8787'), 'http://127.0.0.1:8787');
  for (const invalid of [null, undefined, 7, '', '  ', 'file:///tmp', 'http://x/path', 'http://x?y=1', 'http://x\\y']) {
    assert.equal(normalizePreloadOrigin(invalid), null, JSON.stringify(invalid));
  }
});

test('dev script, Vite proxy and preload wiring all agree on the Vite-dev contract', () => {
  const packageJson = JSON.parse(fs.readFileSync(`${repoRoot}desktop/package.json`, 'utf8')) as {
    scripts: Record<string, string>;
  };
  assert.match(packageJson.scripts.dev ?? '', /HERMIT_DESKTOP_URL=\$\{HERMIT_DESKTOP_URL:-http:\/\/localhost:5173\}/);

  const devServer = fs.readFileSync(`${repoRoot}scripts/dev-server.mjs`, 'utf8');
  assert.match(devServer, /HERMIT_DESKTOP_URL:\s*`http:\/\/localhost:\$\{WEB_PORT\}`/);

  const viteConfig = fs.readFileSync(`${repoRoot}web/vite.config.ts`, 'utf8');
  assert.match(viteConfig, /'\/api':\s*\{\s*target:\s*`http:\/\/\$\{api\}`/);
  assert.match(viteConfig, /'\/ws\/term':\s*\{\s*target:\s*`ws:\/\/\$\{api\}`/);
  assert.match(viteConfig, /'\/ws':\s*\{\s*target:\s*`ws:\/\/\$\{api\}`/);

  const main = fs.readFileSync(`${repoRoot}desktop/electron/main.ts`, 'utf8');
  assert.ok(
    main.includes('additionalArguments: preloadArgumentsFor({ primary, serving: servingMode, appOrigin: APP_ORIGIN })'),
  );
  const preload = fs.readFileSync(`${repoRoot}desktop/electron/preload.ts`, 'utf8');
  assert.ok(preload.includes('const preloadArgs = parsePreloadArgs(process.argv);'));
  assert.ok(preload.includes('...(preloadArgs.serverOrigin ? { serverOrigin: preloadArgs.serverOrigin } : {})'));
  assert.ok(preload.includes('isPrimaryWindow: preloadArgs.primary'));
});
