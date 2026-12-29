import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { ProcessSnapshot } from '../../packages/platform/src/identity.ts';
import { RUNTIME_GC_DEFAULT_GRACE_MS, acquireRuntimeOpsLock, runtimeGcGraceMs } from '../../packages/runtime/src/gc.ts';
import { touchRuntimeMarker } from '../../packages/runtime/src/runtime.ts';
import type { UpgradeStateV1 } from '../../packages/runtime/src/upgradePolicy.ts';
import {
  GC_DAY_MS,
  GC_NOW,
  GC_OLD,
  GC_RECENT,
  DEFAULT_NODE_KEY,
  buildDirName,
  createGcFixture,
  type GcFixture,
} from './fixtures/runtimeGcFixture.ts';

function withFixture(fn: (fixture: GcFixture) => Promise<void> | void): Promise<void> {
  const fixture = createGcFixture();
  return Promise.resolve(fn(fixture)).finally(() => fixture.cleanup());
}

function makeSnapshot(entries: Array<{ pid: number; command: string; startedAtMs?: number }>): ProcessSnapshot {
  const map = new Map<number, ProcessSnapshot extends Map<number, infer V> ? V : never>();
  for (const entry of entries) {
    const startedAtMs = entry.startedAtMs ?? GC_NOW - 60_000;
    map.set(entry.pid, {
      pid: entry.pid,
      ppid: 1,
      groupId: entry.pid,
      identity: {
        startToken: new Date(startedAtMs).toISOString(),
        startedAtMs,
        command: entry.command,
      },
    });
  }
  return map;
}

function descriptorFor(_fixture: GcFixture, name: string, buildKey = 'buildkey001') {
  return {
    buildKey,
    depsKey: 'depsKey0001',
    buildId: 'desktop@1.2.3',
    appVersion: '1.2.3',
    builtAt: null,
    platform: 'darwin',
    arch: 'arm64',
    runtimeDir: `runtime/${name}`,
  };
}

function activeState(fixture: GcFixture, name: string): UpgradeStateV1 {
  return {
    version: 1,
    active: {
      ...descriptorFor(fixture, name),
      observedAt: '2027-01-01T00:00:00.000Z',
    },
    pending: null,
  };
}

function pendingState(
  fixture: GcFixture,
  targetName: string,
  status: 'pending' | 'backoff' | 'paused',
  fallbackName?: string,
): UpgradeStateV1 {
  return {
    version: 1,
    active: null,
    pending: {
      target: {
        ...descriptorFor(fixture, targetName),
        buildKey: 'pendingkey01',
        buildId: 'desktop@1.3.0',
        appVersion: '1.3.0',
      },
      status,
      attempts: 1,
      nextEligibleAt: status === 'backoff' ? '2027-01-02T00:00:00.000Z' : null,
      registeredAt: '2027-01-01T00:00:00.000Z',
      registeredBy: { appVersion: '1.3.0', pid: 1234 },
      notified: true,
      ...(fallbackName
        ? {
            fallback: {
              ...descriptorFor(fixture, fallbackName),
              buildKey: 'fallback001',
              buildId: 'desktop@1.1.0',
              appVersion: '1.1.0',
            },
          }
        : {}),
    },
  };
}

function entryOf(summary: Awaited<ReturnType<GcFixture['run']>>, name: string) {
  return summary.entries.find((entry) => entry.name === name);
}

function writeInstance(fixture: GcFixture, record: Record<string, unknown>): void {
  writeFileSync(path.join(fixture.home, 'server.json'), `${JSON.stringify(record)}\n`);
}

function instanceRecord(
  buildKey: string | undefined,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    app: 'hermit',
    pid: 8888,
    port: 18787,
    host: '127.0.0.1',
    version: '1.0.0',
    buildId: 'desktop@1.0.0',
    ...(buildKey !== undefined ? { runtimeBuildKey: buildKey } : {}),
    runtimePlatform: 'darwin',
    runtimeArch: 'arm64',
    runtimeLauncher: 'node',
    startedAt: '2027-01-01T00:00:00.000Z',
    owner: 'cli',
    logFile: '/tmp/server.log',
    ...overrides,
  };
}

test('runtimeGcGraceMs parses env override with safe fallback', () => {
  assert.equal(runtimeGcGraceMs({}), RUNTIME_GC_DEFAULT_GRACE_MS);
  assert.equal(runtimeGcGraceMs({ HERMIT_RUNTIME_GC_GRACE_MS: '0' }), 0);
  assert.equal(runtimeGcGraceMs({ HERMIT_RUNTIME_GC_GRACE_MS: '12345' }), 12345);
  assert.equal(runtimeGcGraceMs({ HERMIT_RUNTIME_GC_GRACE_MS: '-1' }), RUNTIME_GC_DEFAULT_GRACE_MS);
  assert.equal(runtimeGcGraceMs({ HERMIT_RUNTIME_GC_GRACE_MS: 'abc' }), RUNTIME_GC_DEFAULT_GRACE_MS);
});

test('dry-run reports planned removals and protected reasons without touching disk or writing locks/logs', async () => {
  await withFixture(async (fixture) => {
    fixture.makeNode();
    fixture.makeDeps({ key: 'depsKey0001' });
    const active = fixture.makeBuild();
    const garbage = fixture.makeBuild({
      buildId: 'desktop@1.0.0',
      buildKey: 'oldbuild001',
      depsKey: 'depsOld0001',
    });
    fixture.makeDeps({ key: 'depsOld0001' });
    fixture.writeUpgrade(activeState(fixture, active.name));
    fixture.link('current', active.name);
    const tmpDir = path.join(fixture.runtimeRoot, '.tmp-foo-99999-abc-def');
    mkdirSync(tmpDir, { recursive: true });
    utimesSync(tmpDir, GC_OLD, GC_OLD);
    const lockFile = fixture.writeLock('build-oldbuild001.lock', {
      owner: { pid: 999999, startedAt: new Date(GC_NOW - 2 * GC_DAY_MS).toISOString(), nonce: 'dead' },
    });

    const summary = await fixture.run({ dryRun: true });
    assert.equal(summary.skipped, null);
    assert.deepEqual(summary.plan.builds, [garbage.name]);
    assert.deepEqual(summary.plan.deps, ['deps/depsOld0001']);
    assert.deepEqual(summary.plan.temps, ['.tmp-foo-99999-abc-def']);
    assert.ok(existsSync(garbage.dir));
    assert.ok(existsSync(path.join(fixture.runtimeRoot, 'deps', 'depsOld0001')));
    assert.ok(existsSync(tmpDir));
    assert.ok(existsSync(lockFile));
    assert.equal(existsSync(path.join(fixture.runtimeRoot, '.locks', 'gc.lock')), false);
    assert.equal(existsSync(path.join(fixture.runtimeRoot, '.locks', 'ops.lock')), false);
    assert.equal(fixture.logs.length, 0);

    const activeEntry = entryOf(summary, active.name);
    assert.equal(activeEntry?.action, 'protected');
    assert.ok(activeEntry?.reasons.includes('upgrade_active'));
    assert.ok(activeEntry?.reasons.includes('current_link'));
    const garbageEntry = entryOf(summary, garbage.name);
    assert.equal(garbageEntry?.action, 'remove');
  });
});

test('real GC removes unreferenced expired build, deps, node, temp and stale lock and logs relative names only', async () => {
  await withFixture(async (fixture) => {
    const sharedDeps = fixture.makeDeps({ key: 'depsKey0001' });
    const oldDeps = fixture.makeDeps({ key: 'depsOld0001' });
    const orphanDeps = fixture.makeDeps({ key: 'depsOrph001' });
    const sharedNodeDir = fixture.makeNode();
    const oldNodeDir = fixture.makeNode({ nodeVersion: '22.0.0' });
    const active = fixture.makeBuild();
    const garbage = fixture.makeBuild({
      buildId: 'desktop@1.0.0',
      buildKey: 'oldbuild001',
      depsKey: 'depsOld0001',
    });
    fixture.writeUpgrade(activeState(fixture, active.name));
    fixture.link('current', active.name);
    fixture.link('node/current', DEFAULT_NODE_KEY);
    const oldTmp = path.join(fixture.runtimeRoot, '.tmp-oldbuild001-99998-aaa-bbb');
    const freshTmp = path.join(fixture.runtimeRoot, '.tmp-oldbuild001-99997-ccc-ddd');
    mkdirSync(oldTmp, { recursive: true });
    mkdirSync(freshTmp, { recursive: true });
    utimesSync(oldTmp, GC_OLD, GC_OLD);
    utimesSync(freshTmp, GC_RECENT, GC_RECENT);
    const staleLock = fixture.writeLock('deps-depsOrph001.lock', {
      owner: { pid: 888888, startedAt: new Date(GC_NOW - 2 * GC_DAY_MS).toISOString(), nonce: 'dead' },
      mtime: GC_OLD,
    });
    const liveLock = fixture.writeLock('node-other.lock', {
      owner: { pid: 4242, startedAt: new Date(GC_NOW - 60_000).toISOString(), nonce: 'live' },
      mtime: GC_OLD,
    });
    fixture.setSnapshot(makeSnapshot([{ pid: 4242, command: '/usr/bin/other' }]));
    const unknownFile = path.join(fixture.runtimeRoot, 'README.txt');
    writeFileSync(unknownFile, 'keep');

    const summary = await fixture.run();
    assert.equal(summary.skipped, null);
    assert.deepEqual(summary.removed.builds, [garbage.name]);
    assert.deepEqual(
      [...summary.removed.deps].sort(),
      [`deps/${path.basename(oldDeps)}`, `deps/${path.basename(orphanDeps)}`].sort(),
    );
    assert.deepEqual(summary.removed.nodes, ['node/node-22.0.0-darwin-arm64']);
    assert.deepEqual(summary.removed.temps, ['.tmp-oldbuild001-99998-aaa-bbb']);
    assert.deepEqual(summary.removed.locks, ['.locks/deps-depsOrph001.lock']);
    assert.equal(summary.counts.removedBuilds, 1);
    assert.equal(summary.counts.deferred, 0);
    assert.ok(summary.freedBytes > 0);

    assert.ok(existsSync(active.dir));
    assert.ok(existsSync(sharedDeps));
    assert.ok(existsSync(sharedNodeDir));
    assert.ok(!existsSync(garbage.dir));
    assert.ok(!existsSync(oldDeps));
    assert.ok(!existsSync(orphanDeps));
    assert.ok(!existsSync(oldNodeDir));
    assert.ok(!existsSync(oldTmp));
    assert.ok(existsSync(freshTmp));
    assert.ok(!existsSync(staleLock));
    assert.ok(existsSync(liveLock));
    assert.ok(existsSync(unknownFile));
    assert.ok(existsSync(path.join(fixture.runtimeRoot, 'current')));
    assert.ok(existsSync(path.join(fixture.runtimeRoot, 'node', 'current')));
    assert.ok(existsSync(path.join(fixture.runtimeRoot, 'upgrade.json')));
    assert.equal(existsSync(path.join(fixture.runtimeRoot, '.locks', 'gc.lock')), false);
    assert.equal(existsSync(path.join(fixture.runtimeRoot, '.locks', 'ops.lock')), false);

    const started = fixture.logs.find((event) => event.msg === 'runtime_gc_started');
    const completed = fixture.logs.find((event) => event.msg === 'runtime_gc_completed');
    assert.ok(started);
    assert.equal(started.data?.trigger, 'test');
    assert.ok(completed);
    assert.equal(completed.data?.removedBuilds, 1);
    assert.equal(completed.data?.removedDeps, 2);
    assert.equal(completed.data?.removedNodes, 1);
    assert.equal(completed.data?.removedTemps, 1);
    assert.equal(completed.data?.removedLocks, 1);
    assert.equal(completed.data?.freedBytes, summary.freedBytes);
    assert.equal(typeof completed.data?.durationMs, 'number');
    const serialized = JSON.stringify(fixture.logs);
    assert.equal(serialized.includes(fixture.home), false);
    assert.equal(serialized.includes(fixture.root), false);
    const unknownEntry = entryOf(summary, 'README.txt');
    assert.equal(unknownEntry?.action, 'skipped');
    assert.deepEqual(unknownEntry?.reasons, ['unknown']);

    // Second round is a no-op.
    const second = await fixture.run();
    assert.equal(second.counts.removedBuilds + second.counts.removedDeps + second.counts.removedNodes, 0);
    assert.ok(existsSync(active.dir));
  });
});

test('protection set covers upgrade active/pending states/fallback, current and node current links, grace, process references and copy locks', async () => {
  await withFixture(async (fixture) => {
    const active = fixture.makeBuild({ buildId: 'desktop@1.2.0', buildKey: 'activeKey01' });
    const pending = fixture.makeBuild({ buildId: 'desktop@1.3.0', buildKey: 'pendingkey01' });
    const fallback = fixture.makeBuild({ buildId: 'desktop@1.1.0', buildKey: 'fallback001' });
    const currentOnly = fixture.makeBuild({ buildId: 'desktop@1.4.0', buildKey: 'currentKey1' });
    const grace = fixture.makeBuild({ buildId: 'desktop@1.5.0', buildKey: 'graceKey01', old: false });
    const processRef = fixture.makeBuild({ buildId: 'desktop@1.6.0', buildKey: 'processKey' });
    const copyLock = fixture.makeBuild({ buildId: 'desktop@1.7.0', buildKey: 'copyLock01' });
    fixture.link('current', currentOnly.name);
    fixture.writeUpgrade({
      ...pendingState(fixture, pending.name, 'paused', fallback.name),
      active: { ...descriptorFor(fixture, active.name), observedAt: '2027-01-01T00:00:00.000Z' },
    });
    fixture.writeLock(`build-${copyLock.name}.lock`, {
      owner: { pid: 5555, startedAt: new Date(GC_NOW - 60_000).toISOString(), nonce: 'copy' },
      mtime: GC_RECENT,
    });
    fixture.setSnapshot(
      makeSnapshot([
        { pid: 5555, command: '/usr/bin/node copy' },
        {
          pid: 6666,
          command: `/usr/local/bin/node ${fixture.runtimeRoot}/${processRef.name}/server/src/index.ts --port 1`,
        },
      ]),
    );

    const summary = await fixture.run({ graceMs: GC_DAY_MS });
    assert.equal(summary.skipped, null);
    assert.deepEqual(summary.removed.builds, []);
    const expectReasons: Array<[string, string]> = [
      [active.name, 'upgrade_active'],
      [pending.name, 'upgrade_pending_paused'],
      [fallback.name, 'upgrade_fallback'],
      [currentOnly.name, 'current_link'],
      [grace.name, 'grace'],
      [processRef.name, 'process_reference'],
      [copyLock.name, 'copy_in_progress'],
    ];
    for (const [name, reason] of expectReasons) {
      const entry = entryOf(summary, name);
      assert.equal(entry?.action, 'protected', `${name} should be protected`);
      assert.ok(entry?.reasons.includes(reason), `${name} should include ${reason}: ${entry?.reasons.join(',')}`);
      assert.ok(existsSync(path.join(fixture.runtimeRoot, name)));
    }
  });
});

test('pending backoff and pending statuses both protect targets', async () => {
  for (const status of ['pending', 'backoff'] as const) {
    await withFixture(async (fixture) => {
      const target = fixture.makeBuild({ buildId: 'desktop@1.3.0', buildKey: 'pendingkey01' });
      fixture.writeUpgrade(pendingState(fixture, target.name, status));
      const summary = await fixture.run();
      const entry = entryOf(summary, target.name);
      assert.equal(entry?.action, 'protected');
      assert.ok(entry?.reasons.includes(status === 'backoff' ? 'upgrade_pending_backoff' : `upgrade_${status}`));
      assert.ok(existsSync(target.dir));
    });
  }
});

test('deps and node reverse reference counts keep shared resources and protect node/current and referenced node binaries', async () => {
  await withFixture(async (fixture) => {
    const oldNodeKey = 'node-22.0.0-darwin-arm64';
    const currentNodeKey = 'node-20.0.0-darwin-arm64';
    fixture.makeNode();
    fixture.makeNode({ nodeVersion: '22.0.0' });
    fixture.makeNode({ nodeVersion: '20.0.0' });
    fixture.makeDeps({ key: 'depsKey0001' });
    fixture.makeDeps({ key: 'depsOnlyOld1' });
    const active = fixture.makeBuild();
    const old = fixture.makeBuild({
      buildId: 'desktop@1.0.0',
      buildKey: 'oldbuild001',
      depsKey: 'depsOnlyOld1',
      nodeKey: oldNodeKey,
      nodeVersion: '22.0.0',
    });
    fixture.writeUpgrade(activeState(fixture, active.name));
    fixture.link('node/current', currentNodeKey);
    fixture.link('current', active.name);

    const summary = await fixture.run();
    assert.deepEqual(summary.removed.builds, [old.name]);
    assert.ok(existsSync(path.join(fixture.runtimeRoot, 'deps', 'depsKey0001')));
    assert.ok(!existsSync(path.join(fixture.runtimeRoot, 'deps', 'depsOnlyOld1')));
    assert.ok(existsSync(path.join(fixture.runtimeRoot, 'node', DEFAULT_NODE_KEY)));
    assert.ok(!existsSync(path.join(fixture.runtimeRoot, 'node', oldNodeKey)));
    assert.ok(existsSync(path.join(fixture.runtimeRoot, 'node', currentNodeKey)));
    const currentEntry = entryOf(summary, `node/${currentNodeKey}`);
    assert.ok(currentEntry?.reasons.includes('node_current_link'));
  });
});

test('process command line reference to node binary protects its node directory', async () => {
  await withFixture(async (fixture) => {
    const unusedNodeKey = 'node-22.0.0-darwin-arm64';
    fixture.makeNode({ nodeVersion: '22.0.0' });
    fixture.setSnapshot(
      makeSnapshot([
        {
          pid: 7777,
          command: `/bin/zsh ${fixture.runtimeRoot}/node/${unusedNodeKey}/bin/node /some/script.js`,
        },
      ]),
    );
    const summary = await fixture.run();
    assert.deepEqual(summary.removed.nodes, []);
    const entry = entryOf(summary, `node/${unusedNodeKey}`);
    assert.equal(entry?.action, 'protected');
    assert.ok(entry?.reasons.includes('process_reference'));
  });
});

test('snapshot unavailable skips whole round with snapshot_unavailable', async () => {
  await withFixture(async (fixture) => {
    const garbage = fixture.makeBuild({ old: true });
    fixture.setSnapshotFactory(async () => null);
    const summary = await fixture.run();
    assert.equal(summary.skipped, 'snapshot_unavailable');
    assert.equal(summary.counts.removedBuilds, 0);
    assert.ok(existsSync(garbage.dir));
    const skipped = fixture.logs.find((event) => event.msg === 'runtime_gc_skipped');
    assert.equal(skipped?.data?.reason, 'snapshot_unavailable');
  });
});

test('live gc.lock and ops.lock skip with lock_busy/ops_busy; stale gc.lock is reclaimed', async () => {
  await withFixture(async (fixture) => {
    const build = fixture.makeBuild({ old: true });
    fixture.setSnapshot(makeSnapshot([{ pid: 31337, command: '/usr/bin/node holder' }]));
    fixture.writeLock('gc.lock', {
      owner: { pid: 31337, startedAt: new Date(GC_NOW - 60_000).toISOString(), nonce: 'gc' },
      mtime: GC_RECENT,
    });
    const busy = await fixture.run();
    assert.equal(busy.skipped, 'lock_busy');
    assert.ok(existsSync(build.dir));
    assert.equal(
      fixture.logs.filter((event) => event.msg === 'runtime_gc_skipped' && event.data?.reason === 'lock_busy').length,
      1,
    );
  });

  await withFixture(async (fixture) => {
    const build = fixture.makeBuild({ old: true });
    fixture.setSnapshot(makeSnapshot([{ pid: 31337, command: '/usr/bin/node holder' }]));
    fixture.writeLock('ops.lock', {
      owner: { pid: 31337, startedAt: new Date(GC_NOW - 60_000).toISOString(), nonce: 'ops' },
      mtime: GC_RECENT,
    });
    const busy = await fixture.run();
    assert.equal(busy.skipped, 'ops_busy');
    assert.ok(existsSync(build.dir));
    assert.ok(fixture.logs.some((event) => event.msg === 'runtime_gc_skipped' && event.data?.reason === 'ops_busy'));
  });

  await withFixture(async (fixture) => {
    const build = fixture.makeBuild({ old: true });
    fixture.setSnapshot(new Map());
    fixture.writeLock('gc.lock', {
      owner: { pid: 44444, startedAt: new Date(GC_NOW - 2 * GC_DAY_MS).toISOString(), nonce: 'stale' },
      mtime: GC_OLD,
    });
    const summary = await fixture.run({ graceMs: 0 });
    assert.equal(summary.skipped, null);
    assert.deepEqual(summary.removed.builds, [build.name]);
    assert.equal(existsSync(path.join(fixture.runtimeRoot, '.locks', 'gc.lock')), false);
  });
});

test('busy upgrade.lock skips with lock_busy and is never removed by GC', async () => {
  await withFixture(async (fixture) => {
    const build = fixture.makeBuild();
    fixture.setSnapshot(makeSnapshot([{ pid: 4321, command: '/usr/bin/node enforcer' }]));
    const upgradeLock = path.join(fixture.runtimeRoot, 'upgrade.lock');
    writeFileSync(
      upgradeLock,
      `${JSON.stringify({
        version: 1,
        owner: { pid: 4321, startedAt: new Date(GC_NOW - 60_000).toISOString() },
        acquiredAt: new Date(GC_NOW - 60_000).toISOString(),
        target: { buildKey: 'buildkey001', runtimeDir: `runtime/${build.name}` },
        previous: { pid: 4000, exitMethod: 'api' },
        manual: true,
      })}\n`,
    );
    const summary = await fixture.run({ graceMs: 0 });
    assert.equal(summary.skipped, 'lock_busy');
    assert.ok(existsSync(build.dir));
    assert.ok(existsSync(upgradeLock));
    assert.deepEqual(
      fixture.logs.map((event) => [event.msg, event.data]),
      [['runtime_gc_skipped', { reason: 'lock_busy' }]],
    );
  });
});

test('unverified build skips deps/node but still removes verified unreferenced builds', async () => {
  await withFixture(async (fixture) => {
    fixture.makeDeps({ key: 'depsKey0001' });
    fixture.makeDeps({ key: 'depsOld0001' });
    fixture.makeDeps({ key: 'depsKeep001' });
    fixture.makeNode();
    const broken = fixture.makeBuild({
      buildId: 'desktop@1.0.0',
      buildKey: 'brokenKey01',
      depsKey: 'depsKeep001',
      markerRaw: '{not json',
    });
    const old = fixture.makeBuild({
      buildId: 'desktop@0.9.0',
      buildKey: 'oldbuild001',
      depsKey: 'depsOld0001',
    });
    const summary = await fixture.run();
    assert.equal(summary.skipped, null);
    assert.ok(summary.skippedReasons.includes('unverified_present'));
    assert.ok(existsSync(broken.dir));
    const brokenEntry = entryOf(summary, broken.name);
    assert.equal(brokenEntry?.action, 'skipped');
    assert.ok(brokenEntry?.reasons.includes('unverified'));
    assert.ok(brokenEntry?.reasons.includes('marker_invalid'));
    assert.ok(!existsSync(old.dir));
    assert.ok(existsSync(path.join(fixture.runtimeRoot, 'deps', 'depsKey0001')));
    assert.ok(existsSync(path.join(fixture.runtimeRoot, 'deps', 'depsOld0001')));
    assert.ok(existsSync(path.join(fixture.runtimeRoot, 'deps', 'depsKeep001')));
    assert.ok(existsSync(path.join(fixture.runtimeRoot, 'node', DEFAULT_NODE_KEY)));
    const depsEntry = entryOf(summary, 'deps/depsKeep001');
    assert.equal(depsEntry?.action, 'skipped');
    assert.ok(depsEntry?.reasons.includes('unverified_present'));
    assert.ok(
      fixture.logs.some((event) => event.msg === 'runtime_gc_skipped' && event.data?.reason === 'unverified_present'),
    );
  });
});

test('invalid upgrade.json protects all builds and upgrade.json pointing at missing or incomplete runtime marks unverified_present', async () => {
  await withFixture(async (fixture) => {
    const build = fixture.makeBuild({ old: true });
    fixture.writeUpgradeRaw('{broken');
    const summary = await fixture.run();
    assert.ok(existsSync(build.dir));
    const entry = entryOf(summary, build.name);
    assert.equal(entry?.action, 'protected');
    assert.ok(entry?.reasons.includes('upgrade_state_invalid'));
    assert.ok(summary.skippedReasons.includes('unverified_present'));
  });

  await withFixture(async (fixture) => {
    fixture.makeDeps({ key: 'depsKey0001' });
    const broken = fixture.makeBuild({
      buildId: 'desktop@1.0.0',
      buildKey: 'brokenKey01',
      structure: false,
    });
    const state = activeState(fixture, broken.name);
    fixture.writeUpgrade(state);
    const summary = await fixture.run();
    assert.ok(existsSync(broken.dir));
    const entry = entryOf(summary, broken.name);
    assert.equal(entry?.action, 'skipped');
    assert.ok(entry?.reasons.includes('structure_incomplete'));
    assert.ok(summary.skippedReasons.includes('unverified_present'));
    assert.equal(entryOf(summary, 'deps/depsKey0001')?.action, 'skipped');
  });

  await withFixture(async (fixture) => {
    const missingName = buildDirName('desktop@1.0.0', 'missingKey1');
    fixture.makeDeps({ key: 'depsKey0001' });
    fixture.writeUpgrade({
      version: 1,
      active: {
        ...descriptorFor(fixture, missingName),
        buildKey: 'missingKey1',
        observedAt: '2027-01-01T00:00:00.000Z',
      },
      pending: null,
    });
    const summary = await fixture.run();
    assert.ok(summary.skippedReasons.includes('unverified_present'));
    assert.equal(entryOf(summary, 'deps/depsKey0001')?.action, 'skipped');
  });
});

test('marker mismatch, symlink escape, unknown entries and node marker issues are reported safely', async () => {
  await withFixture(async (fixture) => {
    fixture.makeDeps({ key: 'depsKey0001' });
    fixture.makeNode();
    const mismatch = fixture.makeBuild({
      buildId: 'desktop@1.0.0',
      buildKey: 'mismatch001',
      marker: { platform: 'linux' },
    });
    const outside = path.join(fixture.root, 'outside');
    mkdirSync(outside, { recursive: true });
    const symlinkEscape = fixture.makeBuild({
      buildId: 'desktop@1.1.0',
      buildKey: 'escapeKey01',
      marker: { platform: 'darwin' },
      extraSymlink: { path: 'web/escape', target: outside },
    });
    const missingStructure = fixture.makeBuild({
      buildId: 'desktop@1.2.0',
      buildKey: 'nostruct001',
      structure: false,
    });
    const badNode = fixture.makeBuild({
      buildId: 'desktop@1.3.0',
      buildKey: 'badnode001',
      marker: { nodeKey: 'node-24.24.0-linux-arm64' },
    });
    const summary = await fixture.run();
    for (const [name, detail] of [
      [mismatch.name, 'marker_mismatch'],
      [symlinkEscape.name, 'symlink_escape'],
      [missingStructure.name, 'structure_incomplete'],
      [badNode.name, 'marker_mismatch'],
    ] as const) {
      const entry = entryOf(summary, name);
      assert.equal(entry?.action, 'skipped', name);
      assert.ok(entry?.reasons.includes('unverified'), name);
      assert.ok(entry?.reasons.includes(detail), `${name}: ${entry?.reasons.join(',')}`);
      assert.ok(existsSync(path.join(fixture.runtimeRoot, name)));
    }
    assert.ok(summary.skippedReasons.includes('unverified_present'));
  });
});

test('failed or busy removal is deferred without blocking other removals and retains referenced deps/node', async () => {
  await withFixture(async (fixture) => {
    fixture.makeDeps({ key: 'depsBusy001' });
    fixture.makeDeps({ key: 'depsOther01' });
    fixture.makeNode();
    fixture.makeNode({ nodeVersion: '22.0.0' });
    const busyBuild = fixture.makeBuild({
      buildId: 'desktop@1.0.0',
      buildKey: 'busyKey001',
      depsKey: 'depsBusy001',
    });
    const otherBuild = fixture.makeBuild({
      buildId: 'desktop@1.0.0',
      buildKey: 'otherKey01',
      depsKey: 'depsOther01',
      nodeKey: 'node-22.0.0-darwin-arm64',
      nodeVersion: '22.0.0',
    });
    const base = fixture.removeTreeOriginal;
    fixture.setRemoveTree(async (target, options) => {
      if (target.includes(busyBuild.name)) {
        return { ok: false, attempts: 3, reason: 'busy', code: 'EBUSY' };
      }
      if (target.includes('depsOther01')) {
        return { ok: false, attempts: 1, reason: 'error', code: 'EACCES' };
      }
      return base(target, options);
    });
    const summary = await fixture.run();
    assert.equal(summary.skipped, null);
    const busyEntry = entryOf(summary, busyBuild.name);
    assert.equal(busyEntry?.action, 'deferred');
    assert.deepEqual(busyEntry?.reasons, ['busy']);
    assert.ok(existsSync(busyBuild.dir));
    assert.ok(!existsSync(otherBuild.dir));
    assert.deepEqual(summary.removed.builds, [otherBuild.name]);
    // Failed build still counts as retained, so its deps/node are not deleted.
    assert.ok(existsSync(path.join(fixture.runtimeRoot, 'deps', 'depsBusy001')));
    assert.ok(existsSync(path.join(fixture.runtimeRoot, 'node', DEFAULT_NODE_KEY)));
    // The failed deps deletion is deferred and does not block node deletion.
    const depsEntry = entryOf(summary, 'deps/depsOther01');
    assert.equal(depsEntry?.action, 'deferred');
    assert.deepEqual(depsEntry?.reasons, ['EACCES']);
    assert.ok(existsSync(path.join(fixture.runtimeRoot, 'deps', 'depsOther01')));
    assert.ok(!existsSync(path.join(fixture.runtimeRoot, 'node', 'node-22.0.0-darwin-arm64')));
    const failedLogs = fixture.logs.filter((event) => event.msg === 'runtime_gc_entry_failed');
    assert.equal(failedLogs.length, 2);
    assert.deepEqual(
      failedLogs.map((event) => event.data),
      [
        { kind: 'build', name: busyBuild.name, reason: 'busy', result: 'deferred' },
        { kind: 'deps', name: 'deps/depsOther01', reason: 'EACCES', result: 'deferred' },
      ],
    );
    assert.equal(summary.counts.deferred, 2);
  });
});

test('symlinked home matches process command lines via canonical runtime path', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'hermit-gc-link-'));
  const realHome = path.join(root, 'real-home');
  const linkHome = path.join(root, 'link-home');
  mkdirSync(realHome, { recursive: true });
  symlinkSync(realHome, linkHome, 'dir');
  const fixture2 = createGcFixture({ root, home: linkHome });
  try {
    const build = fixture2.makeBuild({ old: true });
    const realRuntime = path.join(realpathSync(realHome), 'runtime');
    fixture2.setSnapshot(
      makeSnapshot([
        {
          pid: 9100,
          command: `/usr/bin/node ${realRuntime}/${build.name}/server/src/index.ts`,
        },
      ]),
    );
    const summary = await fixture2.run();
    assert.ok(existsSync(build.dir));
    const entry = entryOf(summary, build.name);
    assert.equal(entry?.action, 'protected');
    assert.ok(entry?.reasons.includes('process_reference'));
    assert.equal(existsSync(path.join(linkHome, 'runtime', build.name)), true);
  } finally {
    fixture2.cleanup();
  }
});

test('touchRuntimeMarker refreshes marker mtime and skips layouts without runtimeDir', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'hermit-touch-'));
  try {
    const buildDir = path.join(dir, 'runtime', 'build');
    mkdirSync(buildDir, { recursive: true });
    const marker = path.join(buildDir, '.hermit-runtime.json');
    writeFileSync(marker, '{}');
    utimesSync(marker, GC_OLD, GC_OLD);
    assert.equal(touchRuntimeMarker({ buildDir, runtimeDir: 'runtime/build' }, GC_NOW), true);
    assert.equal(readFileSync(marker, 'utf8'), '{}');
    const mtime = statSync(marker).mtimeMs;
    assert.ok(Math.abs(mtime - GC_NOW) < 2000, `mtime should be near now, got ${mtime}`);
    assert.equal(touchRuntimeMarker({ buildDir, runtimeDir: undefined }, GC_NOW), false);
    assert.equal(touchRuntimeMarker({ buildDir: path.join(dir, 'missing'), runtimeDir: 'runtime/missing' }), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('acquireRuntimeOpsLock is an exclusive lock that releases by nonce and can wait briefly', async () => {
  await withFixture(async (fixture) => {
    mkdirSync(fixture.runtimeRoot, { recursive: true });
    const first = await acquireRuntimeOpsLock(fixture.paths, fixture.host, { waitMs: 0 });
    assert.ok(first);
    assert.equal(existsSync(path.join(fixture.runtimeRoot, '.locks', 'ops.lock')), true);
    fixture.setSnapshot(makeSnapshot([{ pid: process.pid, command: '/usr/bin/node self' }]));
    const second = await acquireRuntimeOpsLock(fixture.paths, fixture.host, { waitMs: 0 });
    assert.equal(second, null);
    first.release();
    assert.equal(existsSync(path.join(fixture.runtimeRoot, '.locks', 'ops.lock')), false);
    const third = await acquireRuntimeOpsLock(fixture.paths, fixture.host, { waitMs: 0 });
    assert.ok(third);
    third.release();
  });
});

test('GC protects the build and node/deps recorded by server.json when a stable-link server runs from runtime/current', async () => {
  await withFixture(async (fixture) => {
    const oldNodeKey = 'node-22.0.0-darwin-arm64';
    fixture.makeNode({ nodeVersion: '22.0.0' });
    fixture.makeNode();
    fixture.makeDeps({ key: 'depsOldKey01' });
    fixture.makeDeps({ key: 'depsNewKey01' });
    const old = fixture.makeBuild({
      buildId: 'desktop@1.0.0',
      buildKey: 'oldbuild001',
      depsKey: 'depsOldKey01',
      nodeKey: oldNodeKey,
      nodeVersion: '22.0.0',
    });
    const current = fixture.makeBuild({
      buildId: 'desktop@2.0.0',
      buildKey: 'newbuild001',
      depsKey: 'depsNewKey01',
    });
    fixture.link('current', current.name);
    fixture.link('node/current', DEFAULT_NODE_KEY);
    writeInstance(fixture, instanceRecord(old.marker.buildKey as string));
    fixture.setSnapshot(
      makeSnapshot([
        {
          pid: 8888,
          command: `/usr/local/bin/node ${fixture.runtimeRoot}/current/server/src/index.ts --port 18787`,
        },
      ]),
    );

    const dry = await fixture.run({ dryRun: true });
    assert.deepEqual(dry.plan.builds, []);
    assert.equal(entryOf(dry, old.name)?.action, 'protected');
    assert.ok(entryOf(dry, old.name)?.reasons.includes('runtime_instance_running'));
    assert.equal(entryOf(dry, current.name)?.action, 'protected');
    assert.ok(entryOf(dry, current.name)?.reasons.includes('current_link'));
    assert.ok(existsSync(old.dir));

    const real = await fixture.run();
    assert.deepEqual(real.removed.builds, []);
    assert.deepEqual(real.removed.deps, []);
    assert.deepEqual(real.removed.nodes, []);
    const oldEntry = entryOf(real, old.name);
    assert.equal(oldEntry?.action, 'protected');
    assert.ok(oldEntry?.reasons.includes('runtime_instance_running'));
    assert.ok(existsSync(old.dir));
    assert.ok(existsSync(path.join(fixture.runtimeRoot, 'deps', 'depsOldKey01')));
    assert.ok(existsSync(path.join(fixture.runtimeRoot, 'node', oldNodeKey)));
    assert.ok(existsSync(current.dir));
  });
});

test('GC re-verifies server.json and stable-link server processes before deleting a planned build', async () => {
  await withFixture(async (fixture) => {
    const oldNodeKey = 'node-22.0.0-darwin-arm64';
    fixture.makeNode({ nodeVersion: '22.0.0' });
    fixture.makeDeps({ key: 'depsOldKey01' });
    const old = fixture.makeBuild({
      buildId: 'desktop@1.0.0',
      buildKey: 'oldbuild001',
      depsKey: 'depsOldKey01',
      nodeKey: oldNodeKey,
      nodeVersion: '22.0.0',
    });
    let calls = 0;
    fixture.setSnapshotFactory(async () => {
      calls += 1;
      if (calls === 1) return new Map();
      writeInstance(fixture, instanceRecord('oldbuild001'));
      return makeSnapshot([
        {
          pid: 8888,
          command: `/usr/local/bin/node ${fixture.runtimeRoot}/current/server/src/index.ts --port 18787`,
        },
      ]);
    });

    const summary = await fixture.run();
    assert.ok(calls >= 2);
    assert.deepEqual(summary.plan.builds, []);
    assert.deepEqual(summary.removed.builds, []);
    const entry = entryOf(summary, old.name);
    assert.equal(entry?.action, 'protected');
    assert.ok(entry?.reasons.includes('runtime_instance_running'));
    assert.ok(existsSync(old.dir));
    assert.ok(existsSync(path.join(fixture.runtimeRoot, 'deps', 'depsOldKey01')));
    assert.ok(existsSync(path.join(fixture.runtimeRoot, 'node', oldNodeKey)));
  });
});

test('GC conservatively skips deps/node and protects builds when a live instance record is unverified', async () => {
  type Case = {
    label: string;
    write?: 'malformed' | Record<string, unknown>;
    snapshot: 'stable' | 'pid' | 'empty';
  };
  const cases: Case[] = [
    { label: 'missing server.json with stable-link process', snapshot: 'stable' },
    { label: 'malformed server.json', write: 'malformed', snapshot: 'empty' },
    { label: 'record without runtimeBuildKey', write: instanceRecord(undefined), snapshot: 'pid' },
    { label: 'record with unknown buildKey', write: instanceRecord('missingKey01'), snapshot: 'pid' },
    {
      label: 'record platform mismatch',
      write: instanceRecord('buildkey001', { runtimePlatform: 'linux' }),
      snapshot: 'pid',
    },
    {
      label: 'record launcher mismatch',
      write: instanceRecord('buildkey001', { runtimeLauncher: 'electron' }),
      snapshot: 'pid',
    },
  ];
  for (const item of cases) {
    await withFixture(async (fixture) => {
      fixture.makeNode();
      fixture.makeDeps({ key: 'depsKey0001' });
      const build = fixture.makeBuild();
      if (item.write === 'malformed') {
        writeFileSync(path.join(fixture.home, 'server.json'), '{not-json');
      } else if (item.write) {
        writeInstance(fixture, item.write);
      }
      const pidCommand = `/usr/bin/node /somewhere/hermit-server.js`;
      const stableCommand = `/usr/local/bin/node ${fixture.runtimeRoot}/current/server/src/index.ts`;
      fixture.setSnapshot(
        item.snapshot === 'empty'
          ? new Map()
          : makeSnapshot(
              item.snapshot === 'stable'
                ? [{ pid: 8888, command: stableCommand }]
                : [{ pid: 8888, command: pidCommand }],
            ),
      );

      const summary = await fixture.run();
      assert.ok(summary.skippedReasons.includes('unverified_present'), item.label);
      assert.deepEqual(summary.removed.builds, [], item.label);
      assert.deepEqual(summary.removed.deps, [], item.label);
      assert.deepEqual(summary.removed.nodes, [], item.label);
      const buildEntry = entryOf(summary, build.name);
      assert.equal(buildEntry?.action, 'protected', item.label);
      assert.ok(buildEntry?.reasons.includes('runtime_instance_unverified'), item.label);
      const depsEntry = entryOf(summary, 'deps/depsKey0001');
      assert.ok(depsEntry?.reasons.includes('unverified_present'), item.label);
      const nodeEntry = entryOf(summary, `node/${DEFAULT_NODE_KEY}`);
      assert.ok(nodeEntry?.reasons.includes('unverified_present'), item.label);
      assert.ok(existsSync(build.dir), item.label);
      assert.ok(existsSync(path.join(fixture.runtimeRoot, 'deps', 'depsKey0001')), item.label);
      assert.ok(existsSync(path.join(fixture.runtimeRoot, 'node', DEFAULT_NODE_KEY)), item.label);
    });
  }
});

test('GC treats a stale valid server.json from a dead pid as inactive when no stable-link server runs', async () => {
  await withFixture(async (fixture) => {
    fixture.makeNode();
    fixture.makeDeps({ key: 'depsKey0001' });
    const build = fixture.makeBuild();
    writeInstance(fixture, instanceRecord('buildkey001'));
    fixture.setSnapshot(new Map());
    const summary = await fixture.run();
    assert.deepEqual(summary.removed.builds, [build.name]);
    assert.deepEqual(summary.removed.deps, ['deps/depsKey0001']);
    assert.deepEqual(summary.removed.nodes, [`node/${DEFAULT_NODE_KEY}`]);
    assert.equal(existsSync(build.dir), false);
  });
});

test('GC pre-delete revalidation treats a newly unreadable server.json as unverified and keeps deps/node', async () => {
  await withFixture(async (fixture) => {
    const oldNodeKey = 'node-22.0.0-darwin-arm64';
    fixture.makeNode({ nodeVersion: '22.0.0' });
    fixture.makeDeps({ key: 'depsOldKey01' });
    const old = fixture.makeBuild({
      buildId: 'desktop@1.0.0',
      buildKey: 'oldbuild001',
      depsKey: 'depsOldKey01',
      nodeKey: oldNodeKey,
      nodeVersion: '22.0.0',
    });
    let calls = 0;
    fixture.setSnapshotFactory(async () => {
      calls += 1;
      if (calls === 1) return new Map();
      writeFileSync(path.join(fixture.home, 'server.json'), '{broken');
      return new Map();
    });
    const summary = await fixture.run();
    assert.deepEqual(summary.removed.builds, []);
    assert.deepEqual(summary.removed.deps, []);
    assert.deepEqual(summary.removed.nodes, []);
    const buildEntry = entryOf(summary, old.name);
    assert.equal(buildEntry?.action, 'protected');
    assert.ok(buildEntry?.reasons.includes('runtime_instance_unverified'));
    assert.ok(summary.skippedReasons.includes('unverified_present'));
    assert.ok(entryOf(summary, 'deps/depsOldKey01')?.reasons.includes('unverified_present'));
    assert.ok(entryOf(summary, `node/${oldNodeKey}`)?.reasons.includes('unverified_present'));
    assert.ok(existsSync(old.dir));
    assert.ok(existsSync(path.join(fixture.runtimeRoot, 'deps', 'depsOldKey01')));
    assert.ok(existsSync(path.join(fixture.runtimeRoot, 'node', oldNodeKey)));
  });
});
