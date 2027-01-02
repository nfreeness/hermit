import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { ProcessSnapshot } from '../../packages/platform/src/identity.ts';
import type { RuntimeGcEntry, RuntimeGcSummary } from '../../packages/runtime/src/gc.ts';
import { nodeKeyFor } from '../../packages/runtime/src/manifest.ts';
import type { UpgradeStateV1 } from '../../packages/runtime/src/upgradePolicy.ts';
import {
  DEFAULT_NODE_KEY,
  DEFAULT_NODE_VERSION,
  GC_NOW,
  GC_OLD,
  GC_RECENT,
  createGcFixture,
  makeSupervisorState,
  rollbackTargetFor,
  type FixtureRelease,
  type GcFixture,
  type MakeRoleReleaseOptions,
} from './fixtures/runtimeGcFixture.ts';

function withFixture(fn: (fixture: GcFixture) => Promise<void> | void): Promise<void> {
  const fixture = createGcFixture();
  return Promise.resolve(fn(fixture)).finally(() => fixture.cleanup());
}

function snapshotOf(pids: number[]): ProcessSnapshot {
  const map = new Map<number, ProcessSnapshot extends Map<number, infer V> ? V : never>();
  for (const pid of pids) {
    map.set(pid, {
      pid,
      ppid: 1,
      groupId: pid,
      identity: {
        startToken: '2027-01-01T00:00:00.000Z',
        startedAtMs: Date.parse('2027-01-01T00:00:00.000Z'),
        command: `test-process-${pid}`,
      },
    });
  }
  return map;
}

let keySeq = 0;
function uniqueKey(prefix: string): string {
  keySeq += 1;
  return `${prefix}${String(keySeq).padStart(6, '0')}`;
}

function makeRelease(fixture: GcFixture, options: MakeRoleReleaseOptions = {}): FixtureRelease {
  const n = uniqueKey('k').slice(1);
  return fixture.makeRoleRelease({
    buildId: `desktop@1.${n}.0`,
    version: `1.${n}.0`,
    keys: {
      supervisorBuildKey: uniqueKey('sup'),
      apiBuildKey: uniqueKey('api'),
      webBuildKey: uniqueKey('web'),
      runnerBuildKey: uniqueKey('run'),
      releaseBuildKey: uniqueKey('rel'),
    },
    depsKey: uniqueKey('deps'),
    nodeVersion: DEFAULT_NODE_VERSION,
    ...options,
  });
}

function descriptorFor(_fixture: GcFixture, release: FixtureRelease) {
  return {
    buildKey: release.keys.releaseBuildKey,
    depsKey: String(release.anchor?.marker.depsKey ?? 'depsKey0001'),
    buildId: release.buildId,
    appVersion: release.version,
    builtAt: release.builtAt,
    platform: release.platform,
    arch: release.arch,
    runtimeDir: `runtime/${release.anchor?.name}`,
  };
}

function activeUpgrade(fixture: GcFixture, release: FixtureRelease): UpgradeStateV1 {
  return {
    version: 1,
    active: { ...descriptorFor(fixture, release), observedAt: '2027-01-01T00:00:00.000Z' },
    pending: null,
  };
}

function pendingUpgrade(
  fixture: GcFixture,
  active: FixtureRelease | null,
  target: FixtureRelease,
  status: 'pending' | 'backoff' | 'paused',
  fallback?: FixtureRelease,
): UpgradeStateV1 {
  return {
    version: 1,
    active: active ? { ...descriptorFor(fixture, active), observedAt: '2027-01-01T00:00:00.000Z' } : null,
    pending: {
      target: { ...descriptorFor(fixture, target), runtimeDir: `runtime/${target.anchor?.name}` },
      status,
      attempts: 1,
      nextEligibleAt: status === 'backoff' ? '2027-01-02T00:00:00.000Z' : null,
      registeredAt: '2027-01-01T00:00:00.000Z',
      registeredBy: { appVersion: target.version, pid: 1234 },
      notified: true,
      ...(fallback ? { fallback: { ...descriptorFor(fixture, fallback) } } : {}),
    },
  };
}

function setupActive(fixture: GcFixture, options: MakeRoleReleaseOptions = {}): FixtureRelease {
  const active = makeRelease(fixture, options);
  fixture.writeSupervisor(makeSupervisorState(fixture.runtimeRoot, active));
  fixture.writeUpgrade(activeUpgrade(fixture, active));
  fixture.setSnapshot(new Map());
  return active;
}

function entryOf(summary: RuntimeGcSummary, name: string): RuntimeGcEntry | undefined {
  return summary.entries.find((entry) => entry.name === name);
}

function runRole(fixture: GcFixture, overrides: Parameters<GcFixture['run']>[0] = {}): Promise<RuntimeGcSummary> {
  return fixture.run({ roleLayout: true, graceMs: 0, ...overrides });
}

function runtimePath(fixture: GcFixture, rel: string): string {
  return path.join(fixture.runtimeRoot, ...rel.split('/'));
}

test('F4a off keeps the legacy path: does not scan role roots, roles namespace or read supervisor.json', async () => {
  await withFixture(async (fixture) => {
    const active = setupActive(fixture);
    const extra = makeRelease(fixture);
    fixture.writeSupervisorRaw('{not-json');
    const summary = await fixture.run({ roleLayout: false, graceMs: 0 });
    assert.equal(summary.roleLayout, false);
    assert.deepEqual(summary.removed.roles, { api: [], web: [], runner: [], deps: [], node: [], generations: [] });
    assert.deepEqual(summary.plan.roles, { api: [], web: [], runner: [], deps: [], node: [], generations: [] });
    assert.ok(existsSync(active.anchor!.dir));
    assert.ok(existsSync(extra.api!.dir));
    assert.ok(existsSync(extra.web!.dir));
    assert.ok(existsSync(extra.runner!.dir));
    assert.ok(existsSync(runtimePath(fixture, 'roles')));
    const top = entryOf(summary, 'api');
    assert.equal(top?.action, 'skipped');
    assert.deepEqual(top?.reasons, ['unknown']);
    const rolesEntry = entryOf(summary, 'roles');
    assert.equal(rolesEntry?.action, 'skipped');
  });
});

test('F4a on protects active release anchor and role dirs, reclaims unreferenced release and its role deps/node', async () => {
  await withFixture(async (fixture) => {
    fixture.makeDeps({ key: 'depsKey0001' });
    fixture.makeNode();
    const active = setupActive(fixture);
    const extra = makeRelease(fixture, { nodeVersion: '24.26.0' });
    const summary = await runRole(fixture);
    assert.equal(summary.skipped, null);
    assert.equal(summary.roleLayout, true);
    assert.equal(existsSync(active.anchor!.dir), true);
    assert.equal(existsSync(active.api!.dir), true);
    assert.equal(existsSync(active.web!.dir), true);
    assert.equal(existsSync(active.runner!.dir), true);
    for (const rel of [`api/${active.api!.name}`, `web/${active.web!.name}`, `runner/${active.runner!.name}`]) {
      const entry = entryOf(summary, rel);
      assert.ok(entry?.reasons.includes('upgrade_active'), `${rel}: ${entry?.reasons.join(',')}`);
      assert.ok(entry?.reasons.includes('supervisor_active_release'), `${rel}: ${entry?.reasons.join(',')}`);
    }
    assert.equal(entryOf(summary, `roles/deps/${active.depsKey}`)?.action, 'protected');
    assert.equal(entryOf(summary, `roles/node/${active.nodeKey}`)?.action, 'protected');
    assert.deepEqual(summary.removed.builds, [extra.anchor!.name]);
    assert.deepEqual([...summary.removed.roles.api], [`api/${extra.api!.name}`]);
    assert.deepEqual([...summary.removed.roles.web], [`web/${extra.web!.name}`]);
    assert.deepEqual([...summary.removed.roles.runner], [`runner/${extra.runner!.name}`]);
    assert.deepEqual(summary.removed.roles.deps, [`roles/deps/${extra.depsKey}`]);
    assert.ok(existsSync(extra.anchor!.dir) === false);
    assert.ok(existsSync(extra.api!.dir) === false);
    assert.ok(existsSync(extra.web!.dir) === false);
    assert.ok(existsSync(extra.runner!.dir) === false);
    assert.ok(existsSync(runtimePath(fixture, `roles/deps/${extra.depsKey}`)) === false);
    // Legacy top-level namespaces remain derived from the retained anchor marker.
    assert.equal(entryOf(summary, 'deps/depsKey0001')?.action, 'protected');
    assert.equal(entryOf(summary, `node/${DEFAULT_NODE_KEY}`)?.action, 'protected');
    // Counts are role-aware and do not double count namespaces.
    assert.equal(summary.counts.removedBuilds, 1);
    assert.equal(summary.counts.removedDeps, 0);
    assert.equal(summary.counts.removedNodes, 0);
    assert.equal(summary.counts.roles.removed.api, 1);
    assert.equal(summary.counts.roles.removed.web, 1);
    assert.equal(summary.counts.roles.removed.runner, 1);
    assert.equal(summary.counts.roles.removed.deps, 1);
    assert.equal(summary.counts.roles.removed.node, 1);
    assert.equal(summary.counts.roles.protected.api, 1);
    assert.equal(summary.counts.roles.protected.deps, 1);
  });
});

for (const status of ['backoff', 'paused'] as const) {
  test(`upgrade pending (${status}) and fallback anchors protect their role directories`, async () => {
    await withFixture(async (fixture) => {
      const active = makeRelease(fixture);
      const pending = makeRelease(fixture);
      const fallback = makeRelease(fixture);
      fixture.writeSupervisor(makeSupervisorState(fixture.runtimeRoot, active));
      fixture.writeUpgrade(pendingUpgrade(fixture, active, pending, status, fallback));
      fixture.setSnapshot(new Map());
      const summary = await runRole(fixture);
      const reason = status === 'backoff' ? 'upgrade_pending_backoff' : 'upgrade_pending_paused';
      for (const release of [pending, fallback]) {
        const expected = release === pending ? reason : 'upgrade_fallback';
        assert.equal(entryOf(summary, release.anchor!.name)?.action, 'protected');
        assert.ok(entryOf(summary, release.anchor!.name)?.reasons.includes(expected));
        for (const role of [release.api!, release.web!, release.runner!]) {
          const entry = entryOf(summary, role.relName);
          assert.equal(entry?.action, 'protected', role.relName);
          assert.ok(entry?.reasons.includes(expected), `${role.relName}: ${entry?.reasons.join(',')}`);
        }
        assert.equal(entryOf(summary, `roles/deps/${release.depsKey}`)?.action, 'protected');
        assert.equal(entryOf(summary, `roles/node/${release.nodeKey}`)?.action, 'protected');
      }
    });
  });
}

test('upgrade.json corruption protects every anchor and role and skips roles deps/node', async () => {
  await withFixture(async (fixture) => {
    const active = setupActive(fixture);
    const extra = makeRelease(fixture);
    fixture.writeUpgradeRaw('{broken');
    const summary = await runRole(fixture);
    for (const release of [active, extra]) {
      assert.ok(entryOf(summary, release.anchor!.name)?.reasons.includes('upgrade_state_invalid'));
      for (const role of [release.api!, release.web!, release.runner!]) {
        assert.equal(entryOf(summary, role.relName)?.action, 'protected');
        assert.ok(entryOf(summary, role.relName)?.reasons.includes('upgrade_state_invalid'));
      }
    }
    assert.equal(entryOf(summary, `roles/deps/${extra.depsKey}`)?.action, 'skipped');
    assert.equal(entryOf(summary, `roles/node/${extra.nodeKey}`)?.action, 'skipped');
    assert.ok(summary.skippedReasons.includes('upgrade_state_invalid'));
    assert.ok(summary.skippedReasons.includes('unverified_present'));
    assert.equal(existsSync(extra.api!.dir), true);
  });
});

test('rollbackTarget protects only itself beyond grace: anchor, api, web, manifest runner and role deps/node', async () => {
  await withFixture(async (fixture) => {
    const active = makeRelease(fixture);
    const rollback = makeRelease(fixture);
    const garbage = makeRelease(fixture);
    fixture.writeSupervisor(
      makeSupervisorState(fixture.runtimeRoot, active, {
        api: {
          apiBootId: 'apiboot0001',
          pid: process.pid,
          buildKey: active.keys.apiBuildKey,
          state: 'ready',
          rollbackTarget: rollbackTargetFor(rollback),
          startedAt: '2027-01-01T00:00:01.000Z',
        },
      }),
    );
    fixture.writeUpgrade(activeUpgrade(fixture, active));
    fixture.setSnapshot(new Map());
    const summary = await runRole(fixture, { graceMs: 7 * 24 * 60 * 60 * 1000 });
    assert.equal(entryOf(summary, rollback.anchor!.name)?.action, 'protected');
    assert.ok(entryOf(summary, rollback.anchor!.name)?.reasons.includes('rollback_target'));
    for (const role of [rollback.api!, rollback.web!, rollback.runner!]) {
      assert.equal(entryOf(summary, role.relName)?.action, 'protected', role.relName);
      assert.ok(entryOf(summary, role.relName)?.reasons.includes('rollback_target'));
    }
    assert.equal(entryOf(summary, `roles/deps/${rollback.depsKey}`)?.action, 'protected');
    assert.equal(entryOf(summary, `roles/node/${rollback.nodeKey}`)?.action, 'protected');
    // Garbage is far beyond grace and not referenced; it is reclaimed normally.
    const garbageApi = summary.entries.find((e) => e.name === garbage.api!.relName);
    assert.equal(garbageApi?.action, 'removed');
    assert.equal(existsSync(garbage.api!.dir), false);
  });
});

test('live supervisor generations protect trial/active/draining/unresponsive runner dirs and generations; empty runners has no hits', async () => {
  await withFixture(async (fixture) => {
    const active = makeRelease(fixture, { roles: ['api', 'web'] });
    const runners: Array<{ gen: number; state: string; release: FixtureRelease }> = [];
    for (const [index, state] of ['trial', 'active', 'draining', 'unresponsive'].entries()) {
      const release = makeRelease(fixture, {
        roles: ['runner'],
        anchor: false,
        ensureRolesDeps: false,
        ensureRolesNode: false,
      });
      runners.push({ gen: 20 + index, state, release });
      fixture.makeGeneration(20 + index);
    }
    fixture.writeSupervisor(
      makeSupervisorState(fixture.runtimeRoot, active, {
        runners: runners.map((item) => ({
          generation: item.gen,
          state: item.state,
          buildKey: item.release.keys.runnerBuildKey,
        })),
      }),
    );
    fixture.writeUpgrade(activeUpgrade(fixture, active));
    fixture.setSnapshot(new Map());
    const summary = await runRole(fixture);
    for (const item of runners) {
      const genName = `runner/${item.gen}`;
      assert.equal(entryOf(summary, genName)?.action, 'protected', genName);
      assert.ok(entryOf(summary, genName)?.reasons.includes(`runner_${item.state}`));
      assert.equal(entryOf(summary, item.release.runner!.relName)?.action, 'protected');
      assert.ok(entryOf(summary, item.release.runner!.relName)?.reasons.includes(`runner_${item.state}`));
      assert.ok(existsSync(path.join(fixture.home, 'runner', String(item.gen))));
    }
  });
});

test('retired/dead generations require outbox cleared, interrupted acked, no active export and expired grace', async () => {
  await withFixture(async (fixture) => {
    const active = makeRelease(fixture, { roles: ['api', 'web'] });
    const specs: Array<{
      gen: number;
      state: 'retired' | 'dead';
      setup: (release: FixtureRelease) => void;
      action: 'remove' | 'protected';
      reason?: string;
    }> = [];
    let nextGen = 30;
    const add = (
      state: 'retired' | 'dead',
      setup: (fixture: GcFixture, release: FixtureRelease, gen: number) => void,
      action: 'remove' | 'protected',
      reason?: string,
    ): void => {
      specs.push({ gen: nextGen++, state, setup: () => {}, action, reason });
      const spec = specs[specs.length - 1]!;
      spec.setup = (release) => setup(fixture, release, spec.gen);
    };
    add(
      'retired',
      (fx, _release, gen) => {
        fx.makeGeneration(gen);
      },
      'remove',
    );
    add(
      'dead',
      (fx, _release, gen) => {
        fx.makeGeneration(gen, { outbox: '{"seq":1}\n' });
      },
      'protected',
      'runner_outbox_pending',
    );
    add(
      'retired',
      (fx, _release, gen) => {
        fx.makeGeneration(gen, { outbox: '' });
      },
      'remove',
    );
    add(
      'retired',
      (fx, _release, gen) => {
        fx.makeGeneration(gen, { interrupted: [{ eventId: 'e1', ackedAt: null }] });
      },
      'protected',
      'runner_interrupted_unacked',
    );
    add(
      'dead',
      (fx, _release, gen) => {
        fx.makeGeneration(gen, { interrupted: [{ eventId: 'e1', ackedAt: '2027-01-01T00:00:00.000Z' }] });
      },
      'remove',
    );
    add(
      'retired',
      (fx, _release, gen) => {
        fx.makeGeneration(gen, { interrupted: '{broken' });
      },
      'protected',
      'runner_interrupted_unreadable',
    );
    add(
      'retired',
      (fx, _release, gen) => {
        fx.makeGeneration(gen, { old: false, mtime: GC_RECENT });
      },
      'protected',
      'grace',
    );
    const liveExportGen = nextGen++;
    specs.push({
      gen: liveExportGen,
      state: 'retired',
      setup: () => {},
      action: 'protected',
      reason: 'runner_export_ref',
    });

    const releases = new Map<number, FixtureRelease>();
    for (const spec of specs) {
      const release = makeRelease(fixture, {
        roles: ['runner'],
        anchor: false,
        ensureRolesDeps: false,
        ensureRolesNode: false,
      });
      releases.set(spec.gen, release);
      spec.setup(release);
    }
    const exportedOnly = makeRelease(fixture, {
      roles: ['runner'],
      anchor: false,
      ensureRolesDeps: false,
      ensureRolesNode: false,
    });
    releases.set(liveExportGen, exportedOnly);
    fixture.makeGeneration(liveExportGen);
    const byGen = new Map(specs.map((spec) => [spec.gen, spec]));
    fixture.writeSupervisor(
      makeSupervisorState(fixture.runtimeRoot, active, {
        activeExports: ['legacy-export', String(liveExportGen)],
        runners: specs.map((spec) => ({
          generation: spec.gen,
          state: spec.state,
          buildKey: releases.get(spec.gen)!.keys.runnerBuildKey,
        })),
      }),
    );
    fixture.writeUpgrade(activeUpgrade(fixture, active));
    fixture.setSnapshot(new Map());

    const summary = await runRole(fixture, { graceMs: 7 * 24 * 60 * 60 * 1000 });
    for (const spec of specs) {
      const genName = `runner/${spec.gen}`;
      const entry = entryOf(summary, genName);
      if (spec.reason) assert.ok(entry?.reasons.includes(spec.reason), `${genName}: ${entry?.reasons.join(',')}`);
      const runnerRole = releases.get(spec.gen)!.runner!;
      const roleEntry = entryOf(summary, runnerRole.relName);
      if (spec.action === 'remove') {
        assert.equal(entry?.action === 'removed' || entry?.action === 'remove', true);
        assert.equal(existsSync(path.join(fixture.home, 'runner', String(spec.gen))), false);
        assert.equal(
          entryOf(summary, runnerRole.relName)?.action === 'remove' || roleEntry?.action === 'removed',
          true,
        );
        assert.equal(existsSync(runnerRole.dir), false, runnerRole.relName);
      } else {
        assert.equal(entry?.action, 'protected', `${genName}: ${entry?.reasons.join(',')}`);
        assert.equal(existsSync(path.join(fixture.home, 'runner', String(spec.gen))), true, genName);
        assert.equal(roleEntry?.action, 'protected', `${genName}: ${runnerRole.relName}`);
        assert.ok(roleEntry?.reasons.includes('runner_generation'), `${genName}: ${roleEntry?.reasons.join(',')}`);
        assert.equal(existsSync(runnerRole.dir), true);
      }
    }
    assert.ok(summary.removed.roles.generations.includes(`runner/${byGen.get(30)!.gen}`));
    assert.equal(summary.counts.roles.removed.generations, 3);
    assert.equal(entryOf(summary, `runner/${liveExportGen}`)?.reasons.includes('runner_export_ref'), true);
  });
});

test('invalid activeExports shape protects every retired/dead generation but not live ones', async () => {
  await withFixture(async (fixture) => {
    const active = makeRelease(fixture, { roles: ['api', 'web'] });
    const liveRunner = makeRelease(fixture, {
      roles: ['runner'],
      anchor: false,
      ensureRolesDeps: false,
      ensureRolesNode: false,
    });
    const retiredRunner = makeRelease(fixture, {
      roles: ['runner'],
      anchor: false,
      ensureRolesDeps: false,
      ensureRolesNode: false,
    });
    fixture.makeGeneration(40);
    fixture.makeGeneration(41);
    fixture.writeSupervisor(
      makeSupervisorState(fixture.runtimeRoot, active, {
        activeExports: 'not-an-array',
        runners: [
          { generation: 40, state: 'retired', buildKey: retiredRunner.keys.runnerBuildKey },
          { generation: 41, state: 'active', buildKey: liveRunner.keys.runnerBuildKey },
        ],
      }),
    );
    fixture.writeUpgrade(activeUpgrade(fixture, active));
    fixture.setSnapshot(new Map());
    const summary = await runRole(fixture);
    assert.equal(entryOf(summary, 'runner/40')?.action, 'protected');
    assert.ok(entryOf(summary, 'runner/40')?.reasons.includes('runner_active_exports_unknown'));
    assert.equal(entryOf(summary, 'runner/41')?.action, 'protected');
    assert.ok(entryOf(summary, 'runner/41')?.reasons.includes('runner_active'));
  });
});

test('generation deletion failure is deferred, keeps the generation and retains its runner role reference', async () => {
  await withFixture(async (fixture) => {
    const active = makeRelease(fixture, { roles: ['api', 'web'] });
    const runner = makeRelease(fixture, {
      roles: ['runner'],
      anchor: false,
      ensureRolesDeps: false,
      ensureRolesNode: false,
    });
    const genDir = fixture.makeGeneration(50);
    fixture.writeSupervisor(
      makeSupervisorState(fixture.runtimeRoot, active, {
        runners: [{ generation: 50, state: 'retired', buildKey: runner.keys.runnerBuildKey }],
      }),
    );
    fixture.writeUpgrade(activeUpgrade(fixture, active));
    fixture.setSnapshot(new Map());
    const base = fixture.removeTreeOriginal;
    fixture.setRemoveTree(async (target, options) => {
      if (target === genDir) return { ok: false, attempts: 3, reason: 'busy', code: 'EBUSY' };
      return base(target, options);
    });
    const summary = await runRole(fixture);
    const genEntry = entryOf(summary, 'runner/50');
    assert.equal(genEntry?.action, 'deferred');
    assert.deepEqual(genEntry?.reasons, ['busy']);
    assert.equal(existsSync(genDir), true);
    const roleEntry = entryOf(summary, runner.runner!.relName);
    assert.equal(roleEntry?.action, 'protected');
    assert.ok(roleEntry?.reasons.includes('runner_generation'));
    assert.equal(existsSync(runner.runner!.dir), true);
    assert.ok(summary.removed.roles.generations.length === 0);
    const failed = fixture.logs.find((event) => event.msg === 'runtime_gc_entry_failed');
    assert.deepEqual(failed?.data, {
      kind: 'generation',
      name: 'runner/50',
      role: 'runner',
      generation: 50,
      reason: 'busy',
      result: 'deferred',
    });
    assert.equal(summary.counts.roles.deferred.generations, 1);
  });
});

test('roles deps/node namespaces are derived separately from legacy top-level deps/node', async () => {
  await withFixture(async (fixture) => {
    const roleActiveKey = uniqueKey('roleA');
    const legacyKey = uniqueKey('legA');
    const active = makeRelease(fixture, {
      depsKey: roleActiveKey,
      anchorDepsKey: legacyKey,
      nodeVersion: '24.25.0',
      anchorNodeKey: nodeKeyFor('24.25.0', 'darwin', 'arm64'),
    });
    // Same keys in both namespaces independently.
    fixture.makeDeps({ key: legacyKey });
    fixture.makeDeps({ key: roleActiveKey });
    fixture.makeNode({ nodeVersion: '24.25.0' });
    fixture.makeRoleDeps({ key: legacyKey });
    fixture.makeRoleNode({ nodeVersion: '24.25.0' });
    const garbage = makeRelease(fixture, {
      roles: ['api', 'web', 'runner'],
      depsKey: uniqueKey('roleG'),
      anchorDepsKey: legacyKey,
    });
    fixture.writeSupervisor(makeSupervisorState(fixture.runtimeRoot, active));
    fixture.writeUpgrade(activeUpgrade(fixture, active));
    fixture.setSnapshot(new Map());
    const summary = await runRole(fixture);
    // Roles namespace: protected only by role markers/manifests of retained releases.
    assert.equal(entryOf(summary, `roles/deps/${roleActiveKey}`)?.action, 'protected');
    assert.equal(entryOf(summary, `roles/deps/${legacyKey}`)?.action, 'removed');
    assert.equal(entryOf(summary, `roles/node/${nodeKeyFor('24.25.0', 'darwin', 'arm64')}`)?.action, 'protected');
    // Legacy namespace: protected by retained anchor marker, not by role markers.
    assert.equal(entryOf(summary, `deps/${legacyKey}`)?.action, 'protected');
    assert.equal(entryOf(summary, `deps/${roleActiveKey}`)?.action, 'removed');
    assert.equal(entryOf(summary, `node/${nodeKeyFor('24.25.0', 'darwin', 'arm64')}`)?.action, 'protected');
    // Garbage release fully reclaimed including its own role namespace keys.
    assert.equal(entryOf(summary, `roles/deps/${garbage.depsKey}`)?.action, 'removed');
    assert.equal(existsSync(runtimePath(fixture, `roles/deps/${legacyKey}`)), false);
    assert.equal(existsSync(runtimePath(fixture, `deps/${roleActiveKey}`)), false);
    assert.equal(existsSync(runtimePath(fixture, `deps/${legacyKey}`)), true);
    assert.equal(existsSync(runtimePath(fixture, `roles/deps/${roleActiveKey}`)), true);
  });
});

for (const kind of ['missing', 'corrupt', 'bad-shape', 'unmappable-runner'] as const) {
  test(`conservative skip on supervisor.json ${kind}: protects roles and skips roles deps/node`, async () => {
    await withFixture(async (fixture) => {
      const active = makeRelease(fixture);
      const extra = makeRelease(fixture);
      const legacy = fixture.makeBuild({ buildId: 'desktop@0.9.0', buildKey: uniqueKey('oldb') });
      if (kind === 'corrupt') fixture.writeSupervisorRaw('{oops');
      else if (kind === 'bad-shape') {
        fixture.writeSupervisor(makeSupervisorState(fixture.runtimeRoot, active, { api: 'not-an-object' }));
      } else if (kind === 'unmappable-runner') {
        fixture.writeSupervisor(
          makeSupervisorState(fixture.runtimeRoot, active, {
            runners: [{ generation: 1, state: 'trial', buildKey: uniqueKey('nomatch') }],
          }),
        );
      }
      fixture.writeUpgrade(activeUpgrade(fixture, active));
      fixture.setSnapshot(new Map());
      const summary = await runRole(fixture);
      assert.equal(summary.skipped, null);
      assert.ok(summary.skippedReasons.includes('runtime_instance_unverified'));
      assert.ok(summary.skippedReasons.includes('unverified_present'));
      for (const release of [active, extra]) {
        assert.equal(entryOf(summary, release.anchor!.name)?.action, 'protected', release.anchor!.name);
        assert.ok(entryOf(summary, release.anchor!.name)?.reasons.includes('runtime_instance_unverified'));
        for (const role of [release.api!, release.web!, release.runner!]) {
          assert.equal(entryOf(summary, role.relName)?.action, 'protected', role.relName);
          assert.ok(entryOf(summary, role.relName)?.reasons.includes('runtime_instance_unverified'));
        }
        assert.equal(entryOf(summary, `roles/deps/${release.depsKey}`)?.action, 'skipped');
        assert.ok(entryOf(summary, `roles/deps/${release.depsKey}`)?.reasons.includes('unverified_present'));
        assert.equal(entryOf(summary, `roles/node/${release.nodeKey}`)?.action, 'skipped');
      }
      assert.ok(existsSync(extra.api!.dir));
      assert.ok(existsSync(extra.web!.dir));
      assert.ok(existsSync(extra.runner!.dir));
      // Old-format unreferenced build is still handled by legacy rules.
      assert.equal(entryOf(summary, legacy.name)?.action, 'removed');
      const skippedLogs = fixture.logs.filter((event) => event.msg === 'runtime_gc_skipped');
      assert.ok(skippedLogs.some((event) => event.data?.reason === 'runtime_instance_unverified'));
      assert.ok(skippedLogs.some((event) => event.data?.reason === 'unverified_present'));
      // Dry-run has the same summary fields and emits no GC events.
      fixture.logs.length = 0;
      const dry = await runRole(fixture, { dryRun: true });
      assert.ok(dry.skippedReasons.includes('runtime_instance_unverified'));
      assert.ok(dry.skippedReasons.includes('unverified_present'));
      assert.equal(fixture.logs.length, 0);
    });
  });
}

test('unverifiable role builds skip roles deps/node and stay on disk; missing marker keys are conservative', async () => {
  await withFixture(async (fixture) => {
    const active = setupActive(fixture);
    const brokenStructure = makeRelease(fixture, { apiStructure: false });
    const badMarker = makeRelease(fixture, {
      omitWebMarker: undefined,
      webMarkerRaw: JSON.stringify({ format: 1, role: 'web', webBuildKey: 'wrongKey000001' }),
    });
    const escaping = makeRelease(fixture, {
      apiExtraSymlink: { path: 'server/escape', target: path.join(fixture.root, 'outside-target') },
    });
    const missingDepsKey = makeRelease(fixture, {
      apiMarkerRaw: JSON.stringify({
        format: 1,
        role: 'api',
        apiBuildKey: 'apiBuildKey000001',
        nodeKey: DEFAULT_NODE_KEY,
        buildId: 'desktop@1.0.0',
        appVersion: '1.0.0',
        builtAt: '2026-12-01T00:00:00.000Z',
        releaseBuildKey: 'releaseBuildKey0001',
        platform: 'darwin',
        arch: 'arm64',
      }),
    });
    const summary = await runRole(fixture);
    assert.ok(summary.skippedReasons.includes('unverified_present'));
    const invalid: Array<{ release: FixtureRelease; role: NonNullable<FixtureRelease['api']>; detail?: string }> = [
      { release: brokenStructure, role: brokenStructure.api!, detail: 'structure_incomplete' },
      { release: badMarker, role: badMarker.web!, detail: 'marker_invalid' },
      { release: escaping, role: escaping.api!, detail: 'symlink_escape' },
      { release: missingDepsKey, role: missingDepsKey.api!, detail: 'marker_invalid' },
    ];
    for (const item of invalid) {
      const entry = entryOf(summary, item.role.relName);
      assert.equal(entry?.action, 'skipped', item.role.relName);
      assert.ok(entry?.reasons.includes('unverified'), item.role.relName);
      if (item.detail)
        assert.ok(entry?.reasons.includes(item.detail), `${item.role.relName}: ${entry?.reasons.join(',')}`);
      assert.equal(existsSync(item.role.dir), true, item.role.relName);
    }
    for (const release of [brokenStructure, badMarker, escaping, missingDepsKey]) {
      assert.equal(
        existsSync(release.api!.dir) || existsSync(release.web!.dir) || existsSync(release.runner!.dir),
        true,
      );
    }
    // roles deps/node are skipped for every verified candidate.
    for (const release of [active, brokenStructure, badMarker, escaping, missingDepsKey]) {
      assert.equal(entryOf(summary, `roles/deps/${release.depsKey}`)?.action, 'skipped');
      assert.equal(entryOf(summary, `roles/node/${release.nodeKey}`)?.action, 'skipped');
    }
  });
});

test('dry-run plans role removals and reasons without writing disk or emitting logs; real logs are redacted and count roles', async () => {
  await withFixture(async (fixture) => {
    const token = 'tok-b4-role-secret-123456';
    writeFileSync(path.join(fixture.home, 'token'), `${token}\n`);
    const active = setupActive(fixture);
    const garbage = makeRelease(fixture);
    const dry = await runRole(fixture, { dryRun: true });
    assert.equal(fixture.logs.length, 0);
    assert.equal(dry.roleLayout, true);
    assert.equal(dry.dryRun, true);
    assert.equal(existsSync(garbage.api!.dir), true);
    assert.equal(existsSync(runtimePath(fixture, '.locks/gc.lock')), false);
    assert.deepEqual(dry.removed.roles, { api: [], web: [], runner: [], deps: [], node: [], generations: [] });
    assert.deepEqual(dry.plan.roles.api, [`api/${garbage.api!.name}`]);
    assert.deepEqual(dry.plan.roles.web, [`web/${garbage.web!.name}`]);
    assert.deepEqual(dry.plan.roles.runner, [`runner/${garbage.runner!.name}`]);
    assert.deepEqual(dry.plan.roles.deps, [`roles/deps/${garbage.depsKey}`]);
    assert.ok(dry.plan.builds.includes(garbage.anchor!.name));
    const activeApi = entryOf(dry, `api/${active.api!.name}`);
    assert.equal(activeApi?.action, 'protected');
    assert.ok(activeApi?.reasons.includes('upgrade_active'));
    const garbageApi = entryOf(dry, `api/${garbage.api!.name}`);
    assert.equal(garbageApi?.action, 'remove');
    assert.equal(garbageApi?.role, 'api');
    assert.equal(entryOf(dry, `roles/deps/${garbage.depsKey}`)?.kind, 'roleDeps');

    const real = await runRole(fixture);
    assert.equal(real.dryRun, false);
    assert.ok(real.removed.roles.api.includes(`api/${garbage.api!.name}`));
    assert.equal(real.counts.roles.removed.api, 1);
    assert.equal(real.counts.roles.protected.api, 1);
    const started = fixture.logs.find((event) => event.msg === 'runtime_gc_started');
    assert.equal(started?.data?.roleLayout, true);
    assert.equal(typeof started?.data?.protectedRoles, 'number');
    const completed = fixture.logs.find((event) => event.msg === 'runtime_gc_completed');
    assert.equal(completed?.data?.roleLayout, true);
    assert.equal(completed?.data?.removedApiRoles, 1);
    assert.equal(completed?.data?.removedWebRoles, 1);
    assert.equal(completed?.data?.removedRunnerRoles, 1);
    assert.equal(completed?.data?.removedRoleDeps, 1);
    assert.equal(typeof completed?.data?.removedRoleNodes, 'number');
    const logText = JSON.stringify(fixture.logs);
    assert.equal(logText.includes(fixture.home), false);
    assert.equal(logText.includes(fixture.root), false);
    assert.equal(logText.includes(token), false);
    assert.equal(logText.includes(garbage.api!.dir), false);
  });
});

test('role deletion failure is deferred, reports role fields and keeps roles deps referenced', async () => {
  await withFixture(async (fixture) => {
    setupActive(fixture);
    const garbage = makeRelease(fixture);
    const base = fixture.removeTreeOriginal;
    fixture.setRemoveTree(async (target, options) => {
      if (target === garbage.api!.dir) return { ok: false, attempts: 3, reason: 'busy', code: 'EBUSY' };
      return base(target, options);
    });
    const summary = await runRole(fixture);
    const entry = entryOf(summary, garbage.api!.relName);
    assert.equal(entry?.action, 'deferred');
    assert.deepEqual(entry?.reasons, ['busy']);
    assert.equal(existsSync(garbage.api!.dir), true);
    assert.equal(existsSync(garbage.web!.dir), false);
    assert.equal(existsSync(garbage.runner!.dir), false);
    assert.equal(entryOf(summary, `roles/deps/${garbage.depsKey}`)?.action, 'protected');
    assert.equal(existsSync(runtimePath(fixture, `roles/deps/${garbage.depsKey}`)), true);
    const failed = fixture.logs.find((event) => event.msg === 'runtime_gc_entry_failed');
    assert.deepEqual(failed?.data, {
      kind: 'role',
      name: `api/${garbage.api!.name}`,
      role: 'api',
      reason: 'busy',
      result: 'deferred',
    });
    assert.equal(summary.counts.roles.deferred.api, 1);
    assert.equal(summary.counts.roles.removed.deps, 0);
    assert.equal(summary.counts.roles.protected.deps >= 1, true);
  });
});

test('supervisor gc.lock with live supervisor and non-empty rollbackTarget makes GC skip lock_busy without touching the lock', async () => {
  await withFixture(async (fixture) => {
    const active = makeRelease(fixture);
    const rollback = makeRelease(fixture);
    const supervisorPid = 99991;
    fixture.writeSupervisor(
      makeSupervisorState(fixture.runtimeRoot, active, {
        owner: { pid: supervisorPid, bootId: 'boot0001', startedAt: '2027-01-01T00:00:00.000Z' },
        api: {
          apiBootId: 'apiboot0001',
          pid: supervisorPid,
          buildKey: active.keys.apiBuildKey,
          state: 'ready',
          rollbackTarget: rollbackTargetFor(rollback),
          startedAt: '2027-01-01T00:00:01.000Z',
        },
      }),
    );
    fixture.writeUpgrade(activeUpgrade(fixture, active));
    fixture.setSnapshot(snapshotOf([supervisorPid]));
    const lockFile = fixture.writeLock('gc.lock', {
      owner: { pid: supervisorPid, startedAt: '2027-01-01T00:00:00.000Z', nonce: 'supervisor-lock' },
      mtime: GC_OLD,
    });
    const before = readFileSync(lockFile, 'utf8');
    const real = await runRole(fixture);
    assert.equal(real.skipped, 'lock_busy');
    assert.equal(existsSync(lockFile), true);
    assert.equal(readFileSync(lockFile, 'utf8'), before);
    assert.equal(existsSync(rollback.api!.dir), true);
    assert.ok(fixture.logs.some((event) => event.msg === 'runtime_gc_skipped' && event.data?.reason === 'lock_busy'));

    fixture.logs.length = 0;
    const dry = await runRole(fixture, { dryRun: true });
    assert.equal(dry.skipped, 'lock_busy');
    assert.equal(fixture.logs.length, 0);
    assert.equal(readFileSync(lockFile, 'utf8'), before);
  });
});

test('self-held supervisor gc.lock (nonce match) is neither re-acquired nor released; ops lock still respected', async () => {
  await withFixture(async (fixture) => {
    const active = makeRelease(fixture);
    const rollback = makeRelease(fixture);
    const garbage = makeRelease(fixture);
    fixture.writeSupervisor(
      makeSupervisorState(fixture.runtimeRoot, active, {
        api: {
          apiBootId: 'apiboot0001',
          pid: process.pid,
          buildKey: active.keys.apiBuildKey,
          state: 'ready',
          rollbackTarget: rollbackTargetFor(rollback),
          startedAt: '2027-01-01T00:00:01.000Z',
        },
      }),
    );
    fixture.writeUpgrade(activeUpgrade(fixture, active));
    fixture.setSnapshot(new Map());
    const lockFile = fixture.writeLock('gc.lock', {
      owner: { pid: process.pid, startedAt: new Date(GC_NOW).toISOString(), nonce: 'self-nonce-1' },
      mtime: GC_OLD,
    });
    const before = readFileSync(lockFile, 'utf8');
    const summary = await runRole(fixture, { heldGcLockNonce: 'self-nonce-1' });
    assert.equal(summary.skipped, null);
    assert.equal(existsSync(lockFile), true);
    assert.equal(readFileSync(lockFile, 'utf8'), before);
    assert.equal(existsSync(garbage.api!.dir), false);
    assert.equal(existsSync(rollback.api!.dir), true);

    // Dry-run self-held proceeds; an existing live ops.lock still blocks.
    fixture.writeLock('ops.lock', {
      owner: { pid: 8899, startedAt: '2027-01-01T00:00:00.000Z', nonce: 'ops-other' },
      mtime: GC_OLD,
    });
    fixture.setSnapshot(snapshotOf([8899]));
    fixture.logs.length = 0;
    const dryBusy = await runRole(fixture, { dryRun: true, heldGcLockNonce: 'self-nonce-1' });
    assert.equal(dryBusy.skipped, 'ops_busy');
    assert.equal(fixture.logs.length, 0);
    const realBusy = await runRole(fixture, { heldGcLockNonce: 'self-nonce-1' });
    assert.equal(realBusy.skipped, 'ops_busy');
    assert.ok(fixture.logs.some((event) => event.msg === 'runtime_gc_skipped' && event.data?.reason === 'ops_busy'));
    assert.equal(readFileSync(lockFile, 'utf8'), before);
  });
});

test('non-self-held GC acquires and releases gc.lock; busy ops.lock skips ops_busy without leaking gc.lock', async () => {
  await withFixture(async (fixture) => {
    const active = makeRelease(fixture);
    const garbage = makeRelease(fixture);
    fixture.writeSupervisor(makeSupervisorState(fixture.runtimeRoot, active));
    fixture.writeUpgrade(activeUpgrade(fixture, active));
    fixture.setSnapshot(new Map());
    const summary = await runRole(fixture);
    assert.equal(summary.skipped, null);
    assert.equal(existsSync(runtimePath(fixture, '.locks/gc.lock')), false);
    assert.equal(existsSync(garbage.web!.dir), false);

    const active2 = makeRelease(fixture);
    const garbage2 = makeRelease(fixture);
    fixture.writeSupervisor(makeSupervisorState(fixture.runtimeRoot, active2));
    fixture.writeUpgrade(activeUpgrade(fixture, active2));
    fixture.writeLock('ops.lock', {
      owner: { pid: 8899, startedAt: '2027-01-01T00:00:00.000Z', nonce: 'ops-other' },
      mtime: GC_OLD,
    });
    fixture.setSnapshot(snapshotOf([8899]));
    fixture.logs.length = 0;
    const busy = await runRole(fixture);
    assert.equal(busy.skipped, 'ops_busy');
    assert.equal(existsSync(runtimePath(fixture, '.locks/gc.lock')), false);
    assert.equal(existsSync(garbage2.api!.dir), true);
    assert.ok(fixture.logs.some((event) => event.msg === 'runtime_gc_skipped' && event.data?.reason === 'ops_busy'));
  });
});

test('role namespace .tmp-* cleanup is conservative: recent, live pid and live role locks survive; stale temp is removed', async () => {
  await withFixture(async (fixture) => {
    const active = setupActive(fixture);
    const apiTmp = (_name: string, oldDate: Date, pid = 99998): string => {
      const dir = path.join(active.api!.dir, '..', `.tmp-${active.api!.name}-${pid}-abc-def`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'marker'), 'x');
      utimesSync(dir, oldDate, oldDate);
      return dir;
    };
    const recentTmp = apiTmp('recent', GC_RECENT);
    const aliveTmp = apiTmp('alive', GC_OLD, 7777);
    fixture.setSnapshot(snapshotOf([7777]));
    const doomedTmp = (() => {
      const dir = path.join(active.api!.dir, '..', `.tmp-${active.api!.name}-99997-aaa-bbb`);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'marker'), 'x');
      utimesSync(dir, GC_OLD, GC_OLD);
      return dir;
    })();
    const depsTmpLive = path.join(fixture.runtimeRoot, 'roles', 'deps', `.tmp-${active.depsKey}-99996-abc-def`);
    mkdirSync(depsTmpLive, { recursive: true });
    utimesSync(depsTmpLive, GC_OLD, GC_OLD);
    fixture.writeLock(`role-deps-${active.depsKey}.lock`, {
      owner: { pid: 7777, startedAt: '2027-01-01T00:00:00.000Z', nonce: 'copy-deps' },
      mtime: GC_OLD,
    });
    const depsTmpDoomed = path.join(fixture.runtimeRoot, 'roles', 'deps', '.tmp-otherDepsKey01-99995-aaa-bbb');
    mkdirSync(depsTmpDoomed, { recursive: true });
    utimesSync(depsTmpDoomed, GC_OLD, GC_OLD);
    const summary = await runRole(fixture);
    assert.equal(existsSync(recentTmp), true);
    assert.equal(existsSync(aliveTmp), true);
    assert.equal(existsSync(doomedTmp), false);
    assert.equal(existsSync(depsTmpLive), true);
    assert.equal(existsSync(depsTmpDoomed), false);
    assert.equal(entryOf(summary, `api/.tmp-${active.api!.name}-99998-abc-def`)?.reasons.includes('recent'), true);
    const tmpEntries = summary.entries.filter((entry) => entry.kind === 'tmp' && entry.name.startsWith('api/'));
    const aliveEntry = tmpEntries.find((entry) => entry.name.includes('-7777-'));
    assert.equal(aliveEntry?.action, 'skipped');
    assert.ok(aliveEntry?.reasons.includes('lock_active'));
    const doomedEntry = tmpEntries.find((entry) => entry.name.includes('-99997-'));
    assert.equal(doomedEntry?.action, 'removed');
    const depsLiveEntry = entryOf(summary, `roles/deps/.tmp-${active.depsKey}-99996-abc-def`);
    assert.equal(depsLiveEntry?.action, 'skipped');
    assert.ok(depsLiveEntry?.reasons.includes('lock_active'));
    const depsDoomedEntry = entryOf(summary, 'roles/deps/.tmp-otherDepsKey01-99995-aaa-bbb');
    assert.equal(depsDoomedEntry?.action, 'removed');
  });
});

test('unknown entries under role roots and roles namespace are skipped; mixed legacy build still follows legacy rules', async () => {
  await withFixture(async (fixture) => {
    setupActive(fixture);
    const legacy = fixture.makeBuild({ buildId: 'desktop@0.8.0', buildKey: uniqueKey('legb') });
    mkdirSync(path.join(fixture.runtimeRoot, 'api', 'not-a-role-dir'), { recursive: true });
    mkdirSync(path.join(fixture.runtimeRoot, 'roles', 'unexpected'), { recursive: true });
    const summary = await runRole(fixture);
    assert.equal(entryOf(summary, 'api/not-a-role-dir')?.action, 'skipped');
    assert.ok(entryOf(summary, 'api/not-a-role-dir')?.reasons.includes('unknown'));
    assert.equal(entryOf(summary, 'roles/unexpected')?.action, 'skipped');
    assert.ok(entryOf(summary, 'roles/unexpected')?.reasons.includes('unknown'));
    assert.equal(entryOf(summary, legacy.name)?.action, 'removed');
    assert.equal(existsSync(legacy.dir), false);
    assert.equal(existsSync(path.join(fixture.runtimeRoot, 'api', 'not-a-role-dir')), true);
    assert.equal(existsSync(path.join(fixture.runtimeRoot, 'roles', 'unexpected')), true);
  });
});

test('interrupted.json and outbox.jsonl are only read, never modified or removed when protected', async () => {
  await withFixture(async (fixture) => {
    const active = makeRelease(fixture, { roles: ['api', 'web'] });
    const runner = makeRelease(fixture, {
      roles: ['runner'],
      anchor: false,
      ensureRolesDeps: false,
      ensureRolesNode: false,
    });
    const genDir = fixture.makeGeneration(60, {
      outbox: '{"seq":1}\n',
      interrupted: [{ eventId: 'e1', ackedAt: null }],
    });
    const outbox = path.join(genDir, 'outbox.jsonl');
    const interrupted = path.join(genDir, 'interrupted.json');
    const outboxBefore = readFileSync(outbox, 'utf8');
    const interruptedBefore = readFileSync(interrupted, 'utf8');
    fixture.writeSupervisor(
      makeSupervisorState(fixture.runtimeRoot, active, {
        runners: [{ generation: 60, state: 'retired', buildKey: runner.keys.runnerBuildKey }],
      }),
    );
    fixture.writeUpgrade(activeUpgrade(fixture, active));
    fixture.setSnapshot(new Map());
    const summary = await runRole(fixture);
    assert.equal(entryOf(summary, 'runner/60')?.action, 'protected');
    assert.equal(readFileSync(outbox, 'utf8'), outboxBefore);
    assert.equal(readFileSync(interrupted, 'utf8'), interruptedBefore);
  });
});
