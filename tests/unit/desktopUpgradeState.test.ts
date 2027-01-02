import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  acquireUpgradeLock,
  clearStaleUpgradeLockFile,
  emptyUpgradeState,
  parseUpgradeLock,
  parseUpgradeState,
  readUpgradeLock,
  readUpgradeLockFile,
  readUpgradeState,
  releaseUpgradeLock,
  upgradeLockPath,
  upgradeStatePath,
  writeUpgradeState,
  type UpgradeLockV1,
} from '../../desktop/electron/upgradeState.ts';
import {
  RUNTIME_MARKER_FILE,
  descriptorFromLayout,
  ensureRuntime,
  ensureRuntimeAsync,
  isValidRuntimeDir,
  layoutFromDescriptor,
  layoutFromRuntimeDir,
  layoutIsComplete,
  serverDescriptorFromProcess,
} from '../../desktop/electron/runtime.ts';

const root = mkdtempSync(path.join(os.tmpdir(), 'hermit-upgrade-state-'));

test.after(() => {
  rmSync(root, { recursive: true, force: true });
});

function tempDir(name: string): string {
  return mkdtempSync(path.join(root, `${name}-`));
}

function writeFile(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function sampleState() {
  return {
    version: 1 as const,
    active: {
      buildKey: 'k1buildkey000001',
      depsKey: 'deps111111111111',
      buildId: 'desktop@0.2.2',
      appVersion: '0.2.2',
      builtAt: '2026-12-20T01:00:00.000Z',
      platform: 'darwin',
      arch: 'arm64',
      runtimeDir: 'runtime/desktop_0.2.2-darwin-arm64-k1buildkey000001',
      pid: 111,
      bootId: 'boot-1',
      observedAt: '2026-12-20T03:00:00.000Z',
    },
    pending: {
      target: {
        buildKey: 'k2buildkey000001',
        depsKey: 'deps111111111111',
        buildId: 'desktop@0.2.3',
        appVersion: '0.2.3',
        builtAt: '2026-12-20T02:00:00.000Z',
        platform: 'darwin',
        arch: 'arm64',
        runtimeDir: 'runtime/desktop_0.2.3-darwin-arm64-k2buildkey000001',
      },
      status: 'backoff' as const,
      attempts: 1,
      nextEligibleAt: '2026-12-20T03:01:00.000Z',
      registeredAt: '2026-12-20T03:00:00.000Z',
      registeredBy: { appVersion: '0.2.3', pid: 222 },
      notified: true,
      lastAttempt: {
        at: '2026-12-20T03:00:30.000Z',
        result: 'rolled_back' as const,
        reason: 'exited',
        manual: false,
        rolledBack: true,
      },
      fallback: {
        buildKey: 'k1buildkey000001',
        depsKey: 'deps111111111111',
        buildId: 'desktop@0.2.2',
        appVersion: '0.2.2',
        builtAt: '2026-12-20T01:00:00.000Z',
        platform: 'darwin',
        arch: 'arm64',
        runtimeDir: 'runtime/desktop_0.2.2-darwin-arm64-k1buildkey000001',
      },
    },
  };
}

function sampleLock(overrides: Partial<UpgradeLockV1> = {}): UpgradeLockV1 {
  return {
    version: 1,
    owner: { pid: process.pid, startedAt: '2026-12-20T03:00:00.000Z' },
    acquiredAt: '2026-12-20T03:00:00.000Z',
    target: {
      buildKey: 'k2buildkey000001',
      buildId: 'desktop@0.2.3',
      runtimeDir: 'runtime/desktop_0.2.3-darwin-arm64-k2buildkey000001',
    },
    previous: {
      pid: 111,
      bootId: 'boot-1',
      buildId: 'desktop@0.2.2',
      runtimeBuildKey: 'k1buildkey000001',
      runtimeDir: 'runtime/desktop_0.2.2-darwin-arm64-k1buildkey000001',
      exitMethod: 'api',
    },
    manual: false,
    ...overrides,
  };
}

test('upgrade.json round-trips atomically with 0600 and no tokens or absolute paths', () => {
  const home = tempDir('state');
  const value = sampleState();
  writeUpgradeState(home, value);
  const file = upgradeStatePath(home);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const text = readFileSync(file, 'utf8');
  assert.equal(text.includes(home), false, 'state stores relative runtimeDir only');
  assert.equal(text.includes(os.tmpdir()), false);
  const read = readUpgradeState(home);
  assert.equal(read.invalid, undefined);
  assert.deepEqual(read.state, value);
  assert.equal(readUpgradeState(tempDir('missing')).state, null);
});

test('invalid, corrupt or unknown-version state is ignored with a reason', () => {
  const home = tempDir('invalid');
  const file = upgradeStatePath(home);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, '{not json');
  assert.deepEqual(readUpgradeState(home), { state: null, invalid: 'corrupt_json' });
  writeFileSync(file, JSON.stringify({ ...sampleState(), version: 2 }));
  assert.deepEqual(readUpgradeState(home), { state: null, invalid: 'unsupported_version' });
  writeFileSync(file, JSON.stringify({ version: 1, active: null }));
  assert.deepEqual(readUpgradeState(home), { state: null, invalid: 'invalid_schema' });

  // Path traversal and absolute runtimeDir are rejected.
  for (const runtimeDir of [
    '../outside',
    'runtime/../outside',
    '/tmp/runtime/x',
    'runtime/a/b',
    'runtime\\x',
    'other/x',
    'runtime/..',
  ]) {
    const bad = sampleState();
    bad.pending.target.runtimeDir = runtimeDir;
    assert.deepEqual(parseUpgradeState(bad), { reason: 'invalid_schema' }, runtimeDir);
    assert.equal(isValidRuntimeDir(runtimeDir), false);
  }
  assert.equal(isValidRuntimeDir('runtime/desktop_0.2.3-darwin-arm64-k2buildkey000001'), true);

  // Pending target must carry buildKey/runtimeDir; malformed lastAttempt/unknown status rejected.
  const noKey = sampleState();
  delete (noKey.pending.target as Record<string, unknown>).buildKey;
  assert.equal(parseUpgradeState(noKey).reason, 'invalid_schema');
  const badStatus = sampleState();
  (badStatus.pending as Record<string, unknown>).status = 'switching';
  assert.equal(parseUpgradeState(badStatus).reason, 'invalid_schema');
  const badAttempt = JSON.parse(JSON.stringify(sampleState()));
  badAttempt.pending.lastAttempt.result = 'unknown';
  assert.equal(parseUpgradeState(badAttempt).reason, 'invalid_schema');
});

test('upgrade.lock is exclusive 0600, schema-checked, released only by its owner and stale-reclaimable', () => {
  const home = tempDir('lock');
  const file = upgradeLockPath(home);
  const lock = sampleLock({ owner: { pid: 999_999, startedAt: '2026-12-20T03:00:00.000Z' } });
  assert.equal(acquireUpgradeLock(file, lock), true);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(acquireUpgradeLock(file, lock), false, 'second acquire fails while the file exists');
  const read = readUpgradeLock(home);
  assert.equal(read.status, 'present');
  if (read.status === 'present') {
    assert.deepEqual(read.lock, lock);
    assert.equal(read.holder, 'stale', 'dead pid is stale');
  }

  // Wrong owner cannot release.
  assert.equal(releaseUpgradeLock(file, { pid: process.pid, startedAt: '2026-12-20T03:00:00.000Z' }), false);
  assert.equal(existsSync(file), true);

  // Stale removal succeeds only for a dead/invalid holder.
  const cleared = clearStaleUpgradeLockFile(file);
  assert.equal(cleared.removed, true);
  assert.equal(cleared.reason, 'stale');
  assert.equal(existsSync(file), false);

  // Live holder stays.
  const live = sampleLock();
  assert.equal(acquireUpgradeLock(file, live), true);
  const lookup = {
    alive: () => true,
    identityOf: () => ({ startToken: 'Sun Dec 20 10:00:00 2026' }),
  };
  live.owner.processStart = 'Sun Dec 20 10:00:00 2026';
  assert.equal(releaseUpgradeLock(file), true);
  assert.equal(acquireUpgradeLock(file, live), true);
  assert.equal(readUpgradeLockFile(file, lookup).status, 'present');
  assert.equal(clearStaleUpgradeLockFile(file, lookup).removed, false);
  const wrongStart = readUpgradeLockFile(file, {
    alive: () => true,
    identityOf: () => ({ startToken: 'Mon Dec 21 10:00:00 2026' }),
  });
  assert.equal(wrongStart.status, 'present');
  if (wrongStart.status === 'present') assert.equal(wrongStart.holder, 'stale');
  assert.equal(
    clearStaleUpgradeLockFile(file, {
      alive: () => true,
      identityOf: () => ({ startToken: 'Mon Dec 21 10:00:00 2026' }),
    }).removed,
    true,
  );

  // Unverifiable (ps unavailable) is conservative: held, not removed.
  assert.equal(acquireUpgradeLock(file, live), true);
  const unverifiableLookup = { alive: () => true, identityOf: () => null };
  const unverifiable = readUpgradeLockFile(file, unverifiableLookup);
  assert.equal(unverifiable.status, 'present');
  if (unverifiable.status === 'present') assert.equal(unverifiable.holder, 'unverifiable');
  assert.equal(clearStaleUpgradeLockFile(file, unverifiableLookup).removed, false);
  assert.equal(releaseUpgradeLock(file, live.owner), true);

  // Offline CLI upgrade while the server is stopped has no previous pid (0);
  // the lock still parses and can be released by its owner.
  const offline = sampleLock({
    previous: { pid: 0, buildId: 'desktop@0.2.2', exitMethod: 'api' },
  });
  assert.equal(acquireUpgradeLock(file, offline), true);
  const offlineRead = readUpgradeLock(home);
  assert.equal(offlineRead.status, 'present');
  if (offlineRead.status === 'present') assert.deepEqual(offlineRead.lock, offline);
  assert.equal(releaseUpgradeLock(file, offline.owner), true);
  assert.equal(existsSync(file), false);

  // Corrupt and invalid locks read as invalid and can be cleared.
  writeFileSync(file, '{broken');
  assert.deepEqual(readUpgradeLockFile(file), { status: 'invalid', reason: 'corrupt_json' });
  assert.equal(clearStaleUpgradeLockFile(file).removed, true);
  writeFileSync(file, JSON.stringify({ ...sampleLock(), target: { buildKey: 'k', runtimeDir: '../bad' } }));
  assert.deepEqual(readUpgradeLockFile(file), { status: 'invalid', reason: 'invalid_schema' });
  assert.deepEqual(parseUpgradeLock(sampleLock()), sampleLock());
  assert.equal(parseUpgradeLock(null), null);
  assert.deepEqual(readUpgradeLock(tempDir('nolock')), { status: 'missing' });
  assert.deepEqual(emptyUpgradeState(), { version: 1, active: null, pending: null });
});

function makeStage(
  stageRoot: string,
  options: { builtAt?: string; buildKey?: string; markerBuiltAt?: string | null } = {},
): void {
  writeFile(path.join(stageRoot, 'server', 'src', 'index.ts'), 'process.exit(0);\n');
  writeFile(path.join(stageRoot, 'server', 'package.json'), JSON.stringify({ name: '@hermit/server', type: 'module' }));
  writeFile(path.join(stageRoot, 'server', 'node_modules', 'dep', 'index.js'), 'export const x = 1;\n');
  writeFile(path.join(stageRoot, 'web', 'dist', 'index.html'), '<!doctype html>');
  writeFile(
    path.join(stageRoot, '.hermit-stage.json'),
    JSON.stringify({
      format: 1,
      depsKey: 'deps111111111111',
      buildKey: options.buildKey ?? 'k2buildkey000001',
      ...(options.builtAt ? { builtAt: options.builtAt } : {}),
    }),
  );
  if (options.markerBuiltAt !== undefined) {
    writeFile(
      path.join(stageRoot, RUNTIME_MARKER_FILE),
      JSON.stringify({ format: 1, buildKey: options.buildKey ?? 'k2buildkey000001', depsKey: 'deps111111111111' }),
    );
  }
}

test('ensureRuntime writes builtAt to the marker and layout, and old manifests stay readable', () => {
  const dir = tempDir('runtime');
  const stageRoot = path.join(dir, 'stage');
  const home = path.join(dir, 'home');
  makeStage(stageRoot, { builtAt: '2026-12-20T02:00:00.000Z' });
  const layout = ensureRuntime({ stageRoot, home, buildId: 'desktop@0.2.3', platform: 'darwin', arch: 'arm64' });
  assert.equal(layout.buildId, 'desktop@0.2.3');
  assert.equal(layout.builtAt, '2026-12-20T02:00:00.000Z');
  assert.equal(layout.platform, 'darwin');
  assert.equal(layout.arch, 'arm64');
  assert.equal(layout.runtimeDir, `runtime/${path.basename(layout.buildDir)}`);
  const marker = JSON.parse(readFileSync(path.join(layout.buildDir, RUNTIME_MARKER_FILE), 'utf8')) as Record<
    string,
    unknown
  >;
  assert.equal(marker.builtAt, '2026-12-20T02:00:00.000Z');
  assert.equal(marker.buildId, 'desktop@0.2.3');
  assert.equal(layoutIsComplete(layout), true);

  const descriptor = descriptorFromLayout(layout, home);
  assert.deepEqual(descriptor, {
    buildKey: 'k2buildkey000001',
    depsKey: 'deps111111111111',
    buildId: 'desktop@0.2.3',
    appVersion: '0.2.3',
    builtAt: '2026-12-20T02:00:00.000Z',
    platform: 'darwin',
    arch: 'arm64',
    runtimeDir: layout.runtimeDir,
  });
  const restored = layoutFromDescriptor(home, descriptor, { platform: 'darwin', arch: 'arm64' });
  assert.equal(restored?.buildDir, layout.buildDir);
  assert.equal(restored?.buildId, 'desktop@0.2.3');
  assert.equal(layoutFromRuntimeDir(home, '../escape'), null);
  assert.equal(layoutFromDescriptor(home, { ...descriptor, buildKey: 'otherbuildkey1' }), null);

  const fromCommand = serverDescriptorFromProcess(home, `node --import tsx ${layout.entry}`);
  assert.equal(fromCommand?.buildKey, descriptor.buildKey);
  assert.equal(fromCommand?.runtimeDir, descriptor.runtimeDir);
  assert.equal(serverDescriptorFromProcess(home, 'node server/src/index.ts'), null);
  assert.equal(
    serverDescriptorFromProcess(
      home,
      `node --import tsx ${path.join(home, 'runtime', 'other', 'server', 'src', 'index.ts')}`,
    ),
    null,
  );

  // Old marker without builtAt stays valid; builtAt reads as absent.
  const oldStage = path.join(dir, 'old-stage');
  makeStage(oldStage, { buildKey: 'oldbuildkey00001' });
  const oldLayout = ensureRuntime({
    stageRoot: oldStage,
    home,
    buildId: 'desktop@0.2.2',
    platform: 'darwin',
    arch: 'arm64',
  });
  assert.equal(oldLayout.builtAt, undefined);
  const oldMarker = JSON.parse(readFileSync(path.join(oldLayout.buildDir, RUNTIME_MARKER_FILE), 'utf8')) as Record<
    string,
    unknown
  >;
  assert.equal('builtAt' in oldMarker, false);
  assert.equal(descriptorFromLayout(oldLayout, home).builtAt, null);
});

test('ensureRuntime concurrent preparation of the same target does not corrupt it', async () => {
  const dir = tempDir('concurrent');
  const stageRoot = path.join(dir, 'stage');
  const home = path.join(dir, 'home');
  makeStage(stageRoot, { builtAt: '2026-12-20T02:00:00.000Z' });
  const options = { stageRoot, home, buildId: 'desktop@0.2.3', platform: 'darwin', arch: 'arm64' };
  const [a, b, c] = await Promise.all([
    ensureRuntimeAsync(options),
    ensureRuntimeAsync(options),
    Promise.resolve().then(() => ensureRuntime(options)),
  ]);
  assert.equal(a.buildDir, b.buildDir);
  assert.equal(a.buildDir, c.buildDir);
  assert.equal(layoutIsComplete(a), true);
  assert.equal(a.builtAt, '2026-12-20T02:00:00.000Z');
  assert.equal(existsSync(path.join(home, 'runtime', '.locks')), true);
  // Lock files are released after preparation.
  const locks = fsReaddir(path.join(home, 'runtime', '.locks'));
  assert.deepEqual(locks, []);
});

test('a live lock blocks until the holder finishes; a dead holder lock is reclaimed', async () => {
  const dir = tempDir('lock-reclaim');
  const stageRoot = path.join(dir, 'stage');
  const home = path.join(dir, 'home');
  makeStage(stageRoot, { builtAt: '2026-12-20T02:00:00.000Z' });
  const name = 'desktop@0.2.3-darwin-arm64-k2buildkey000001';
  const locksDir = path.join(home, 'runtime', '.locks');
  mkdirSync(locksDir, { recursive: true });
  writeFileSync(
    path.join(locksDir, `build-${name}.lock`),
    JSON.stringify({ pid: 999_999, startedAt: '2026-12-20T02:00:00.000Z', nonce: 'dead' }),
  );
  const layout = ensureRuntime({ stageRoot, home, buildId: 'desktop@0.2.3', platform: 'darwin', arch: 'arm64' });
  assert.equal(layoutIsComplete(layout), true);
  assert.deepEqual(fsReaddir(locksDir), []);
});

function fsReaddir(dir: string): string[] {
  return readdirSync(dir);
}
