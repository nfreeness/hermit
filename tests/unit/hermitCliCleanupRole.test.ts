import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { ProcessSnapshot } from '../../packages/platform/src/identity.ts';
import { CLI_EXIT } from '../../server/src/cli/errors.ts';
import { defaultCliIO, type CliIO } from '../../server/src/cli/context.ts';
import { runCli } from '../../server/src/cli/run.ts';
import { readDesktopLog } from './fixtures/hermitCliFixture.ts';
import {
  DEFAULT_NODE_VERSION,
  GC_NOW,
  GC_OLD,
  createGcFixture,
  makeSupervisorState,
  rollbackTargetFor,
  type FixtureRelease,
  type GcFixture,
  type MakeRoleReleaseOptions,
} from './fixtures/runtimeGcFixture.ts';
import type { UpgradeStateV1 } from '../../packages/runtime/src/upgradePolicy.ts';

const COMMAND_KEYS = [
  'command',
  'deferred',
  'freedBytes',
  'ok',
  'removedBuilds',
  'removedDeps',
  'removedLocks',
  'removedNodes',
  'removedTemps',
];

let keySeq = 0;
function uniqueKey(prefix: string): string {
  keySeq += 1;
  return `${prefix}${String(keySeq).padStart(6, '0')}`;
}

function makeRelease(fixture: GcFixture, options: MakeRoleReleaseOptions = {}): FixtureRelease {
  const n = uniqueKey('k').slice(1);
  return fixture.makeRoleRelease({
    buildId: `desktop@2.${n}.0`,
    version: `2.${n}.0`,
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

function upgradeFor(release: FixtureRelease): UpgradeStateV1 {
  return {
    version: 1,
    active: {
      buildKey: release.keys.releaseBuildKey,
      depsKey: String(release.anchor?.marker.depsKey ?? 'depsKey0001'),
      buildId: release.buildId,
      appVersion: release.version,
      builtAt: release.builtAt,
      platform: release.platform,
      arch: release.arch,
      runtimeDir: `runtime/${release.anchor?.name}`,
      observedAt: '2027-01-01T00:00:00.000Z',
    },
    pending: null,
  };
}

function captureIO(
  env: NodeJS.ProcessEnv,
  overrides: Partial<CliIO> = {},
): {
  io: CliIO;
  stdout: string[];
  stderr: string[];
} {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io: CliIO = {
    ...defaultCliIO({}),
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
    isTty: false,
    confirm: async () => false,
    now: () => GC_NOW,
    env: { HERMIT_RUNTIME_GC_GRACE_MS: '0', ...env },
    ...overrides,
  };
  return { io, stdout, stderr };
}

function cliArgs(fixture: GcFixture, extra: string[]): string[] {
  return ['--home', fixture.home, '--port', '19287', 'cleanup', ...extra];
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
        command: `test-${pid}`,
      },
    });
  }
  return map;
}

function setupActive(fixture: GcFixture): FixtureRelease {
  const active = makeRelease(fixture);
  fixture.writeSupervisor(makeSupervisorState(fixture.runtimeRoot, active));
  fixture.writeUpgrade(upgradeFor(active));
  fixture.setSnapshot(new Map());
  return active;
}

test('F4a cleanup --dry-run/--json plans role removals and real cleanup removes unreferenced roles while keeping cli_command fields', async () => {
  const fixture = createGcFixture();
  try {
    const token = 'cli-role-token-qz8m1-9930';
    writeFileSync(path.join(fixture.home, 'token'), `${token}\n`);
    const active = setupActive(fixture);
    const garbage = makeRelease(fixture, { nodeVersion: '24.27.0' });

    const dry = captureIO({ HERMIT_ROLE_LAYOUT: '1' }, { host: fixture.host });
    const dryCode = await runCli(cliArgs(fixture, ['--dry-run', '--json']), dry.io);
    assert.equal(dryCode, CLI_EXIT.OK, dry.stderr.join('\n'));
    const dryPayload = JSON.parse(dry.stdout.join('\n')) as Record<string, any>;
    assert.equal(dryPayload.ok, true);
    assert.equal(dryPayload.roleLayout, true);
    assert.deepEqual(dryPayload.plan.roles.api, [`api/${garbage.api!.name}`]);
    assert.deepEqual(dryPayload.plan.roles.web, [`web/${garbage.web!.name}`]);
    assert.deepEqual(dryPayload.plan.roles.runner, [`runner/${garbage.runner!.name}`]);
    assert.deepEqual(dryPayload.plan.roles.deps, [`roles/deps/${garbage.depsKey}`]);
    assert.deepEqual(dryPayload.plan.roles.node, [`roles/node/${garbage.nodeKey}`]);
    assert.deepEqual(dryPayload.removed.roles, { api: [], web: [], runner: [], deps: [], node: [], generations: [] });
    assert.equal(existsSync(garbage.api!.dir), true);
    const dryEvents = readDesktopLog(fixture.home);
    assert.equal(
      dryEvents.some((event) => String(event.msg).startsWith('runtime_gc_')),
      false,
    );
    const dryCommands = dryEvents.filter((event) => event.msg === 'cli_command');
    assert.equal(dryCommands.length, 1);
    assert.deepEqual(Object.keys(dryCommands[0]!.data ?? {}).sort(), COMMAND_KEYS);
    const dryLog = JSON.stringify(dryEvents);
    assert.equal(dryLog.includes(fixture.home), false);
    assert.equal(dryLog.includes(token), false);

    const real = captureIO({ HERMIT_ROLE_LAYOUT: '1' }, { host: fixture.host });
    const realCode = await runCli(cliArgs(fixture, ['--json']), real.io);
    assert.equal(realCode, CLI_EXIT.OK, real.stderr.join('\n'));
    const realPayload = JSON.parse(real.stdout.join('\n')) as Record<string, any>;
    assert.equal(realPayload.ok, true);
    assert.equal(realPayload.dryRun, false);
    assert.equal(realPayload.roleLayout, true);
    assert.ok(realPayload.removed.roles.api.includes(`api/${garbage.api!.name}`));
    assert.equal(realPayload.counts.roles.removed.api, 1);
    assert.equal(realPayload.counts.roles.protected.api, 1);
    assert.equal(existsSync(garbage.api!.dir), false);
    assert.equal(existsSync(garbage.web!.dir), false);
    assert.equal(existsSync(garbage.runner!.dir), false);
    assert.equal(existsSync(active.api!.dir), true);
    assert.equal(existsSync(path.join(fixture.runtimeRoot, 'roles', 'deps', garbage.depsKey)), false);
    assert.equal(existsSync(path.join(fixture.runtimeRoot, 'roles', 'deps', active.depsKey)), true);

    const events = readDesktopLog(fixture.home);
    const started = events.find((event) => event.msg === 'runtime_gc_started');
    assert.equal(started?.data?.roleLayout, true);
    assert.ok(events.some((event) => event.msg === 'runtime_gc_completed'));
    const commandEvents = events.filter((event) => event.msg === 'cli_command');
    assert.ok(commandEvents.length >= 1);
    for (const event of commandEvents) {
      assert.deepEqual(Object.keys(event.data ?? {}).sort(), COMMAND_KEYS);
    }
    const logText = JSON.stringify(events);
    assert.equal(logText.includes(fixture.home), false);
    assert.equal(logText.includes(fixture.root), false);
    assert.equal(logText.includes(token), false);

    // Human-readable output mentions role counts only when present.
    const garbage2 = makeRelease(fixture);
    const textRun = captureIO({ HERMIT_ROLE_LAYOUT: '1' }, { host: fixture.host });
    const textCode = await runCli(cliArgs(fixture, []), textRun.io);
    assert.equal(textCode, CLI_EXIT.OK, textRun.stderr.join('\n'));
    assert.equal(existsSync(garbage2.api!.dir), false);
    assert.match(textRun.stdout.join('\n'), /角色/);
  } finally {
    fixture.cleanup();
  }
});

test('F4a cleanup deferred role deletion still exits 0 with role fields and only old cli_command keys', async () => {
  const fixture = createGcFixture();
  try {
    setupActive(fixture);
    const garbage = makeRelease(fixture);
    const base = fixture.removeTreeOriginal;
    fixture.setRemoveTree(async (target, options) => {
      if (target === garbage.api!.dir) return { ok: false, attempts: 3, reason: 'busy', code: 'EBUSY' };
      return base(target, options);
    });
    const run = captureIO({ HERMIT_ROLE_LAYOUT: '1' }, { host: fixture.host });
    const code = await runCli(cliArgs(fixture, ['--json']), run.io);
    assert.equal(code, CLI_EXIT.OK, run.stderr.join('\n'));
    const payload = JSON.parse(run.stdout.join('\n')) as Record<string, any>;
    const deferred = (payload.entries as Array<Record<string, any>>).find(
      (entry) => entry.name === `api/${garbage.api!.name}`,
    );
    assert.equal(deferred?.action, 'deferred');
    assert.equal(payload.counts.deferred, 1);
    assert.equal(payload.counts.roles.deferred.api, 1);
    assert.ok(run.stderr.join('\n').includes('未能删除'));
    const events = readDesktopLog(fixture.home);
    const failed = events.find((event) => event.msg === 'runtime_gc_entry_failed');
    assert.deepEqual(failed?.data, {
      kind: 'role',
      name: `api/${garbage.api!.name}`,
      role: 'api',
      reason: 'busy',
      result: 'deferred',
    });
    for (const event of events.filter((item) => item.msg === 'cli_command')) {
      assert.deepEqual(Object.keys(event.data ?? {}).sort(), COMMAND_KEYS);
    }
  } finally {
    fixture.cleanup();
  }
});

test('F4a cleanup keeps cleanup_locked semantics when the Supervisor holds gc.lock with a rollbackTarget', async () => {
  const fixture = createGcFixture();
  try {
    const active = makeRelease(fixture);
    const rollback = makeRelease(fixture);
    const supervisorPid = 99992;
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
    fixture.writeUpgrade(upgradeFor(active));
    fixture.setSnapshot(snapshotOf([supervisorPid]));
    const lockFile = fixture.writeLock('gc.lock', {
      owner: { pid: supervisorPid, startedAt: '2027-01-01T00:00:00.000Z', nonce: 'sup-lock' },
      mtime: GC_OLD,
    });
    const before = readFileSync(lockFile, 'utf8');
    const run = captureIO({ HERMIT_ROLE_LAYOUT: '1' }, { host: fixture.host });
    const code = await runCli(cliArgs(fixture, ['--json']), run.io);
    assert.equal(code, CLI_EXIT.FAILED);
    const payload = JSON.parse(run.stdout.join('\n')) as Record<string, any>;
    assert.equal(payload.ok, false);
    assert.equal(payload.code, 'cleanup_locked');
    assert.equal(payload.reason, 'lock_busy');
    assert.equal(readFileSync(lockFile, 'utf8'), before);
    assert.equal(existsSync(rollback.api!.dir), true);
  } finally {
    fixture.cleanup();
  }
});

test('F4a off CLI cleanup leaves role namespaces untouched and reports roleLayout false', async () => {
  const fixture = createGcFixture();
  try {
    const active = makeRelease(fixture);
    fixture.writeSupervisor(makeSupervisorState(fixture.runtimeRoot, active));
    fixture.writeUpgrade(upgradeFor(active));
    const garbage = makeRelease(fixture);
    fixture.setSnapshot(new Map());
    const run = captureIO({}, { host: fixture.host });
    const code = await runCli(cliArgs(fixture, ['--dry-run', '--json']), run.io);
    assert.equal(code, CLI_EXIT.OK, run.stderr.join('\n'));
    const payload = JSON.parse(run.stdout.join('\n')) as Record<string, any>;
    assert.equal(payload.roleLayout, false);
    assert.deepEqual(payload.plan.roles, { api: [], web: [], runner: [], deps: [], node: [], generations: [] });
    assert.equal(existsSync(garbage.api!.dir), true);
    assert.equal(
      (payload.entries as Array<{ name: string; action: string }>).find((entry) => entry.name === 'api')?.action,
      'skipped',
    );
  } finally {
    fixture.cleanup();
  }
});
