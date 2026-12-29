import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { CLI_EXIT } from '../../server/src/cli/errors.ts';
import { defaultCliIO, type CliIO } from '../../server/src/cli/context.ts';
import { runCli } from '../../server/src/cli/run.ts';
import { readDesktopLog } from './fixtures/hermitCliFixture.ts';
import { GC_NOW, createGcFixture, type GcFixture } from './fixtures/runtimeGcFixture.ts';

function captureIO(overrides: Partial<CliIO> = {}): { io: CliIO; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io: CliIO = {
    ...defaultCliIO({}),
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
    isTty: false,
    confirm: async () => false,
    now: () => GC_NOW,
    env: { HERMIT_RUNTIME_GC_GRACE_MS: '0' },
    ...overrides,
  };
  return { io, stdout, stderr };
}

function activeUpgrade(_fixture: GcFixture, buildName: string) {
  return {
    version: 1 as const,
    active: {
      buildKey: 'buildkey001',
      depsKey: 'depsKey0001',
      buildId: 'desktop@1.2.3',
      appVersion: '1.2.3',
      builtAt: null,
      platform: 'darwin',
      arch: 'arm64',
      runtimeDir: `runtime/${buildName}`,
      observedAt: '2027-01-01T00:00:00.000Z',
    },
    pending: null,
  };
}

function cliArgs(fixture: GcFixture, extra: string[]): string[] {
  return ['--home', fixture.home, '--port', '19287', 'cleanup', ...extra];
}

test('cleanup --dry-run reports planned removals and protected reasons without touching disk; real cleanup removes only garbage', async () => {
  const fixture = createGcFixture();
  try {
    const token = 'cleanup-token-zohtg-9074008653';
    writeFileSync(path.join(fixture.home, 'token'), `${token}\n`);
    fixture.makeDeps({ key: 'depsKey0001' });
    fixture.makeDeps({ key: 'depsOldKey01' });
    fixture.makeNode();
    const active = fixture.makeBuild();
    const garbage = fixture.makeBuild({
      buildId: 'desktop@1.0.0',
      buildKey: 'oldbuild001',
      depsKey: 'depsOldKey01',
    });
    fixture.writeUpgrade(activeUpgrade(fixture, active.name));
    fixture.link('current', active.name);
    fixture.setSnapshot(new Map());

    const dry = captureIO({ host: fixture.host });
    const dryCode = await runCli(cliArgs(fixture, ['--dry-run', '--json']), dry.io);
    assert.equal(dryCode, CLI_EXIT.OK, dry.stderr.join('\n'));
    const dryPayload = JSON.parse(dry.stdout.join('\n')) as Record<string, any>;
    assert.equal(dryPayload.ok, true);
    assert.equal(dryPayload.command, 'cleanup');
    assert.equal(dryPayload.dryRun, true);
    assert.deepEqual(dryPayload.plan.builds, [garbage.name]);
    assert.deepEqual(dryPayload.removed.builds, []);
    assert.equal(existsSync(garbage.dir), true);
    assert.equal(existsSync(path.join(fixture.runtimeRoot, 'deps', 'depsOldKey01')), true);
    assert.equal(existsSync(path.join(fixture.runtimeRoot, '.locks', 'gc.lock')), false);
    const dryEntries = dryPayload.entries as Array<{ name: string; action: string; reasons: string[] }>;
    const activeEntry = dryEntries.find((entry) => entry.name === active.name);
    assert.equal(activeEntry?.action, 'protected');
    assert.ok(activeEntry?.reasons.includes('upgrade_active'));

    const dryEvents = readDesktopLog(fixture.home);
    assert.equal(
      dryEvents.some((event) => String(event.msg).startsWith('runtime_gc_')),
      false,
    );
    const dryCommands = dryEvents.filter((event) => event.msg === 'cli_command');
    assert.equal(dryCommands.length, 1);
    assert.deepEqual(Object.keys(dryCommands[0]!.data ?? {}).sort(), [
      'command',
      'deferred',
      'freedBytes',
      'ok',
      'removedBuilds',
      'removedDeps',
      'removedLocks',
      'removedNodes',
      'removedTemps',
    ]);
    const dryLog = JSON.stringify(dryEvents);
    assert.equal(dryLog.includes(fixture.home), false);
    assert.equal(dryLog.includes(token), false);

    const real = captureIO({ host: fixture.host });
    const realCode = await runCli(cliArgs(fixture, ['--json']), real.io);
    assert.equal(realCode, CLI_EXIT.OK, real.stderr.join('\n'));
    const realPayload = JSON.parse(real.stdout.join('\n')) as Record<string, any>;
    assert.equal(realPayload.ok, true);
    assert.equal(realPayload.dryRun, false);
    assert.deepEqual(realPayload.removed.builds, [garbage.name]);
    assert.deepEqual(realPayload.removed.deps, ['deps/depsOldKey01']);
    assert.equal(realPayload.counts.removedBuilds, 1);
    assert.equal(realPayload.counts.removedDeps, 1);
    assert.equal(existsSync(garbage.dir), false);
    assert.equal(existsSync(path.join(fixture.runtimeRoot, 'deps', 'depsOldKey01')), false);
    assert.equal(existsSync(active.dir), true);
    assert.equal(existsSync(path.join(fixture.runtimeRoot, 'deps', 'depsKey0001')), true);
    assert.equal(existsSync(path.join(fixture.runtimeRoot, 'node', 'node-24.24.0-darwin-arm64')), true);

    const events = readDesktopLog(fixture.home);
    assert.ok(events.some((event) => event.msg === 'runtime_gc_started'));
    assert.ok(events.some((event) => event.msg === 'runtime_gc_completed'));
    const commandEvents = events.filter((event) => event.msg === 'cli_command');
    assert.ok(commandEvents.length >= 1);
    for (const event of commandEvents) {
      for (const key of Object.keys(event.data ?? {})) {
        assert.ok(
          [
            'command',
            'ok',
            'reason',
            'removedBuilds',
            'removedDeps',
            'removedNodes',
            'removedTemps',
            'removedLocks',
            'freedBytes',
            'deferred',
          ].includes(key),
          `unexpected cli_command key ${key}`,
        );
      }
    }
    const lastCommand = commandEvents[commandEvents.length - 1]!;
    assert.equal(lastCommand.data?.removedBuilds, 1);
    assert.equal(lastCommand.data?.removedDeps, 1);
    const rawLog = JSON.stringify(events);
    assert.equal(rawLog.includes(fixture.home), false);
    assert.equal(rawLog.includes(token), false);
  } finally {
    fixture.cleanup();
  }
});

test('cleanup text output lists dry-run keep/delete entries and real run warns about deferred items but exits 0', async () => {
  const fixture = createGcFixture();
  try {
    fixture.makeDeps({ key: 'depsKey0001' });
    fixture.makeNode();
    const active = fixture.makeBuild();
    const garbage = fixture.makeBuild({
      buildId: 'desktop@1.0.0',
      buildKey: 'oldbuild001',
      depsKey: 'depsKey0001',
    });
    fixture.writeUpgrade(activeUpgrade(fixture, active.name));
    fixture.link('current', active.name);
    fixture.setSnapshot(new Map());
    fixture.setRemoveTree(async () => ({ ok: false, attempts: 3, reason: 'busy', code: 'EBUSY' }));

    const dry = captureIO({ host: fixture.host });
    const dryCode = await runCli(cliArgs(fixture, ['--dry-run']), dry.io);
    assert.equal(dryCode, CLI_EXIT.OK);
    const dryText = dry.stdout.join('\n');
    assert.ok(dryText.includes('[保留]'));
    assert.ok(dryText.includes('[将删除]'));
    assert.ok(dryText.includes(garbage.name));
    assert.ok(dryText.includes('upgrade.json 当前版本'));
    assert.ok(existsSync(garbage.dir));

    const real = captureIO({ host: fixture.host });
    const realCode = await runCli(cliArgs(fixture, []), real.io);
    assert.equal(realCode, CLI_EXIT.OK);
    assert.equal(real.stdout.join('\n').includes('清理完成'), true);
    const warning = real.stderr.join('\n');
    assert.ok(warning.includes('警告'));
    assert.ok(warning.includes(garbage.name));
    assert.ok(existsSync(garbage.dir));
    const events = readDesktopLog(fixture.home);
    const failed = events.find((event) => event.msg === 'runtime_gc_entry_failed');
    assert.ok(failed);
    assert.equal(failed?.level, 'warn');
    assert.deepEqual(failed?.data, {
      kind: 'build',
      name: garbage.name,
      reason: 'busy',
      result: 'deferred',
    });
    assert.equal(JSON.stringify(failed?.data).includes(fixture.home), false);
  } finally {
    fixture.cleanup();
  }
});

test('cleanup exits non-zero on lock contention and logs only reason/counts', async () => {
  const fixture = createGcFixture();
  try {
    fixture.makeDeps({ key: 'depsKey0001' });
    const build = fixture.makeBuild();
    fixture.writeUpgrade(activeUpgrade(fixture, build.name));
    fixture.setSnapshot(
      new Map([
        [
          31337,
          {
            pid: 31337,
            ppid: 1,
            groupId: 31337,
            identity: {
              startToken: new Date(GC_NOW - 60_000).toISOString(),
              startedAtMs: GC_NOW - 60_000,
              command: '/usr/bin/node holder',
            },
          },
        ],
      ]),
    );
    fixture.writeLock('gc.lock', {
      owner: { pid: 31337, startedAt: new Date(GC_NOW - 60_000).toISOString(), nonce: 'gc' },
      mtime: new Date(GC_NOW - 60_000),
    });

    const locked = captureIO({ host: fixture.host });
    const code = await runCli(cliArgs(fixture, ['--json']), locked.io);
    assert.equal(code, CLI_EXIT.FAILED);
    const payload = JSON.parse(locked.stdout.join('\n')) as Record<string, unknown>;
    assert.equal(payload.ok, false);
    assert.equal(payload.code, 'cleanup_locked');
    assert.equal(payload.reason, 'lock_busy');
    assert.equal(existsSync(build.dir), true);

    const command = readDesktopLog(fixture.home).find((event) => event.msg === 'cli_command');
    assert.ok(command);
    assert.deepEqual(Object.keys(command?.data ?? {}).sort(), ['command', 'ok', 'reason']);
    assert.equal(command?.data?.reason, 'lock_busy');
    assert.equal(JSON.stringify(command?.data).includes(fixture.home), false);
  } finally {
    fixture.cleanup();
  }
});

test('cleanup rejects positional arguments with usage exit code', async () => {
  const fixture = createGcFixture();
  try {
    const captured = captureIO({ host: fixture.host });
    const code = await runCli(['--home', fixture.home, 'cleanup', 'extra'], captured.io);
    assert.equal(code, CLI_EXIT.USAGE);
    assert.ok(captured.stderr.join('\n').includes('用法错误'));
  } finally {
    fixture.cleanup();
  }
});
