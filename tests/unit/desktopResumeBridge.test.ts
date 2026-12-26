import assert from 'node:assert/strict';
import test from 'node:test';

const dispatched: string[] = [];
let resumeListener: ((reason?: string) => void) | null = null;
let unsubscribed = 0;
const windowStub = {
  hermitDesktop: { platform: 'darwin', isPrimaryWindow: true } as {
    platform: string;
    isPrimaryWindow: boolean;
    onResume?: (listener: (reason?: string) => void) => () => void;
  },
  dispatchEvent(event: Event): boolean {
    dispatched.push(event.type);
    return true;
  },
  addEventListener(): void {},
  removeEventListener(): void {},
};
(globalThis as { window?: unknown }).window = windowStub;

const { desktopBridge, installDesktopResumeBridge } = await import('../../web/src/desktop.ts');

test('an older desktop shell without onResume degrades silently', () => {
  assert.ok(desktopBridge);
  const unsubscribe = installDesktopResumeBridge();
  assert.equal(typeof unsubscribe, 'function');
  unsubscribe();
  assert.deepEqual(dispatched, []);
});

test('a desktop shell wake-up is normalised onto hermit:resume', () => {
  const bridge = windowStub.hermitDesktop;
  bridge.onResume = (listener) => {
    resumeListener = listener;
    return () => {
      unsubscribed += 1;
    };
  };
  const unsubscribe = installDesktopResumeBridge();
  assert.equal(typeof resumeListener, 'function');
  resumeListener?.('power-resume');
  assert.deepEqual(dispatched, ['hermit:resume']);
  unsubscribe();
  assert.equal(unsubscribed, 1);
});
