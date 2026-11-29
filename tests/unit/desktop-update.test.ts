import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import {
  classifyUpdateError,
  compareVersions,
  isBusyPhase,
  isNewerVersion,
  isVisiblePhase,
  nextCheckDelayMs,
  normalizeProgress,
  type UpdatePresentation,
} from '../../desktop/electron/updatePolicy.ts';
import { createUpdateCoordinator, type UpdateAdapter } from '../../desktop/electron/updateCoordinator.ts';
import { releaseAssetBase } from '../../desktop/update-feed.mjs';

test('semver comparison is strict and release outranks a prerelease', () => {
  assert.equal(compareVersions('0.2.0', '0.1.0'), 1);
  assert.equal(compareVersions('0.1.0', '0.2.0'), -1);
  assert.equal(compareVersions('0.1.0', '0.1.0'), 0);
  assert.equal(compareVersions('0.2.0-beta.1', '0.2.0'), -1);
  assert.equal(compareVersions('0.2.0-beta.2', '0.2.0-beta.1'), 1);
  assert.equal(compareVersions('0.2.0-beta.10', '0.2.0-beta.2'), 1);
  assert.equal(compareVersions('1.0', '1.0.0'), null);
  assert.equal(compareVersions('nope', '1.0.0'), null);
});

test('a malformed or equal version never reads as newer', () => {
  assert.equal(isNewerVersion('0.2.0', '0.1.0'), true);
  assert.equal(isNewerVersion('0.1.0', '0.1.0'), false);
  assert.equal(isNewerVersion('0.0.9', '0.1.0'), false);
  assert.equal(isNewerVersion('garbage', '0.1.0'), false);
});

test('progress is clamped, rounded and never moves backwards', () => {
  assert.equal(normalizeProgress(undefined, 42.4), 42);
  assert.equal(normalizeProgress(42, 10), 42);
  assert.equal(normalizeProgress(42, 60), 60);
  assert.equal(normalizeProgress(42, 120), 100);
  assert.equal(normalizeProgress(42, -5), 42);
  assert.equal(normalizeProgress(42, Number.NaN), 42);
});

test('retry delay backs off to two hours with bounded jitter', () => {
  const middle = () => 0.5;
  assert.equal(nextCheckDelayMs(1, middle), 30 * 60_000);
  assert.equal(nextCheckDelayMs(2, middle), 60 * 60_000);
  assert.equal(nextCheckDelayMs(9, middle), 120 * 60_000);
  const low = nextCheckDelayMs(1, () => 0);
  const high = nextCheckDelayMs(1, () => 1);
  assert.ok(low < 30 * 60_000 && high > 30 * 60_000);
});

test('error classification prefers structured codes over operation fallbacks', () => {
  assert.equal(classifyUpdateError(Object.assign(new Error('x'), { code: 'ENOSPC' }), 'download'), 'disk_full');
  assert.equal(classifyUpdateError(new Error('EACCES: permission denied'), 'download'), 'permission');
  assert.equal(classifyUpdateError(new Error('ERR_CHECKSUM_MISMATCH'), 'download'), 'checksum');
  assert.equal(classifyUpdateError(new Error('ERR_UPDATER_CHANNEL_FILE_NOT_FOUND'), 'check'), 'manifest_invalid');
  assert.equal(classifyUpdateError(new Error('getaddrinfo ENOTFOUND github.com'), 'check'), 'offline');
  assert.equal(classifyUpdateError(new Error('something else'), 'download'), 'download_failed');
  assert.equal(classifyUpdateError(new Error('something else'), 'install'), 'install_failed');
  assert.equal(classifyUpdateError(new Error('something else'), 'check'), 'check_failed');
});

test('the rail hides idle/checking and blocks new checks while working', () => {
  assert.equal(isVisiblePhase('idle'), false);
  assert.equal(isVisiblePhase('checking'), false);
  assert.equal(isVisiblePhase('available'), true);
  assert.equal(isVisiblePhase('error'), true);
  assert.equal(isBusyPhase('checking'), true);
  assert.equal(isBusyPhase('downloading'), true);
  assert.equal(isBusyPhase('ready'), false);
});

type Harness = {
  adapter: UpdateAdapter;
  states: UpdatePresentation[];
  coordinator: ReturnType<typeof createUpdateCoordinator>;
  setCheck(value: { version: string } | null | Error): void;
  setDownloadFailure(error: Error | null): void;
  gateCheck(): () => void;
  gateInstall(): () => void;
  installResult: 'installed' | 'cancelled' | 'failed';
  checkCalls: number;
  installCalls: number;
};

function harness(t: TestContext, currentVersion = '0.1.0', options: { supported?: boolean } = {}): Harness {
  let checkValue: { version: string } | null | Error = null;
  let downloadFailure: Error | null = null;
  let checkGate: Promise<void> | null = null;
  let openCheck: (() => void) | null = null;
  let installGate: Promise<void> | null = null;
  let openInstall: (() => void) | null = null;
  const states: UpdatePresentation[] = [];
  const harnessState = {} as Harness;
  const adapter: UpdateAdapter = {
    async check() {
      harnessState.checkCalls += 1;
      if (checkGate) await checkGate;
      if (checkValue instanceof Error) throw checkValue;
      return checkValue;
    },
    async download(onProgress) {
      onProgress(40);
      onProgress(80);
      if (downloadFailure) throw downloadFailure;
    },
    install() {
      /* the coordinator does not call this; main owns install */
    },
  };
  const coordinator = createUpdateCoordinator({
    adapter,
    currentVersion,
    supported: options.supported ?? true,
    install: async () => {
      harnessState.installCalls += 1;
      if (installGate) await installGate;
      return harnessState.installResult;
    },
    broadcast: (state) => states.push(state),
    startupDelayMs: 24 * 60 * 60_000,
    verifyDelayMs: 0,
  });
  harnessState.adapter = adapter;
  harnessState.states = states;
  harnessState.coordinator = coordinator;
  harnessState.checkCalls = 0;
  harnessState.installCalls = 0;
  // A failed assertion must not leave the backoff timer holding the runner open.
  t.after(() => coordinator.dispose());
  harnessState.setCheck = (value) => {
    checkValue = value;
  };
  harnessState.setDownloadFailure = (error) => {
    downloadFailure = error;
  };
  harnessState.gateCheck = () => {
    checkGate = new Promise((resolve) => {
      openCheck = resolve;
    });
    return () => {
      checkGate = null;
      openCheck?.();
      openCheck = null;
    };
  };
  harnessState.gateInstall = () => {
    installGate = new Promise((resolve) => {
      openInstall = resolve;
    });
    return () => {
      installGate = null;
      openInstall?.();
      openInstall = null;
    };
  };
  harnessState.installResult = 'cancelled';
  return harnessState;
}

test('check → download → install runs through every phase in order', async (t) => {
  const testHarness = harness(t);
  testHarness.setCheck({ version: '0.2.0' });

  await testHarness.coordinator.check(true);
  assert.equal(testHarness.coordinator.state().phase, 'available');
  assert.equal(testHarness.coordinator.state().version, '0.2.0');

  await testHarness.coordinator.download();
  assert.equal(testHarness.coordinator.state().phase, 'ready');
  const phases = testHarness.states.map((state) => state.phase);
  assert.ok(phases.includes('downloading'));
  assert.ok(phases.includes('verifying'));
  assert.equal(testHarness.states.at(-2)?.percent, 100);
  assert.equal(testHarness.coordinator.state().percent, undefined);

  testHarness.installResult = 'cancelled';
  await testHarness.coordinator.install();
  assert.equal(testHarness.coordinator.state().phase, 'ready');
});

test('a check that finds nothing returns to idle and drops the old version', async (t) => {
  const testHarness = harness(t);
  testHarness.setCheck({ version: '0.2.0' });
  await testHarness.coordinator.check(true);
  testHarness.setCheck(null);
  await testHarness.coordinator.check(true);
  assert.equal(testHarness.coordinator.state().phase, 'idle');
  assert.equal(testHarness.coordinator.state().version, undefined);
});

test('an equal or older feed version is ignored', async (t) => {
  const testHarness = harness(t, '0.2.0');
  testHarness.setCheck({ version: '0.2.0' });
  await testHarness.coordinator.check(true);
  assert.equal(testHarness.coordinator.state().phase, 'idle');
  testHarness.setCheck({ version: '0.1.0' });
  await testHarness.coordinator.check(true);
  assert.equal(testHarness.coordinator.state().phase, 'idle');
});

test('a background check failure stays silent but a manual one is visible', async (t) => {
  const auto = harness(t);
  auto.setCheck(new Error('getaddrinfo ENOTFOUND github.com'));
  await auto.coordinator.check(false);
  assert.equal(auto.coordinator.state().phase, 'idle');
  const manual = harness(t);
  manual.setCheck(new Error('getaddrinfo ENOTFOUND github.com'));
  await manual.coordinator.check(true);
  assert.equal(manual.coordinator.state().phase, 'error');
  assert.equal(manual.coordinator.state().error, 'offline');
  assert.equal(manual.coordinator.state().failedOperation, 'check');
});

test('a download failure keeps the version and retries from error', async (t) => {
  const testHarness = harness(t);
  testHarness.setCheck({ version: '0.2.0' });
  await testHarness.coordinator.check(true);
  testHarness.setDownloadFailure(new Error('socket hang up'));
  await testHarness.coordinator.download();
  assert.equal(testHarness.coordinator.state().phase, 'error');
  assert.equal(testHarness.coordinator.state().failedOperation, 'download');
  assert.equal(testHarness.coordinator.state().version, '0.2.0');

  testHarness.setDownloadFailure(null);
  await testHarness.coordinator.download();
  assert.equal(testHarness.coordinator.state().phase, 'ready');
});

test('install only starts from ready and reports a main-process failure', async (t) => {
  const testHarness = harness(t);
  testHarness.setCheck({ version: '0.2.0' });
  await testHarness.coordinator.check(true);
  await testHarness.coordinator.download();

  testHarness.installResult = 'failed';
  await testHarness.coordinator.install();
  assert.equal(testHarness.coordinator.state().phase, 'error');
  assert.equal(testHarness.coordinator.state().error, 'install_failed');
  assert.equal(testHarness.coordinator.state().failedOperation, 'install');
});

test('an unsupported build never checks or shows an entry', async (t) => {
  const testHarness = harness(t, '0.1.0', { supported: false });
  testHarness.setCheck({ version: '0.2.0' });
  await testHarness.coordinator.check(true);
  assert.equal(testHarness.coordinator.state().phase, 'idle');
  assert.equal(testHarness.coordinator.state().supported, false);
});

test('a manual check can replace an available offer while a background poll cannot', async (t) => {
  const testHarness = harness(t);
  testHarness.setCheck({ version: '0.2.0' });
  await testHarness.coordinator.check(true);
  testHarness.setCheck({ version: '0.3.0' });
  await testHarness.coordinator.check(false);
  assert.equal(testHarness.coordinator.state().version, '0.2.0');
  await testHarness.coordinator.check(true);
  assert.equal(testHarness.coordinator.state().version, '0.3.0');
});

test('a manual check that joins a failing background check still reports the failure', async (t) => {
  const testHarness = harness(t);
  const release = testHarness.gateCheck();
  testHarness.setCheck(new Error('getaddrinfo ENOTFOUND github.com'));

  const background = testHarness.coordinator.check(false);
  const manual = testHarness.coordinator.check(true);
  release();
  await Promise.all([background, manual]);

  assert.equal(testHarness.checkCalls, 1);
  assert.equal(testHarness.coordinator.state().phase, 'error');
  assert.equal(testHarness.coordinator.state().error, 'offline');
  assert.equal(testHarness.coordinator.state().failedOperation, 'check');
});

test('a failed install can be retried without downloading again', async (t) => {
  const testHarness = harness(t);
  testHarness.setCheck({ version: '0.2.0' });
  await testHarness.coordinator.check(true);
  await testHarness.coordinator.download();

  testHarness.installResult = 'failed';
  await testHarness.coordinator.install();
  assert.equal(testHarness.coordinator.state().phase, 'error');

  testHarness.installResult = 'cancelled';
  await testHarness.coordinator.install();
  assert.equal(testHarness.installCalls, 2);
  assert.equal(testHarness.coordinator.state().phase, 'ready');
});

test('an asynchronous Squirrel failure is classified and clears installing', async (t) => {
  const testHarness = harness(t);
  testHarness.setCheck({ version: '0.2.0' });
  await testHarness.coordinator.check(true);
  await testHarness.coordinator.download();

  testHarness.installResult = 'installed';
  const release = testHarness.gateInstall();
  const installing = testHarness.coordinator.install();
  assert.equal(testHarness.coordinator.state().phase, 'installing');

  testHarness.coordinator.reportError(Object.assign(new Error('x'), { code: 'EACCES' }));
  assert.equal(testHarness.coordinator.state().phase, 'error');
  assert.equal(testHarness.coordinator.state().error, 'permission');
  assert.equal(testHarness.coordinator.state().failedOperation, 'install');

  release();
  await installing;
  assert.equal(testHarness.coordinator.state().phase, 'error');
});

test('startup throttles activity checks instead of racing the delayed first check', (t) => {
  const testHarness = harness(t);
  testHarness.coordinator.start();
  testHarness.coordinator.noteActivity();
  assert.equal(testHarness.checkCalls, 0);
});

test('a versioned asset URL makes electron-updater resolve the old blockmap', () => {
  // Same derivation as Provider.getBlockMapFiles: swap the version in the
  // pathname. A filename relative to latest/download cannot express the old tag.
  const next = new URL('Hermit-0.2.0-arm64-mac.zip', releaseAssetBase('0.2.0'));
  const oldPath = next.pathname.replaceAll('0.2.0', '0.1.0');
  const oldBlockmap = new URL(`${oldPath}.blockmap`, next);
  assert.equal(
    oldBlockmap.href,
    'https://github.com/nfreeness/hermit/releases/download/v0.1.0/Hermit-0.1.0-arm64-mac.zip.blockmap',
  );
});
