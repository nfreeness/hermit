import assert from 'node:assert/strict';
import test from 'node:test';

import { chooseToken, isNativeShell, loadNativeToken, waitForMobileBridge } from '../../web/src/mobile.ts';

const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');

function setUserAgent(userAgent: string): void {
  Object.defineProperty(globalThis, 'navigator', {
    value: { userAgent },
    configurable: true,
  });
}

function setWindow(value: unknown): void {
  if (value === undefined) {
    Reflect.deleteProperty(globalThis, 'window');
    return;
  }
  Object.defineProperty(globalThis, 'window', { value, configurable: true });
}

test.after(() => {
  if (navigatorDescriptor) Object.defineProperty(globalThis, 'navigator', navigatorDescriptor);
  else Reflect.deleteProperty(globalThis, 'navigator');
  if (windowDescriptor) Object.defineProperty(globalThis, 'window', windowDescriptor);
  else Reflect.deleteProperty(globalThis, 'window');
});

test('a URL token wins over the native copy', () => {
  assert.equal(chooseToken('fresh', 'stale'), 'fresh');
  assert.equal(chooseToken(null, 'stored'), 'stored');
  assert.equal(chooseToken('', 'stored'), 'stored');
  assert.equal(chooseToken(null, null), null);
});

test('only the shell UA counts as native', () => {
  setUserAgent('Mozilla/5.0 HermitApp/0.1.1');
  assert.equal(isNativeShell(), true);
  setUserAgent('Mozilla/5.0 HermitApp');
  assert.equal(isNativeShell(), false);
  setUserAgent('Mozilla/5.0 Electron/33');
  assert.equal(isNativeShell(), false);
});

test('an existing bridge resolves without waiting', async () => {
  const bridge = { bridgeVersion: 1 };
  setWindow({ hermitMobile: bridge, setTimeout });
  assert.equal(await waitForMobileBridge(50), bridge);
});

test('a late bridge is picked up within the timeout', async () => {
  const host: { hermitMobile?: unknown; setTimeout: typeof setTimeout } = { setTimeout };
  setWindow(host);
  setTimeout(() => {
    host.hermitMobile = { bridgeVersion: 2 };
  }, 30);
  const bridge = await waitForMobileBridge(1000);
  assert.equal((bridge as { bridgeVersion?: number } | null)?.bridgeVersion, 2);
});

test('no bridge resolves to null instead of hanging', async () => {
  setWindow({ setTimeout });
  assert.equal(await waitForMobileBridge(30), null);
});

test('the token call reuses the bridge it was given', async () => {
  let calls = 0;
  const bridge = {
    bridgeVersion: 1,
    platform: 'android',
    appVersion: '0.1.1',
    loadToken: async (origin: string) => {
      calls += 1;
      return origin === 'https://example.com' ? 'token' : null;
    },
  };
  setWindow({ hermitMobile: { bridgeVersion: 99 }, setTimeout });
  const token = await loadNativeToken('https://example.com', bridge as never);
  assert.equal(token, 'token');
  assert.equal(calls, 1);
});
