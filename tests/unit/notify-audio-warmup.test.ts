import assert from 'node:assert/strict';
import test from 'node:test';

/**
 * The completion chime used to build its AudioContext inside the first
 * pointerdown handler. On a slow WebView that setup is an ~85ms task in the
 * first scroll frame, so it now runs while the page is idle. Guard both ends:
 * module load must not create it (that would move the cost into the first
 * paint), and the first tap must reuse the warmed context instead of building
 * a second one.
 */
test('the audio context is warmed while idle and reused by the first tap', async () => {
  const listeners = new Map<string, () => void>();
  let idle: (() => void) | null = null;
  let constructed = 0;
  let resumes = 0;

  class FakeAudioContext {
    state: 'suspended' | 'running' = 'suspended';

    constructor() {
      constructed += 1;
    }

    resume(): Promise<void> {
      resumes += 1;
      this.state = 'running';
      return Promise.resolve();
    }
  }

  const fakeWindow = {
    AudioContext: FakeAudioContext,
    requestIdleCallback(callback: () => void): number {
      idle = callback;
      return 1;
    },
  };
  const fakeDocument = {
    addEventListener(type: string, listener: () => void) {
      listeners.set(type, listener);
    },
    removeEventListener(type: string) {
      listeners.delete(type);
    },
  };
  const globals = globalThis as Record<string, unknown>;
  globals.window = fakeWindow;
  globals.document = fakeDocument;

  await import('../../web/src/notify.ts');

  assert.equal(constructed, 0, 'module load must not create the context');
  assert.ok(listeners.has('pointerdown') && listeners.has('keydown'), 'gesture fallback stays registered');

  assert.ok(idle, 'idle warm-up was scheduled');
  (idle as () => void)();
  assert.equal(constructed, 1, 'the idle callback creates the context once');

  listeners.get('pointerdown')?.();
  assert.equal(constructed, 1, 'the first tap reuses the warmed context');
  assert.equal(resumes, 1, 'a suspended context is resumed on the gesture');
  assert.equal(listeners.has('pointerdown'), false, 'the gesture listeners are removed after unlocking');
});
